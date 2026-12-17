import { describe, expect, it } from "vitest"
import { type AppliedOps, applyOpsCopyOnWrite, OpError } from "../../src/ops/applyOps"
import { isKeyReferenceCheckOn } from "../../src/ops/keyReferenceCheck"
import type {
  StateSyncLogItemKey,
  StateSyncLogOp,
  StateSyncLogSpliceIndex,
} from "../../src/ops/ops"
import { textGuard } from "../../src/ops/text"
import { seeded } from "../scheduler"

type Sub = { id: string | number; n: number }
type Item = { id: string | number; n: number; subs: Sub[] }
type Prim = string | number
type State = { a: { list: Item[] }; prims: Prim[]; lists: Prim[][] }

// The suite runs with the reference check on (test/setup.ts): each time an apply uses a position
// it remembers, it also looks for the item from the start of its list, and a difference throws
// (an error that is not an `OpError`, so `outcome` lets it through).

/** What applying gives: the state and the ops it resolved to, or the error. */
function outcome(apply: () => AppliedOps<State>) {
  try {
    const { state, resolvedOps, inverseOps } = apply()
    return JSON.parse(JSON.stringify({ state, resolvedOps, inverseOps }))
  } catch (error) {
    if (error instanceof OpError) return { error: error.message }
    throw error
  }
}

