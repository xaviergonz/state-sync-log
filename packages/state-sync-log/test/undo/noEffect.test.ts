import { expect, it } from "vitest"
import type { StateSyncLogOp } from "../../src/index"
import { createUndoManager, type StateSyncLogUndoFailure } from "../../src/undo"
import { settle } from "../utils"
import { converged, openStore, twoClients } from "./helpers"

it.each<[string, StateSyncLogOp]>([
  ["an unmet setIf", { kind: "setIf", path: [], key: "count", if: { "==": 99 }, value: 1 }],
  ["a set of the value already there", { kind: "set", path: [], key: "title", value: "B" }],
])("%s after an undo is not a step: the redo stack keeps the undone edit", async (_, noOp) => {
  const { ana } = await twoClients()
  const undo = createUndoManager(ana.doc)
  ana.doc.emit([{ kind: "set", path: [], key: "title", value: "X" }])
  await settle()
  expect(undo.undo().kind).toBe("applied")
  await settle()
  ana.doc.emit([noOp])
  expect(undo.undoStack.length).toBe(0)
  await settle()
  expect(undo.undoStack.length).toBe(0)
  expect(undo.canRedo).toBe(true)
  expect(undo.redo().kind).toBe("applied")
  await settle()
  expect(ana.doc.getState().title).toBe("X")
})

it("undo after a set of the value already there undoes the edit before it", async () => {
  const { ana } = await twoClients()
  const undo = createUndoManager(ana.doc)
  ana.doc.emit([{ kind: "set", path: [], key: "count", value: 3 }])
  await settle()
  ana.doc.emit([{ kind: "set", path: [], key: "title", value: "B" }])
  await settle()
  expect(undo.undoStack.length).toBe(1)
  expect(undo.undo().kind).toBe("applied")
  await settle()
  expect(ana.doc.getState()).toMatchObject({ count: 0, title: "B" })
})

type TopSet = Extract<StateSyncLogOp, { kind: "set" | "setIf" }> & { key: "count" | "title" }

it.each<[string, TopSet, TopSet]>([
  [
    "setIf that only has an effect",
    { kind: "setIf", path: [], key: "count", if: { "==": 1 }, value: 2 },
    { kind: "set", path: [], key: "count", value: 1 },
  ],
  [
    "set of the value there that has an effect",
    { kind: "set", path: [], key: "title", value: "B" },
    { kind: "set", path: [], key: "title", value: "Luis" },
  ],
])("an offline %s once another client's edit is ordered first becomes a step, and its undo gives that edit back", async (_, mine, theirs) => {
  const { ana, luis } = await twoClients()
  const undo = createUndoManager(ana.doc)
  ana.line.setOnline(false)
  await settle()
  ana.doc.emit([mine])
  expect(undo.undoStack.length).toBe(0)
  luis.doc.emit([theirs])
  await settle()
  ana.line.setOnline(true)
  await settle()
  expect(ana.doc.getState()[mine.key]).toBe(mine.value)
  expect(undo.undoStack.length).toBe(1)
  expect(undo.undo().kind).toBe("applied")
  await settle()
  expect(luis.doc.getState()[theirs.key]).toBe(theirs.value)
  expect((await converged(ana.doc, luis.doc)).same).toBe(true)
})

it("an offline add to a set undone before another client added the same value first leaves no step and fails as its edit failed", async () => {
  const env = await openStore<{ tags: string[] }>({ tags: [] })
  const ana = await env.open()
  const luis = await env.open()
  const undo = createUndoManager(ana.doc)
  const failures: StateSyncLogUndoFailure[] = []
  undo.subscribeFailure((failure) => failures.push(failure))
  ana.line.setOnline(false)
  await settle()
  ana.doc.emit([{ kind: "addToSet", path: ["tags"], value: "q" }])
  expect(undo.undo().kind).toBe("applied")
  luis.doc.emit([{ kind: "addToSet", path: ["tags"], value: "q" }])
  await settle()
  ana.line.setOnline(true)
  await settle()
  await settle()
  expect(undo.undoStack.length).toBe(0)
  expect(undo.redoStack.length).toBe(0)
  expect(failures.map(({ reason, restored }) => ({ reason, restored }))).toEqual([
    { reason: "originalFailed", restored: false },
  ])
  expect(luis.doc.getState().tags).toEqual(["q"])
  expect((await converged(ana.doc, luis.doc)).same).toBe(true)
})

