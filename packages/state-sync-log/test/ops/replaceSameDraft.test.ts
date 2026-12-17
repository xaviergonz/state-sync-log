import { expect, it } from "vitest"
import { createOps } from "../../src/createOps/createOps"
import { replace } from "../../src/createOps/replaceDraft"
import { applyOps } from "../../src/ops/applyOps"

it("replace() with a part of the draft left where it was records values, not drafts", () => {
  const base = { a: { x: 1 }, b: { x: 2 }, list: [{ id: 1 }] }
  const { nextState, ops } = createOps(base, (draft) => {
    // the natural way to change one property and keep the rest
    replace(draft, { ...draft, b: { x: 3 } })
  })
  expect(nextState).toEqual({ a: { x: 1 }, b: { x: 3 }, list: [{ id: 1 }] })
  // the ops can be read once the recipe is over, and give the same state
  expect(() => JSON.stringify(ops)).not.toThrow()
  expect(applyOps(base, ops)).toEqual(nextState)
})

it("replace() shares nothing between what it is given, the next state and the ops", () => {
  const given = { title: { text: "a" }, tags: [{ name: "x" }] }
  const { nextState, ops } = createOps(
    { doc: { title: { text: "" }, tags: [] as object[] } },
    (d) => {
      replace(d.doc, given)
      replace(d.doc.tags, given.tags)
      // what the caller does to its object afterwards does not reach the state
      given.title.text = "changed"
    }
  )
  expect(nextState.doc).toEqual({ title: { text: "a" }, tags: [{ name: "x" }] })
  const values = ops.flatMap((op) =>
    op.kind === "set" ? [op.value] : op.kind === "splice" ? [op.inserts, ...op.inserts] : []
  )
  const parts = [nextState.doc.title, nextState.doc.tags, nextState.doc.tags[0]]
  for (const value of values) {
    for (const part of [...parts, given.title, given.tags, given.tags[0]]) {
      expect(value).not.toBe(part)
    }
  }
  for (const part of parts) {
    expect([given.title, given.tags, given.tags[0]]).not.toContain(part)
  }
})

it("replace() with drafts of the list itself leaves copies, not the items they were", () => {
  const { nextState, ops } = createOps({ list: [{ id: 1 }, { id: 2 }] }, (d) => {
    const [one, two] = d.list
    replace(d.list, [two, one])
    one.id = 100
  })
  expect(nextState).toEqual({ list: [{ id: 2 }, { id: 1 }] })
  expect(applyOps({ list: [{ id: 1 }, { id: 2 }] }, ops)).toEqual(nextState)
})
