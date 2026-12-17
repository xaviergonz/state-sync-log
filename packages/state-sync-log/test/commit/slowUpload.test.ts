import { afterEach, expect, it, vi } from "vitest"
import { draft, type StateSyncLogConnection, StateSyncLogStore, update } from "../../src/index"
import { loadDoc } from "../utils"

type State = { items: string[] }

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

afterEach(() => {
  vi.useRealTimers()
})

it("lands a commit whose chunks take longer to go up than the store keeps an upload", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
  const store = new StateSyncLogStore({ blobGraceMs: 10 * 60_000 })
  const storeDoc = await store.createDoc<State>({ initialState: { items: [] } })
  const inner = storeDoc.createConnection()
  const sent: string[] = []
  const connection: StateSyncLogConnection = {
    ...inner,
    // a slow link: each batch is in the store at once, but its answer takes 4 minutes, and the
    // store sweeps then
    putBlobs: async (args) => {
      sent.push(...args.blobs.map((blob) => blob.key))
      await inner.putBlobs(args)
      await wait(4 * 60_000)
      await store.sweepBlobs(Date.now())
    },
    // and what renews them takes 2 minutes to get there
    touchBlobs: async (keys) => {
      await wait(2 * 60_000)
      return inner.touchBlobs(keys)
    },
  }
  const doc = await loadDoc<State>({ connection, autoCommit: false })
  update(() => {
    draft(doc).items = Array.from({ length: 4000 }, (_, i) => `item ${i} ${"x".repeat(200)}`)
  })
  await vi.advanceTimersByTimeAsync(0)
  let landed = false
  void doc.commit().then(() => {
    landed = true
  })
  await vi.advanceTimersByTimeAsync(2 * 60 * 60_000)

  expect(landed).toBe(true)
  expect(doc.getStatus().uncommittedEntries).toBe(0)
  // more than ten minutes of batches, and none of them went up twice
  expect(sent.length).toBeGreaterThan(0)
  expect(new Set(sent).size).toBe(sent.length)
  doc.dispose()
  store.dispose()
})
