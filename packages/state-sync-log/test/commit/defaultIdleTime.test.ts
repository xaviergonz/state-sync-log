import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { createTestStore, loadDoc } from "../utils"

type State = { n: number }

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

it("by default a client commits what it wrote 2 minutes after its last edit, and not before", async () => {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc<State>({ initialState: { n: 0 } })
  const doc = await loadDoc<State>({ connection: storeDoc.createConnection() })
  const set = (value: number) => doc.emit([{ kind: "set", path: [], key: "n", value }])
  const uncommitted = async () => (await storeDoc.readCommittedState()).uncommittedEntries

  set(1)
  await vi.advanceTimersByTimeAsync(100_000)
  // a pause shorter than that starts the count again
  set(2)
  await vi.advanceTimersByTimeAsync(119_000)
  expect(await uncommitted()).toBe(2)
  await vi.advanceTimersByTimeAsync(2000)
  expect(await uncommitted()).toBe(0)

  doc.dispose()
  store.dispose()
})
