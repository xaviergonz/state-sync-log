import { expect, it } from "vitest"
import { createUndoManager } from "../../src/undo"
import { settle } from "../utils"
import { twoClients } from "./helpers"

it("the manager's methods work detached from it", async () => {
  const { ana } = (await twoClients()).docs
  const manager = createUndoManager(ana)
  const {
    undo,
    redo,
    withoutUndo,
    withGroup,
    createGroup,
    clearUndoStack,
    clearRedoStack,
    subscribe,
    subscribeFailure,
    dispose,
  } = manager
  let heard = 0
  subscribe(() => {
    heard++
  })
  subscribeFailure(() => {})

  ana.emit([{ kind: "set", path: [], key: "count", value: 1 }])
  withoutUndo(() => ana.emit([{ kind: "set", path: [], key: "title", value: "quiet" }]))
  withGroup(() => {
    ana.emit([{ kind: "set", path: [], key: "count", value: 2 }])
    ana.emit([{ kind: "set", path: [], key: "count", value: 3 }])
  })
  expect(manager.undoStack).toHaveLength(2)
  expect(heard).toBeGreaterThan(0)

  expect(undo().kind).toBe("applied")
  expect(ana.getState().count).toBe(1)
  expect(redo().kind).toBe("applied")
  expect(ana.getState().count).toBe(3)
  expect(undo().kind).toBe("applied")

  const group = createGroup()
  const { run, end } = group
  run(() => ana.emit([{ kind: "set", path: [], key: "count", value: 4 }]))
  run(() => ana.emit([{ kind: "set", path: [], key: "count", value: 5 }]))
  end()
  expect(manager.undoStack).toHaveLength(2)
  expect(manager.redoStack).toHaveLength(0)

  expect(undo().kind).toBe("applied")
  expect(ana.getState().count).toBe(1)
  clearRedoStack()
  expect(manager.redoStack).toHaveLength(0)
  clearUndoStack()
  expect(manager.undoStack).toHaveLength(0)

  dispose()
  // disposed of: the document can have another manager
  createUndoManager(ana).dispose()
  await settle()
})
