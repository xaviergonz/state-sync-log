import { afterEach, expect, it, vi } from "vitest"
import { createOps, keyedList, replace } from "../../src/index"

type Item = { id: number; v: { x: number } }
const items = (n: number, sign = 1): Item[] =>
  Array.from({ length: n }, (_, i) => ({ id: i, v: { x: sign * i } }))

afterEach(() => {
  vi.restoreAllMocks()
})

/** How many drafts the recipe makes: each one is a revocable proxy. */
function draftsMade(base: { l: Item[] }, recipe: (d: { l: Item[] }) => void): number {
  const spy = vi.spyOn(Proxy, "revocable")
  createOps(base, recipe)
  const count = spy.mock.calls.length
  spy.mockRestore()
  return count
}

it("edits that drop the items they remove make no draft of them", () => {
  const base = { l: items(1000) }
  // the root and the list, and nothing per item
  expect(draftsMade(base, (d) => replace(d.l, items(1000, -1)))).toBe(2)
  expect(
    draftsMade(base, (d) => {
      d.l.length = 0
    })
  ).toBe(2)
  expect(
    draftsMade(base, (d) => {
      d.l.fill(items(1)[0], 0, 500)
    })
  ).toBe(2)
  expect(
    draftsMade(base, (d) => {
      keyedList(d.l, "id").remove(7)
    })
  ).toBe(2)
})

it("the splice method still gives the removed items back as drafts", () => {
  const base = { l: items(3) }
  const { nextState } = createOps(base, (d) => {
    const [removed] = d.l.splice(1, 1)
    expect(removed).toEqual({ id: 1, v: { x: 1 } })
    // a draft that is no longer in the state: editing it changes nothing there
    removed.v.x = 99
  })
  expect(nextState.l).toEqual([items(3)[0], items(3)[2]])
})
