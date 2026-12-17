import { describe, expect, it } from "vitest"
import { decodeEntry, encodeTx, type Tx } from "../../src/encoding/codec"
import {
  applyOps,
  isStateSyncLogError,
  StateSyncLogDoc,
  type StateSyncLogOp,
  StateSyncLogStore,
  type StateSyncLogTextEdit,
} from "../../src/index"
import { applyOpsCopyOnWrite, OpError } from "../../src/ops/applyOps"
import { textGuard } from "../../src/ops/text"

type State = { note: string; tasks: { id: string; title: string }[]; lines: string[]; n: number }

const state = (): State => ({
  note: "Buy bread",
  tasks: [
    { id: "a", title: "cat" },
    { id: "b", title: "cat" },
  ],
  lines: ["one", "two"],
  n: 1,
})

const textOp = (
  base: string,
  edits: StateSyncLogTextEdit[],
  path: StateSyncLogOp["path"] = [],
  key: string | number = "note"
): StateSyncLogOp => ({ kind: "text", path, key, edits, guard: textGuard(base) })

const fails = (base: object, ops: StateSyncLogOp[]) =>
  expect(() => applyOpsCopyOnWrite(base, ops)).toThrow(OpError)

describe("the text op", () => {
  it("edits the string it was made on, and comes out as a set of the whole string", () => {
    const base = state()
    const ops = [textOp("Buy bread", [{ at: 9, del: 0, insert: " and milk" }])]
    const { state: next, resolvedOps, inverseOps } = applyOpsCopyOnWrite(base, ops)
    expect(next.note).toBe("Buy bread and milk")
    expect(next.tasks).toBe(base.tasks)
    expect(resolvedOps).toEqual([
      { kind: "set", path: [], key: "note", value: "Buy bread and milk" },
    ])
    expect(inverseOps).toEqual([{ kind: "set", path: [], key: "note", value: "Buy bread" }])
  })

  it("fails on any other string: the second of two edits made on the same one is rejected", () => {
    const base = state()
    const ana = textOp("Buy bread", [{ at: 9, del: 0, insert: " wholemeal" }])
    const luis = textOp("Buy bread", [{ at: 9, del: 0, insert: " and milk" }])
    const afterAna = applyOps(base, [ana])
    expect(afterAna.note).toBe("Buy bread wholemeal")
    fails(afterAna, [luis])
    expect(() => applyOps(afterAna, [luis])).toThrow(
      expect.objectContaining({ code: "opError", message: "text was made on another string" })
    )
  })

  it("applies the edits of one op in order, each at a position of what the ones before left", () => {
    const base = state()
    const op = textOp("Buy bread", [
      { at: 0, del: 3, insert: "Bake" }, // "Bake bread"
      { at: 10, del: 0, insert: " today" }, // 10 is the end of "Bake bread", not of "Buy bread"
      { at: 4, del: 1, insert: "" }, // "Bakebread today"
    ])
    expect(applyOps(base, [op]).note).toBe("Bakebread today")
    // past the end of what the edits before it left, though not of the string it started from
    fails(base, [
      textOp("Buy bread", [
        { at: 0, del: 4, insert: "" },
        { at: 6, del: 0, insert: "!" },
      ]),
    ])
  })

  it("chains in one tx: each guard is of the string the op before it left", () => {
    const base = state()
    const first = textOp("Buy bread", [{ at: 3, del: 0, insert: " fresh" }])
    const second = textOp("Buy fresh bread", [{ at: 15, del: 0, insert: "!" }])
    const { state: next, resolvedOps } = applyOpsCopyOnWrite(base, [first, second])
    expect(next.note).toBe("Buy fresh bread!")
    expect(resolvedOps.map((op) => op.kind)).toEqual(["set", "set"])
    // the second one guarded by the string the tx started from does not apply
    fails(base, [first, textOp("Buy bread", [{ at: 9, del: 0, insert: "!" }])])
  })

  it("reaches a string inside a list by key, by position, and an item of a list of strings", () => {
    const base = state()
    const byKey = textOp(
      "cat",
      [{ at: 0, del: 0, insert: "big " }],
      ["tasks", { id: "b" }],
      "title"
    )
    expect(applyOps(base, [byKey]).tasks).toEqual([
      { id: "a", title: "cat" },
      { id: "b", title: "big cat" },
    ])
    const byPosition = textOp("cat", [{ at: 3, del: 0, insert: "s" }], ["tasks", 0], "title")
    expect(applyOps(base, [byPosition]).tasks[0].title).toBe("cats")
    const item = textOp("two", [{ at: 0, del: 3, insert: "2" }], ["lines"], 1)
    const { state: next, resolvedOps } = applyOpsCopyOnWrite(base, [item])
    expect(next.lines).toEqual(["one", "2"])
    expect(resolvedOps).toEqual([{ kind: "set", path: ["lines"], key: 1, value: "2" }])
  })

  it("protects the value, not the item: by position it lands on another item with the same text", () => {
    // the accepted limit the documentation states: keyed paths are what names the item
    const removed = applyOps(state(), [
      { kind: "splice", path: ["tasks"], index: 0, deleteCount: 1, inserts: [] },
    ])
    const byPosition = textOp("cat", [{ at: 0, del: 0, insert: "big " }], ["tasks", 0], "title")
    expect(applyOps(removed, [byPosition]).tasks).toEqual([{ id: "b", title: "big cat" }])
    const byKey = textOp(
      "cat",
      [{ at: 0, del: 0, insert: "big " }],
      ["tasks", { id: "a" }],
      "title"
    )
    fails(removed, [byKey])
  })

  it("counts UTF-16 code units, and never cuts a surrogate pair", () => {
    const base = { note: "a😀b" } // the emoji is two code units, at 1 and 2
    expect(applyOps(base, [textOp("a😀b", [{ at: 3, del: 1, insert: "c" }])]).note).toBe("a😀c")
    expect(applyOps(base, [textOp("a😀b", [{ at: 1, del: 2, insert: "" }])]).note).toBe("ab")
    for (const edit of [
      { at: 2, del: 0, insert: "x" },
      { at: 1, del: 1, insert: "" },
      { at: 2, del: 1, insert: "" },
    ]) {
      fails(base, [textOp("a😀b", [edit])])
    }
  })

  it("fails the same way everywhere on what cannot be applied", () => {
    const base = state()
    const guard = textGuard("Buy bread")
    const cases: unknown[] = [
      // out of range
      { kind: "text", path: [], key: "note", edits: [{ at: 10, del: 0, insert: "" }], guard },
      { kind: "text", path: [], key: "note", edits: [{ at: 5, del: 5, insert: "" }], guard },
      // not an edit
      { kind: "text", path: [], key: "note", edits: [{ at: -1, del: 0, insert: "" }], guard },
      { kind: "text", path: [], key: "note", edits: [{ at: 1.5, del: 0, insert: "" }], guard },
      { kind: "text", path: [], key: "note", edits: [{ at: 0, del: 0, insert: 5 }], guard },
      { kind: "text", path: [], key: "note", edits: [null], guard },
      { kind: "text", path: [], key: "note", edits: "abc", guard },
      { kind: "text", path: [], key: "note", edits: [], guard: 5 },
      // not a string, or not there
      { kind: "text", path: [], key: "n", edits: [], guard: textGuard("1") },
      { kind: "text", path: [], key: "missing", edits: [], guard },
      { kind: "text", path: ["lines"], key: 2, edits: [], guard },
      { kind: "text", path: ["tasks"], key: 0, edits: [], guard },
    ]
    for (const op of cases) fails(base, [op as StateSyncLogOp])
  })

  it("that changes nothing comes out as nothing, after checking its guard", () => {
    const base = state()
    const same = textOp("Buy bread", [{ at: 0, del: 3, insert: "Buy" }])
    const { state: next, resolvedOps } = applyOpsCopyOnWrite(base, [same])
    expect(next).toBe(base)
    expect(resolvedOps).toEqual([])
    fails(base, [textOp("Buy milk", [])])
  })
})

