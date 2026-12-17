import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { StateSyncLogStore, type StateSyncLogStoreDoc } from "../../src/index"
import { StateSyncLogSqliteStoreStorage } from "../../src/sqlite"
import { StateSyncLogMemoryStoreStorage } from "../../src/store/StateSyncLogMemoryStoreStorage"
import type { StateSyncLogStoreStorage } from "../../src/store/StateSyncLogStoreStorage"
import { headOf, writeHistoryOf, writerOf } from "../utils"

const HOUR = 60 * 60 * 1000

const storages: [string, () => StateSyncLogStoreStorage][] = [
  ["memory", () => new StateSyncLogMemoryStoreStorage()],
  ["sqlite", () => new StateSyncLogSqliteStoreStorage({ path: ":memory:" })],
]

describe.each(storages)("uploads nothing keeps, %s", (_name, make) => {
  /** Puts the blob `key` for the document, as a client that uploads does. */
  async function upload(storeDoc: StateSyncLogStoreDoc, key: string) {
    const blobs = [{ key, bytes: new Uint8Array(1000) }]
    await storeDoc.createConnection().putBlobs({ ...(await writeHistoryOf(storeDoc)), blobs })
  }

  async function setup() {
    const clock = { now: 1_000 }
    const storage = make()
    const store = new StateSyncLogStore({ storage, now: () => clock.now })
    // an upload for a commit that never came
    const loose = await store.createDoc({ initialState: {}, docId: "loose" })
    await upload(loose, "k")
    const gone = async () => (await storage.getBlob("loose", "k")) === null
    return { clock, store, storage, loose, gone }
  }

  it("are refused for a document that does not exist, or was deleted", async () => {
    const { store, storage } = await setup()
    // what a server with no `access` gives a client, for any id
    const history = await writeHistoryOf(store.doc("loose"))
    const blobs = [{ key: "k", bytes: new Uint8Array(1) }]
    const never = store.doc("never created").createConnection()
    await expect(never.putBlobs({ ...history, blobs })).rejects.toMatchObject({ code: "notFound" })
    const doc = await store.createDoc({ initialState: {}, docId: "deleted" })
    const deleted = doc.createConnection()
    const deletedHistory = await writeHistoryOf(doc)
    await doc.delete()
    await expect(deleted.putBlobs({ ...deletedHistory, blobs })).rejects.toMatchObject({
      code: "notFound",
    })
    expect(await storage.getBlob("never created", "k")).toBeNull()
    expect(await storage.getBlob("deleted", "k")).toBeNull()
  })

  it("are deleted after a commit of any document", async () => {
    const { clock, store, gone } = await setup()
    clock.now += 24 * HOUR
    const other = (await store.createDoc({ initialState: {}, docId: "other" })).createConnection()
    expect(await gone()).toBe(false)
    const head = (await headOf(other))!
    await other.commit({
      ...(await writerOf(store.doc("other"))),
      expectedHeadVersion: 1,
      root: head.root,
      through: 0,
      keep: [],
      drop: [],
    })
    expect(await gone()).toBe(true)
  })

  describe("with nothing else happening in the store", () => {
    beforeEach(() => {
      vi.useFakeTimers()
    })
    afterEach(() => {
      vi.useRealTimers()
    })

    const GRACE = 10 * 60 * 1000

    it("are deleted when their grace period is over", async () => {
      const { clock, gone } = await setup()
      clock.now += GRACE - 1
      await vi.advanceTimersByTimeAsync(GRACE - 1)
      expect(await gone()).toBe(false)
      clock.now += 2000
      await vi.advanceTimersByTimeAsync(2000)
      expect(await gone()).toBe(true)
      // they were put after the timer was set, so one more sweep was owed; after it, no timer
      // is left for a store that has nothing to expire
      await vi.advanceTimersByTimeAsync(GRACE + 2000)
      expect(vi.getTimerCount()).toBe(0)
    })

    it("are deleted too when they were put while the timer was set for earlier ones", async () => {
      const { clock, storage, loose, gone } = await setup()
      clock.now += GRACE / 2
      await vi.advanceTimersByTimeAsync(GRACE / 2)
      await upload(loose, "late")

      clock.now += GRACE / 2 + 2000
      await vi.advanceTimersByTimeAsync(GRACE / 2 + 2000)
      expect(await gone()).toBe(true)
      expect(await storage.getBlob("loose", "late")).not.toBeNull()

      clock.now += GRACE
      await vi.advanceTimersByTimeAsync(GRACE)
      expect(await storage.getBlob("loose", "late")).toBeNull()
      expect(vi.getTimerCount()).toBe(0)
    })

    it("are deleted when a blob that a commit dropped expires, with no upload", async () => {
      const { clock, store, storage } = await setup()
      const storeDoc = await store.createDoc({ initialState: {}, docId: "d" })
      const connection = storeDoc.createConnection()
      const head = (await headOf(connection))!
      const args = { expectedHeadVersion: 1, root: head.root, through: 0, keep: [], drop: [] }
      await upload(storeDoc, "kept")
      await connection.commit({ ...(await writerOf(storeDoc)), ...args, keep: ["kept"] })
      await vi.advanceTimersByTimeAsync(2 * GRACE + 5000)
      expect(vi.getTimerCount()).toBe(0)

      await connection.commit({
        ...(await writerOf(storeDoc)),
        ...args,
        expectedHeadVersion: 2,
        drop: ["kept"],
      })
      clock.now += GRACE + 2000
      await vi.advanceTimersByTimeAsync(GRACE + 2000)
      expect(await storage.getBlob("d", "kept")).toBeNull()
    })

    it("tries again later when the storage could not sweep", async () => {
      const { clock, storage, gone } = await setup()
      const sweep = storage.deleteExpiredBlobs.bind(storage)
      storage.deleteExpiredBlobs = async () => {
        throw new Error("busy")
      }
      // twice: after the first, a sweep was owed anyway for what was put since the timer was set
      clock.now += 2 * (GRACE + 2000)
      await vi.advanceTimersByTimeAsync(2 * (GRACE + 2000))
      expect(await gone()).toBe(false)
      storage.deleteExpiredBlobs = sweep
      await vi.advanceTimersByTimeAsync(GRACE + 2000)
      expect(await gone()).toBe(true)
    })

    it("are left alone by a store that was disposed", async () => {
      const { clock, store, loose, gone } = await setup()
      store.dispose()
      expect(vi.getTimerCount()).toBe(0)
      await upload(loose, "late")
      expect(vi.getTimerCount()).toBe(0)
      clock.now += GRACE + 2000
      await vi.advanceTimersByTimeAsync(GRACE + 2000)
      expect(await gone()).toBe(false)
    })

    it("are deleted when an earlier run of the server left them", async () => {
      const { clock, store, storage, gone } = await setup()
      store.dispose()
      new StateSyncLogStore({ storage, now: () => clock.now })
      clock.now += GRACE + 2000
      await vi.advanceTimersByTimeAsync(GRACE + 2000)
      expect(await gone()).toBe(true)
    })
  })
})
