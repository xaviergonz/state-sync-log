import { afterEach, expect, it, vi } from "vitest"
import {
  draft,
  StateSyncLogError,
  type StateSyncLogPush,
  StateSyncLogStore,
  update,
} from "../../src/index"
import { flakyConnection, loadDoc, MemoryLocalPersistence, recordHeard, settle } from "../utils"

type State = { items: string[] }

const options = { autoCommit: false as const }

afterEach(() => {
  vi.useRealTimers()
})

async function setup() {
  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc<State>({ initialState: { items: ["a"] } })
  const inner = storeDoc.createConnection()
  const count = { syncs: 0, failNextFetch: false }
  const connection = {
    ...inner,
    sync: (args: Parameters<typeof inner.sync>[0]) => {
      count.syncs++
      return inner.sync(args)
    },
    getBlobs: async (keys: string[]) => {
      if (count.failNextFetch) {
        count.failNextFetch = false
        throw new StateSyncLogError("unavailable")
      }
      return inner.getBlobs(keys)
    },
  }
  return { store, storeDoc, connection, count }
}

it("a head whose chunks could not be fetched is not asked for again as one that is gone", async () => {
  const { store, connection, count } = await setup()
  count.failNextFetch = true
  // the link failed, and that is what the load says: the store was not asked for the head
  // again, as it is for one a commit has retired the chunks of
  await expect(loadDoc<State>({ ...options, connection })).rejects.toMatchObject({
    code: "unavailable",
  })
  await settle()
  expect(count.syncs).toBe(1)
  store.dispose()
})

it("a loaded document whose fetch of a new head fails reads it again as after any failure", async () => {
  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc<State>({ initialState: { items: ["a"] } })
  const connection = flakyConnection(storeDoc)
  let failNextFetch = false
  const { getBlobs } = connection
  connection.getBlobs = async (keys) => {
    if (failNextFetch) {
      failNextFetch = false
      throw new StateSyncLogError("unavailable")
    }
    return getBlobs(keys)
  }
  const doc = await loadDoc<State>({ ...options, connection })
  const other = await loadDoc<State>({ ...options, connection: storeDoc.createConnection() })
  const faults: string[] = []
  recordHeard(doc, faults)

  // while it is away the other writes and commits: it has to start again from that head
  connection.setOnline(false)
  update(() => {
    draft(other).items = Array.from({ length: 2000 }, (_, i) => `item ${i}`)
  })
  await other.whenSynced()
  await other.commit()
  // the read is made again after a while: the test makes that while pass
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  failNextFetch = true
  connection.setOnline(true)
  const synced = doc.whenSynced()
  await vi.advanceTimersByTimeAsync(60_000)
  await synced

  // the fetch that failed was made, and the next read brought the head
  expect(failNextFetch).toBe(false)
  expect(doc.getSyncedState()).toEqual(other.getSyncedState())
  expect(faults).toEqual([])
  doc.dispose()
  other.dispose()
  store.dispose()
})

it("a load with nothing to show fails when the connection is lost between two reads, whatever the read on its way is answered", async () => {
  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc<State>({ initialState: { items: [] } })
  const writer = await loadDoc<State>({ ...options, connection: storeDoc.createConnection() })
  // more than one read brings
  for (let i = 0; i < 600; i++) {
    update(() => {
      draft(writer).items[0] = `item ${i}`
    })
  }
  await writer.whenSynced()

  const inner = storeDoc.createConnection()
  let syncs = 0
  let listener: ((push: StateSyncLogPush) => void) | null = null
  const connection = {
    ...inner,
    subscribe: (given: (push: StateSyncLogPush) => void) => {
      listener = given
      return inner.subscribe(given)
    },
    sync: async (args: Parameters<typeof inner.sync>[0]) => {
      syncs++
      const answer = await inner.sync(args)
      // the connection is lost while the second answer is on its way, and that one comes
      if (syncs === 2) listener?.({ kind: "disconnected" })
      return answer
    },
  }
  // not a document with part of the log, as it would be had that answer been taken
  const persistence = new MemoryLocalPersistence()
  await expect(loadDoc<State>({ ...options, connection, persistence })).rejects.toMatchObject({
    code: "unavailable",
  })
  await settle()
  expect(syncs).toBe(2)
  // the answer that came afterwards was not taken: what a load that failed keeps is what the
  // store said until then, a head and the entries after it
  const data = persistence.data(storeDoc.docId)!
  expect(data.head).not.toBeNull()
  expect(data.entries.length).toBeLessThan(600)
  store.dispose()
})
