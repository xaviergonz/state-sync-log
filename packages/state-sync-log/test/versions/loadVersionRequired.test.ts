import { describe, expect, it } from "vitest"
import { StateSyncLogDoc, StateSyncLogError } from "../../src/index"
import { createTestStore, loadDoc, MemoryLocalPersistence, settle } from "../utils"

type State = { values: number[] }

describe("a load that fails because newer code is required", () => {
  it("rejects with the version the document requires, which the status says too", async () => {
    const { store } = createTestStore()
    const storeDoc = await store.createDoc<State>({ initialState: { values: [] }, version: 3 })
    const required: (number | null)[] = []
    const error = await loadDoc<State>({
      connection: storeDoc.createConnection(),
      whileLoading: (doc) =>
        doc.subscribeStatus(({ stopped }) => {
          if (stopped?.reason === "versionRequired") {
            required.push(stopped.requiredVersion)
          }
        }),
    }).catch((caught: unknown) => caught)
    await settle()
    expect(error).toBeInstanceOf(StateSyncLogError)
    expect(error).toMatchObject({ code: "versionRequired", requiredVersion: 3 })
    expect(required).toEqual([3])

    const snapshot = await storeDoc.readSnapshot()
    expect(() => StateSyncLogDoc.readState<State>({ snapshot })).toThrow(
      expect.objectContaining({ code: "versionRequired", requiredVersion: 3 })
    )
  })

  it("rejects with no version when it is the server that refuses this library", async () => {
    const { store } = createTestStore()
    const storeDoc = await store.createDoc<State>({ initialState: { values: [] } })
    const connection = storeDoc.createConnection()
    // what the protocol server answers when the server speaks a newer protocol (protocol/server.ts)
    const refuse = () => Promise.reject(new StateSyncLogError("versionRequired"))
    connection.sync = refuse

    const required: (number | null)[] = []
    const error = await loadDoc<State>({
      connection,
      whileLoading: (doc) =>
        doc.subscribeStatus(({ stopped }) => {
          if (stopped?.reason === "versionRequired") {
            required.push(stopped.requiredVersion)
          }
        }),
    }).catch((caught: unknown) => caught)
    await settle()
    expect(error).toMatchObject({ code: "versionRequired" })
    expect((error as StateSyncLogError).requiredVersion).toBeUndefined()
    expect(required).toEqual([])
  })

  it("loads from a local copy that knows nothing of it, and then calls the listeners", async () => {
    const { store } = createTestStore()
    const storeDoc = await store.createDoc<State>({ initialState: { values: [] } })
    const persistence = new MemoryLocalPersistence()
    const first = await loadDoc<State>({
      connection: storeDoc.createConnection(),
      persistence,
      autoCommit: false,
    })
    await first.whenPersisted()
    first.dispose()
    await storeDoc.setRequiredVersion(2)

    // what it shows is its own copy, with no answer from the server yet
    const required: (number | null)[] = []
    const doc = await loadDoc<State>({
      connection: storeDoc.createConnection(),
      persistence,
      whileLoading: (loading) =>
        loading.subscribeStatus(({ stopped }) => {
          if (stopped?.reason === "versionRequired") {
            required.push(stopped.requiredVersion)
          }
        }),
    })
    await settle()
    expect(doc.getStatus().stopped?.reason).toBe("versionRequired")
    expect(required).toEqual([2])
    doc.dispose()
  })

  it("still calls the listeners of a document that had loaded", async () => {
    const { store } = createTestStore()
    const storeDoc = await store.createDoc<State>({ initialState: { values: [] } })
    const required: (number | null)[] = []
    const doc = await loadDoc<State>({
      connection: storeDoc.createConnection(),
      whileLoading: (loading) =>
        loading.subscribeStatus(({ stopped }) => {
          if (stopped?.reason === "versionRequired") {
            required.push(stopped.requiredVersion)
          }
        }),
    })
    await storeDoc.setRequiredVersion(2)
    await settle()
    expect(doc.getStatus().stopped?.reason).toBe("versionRequired")
    expect(required).toEqual([2])
    doc.dispose()
  })
})
