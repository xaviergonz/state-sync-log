import { mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, expect, it } from "vitest"
import { StateSyncLogSqliteStoreStorage } from "../../src/sqlite"
import { GENERATION, INCARNATION } from "../storeStorageContract"

const MB = 1024 * 1024
let dir: string | undefined

afterEach(() => {
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  dir = undefined
})

function open() {
  dir = mkdtempSync(join(tmpdir(), "state-sync-log-"))
  const path = join(dir, "store.sqlite")
  const database = new DatabaseSync(path)
  database.exec("PRAGMA journal_mode = WAL")
  // the log is never folded into the file, so its size is what was written
  database.exec("PRAGMA wal_autocheckpoint = 0")
  const storage = new StateSyncLogSqliteStoreStorage({ database })
  const written = () => statSync(`${path}-wal`).size
  return { database, storage, written }
}

/** A storage with the document "d", of the incarnation `incarnation`, its head on "root". */
async function withDoc(storage: StateSyncLogSqliteStoreStorage, incarnation = INCARNATION) {
  await storage.generation({ candidate: GENERATION, replace: false })
  await storage.createDoc("d", {
    codecId: "codec",
    version: 1,
    incarnation,
    root: "root",
    blobs: [{ key: "root", bytes: new Uint8Array([0]) }],
  })
  const history = { generation: GENERATION, incarnation }
  return (key: string, bytes: Uint8Array, expiresAt: number) =>
    storage.putBlobs("d", { ...history, blobs: [{ key, bytes }], expiresAt })
}

it("keeping a blob and dropping it do not write its bytes again", async () => {
  const { database, storage, written } = open()
  const put = await withDoc(storage)
  await put("big", new Uint8Array(MB).fill(7), 5000)
  await put("other", new Uint8Array(MB).fill(8), 5000)
  const commit = (expectedHeadVersion: number, root: string, keep: string[], drop: string[]) =>
    storage.commit("d", {
      version: 1,
      generation: GENERATION,
      incarnation: INCARNATION,
      forgetWritersBefore: 0,
      expectedHeadVersion,
      root,
      through: 0,
      keep,
      drop,
      dropAt: 9000,
    })

  let before = written()
  expect((await commit(1, "big", ["big"], [])).ok).toBe(true)
  expect(written() - before).toBeLessThan(64 * 1024)

  before = written()
  expect((await commit(2, "other", ["other"], ["big"])).ok).toBe(true)
  expect(written() - before).toBeLessThan(64 * 1024)

  // and they are kept and dropped all the same
  await storage.deleteExpiredBlobs(9000)
  expect(await storage.getBlob("d", "big")).toBeNull()
  expect((await storage.getBlob("d", "other"))?.length).toBe(MB)
  database.close()
})

it("a blob that is put again is kept for longer, and a permanent one stays so", async () => {
  const { database, storage } = open()
  const put = await withDoc(storage)
  await put("a", new Uint8Array([1]), 5000)
  // other bytes are not taken, a later expiry is; a permanent blob gets none
  await put("a", new Uint8Array([9]), 8000)
  await put("root", new Uint8Array([9]), 6000)
  await storage.deleteExpiredBlobs(7000)
  expect(await storage.getBlob("d", "a")).toEqual(new Uint8Array([1]))
  expect(await storage.getBlob("d", "root")).toEqual(new Uint8Array([0]))
  await storage.deleteExpiredBlobs(8000)
  expect(await storage.getBlob("d", "a")).toBeNull()
  expect(await storage.getBlob("d", "root")).toEqual(new Uint8Array([0]))

  // a document that is deleted leaves nothing that would expire a later blob of the same key
  await put("c", new Uint8Array([3]), 9000)
  await storage.deleteDoc("d")
  const putAgain = await withDoc(storage, "k2")
  await putAgain("c", new Uint8Array([4]), 20_000)
  await storage.deleteExpiredBlobs(10_000)
  expect(await storage.getBlob("d", "c")).toEqual(new Uint8Array([4]))
  database.close()
})
