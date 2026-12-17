import { expect, it } from "vitest"
import { applyOps, failValidation, type StateSyncLogOp } from "../../src/index"
import { trackedValidatorOf } from "../../src/validation/trackedValidator"

it("a validator that uses previous runs for a tx that changes nothing", () => {
  type S = { n: number }
  const tracked = trackedValidatorOf<S>((s, { previous }) => {
    if (s === previous) {
      failValidation("no change")
    }
  })
  let state: S = { n: 0 }
  const next = applyOps(state, [{ kind: "set", path: [], key: "n", value: 1 } as StateSyncLogOp])
  expect(tracked(next, state, [])).toBeNull()
  state = next
  const ops = [{ kind: "expect", path: ["n"], value: 1 } as StateSyncLogOp]
  const same = applyOps(state, ops)
  expect(same).toBe(state)
  expect(tracked(same, state, ops)?.message).toBe("no change")
})
