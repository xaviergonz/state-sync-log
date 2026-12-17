import { describe, expect, it } from "vitest"
import { decodeEntry, encodeTx, type Tx } from "../../src/encoding/codec"
import {
  applyOps,
  type StateSyncLogItemKey,
  type StateSyncLogOp,
  type StateSyncLogOpPath,
} from "../../src/index"
import { cloneOps } from "../../src/ops/valueDomain"

type State = {
  props: Record<string, number>
  items: { id: string; n: number }[]
  tags: string[]
}

const state: State = {
  props: { a: 1 },
  items: [
    { id: "x", n: 1 },
    { id: "y", n: 2 },
  ],
  tags: ["red"],
}

const failsWithOpError = (run: () => unknown) =>
  expect(run).toThrow(expect.objectContaining({ code: "opError" }))

describe.each(["expectPresent", "expectMissing"] as const)("%s", (kind) => {
  /**
   * Applies the op to `on` and checks it passes, leaving `on` as it was, exactly when the key is
   * where the op wants it: there for expectPresent, not there for expectMissing.
   */
  const checks = (
    on: object,
    path: StateSyncLogOpPath,
    key: string | StateSyncLogItemKey,
    there: boolean
  ) => {
    const run = () => applyOps(on, [{ kind, path, key }])
    if (there === (kind === "expectPresent")) {
      expect(run()).toBe(on)
    } else {
      failsWithOpError(run)
    }
  }

  it("on an object passes or fails by whether the property is there, and one that holds null is there", () => {
    checks(state, ["props"], "a", true)
    checks(state, ["props"], "b", false)
    const withNull = { ...state, props: { a: 1, b: null } }
    checks(withNull, ["props"], "b", true)
  })

  it("on a list passes or fails by whether an item has the key, and a list of primitives is keyed by the item itself", () => {
    checks(state, ["items"], { id: "y" }, true)
    checks(state, ["items"], { id: "z" }, false)
    checks(state, ["tags"], { "": "red" }, true)
    checks(state, ["tags"], { "": "blue" }, false)
  })

  it("fails where there is no container, or with a key that does not fit it", () => {
    const fails = (path: StateSyncLogOpPath, key: string | StateSyncLogItemKey) =>
      failsWithOpError(() => applyOps(state, [{ kind, path, key }]))
    fails(["nothing"], "a")
    fails(["items"], "x")
    fails(["props"], { id: "x" })
    fails(["props", "a"], "b")
  })

  it("through a keyed path reads the item found by its key", () => {
    const nested = { items: [{ id: "x", sub: { a: 1 } }] }
    checks(nested, ["items", { id: "x" }, "sub"], "a", true)
    checks(nested, ["items", { id: "x" }, "sub"], "b", false)
  })

  it("is written and read back, and cloneOps copies it as it was, for a property and for an item key", () => {
    const ops: StateSyncLogOp[] = [
      { kind, path: ["props"], key: "b" },
      { kind, path: ["items"], key: { id: "y" } },
      { kind, path: ["counts"], key: { n: 3 } },
    ]
    const tx: Tx = { client: "c", seq: 1, ops, ver: 1 }
    expect(decodeEntry({ client: "c", seq: 1, bytes: encodeTx(tx) })).toEqual(tx)
    expect(cloneOps(ops)).toEqual(ops)
  })
})

it("a failing expectMissing fails the whole tx, so a reinsert behind it is atomic", () => {
  const reinsert: StateSyncLogOp[] = [
    { kind: "expectMissing", path: ["items"], key: { id: "y" } },
    { kind: "splice", path: ["items"], index: "end", deleteCount: 0, inserts: [{ id: "y", n: 9 }] },
  ]
  failsWithOpError(() => applyOps(state, reinsert))
  const without = { ...state, items: [state.items[0]] }
  expect(applyOps(without, reinsert).items).toEqual([
    { id: "x", n: 1 },
    { id: "y", n: 9 },
  ])
})

it("a failing expectPresent fails the whole tx, so a delete behind it is atomic", () => {
  const remove: StateSyncLogOp[] = [
    { kind: "set", path: [], key: "tags", value: [] },
    { kind: "expectPresent", path: ["props"], key: "b" },
    { kind: "delete", path: ["props"], key: "b" },
  ]
  failsWithOpError(() => applyOps(state, remove))
  const withB = { ...state, props: { a: 1, b: 2 } }
  const applied = applyOps(withB, remove)
  expect(applied.tags).toEqual([])
  expect(applied.props).toEqual({ a: 1 })
})
