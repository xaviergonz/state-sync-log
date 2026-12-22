import { describe, expect, it } from "vitest"
import {
  type StateSyncLogConnection,
  StateSyncLogError,
  StateSyncLogMemoryStoreStorage,
  type StateSyncLogPush,
  StateSyncLogStore,
} from "../../src/index"
import {
  appendArgs,
  codeOf,
  createTestStore,
  headOf,
  readLog,
  storedHead,
  writeHistoryOf,
  writerOf,
} from "../utils"

const bytes = (...values: number[]) => new Uint8Array(values)

/** The blob the head of a document hangs from, which a commit that changes nothing gives again. */
const rootOf = async (connection: StateSyncLogConnection) => (await headOf(connection)).root

describe("StateSyncLogStore", () => {
  it("creates a document and reads its committed state back", async () => {
    const { store } = createTestStore()
    const storeDoc = await store.createDoc({ initialState: { todos: [] } })
    expect(await storeDoc.exists()).toBe(true)
    expect(await storeDoc.readCommittedState()).toEqual({
      state: { todos: [] },
      version: 1,
      uncommittedEntries: 0,
      lastIndex: 0,
      headVersion: 1,
      requiredVersion: 1,
      generation: await store.generation(),
      incarnation: expect.any(String),
    })
  })

  it("refuses to create a document twice or with an invalid state", async () => {
    const { store } = createTestStore()
    await store.createDoc({ initialState: {}, docId: "a" })
    expect(await codeOf(store.createDoc({ initialState: {}, docId: "a" }))).toBe("alreadyExists")
    await expect(store.createDoc({ initialState: 1 as never })).rejects.toBeInstanceOf(TypeError)
    expect(await codeOf(store.createDoc({ initialState: { a: Number.NaN } }))).toBe("invalidValue")
  })

  it("gives a handle for a missing document whose calls fail with notFound, and whose sync says so", async () => {
    const store = new StateSyncLogStore()
    const storeDoc = store.doc("missing")
    expect(await storeDoc.exists()).toBe(false)
    expect(await codeOf(storeDoc.readCommittedState())).toBe("notFound")
    expect(await codeOf(storeDoc.delete())).toBe("notFound")
    const connection = storeDoc.createConnection()
    expect(await codeOf(connection.append(await appendArgs(storeDoc, [bytes(1)])))).toBe("notFound")
    // with the generation, which tells a deletion from a backup restored
    expect(
      await connection.sync({ version: 1, write: true, at: "head", clients: [], limit: 10 })
    ).toEqual({ kind: "notFound", generation: await store.generation() })
  })

  it("appends at consecutive indexes and pushes to every connection, its own too", async () => {
    const { store } = createTestStore()
    const storeDoc = await store.createDoc({ initialState: {} })
    const connection = storeDoc.createConnection()
    const own: StateSyncLogPush[] = []
    connection.subscribe((push) => own.push(push))
    const pushes: StateSyncLogPush[] = []
    storeDoc.createConnection().subscribe((push) => pushes.push(push))

    expect(await connection.append(await appendArgs(store, [bytes(1), bytes(2)]))).toEqual({
      receipt: { seq: 2, index: 2 },
      sweptIndex: 0,
      headVersion: 1,
    })
    expect(await connection.append(await appendArgs(store, [bytes(3)]))).toEqual({
      receipt: { seq: 1, index: 3 },
      sweptIndex: 0,
      headVersion: 1,
    })

    expect(
      pushes.map((push) => push.kind === "entries" && push.entries.map((e) => e.index))
    ).toEqual([[1, 2], [3]])
    // the one that appended them hears them as everyone else does, in the order of the log
    expect(own).toEqual(pushes)
    const read = await readLog(connection, 1, 10)
    expect(read.entries.map((entry) => entry.index)).toEqual([2, 3])
    expect((await headOf(connection))?.lastIndex).toBe(3)
  })

  it("pushes a head to every connection, the one that committed it too", async () => {
    const { store } = createTestStore()
    const storeDoc = await store.createDoc({ initialState: {} })
    const committer = storeDoc.createConnection()
    const other = storeDoc.createConnection()
    const own: StateSyncLogPush[] = []
    const others: StateSyncLogPush[] = []
    committer.subscribe((push) => own.push(push))
    other.subscribe((push) => others.push(push))
    const result = await committer.commit({
      ...(await writerOf(store)),
      expectedHeadVersion: 1,
      root: await rootOf(committer),
      through: 0,
      keep: [],
      drop: [],
    })
    expect(result).toMatchObject({ ok: true, head: { headVersion: 2 } })
    const { incarnation } = await writeHistoryOf(storeDoc)
    expect(own).toEqual([{ kind: "head", headVersion: 2, incarnation }])
    expect(others).toEqual([{ kind: "head", headVersion: 2, incarnation }])
  })

  it("answers a commit without waiting for the sweep of expired blobs", async () => {
    const { store } = createTestStore()
    const { storage } = store
    let swept = () => {}
    let sweeping = false
    storage.deleteExpiredBlobs = () => {
      sweeping = true
      return new Promise<void>((resolve) => {
        swept = resolve
      })
    }
    const connection = (await store.createDoc({ initialState: {} })).createConnection()
    const result = await connection.commit({
      ...(await writerOf(store)),
      expectedHeadVersion: 1,
      root: await rootOf(connection),
      through: 0,
      keep: [],
      drop: [],
    })
    expect(result.ok).toBe(true)
    expect(sweeping).toBe(true)
    swept()
  })

  it("replaces the head only when the expected version matches, and prunes the log", async () => {
    const { store } = createTestStore()
    const connection = (await store.createDoc({ initialState: {} })).createConnection()
    await connection.append(await appendArgs(store, [bytes(1), bytes(2), bytes(3)]))

    const commit = async (expectedHeadVersion: number, through: number) =>
      connection.commit({
        ...(await writerOf(store)),
        expectedHeadVersion,
        root: await rootOf(connection),
        through,
        keep: [],
        drop: [],
      })

    expect((await commit(7, 2)).ok).toBe(false)
    expect((await commit(1, 4)).ok).toBe(false)

    const result = await commit(1, 2)
    expect(result.ok).toBe(true)
    expect(result.head).toMatchObject({ headVersion: 2, through: 2, lastIndex: 3 })
    // the entry after 1 is gone: the answer has the head and the entries after it
    expect(await readLog(connection, 1, 10)).toMatchObject({
      head: { headVersion: 2, through: 2 },
      entriesAfter: 2,
      entries: [{ index: 3 }],
    })
    const read = await readLog(connection, 2, 10)
    expect(read.head).toBeUndefined()
    expect(read.entries.map((entry) => entry.index)).toEqual([3])

    expect((await commit(2, 1)).ok).toBe(false)
  })

  it("keeps the blobs a commit names and expires the rest", async () => {
    const { store, clock } = createTestStore()
    const storeDoc = await store.createDoc({ initialState: {} })
    const connection = storeDoc.createConnection()
    const history = await writeHistoryOf(storeDoc)
    const put = (key: string, blob: Uint8Array) =>
      connection.putBlobs({ ...history, blobs: [{ key, bytes: blob }] })
    await put("kept", bytes(1))
    await put("loose", bytes(2))
    await put("kept", bytes(99))

    const commit = async (expectedHeadVersion: number, keep: string[], drop: string[]) =>
      connection.commit({
        ...(await writerOf(store)),
        expectedHeadVersion,
        root: await rootOf(connection),
        through: 0,
        keep,
        drop,
      })

    expect(await codeOf(commit(1, ["missing"], []))).toBe("missingBlob")
    expect((await commit(1, ["kept"], [])).ok).toBe(true)

    clock.now += 11 * 60 * 1000
    expect((await commit(2, ["kept"], [])).ok).toBe(true)
    expect((await connection.getBlobs(["kept"]))[0]).toEqual(bytes(1))
    expect((await connection.getBlobs(["loose"]))[0]).toBeNull()

    // a dropped blob outlives the commit by the grace period
    expect((await commit(3, [], ["kept"])).ok).toBe(true)
    expect((await connection.getBlobs(["kept"]))[0]).toEqual(bytes(1))
    clock.now += 11 * 60 * 1000
    expect((await commit(4, [], [])).ok).toBe(true)
    expect((await connection.getBlobs(["kept"]))[0]).toBeNull()
  })

  it("enforces permissions, sizes and argument shapes on a connection", async () => {
    const store = new StateSyncLogStore({ maxEntryBytes: 4 })
    const storeDoc = await store.createDoc({ initialState: {} })
    const reader = storeDoc.createConnection({ readOnly: true })
    expect(await codeOf(reader.append(await appendArgs(store, [bytes(1)])))).toBe("unauthorized")
    const blobs = [{ key: "k", bytes: bytes(1) }]
    const put = { ...(await writeHistoryOf(storeDoc)), blobs }
    expect(await codeOf(reader.putBlobs(put))).toBe("unauthorized")
    expect(
      await codeOf(
        reader.commit({
          ...(await writerOf(store)),
          expectedHeadVersion: 1,
          root: "root",
          through: 0,
          keep: [],
          drop: [],
        })
      )
    ).toBe("unauthorized")
    expect(await headOf(reader)).toMatchObject({ headVersion: 1, readOnly: true })
    expect(await storedHead(storeDoc)).not.toHaveProperty("readOnly")

    const writer = storeDoc.createConnection()
    expect(await codeOf(writer.append(await appendArgs(store, [bytes(1, 2, 3, 4, 5)])))).toBe(
      "tooLarge"
    )
    expect(await codeOf(writer.append(await appendArgs(store, [])))).toBe("invalidValue")
    expect(await codeOf(writer.append(["x"] as never))).toBe("invalidValue")
    expect(
      await codeOf(
        writer.sync({
          version: 1,
          write: true,
          at: { generation: "g", incarnation: "k", headVersion: 1, after: -1 },
          clients: [],
          limit: 10,
        })
      )
    ).toBe("invalidValue")
    expect(await codeOf(writer.commit({ expectedHeadVersion: 1 } as never))).toBe("invalidValue")
  })

  it("raises the version a document requires only for a connection that may write", async () => {
    const { store } = createTestStore()
    const storeDoc = await store.createDoc({ initialState: {} })
    const pushes: StateSyncLogPush[] = []
    storeDoc.createConnection().subscribe((push) => pushes.push(push))
    const declare = (version: number, write: boolean) => ({
      version,
      write,
      at: "head" as const,
      clients: [],
      limit: 1,
    })

    // a reader of a newer version reads the document as it is, whatever it says it means to do
    const reader = storeDoc.createConnection({ readOnly: true })
    for (const write of [true, false]) {
      expect(await reader.sync(declare(2, write))).toMatchObject({
        kind: "ok",
        readOnly: true,
        head: { headVersion: 1, version: 1 },
      })
    }
    // and so does one that may write and says that it will not
    const writer = storeDoc.createConnection()
    expect(await writer.sync(declare(2, false))).toMatchObject({ kind: "ok", head: { version: 1 } })
    expect(await storedHead(storeDoc)).toMatchObject({ version: 1, requiredVersion: 1 })
    expect(pushes).toEqual([])
    await writer.append(await appendArgs(storeDoc, [bytes(1)], 1))

    expect(await writer.sync(declare(2, true))).toMatchObject({ kind: "ok", head: { version: 1 } })
    expect(await storedHead(storeDoc)).toMatchObject({ version: 1, requiredVersion: 2 })
    expect(pushes.filter((push) => push.kind === "versionRequired")).toEqual([
      {
        kind: "versionRequired",
        requiredVersion: 2,
        incarnation: (await writeHistoryOf(storeDoc)).incarnation,
      },
    ])
    expect(await codeOf(writer.sync({ ...declare(2, true), write: 1 as never }))).toBe(
      "invalidValue"
    )
  })

  it("has a generation that all the stores over one storage share, until it is reset", async () => {
    const storage = new StateSyncLogMemoryStoreStorage()
    // two servers that start at once over an empty storage
    const one = new StateSyncLogStore({ storage })
    const two = new StateSyncLogStore({ storage })
    const [first, second] = await Promise.all([one.generation(), two.generation()])
    expect(first).toBe(second)
    expect(first).toMatch(/^[^/]+$/)
    expect(await one.generation()).toBe(first)

    // a client is told with the answer to its declaration
    const doc = await one.createDoc({ initialState: {} })
    expect(
      await doc
        .createConnection()
        .sync({ version: 1, write: true, at: "head", clients: [], limit: 1 })
    ).toMatchObject({
      kind: "ok",
      generation: first,
    })

    // the restore procedure, with the servers stopped: the ones that start after it see it
    await one.resetGeneration()
    const next = await one.generation()
    expect(next).not.toBe(first)
    expect(await new StateSyncLogStore({ storage }).generation()).toBe(next)
    const told = await one
      .doc(doc.docId)
      .createConnection()
      .sync({ version: 1, write: true, at: "head", clients: [], limit: 1 })
    expect(told.generation).toBe(next)
    await one.resetGeneration()
    expect(await one.generation()).not.toBe(next)
  })

  it("refuses a generation of the storage that could not go into a key", async () => {
    for (const bad of ["", "a/b"]) {
      const storage = new StateSyncLogMemoryStoreStorage()
      storage.generation = async () => bad
      const store = new StateSyncLogStore({ storage })
      expect(await codeOf(store.generation())).toBe("invalidValue")
    }
    // a failure is not kept: the next call asks the storage again
    const storage = new StateSyncLogMemoryStoreStorage()
    const real = storage.generation.bind(storage)
    let fail = true
    storage.generation = async (args) => {
      if (fail) {
        fail = false
        throw new StateSyncLogError("unavailable")
      }
      return real(args)
    }
    const store = new StateSyncLogStore({ storage })
    expect(await codeOf(store.generation())).toBe("unavailable")
    expect(await store.generation()).toMatch(/^[^/]+$/)
  })

  it("deletes a document and tells subscribers", async () => {
    const { store } = createTestStore()
    const storeDoc = await store.createDoc({ initialState: {} })
    const pushes: StateSyncLogPush[] = []
    storeDoc.createConnection().subscribe((push) => pushes.push(push))
    const { incarnation } = await writeHistoryOf(storeDoc)
    await storeDoc.delete()
    // of the document it was: one created again under that id has another
    expect(pushes).toEqual([{ kind: "deleted", incarnation }])
    expect(await storeDoc.exists()).toBe(false)
  })
})