it("an edit of a group whose step is stacked, with no effect until another client's edit is ordered first, empties the redo stack once it has one", async () => {
  const { ana, luis } = await twoClients()
  const undo = createUndoManager(ana.doc)
  ana.doc.emit([{ kind: "set", path: [], key: "count", value: 1 }])
  await settle()
  const group = undo.createGroup()
  try {
    group.run(() => ana.doc.emit([{ kind: "set", path: [], key: "title", value: "G" }]))
    await settle()
    // the group's step no longer applies: undo skips it and undoes the edit under it
    luis.doc.emit([{ kind: "set", path: [], key: "title", value: "Luis" }])
    await settle()
    expect(undo.undo().kind).toBe("applied")
    await settle()
    expect(undo.redoStack.length).toBe(1)
    ana.line.setOnline(false)
    await settle()
    group.run(() =>
      ana.doc.emit([{ kind: "setIf", path: [], key: "count", if: { "==": 5 }, value: 6 }])
    )
    expect(undo.redoStack.length).toBe(1)
    luis.doc.emit([{ kind: "set", path: [], key: "count", value: 5 }])
    await settle()
    ana.line.setOnline(true)
    await settle()
    expect(ana.doc.getState().count).toBe(6)
    expect(undo.redoStack.length).toBe(0)
  } finally {
    group.end()
  }
})

it("an edit of an undone group step that gets an effect once another client's edit is ordered first leaves the undo on the redo stack", async () => {
  const { ana, luis } = await twoClients()
  const undo = createUndoManager(ana.doc)
  ana.line.setOnline(false)
  await settle()
  const group = undo.createGroup()
  try {
    group.run(() => ana.doc.emit([{ kind: "set", path: [], key: "title", value: "G" }]))
    group.run(() =>
      ana.doc.emit([{ kind: "setIf", path: [], key: "count", if: { "==": 5 }, value: 6 }])
    )
  } finally {
    group.end()
  }
  expect(undo.undo().kind).toBe("applied")
  expect(undo.redoStack.length).toBe(1)
  luis.doc.emit([{ kind: "set", path: [], key: "count", value: 5 }])
  await settle()
  ana.line.setOnline(true)
  await settle()
  await settle()
  expect(undo.redoStack.length).toBe(1)
})

it("an edit of a group whose step had no effect yet, made after another step went on the stack, is undone before that step", async () => {
  const { ana } = await twoClients()
  const undo = createUndoManager(ana.doc)
  const group = undo.createGroup()
  try {
    group.run(() =>
      ana.doc.emit([{ kind: "setIf", path: [], key: "count", if: { "==": 5 }, value: 6 }])
    )
    ana.doc.emit([{ kind: "set", path: [], key: "title", value: "K" }])
    group.run(() => ana.doc.emit([{ kind: "set", path: [], key: "count", value: 7 }]))
  } finally {
    group.end()
  }
  await settle()
  expect(undo.undo().kind).toBe("applied")
  await settle()
  expect(ana.doc.getState()).toMatchObject({ count: 0, title: "K" })
})

it("an edit of a group made after an edit outside it that had no effect yet is undone before that edit, once it has one", async () => {
  const { ana, luis } = await twoClients()
  const undo = createUndoManager(ana.doc)
  ana.line.setOnline(false)
  await settle()
  const group = undo.createGroup()
  try {
    group.run(() => ana.doc.emit([{ kind: "set", path: [], key: "title", value: "G" }]))
    ana.doc.emit([{ kind: "setIf", path: [], key: "count", if: { "==": 5 }, value: 6 }])
    group.run(() => ana.doc.emit([{ kind: "set", path: ["meta"], key: "x", value: 1 }]))
  } finally {
    group.end()
  }
  luis.doc.emit([{ kind: "set", path: [], key: "count", value: 5 }])
  await settle()
  ana.line.setOnline(true)
  await settle()
  expect(undo.undoStack.length).toBe(3)
  expect(undo.undo().kind).toBe("applied")
  await settle()
  expect(ana.doc.getState()).toMatchObject({ title: "G", count: 6, meta: {} })
})

