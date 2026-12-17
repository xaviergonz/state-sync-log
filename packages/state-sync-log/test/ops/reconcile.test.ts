import { describe, expect, it } from "vitest"
import type { StateSyncLogJSONObject } from "../../src/contracts/json"
import { applyOps } from "../../src/ops/applyOps"
import { computeReconcileOps } from "../../src/ops/reconcile"

function expectReconciles(current: StateSyncLogJSONObject, target: StateSyncLogJSONObject) {
  const ops = computeReconcileOps(current, target)
  expect(applyOps(current, ops)).toStrictEqual(target)
  return ops
}

describe("computeReconcileOps", () => {
  it("produces no ops for equal references", () => {
    const state = { a: 1, b: { c: [1, 2] } }
    expect(computeReconcileOps(state, state)).toEqual([])
  })

  it("sets changed and new keys and deletes missing ones", () => {
    const ops = expectReconciles({ a: 1, b: 2, c: 3 }, { a: 1, b: 3, d: 4 })
    expect(ops).toEqual([
      { kind: "delete", path: [], key: "c" },
      { kind: "set", path: [], key: "b", value: 3 },
      { kind: "set", path: [], key: "d", value: 4 },
    ])
  })

  it("recurses into nested objects and touches only what changed", () => {
    const ops = expectReconciles(
      { level1: { level2: { value: "deep", array: [1, 2, 3] }, other: 1 } },
      { level1: { level2: { value: "deeper", array: [1, 2, 3, 4] }, other: 1 } }
    )
    expect(ops).toEqual([
      { kind: "set", path: ["level1", "level2"], key: "value", value: "deeper" },
      {
        kind: "splice",
        path: ["level1", "level2", "array"],
        index: 3,
        deleteCount: 0,
        inserts: [4],
      },
    ])
  })

  it("shrinks and grows arrays", () => {
    expectReconciles({ list: [1, 2, 3, 4] }, { list: [1, 2] })
    expectReconciles({ list: [1] }, { list: [1, 2, 3] })
    expectReconciles({ list: [1, 2, 3] }, { list: [] })
  })

  it("replaces array elements whose type changed", () => {
    expectReconciles({ list: [1, { a: 1 }, [1]] }, { list: [{ a: 1 }, [2], "x"] })
  })

  it("replaces a value whose kind changed", () => {
    expectReconciles({ a: { b: 1 } }, { a: [1] })
    expectReconciles({ a: [1] }, { a: null })
    expectReconciles({ a: null }, { a: { b: 1 } })
  })

  it("works on array roots", () => {
    expectReconciles([{ a: 1 }, { a: 2 }], [{ a: 1 }, { a: 3 }, { a: 4 }])
  })

  it("refuses to change the kind of the root", () => {
    expect(() => computeReconcileOps({ a: 1 }, [1])).toThrow()
  })
})
