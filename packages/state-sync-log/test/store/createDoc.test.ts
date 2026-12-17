import { describe, expect, it } from "vitest"
import {
  StateSyncLogDoc,
  StateSyncLogError,
  StateSyncLogMemoryStoreStorage,
  StateSyncLogStore,
} from "../../src/index"

describe("a createDoc that fails", () => {
  it("leaves no chunks behind: they go in the step that creates the document", async () => {
    const storage = new StateSyncLogMemoryStoreStorage()
    const puts: string[] = []
    const putBlobs = storage.putBlobs.bind(storage)
    storage.putBlobs = (docId, args) => {
      puts.push(docId)
      return putBlobs(docId, args)
    }
    storage.createDoc = () => Promise.reject(new StateSyncLogError("unavailable"))
    const store = new StateSyncLogStore({ storage })
    await expect(
      store.createDoc({ docId: "doc", initialState: { text: "x".repeat(10_000) } })
    ).rejects.toMatchObject({ code: "unavailable" })
    expect(puts).toEqual([])
    store.dispose()
  })
})

describe("the uploads of a createDoc", () => {
  const bigState = () => {
    const items: Record<string, { title: string; done: boolean }> = {}
    for (let i = 0; i < 2000; i++) {
      items[`item-${i}`] = { title: `the title of the item number ${i}`, done: false }
    }
    return { items }
  }

  it("createDoc puts the chunks of the initial state in the storage in one step", async () => {
    const inner = new StateSyncLogMemoryStoreStorage()
    const puts: number[] = []
    const storage = Object.create(inner) as StateSyncLogMemoryStoreStorage
    storage.createDoc = async (...args) => {
      puts.push(args[1].blobs.length)
      return inner.createDoc(...args)
    }
    const store = new StateSyncLogStore({ storage })
    try {
      const storeDoc = await store.createDoc({ initialState: bigState() })
      expect(puts).toHaveLength(1)
      expect(puts[0]).toBeGreaterThan(50)
      const doc = await StateSyncLogDoc.load<ReturnType<typeof bigState>>({
        connection: storeDoc.createConnection(),
        autoCommit: false,
      })
      expect(Object.keys(doc.getState().items)).toHaveLength(2000)
      doc.dispose()
    } finally {
      store.dispose()
    }
  })
})
