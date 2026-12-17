import { afterEach, expect, it, vi } from "vitest"
import type { StateSyncLogTxRejected } from "../../src/index"
import { draft, update } from "../../src/index"
import { createTestStore, flakyConnection, MemoryLocalPersistence, settle } from "../utils"

afterEach(() => {
  vi.restoreAllMocks()
})

/** A run of the application: its own copy of the modules, as after reloading the page. */
async function newProcess() {
  vi.resetModules()
  return (await import("../../src/index")).StateSyncLogDoc
}

it("sends the outboxes of two runs in the order they were written, whatever the clock did in between", async () => {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc({ initialState: { n: 0 } })
  const persistence = new MemoryLocalPersistence()
  const open = async (online: boolean, whileLoading?: (doc: any) => void) => {
    const Doc = await newProcess()
    const connection = flakyConnection(storeDoc)
    connection.setOnline(online)
    const loader = Doc.loader<any>({
      connection,
      autoCommit: false,
      persistence,
    })
    whileLoading?.(loader)
    const doc = await loader.load()
    return { doc, connection }
  }
  const clock = vi.spyOn(Date, "now")

  // first run: gets a local copy, then writes offline
  clock.mockReturnValue(10_000)
  const first = await open(true)
  await first.doc.whenPersisted()
  first.connection.setOnline(false)
  update(() => {
    draft(first.doc).item = { v: 1 }
  })
  await first.doc.whenPersisted()
  first.doc.dispose()

  // second run, offline too: the clock of the device was set back in between
  clock.mockReturnValue(5_000)
  const second = await open(false)
  expect(second.doc.getState()).toEqual({ n: 0, item: { v: 1 } })
  update(() => {
    draft(second.doc).item.v = 2
  })
  expect(second.doc.getState()).toEqual({ n: 0, item: { v: 2 } })
  await second.doc.whenPersisted()
  second.doc.dispose()

  // third run, online
  clock.mockReturnValue(20_000)
  const rejected: StateSyncLogTxRejected[] = []
  const third = await open(true, (doc) => doc.subscribeTxRejected((e: any) => rejected.push(e)))
  await third.doc.whenSynced()
  await settle()
  expect(rejected).toEqual([])
  expect(third.doc.getSyncedState()).toEqual({ n: 0, item: { v: 2 } })
})
