import { describe, expect, it } from "vitest"
import { StateSyncLogError } from "../../src/contracts/error"
import { applyOps, applyOpsCopyOnWrite, OpError } from "../../src/ops/applyOps"
import type { StateSyncLogOp } from "../../src/ops/ops"

function apply<State extends object>(state: State, ops: StateSyncLogOp[]) {
  const snapshot = JSON.stringify(state)
  const result = applyOpsCopyOnWrite(state, ops)
  // the input is never mutated
  expect(JSON.stringify(state)).toBe(snapshot)
  // resolved ops give the same result, and inverse ops give the input back
  expect(applyOps(state, result.resolvedOps)).toStrictEqual(result.state)
  expect(applyOps(result.state, result.inverseOps)).toStrictEqual(state)
  return result
}

describe("applyOps", () => {
  it("sets and deletes object keys", () => {
    const state = { a: 1, nested: { b: 2 } }
    const { state: next, inverseOps } = apply(state, [
      { kind: "set", path: [], key: "a", value: 10 },
      { kind: "set", path: ["nested"], key: "c", value: 3 },
      { kind: "delete", path: ["nested"], key: "b" },
    ])
    expect(next).toStrictEqual({ a: 10, nested: { c: 3 } })
    expect(inverseOps).toEqual([
      { kind: "set", path: ["nested"], key: "b", value: 2 },
      { kind: "delete", path: ["nested"], key: "c" },
      { kind: "set", path: [], key: "a", value: 1 },
    ])
  })

  it("keeps the identity of what it does not touch", () => {
    const state = { touched: { a: 1 }, untouched: { b: [1, 2] }, list: [{ x: 1 }, { x: 2 }] }
    const { state: next } = apply(state, [
      { kind: "set", path: ["touched"], key: "a", value: 2 },
      { kind: "set", path: ["list", 1], key: "x", value: 3 },
    ])
    expect(next).not.toBe(state)
    expect(next.untouched).toBe(state.untouched)
    expect(next.list[0]).toBe(state.list[0])
    expect(next.list[1]).not.toBe(state.list[1])
  })

  it("returns the same state when nothing changes", () => {
    const state = { list: [1, 2], a: 1 }
    const result = apply(state, [
      { kind: "addToSet", path: ["list"], value: 2 },
      { kind: "deleteFromSet", path: ["list"], value: 9 },
      { kind: "delete", path: [], key: "missing" },
      { kind: "expect", path: ["a"], value: 1 },
    ])
    expect(result.state).toBe(state)
    expect(result.resolvedOps).toEqual([])
  })

  it("splices arrays", () => {
    const { state: next, resolvedOps } = apply({ list: [1, 2, 3, 4] }, [
      { kind: "splice", path: ["list"], index: 1, deleteCount: 2, inserts: [9, 8, 7] },
      { kind: "splice", path: ["list"], index: 100, deleteCount: 5, inserts: [0] },
    ])
    expect(next).toStrictEqual({ list: [1, 9, 8, 7, 4, 0] })
    // the second one is resolved to where it really landed
    expect(resolvedOps[1]).toEqual({
      kind: "splice",
      path: ["list"],
      index: 5,
      deleteCount: 0,
      inserts: [0],
      removed: [],
    })
    // and the first one says what it took out
    expect(resolvedOps[0]).toMatchObject({ deleteCount: 2, removed: [2, 3] })
  })

  it("sets array elements, and appends when the index is the length", () => {
    const { state: next } = apply({ list: [1, 2] }, [
      { kind: "set", path: ["list"], key: 0, value: 10 },
      { kind: "set", path: ["list"], key: 2, value: 3 },
    ])
    expect(next).toStrictEqual({ list: [10, 2, 3] })
  })

  it("resolves set operations into splices", () => {
    const { state: next, resolvedOps } = apply({ tags: ["a", "b", "a"] }, [
      { kind: "addToSet", path: ["tags"], value: "c" },
      { kind: "deleteFromSet", path: ["tags"], value: "a" },
    ])
    expect(next).toStrictEqual({ tags: ["b", "c"] })
    expect(resolvedOps.every((op) => op.kind === "splice")).toBe(true)
  })

  it("compares set members and expectations deeply", () => {
    const state = { items: [{ id: 1 }], config: { a: [1, 2] } }
    expect(apply(state, [{ kind: "addToSet", path: ["items"], value: { id: 1 } }]).state).toBe(
      state
    )
    expect(apply(state, [{ kind: "expect", path: ["config"], value: { a: [1, 2] } }]).state).toBe(
      state
    )
  })

  it("refuses a __proto__ key: it is not a valid key", () => {
    const state = { a: 1 } as Record<string, unknown>
    expect(() =>
      apply(state, [{ kind: "set", path: [], key: "__proto__", value: { polluted: true } }])
    ).toThrow(OpError)
    expect(Object.keys(state)).toEqual(["a"])
    expect(Object.getPrototypeOf(state)).toBe(Object.prototype)
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined()
  })

  const failing: [string, object, StateSyncLogOp[]][] = [
    ["a missing path", { a: {} }, [{ kind: "set", path: ["a", "b"], key: "c", value: 1 }]],
    ["a path through a primitive", { a: 1 }, [{ kind: "set", path: ["a"], key: "c", value: 1 }]],
    [
      "an index out of bounds in a path",
      { l: [{}] },
      [{ kind: "set", path: ["l", 1], key: "c", value: 1 }],
    ],
    ["a set that would leave a hole", { l: [1] }, [{ kind: "set", path: ["l"], key: 2, value: 1 }]],
    [
      "a set with a string key on an array",
      { l: [1] },
      [{ kind: "set", path: ["l"], key: "0", value: 1 }],
    ],
    [
      "a set with a numeric key on an object",
      { o: {} },
      [{ kind: "set", path: ["o"], key: 0, value: 1 }],
    ],
    ["a delete on an array", { l: [1] }, [{ kind: "delete", path: ["l"], key: "0" }]],
    [
      "a splice on an object",
      { o: {} },
      [{ kind: "splice", path: ["o"], index: 0, deleteCount: 0, inserts: [] }],
    ],
    [
      "a splice with a negative index",
      { l: [1] },
      [{ kind: "splice", path: ["l"], index: -1, deleteCount: 0, inserts: [] }],
    ],
    ["addToSet on an object", { o: {} }, [{ kind: "addToSet", path: ["o"], value: 1 }]],
    ["an expectation that does not hold", { a: 1 }, [{ kind: "expect", path: ["a"], value: 2 }]],
    ["an expectation on a missing path", { a: 1 }, [{ kind: "expect", path: ["b"], value: 2 }]],
    [
      "a missing value",
      { a: 1 },
      [{ kind: "set", path: [], key: "a" } as unknown as StateSyncLogOp],
    ],
    ["an unknown kind", { a: 1 }, [{ kind: "nope", path: [] } as unknown as StateSyncLogOp]],
  ]

  it.each(failing)("fails on %s", (_name, state, ops) => {
    const snapshot = JSON.stringify(state)
    expect(() => applyOps(state, ops)).toThrowError(StateSyncLogError)
    expect(JSON.stringify(state)).toBe(snapshot)
  })

  it("applies nothing when a later op fails", () => {
    const state = { a: 1 }
    expect(() =>
      applyOps(state, [
        { kind: "set", path: [], key: "a", value: 2 },
        { kind: "expect", path: ["a"], value: 1 },
      ])
    ).toThrowError(StateSyncLogError)
    expect(state).toStrictEqual({ a: 1 })
  })
})
