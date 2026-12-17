import { expect, expectTypeOf, it } from "vitest"
import { failValidation } from "../../src/index"
import { createUndoManager, type StateSyncLogUndoFailure } from "../../src/undo"
import { settle } from "../utils"
import { type Tasks, twoClients } from "./helpers"

it("the stacks give frozen snapshots of each step with only its kind and txIds", async () => {
  const { ana } = (await twoClients()).docs
  const undo = createUndoManager(ana, {
    attachedState: {
      save: () => ({ caret: 1 }),
      // typed from what save returns; the manager's type does not carry it
      restore: (saved) => expectTypeOf(saved).toEqualTypeOf<{ caret: number }>(),
    },
  })
  const tx = ana.emit([{ kind: "set", path: [], key: "count", value: 1 }])
  await settle()

  const stack = undo.undoStack
  expect(Object.isFrozen(stack)).toBe(true)
  expect(stack).toEqual([{ kind: "edit", txIds: [tx.id] }])
  const [step] = stack
  expect(Object.keys(step).sort()).toEqual(["kind", "txIds"])
  expect(Object.isFrozen(step)).toBe(true)
  expect(Object.isFrozen(step.txIds)).toBe(true)
})

it("a step gives the same snapshot while its txs do not change, and a new one when they do", async () => {
  const { ana } = (await twoClients()).docs
  const undo = createUndoManager(ana)
  ana.emit([{ kind: "set", path: [], key: "count", value: 1 }])
  const group = undo.createGroup()
  group.run(() => ana.emit([{ kind: "set", path: [], key: "title", value: "G1" }]))

  const stack = undo.undoStack
  // read again with no change: the same array
  expect(undo.undoStack).toBe(stack)
  const [first, grouped] = stack

  // the group's step gets another tx: the stack and that step are new, the other step is not
  group.run(() => ana.emit([{ kind: "set", path: [], key: "title", value: "G2" }]))
  group.end()
  const after = undo.undoStack
  expect(after).not.toBe(stack)
  expect(after[0]).toBe(first)
  expect(after[1]).not.toBe(grouped)
  expect(after[1].txIds).toHaveLength(2)

  // the step undone is the snapshot the stack showed, and it is the same on the redo stack
  const result = undo.undo()
  expect(result.kind === "applied" && result.step).toBe(after[1])
  await settle()
  expect(undo.undoStack[0]).toBe(first)
})

it("a failure gives the snapshot of the step its undo inverted", async () => {
  let refuse = false
  const validate = (state: Tasks) => {
    if (refuse && state.count === 0) {
      failValidation("not 0")
    }
  }
  const { ana } = await twoClients({ validate })
  const undo = createUndoManager(ana.doc)
  const failures: StateSyncLogUndoFailure[] = []
  undo.subscribeFailure((failure) => failures.push(failure))
  // the edit is not decided when it is undone: the undo is written again when it is
  ana.line.setOnline(false)
  await settle()
  ana.doc.emit([{ kind: "set", path: [], key: "count", value: 1 }])
  const [step] = undo.undoStack
  expect(undo.undo().kind).toBe("applied")
  refuse = true
  ana.line.setOnline(true)
  await settle()

  expect(failures).toHaveLength(1)
  expect(failures[0].step).toBe(step)
  expect(Object.isFrozen(failures[0].step)).toBe(true)
})
