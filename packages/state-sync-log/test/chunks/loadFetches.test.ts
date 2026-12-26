import { describe, expect, it } from "vitest"
import { MAX_BLOB_BATCH, type StateSyncLogConnection } from "../../src/contracts/connection"
import { StateSyncLogDoc, StateSyncLogStore } from "../../src/index"

describe("the chunks a load asks for", () => {
  const bigState = () => {
    const items: Record<string, { title: string; done: boolean }> = {}
    for (let i = 0; i < 20_000; i++) {
      items[`item-${i}`] = { title: `the title of the item number ${i}`, done: false }
    }
    return { items }
  }
  type Big = ReturnType<typeof bigState>

  /** Loads a document over a connection whose `getBlobs` goes through `answer`. */
  async function loadThrough(
    answer: (
      keys: string[],
      getBlobs: StateSyncLogConnection["getBlobs"]
    ) => Promise<(Uint8Array | null)[]>
  ) {
    const store = new StateSyncLogStore()
    const storeDoc = await store.createDoc({ initialState: bigState() })
    const raw = storeDoc.createConnection()
    const connection: StateSyncLogConnection = {
      ...raw,
      getBlobs: (keys) => answer(keys, raw.getBlobs),
    }
    const doc = await StateSyncLogDoc.load<Big>({
      connection,
      autoCommit: false,
    })
    const loaded = Object.keys(doc.getState().items).length
    doc.dispose()
    store.dispose()
    return loaded
  }

  it("a document that loads asks for its chunks many at a time", async () => {
    let calls = 0
    let asked = 0
    let most = 0
    let running = 0
    let atOnce = 0
    const loaded = await loadThrough(async (keys, getBlobs) => {
      calls++
      asked += keys.length
      most = Math.max(most, keys.length)
      atOnce = Math.max(atOnce, ++running)
      try {
        return await getBlobs(keys)
      } finally {
        running--
      }
    })
    expect(loaded).toBe(20_000)
    // enough chunks for the difference to show: one call for each was the cost before
    expect(asked).toBeGreaterThan(200)
    expect(calls).toBeLessThan(asked / 8)
    // and yet neither a call nor the calls in course ask for more than a slow link can carry
    expect(most).toBeLessThanOrEqual(MAX_BLOB_BATCH)
    // several at once, so that a large document does not wait for each answer in turn
    expect(atOnce).toBeGreaterThan(2)
    expect(atOnce).toBeLessThanOrEqual(4)
  })

  it("what an answer leaves out is asked for again", async () => {
    const seen = new Map<string, number>()
    const loaded = await loadThrough(async (keys, getBlobs) => {
      // a connection that answers for the first two only, as one with large blobs does
      const answered = keys.slice(0, 2)
      for (const key of answered) seen.set(key, (seen.get(key) ?? 0) + 1)
      return getBlobs(answered)
    })
    expect(loaded).toBe(20_000)
    // and none of the ones it did answer for is asked for twice
    expect(Math.max(...seen.values())).toBe(1)
  })

  it("an answer with no chunk, or with more than were asked for, fails the load", async () => {
    await expect(loadThrough(async () => [])).rejects.toMatchObject({ code: "unavailable" })
    await expect(
      loadThrough(async (keys, getBlobs) => [...(await getBlobs(keys)), null])
    ).rejects.toMatchObject({ code: "unavailable" })
  })
})
