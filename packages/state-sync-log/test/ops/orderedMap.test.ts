import { describe, expect, it } from "vitest"
import { applyOps, createOps, orderedMap } from "../../src/index"

type State = { items: Record<string, { n: number }>; order: string[] }
const state: State = { items: { a: { n: 1 }, b: { n: 2 }, c: { n: 3 } }, order: ["a", "b", "c"] }
const run = (recipe: (map: ReturnType<typeof orderedMap<{ n: number }>>, draft: State) => void) => {
  const result = createOps(state, (draft) => recipe(orderedMap(draft.items, draft.order), draft))
  expect(applyOps(state, result.ops)).toEqual(result.nextState)
  return result
}

describe("orderedMap()", () => {
  it("adds at every position, keeping the object and the order in step", () => {
    const { nextState } = run((map) => {
      map.add("end", { n: 0 })
      map.add("start", { n: 0 }, "start")
      map.add("before-b", { n: 0 }, { before: "b" })
      map.add("after-b", { n: 0 }, { after: "b" })
    })
    expect(nextState.order).toEqual(["start", "a", "before-b", "b", "after-b", "c", "end"])
    expect(Object.keys(nextState.items).sort()).toEqual([...nextState.order].sort())
  })

  it("moves without touching the items", () => {
    const { nextState } = run((map) => {
      map.move("a", "end")
      map.move("c", "start")
      map.move("b", { after: "a" })
      map.move("b", { after: "b" }) // next to itself: nothing
    })
    expect(nextState.order).toEqual(["c", "a", "b"])
    expect(nextState.items).toBe(state.items)
  })

  it("reads, and edits through what it returns", () => {
    const { nextState, ops } = run((map, draft) => {
      expect(map.has("a")).toBe(true)
      expect(map.has("z")).toBe(false)
      expect(map.get("z")).toBeUndefined()
      const b = map.get("b")
      if (b) b.n = 20
      expect(map.get("b")).toBe(draft.items.b)
      for (const item of map.values()) item.n += 1
    })
    expect(nextState.items).toEqual({ a: { n: 2 }, b: { n: 21 }, c: { n: 4 } })
    expect(ops[0]).toEqual({ kind: "set", path: ["items", "b"], key: "n", value: 20 })
  })

  it("removes, and says whether there was anything", () => {
    const { nextState } = run((map) => {
      expect(map.remove("b")).toBe(true)
      expect(map.remove("b")).toBe(false)
    })
    expect(nextState).toEqual({ items: { a: { n: 1 }, c: { n: 3 } }, order: ["a", "c"] })
  })

  it("an item added in the recipe can be edited and moved in it", () => {
    const { nextState } = run((map, draft) => {
      map.add("d", { n: 4 })
      draft.items.d.n = 40
      map.move("d", { before: "a" })
    })
    expect(nextState.items.d).toEqual({ n: 40 })
    expect(nextState.order).toEqual(["d", "a", "b", "c"])
  })

  it("refuses ids that are taken or missing, and what is not a draft", () => {
    expect(() => run((map) => map.add("a", { n: 0 }))).toThrow("already an item with id a")
    expect(() => run((map) => map.add("z", { n: 0 }, { after: "nope" }))).toThrow(
      "no item with id nope"
    )
    expect(() => run((map) => map.move("nope", "end"))).toThrow("no item with id nope")
    expect(() => run((map) => map.move("a", { before: "nope" }))).toThrow("no item with id nope")
    expect(() => orderedMap(state.items, state.order)).toThrow("draft object and a draft array")
  })

  it("an add that throws changes nothing, even when the recipe goes on", () => {
    const { nextState, ops } = run((map) => {
      expect(() => map.add("z", { n: 0 }, { after: "nope" })).toThrow("no item with id nope")
      expect(() => map.add("z", { n: 0 }, { before: "nope" })).toThrow("no item with id nope")
      expect(() => map.add("z", undefined as never)).toThrow("requires an item")
    })
    expect(nextState).toBe(state)
    expect(ops).toEqual([])
  })

  it("an id given by value fails when it is not in the list as the op meets it", () => {
    const { ops } = run((map) => map.move("a", { after: "c" }))
    expect(() => applyOps({ ...state, order: ["b", "c"] }, ops)).toThrow()
    expect(() => applyOps({ ...state, order: ["a", "b"] }, ops)).toThrow()
    expect(applyOps({ ...state, order: ["c", "b", "a"] }, ops).order).toEqual(["c", "a", "b"])
  })
})
