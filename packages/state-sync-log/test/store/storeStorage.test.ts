import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, it, vi } from "vitest"
import { draft, StateSyncLogDoc, StateSyncLogStore, update } from "../../src/index"
import { StateSyncLogSqliteStoreStorage } from "../../src/sqlite"
import { StateSyncLogMemoryStoreStorage } from "../../src/store/StateSyncLogMemoryStoreStorage"
import type { StateSyncLogStoreStorage } from "../../src/store/StateSyncLogStoreStorage"
import {
  appendedBy,
  by,
  describeStoreStorage,
  GENERATION,
  INCARNATION,
  readLog,
  type StoreStorageSetup,
} from "../storeStorageContract"

/** No limit of bytes for a read that is not about it. */
const ANY_BYTES = Number.MAX_SAFE_INTEGER

const bytes = (...values: number[]) => new Uint8Array(values)

/** The document "doc" of version 1, its head on a blob it is created with. */
async function createDoc(storage: StateSyncLogStoreStorage): Promise<void> {
  await storage.createDoc("doc", {
    root: "root",
    codecId: "codec",
    version: 1,
    incarnation: INCARNATION,
    blobs: [{ key: "root", bytes: bytes(0) }],
  })
}

async function createMemory(): Promise<StoreStorageSetup> {
  return { storage: new StateSyncLogMemoryStoreStorage() }
}

async function createSqliteFile(): Promise<StoreStorageSetup> {
  const directory = await mkdtemp(join(tmpdir(), "state-sync-log-sqlite-"))
  const path = join(directory, "store.db")
  let storage = new StateSyncLogSqliteStoreStorage({ path })
  return {
    storage,
    reopen: async () => {
      storage.close()
      storage = new StateSyncLogSqliteStoreStorage({ path })
      return storage
    },
    cleanup: async () => {
      storage.close()
      await rm(directory, { recursive: true, force: true })
    },
  }
}

const storages: [name: string, create: () => Promise<StoreStorageSetup>][] = [
  ["memory", createMemory],
  ["sqlite file", createSqliteFile],
]

for (const [name, create] of storages) describeStoreStorage(name, create)

type State = { items: string[]; title?: string }

describe.each(storages)("a store over the %s storage", (_name, create) => {
  const cleanups: (() => Promise<void>)[] = []

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup()
  })

  it("syncs two clients, commits, and serves the state after reopening", async () => {
    const { storage, reopen, cleanup } = await create()
    if (cleanup) cleanups.push(cleanup)

    const store = new StateSyncLogStore({ storage })
    const storeDoc = await store.createDoc<State>({
      initialState: { items: [] },
      docId: "end to end",
    })
    const open = (from = storeDoc) =>
      StateSyncLogDoc.load<State>({
        connection: from.createConnection(),
        autoCommit: false,
      })
    const a = await open()
    const b = await open()

    update(() => {
      draft(a).items.push("a1")
    })
    update(() => {
      const root = draft(b)
      root.items.push("b1")
      root.title = "from b"
    })
    await Promise.all([a.whenSynced(), b.whenSynced()])
    update(() => {
      draft(a).items.push("a2")
    })
    await a.whenSynced()

    // pushes are hints that arrive on their own time
    await vi.waitFor(() => {
      expect(b.getState().items.length).toBe(3)
      expect(a.getState().items.length).toBe(3)
    })
    expect(b.getState()).toStrictEqual(a.getState())
    expect([...a.getState().items].sort()).toEqual(["a1", "a2", "b1"])
    expect(a.getState().title).toBe("from b")

    await a.commit()
    const committed = await storeDoc.readCommittedState()
    expect(committed).toMatchObject({ uncommittedEntries: 0, lastIndex: 3, headVersion: 2 })
    expect(committed.state).toStrictEqual(a.getState())
    const state = a.getState()
    a.dispose()
    b.dispose()

    if (!reopen) return
    const reopenedDoc = new StateSyncLogStore({ storage: await reopen() }).doc("end to end")
    expect(await reopenedDoc.exists()).toBe(true)
    expect(await reopenedDoc.readCommittedState()).toStrictEqual(committed)

    // and a client goes on from there
    const c = await open(reopenedDoc)
    expect(c.getState()).toStrictEqual(state)
    update(() => {
      draft(c).items.push("c1")
    })
    await c.commit()
    expect((await reopenedDoc.readCommittedState()).state).toStrictEqual({
      ...state,
      items: [...state.items, "c1"],
    })
    c.dispose()
  })
})