it("an edit of a group whose step had no effect yet, made after another edit that was undone since, is a step of its own", async () => {
  const { ana, luis } = await twoClients()
  const undo = createUndoManager(ana.doc)
  ana.line.setOnline(false)
  await settle()
  const group = undo.createGroup()
  try {
    group.run(() =>
      ana.doc.emit([{ kind: "setIf", path: [], key: "count", if: { "==": 5 }, value: 6 }])
    )
    ana.doc.emit([{ kind: "set", path: [], key: "title", value: "K" }])
    expect(undo.undo().kind).toBe("applied")
    group.run(() => ana.doc.emit([{ kind: "set", path: ["meta"], key: "x", value: 1 }]))
  } finally {
    group.end()
  }
  luis.doc.emit([{ kind: "set", path: [], key: "count", value: 5 }])
  await settle()
  ana.line.setOnline(true)
  await settle()
  await settle()
  expect(undo.undoStack.length).toBe(2)
})

it("clearing the undo stack drops a group's decided step that had no effect: the group's next edit is a step of its own", async () => {
  const { ana } = await twoClients()
  const undo = createUndoManager(ana.doc)
  const group = undo.createGroup()
  try {
    group.run(() =>
      ana.doc.emit([{ kind: "setIf", path: [], key: "count", if: { "==": 5 }, value: 6 }])
    )
    await settle()
    undo.clearUndoStack()
    const tx = group.run(() => ana.doc.emit([{ kind: "set", path: [], key: "title", value: "G" }]))
    expect(undo.undoStack.map(({ txIds }) => txIds)).toEqual([[tx.id]])
  } finally {
    group.end()
  }
})

it("an edit with no effect yet, made after an undo and dropped by clearing the undo stack, still empties the redo stack when it gets an effect", async () => {
  const { ana, luis } = await twoClients()
  const undo = createUndoManager(ana.doc)
  ana.doc.emit([{ kind: "set", path: [], key: "title", value: "X" }])
  await settle()
  expect(undo.undo().kind).toBe("applied")
  await settle()
  ana.line.setOnline(false)
  await settle()
  ana.doc.emit([{ kind: "setIf", path: [], key: "count", if: { "==": 5 }, value: 6 }])
  undo.clearUndoStack()
  expect(undo.redoStack.length).toBe(1)
  luis.doc.emit([{ kind: "set", path: [], key: "count", value: 5 }])
  await settle()
  ana.line.setOnline(true)
  await settle()
  expect(ana.doc.getState().count).toBe(6)
  expect(undo.redoStack.length).toBe(0)
})

it("an edit with no effect yet, made before an undo, leaves that undo on the redo stack when it gets an effect", async () => {
  const { ana, luis } = await twoClients()
  const undo = createUndoManager(ana.doc)
  ana.line.setOnline(false)
  await settle()
  ana.doc.emit([{ kind: "setIf", path: [], key: "count", if: { "==": 5 }, value: 6 }])
  ana.doc.emit([{ kind: "set", path: [], key: "title", value: "K" }])
  expect(undo.undo().kind).toBe("applied")
  luis.doc.emit([{ kind: "set", path: [], key: "count", value: 5 }])
  await settle()
  ana.line.setOnline(true)
  await settle()
  await settle()
  expect(undo.undoStack.length).toBe(1)
  expect(undo.redoStack.length).toBe(1)
  expect(undo.redo().kind).toBe("applied")
  await settle()
  expect(ana.doc.getState()).toMatchObject({ count: 6, title: "K" })
  expect((await converged(ana.doc, luis.doc)).same).toBe(true)
})
