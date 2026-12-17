import { expect, it } from "vitest"
import { type StateSyncLogMemoryStoreStorage, StateSyncLogStore } from "../../src/index"
import { backupOf, restoreBackup, writeHistoryOf } from "../utils"

// The tests restore backups with these helpers: what they put back has to be a storage as
// it was, blobs that expire included.

/** A store with one document, and what puts a blob of it that expires at `expiresAt`. */
const storeAndStorage = async () => {
  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc({ initialState: {} })
  const history = await writeHistoryOf(storeDoc)
  const storage = store.storage as StateSyncLogMemoryStoreStorage
  const put = (key: string, expiresAt: number) =>
    storage.putBlobs(storeDoc.docId, {
      ...history,
      blobs: [{ key, bytes: new Uint8Array([1]) }],
      expiresAt,
    })
  return { store, storage, docId: storeDoc.docId, put }
}

it("a restored storage sweeps its blobs as before, without the ones put after the backup", async () => {
  const { store, storage, docId, put } = await storeAndStorage()
  const backup = backupOf(store)
  await put("after", 100)
  await restoreBackup(store, backup)
  await expect(storage.deleteExpiredBlobs(200)).resolves.toBeUndefined()
  expect(await storage.getBlob(docId, "after")).toBe(null)
  store.dispose()
})

it("a blob of the backup that expires still expires once it is restored", async () => {
  const { store, storage, docId, put } = await storeAndStorage()
  await put("before", 100)
  const backup = backupOf(store)
  await storage.deleteExpiredBlobs(200)
  await restoreBackup(store, backup)
  expect(await storage.getBlob(docId, "before")).not.toBe(null)
  await storage.deleteExpiredBlobs(200)
  expect(await storage.getBlob(docId, "before")).toBe(null)
  store.dispose()
})
