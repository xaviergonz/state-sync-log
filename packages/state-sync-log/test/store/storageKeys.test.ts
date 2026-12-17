import { describe, expect, it } from "vitest"
import { StateSyncLogStore } from "../../src/index"
import { StateSyncLogSqliteStoreStorage } from "../../src/sqlite"
import { StateSyncLogMemoryStoreStorage } from "../../src/store/StateSyncLogMemoryStoreStorage"
import type { StateSyncLogStoreStorage } from "../../src/store/StateSyncLogStoreStorage"
import { appendedBy, by, GENERATION, INCARNATION } from "../storeStorageContract"
import { headOf, writeHistoryOf, writerOf } from "../utils"

const storages: [string, () => StateSyncLogStoreStorage][] = [
  ["memory", () => new StateSyncLogMemoryStoreStorage()],
  ["sqlite", () => new StateSyncLogSqliteStoreStorage({ path: ":memory:" })],
]

describe.each(storages)("the %s storage", (_name, make) => {
  // neither the store nor the wire limits how many entries one append carries, only the size
  // of each one
  it("takes one append of very many entries", async () => {
    const storage = make()
    await storage.createDoc("doc", {
      root: "root",
      codecId: "codec",
      version: 1,
      incarnation: INCARNATION,
      blobs: [{ key: "root", bytes: new Uint8Array([1]) }],
    })
    await storage.generation({ candidate: GENERATION, replace: false })
    const entry = new Uint8Array([1])
    const entries = Array.from({ length: 300_000 }, () => entry)
    const appended = await storage.append("doc", by({ version: 1, entries, now: 2 }))
    expect(appendedBy(appended).length).toBe(300_000)
    expect((await storage.getHead("doc"))?.lastIndex).toBe(300_000)
  })

  // a lone surrogate has no encoding in UTF-8: SQLite stores two such keys as the same one
  it("is never given a blob key that is not a well-formed string", async () => {
    const store = new StateSyncLogStore({ storage: make() })
    const storeDoc = await store.createDoc({ initialState: {} })
    const connection = storeDoc.createConnection()
    const head = (await headOf(connection))!
    const invalid = { code: "invalidValue" }
    const history = await writeHistoryOf(storeDoc)
    const put = (key: string) =>
      connection.putBlobs({ ...history, blobs: [{ key, bytes: new Uint8Array([1]) }] })

    await expect(put("\ud800")).rejects.toMatchObject(invalid)
    await expect(connection.getBlobs(["a\udc00"])).rejects.toMatchObject(invalid)
    const commit = { expectedHeadVersion: head.headVersion, root: head.root, through: 0 }
    await expect(
      connection.commit({ ...(await writerOf(storeDoc)), ...commit, keep: ["\ud800"], drop: [] })
    ).rejects.toMatchObject(invalid)
    await expect(
      connection.commit({ ...(await writerOf(storeDoc)), ...commit, keep: [], drop: ["\ud800"] })
    ).rejects.toMatchObject(invalid)
    // a pair is a character like any other
    await put("😀")
    expect((await connection.getBlobs(["😀"]))[0]).toEqual(new Uint8Array([1]))
  })
})
