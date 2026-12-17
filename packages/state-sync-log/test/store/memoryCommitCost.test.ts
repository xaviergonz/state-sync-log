import { expect, it } from "vitest"
import { StateSyncLogMemoryStoreStorage } from "../../src/store/StateSyncLogMemoryStoreStorage"
import { GENERATION, INCARNATION } from "../storeStorageContract"

it("a commit in memory does not look every dropped key up in the list of kept ones", async () => {
  const storage = new StateSyncLogMemoryStoreStorage()
  const count = 2_000
  const keys = Array.from({ length: count * 2 }, (_, i) => `k${i}`)
  // every read of an item of the kept list is counted
  let reads = 0
  const keep = new Proxy(keys.slice(0, count), {
    get(target, property, receiver) {
      if (typeof property === "string" && /^\d+$/.test(property)) reads++
      return Reflect.get(target, property, receiver)
    },
  })
  const drop = keys.slice(count)
  await storage.createDoc("doc", {
    root: keys[0],
    codecId: "codec",
    version: 1,
    incarnation: INCARNATION,
    blobs: keys.map((key) => ({ key, bytes: new Uint8Array([1]) })),
  })
  await storage.generation({ candidate: GENERATION, replace: false })
  const result = await storage.commit("doc", {
    version: 1,
    generation: GENERATION,
    incarnation: INCARNATION,
    forgetWritersBefore: 0,
    expectedHeadVersion: 1,
    root: keys[0],
    through: 0,
    keep,
    drop,
    dropAt: 2,
  })
  // a few passes over it, not one for each dropped key (4 million reads)
  expect(reads).toBeLessThan(count * 10)
  expect(result.ok).toBe(true)
  expect(await storage.deleteExpiredBlobs(3)).toBeUndefined()
  expect(await storage.getBlob("doc", keep[0])).not.toBeNull()
  expect(await storage.getBlob("doc", drop[0])).toBeNull()
})
