import { afterEach, describe, expect, it, vi } from "vitest"
import type { StateSyncLogBlob } from "../../src/contracts/connection"
import {
  MAX_BLOB_BATCH,
  MAX_BLOB_BATCH_BYTES,
  MAX_TOUCH_KEYS,
} from "../../src/contracts/connection"
import {
  draft,
  type StateSyncLogConnection,
  StateSyncLogError,
  StateSyncLogStore,
  type StateSyncLogStoreDoc,
  update,
} from "../../src/index"
import { codeOf, createTestStore, loadDoc, settle, writeHistoryOf } from "../utils"

const blob = (key: string, length: number) => ({ key, bytes: new Uint8Array(length).fill(7) })

async function connect() {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc({ initialState: {} })
  return { store, storeDoc, connection: storeDoc.createConnection(), ...(await of(storeDoc)) }
}

/** What puts and touches blobs of the document, for the history it is of. */
async function of(storeDoc: StateSyncLogStoreDoc) {
  const history = await writeHistoryOf(storeDoc)
  return {
    put: (blobs: StateSyncLogBlob[]) => ({ ...history, blobs }),
    touch: (keys: string[]) => ({ ...history, keys }),
  }
}

describe("putBlobs", () => {
  it("puts every blob of a batch", async () => {
    const { connection, put } = await connect()
    await connection.putBlobs(put([blob("a", 10), blob("b", 20)]))
    const [a, b] = await connection.getBlobs(["a", "b"])
    expect(a?.length).toBe(10)
    expect(b?.length).toBe(20)
  })

  for (const [what, blobs] of [
    [
      "more blobs than a batch takes",
      Array.from({ length: MAX_BLOB_BATCH + 1 }, (_, i) => blob(`k${i}`, 1)),
    ],
    ["more bytes than a batch takes", [blob("a", MAX_BLOB_BATCH_BYTES), blob("b", 1)]],
    ["a blob larger than the store takes", [blob("a", 1), blob("b", 9 * 1024 * 1024)]],
  ] as const) {
    it(`refuses ${what}, and puts none of them`, async () => {
      const { connection, put } = await connect()
      await expect(connection.putBlobs(put([...blobs]))).rejects.toMatchObject({ code: "tooLarge" })
      expect(await connection.getBlobs(blobs.slice(0, 2).map(({ key }) => key))).toEqual([
        null,
        null,
      ])
    })
  }

  it("takes a single blob larger than a batch, which goes alone", async () => {
    const { connection, put } = await connect()
    await connection.putBlobs(put([blob("big", MAX_BLOB_BATCH_BYTES * 2)]))
    expect((await connection.getBlobs(["big"]))[0]?.length).toBe(MAX_BLOB_BATCH_BYTES * 2)
  })

  it("is safe to repeat", async () => {
    const { connection, put } = await connect()
    await connection.putBlobs(put([blob("a", 10)]))
    await connection.putBlobs(put([blob("a", 10), blob("b", 5)]))
    expect((await connection.getBlobs(["a", "b"])).map((it) => it?.length)).toEqual([10, 5])
  })

  it("refuses an empty batch of a replaced history or a deleted document, as touchBlobs does", async () => {
    const { storeDoc, connection, put, touch } = await connect()
    await storeDoc.resetIncarnation()
    expect(await codeOf(connection.putBlobs(put([])))).toBe("historyMismatch")
    expect(await codeOf(connection.touchBlobs(touch([])))).toBe("historyMismatch")
    await storeDoc.delete()
    expect(await codeOf(connection.putBlobs(put([])))).toBe("notFound")
    expect(await codeOf(connection.touchBlobs(touch([])))).toBe("notFound")
  })
})

describe("touchBlobs", () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it("says which blobs are missing and how long the ones there are kept from now", async () => {
    const { store, connection, put, touch } = await connect()
    await connection.putBlobs(put([blob("a", 1)]))
    expect(await connection.touchBlobs(touch(["a", "b"]))).toEqual({
      missing: ["b"],
      keptForMs: store.blobGraceMs,
    })
  })

  it("keeps a renewed blob as long again from then, and deletes it by itself afterwards", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
    const store = new StateSyncLogStore({ blobGraceMs: 60_000 })
    const storeDoc = await store.createDoc({ initialState: {} })
    const connection = storeDoc.createConnection()
    const { put, touch } = await of(storeDoc)
    // the sweep that was due for what the document was created with is over
    await vi.advanceTimersByTimeAsync(2 * 60_000)
    await connection.putBlobs(put([blob("a", 1)]))
    await vi.advanceTimersByTimeAsync(45_000)
    await connection.touchBlobs(touch(["a"]))
    // past the time the upload alone would have been kept
    await vi.advanceTimersByTimeAsync(30_000)
    expect((await connection.getBlobs(["a"]))[0]).not.toBeNull()
    // and the store sweeps it with nothing else happening
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect((await connection.getBlobs(["a"]))[0]).toBeNull()
    store.dispose()
  })

  it(`refuses more than ${MAX_TOUCH_KEYS} keys, and a connection that only reads`, async () => {
    const { storeDoc, connection, touch } = await connect()
    const keys = Array.from({ length: MAX_TOUCH_KEYS + 1 }, (_, i) => `k${i}`)
    await expect(connection.touchBlobs(touch(keys))).rejects.toMatchObject({ code: "tooLarge" })
    const reader = storeDoc.createConnection({ readOnly: true })
    await expect(reader.touchBlobs(touch(["a"]))).rejects.toMatchObject({ code: "unauthorized" })
  })
})

describe("the chunks of a commit", () => {
  it("go up in batches, and a batch that fails leaves the head as it was", async () => {
    const { storeDoc } = await connect()
    const inner = storeDoc.createConnection()
    const batches: number[] = []
    let failOn = 2
    const connection: StateSyncLogConnection = {
      ...inner,
      putBlobs: async (args) => {
        batches.push(args.blobs.length)
        if (batches.length === failOn) throw new StateSyncLogError("unavailable")
        return inner.putBlobs(args)
      },
    }
    const doc = await loadDoc<Record<string, string>>({
      connection,
      autoCommit: false,
    })
    // a state of many chunks, none of them in the head
    for (let batch = 0; batch < 10; batch++) {
      update(() => {
        for (let i = 0; i < 200; i++) draft(doc)[`k${batch}-${i}`] = `${batch}-${i}:`.repeat(60)
      })
    }
    await doc.whenSynced()
    await expect(doc.commit({ force: true })).rejects.toBeDefined()
    await settle()
    expect(batches).toHaveLength(2)
    expect((await storeDoc.readCommittedState()).state).toEqual({})

    // the next one goes whole, and the head it registers has all its chunks
    failOn = -1
    // the failure took it offline: it is back once it has read again
    await doc.whenSynced()
    await doc.commit({ force: true })
    expect(batches.length).toBeGreaterThan(3)
    expect(Math.max(...batches)).toBeLessThanOrEqual(MAX_BLOB_BATCH)
    expect((await storeDoc.readCommittedState()).state).toEqual(doc.getState())
    doc.dispose()
  })
})
