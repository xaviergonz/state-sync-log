import { expect, it } from "vitest"
import { applyOps, createOps } from "../../src/index"

type Item = { id: string; done?: boolean }

it("createOps: after copyWithin, the ops give the state createOps itself returns", () => {
  const base: { list: Item[] } = { list: [{ id: "a" }, { id: "b" }] }
  const { nextState, ops } = createOps(base, (draft) => {
    // the item has been looked at before it is copied over the first one, and is edited after
    const item = draft.list[1]
    draft.list.copyWithin(0, 1)
    item.done = true
  })
  expect(applyOps(base, ops)).toStrictEqual(nextState)
})
