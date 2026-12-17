import { expect, it, vi } from "vitest"
import type { StateSyncLogDocLoader } from "../../src/index"
import { createTestStore, loadDoc, MemoryLocalPersistence, settle } from "../utils"

it("leaves the application mirror alone after cancelling a load from local chunks", async () => {
  const { store } = createTestStore()
  const sd = await store.createDoc({ initialState: { rows: [1, 2, 3] } })
  const persistence = new MemoryLocalPersistence()
  const options = { persistence, connection: sd.createConnection(), autoCommit: false as const }
  const seed = await loadDoc({ ...options })
  await seed.whenPersisted()
  seed.dispose()

  const read = Promise.withResolvers<void>()
  const load = persistence.load.bind(persistence)
  persistence.load = async (id) => {
    const records = await load(id)
    read.resolve()
    return records
  }
  let loading!: StateSyncLogDocLoader<object>
  const reset = vi.fn()
  const opening = loadDoc({
    ...options,
    whileLoading: (doc) => {
      loading = doc
    },
    applyTx: { reset, apply() {}, revert() {} },
  })
  await read.promise
  // the disk has answered, and the document has not been given the answer yet
  loading.dispose()
  await expect(opening).rejects.toMatchObject({ code: "stopped" })
  const callsAtCancellation = reset.mock.calls.length
  await settle()
  expect(reset.mock.calls.length).toBe(callsAtCancellation)
})
