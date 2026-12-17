import { expect, it } from "vitest"
import { createUndoManager, withoutUndo } from "../../src/undo"
import { settle } from "../utils"
import { twoClients } from "./helpers"

/** A function that returns a promise, hidden from the types: the check at run time is tested. */
function thenable(run: () => void): () => never {
  return (() => {
    run()
    return Promise.resolve()
  }) as () => never
}

it("withoutUndo throws a TypeError for a function that returns a thenable, with recording back on", async () => {
  const { ana } = (await twoClients()).docs
  const undo = createUndoManager(ana)
  expect(() =>
    undo.withoutUndo(thenable(() => ana.emit([{ kind: "set", path: [], key: "count", value: 1 }])))
  ).toThrow(TypeError)
  // what it emitted was not recorded, and what comes after it is
  expect(undo.undoStack).toHaveLength(0)
  ana.emit([{ kind: "set", path: [], key: "count", value: 2 }])
  expect(undo.undoStack).toHaveLength(1)
  await settle()
})

it("withGroup throws a TypeError for a function that returns a thenable, with the group ended", async () => {
  const { ana } = (await twoClients()).docs
  const undo = createUndoManager(ana)
  expect(() =>
    undo.withGroup(thenable(() => ana.emit([{ kind: "set", path: [], key: "count", value: 1 }])))
  ).toThrow(TypeError)
  expect(undo.undoStack).toHaveLength(1)
  // the group ended: the next edit is a step of its own
  ana.emit([{ kind: "set", path: [], key: "count", value: 2 }])
  expect(undo.undoStack).toHaveLength(2)
  await settle()
})

it("a group's run throws a TypeError for a function that returns a thenable, and the group goes on", async () => {
  const { ana } = (await twoClients()).docs
  const undo = createUndoManager(ana)
  const group = undo.createGroup()
  expect(() =>
    group.run(thenable(() => ana.emit([{ kind: "set", path: [], key: "count", value: 1 }])))
  ).toThrow(TypeError)
  // the run is over: an edit outside it is a step of its own
  ana.emit([{ kind: "set", path: [], key: "title", value: "X" }])
  expect(undo.undoStack).toHaveLength(2)
  group.end()
  await settle()
})

it("a group's run after the group ended throws a TypeError", async () => {
  const { ana } = (await twoClients()).docs
  const group = createUndoManager(ana).createGroup()
  group.end()
  expect(() => group.run(() => 1)).toThrow(TypeError)
})

it("the withoutUndo function runs without recording when the document has a manager, and plainly when it has none", async () => {
  const { ana } = (await twoClients()).docs
  expect(
    withoutUndo(ana, () => ana.emit([{ kind: "set", path: [], key: "count", value: 1 }]).id)
  ).toEqual(expect.any(String))
  expect(ana.getState().count).toBe(1)

  const undo = createUndoManager(ana)
  expect(withoutUndo(ana, () => "result")).toBe("result")
  withoutUndo(ana, () => ana.emit([{ kind: "set", path: [], key: "count", value: 2 }]))
  expect(ana.getState().count).toBe(2)
  expect(undo.undoStack).toHaveLength(0)
  ana.emit([{ kind: "set", path: [], key: "count", value: 3 }])
  expect(undo.undoStack).toHaveLength(1)

  // a thenable is refused with a manager and without one
  const later = thenable(() => {})
  expect(() => withoutUndo(ana, later)).toThrow(TypeError)
  undo.dispose()
  expect(() => withoutUndo(ana, later)).toThrow(TypeError)
  await settle()
})

it("the scopes refuse a function that returns a promise in their types", async () => {
  const { ana } = (await twoClients()).docs
  const undo = createUndoManager(ana)
  const later = async () => 1
  // @ts-expect-error a promise is refused
  expect(() => undo.withoutUndo(later)).toThrow(TypeError)
  // @ts-expect-error a promise is refused
  expect(() => undo.withGroup(later)).toThrow(TypeError)
  // @ts-expect-error a promise is refused
  expect(() => undo.createGroup().run(later)).toThrow(TypeError)
  // @ts-expect-error a promise is refused
  expect(() => withoutUndo(ana, later)).toThrow(TypeError)
  // what they return is inferred
  const count: number = undo.withoutUndo(() => 1)
  const title: string = withoutUndo(ana, () => "t")
  const nothing: void = undo.withGroup(() => {})
  expect([count, title, nothing]).toEqual([1, "t", undefined])
})
