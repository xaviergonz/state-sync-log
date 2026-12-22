import { expect, it } from "vitest"
import {
  draft,
  type StateSyncLogConnection,
  type StateSyncLogDiscardInfo,
  StateSyncLogError,
  type StateSyncLogFault,
  StateSyncLogMemoryStoreStorage,
  type StateSyncLogPush,
  StateSyncLogStore,
  type StateSyncLogStoreDoc,
  update,
} from "../../src/index"
import { flakyConnection, loadDoc, MemoryLocalPersistence, recordHeard, settle } from "../utils"

type State = { big: string; small: number }

// An entry written offline, under the limit of then, that the store no longer takes: it is
// handed over with what its session wrote after it, and the document goes on.

async function lowered() {
  const storage = new StateSyncLogMemoryStoreStorage()
  const store = new StateSyncLogStore({ storage })
  const storeDoc = await store.createDoc<State>({ initialState: { big: "", small: 0 } })
  // the same data, behind a server that takes entries of 256 KB at most
  const lowered = new StateSyncLogStore({ storage, maxEntryBytes: 256 * 1024 })
  const loweredDoc = lowered.doc(storeDoc.docId)

  // a connection that goes to one server, and later to the other
  let target: StateSyncLogConnection = storeDoc.createConnection()
  const listeners = new Set<(push: StateSyncLogPush) => void>()
  const switching: StateSyncLogConnection = {
    docId: storeDoc.docId,
    sync: (args) => target.sync(args),
    append: (args) => target.append(args),
    commit: (args) => target.commit(args),
    putBlobs: (blobs) => target.putBlobs(blobs),
    touchBlobs: (keys) => target.touchBlobs(keys),
    getBlobs: (keys) => target.getBlobs(keys),
    joinEphemeral: (sessionId, listener) => target.joinEphemeral(sessionId, listener),
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  const through = (doc: StateSyncLogStoreDoc) => {
    target = doc.createConnection()
    target.subscribe((push) => {
      for (const listener of [...listeners]) listener(push)
    })
  }
  through(storeDoc)
  const fakeStoreDoc = {
    docId: storeDoc.docId,
    createConnection: () => switching,
  } as unknown as StateSyncLogStoreDoc

  const txsOnDisk = (persistence: MemoryLocalPersistence) =>
    (persistence.data(storeDoc.docId)?.outboxes ?? []).flatMap((outbox) => outbox.txs).length
  return { storeDoc, loweredDoc, through, fakeStoreDoc, txsOnDisk }
}

it("hands over an entry over a limit that was lowered, with what its session wrote after it", async () => {
  const { storeDoc, loweredDoc, through, fakeStoreDoc, txsOnDisk } = await lowered()
  const persistence = new MemoryLocalPersistence()
  const discards: StateSyncLogDiscardInfo<State>[] = []
  const faults: StateSyncLogFault[] = []
  const connection = flakyConnection(fakeStoreDoc)
  const doc = await loadDoc<State>({
    connection,
    autoCommit: false,
    persistence,
    beforeDiscardLocalChanges: (info) => {
      discards.push(info)
    },
  })
  doc.subscribeFault((fault) => faults.push(fault))
  await doc.whenSynced()

  connection.setOnline(false)
  const before = update(() => {
    draft(doc).small = 1
  })!
  const big = update(() => {
    draft(doc).big = "x".repeat(500 * 1024)
  })!
  const after = update(() => {
    draft(doc).small = 2
  })!
  await doc.whenPersisted()

  through(loweredDoc)
  connection.setOnline(true)
  await doc.whenSynced()
  await settle()

  expect(doc.getStatus().stopped).toBe(null)
  expect(faults).toEqual([])
  // the one before it got in; the large one and the one after it could not
  expect(await before.whenDecided()).toEqual({ kind: "accepted" })
  expect(await big.whenDecided()).toMatchObject({ kind: "rejected", reason: "discarded" })
  expect(await after.whenDecided()).toMatchObject({ kind: "rejected", reason: "discarded" })
  expect(discards.map((info) => [info.reason, info.transactions.length])).toEqual([["tooLarge", 2]])
  expect(discards[0].optimisticState).toMatchObject({ small: 2 })
  expect(doc.getState()).toEqual({ big: "", small: 1 })
  await doc.whenPersisted()
  expect(txsOnDisk(persistence)).toBe(0)

  // the session goes on
  update(() => {
    draft(doc).small = 3
  })
  await doc.whenSynced()
  expect((await storeDoc.readCommittedState()).lastIndex).toBe(2)
  doc.dispose()
})

it("hands over an inherited entry over the limit at the next load", async () => {
  const { loweredDoc, fakeStoreDoc, txsOnDisk } = await lowered()
  const persistence = new MemoryLocalPersistence()
  const connection = flakyConnection(fakeStoreDoc)
  const first = await loadDoc<State>({
    connection,
    autoCommit: false,
    persistence,
  })
  await first.whenSynced()
  connection.setOnline(false)
  update(() => {
    draft(first).big = "x".repeat(500 * 1024)
  })
  await first.whenPersisted()
  first.dispose()
  expect(txsOnDisk(persistence)).toBe(1)

  const discards: StateSyncLogDiscardInfo<State>[] = []
  const second = await loadDoc<State>({
    connection: loweredDoc.createConnection(),
    autoCommit: false,
    persistence,
    beforeDiscardLocalChanges: (info) => {
      discards.push(info)
    },
  })
  await second.whenSynced()
  await settle()
  expect(second.getStatus().stopped).toBe(null)
  expect(discards.map((info) => info.reason)).toEqual(["tooLarge"])
  expect(second.getState().big).toBe("")
  await second.whenPersisted()
  expect(txsOnDisk(persistence)).toBe(0)
  second.dispose()
})

it("reads and hands over when the store refuses an entry for a limit the client had not learned", async () => {
  const { loweredDoc } = await lowered()
  // a connection that does not say the limit of the store until an append was refused
  const real = loweredDoc.createConnection()
  let refused = false
  const quiet: StateSyncLogConnection = {
    ...real,
    sync: async (args) => {
      const answer = await real.sync(args)
      if (!refused && answer.kind === "ok") {
        const { maxEntryBytes: _, ...rest } = answer
        return rest
      }
      return answer
    },
    append: async (args) => {
      try {
        return await real.append(args)
      } catch (error) {
        refused = true
        throw error
      }
    },
  }
  const discards: StateSyncLogDiscardInfo<State>[] = []
  const doc = await loadDoc<State>({
    connection: quiet,
    autoCommit: false,
    beforeDiscardLocalChanges: (info) => {
      discards.push(info)
    },
  })
  await doc.whenSynced()
  const big = update(() => {
    draft(doc).big = "x".repeat(500 * 1024)
  })!
  expect(await big.whenDecided()).toMatchObject({ kind: "rejected", reason: "discarded" })
  expect(discards.map((info) => info.reason)).toEqual(["tooLarge"])
  expect(doc.getStatus().stopped).toBe(null)
  doc.dispose()
})

it("hands over an entry refused for its size when a read learned the lower limit before the refusal", async () => {
  const { loweredDoc, through, fakeStoreDoc } = await lowered()
  const connection = flakyConnection(fakeStoreDoc)
  const discards: StateSyncLogDiscardInfo<State>[] = []
  const doc = await loadDoc<State>({
    connection,
    autoCommit: false,
    beforeDiscardLocalChanges: (info) => {
      discards.push(info)
    },
  })
  await doc.whenSynced()
  // the refusal of the append is late
  const late = Promise.withResolvers<void>()
  const append = connection.append
  connection.append = async (args) => {
    try {
      return await append(args)
    } catch (error) {
      await late.promise
      throw error
    }
  }
  through(loweredDoc)
  const big = update(() => {
    draft(doc).big = "x".repeat(500 * 1024)
  })!
  await settle()
  // a read meanwhile learns the limit, and leaves the entry in flight alone
  doc.resync()
  await settle()
  expect(doc.getStatus().connection).toBe("live")
  expect(discards).toEqual([])

  // the refusal says the limit the client already knows
  late.resolve()
  expect(await big.whenDecided()).toMatchObject({ kind: "rejected", reason: "discarded" })
  expect(doc.getStatus().stopped).toBe(null)
  expect(discards.map((info) => info.reason)).toEqual(["tooLarge"])
  doc.dispose()
})

it("stops when the store refuses for its size an entry its own limit lets through", async () => {
  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc<State>({ initialState: { big: "", small: 0 } })
  const real = storeDoc.createConnection()
  let appends = 0
  // the limit the refusal says is the one the client knows: reading would not change anything
  const stubborn: StateSyncLogConnection = {
    ...real,
    append: async () => {
      appends++
      throw new StateSyncLogError("tooLarge", undefined, { maxEntryBytes: store.maxEntryBytes })
    },
  }
  const faults: string[] = []
  const doc = await loadDoc<State>({
    connection: stubborn,
    autoCommit: false,
  })
  recordHeard(doc, faults)
  await doc.whenSynced()
  update(() => {
    draft(doc).small = 1
  })
  await expect.poll(() => doc.getStatus().stopped?.reason).toBe("refused")
  expect(appends).toBe(1)
  expect(faults).toEqual(["refused"])
  doc.dispose()
})

it("stops when the store refuses an entry for its size without saying its limit", async () => {
  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc<State>({ initialState: { big: "", small: 0 } })
  const real = storeDoc.createConnection()
  let appends = 0
  // nothing in the refusal tells which entry does not fit, nor what a read would drop
  const silent: StateSyncLogConnection = {
    ...real,
    append: async () => {
      appends++
      throw new StateSyncLogError("tooLarge")
    },
  }
  const faults: string[] = []
  const doc = await loadDoc<State>({ connection: silent, autoCommit: false })
  recordHeard(doc, faults)
  await doc.whenSynced()
  update(() => {
    draft(doc).big = "x".repeat(500 * 1024)
  })
  await expect.poll(() => doc.getStatus().stopped?.reason).toBe("refused")
  expect(appends).toBe(1)
  expect(faults).toEqual(["refused"])
  doc.dispose()
})

it("reads again at each refusal for size when the one before ended in a hand-over", async () => {
  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc<State>({ initialState: { big: "", small: 0 } })
  const real = storeDoc.createConnection()
  // a store whose limit is lowered twice, and that says it only when it is read
  let limit = 1024 * 1024
  const lowering: StateSyncLogConnection = {
    ...real,
    sync: async (args) => {
      const answer = await real.sync(args)
      return answer.kind === "ok" ? { ...answer, maxEntryBytes: limit } : answer
    },
    append: async (args) => {
      if (args.entries.some((bytes) => bytes.length > limit)) {
        throw new StateSyncLogError("tooLarge", undefined, { maxEntryBytes: limit })
      }
      return real.append(args)
    },
  }
  const discards: StateSyncLogDiscardInfo<State>[] = []
  const doc = await loadDoc<State>({
    connection: lowering,
    autoCommit: false,
    beforeDiscardLocalChanges: (info) => {
      discards.push(info)
    },
  })
  await doc.whenSynced()
  for (const [bytes, size] of [
    [256 * 1024, 500 * 1024],
    [64 * 1024, 100 * 1024],
  ]) {
    limit = bytes
    const big = update(() => {
      draft(doc).big = "x".repeat(size)
    })!
    expect(await big.whenDecided()).toMatchObject({ kind: "rejected", reason: "discarded" })
    expect(doc.getStatus().stopped).toBe(null)
  }
  expect(discards.map((info) => info.reason)).toEqual(["tooLarge", "tooLarge"])
  doc.dispose()
})
