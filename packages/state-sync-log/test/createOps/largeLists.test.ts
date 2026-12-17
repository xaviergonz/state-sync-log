import { expect, it } from "vitest"
import { applyOps, createOps, reconcile, replace } from "../../src/index"

// more items than a function call takes arguments in this engine
const MANY = 200_000

it("reverses, replaces and reconciles a list of any length in a recipe", () => {
  const numbers = Array.from({ length: MANY }, (_, i) => i)
  const base: { list: number[] } = { list: numbers }

  const reversed = createOps(base, (draft) => {
    draft.list.reverse()
  })
  expect(reversed.nextState.list[0]).toBe(MANY - 1)
  expect(applyOps(base, reversed.ops)).toStrictEqual(reversed.nextState)

  const empty: { list: number[] } = { list: [] }
  const replaced = createOps(empty, (draft) => {
    replace(draft.list, numbers)
  })
  expect(applyOps(empty, replaced.ops)).toStrictEqual(base)

  const reconciled = createOps(empty, (draft) => {
    reconcile(draft, base)
  })
  expect(applyOps(empty, reconciled.ops)).toStrictEqual(base)
})
