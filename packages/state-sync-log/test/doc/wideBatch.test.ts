import { describe, expect, it } from "vitest"
import {
  failValidation,
  memoValidation,
  plainStateOf,
  type StateSyncLogApplyTx,
  type StateSyncLogConnection,
  StateSyncLogDoc,
  type StateSyncLogOp,
  type StateSyncLogSchema,
  StateSyncLogStore,
} from "../../src/index"
import { isWide } from "../../src/ops/wideObject"

type Card = { title: string; tags: string[] }
type Board = { cards: Record<string, Card>; meta: { count: number } }

const WIDE = 1100

function boardOf(): Board {
  const cards: Record<string, Card> = {}
  for (let i = 0; i < WIDE; i++) cards[`c${i}`] = { title: `Card ${i}`, tags: [] }
  return { cards, meta: { count: WIDE } }
}

const title = (id: string, value: string): StateSyncLogOp[] => [
  { kind: "set", path: ["cards", id], key: "title", value },
]
const add = (id: string, value = id): StateSyncLogOp[] => [
  { kind: "set", path: ["cards"], key: id, value: { title: value, tags: [] } },
]
const remove = (id: string): StateSyncLogOp[] => [{ kind: "delete", path: ["cards"], key: id }]

const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
async function settle() {
  for (let i = 0; i < 20; i++) await tick()
}

function holdsWide(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === "object" &&
    (isWide(value) || Object.values(value).some(holdsWide))
  )
}

function deepFrozen(value: unknown): boolean {
  return (
    value === null ||
    typeof value !== "object" ||
    (Object.isFrozen(value) && Object.values(value).every(deepFrozen))
  )
}

async function storeDocOf() {
  return new StateSyncLogStore({}).createDoc<Board>({ initialState: boardOf() })
}

const plainSchema: StateSyncLogSchema<Board> = {}

async function load(
  connection: StateSyncLogConnection,
  schema: StateSyncLogSchema<Board> = plainSchema
) {
  return StateSyncLogDoc.load<Board>({ ...schema, connection, autoCommit: false })
}

/**
 * Txs of every kind over the map, as a writer without rules emits them. For a reader with
 * `ruled` some are rejected, and some no longer apply on top of what it rejected.
 */
function mixedTxs(count: number): StateSyncLogOp[][] {
  const txs: StateSyncLogOp[][] = []
  for (let i = 0; i < count; i++) {
    switch (i % 7) {
      case 0:
        txs.push(title(`c${i}`, `New ${i}`))
        break
      case 1:
        txs.push(add(`n${i}`))
        break
      case 2:
        txs.push(remove(`c${i + 300}`))
        break
      case 3:
        txs.push(title(`c${i}`, "bad"))
        break
      case 4:
        txs.push(add(`x${i}`, "bad"))
        break
      case 5:
        txs.push([...add(`m${i}`), ...title(`m${i}`, `both ${i}`), ...remove(`n${i - 4}`)])
        break
      default:
        // of a card whose tx was rejected: it does not apply
        txs.push(title(`x${i - 2}`, `late ${i}`))
    }
  }
  return txs
}

const noBad = memoValidation((card: Card) => {
  if (card.title === "bad") {
    failValidation("bad title")
  }
})
const ruled: StateSyncLogSchema<Board> = {
  validate: (board) => {
    for (const id in board.cards) {
      noBad(board.cards[id])
    }
  },
}

