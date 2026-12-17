import { afterEach, expect, it, vi } from "vitest"
import { parseLocalKey } from "../../src/doc/localRecords"
import { draft, type StateSyncLogDiscardInfo, StateSyncLogStore, update } from "../../src/index"
import {
  backupOf,
  flakyConnection,
  loadDoc,
  MemoryLocalPersistence,
  recordHeard,
  restoreBackup,
  settle,
} from "../utils"

type State = { items: string[] }

// A backup that goes back without the store being given a new generation is a mistake of the
// operator. A client that had read further than the store is at now can tell: the log, or the
// head, went back.
async function setup(persistence?: MemoryLocalPersistence) {
  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc<State>({ initialState: { items: [] } })
  const open = async (options: { online?: boolean } = {}) => {
    const connection = flakyConnection(storeDoc)
    connection.setOnline(options.online ?? true)
    const discards: StateSyncLogDiscardInfo<State>[] = []
    const faults: string[] = []
    const doc = await loadDoc<State>({
      connection,
      autoCommit: false,
      ...(persistence ? { persistence } : null),
      beforeDiscardLocalChanges: (info) => {
        discards.push(info)
      },
      whileLoading: (loading) => {
        recordHeard(loading, faults)
      },
    })
    const add = (item: string) =>
      update(() => {
        draft(doc).items.push(item)
      })!
    return { doc, connection, discards, faults, add }
  }
  return { store, storeDoc, open }
}

for (const commit of [false, true]) {
  it(`stops a client the store is behind of (commit after the backup: ${commit})`, async () => {
    const { store, open } = await setup()
    const alice = await open()
    alice.add("x1")
    await alice.doc.whenSynced()
    const backup = backupOf(store)
    alice.add("x2")
    await alice.doc.whenSynced()
    if (commit) {
      await alice.doc.commit()
    }
    await settle()

    alice.connection.setOnline(false)
    const unsent = alice.add("offline")
    await restoreBackup(store, backup, { reset: false })
    alice.connection.setOnline(true)
    await expect.poll(() => alice.doc.getStatus().stopped?.reason).toBe("historyReplaced")
    await settle()

    expect(alice.faults).toEqual(["historyReplaced"])
    expect(alice.doc.getState().items).toEqual(["x1", "x2", "offline"])
    // a document that keeps no local copy has the work nowhere else
    expect(alice.discards).toHaveLength(1)
    expect(alice.discards[0]).toMatchObject({
      reason: "historyReplaced",
      transactions: [{ id: unsent.id }],
    })
    expect(unsent.decision).toEqual({ kind: "rejected", reason: "discarded" })
    // the store took nothing of it
    expect((await open()).doc.getState().items).toEqual(["x1"])
  })
}

for (const commit of [false, true]) {
  it(`keeps the unsent work of a device the store is behind of, and sends it when the document is loaded again (commit in the backup: ${commit})`, async () => {
    const persistence = new MemoryLocalPersistence()
    const { store, storeDoc, open } = await setup(persistence)
    const keys = (prefix: string) =>
      persistence.keys(storeDoc.docId).filter((key) => key.startsWith(prefix))
    const alice = await open()
    alice.add("x1")
    await alice.doc.whenSynced()
    if (commit) {
      await alice.doc.commit()
    }
    await settle()
    const backup = backupOf(store)
    // what the store loses is of somebody else: the txs of alice follow the last it has of her
    const bob = await open()
    bob.add("x2")
    await bob.doc.whenSynced()
    bob.doc.dispose()
    await settle()
    expect(alice.doc.getState().items).toEqual(["x1", "x2"])
    await alice.doc.whenPersisted()

    alice.connection.setOnline(false)
    // one that got to the disk, and one that did not
    alice.add("stored")
    await alice.doc.whenPersisted()
    await restoreBackup(store, backup, { reset: false })
    const unsent = alice.add("queued")
    alice.connection.setOnline(true)
    await expect.poll(() => alice.doc.getStatus().stopped?.reason).toBe("historyReplaced")
    await alice.doc.whenPersisted()
    await settle()

    expect(alice.faults).toEqual(["historyReplaced"])
    // nothing is handed over: it is on disk, for the document that is loaded next
    expect(alice.discards).toEqual([])
    expect(unsent.decision).toBeNull()
    expect(keys("h/")).toEqual([])
    expect(keys("e/")).toEqual([])
    expect(keys("o/")).toHaveLength(2)
    const stored = persistence.data(storeDoc.docId)?.outboxes.flatMap((outbox) => outbox.txs)
    expect(stored?.map(({ baseIndex }) => baseIndex)).toEqual([0, 0])

    alice.doc.dispose()
    const again = await open()
    await again.doc.whenSynced()
    await settle()
    expect(again.faults).toEqual([])
    expect(again.discards).toEqual([])
    expect(again.doc.getState().items).toEqual(["x1", "stored", "queued"])
    expect((await open()).doc.getState().items).toEqual(["x1", "stored", "queued"])
    expect(keys("o/")).toEqual([])
  })
}

