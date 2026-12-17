import { expect, it } from "vitest"
import { createOps, setIf, setIfMissing } from "../../src/index"

it("setIf and setIfMissing refuse undefined as the value and change nothing", () => {
  const base: { a?: number } = { a: 5 }
  const { nextState, ops } = createOps(base, (d) => {
    // the condition is met: it would have deleted the property without one
    expect(() => setIf(() => d.a, { "==": 5 }, undefined as never)).toThrow("requires a value")
    // the condition is not met: it would have recorded a setIf with no value
    expect(() => setIf(() => d.a, { "==": 7 }, undefined as never)).toThrow("requires a value")
    expect(() => setIfMissing(() => d.a, undefined as never)).toThrow("requires a value")
  })
  expect(nextState).toBe(base)
  expect(ops).toEqual([])
})
