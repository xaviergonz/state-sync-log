import { describe, expect, it } from "vitest"
import { createOps } from "../../src/createOps/createOps"
import { editText } from "../../src/createOps/editText"
import { keyedList } from "../../src/createOps/keyedList"
import { applyOps } from "../../src/ops/applyOps"
import { jsonCopy } from "../utils"

// `keyedList` hands out items of a list. An item that the recipe moved into that list from
// somewhere else is named by its key only in that list: wherever else it is put later, it is
// named as it would be without that `get`.

describe("an item handed out by a list it was moved into", () => {
  it("is named by its property once it is back at the property it was read from", () => {
    type Row = { id: string; n: number }
    const base: { spare?: Row; rows: Row[] } = { spare: { id: "a", n: 0 }, rows: [] }
    const { nextState, ops } = createOps(jsonCopy(base), (d) => {
      const a = d.spare!
      delete d.spare
      d.rows.push(a)
      keyedList(d.rows, "id").get("a")
      d.spare = d.rows.pop()
      a.n = 1
    })
    expect(ops.at(-1)).toStrictEqual({ kind: "set", path: ["spare"], key: "n", value: 1 })
    expect(nextState).toStrictEqual({ spare: { id: "a", n: 1 }, rows: [] })
    expect(jsonCopy(applyOps(jsonCopy(base), ops))).toStrictEqual(nextState)
  })

  it("is named by position once it is back in the list it was read from by position", () => {
    type Row = { id: string; n: number }
    const row = (id: string): Row => ({ id, n: 0 })
    // every row has the same id: by key, the third one could not be named
    const base = { rows: [row("x"), row("x"), row("x")], tmp: [] as Row[] }
    const { nextState, ops } = createOps(jsonCopy(base), (d) => {
      const third = d.rows[2]
      d.rows.pop()
      d.tmp.push(third)
      keyedList(d.tmp, "id").get("x")
      d.tmp.pop()
      d.rows.push(third)
      third.n = 1
    })
    expect(ops.at(-1)).toStrictEqual({ kind: "set", path: ["rows", 2], key: "n", value: 1 })
    expect(jsonCopy(applyOps(jsonCopy(base), ops))).toStrictEqual(nextState)
  })

  type Row = { id: string; code: string; n: number; note?: string }
  const moved = (): { rows: Row[]; tmp: Row[] } => ({
    rows: [{ id: "b", code: "y", n: 0, note: "" }],
    tmp: [],
  })

  it("is named by its key in that list, so its edit reaches it after another client's insert", () => {
    const base = moved()
    const { ops } = createOps(jsonCopy(base), (d) => {
      const b = keyedList(d.rows, "id").get("b")!
      d.rows.pop()
      d.tmp.push(b)
      keyedList(d.tmp, "code").get("y")!.n = 1
    })
    expect(ops.at(-1)).toStrictEqual({
      kind: "set",
      path: ["tmp", { code: "y" }],
      key: "n",
      value: 1,
    })
    // another client's item got into `tmp` first
    const other = jsonCopy(base)
    other.tmp.push({ id: "c", code: "z", n: 0 })
    expect(jsonCopy(applyOps(other, ops))).toStrictEqual({
      rows: [],
      tmp: [
        { id: "c", code: "z", n: 0 },
        { id: "b", code: "y", n: 1, note: "" },
      ],
    })
  })

  it("cannot be edited once another item with its key is before it in that list", () => {
    expect(() =>
      createOps(moved(), (d) => {
        const b = d.rows[0]
        d.rows.pop()
        d.tmp.push(b)
        keyedList(d.tmp, "code").get("y")
        d.tmp.unshift({ id: "c", code: "y", n: 0 })
        b.n = 1
      })
    ).toThrow("not the first one with that key")
  })

  it("is named by position in a list it is moved to next, until that list hands it out", () => {
    const base = { ...moved(), more: [] as Row[] }
    const { ops } = createOps(jsonCopy(base), (d) => {
      const b = d.rows[0]
      d.rows.pop()
      d.tmp.push(b)
      keyedList(d.tmp, "code").get("y")
      d.tmp.pop()
      d.more.push(b)
      b.n = 1
      keyedList(d.more, "id").get("b")
      b.n = 2
    })
    expect(ops.slice(-2).map((op) => op.path)).toStrictEqual([
      ["more", 0],
      ["more", { id: "b" }],
    ])
  })

  it("has a text edit made after it was handed out recorded with its key, not merged into the one before", () => {
    const base = moved()
    const { nextState, ops } = createOps(jsonCopy(base), (d) => {
      const b = d.rows[0]
      d.rows.pop()
      d.tmp.push(b)
      const note = editText(() => (b as { note: string }).note)
      note.set("a")
      keyedList(d.tmp, "code").get("y")
      note.set("ab")
    })
    expect(ops.slice(-2).map((op) => [op.kind, op.path])).toStrictEqual([
      ["text", ["tmp", 0]],
      ["text", ["tmp", { code: "y" }]],
    ])
    expect(jsonCopy(applyOps(jsonCopy(base), ops))).toStrictEqual(nextState)
  })

  it("has a text edit under it recorded with its key once its own list hands it out", () => {
    const base = { rows: [{ id: "b", tags: ["t"] }] }
    const { ops } = createOps(jsonCopy(base), (d) => {
      const tag = editText(() => d.rows[0].tags[0])
      tag.set("ta")
      keyedList(d.rows, "id").get("b")
      tag.set("tab")
    })
    expect(ops.map((op) => [op.kind, op.path])).toStrictEqual([
      ["text", ["rows", 0, "tags"]],
      ["text", ["rows", { id: "b" }, "tags"]],
    ])
  })
})
