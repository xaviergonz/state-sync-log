import { describe, expect, it } from "vitest"
import type { StateSyncLogJSONValue } from "../../src/contracts/json"
import { applyOpsCopyOnWrite, OpError } from "../../src/ops/applyOps"
import type { StateSyncLogOp } from "../../src/ops/ops"
import { textGuard } from "../../src/ops/text"
import { isWide, plainOf } from "../../src/ops/wideObject"

type Card = { title: string; tags: string[] }
type State = { cards: Record<string, Card>; meta: { count: number }; boards: Board[] }
type Board = { name: string; cards: Record<string, Card> }

const WIDE = 1100

function cardsOf(count: number, prefix = "c"): Record<string, Card> {
  const cards: Record<string, Card> = {}
  for (let i = 0; i < count; i++) cards[`${prefix}${i}`] = { title: `Card ${i}`, tags: [] }
  return cards
}

function deepFrozen<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) deepFrozen(child)
    Object.freeze(value)
  }
  return value
}

const stateOf = (): State =>
  deepFrozen({
    cards: cardsOf(WIDE),
    meta: { count: WIDE },
    boards: [{ name: "one", cards: cardsOf(WIDE, "b") }],
  })

/** The same txs, one by one, with wide objects and without: what each leaves. */
function bothWays(state: State, txs: readonly (readonly StateSyncLogOp[])[]) {
  let plain = state
  let wide = state
  const steps: { plain: State; wide: State }[] = []
  for (const ops of txs) {
    let expected: ReturnType<typeof applyOpsCopyOnWrite<State>> | string
    let got: ReturnType<typeof applyOpsCopyOnWrite<State>> | string
    try {
      expected = applyOpsCopyOnWrite(plain, ops, true)
    } catch (error) {
      if (!(error instanceof OpError)) throw error
      expected = error.message
    }
    try {
      got = applyOpsCopyOnWrite(wide, ops, true, true)
    } catch (error) {
      if (!(error instanceof OpError)) throw error
      got = error.message
    }
    if (typeof expected === "string" || typeof got === "string") {
      expect(got).toBe(expected)
      continue
    }
    expect(got.resolvedOps).toEqual(expected.resolvedOps)
    expect(got.inverseOps).toEqual(expected.inverseOps)
    plain = expected.state
    wide = got.state
    steps.push({ plain, wide })
  }
  return { plain, wide, steps }
}

/** Equal, with the keys of every object in the same order. */
function expectSame(got: unknown, expected: unknown) {
  expect(JSON.stringify(got)).toBe(JSON.stringify(expected))
}

