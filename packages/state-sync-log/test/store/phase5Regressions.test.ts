import { describe, expect, test } from "vitest"
import { StateSyncLogMemoryStoreStorage, StateSyncLogStore } from "../../src/index"
import type { StateSyncLogStoreStorage } from "../../src/store/StateSyncLogStoreStorage"
import { writeHistoryOf } from "../utils"

describe("Phase 5 store hardening regressions", () => {
  test("direct store append snapshots its entries array so caller mutation cannot race", async () => {
    const inner = new StateSyncLogMemoryStoreStorage()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const storage: StateSyncLogStoreStorage = {
      generation: (a) => inner.generation(a),
      createDoc: (id, a) => inner.createDoc(id, a),
      getHead: (id) => inner.getHead(id),
      setRequiredVersion: (id, v) => inner.setRequiredVersion(id, v),
      sync: (id, a) => inner.sync(id, a),
      commit: (id, a) => inner.commit(id, a),
      deleteDoc: (id) => inner.deleteDoc(id),
      resetIncarnation: (id, k) => inner.resetIncarnation(id, k),
      putBlobs: (id, a) => inner.putBlobs(id, a),
      touchBlobs: (id, a) => inner.touchBlobs(id, a),
      getBlob: (id, k) => inner.getBlob(id, k),
      deleteExpiredBlobs: (n) => inner.deleteExpiredBlobs(n),
      async append(docId, args) {
        await gate
        return inner.append(docId, args)
      },
    }

    const store = new StateSyncLogStore({ storage })
    try {
      const storeDoc = await store.createDoc({ initialState: { n: 0 } })
      const conn = storeDoc.createConnection()
      const synced = await conn.sync({
        version: 1,
        write: true,
        at: "head",
        clients: [],
        limit: 10,
      })
      expect(synced.kind).toBe("ok")

      const entries = [new Uint8Array([1, 2, 3])]
      const pending = conn.append({
        version: 1,
        ...(await writeHistoryOf(storeDoc)),
        client: "c1",
        firstSeq: 1,
        baseIndex: 0,
        entries,
      })
      // Mutate caller's array before storage processes it
      entries.push(new Uint8Array([9, 9, 9]))
      entries[0] = new Uint8Array([0])
      release()

      const res = await pending
      expect(res.kind).toBe("ok")
      if (res.kind === "ok") {
        expect(res.receipt).toEqual({ seq: 1, index: 1 })
      }
      const after = await conn.sync({
        version: 1,
        write: false,
        at: "head",
        clients: [],
        limit: 10,
      })
      expect(after.kind).toBe("ok")
      if (after.kind === "ok") {
        expect(after.entries).toHaveLength(1)
        expect(after.entries[0].bytes).toEqual(new Uint8Array([1, 2, 3]))
      }
    } finally {
      store.dispose()
    }
  })

  test("StateSyncLogStore validates constructor numeric options", () => {
    expect(() => new StateSyncLogStore({ blobGraceMs: -1 })).toThrow(TypeError)
    expect(() => new StateSyncLogStore({ maxEntryBytes: 0 })).toThrow(TypeError)
    expect(() => new StateSyncLogStore({ offlineWindowMs: Number.NaN })).toThrow(TypeError)
  })

  test("readSnapshot fails with unavailable on silent log truncation instead of returning partial snapshot", async () => {
    const inner = new StateSyncLogMemoryStoreStorage()
    const store = new StateSyncLogStore({ storage: inner })
    try {
      const storeDoc = await store.createDoc({ initialState: { n: 0 } })
      const conn = storeDoc.createConnection()
      await conn.sync({
        version: 1,
        write: true,
        at: "head",
        clients: [],
        limit: 10,
      })
      await conn.append({
        version: 1,
        ...(await writeHistoryOf(storeDoc)),
        client: "c1",
        firstSeq: 1,
        baseIndex: 0,
        entries: [new Uint8Array([1])],
      })

      const brokenStorage: StateSyncLogStoreStorage = {
        ...inner,
        generation: (a) => inner.generation(a),
        createDoc: (id, a) => inner.createDoc(id, a),
        getHead: (id) => inner.getHead(id),
        append: (id, a) => inner.append(id, a),
        setRequiredVersion: (id, v) => inner.setRequiredVersion(id, v),
        commit: (id, a) => inner.commit(id, a),
        deleteDoc: (id) => inner.deleteDoc(id),
        resetIncarnation: (id, k) => inner.resetIncarnation(id, k),
        putBlobs: (id, a) => inner.putBlobs(id, a),
        touchBlobs: (id, a) => inner.touchBlobs(id, a),
        getBlob: (id, k) => inner.getBlob(id, k),
        deleteExpiredBlobs: (n) => inner.deleteExpiredBlobs(n),
        async sync(id, args) {
          const res = await inner.sync(id, args)
          return res.log ? { ...res, log: { ...res.log, entries: [] } } : res
        },
      }
      const brokenStore = new StateSyncLogStore({ storage: brokenStorage })
      try {
        await expect(brokenStore.doc(storeDoc.docId).readSnapshot()).rejects.toMatchObject({
          code: "unavailable",
        })
      } finally {
        brokenStore.dispose()
      }
    } finally {
      store.dispose()
    }
  })
})
