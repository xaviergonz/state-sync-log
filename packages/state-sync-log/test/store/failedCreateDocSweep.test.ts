import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { StateSyncLogStore } from "../../src/index"
import { StateSyncLogMemoryStoreStorage } from "../../src/store/StateSyncLogMemoryStoreStorage"

// A storage may stage the blobs of createDoc with an expiry and make them permanent with the
// document: when its createDoc fails half way, those blobs are left for the sweep.

const GRACE = 10 * 60 * 1000

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

it("a failed createDoc schedules the sweep of the blobs it staged", async () => {
  const inner = new StateSyncLogMemoryStoreStorage()
  let sweeps = 0
  const storage = new Proxy(inner, {
    get(target, key) {
      if (key === "createDoc") {
        return async () => {
          throw new Error("lost half way")
        }
      }
      if (key === "deleteExpiredBlobs") {
        return async (now: number) => {
          sweeps++
          await target.deleteExpiredBlobs(now)
        }
      }
      return Reflect.get(target, key).bind(target)
    },
  })
  const store = new StateSyncLogStore({ storage, blobGraceMs: GRACE })
  // the sweep for what an earlier run left is over, and no timer is left
  await vi.advanceTimersByTimeAsync(GRACE + 2000)
  expect(vi.getTimerCount()).toBe(0)
  const before = sweeps

  await expect(store.createDoc({ docId: "d", initialState: { n: 1 } })).rejects.toThrow(
    "lost half way"
  )
  await vi.advanceTimersByTimeAsync(GRACE + 2000)
  expect(sweeps).toBe(before + 1)
  store.dispose()
})
