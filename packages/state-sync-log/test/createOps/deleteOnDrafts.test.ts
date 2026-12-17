import { expect, it } from "vitest"
import { applyOps, createOps } from "../../src/index"

it("deleting an item of a list throws and leaves the list as it was", () => {
  const base = { l: [1, 2, 3] }
  const { nextState, ops } = createOps(base, (d) => {
    expect(() => {
      delete d.l[0]
    }).toThrow("Remove them with splice")
    expect(d.l).toEqual([1, 2, 3])
  })
  expect(nextState).toBe(base)
  expect(ops).toEqual([])
})

it("deleting a key an object only inherits changes nothing and records nothing", () => {
  const base: Record<string, unknown> = { a: 1 }
  const { nextState, ops } = createOps(base, (d) => {
    const keys = d as { toString?: unknown; hasOwnProperty?: unknown }
    delete keys.toString
    delete keys.hasOwnProperty
  })
  expect(nextState).toBe(base)
  expect(ops).toEqual([])
})

it("deleting an own property still records a delete", () => {
  const base: Record<string, unknown> = { a: 1, toString: "own" }
  const { nextState, ops } = createOps(base, (d) => {
    delete (d as { toString?: unknown }).toString
  })
  expect(nextState).toEqual({ a: 1 })
  expect(ops).toEqual([{ kind: "delete", path: [], key: "toString" }])
  expect(applyOps(base, ops)).toEqual(nextState)
})