describe("a batch over an object of very many keys", () => {
  it("leaves the state that taking the txs one by one leaves, as plain frozen JSON", async () => {
    const storeDoc = await storeDocOf()
    const writer = await load(storeDoc.createConnection())
    // takes them one by one, as they are pushed
    const live = await load(storeDoc.createConnection(), ruled)
    for (const ops of mixedTxs(160)) {
      await writer.emit(ops).whenDecided()
      await tick()
    }
    await settle()
    expect(live.getStatus().uncommittedEntries).toBe(160)
    expect(live.getSyncedState().cards.x4).toBeUndefined()
    expect(writer.getSyncedState().cards.x4.title).toBe("late 6")

    // takes them all in one batch
    const seen: unknown[] = []
    const cold = await load(storeDoc.createConnection(), ruled)
    cold.subscribe((change) => seen.push(change))
    await settle()

    const state = cold.getSyncedState()
    expect(JSON.stringify(state)).toBe(JSON.stringify(live.getSyncedState()))
    expect(cold.getState()).toBe(state)
    expect(holdsWide(state)).toBe(false)
    expect(deepFrozen(state)).toBe(true)
    expect(Object.keys(state.cards).length).toBeGreaterThan(WIDE - 100)

    // and goes on from there: another batch, on top of what the first left
    for (let i = 0; i < 5; i++) writer.emit(title(`c${900 + i}`, `Later ${i}`))
    await writer.emit(add("last")).whenDecided()
    await settle()
    expect(JSON.stringify(cold.getState())).toBe(JSON.stringify(live.getState()))
    expect(cold.getState().cards.last.title).toBe("last")
    expect(holdsWide(cold.getState())).toBe(false)
    expect(holdsWide(seen)).toBe(false)
    // what no tx of the batch wrote is the object it was
    expect(cold.getState().cards.c1).toBe(state.cards.c1)
    for (const doc of [writer, live, cold]) doc.dispose()
  })

  it("places pending edits again without giving out anything but plain states", async () => {
    const storeDoc = await storeDocOf()
    const inner = storeDoc.createConnection()
    const reader = await load({ ...inner, append: () => new Promise(() => {}) }, ruled)
    const writer = await load(storeDoc.createConnection())
    const states: Board[] = []
    reader.subscribe(() => states.push(reader.getState()))
    for (let i = 0; i < 30; i++) reader.emit(i % 3 === 0 ? add(`p${i}`) : title(`c${i}`, `P${i}`))
    for (let i = 0; i < 5; i++) {
      await writer.emit(title(`c${1000 + i}`, `W${i}`)).whenDecided()
      await settle()
    }
    expect(reader.getStatus().pendingTxs).toBe(30)
    const state = reader.getState()
    expect(state.cards.p0.title).toBe("p0")
    expect(state.cards.c1.title).toBe("P1")
    expect(state.cards.c1004.title).toBe("W4")
    expect(reader.getSyncedState().cards.c1.title).toBe("Card 1")
    for (const one of [...states, state, reader.getSyncedState()]) {
      expect(holdsWide(one)).toBe(false)
      expect(deepFrozen(one)).toBe(true)
    }
    reader.dispose()
    writer.dispose()
  })

  it("gives applyTx one state per tx: the candidate of one is the previous of the next", async () => {
    const storeDoc = await storeDocOf()
    const writer = await load(storeDoc.createConnection())
    for (let i = 0; i < 20; i++) writer.emit(i % 4 === 3 ? add(`n${i}`) : title(`c${i}`, `T${i}`))
    await writer.emit(title("c50", "bad")).whenDecided()
    await settle()

    const pairs: { previous: Board; candidate: Board }[] = []
    let mirrored: Board | undefined
    const applyTx: StateSyncLogApplyTx<Board> = {
      reset(state) {
        mirrored = state
      },
      apply(_ops, { previous, candidate }) {
        if (candidate.cards.c50.title === "bad") {
          failValidation("bad title")
        }
        pairs.push({ previous, candidate })
      },
      revert() {},
    }
    const doc = await load(storeDoc.createConnection(), { applyTx })
    await settle()

    expect(pairs).toHaveLength(20)
    expect(plainStateOf(pairs[0].previous)).toBe(mirrored)
    for (let i = 1; i < pairs.length; i++) {
      expect(pairs[i].previous).toBe(pairs[i - 1].candidate)
      // what the tx did not write is the same object on both sides
      expect(pairs[i].candidate.cards.c999).toBe(pairs[i].previous.cards.c999)
      expect(pairs[i].candidate.meta).toBe(pairs[i].previous.meta)
    }
    // a state that was kept reads as it was, and is the document's as plain JSON
    expect(pairs[0].candidate.cards.c0.title).toBe("T0")
    expect(pairs[0].candidate.cards.c1.title).toBe("Card 1")
    expect(Object.keys(pairs[3].candidate.cards)).toHaveLength(WIDE + 1)
    expect(() => {
      ;(pairs[3].candidate.cards as Record<string, unknown>).x = 1
    }).toThrow(TypeError)
    const last = pairs[pairs.length - 1].candidate
    expect(plainStateOf(last)).toBe(doc.getState())
    expect(doc.getState().cards.c50.title).toBe("Card 50")
    expect(holdsWide(doc.getState())).toBe(false)
    doc.dispose()
    writer.dispose()
  })
})

describe("plainStateOf", () => {
  it("gives the object behind what a validator reads, and counts all of it as read", async () => {
    let runs = 0
    let taken: Card | undefined
    let tags = -1
    const rule = memoValidation((card: Card) => {
      runs++
      // one thing read through the view, the rest from what is behind it
      if (card.title === "bad") {
        failValidation("bad title")
      }
      taken = plainStateOf(card)
      tags = taken.tags.length
    })
    const storeDoc = await storeDocOf()
    const doc = await load(storeDoc.createConnection(), {
      validate: (board) => rule(board.cards.c1),
    })
    await doc.emit(title("c1", "one")).whenDecided()
    expect(runs).toBe(1)
    await doc.emit(title("c2", "two")).whenDecided()
    // nothing in the card changed
    expect(runs).toBe(1)
    await doc
      .emit([{ kind: "addToSet", path: ["cards", "c1", "tags"], value: "red" }])
      .whenDecided()
    // it did not read the tags through the view, and still runs
    expect(runs).toBe(2)
    expect(tags).toBe(1)
    expect(taken).toBe(doc.getState().cards.c1)
    expect(plainStateOf(doc.getState())).toBe(doc.getState())
    expect(plainStateOf(3)).toBe(3)
    doc.dispose()
  })

  it("a memoized function is told the same whether it gets a view or what is behind it", async () => {
    const seen: string[] = []
    const rule = memoValidation((card: Card) => {
      seen.push(card.title)
      if (card.title === "bad") {
        failValidation("bad title")
      }
    })
    const storeDoc = await storeDocOf()
    const doc = await load(storeDoc.createConnection(), {
      validate: (board) => {
        rule(board.cards.c1)
        rule(plainStateOf(board.cards.c1))
      },
    })
    seen.length = 0
    expect((await doc.emit(title("c1", "fine")).whenDecided()).kind).toBe("accepted")
    expect(seen.length).toBeGreaterThan(0)
    expect(new Set(seen)).toEqual(new Set(["fine"]))
    expect(() => doc.emit(title("c1", "bad"))).toThrow("bad title")
    expect(doc.getState().cards.c1.title).toBe("fine")
    doc.dispose()
  })
})
