import { expect, it } from "vitest"
import { StateSyncLogError } from "../../src/index"
import { createUndoManager } from "../../src/undo"
import { readOnlyWhile, settle } from "../utils"
import { twoClients } from "./helpers"

it("while the document is read-only nothing can be undone or redone and the stacks stay as they are", async () => {
  const { ana } = await twoClients()
  const undo = createUndoManager(ana.doc)
  ana.doc.emit([{ kind: "set", path: [], key: "count", value: 1 }])
  ana.doc.emit([{ kind: "set", path: [], key: "count", value: 2 }])
  await ana.doc.whenSynced()
  expect(undo.undo().kind).toBe("applied")
  await ana.doc.whenSynced()
  await settle()
  const undoStack = undo.undoStack
  const redoStack = undo.redoStack
  let heard = 0
  undo.subscribe(() => {
    heard++
  })

  // the server takes the permission away: the next append tells, and the reads say so after it
  const append = ana.line.append
  let denied = false
  ana.line.sync = readOnlyWhile(ana.line.sync, () => denied)
  ana.line.append = () => {
    denied = true
    return Promise.reject(new StateSyncLogError("unauthorized"))
  }
  undo.withoutUndo(() => ana.doc.emit([{ kind: "set", path: ["meta"], key: "x", value: 1 }]))
  await settle()
  expect(ana.doc.getStatus().readOnly).toBe(true)
  expect(heard).toBeGreaterThan(0)
  expect(undo.undoStack).toEqual(undoStack)
  expect(undo.redoStack).toEqual(redoStack)

  expect(undo.canUndo).toBe(false)
  expect(undo.canRedo).toBe(false)
  const state = ana.doc.getState()
  expect(undo.undo()).toEqual({ kind: "nothing", skipped: [] })
  expect(undo.redo()).toEqual({ kind: "nothing", skipped: [] })
  expect(ana.doc.getState()).toBe(state)
  expect(undo.undoStack).toEqual(undoStack)
  expect(undo.redoStack).toEqual(redoStack)

  // it comes back
  heard = 0
  ana.line.append = append
  denied = false
  ana.doc.resync()
  await settle()
  expect(ana.doc.getStatus().readOnly).toBe(false)
  expect(heard).toBeGreaterThan(0)
  expect(undo.canUndo).toBe(true)
  expect(undo.canRedo).toBe(true)
  expect(undo.undo().kind).toBe("applied")
  expect(ana.doc.getState().count).toBe(0)
})

it("a manager subscriber hears when the read-only permission changes, with nothing else changing", async () => {
  const { ana } = await twoClients()
  const undo = createUndoManager(ana.doc)
  ana.doc.emit([{ kind: "set", path: [], key: "count", value: 1 }])
  await ana.doc.whenSynced()
  await settle()
  const heard: boolean[] = []
  undo.subscribe(() => {
    heard.push(undo.canUndo)
  })
  // the permission is taken away by the answer of a read, which changes nothing else
  let denied = true
  ana.line.sync = readOnlyWhile(ana.line.sync, () => denied)
  ana.doc.resync()
  await settle()
  expect(ana.doc.getStatus().readOnly).toBe(true)
  expect(heard).toEqual([false])

  denied = false
  ana.doc.resync()
  await settle()
  expect(ana.doc.getStatus().readOnly).toBe(false)
  expect(heard).toEqual([false, true])
})
