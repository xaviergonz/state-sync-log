import { expect, it } from "vitest"
import type { StateSyncLogOp } from "../../src/index"
import { applyOpsCopyOnWrite, OpError } from "../../src/ops/applyOps"

type Items = { items: { id: number; tags: string[] }[] }

function deepFreezeOf<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    Object.freeze(value)
    Object.values(value).forEach(deepFreezeOf)
  }
  return value
}

const tag = (index: number, value: string): StateSyncLogOp => ({
  kind: "addToSet",
  path: ["items", index, "tags"],
  value,
})

it("an item that a tx edits, moves and edits again is moved as it was then", () => {
  for (const freeze of [true, false]) {
    const base: Items = deepFreezeOf({
      items: [
        { id: 1, tags: [] },
        { id: 2, tags: [] },
      ],
    })
    const ops: StateSyncLogOp[] = [
      tag(0, "a"),
      { kind: "move", path: ["items"], from: 0, to: 1 },
      tag(1, "b"),
    ]
    const { state, resolvedOps, inverseOps } = applyOpsCopyOnWrite(base, ops, freeze)
    expect(state.items[1]).toEqual({ id: 1, tags: ["a", "b"] })
    // what a listener is told gives the same state
    expect(applyOpsCopyOnWrite(base, resolvedOps, true).state).toEqual(state)
    expect(applyOpsCopyOnWrite(state, inverseOps, true).state).toEqual(base)
  }
})

it("add does not leave a number that a document cannot keep", () => {
  const base = Object.freeze({ n: Number.MAX_SAFE_INTEGER })
  expect(() => applyOpsCopyOnWrite(base, [{ kind: "add", path: [], key: "n", by: 1 }])).toThrow(
    OpError
  )
})
