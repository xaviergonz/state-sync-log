import { autorun } from "mobx"
import { frozen, getSnapshot, runUnprotected } from "mobx-keystone"
import { failValidation, StateSyncLogDoc, StateSyncLogStore, update } from "state-sync-log"
import { describe, expect, it, vi } from "vitest"
import type { StateSyncLogMobxKeystoneOptions } from "../src/index"
import { Board, Card, Tag } from "./models2"
import { openTree, settle } from "./openTree"

// the binding compares the whole tree with the document inside an `update`: counted below
vi.mock("state-sync-log", async (original) => {
  const actual = await original<typeof import("state-sync-log")>()
  return { ...actual, update: vi.fn(actual.update) }
})

for (const mode of ["validateTree", "validateSnapshot"] as const) {
  describe(`binding cases with ${mode}`, () => {
    async function setup() {
      const store = new StateSyncLogStore()
      const storeDoc = await store.createDoc({ initialState: { $modelType: "cases/Board" } })
      const rejected: unknown[] = []
      const open = (extra: Partial<StateSyncLogMobxKeystoneOptions<Board>> = {}) =>
        openTree<Board>({
          connection: storeDoc.createConnection(),
          rootType: Board,
          autoCommit: false,
          onLocalChangeRejected: (error) => rejected.push(error),
          ...(mode === "validateTree"
            ? {
                validateTree: (board: Board) => {
                  if (board.cards.length > 3) failValidation()
                },
              }
            : {
                validateSnapshot: (state: any) => {
                  if ((state.cards?.length ?? 0) > 3) failValidation()
                },
              }),
          ...extra,
        } as StateSyncLogMobxKeystoneOptions<Board>)
      const same = (...clients: { doc: StateSyncLogDoc<any>; root: Board }[]) => {
        for (const client of clients) {
          expect(client.doc.getState()).toEqual(
            JSON.parse(JSON.stringify(getSnapshot(client.root)))
          )
          expect(client.doc.getState()).toEqual(clients[0].doc.getState())
        }
      }
      return { storeDoc, open, rejected, same }
    }

    it("no reaction sees a change that the document refuses", async () => {
      const { open, rejected } = await setup()
      const alice = await open()
      for (const title of ["1", "2", "3"]) alice.root.addCard(title)
      const seen: number[] = []
      const stop = autorun(() => seen.push(alice.root.cards.length))
      alice.root.addCard("one too many")
      expect(rejected.length).toBe(1)
      // the list changed and went back inside the action: at most a rerun, with the same value
      expect(new Set(seen)).toEqual(new Set([3]))
      stop()
    })

    it("compares the whole tree with the document only when it may differ", async () => {
      const { open } = await setup()
      const alice = await open()
      const bob = await open()
      const reconciles = vi.mocked(update)
      reconciles.mockClear()
      const card = alice.root.addCard("a")
      alice.root.addCard("b")
      card.setTitle("c")
      alice.root.move(0, 1)
      alice.root.setExtra("x", 1)
      alice.root.setExtra("x", undefined)
      await alice.doc.whenSynced()
      await settle()
      expect(bob.root.cards.map((item) => item.title)).toEqual(["b", "c"])
      expect(reconciles).toHaveBeenCalledTimes(0)
    })

    it("emits what an action changed before it threw", async () => {
      const { open, same } = await setup()
      const alice = await open()
      const bob = await open()
      expect(() => alice.root.failHalfway()).toThrow("boom")
      await alice.doc.whenSynced()
      expect(bob.root.cards.map((card) => card.title)).toEqual(["kept"])
      same(alice, bob)
    })

    it("emits changes made outside actions", async () => {
      const { open, same } = await setup()
      const alice = await open()
      const bob = await open()
      runUnprotected(() => {
        alice.root.cards.push(new Card({ title: "A" }))
        alice.root.count = 7
      })
      await alice.doc.whenSynced()
      expect(bob.root.count).toBe(7)
      same(alice, bob)
    })

    it("follows changes made by a listener in the middle of a local change", async () => {
      const { open, same } = await setup()
      const alice = await open()
      const bob = await open()
      const stop = alice.root.keepCount()
      alice.root.addCard("a")
      alice.root.addCard("b")
      alice.root.move(0, 1)
      await alice.doc.whenSynced()
      expect(alice.root.count).toBe(2)
      expect(bob.root.count).toBe(2)
      expect(bob.root.cards.map((card) => card.title)).toEqual(["b", "a"])
      same(alice, bob)
      stop()
    })

    it("follows changes made by a listener in the middle of a received change", async () => {
      const { open, same } = await setup()
      const alice = await open()
      const bob = await open()
      const stop = bob.root.keepCount()
      alice.root.addCard("a")
      await alice.doc.whenSynced()
      await bob.doc.whenSynced()
      await settle()
      expect(bob.root.count).toBe(1)
      expect(alice.root.count).toBe(1)
      same(alice, bob)
      stop()
    })

    it("writes back what onInit adds to a model received without it", async () => {
      const { open, storeDoc, same } = await setup()
      const alice = await open()
      const raw = await StateSyncLogDoc.load<any>({
        connection: storeDoc.createConnection(),
      })
      raw.emit([
        {
          kind: "set",
          path: [],
          key: "cards",
          value: [{ $modelType: "cases/Card", id: "c1", title: "Hello" }],
        },
      ])
      await raw.whenSynced()
      await settle()
      expect(alice.root.cards[0].slug).toBe("hello")
      expect(raw.getState().cards[0].slug).toBe("hello")
      same(alice)
    })

    it("carries frozen values, nested models, deletes and moves", async () => {
      const { open, same } = await setup()
      const alice = await open()
      const bob = await open()
      const card = alice.root.addCard("a")
      alice.root.addCard("b")
      runUnprotected(() => {
        card.meta = frozen({ color: "red" })
        card.tag = new Tag({ name: "t" })
      })
      alice.root.setExtra("x", 1)
      alice.root.setExtra("y", 2)
      alice.root.setExtra("x", undefined)
      await alice.doc.whenSynced()
      const bobCard = bob.root.cards[0]
      expect(bobCard.meta?.data).toEqual({ color: "red" })
      expect(bobCard.tag?.name).toBe("t")
      expect(bob.root.extra).toEqual({ y: 2 })

      runUnprotected(() => {
        card.tag = undefined
        card.meta = undefined
      })
      alice.root.move(0, 1)
      await alice.doc.whenSynced()
      expect(bob.root.cards.map((item) => item.title)).toEqual(["b", "a"])
      expect(bob.root.cards[1].tag).toBe(undefined)
      same(alice, bob)
    })

    it("refuses a value that is not JSON and puts the tree back", async () => {
      const { open, rejected, same } = await setup()
      const alice = await open()
      alice.root.setExtra("x", Number.NaN)
      expect(rejected.length).toBe(1)
      expect(alice.root.extra).toEqual({})
      same(alice)
    })

    it("keeps the instance of a model inside one that had to be created again", async () => {
      const { open, storeDoc, same } = await setup()
      const alice = await open()
      await settle()
      const offline = storeDoc.createConnection()
      const bob = await open({
        connection: { ...offline, subscribe: () => () => {}, append: () => new Promise(() => {}) },
      })
      // pending: a column (no id) holding a card
      const mine = new Card({ title: "mine" })
      bob.root.addColumn("todo", [mine])
      alice.root.addColumn("from alice", [])
      await alice.doc.whenSynced()
      bob.doc.resync()
      await settle()
      // his insert is positional (index 0) and is applied again after hers
      expect(bob.root.columns.map((column) => column.name)).toEqual(["todo", "from alice"])
      // with rules on the JSON the tree takes the final state as a whole, and keystone only
      // keeps the models that stay in place
      if (mode === "validateTree") expect(bob.root.columns[0].cards[0]).toBe(mine)
      else expect(bob.root.columns[0].cards[0].id).toBe(mine.id)
      same(bob)
    })

    it("stops following when disposed", async () => {
      const { open } = await setup()
      const alice = await open()
      const bob = await open()
      bob.dispose()
      bob.root.addCard("after dispose")
      alice.root.addCard("a")
      await alice.doc.whenSynced()
      await settle()
      expect(alice.root.cards.map((card) => card.title)).toEqual(["a"])
      expect(bob.root.cards.map((card) => card.title)).toEqual(["after dispose"])
    })
  })
}

describe("binding cases with validateSnapshot", () => {
  it("brings the tree back after a state that the models cannot hold", async () => {
    const store = new StateSyncLogStore()
    const storeDoc = await store.createDoc({ initialState: { $modelType: "cases/Board" } })
    const alice = await openTree({
      connection: storeDoc.createConnection(),
      rootType: Board,
    })
    const errors: unknown[] = []
    const onError = (error: unknown) => errors.push(error)
    process.on("uncaughtException", onError)
    const raw = await StateSyncLogDoc.load<any>({
      connection: storeDoc.createConnection(),
    })
    raw.emit([{ kind: "set", path: [], key: "count", value: "not a number" }])
    await raw.whenSynced()
    await settle()
    raw.emit([{ kind: "set", path: [], key: "count", value: 5 }])
    await raw.whenSynced()
    await settle()
    process.off("uncaughtException", onError)
    expect(errors.length).toBe(1)
    expect(alice.root.count).toBe(5)
    expect(alice.doc.getState()).toEqual(JSON.parse(JSON.stringify(getSnapshot(alice.root))))
  })
})
