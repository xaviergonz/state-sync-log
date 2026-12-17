import { afterEach, expect, it, vi } from "vitest"
import { draft, type StateSyncLogFault, StateSyncLogStore, update } from "../../src/index"
import { flakyConnection, loadDoc, MemoryLocalPersistence, settle } from "../utils"

type State = { n: number }

afterEach(() => {
  vi.useRealTimers()
})

// `whenPersisted()` says whether what was asked is on disk: it does not wait for a disk that
// may never take it.

it("resolves whenPersisted() with false after a failed write, and with true once it is written", async () => {
  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc<State>({ initialState: { n: 0 } })
  const persistence = new MemoryLocalPersistence()
  const connection = flakyConnection(storeDoc)
  const doc = await loadDoc<State>({
    connection,
    autoCommit: false,
    persistence,
  })
  const faults: StateSyncLogFault[] = []
  doc.subscribeFault((fault) => faults.push(fault))
  await doc.whenSynced()
  expect(await doc.whenPersisted()).toBe(true)
  connection.setOnline(false)
  await settle()
  await doc.whenPersisted()

  // the write is tried again after a while: the test makes that while pass
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  const writesBefore = persistence.writes
  persistence.failWrites = true
  update(() => {
    draft(doc).n = 1
  })
  expect(await doc.whenPersisted()).toBe(false)
  expect(faults.map((fault) => fault.kind)).toEqual(["persistence"])
  expect(persistence.writes).toBe(writesBefore)
  expect(persistence.data(storeDoc.docId)?.outboxes ?? []).toEqual([])

  // what the disk has at that moment, as a process that is killed now leaves it
  const disk = new MemoryLocalPersistence()
  for (const [docId, records] of persistence.docs) disk.docs.set(docId, new Map(records))
  const offline = flakyConnection(storeDoc)
  offline.setOnline(false)
  const second = await loadDoc<State>({
    connection: offline,
    autoCommit: false,
    persistence: disk,
  })
  expect(second.getState()).toEqual({ n: 0 })
  second.dispose()

  // the disk takes writes again: the write that failed is tried again, and then it is there
  persistence.failWrites = false
  await vi.advanceTimersByTimeAsync(60_000)
  expect(await doc.whenPersisted()).toBe(true)
  expect(persistence.data(storeDoc.docId)?.outboxes.flatMap((outbox) => outbox.txs).length).toBe(1)
  doc.dispose()
})