describe("the text op in an entry", () => {
  const tx = (ops: StateSyncLogOp[]): Tx => ({ client: "c", seq: 1, ops, ver: 1 })
  const entry = (bytes: Uint8Array) => ({ client: "c", seq: 1, bytes })

  it("is a tuple with its edits as tuples", () => {
    const op = textOp(
      "Buy bread",
      [{ at: 9, del: 0, insert: "!" }],
      ["tasks", { id: "a" }],
      "title"
    )
    const bytes = encodeTx(tx([op]))
    expect(new TextDecoder().decode(bytes.subarray(1))).toBe(
      `[[[11,["tasks",{"id":"a"}],"title",[[9,0,"!"]],"${textGuard("Buy bread")}"]]]`
    )
    expect(decodeEntry(entry(bytes))).toEqual(tx([op]))
  })

  it("decodes edits that are not tuples of three as edits that fail", () => {
    const bytes = encodeTx(tx([]))
    const broken = new TextEncoder().encode(
      `${String.fromCharCode(bytes[0])}[[[11,[],"note",[[1,2]],"g"],[11,[],"note",5,"g"]]]`
    )
    const decoded = decodeEntry(entry(broken)) as Tx
    expect(decoded.ops).toEqual([
      { kind: "text", path: [], key: "note", edits: [null], guard: "g" },
      { kind: "text", path: [], key: "note", edits: 5, guard: "g" },
    ])
    for (const op of decoded.ops) fails(state(), [op])
  })
})

it("emit refuses a text op whose edits are not a list, and copies the edits it takes", async () => {
  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc({ initialState: { note: "Buy bread" } })
  const doc = await StateSyncLogDoc.load<{ note: string }>({
    connection: storeDoc.createConnection(),
    autoCommit: false,
  })
  try {
    const broken = { kind: "text", path: [], key: "note", edits: null, guard: "" }
    expect(() => doc.emit([broken as unknown as StateSyncLogOp])).toThrow(
      expect.objectContaining({ code: "invalidValue" })
    )
    const edits = [{ at: 9, del: 0, insert: "!" }]
    doc.emit([{ kind: "text", path: [], key: "note", edits, guard: textGuard("Buy bread") }])
    edits[0].insert = "?"
    expect(doc.getState().note).toBe("Buy bread!")
    // a guard that does not match is refused here too, before anything is sent
    let refused: unknown = null
    try {
      doc.emit([textOp("Buy bread", [{ at: 0, del: 0, insert: "x" }])])
    } catch (error) {
      refused = error
    }
    expect(isStateSyncLogError(refused, "opError")).toBe(true)
  } finally {
    doc.dispose()
    store.dispose()
  }
})