it("does not show a tx written on entries the local copy has not got to until the store has said", async () => {
  const persistence = new MemoryLocalPersistence()
  const { store, storeDoc, open } = await setup(persistence)
  const records = () => persistence.docs.get(storeDoc.docId) as Map<string, Uint8Array>
  const alice = await open()
  alice.add("x1")
  await alice.doc.whenSynced()
  const backup = backupOf(store)
  const stale = await open()
  for (const item of ["x2", "x3", "x4", "x5"]) {
    stale.add(item)
  }
  await stale.doc.whenSynced()
  await settle()
  await alice.doc.whenPersisted()

  // alice finds out. A tab that has not yet stores an edit after her cleanup, written on the
  // fifth entry of a log that has one now
  alice.connection.setOnline(false)
  stale.connection.setOnline(false)
  await restoreBackup(store, backup, { reset: false })
  alice.connection.setOnline(true)
  await expect.poll(() => alice.doc.getStatus().stopped?.reason).toBe("historyReplaced")
  await alice.doc.whenPersisted()
  stale.add("late")
  await stale.doc.whenPersisted()
  alice.doc.dispose()
  stale.doc.dispose()
  const [key, bytes] = [...records()].find(([key]) => key.startsWith("o/")) as [string, Uint8Array]

  // the document that is loaded next sends it and commits, and its record comes back: what a
  // session that ends before deleting it leaves
  const sender = await open()
  await sender.doc.whenSynced()
  await sender.doc.commit()
  await sender.doc.whenPersisted()
  sender.doc.dispose()
  expect(sender.doc.getState().items).toEqual(["x1", "late"])
  expect(persistence.keys(storeDoc.docId).filter((key) => key.startsWith("o/"))).toEqual([])
  records().set(key, bytes)

  // the head covers it, and it says it was written after what the head covers
  const offline = await open({ online: false })
  expect(offline.doc.getState().items).toEqual(["x1", "late"])
  expect(offline.doc.getStatus().hiddenTxs).toBe(1)
  offline.connection.setOnline(true)
  await offline.doc.whenSynced()
  expect(offline.doc.getState().items).toEqual(["x1", "late"])
  expect(offline.doc.getStatus()).toMatchObject({ hiddenTxs: 0, pendingTxs: 0 })
})

it("hands over, when the document is loaded again, the unsent work that followed work the store lost", async () => {
  const persistence = new MemoryLocalPersistence()
  const { store, open } = await setup(persistence)
  const alice = await open()
  alice.add("x1")
  await alice.doc.whenSynced()
  const backup = backupOf(store)
  // the store loses this one, and the next one of alice cannot follow the last it has of her
  alice.add("x2")
  await alice.doc.whenSynced()
  alice.connection.setOnline(false)
  const unsent = alice.add("offline")
  await restoreBackup(store, backup, { reset: false })
  alice.connection.setOnline(true)
  await expect.poll(() => alice.doc.getStatus().stopped?.reason).toBe("historyReplaced")
  await alice.doc.whenPersisted()
  expect(alice.discards).toEqual([])
  alice.doc.dispose()

  const again = await open()
  await again.doc.whenSynced()
  await settle()
  expect(again.discards).toHaveLength(1)
  expect(again.discards[0]).toMatchObject({
    reason: "outOfSequence",
    transactions: [{ id: unsent.id }],
  })
  expect(again.doc.getState().items).toEqual(["x1"])
})

