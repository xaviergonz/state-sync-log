import { describe, expect, it } from "vitest"
import { applyOps } from "../../src/ops/applyOps"
import type { StateSyncLogOp } from "../../src/ops/ops"

type State = {
  touched: number
  box: { map: { a?: number }; tags: string[] }
}

const base = (): State => ({ touched: 0, box: { map: { a: 1 }, tags: ["x", "y"] } })
const touch: StateSyncLogOp = { kind: "set", path: [], key: "touched", value: 1 }

describe("an op that changes nothing gives no new identity to what it names", () => {
  const cases: [string, StateSyncLogOp][] = [
    ["a delete of a key that is not there", { kind: "delete", path: ["box", "map"], key: "b" }],
    [
      "an addToSet of a value that is there",
      { kind: "addToSet", path: ["box", "tags"], value: "x" },
    ],
    [
      "a deleteFromSet of a value that is not there",
      { kind: "deleteFromSet", path: ["box", "tags"], value: "z" },
    ],
    [
      "a splice that takes and puts nothing",
      { kind: "splice", path: ["box", "tags"], index: 1, deleteCount: 0, inserts: [] },
    ],
    [
      "a splice that deletes past the end",
      { kind: "splice", path: ["box", "tags"], index: "end", deleteCount: 3, inserts: [] },
    ],
  ]
  for (const [name, op] of cases) {
    it(name, () => {
      const state = base()
      const next = applyOps(state, [op, touch])
      expect(next).toEqual({ ...base(), touched: 1 })
      expect(next).not.toBe(state)
      expect(next.box).toBe(state.box)
      // alone, it is the same state
      expect(applyOps(state, [op])).toBe(state)
    })
  }

  it("still fails as before when what it names is not there", () => {
    const state = base()
    const fails = (op: StateSyncLogOp) =>
      expect(() => applyOps(state, [op])).toThrow(expect.objectContaining({ code: "opError" }))
    fails({ kind: "delete", path: ["box", "tags"], key: "b" })
    fails({ kind: "delete", path: ["box", "nope"], key: "b" })
    fails({ kind: "delete", path: ["touched"], key: "b" })
    fails({ kind: "addToSet", path: ["box", "map"], value: "x" })
    fails({ kind: "deleteFromSet", path: ["box", "map"], value: "x" })
    fails({ kind: "splice", path: ["box", "map"], index: 0, deleteCount: 0, inserts: [] })
  })
})
