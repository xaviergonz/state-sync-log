import { expect, it } from "vitest"
import { draft, keyedList, update } from "../../src/index"
import { createUndoManager } from "../../src/undo"
import { jsonCopy, settle } from "../utils"
import { converged, ids, initialTasks, type Task, twoClients } from "./helpers"

it("an edit emitted by a manager subscriber while a no-op edit is recorded is kept in the view", async () => {
  const { ana, luis } = (await twoClients()).docs
  const undo = createUndoManager(ana)
  let emitted = false
  undo.subscribe(() => {
    if (emitted) {
      return
    }
    emitted = true
    ana.emit([{ kind: "set", path: [], key: "count", value: 2 }])
  })

  // a delete of an absent property: it changes nothing
  ana.emit([{ kind: "delete", path: ["meta"], key: "absent" }])
  await ana.whenSynced()
  await settle()

  const expected = jsonCopy(initialTasks())
  expected.count = 2
  expect(ana.getSyncedState()).toEqual(expected)
  expect(ana.getState()).toEqual(ana.getSyncedState())
  expect(luis.getState()).toEqual(expected)
  expect((await converged(ana, luis)).same).toBe(true)
})

it("a manager subscriber hears each recorded edit once, with the new state and canUndo true", async () => {
  const { ana } = (await twoClients()).docs
  const undo = createUndoManager(ana)
  const heard: { count: number; canUndo: boolean }[] = []
  undo.subscribe(() => {
    heard.push({ count: ana.getState().count, canUndo: undo.canUndo })
  })

  ana.emit([{ kind: "set", path: [], key: "count", value: 1 }])
  expect(heard).toEqual([{ count: 1, canUndo: true }])
  ana.emit([{ kind: "set", path: [], key: "count", value: 2 }])
  expect(heard).toEqual([
    { count: 1, canUndo: true },
    { count: 2, canUndo: true },
  ])
  await settle()
})

it("attachedState.restore runs once, and sees the document state after the undo", async () => {
  const { ana } = (await twoClients()).docs
  const seen: number[] = []
  const undo = createUndoManager(ana, {
    attachedState: {
      save: () => "selection",
      restore: () => {
        seen.push(ana.getState().count)
      },
    },
  })
  ana.emit([{ kind: "set", path: [], key: "count", value: 1 }])
  undo.undo()
  expect(seen).toEqual([0])
  undo.redo()
  expect(seen).toEqual([0, 1])
  await settle()
})

it("a manager subscriber told that a rejected edit left the stack sees the view without it", async () => {
  const { ana, luis } = await twoClients()
  const undo = createUndoManager(ana.doc)
  const heard: { title: string; steps: number }[] = []
  undo.subscribe(() => {
    heard.push({ title: ana.doc.getState().title, steps: undo.undoStack.length })
  })
  // Luis's edit gets in first; Ana's, made before she hears of it, expects the count it changes.
  // She hears of neither until she reads both, in one batch
  ana.line.loseNextAppendAnswer()
  luis.doc.emit([{ kind: "set", path: [], key: "count", value: 5 }])
  ana.doc.emit([
    { kind: "expect", path: ["count"], value: 0 },
    { kind: "set", path: [], key: "title", value: "X" },
  ])
  expect(ana.doc.getState().title).toBe("X")
  heard.length = 0
  await settle()
  // what tells her the log moved: she reads both entries in one batch
  ana.line.push({ kind: "behind" })
  await settle()

  expect(ana.rejected.length).toBe(1)
  expect(ana.doc.getState().title).toBe("B")
  expect(undo.undoStack.length).toBe(0)
  // it never read that the step was gone while the view still showed the edit
  expect(heard).not.toContainEqual({ title: "X", steps: 0 })
  expect(heard.at(-1)).toEqual({ title: "B", steps: 0 })
})

it("canUndo and the manager's subscribers follow an edit that the log accepts with no change to the view", async () => {
  const { ana } = await twoClients()
  const undo = createUndoManager(ana.doc)
  let heard = 0
  undo.subscribe(() => {
    heard++
  })
  update(() => {
    keyedList(draft(ana.doc).tasks, "id").move("a", { after: "b" })
  })
  // an edit that is not recorded changes an item of the list the move guards while pending
  undo.withoutUndo(() => {
    update(() => {
      ;(keyedList(draft(ana.doc).tasks, "id").get("a") as Task).title = "A2"
    })
  })
  expect(undo.canUndo).toBe(false)
  heard = 0
  const view = ana.doc.getState()
  await ana.doc.whenSynced()
  await settle()

  // the log took both as they were: the view is the same, and the move can be undone by key now
  expect(ana.doc.getState()).toBe(view)
  expect(undo.canUndo).toBe(true)
  expect(heard).toBeGreaterThan(0)
  expect(undo.undo().kind).toBe("applied")
  expect(ids(ana.doc)).toEqual(["a", "b"])
})