describe("wide objects", () => {
  it("leaves what copying leaves, keys in the same order", () => {
    const { plain, wide } = bothWays(stateOf(), [
      [{ kind: "set", path: ["cards", "c5"], key: "title", value: "five" }],
      [{ kind: "set", path: ["cards"], key: "new1", value: { title: "n1", tags: [] } }],
      [{ kind: "delete", path: ["cards"], key: "c7" }],
      // a key that was deleted and comes back goes last
      [{ kind: "set", path: ["cards"], key: "c7", value: { title: "again", tags: [] } }],
      [{ kind: "set", path: ["cards"], key: "new2", value: { title: "n2", tags: [] } }],
      [{ kind: "delete", path: ["cards"], key: "new1" }],
      [{ kind: "set", path: ["cards"], key: "new1", value: { title: "n1 again", tags: [] } }],
      // one that is written again keeps its place
      [{ kind: "set", path: ["cards"], key: "c7", value: { title: "once more", tags: [] } }],
      [{ kind: "splice", path: ["cards", "c9", "tags"], index: 0, deleteCount: 0, inserts: ["x"] }],
      // a key that is a number is listed before the rest
      [{ kind: "set", path: ["cards"], key: "12", value: { title: "twelve", tags: [] } }],
    ])
    const state = plainOf(wide)
    expectSame(state, plain)
    expect(Object.keys(state.cards).slice(-4)).toEqual([`c${WIDE - 1}`, "c7", "new2", "new1"])
    expect(Object.keys(state.cards)[0]).toBe("12")
  })

  it("makes no copy of the object, and keeps what was not written", () => {
    const start = stateOf()
    const { state } = applyOpsCopyOnWrite(
      start,
      [{ kind: "set", path: ["cards", "c5"], key: "title", value: "five" }],
      true,
      true
    )
    expect(isWide(state.cards)).toBe(true)
    expect(state.cards.c5.title).toBe("five")
    expect(state.cards.c6).toBe(start.cards.c6)
    expect(state.boards).toBe(start.boards)
    expect("c5" in state.cards).toBe(true)
    expect("nope" in state.cards).toBe(false)
    expect(Object.hasOwn(state.cards, "toString")).toBe(false)
    expect(Array.isArray(state.cards)).toBe(false)
    expectSame({ ...state.cards }, plainOf(state).cards)

    const plain = plainOf(state)
    expect(isWide(plain.cards)).toBe(false)
    expect(Object.isFrozen(plain)).toBe(true)
    expect(Object.isFrozen(plain.cards)).toBe(true)
    expect(plain.cards.c6).toBe(start.cards.c6)
    expect(plain.boards).toBe(start.boards)
    // the same plain value each time
    expect(plainOf(state)).toBe(plain)
    expect(plainOf(plain)).toBe(plain)
  })

  it("leaves each version as it was when a later one is written, or thrown away", () => {
    const start = stateOf()
    const title = (value: string): StateSyncLogOp[] => [
      { kind: "set", path: ["cards", "c5"], key: "title", value },
    ]
    const one = applyOpsCopyOnWrite(start, title("one"), true, true).state
    const two = applyOpsCopyOnWrite(one, title("two"), true, true).state
    expect(() =>
      applyOpsCopyOnWrite(
        one,
        [...title("lost"), { kind: "expect", path: ["meta", "count"], value: -1 }],
        true,
        true
      )
    ).toThrow(OpError)
    expect(start.cards.c5.title).toBe("Card 5")
    expect(one.cards.c5.title).toBe("one")
    expect(two.cards.c5.title).toBe("two")
    expect(plainOf(one).cards.c5.title).toBe("one")
    // a version that was made plain is still written from
    const three = applyOpsCopyOnWrite(one, title("three"), true, true).state
    expect(plainOf(three).cards.c5.title).toBe("three")
    expect(plainOf(one).cards.c5.title).toBe("one")
  })

  it("cannot be written from outside", () => {
    const { state } = applyOpsCopyOnWrite(
      stateOf(),
      [{ kind: "set", path: ["cards", "c5"], key: "title", value: "five" }],
      true,
      true
    )
    const cards = state.cards as Record<string, unknown>
    expect(() => {
      cards.c1 = 1
    }).toThrow(TypeError)
    expect(() => {
      delete cards.c1
    }).toThrow(TypeError)
    expect(() => Object.freeze(cards)).toThrow(TypeError)
    expect(() => Object.defineProperty(cards, "x", { value: 1 })).toThrow(TypeError)
    expect(Object.keys(cards)).toHaveLength(WIDE)
  })

  it("gives the ops plain values, whatever they take out of the state", () => {
    const start = stateOf()
    const edited = applyOpsCopyOnWrite(
      start,
      [
        { kind: "set", path: ["cards", "c5"], key: "title", value: "five" },
        { kind: "set", path: ["boards", 0, "cards", "b1"], key: "title", value: "b" },
      ],
      true,
      true
    ).state
    const { state, inverseOps, resolvedOps } = applyOpsCopyOnWrite(
      edited,
      [
        { kind: "set", path: [], key: "cards", value: {} },
        { kind: "splice", path: ["boards"], index: 0, deleteCount: 1, inserts: [] },
      ],
      true,
      true
    )
    const values = JSON.stringify([inverseOps, resolvedOps])
    expect(values).toContain("five")
    const holdsWide = (value: unknown): boolean =>
      value !== null &&
      typeof value === "object" &&
      (isWide(value) || Object.values(value).some(holdsWide))
    expect(holdsWide(inverseOps)).toBe(false)
    expect(holdsWide(resolvedOps)).toBe(false)
    // and they undo it
    const undone = applyOpsCopyOnWrite(plainOf(state), inverseOps, true).state
    expectSame(undone, plainOf(edited))
  })

  it("a list item that holds a wide object is moved as it is", () => {
    const start = deepFrozen({
      boards: [
        { name: "one", cards: cardsOf(WIDE) },
        { name: "two", cards: cardsOf(3) },
      ],
    })
    const txs: StateSyncLogOp[][] = [
      [{ kind: "set", path: ["boards", 0, "cards", "c1"], key: "title", value: "x" }],
      [
        { kind: "set", path: ["boards", 0, "cards", "c2"], key: "title", value: "y" },
        { kind: "move", path: ["boards"], from: 0, to: 1 },
        { kind: "set", path: ["boards", 1, "cards", "c3"], key: "title", value: "z" },
      ],
    ]
    let plain = start
    let wide = start
    for (const ops of txs) {
      const expected = applyOpsCopyOnWrite(plain, ops, true)
      const got = applyOpsCopyOnWrite(wide, ops, true, true)
      expect(JSON.stringify(got.resolvedOps)).toBe(JSON.stringify(expected.resolvedOps))
      expect(JSON.stringify(got.inverseOps)).toBe(JSON.stringify(expected.inverseOps))
      plain = expected.state
      wide = got.state
    }
    expectSame(plainOf(wide), plain)
  })

  it("a move takes out and puts back the same value, also of an item that holds a wide object", () => {
    const start = deepFrozen({
      boards: [
        { name: "one", cards: cardsOf(WIDE) },
        { name: "two", cards: cardsOf(3) },
      ],
    })
    // written once, so that it is a wide object from here on
    const wide = applyOpsCopyOnWrite(
      start,
      [{ kind: "set", path: ["boards", 0, "cards", "c1"], key: "title", value: "x" }],
      true,
      true
    ).state
    expect(isWide(wide.boards[0].cards)).toBe(true)
    const cases: StateSyncLogOp[][] = [
      [{ kind: "move", path: ["boards"], from: 0, to: "end" }],
      [
        { kind: "set", path: ["boards", 0], key: "name", value: "renamed" },
        { kind: "move", path: ["boards"], from: 0, to: "end" },
      ],
      [
        { kind: "set", path: ["boards", 0, "cards", "c2"], key: "title", value: "y" },
        { kind: "move", path: ["boards"], from: 0, to: "end" },
      ],
    ]
    for (const ops of cases) {
      const { resolvedOps, inverseOps } = applyOpsCopyOnWrite(wide, ops, true, true)
      const [out, put] = resolvedOps.filter((op) => op.kind === "splice")
      const [undoPut, undoOut] = inverseOps.filter((op) => op.kind === "splice")
      if (out?.kind !== "splice" || put?.kind !== "splice") throw new Error("two splices")
      if (undoPut?.kind !== "splice" || undoOut?.kind !== "splice") throw new Error("two splices")
      expect(out.removed).toHaveLength(1)
      expect(put.inserts[0]).toBe(out.removed[0])
      // and the ops that undo it, the other way round
      expect(undoPut.removed[0]).toBe(put.inserts[0])
      expect(undoOut.inserts[0]).toBe(out.removed[0])
      expect(isWide(put.inserts[0] as object)).toBe(false)
    }
  })

  it("random txs leave what copying leaves, at every step", () => {
    let seed = 12345
    const random = (below: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      return seed % below
    }
    const key = () => (random(4) === 0 ? `n${random(40)}` : `c${random(60)}`)
    const card = (): StateSyncLogJSONValue => ({ title: `t${random(1000)}`, tags: [] })
    const op = (): StateSyncLogOp => {
      const at: ["cards"] | ["boards", 0, "cards"] =
        random(5) === 0 ? ["boards", 0, "cards"] : ["cards"]
      switch (random(10)) {
        case 0:
          return { kind: "set", path: at, key: key(), value: card() }
        case 1:
          return { kind: "delete", path: at, key: key() }
        case 2:
          return { kind: "set", path: [...at, key()], key: "title", value: `e${random(1000)}` }
        case 3:
          return { kind: "addToSet", path: [...at, key(), "tags"], value: `tag${random(4)}` }
        case 4:
          return { kind: "setIf", path: at, key: key(), if: "missing", value: card() }
        case 5:
          return { kind: "add", path: ["meta"], key: "count", by: random(3) - 1 }
        case 6:
          return { kind: "expect", path: [...at, key(), "title"], value: "Card 1" }
        case 7:
          return { kind: "set", path: [], key: "cards", value: cardsOf(random(2) ? 3 : WIDE) }
        case 8: {
          // made on the title a card starts with: it fails if the card is gone or was edited
          const id = key()
          return {
            kind: "text",
            path: [...at, id],
            key: "title",
            edits: [{ at: 4, del: 1, insert: "#" }],
            guard: textGuard(`Card ${id.slice(1)}`),
          }
        }
        default:
          return { kind: "set", path: [...at, key()], key: "title", value: `e${random(1000)}` }
      }
    }
    const txs: StateSyncLogOp[][] = []
    for (let i = 0; i < 600; i++) {
      txs.push(Array.from({ length: 1 + random(3) }, op))
    }
    const start = stateOf()
    const { plain, wide, steps } = bothWays(start, txs)
    expect(steps.length).toBeGreaterThan(200)
    // made plain in another order than they were written: each is still its own version
    for (let i = steps.length - 1; i >= 0; i -= 7) {
      expectSame(plainOf(steps[i].wide), steps[i].plain)
    }
    const state = plainOf(wide)
    expectSame(state, plain)
    // what no tx wrote is the object it was
    for (const id of Object.keys(start.cards)) {
      if (plain.cards[id] === start.cards[id]) expect(state.cards[id]).toBe(start.cards[id])
    }
  })
})
