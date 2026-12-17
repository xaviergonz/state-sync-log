import { expect, it } from "vitest"
import { failValidation } from "../../src/index"
import { createUndoManager } from "../../src/undo"
import { settle } from "../utils"
import { type Tasks, twoClients } from "./helpers"

it("a skipped step says it is inapplicable when its guards fail now", async () => {
  const { ana, luis } = (await twoClients()).docs
  const undo = createUndoManager(ana)
  ana.emit([{ kind: "set", path: [], key: "count", value: 1 }])
  ana.emit([{ kind: "set", path: [], key: "title", value: "X" }])
  await settle()
  // Luis changes the title since: its undo would overwrite his edit
  luis.emit([{ kind: "set", path: [], key: "title", value: "Luis" }])
  await settle()
  const [countStep, titleStep] = undo.undoStack

  const result = undo.undo()
  expect(result).toMatchObject({ kind: "applied", step: countStep })
  expect(result.skipped).toEqual([{ step: titleStep, reason: "inapplicable" }])
  expect(result.skipped[0].step).toBe(titleStep)

  // nothing left that applies: the same reason, from the top
  const nothing = undo.undo()
  expect(nothing).toEqual({
    kind: "nothing",
    skipped: [{ step: titleStep, reason: "inapplicable" }],
  })
})

it("a skipped step says the error code its undo was refused with", async () => {
  let refuseTitle = false
  const validate = (state: Tasks) => {
    if (refuseTitle && state.title === "B") {
      failValidation("not B")
    }
  }
  const { ana } = await twoClients({ validate })
  const undo = createUndoManager(ana.doc)
  ana.doc.emit([{ kind: "set", path: [], key: "count", value: 1 }])
  ana.doc.emit([{ kind: "set", path: [], key: "title", value: "X" }])
  await settle()
  refuseTitle = true
  const [countStep, titleStep] = undo.undoStack

  // canUndo does not run the validator: the step it found is refused by it
  expect(undo.canUndo).toBe(true)
  const result = undo.undo()
  expect(result).toMatchObject({ kind: "applied", step: countStep })
  expect(result.skipped).toEqual([{ step: titleStep, reason: "validation" }])
})