it("leaves the records of other generations when it cleans the copy of a history the store lost", async () => {
  const persistence = new MemoryLocalPersistence()
  const { store, storeDoc, open } = await setup(persistence)
  const alice = await open()
  alice.add("x1")
  await alice.doc.whenSynced()
  const backup = backupOf(store)
  alice.add("x2")
  await alice.doc.whenSynced()
  alice.connection.setOnline(false)
  alice.add("offline")
  await alice.doc.whenPersisted()

  // what an older generation of the store left on this device: a head, entries and work
  const records = persistence.docs.get(storeDoc.docId) as Map<string, Uint8Array>
  const [history] = persistence.histories(storeDoc.docId)
  const older = new Map<string, Uint8Array>()
  for (const [key, bytes] of records) {
    const parsed = parseLocalKey(key)
    if (parsed === null || parsed.kind === "chunk") continue
    older.set(`${key.slice(0, 2)}older/its-incarnation${key.slice(2 + history.length)}`, bytes)
  }
  expect([...older.keys()].map((key) => key.slice(0, 2)).sort()).toEqual(
    expect.arrayContaining(["e/", "h/", "o/"])
  )
  for (const [key, bytes] of older) records.set(key, bytes)

  await restoreBackup(store, backup, { reset: false })
  alice.connection.setOnline(true)
  await expect.poll(() => alice.doc.getStatus().stopped?.reason).toBe("historyReplaced")
  await alice.doc.whenPersisted()
  await settle()

  // only the records of the generation the store lost were cleaned
  const after = persistence.docs.get(storeDoc.docId) as Map<string, Uint8Array>
  for (const [key, bytes] of older) expect(after.get(key)).toBe(bytes)
})

/** A disk whose next write can be held, and made to fail once it is let go. */
class HeldPersistence extends MemoryLocalPersistence {
  private held: Promise<void> | null = null
  private release: (() => void) | null = null
  failNext = false

  hold(): void {
    this.held = new Promise((resolve) => {
      this.release = resolve
    })
  }

  letGo(): void {
    this.release?.()
    this.held = null
  }

  override async write(...args: Parameters<MemoryLocalPersistence["write"]>): Promise<void> {
    if (this.held) await this.held
    if (this.failNext) {
      this.failNext = false
      throw new Error("disk full")
    }
    return super.write(...args)
  }
}

afterEach(() => {
  vi.useRealTimers()
})

async function untilStopped(doc: { getStatus(): { stopped: { reason: string } | null } }) {
  for (let i = 0; i < 50 && doc.getStatus().stopped === null; i++) await settle()
  return doc.getStatus().stopped?.reason
}

it("does not write again, after it cleans a lost history, a write of that history that failed", async () => {
  const persistence = new HeldPersistence()
  const { store, storeDoc, open } = await setup(persistence)
  const alice = await open()
  alice.add("x1")
  await alice.doc.whenSynced()
  const backup = backupOf(store)
  alice.add("x2")
  await alice.doc.whenSynced()
  await alice.doc.whenPersisted()

  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  alice.connection.setOnline(false)
  // a write of the history that is about to go is under way when the client finds out
  persistence.hold()
  alice.add("offline")
  await settle()
  await restoreBackup(store, backup, { reset: false })
  alice.connection.setOnline(true)
  expect(await untilStopped(alice.doc)).toBe("historyReplaced")
  persistence.failNext = true
  persistence.letGo()
  await alice.doc.whenPersisted()
  await vi.advanceTimersByTimeAsync(60_000)
  await settle()

  // what the cleanup left is what stays: nothing of the history that is gone, and the work
  // that was never sent, with nothing known of the log it was written on
  const keys = persistence.keys(storeDoc.docId)
  expect(keys.filter((key) => key.startsWith("h/") || key.startsWith("e/"))).toEqual([])
  const stored = persistence.data(storeDoc.docId)?.outboxes.flatMap((outbox) => outbox.txs)
  expect(stored?.map(({ baseIndex }) => baseIndex)).toEqual([0])
})
