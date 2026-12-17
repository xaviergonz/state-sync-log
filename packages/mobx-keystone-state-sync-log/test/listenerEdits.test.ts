import { reaction } from "mobx"
import { getSnapshot } from "mobx-keystone"
import { draft, StateSyncLogStore, update } from "state-sync-log"
import { describe, expect, it } from "vitest"
import { Board } from "./models2"
import { openTree, settle } from "./openTree"

// Edits that a listener of the document makes while the tree and the document hand a change
// to each other: each one lands once, in both.

const titles = (board: Board) => board.cards.map((card) => card.title)

async function twoUsers() {
  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc({ initialState: { $modelType: "cases/Board" } })
  const open = () =>
    openTree<Board>({
      connection: storeDoc.createConnection(),
      rootType: Board,
      autoCommit: false,
      validateSnapshot: () => {},
    })
  const alice = await open()
  const bob = await open()
  await bob.doc.whenSynced()
  return { alice, bob }
}

describe("a tree action run when a change from the log arrives", () => {
  for (const how of ["a document listener", "a mobx reaction"] as const) {
    it(`is applied to the tree once, from ${how}`, async () => {
      const { alice, bob } = await twoUsers()
      const react = () => {
        const cards = titles(bob.root)
        if (cards.includes("a") && !cards.includes("auto")) {
          bob.root.addCard("auto")
        }
      }
      const stop =
        how === "a document listener"
          ? bob.doc.subscribe(() => react())
          : reaction(
              () => bob.root.cards.length,
              () => react()
            )
      alice.root.addCard("a")
      await alice.doc.whenSynced()
      await settle()
      await bob.doc.whenSynced()
      await settle()
      expect(titles(bob.root)).toEqual(["a", "auto"])
      expect(bob.doc.getState()).toEqual(JSON.parse(JSON.stringify(getSnapshot(bob.root))))
      stop()
    })
  }

  it("is applied once while a status listener edits during it", async () => {
    const { alice, bob } = await twoUsers()
    let edited = false
    bob.doc.subscribeStatus((status) => {
      if (!edited && status.pendingTxs > 0) {
        edited = true
        update(() => {
          ;(draft(bob.doc) as { count: number }).count = 7
        })
      }
    })
    bob.doc.subscribe((state) => {
      const cards = (state as { cards: { title: string }[] }).cards
      if (cards.length === 1 && cards[0].title === "a") {
        bob.root.addCard("auto")
      }
    })
    alice.root.addCard("a")
    await alice.doc.whenSynced()
    await bob.doc.whenSynced()
    await settle()
    expect(titles(bob.root)).toEqual(["a", "auto"])
    expect(bob.root.count).toBe(7)
    expect(bob.doc.getState()).toEqual(JSON.parse(JSON.stringify(getSnapshot(bob.root))))
  })
})

for (const mode of ["validateTree", "validateSnapshot"] as const) {
  describe(`with ${mode}`, () => {
    it("an edit a document listener makes during a tree action reaches the tree", async () => {
      const store = new StateSyncLogStore()
      const storeDoc = await store.createDoc({ initialState: { $modelType: "cases/Board" } })
      const seenByRules: number[] = []
      const alice = await openTree<Board>({
        connection: storeDoc.createConnection(),
        rootType: Board,
        autoCommit: false,
        ...(mode === "validateTree"
          ? {
              validateTree: (board: Board) => {
                seenByRules.push(board.count)
              },
            }
          : { validateSnapshot: () => {} }),
      })
      const stop = alice.doc.subscribe((state) => {
        const board = state as { cards: unknown[]; count: number }
        if (board.cards.length > 0 && board.count === 0) {
          update(() => {
            ;(draft(alice.doc) as { count: number }).count = 42
          })
        }
      })
      alice.root.addCard("a")
      await alice.doc.whenSynced()
      expect(alice.root.count).toBe(42)
      expect(alice.doc.getState()).toEqual(JSON.parse(JSON.stringify(getSnapshot(alice.root))))
      if (mode === "validateTree") {
        expect(seenByRules.at(-1)).toBe(42)
      }
      stop()
    })
  })
}
