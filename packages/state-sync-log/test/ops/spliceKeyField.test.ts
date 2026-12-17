import { expect, it } from "vitest"
import { createOps } from "../../src/createOps/createOps"
import { keyedList } from "../../src/createOps/keyedList"
import { decodeEntry, encodeTx } from "../../src/encoding/codec"
import { applyOps, type StateSyncLogOp } from "../../src/index"
import { cloneOps } from "../../src/ops/valueDomain"

it("a splice without a key field reads back with none, and cloneOps keeps the key field", () => {
  const ops: StateSyncLogOp[] = [
    {
      kind: "splice",
      path: ["items"],
      index: "end",
      deleteCount: 0,
      inserts: [{ id: "c" }],
      keyField: "id",
    },
    { kind: "splice", path: ["tags"], index: 0, deleteCount: 0, inserts: ["x"], keyField: "" },
    { kind: "splice", path: ["items"], index: 1, deleteCount: 1, inserts: [] },
  ]
  const decoded = decodeEntry({ client: "c", seq: 1, bytes: encodeTx({ ops, ver: 1 }) })
  expect(decoded !== null && decoded !== "newerFormat" && "keyField" in decoded.ops[2]).toBe(false)
  expect(cloneOps(ops)).toEqual(ops)
})

it("applying a splice ignores its key field, and a key field that is not a string is refused", () => {
  const state = { items: [{ id: "a" }], tags: [] as string[] }
  const ops: StateSyncLogOp[] = [
    {
      kind: "splice",
      path: ["items"],
      index: "end",
      deleteCount: 0,
      inserts: [{ id: "b" }],
      keyField: "id",
    },
  ]
  expect(applyOps(state, ops)).toEqual({ items: [{ id: "a" }, { id: "b" }], tags: [] })
  expect(() =>
    cloneOps([
      {
        kind: "splice",
        path: ["items"],
        index: 0,
        deleteCount: 0,
        inserts: [],
        keyField: 3 as unknown as string,
      },
    ])
  ).toThrow()
})

it("keyedList push and unshift add at the end and at the start, saying the key field", () => {
  const { ops, nextState } = createOps({ items: [{ id: "a" }] }, (draft) => {
    const items = keyedList(draft.items, "id")
    items.push({ id: "b" }, { id: "c" })
    items.unshift({ id: "z" })
  })
  expect(ops).toEqual([
    {
      kind: "splice",
      path: ["items"],
      index: "end",
      deleteCount: 0,
      inserts: [{ id: "b" }, { id: "c" }],
      keyField: "id",
    },
    {
      kind: "splice",
      path: ["items"],
      index: 0,
      deleteCount: 0,
      inserts: [{ id: "z" }],
      keyField: "id",
    },
  ])
  expect(nextState.items.map(({ id }) => id)).toEqual(["z", "a", "b", "c"])
})
