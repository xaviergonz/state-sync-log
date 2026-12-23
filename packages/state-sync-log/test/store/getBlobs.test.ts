import { describe, expect, it } from "vitest"
import { MAX_BLOB_BATCH } from "../../src/contracts/connection"
import { StateSyncLogStore } from "../../src/index"
import { writeHistoryOf } from "../utils"

describe("getBlobs", () => {
  it("answers in order, with null for what is not there, and only so much", async () => {
    const store = new StateSyncLogStore()
    const storeDoc = await store.createDoc({ initialState: {} })
    const connection = storeDoc.createConnection()
    const bytes = (n: number, length = 1) => new Uint8Array(length).fill(n)
    const history = await writeHistoryOf(storeDoc)
    const put = (key: string, blob: Uint8Array) =>
      connection.putBlobs({ ...history, blobs: [{ key, bytes: blob }] })
    await put("a", bytes(1))
    await put("b", bytes(2))
    expect(await connection.getBlobs(["b", "none", "a", "b"])).toEqual([
      bytes(2),
      null,
      bytes(1),
      bytes(2),
    ])
    expect(await connection.getBlobs([])).toEqual([])

    // no more than so many blobs
    const many = Array.from({ length: MAX_BLOB_BATCH + 36 }, (_, i) => (i % 2 === 0 ? "a" : "none"))
    const first = await connection.getBlobs(many)
    expect(first).toHaveLength(MAX_BLOB_BATCH)
    expect(first.slice(0, 2)).toEqual([bytes(1), null])

    // nor many more bytes than 256 KiB: the one that goes past it is the last
    for (const key of ["x", "y", "z"]) await put(key, bytes(7, 100 * 1024))
    const large = await connection.getBlobs(["x", "y", "z", "x", "a"])
    expect(large.map((blob) => blob?.length)).toEqual([100 * 1024, 100 * 1024, 100 * 1024])

    // and one at least, whatever its size
    await put("huge", bytes(9, 300 * 1024))
    expect((await connection.getBlobs(["huge", "a"])).map((blob) => blob?.length)).toEqual([
      300 * 1024,
    ])

    await expect(connection.getBlobs(["a", 1] as string[])).rejects.toMatchObject({
      code: "invalidValue",
    })
    await expect(connection.getBlobs("a" as unknown as string[])).rejects.toMatchObject({
      code: "invalidValue",
    })
    store.dispose()
  })
})
