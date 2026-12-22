import { expect, it } from "vitest"
import { draft, type StateSyncLogPush, update } from "../../src/index"
import {
  createTestStore,
  type FlakyConnection,
  flakyConnection,
  loadDoc,
  MemoryLocalPersistence,
  settle,
} from "../utils"

type State = { n: number }

/** A document, and the local copy of an earlier session that edited offline and left. */
async function setup() {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc<State>({ initialState: { n: 0 } })
  const persistence = new MemoryLocalPersistence()
  const offline = flakyConnection(storeDoc)
  const earlier = await loadDoc<State>({ persistence, connection: offline, autoCommit: false })
  offline.setOnline(false)
  update(() => {
    draft(earlier).n = 1
  })
  expect(await earlier.whenPersisted()).toBe(true)
  earlier.dispose()
  return { store, storeDoc, persistence, connection: flakyConnection(storeDoc) }
}

/** Makes the connection give `push` from inside `subscribe`, and counts who is subscribed. */
function pushInsideSubscribe(connection: FlakyConnection, push: StateSyncLogPush) {
  const listeners = { count: 0 }
  const { subscribe } = connection
  connection.subscribe = (listener) => {
    const unsubscribe = subscribe(listener)
    listeners.count++
    listener(push)
    return () => {
      listeners.count--
      unsubscribe()
    }
  }
  return listeners
}

it("a behind push while the disk loads does not lose the edit an earlier session left unsent", async () => {
  const { persistence, connection } = await setup()
  // the disk is slow to answer, and the connection says "behind" meanwhile
  const answer = Promise.withResolvers<void>()
  const load = persistence.load.bind(persistence)
  persistence.load = async (docId) => {
    await answer.promise
    return load(docId)
  }
  const opening = loadDoc<State>({ persistence, connection, autoCommit: false })
  await settle()
  connection.push({ kind: "behind" })
  await settle()
  answer.resolve()
  const doc = await opening
  await doc.whenSynced()

  expect(doc.getSyncedState()).toEqual({ n: 1 })
  expect(doc.getStatus()).toMatchObject({ pendingTxs: 0, hiddenTxs: 0 })
  doc.dispose()
})

it("loads offline from the disk with a connection that says behind as it is subscribed to", async () => {
  const { persistence, connection } = await setup()
  connection.setOnline(false)
  pushInsideSubscribe(connection, { kind: "behind" })
  const doc = await loadDoc<State>({ persistence, connection, autoCommit: false })
  expect(doc.getState()).toEqual({ n: 1 })
  expect(doc.getStatus()).toMatchObject({ pendingTxs: 1, stopped: null })
  doc.dispose()
})

it("a deleted push from inside subscribe leaves the ended document unsubscribed", async () => {
  const { store, storeDoc, persistence, connection } = await setup()
  // the document is deleted, and the connection says so as it is subscribed to
  const incarnation = (await store.incarnationOf(storeDoc.docId))!
  await storeDoc.delete()
  const listeners = pushInsideSubscribe(connection, { kind: "deleted", incarnation })

  const doc = await loadDoc<State>({ persistence, connection, autoCommit: false }).catch(() => null)
  await settle()

  expect(listeners.count).toBe(0)
  doc?.dispose()
})

it("a connection that cannot be subscribed to rejects the load, also with a state on the disk", async () => {
  const { persistence, connection } = await setup()
  connection.subscribe = () => {
    throw new Error("cannot subscribe")
  }
  await expect(loadDoc<State>({ persistence, connection, autoCommit: false })).rejects.toThrow(
    "cannot subscribe"
  )
})