describe("items found by key are remembered within one apply", () => {
  it("with the reference check on", () => {
    expect(isKeyReferenceCheckOn()).toBe(true)
  })

  it("as long as looking each one up from the start of its list gives the same", () => {
    const random = seeded(20261210)
    const int = (n: number) => Math.floor(random() * n)
    const chance = (p: number) => random() < p
    const pick = <T>(items: readonly T[]): T => items[int(items.length)]

    // few keys, of both kinds, so that items share them and ops find them
    const IDS: readonly Prim[] = ["a", "b", 1, "1", 2]
    const sub = (): Sub => ({ id: pick(IDS), n: int(3) })
    const item = (): Item => ({
      id: pick(IDS),
      n: int(3),
      subs: Array.from({ length: int(3) }, sub),
    })
    const items = () => Array.from({ length: int(6) }, item)
    const prims = () => Array.from({ length: int(5) }, () => pick(IDS))
    const stateOf = (): State => ({
      a: { list: items() },
      prims: prims(),
      lists: Array.from({ length: int(5) }, prims),
    })

    const LIST = ["a", "list"]
    // mostly the key field, sometimes another one, or one no item has
    const itemKey = (): StateSyncLogItemKey =>
      chance(0.8) ? { id: pick(IDS) } : chance(0.6) ? { n: int(3) } : { none: 1 }
    const at = (key: () => StateSyncLogItemKey) => (chance(0.85) ? key() : int(5))
    const spliceIndex = (key: () => StateSyncLogItemKey): StateSyncLogSpliceIndex =>
      pick<() => StateSyncLogSpliceIndex>([
        () => int(6),
        () => "end",
        key,
        () => ({ after: key() }),
      ])()
    const primKey = (): StateSyncLogItemKey => ({ "": pick(IDS) })
    // a list that is an item of a list, by its first item or by its length
    const listKey = (): StateSyncLogItemKey =>
      chance(0.6) ? { "0": pick(IDS) } : { length: int(4) }

    const opOf = (base: State): StateSyncLogOp => {
      const path = [...LIST, at(itemKey)]
      const subPath = [...path, "subs", at(itemKey)]
      const listPath = ["lists", at(listKey)]
      const field = () => (chance(0.5) ? "id" : "n")
      const ops: (() => StateSyncLogOp)[] = [
        // on one item, by its key field or another property
        () => ({ kind: "set", path, key: field(), value: chance(0.7) ? pick(IDS) : int(3) }),
        () => ({ kind: "delete", path, key: field() }),
        () => ({ kind: "add", path, key: field(), by: 1 + int(2) }),
        () => ({
          kind: "setIf",
          path,
          key: field(),
          if: pick(["present", "missing", { "==": pick(IDS) }, { "<": 2 }] as const),
          value: pick(IDS),
        }),
        () => {
          const was = String(pick(IDS))
          return {
            kind: "text",
            path,
            key: "id",
            edits: [{ at: 0, del: int(2), insert: chance(0.5) ? "" : pick(["a", "b", "x"]) }],
            guard: textGuard(was),
          }
        },
        () => ({ kind: "expect", path: [...path, field()], value: pick(IDS) }),
        // under one item
        () => ({
          kind: "splice",
          path: [...path, "subs"],
          index: spliceIndex(itemKey),
          deleteCount: int(2),
          inserts: chance(0.7) ? [sub()] : [],
        }),
        () => ({ kind: "set", path: subPath, key: field(), value: pick(IDS) }),
        () => ({ kind: "add", path: subPath, key: "n", by: 1 }),
        () => ({
          kind: "move",
          path: [...path, "subs"],
          from: at(itemKey),
          to: spliceIndex(itemKey),
        }),
        // on the list
        () => ({
          kind: "splice",
          path: LIST,
          index: spliceIndex(itemKey),
          deleteCount: int(3),
          inserts: Array.from({ length: int(3) }, item),
        }),
        () => ({ kind: "move", path: LIST, from: at(itemKey), to: spliceIndex(itemKey) }),
        () => ({
          kind: "sort",
          path: LIST,
          by: [{ path: [field()], order: pick(["asc", "desc"]) }],
        }),
        () => ({ kind: "reverse", path: LIST }),
        () => ({ kind: "set", path: LIST, key: int(6), value: item() }),
        () => ({ kind: "addToSet", path: LIST, value: item() }),
        () => ({ kind: "deleteFromSet", path: LIST, value: item() }),
        // the list, or what holds it, replaced: by a new one, or by the one the state had
        () => ({
          kind: "set",
          path: ["a"],
          key: "list",
          value: chance(0.5) ? items() : base.a.list,
        }),
        () => ({
          kind: "set",
          path: [],
          key: "a",
          value: chance(0.5) ? { list: items() } : base.a,
        }),
        // a list of strings and numbers, whose items are their own keys
        () => ({
          kind: "splice",
          path: ["prims"],
          index: spliceIndex(primKey),
          deleteCount: int(2),
          inserts: chance(0.6) ? [pick(IDS)] : [],
        }),
        () => ({ kind: "move", path: ["prims"], from: at(primKey), to: spliceIndex(primKey) }),
        () => ({ kind: "set", path: ["prims"], key: int(5), value: pick(IDS) }),
        () => ({ kind: "deleteFromSet", path: ["prims"], value: pick(IDS) }),
        () => ({ kind: "addToSet", path: ["prims"], value: pick(IDS) }),
        () => ({ kind: "expect", path: ["prims", primKey()], value: pick(IDS) }),
        // a list of lists, by what they hold
        () => ({ kind: "set", path: listPath, key: int(4), value: pick(IDS) }),
        () => ({
          kind: "splice",
          path: listPath,
          index: chance(0.5) ? 0 : "end",
          deleteCount: int(2),
          inserts: chance(0.6) ? [pick(IDS)] : [],
        }),
        () => ({ kind: "reverse", path: listPath }),
        () => ({ kind: "expect", path: [...listPath, "0"], value: pick(IDS) }),
        () => ({ kind: "move", path: ["lists"], from: at(listKey), to: spliceIndex(listKey) }),
      ]
      return pick(ops)()
    }

    const applies = (base: State, ops: StateSyncLogOp[]) => {
      try {
        applyOpsCopyOnWrite(base, ops)
        return true
      } catch (error) {
        if (error instanceof OpError) return false
        throw error
      }
    }

    let failed = 0
    for (let run = 0; run < 3000; run++) {
      const base = stateOf()
      // a random op fails most of the time: of a few, the first that applies after the ones
      // before, so that the list is long and its items are looked for many times
      const ops: StateSyncLogOp[] = []
      const length = 1 + int(25)
      for (let slot = 0; slot < length; slot++) {
        for (let tries = 0; tries < 8; tries++) {
          const op = opOf(base)
          if (applies(base, [...ops, op])) {
            ops.push(op)
            break
          }
        }
      }
      // and sometimes one that may fail, anywhere
      if (chance(0.4)) ops.splice(int(ops.length + 1), 0, opOf(base))
      if ("error" in outcome(() => applyOpsCopyOnWrite(base, ops))) failed++
    }
    // both kinds are there
    expect(failed).toBeGreaterThan(300)
    expect(failed).toBeLessThan(2700)
  })

  const stateOfItems = (...ids: (string | number)[]): State => ({
    a: { list: ids.map((id) => ({ id, n: 0, subs: [] })) },
    prims: [],
    lists: [],
  })

  // A list is written only once it is a copy made by the apply, so each test writes it first: a
  // key found after that is found in the copy, where the op under test changes it.

  // each op gives the first item the key that was found at the second one, without carrying it:
  // the next op by that key goes to the first item
  it.each<[string, (string | number)[], StateSyncLogOp]>([
    [
      "setIf",
      ["a", "b"],
      { kind: "setIf", path: ["a", "list", 0], key: "id", if: "present", value: "b" },
    ],
    [
      "text",
      ["a", "b"],
      {
        kind: "text",
        path: ["a", "list", 0],
        key: "id",
        edits: [{ at: 0, del: 1, insert: "b" }],
        guard: textGuard("a"),
      },
    ],
    ["add", [1, 2], { kind: "add", path: ["a", "list", 0], key: "id", by: 1 }],
  ])("forget where a key was found when %s writes that key on another item", (_, ids, op) => {
    const base = stateOfItems(...ids)
    const key = { id: ids[1] }
    const ops: StateSyncLogOp[] = [
      { kind: "set", path: ["a", "list", 0], key: "n", value: 0 },
      { kind: "set", path: ["a", "list", key], key: "n", value: 1 },
      op,
      { kind: "set", path: ["a", "list", key], key: "n", value: 2 },
    ]
    const { state } = outcome(() => applyOpsCopyOnWrite(base, ops))
    expect(state.a.list.map((item: Item) => item.n)).toStrictEqual([2, 1])
  })

  it("forget where items of a list of strings were when deleteFromSet takes some out", () => {
    const base: State = { a: { list: [] }, prims: ["x", "y", "z"], lists: [] }
    const ops: StateSyncLogOp[] = [
      { kind: "set", path: ["prims"], key: 0, value: "x" },
      { kind: "expect", path: ["prims", { "": "y" }], value: "y" },
      { kind: "deleteFromSet", path: ["prims"], value: "x" },
      { kind: "splice", path: ["prims"], index: { "": "y" }, deleteCount: 1, inserts: [] },
    ]
    expect(outcome(() => applyOpsCopyOnWrite(base, ops)).state.prims).toStrictEqual(["z"])
  })

  it("forget what the list held when it is replaced by the list the state had", () => {
    const base: State = {
      a: {
        list: [
          { id: "x", n: 0, subs: [] },
          { id: "y", n: 0, subs: [] },
        ],
      },
      prims: [],
      lists: [],
    }
    const ops: StateSyncLogOp[] = [
      { kind: "set", path: ["a", "list", { id: "x" }], key: "n", value: 1 },
      { kind: "reverse", path: ["a", "list"] },
      { kind: "set", path: ["a", "list", { id: "x" }], key: "n", value: 2 },
      // back to the list the state had, which is not the one written above
      { kind: "set", path: ["a"], key: "list", value: base.a.list },
      { kind: "set", path: ["a", "list", { id: "x" }], key: "n", value: 3 },
    ]
    const { state } = outcome(() => applyOpsCopyOnWrite(base, ops))
    expect(state.a.list).toStrictEqual([
      { id: "x", n: 3, subs: [] },
      { id: "y", n: 0, subs: [] },
    ])
  })
})
