import { expect, it } from "vitest"
import { createUndoManager, type StateSyncLogUndoManager } from "../../src/undo"
import { settle } from "../utils"
import { twoClients } from "./helpers"

/** The internal steps of the undo stack, bottom to top (what the application sees are snapshots). */
function undoSteps(undo: StateSyncLogUndoManager): unknown[] {
  return (undo as unknown as { undoSteps: unknown[] }).undoSteps
}

/** How many steps are reachable from `step` through what each one inverts. */
function chainLength(step: unknown): number {
  let length = 0
  for (let at = step as { reverts: unknown } | null; at !== null; length++) {
    at = at.reverts as { reverts: unknown } | null
  }
  return length
}

it("undo and redo cycles keep no growing chain of old steps once they are decided", async () => {
  const { ana } = (await twoClients()).docs
  const undo = createUndoManager(ana, { maxSteps: 1 })
  ana.emit([{ kind: "set", path: [], key: "count", value: 1 }])
  await ana.whenSynced()
  for (let i = 0; i < 30; i++) {
    expect(undo.undo().kind).toBe("applied")
    await ana.whenSynced()
    expect(undo.redo().kind).toBe("applied")
    await ana.whenSynced()
  }
  await settle()
  expect(ana.getState().count).toBe(1)
  expect(undo.undoStack.length).toBe(1)
  // the step on the stack, and at most the one it inverts while that is not decided
  expect(chainLength(undoSteps(undo)[0])).toBeLessThanOrEqual(2)
  // it can still be undone
  expect(undo.undo().kind).toBe("applied")
  expect(ana.getState().count).toBe(0)
})

it("a step of a group that was undone and redone before the group ended lets go of its states once decided", async () => {
  const { ana } = (await twoClients()).docs
  const undo = createUndoManager(ana)
  const group = undo.createGroup()
  group.run(() => ana.emit([{ kind: "set", path: [], key: "title", value: "X" }]))
  await ana.whenSynced()
  expect(undo.undo().kind).toBe("applied")
  expect(undo.redo().kind).toBe("applied")
  group.run(() => ana.emit([{ kind: "set", path: [], key: "count", value: 1 }]))
  group.end()
  await ana.whenSynced()
  await settle()

  // the edit the redo goes back to keeps only the plan of its undo, not the state it was made on
  const redo = undoSteps(undo)[0] as {
    kind: string
    edit: { txs: { before: unknown }[] }
  }
  expect(redo.kind).toBe("redo")
  expect(redo.edit.txs.map(({ before }) => before)).toEqual([null])
})
