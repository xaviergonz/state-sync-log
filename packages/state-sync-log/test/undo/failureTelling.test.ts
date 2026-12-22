import { expect, it } from "vitest"
import type { PendingTx } from "../../src/doc/outbox"
import type { StateSyncLogDoc } from "../../src/index"
import { draft, failValidation, keyedList, update } from "../../src/index"
import { createUndoManager, type StateSyncLogUndoFailure } from "../../src/undo"
import { settle } from "../utils"
import { converged, holdAppends, openStore, type Tasks, twoClients } from "./helpers"

/** What the document keeps that the API does not show. */
const insideOf = (doc: StateSyncLogDoc<Tasks>) =>
  doc as unknown as {
    observers: Set<unknown>
    outbox: { pending: readonly PendingTx<Tasks>[] }
  }

const twoTasksAtMost = (state: Tasks) => {
  if (state.tasks.length > 2) {
    failValidation("two tasks at most")
  }
}

it("an undo and the redo after it that fail together are told at once, and both go with no ops", async () => {
  const { ana, luis } = await twoClients({ validate: twoTasksAtMost })
  const undo = createUndoManager(ana.doc)
  const failures: StateSyncLogUndoFailure[] = []
  undo.subscribeFailure((failure) => failures.push(failure))
  // Ana's removal gets to the log, but she does not hear so before she undoes and redoes it
  ana.line.loseNextAppendAnswer()
  update(() => {
    keyedList(draft(ana.doc).tasks, "id").remove("b")
  })
  await settle()
  // nothing she sends from now on is answered
  holdAppends(ana)
  expect(undo.undo().kind).toBe("applied")
  expect(undo.redo().kind).toBe("applied")
  // Luis adds a task after her removal: putting hers back would make three
  luis.line.push({ kind: "behind" })
  await settle()
  update(() => {
    keyedList(draft(luis.doc).tasks, "id").push({ id: "c", title: "C" })
  })
  await settle()
  ana.line.push({ kind: "behind" })
  await settle()

  expect(failures.map(({ direction }) => direction)).toEqual(["undo", "redo"])
  expect(undo.undoStack.length + undo.redoStack.length).toBe(1)
  const revisable = insideOf(ana.doc).outbox.pending.filter((one) => one.revisable)
  expect(revisable.map((one) => [one.revisable?.stage.kind, one.tx.ops.length])).toEqual([
    ["fixed", 0],
    ["fixed", 0],
  ])
})

it("a manager disposed of while its undo is too large to send stops observing the document once that undo is fixed", async () => {
  const { ana, luis } = await twoClients({ maxEntryBytes: 300 })
  const undo = createUndoManager(ana.doc)
  ana.line.setOnline(false)
  await settle()
  ana.doc.emit([{ kind: "set", path: [], key: "title", value: "X" }])
  expect(undo.undo().kind).toBe("applied")
  undo.dispose()
  // the undo would set back Luis's long title, larger than an entry may be
  luis.doc.emit([{ kind: "set", path: [], key: "title", value: "x".repeat(500) }])
  await settle()
  holdAppends(ana)
  ana.line.setOnline(true)
  await settle()
  expect(insideOf(ana.doc).observers.size).toBe(0)
})

it("a failure listener reads the view with the failed undo placed, and what it edits by position lands there on every client", async () => {
  const { ana, luis } = await twoClients({ validate: twoTasksAtMost })
  const undo = createUndoManager(ana.doc)
  const seen: string[] = []
  undo.subscribeFailure(() => {
    const second = ana.doc.getState().tasks[1]
    seen.push(second.id)
    ana.doc.emit([{ kind: "set", path: ["tasks", 1], key: "title", value: `for ${second.id}` }])
  })
  ana.line.loseNextAppendAnswer()
  update(() => {
    keyedList(draft(ana.doc).tasks, "id").remove("b")
  })
  await settle()
  expect(undo.undo().kind).toBe("applied")
  luis.line.push({ kind: "behind" })
  await settle()
  update(() => {
    keyedList(draft(luis.doc).tasks, "id").push({ id: "c", title: "C" })
  })
  await settle()
  ana.line.push({ kind: "behind" })
  await settle()
  await settle()

  expect(seen).toEqual(["c"])
  expect(luis.doc.getState().tasks).toEqual([
    { id: "a", title: "A" },
    { id: "c", title: "for c" },
  ])
  expect((await converged(ana.doc, luis.doc)).same).toBe(true)
})

it("an undo of a decided edit that changes nothing once another client's edit is ordered first is told as a conflict, and the edit goes back", async () => {
  const env = await openStore<{ tags: { k: number }[] }>({ tags: [] })
  const ana = await env.open()
  const luis = await env.open()
  const undo = createUndoManager(ana.doc)
  const failures: StateSyncLogUndoFailure[] = []
  undo.subscribeFailure((failure) => failures.push(failure))
  ana.doc.emit([{ kind: "addToSet", path: ["tags"], value: { k: 1 } }])
  await settle()
  ana.line.setOnline(false)
  await settle()
  expect(undo.undo().kind).toBe("applied")
  luis.doc.emit([{ kind: "deleteFromSet", path: ["tags"], value: { k: 1 } }])
  await settle()
  ana.line.setOnline(true)
  await settle()
  await settle()
  expect(failures.map(({ reason, restored }) => ({ reason, restored }))).toEqual([
    { reason: "conflict", restored: true },
  ])
  expect(undo.undoStack.length).toBe(1)
  expect(undo.redoStack.length).toBe(0)
  expect((await converged(ana.doc, luis.doc)).same).toBe(true)
})

it("an offline undo whose redo was cleared by a later edit, decided with no effect, is still told and puts its edit back", async () => {
  const env = await openStore<{ tags: { k: number }[]; title: string }>({ tags: [], title: "A" })
  const ana = await env.open()
  const luis = await env.open()
  const undo = createUndoManager(ana.doc)
  const failures: StateSyncLogUndoFailure[] = []
  undo.subscribeFailure((failure) => failures.push(failure))
  ana.doc.emit([{ kind: "addToSet", path: ["tags"], value: { k: 1 } }])
  await settle()
  ana.line.setOnline(false)
  await settle()
  expect(undo.undo().kind).toBe("applied")
  ana.doc.emit([{ kind: "set", path: [], key: "title", value: "B" }])
  expect(undo.redoStack.length).toBe(0)
  luis.doc.emit([{ kind: "deleteFromSet", path: ["tags"], value: { k: 1 } }])
  await settle()
  ana.line.setOnline(true)
  await settle()
  await settle()
  expect(failures.map(({ reason, restored }) => ({ reason, restored }))).toEqual([
    { reason: "conflict", restored: true },
  ])
  expect(undo.undoStack.length).toBe(2)
  expect((await converged(ana.doc, luis.doc)).same).toBe(true)
})