describe("StateSyncLogSqliteStoreStorage", () => {
  const cleanups: (() => Promise<void> | void)[] = []

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  })

  async function temporaryPath(): Promise<string> {
    const directory = await mkdtemp(join(tmpdir(), "state-sync-log-sqlite-"))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    return join(directory, "store.db")
  }

  it("uses a database it is given, and leaves it open on close", async () => {
    const database = new DatabaseSync(":memory:")
    cleanups.push(() => database.close())
    // the schema is created on first use, so a transaction of the owner can come first
    const storage = new StateSyncLogSqliteStoreStorage({ database })
    database.exec("CREATE TABLE mine (id INTEGER PRIMARY KEY)")

    await createDoc(storage)
    await storage.generation({ candidate: GENERATION, replace: false })
    await storage.append("doc", by({ version: 1, entries: [bytes(2)], now: 1000 }))
    storage.close()
    expect(database.isOpen).toBe(true)

    const again = new StateSyncLogSqliteStoreStorage({ database })
    expect(await again.getHead("doc")).toMatchObject({ headVersion: 1, lastIndex: 1 })
    again.close()
    expect(database.prepare("SELECT count(*) AS count FROM mine").get()).toEqual({ count: 0 })
  })

  it("puts a file database in WAL mode and shares it between connections", async () => {
    const path = await temporaryPath()
    const first = new StateSyncLogSqliteStoreStorage({ path })
    cleanups.push(() => first.close())
    const second = new StateSyncLogSqliteStoreStorage({ path })
    cleanups.push(() => second.close())

    await createDoc(first)
    await first.generation({ candidate: GENERATION, replace: false })
    expect(
      appendedBy(await second.append("doc", by({ version: 1, entries: [bytes(1)], now: 1000 })))[0]
        .index
    ).toBe(1)
    expect(
      appendedBy(await first.append("doc", by({ version: 1, entries: [bytes(2)], now: 1000 })))[0]
        .index
    ).toBe(2)
    const commit = {
      generation: GENERATION,
      incarnation: INCARNATION,
      root: "root",
      through: 2,
      keep: [],
      drop: [],
      now: 1000,
      dropAt: 2000,
      forgetWritersBefore: 0,
    }
    expect((await second.commit("doc", { version: 1, ...commit, expectedHeadVersion: 1 })).ok).toBe(
      true
    )
    expect((await first.commit("doc", { version: 1, ...commit, expectedHeadVersion: 1 })).ok).toBe(
      false
    )
    expect(await first.getHead("doc")).toMatchObject({ headVersion: 2, through: 2, lastIndex: 2 })

    const database = new DatabaseSync(path)
    cleanups.push(() => database.close())
    expect(database.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" })
  })

  it("rolls back a call that fails half way", async () => {
    const storage = new StateSyncLogSqliteStoreStorage({ path: ":memory:" })
    cleanups.push(() => storage.close())
    await createDoc(storage)
    await storage.generation({ candidate: GENERATION, replace: false })

    // the second entry cannot be bound
    const entries = [bytes(1), {} as never, bytes(3)]
    await expect(storage.append("doc", by({ version: 1, entries, now: 1000 }))).rejects.toThrow()
    expect(await storage.getHead("doc")).toMatchObject({ lastIndex: 0 })
    expect(await readLog(storage, "doc", 0, 10, ANY_BYTES)).toEqual({ entries: [], headVersion: 1 })
    expect(
      appendedBy(await storage.append("doc", by({ version: 1, entries: [bytes(4)], now: 1000 })))[0]
        .index
    ).toBe(1)
  })

  it("fails after it is closed", async () => {
    const storage = new StateSyncLogSqliteStoreStorage({ path: ":memory:" })
    await createDoc(storage)
    storage.close()
    storage.close()
    await expect(storage.getHead("doc")).rejects.toThrow()
  })
})
