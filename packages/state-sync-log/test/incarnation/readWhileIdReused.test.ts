import { expect, it } from "vitest"
import { StateSyncLogDoc } from "../../src/index"
import type { StateSyncLogStore } from "../../src/store/StateSyncLogStore"
import { createTestStore } from "../utils"

// A read of the store that is fetching the chunks of a document while the document is deleted
// and created again under the same id reads the new one, even when its head has the same
// version as the head of the one that was deleted.

type State = { name: string }

async function setup() {
  const { store } = createTestStore()
  const first = await store.createDoc<State>({ docId: "x", initialState: { name: "first" } })
  const firstHead = (await store.storage.getHead("x"))!
  const getBlob = store.storage.getBlob.bind(store.storage)
  let raced = false
  store.storage.getBlob = async (docId, key) => {
    if (key === firstHead.root && !raced) {
      raced = true
      await first.delete()
      await store.createDoc<State>({ docId: "x", initialState: { name: "second" } })
      const secondHead = (await store.storage.getHead("x"))!
      expect(secondHead.headVersion).toBe(firstHead.headVersion)
      expect(secondHead.incarnation).not.toBe(firstHead.incarnation)
    }
    return getBlob(docId, key)
  }
  return { store, first }
}

async function incarnationOf(store: StateSyncLogStore) {
  return (await store.storage.getHead("x"))!.incarnation
}

it("reads the committed state of the new document when the id is reused while it reads", async () => {
  const { store, first } = await setup()
  const committed = await first.readCommittedState<State>()
  expect(committed.state).toEqual({ name: "second" })
  expect(committed.incarnation).toBe(await incarnationOf(store))
})

it("reads a snapshot of the new document when the id is reused while it reads", async () => {
  const { first } = await setup()
  const snapshot = await first.readSnapshot()
  expect(StateSyncLogDoc.readState<State>({ snapshot })).toEqual({ name: "second" })
})
