import { expect, it } from "vitest"
import { decodeEntry, encodeTx, type Tx } from "../../src/encoding/codec"
import type { StateSyncLogOp } from "../../src/ops/ops"

const tx = (ops: StateSyncLogOp[]): Tx => ({ client: "c", seq: 1, ops, ver: 1 })
/** As the store gives it: who wrote it and its number are not in the bytes. */
const entry = (bytes: Uint8Array) => ({ client: "c", seq: 1, bytes })

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes.subarray(1))

it("every kind of op comes back as it was written", () => {
  const ops: StateSyncLogOp[] = [
    { kind: "set", path: ["a", 0], key: "k", value: { deep: [1, null, "x"] } },
    { kind: "set", path: [], key: "k", value: null },
    { kind: "delete", path: ["a"], key: "k" },
    { kind: "splice", path: ["list"], index: 2, deleteCount: 1, inserts: [1, "two", { n: 3 }] },
    { kind: "splice", path: ["list"], index: "end", deleteCount: 0, inserts: [] },
    {
      kind: "splice",
      path: ["items"],
      index: "end",
      deleteCount: 0,
      inserts: [{ id: "c" }],
      keyField: "id",
    },
    { kind: "splice", path: ["tags"], index: 0, deleteCount: 0, inserts: ["x"], keyField: "" },
    { kind: "addToSet", path: ["tags"], value: "new" },
    { kind: "deleteFromSet", path: ["tags"], value: { id: 1 } },
    { kind: "expect", path: ["a", "b"], value: 7 },
    { kind: "expectMissing", path: ["props"], key: "b" },
    { kind: "expectMissing", path: ["items"], key: { id: "y" } },
    { kind: "expectMissing", path: ["counts"], key: { n: 3 } },
    {
      kind: "sort",
      path: ["list"],
      by: [{ path: ["due"] }, { path: [], order: "desc", caseInsensitive: true }],
    },
    { kind: "reverse", path: ["list"] },
    {
      kind: "text",
      path: ["notes", { id: "n1" }],
      key: "body",
      edits: [
        { at: 3, del: 1, insert: "x" },
        { at: 0, del: 0, insert: "" },
      ],
      guard: "0123456789abcdef0123456789abcdef",
    },
  ]
  expect(decodeEntry(entry(encodeTx(tx(ops))))).toEqual(tx(ops))
})

it("the names of the fields of an op are not written in the entry", () => {
  const bytes = encodeTx(tx([{ kind: "set", path: ["settings"], key: "theme", value: "dark" }]))
  expect(text(bytes)).toBe('[[[0,["settings"],"theme","dark"]]]')
})

it("an op of a kind that is not known keeps its kind, to fail where it is applied", () => {
  const unknown = { kind: "merge", path: ["a"], value: 1 } as unknown as StateSyncLogOp
  expect(decodeEntry(entry(encodeTx(tx([unknown]))))).toEqual(tx([unknown]))
})

it("what is not an op in an entry decodes as an op that cannot be applied", () => {
  const bytes = encodeTx(tx([]))
  const broken = new TextEncoder().encode(`${String.fromCharCode(bytes[0])}[[5,[99],null]]`)
  const decoded = decodeEntry(entry(broken))
  expect(decoded).not.toBe(null)
  // none has a kind that the code applies
  expect((decoded as Tx).ops.map((op) => op.kind)).toEqual([undefined, 99, undefined])
})
