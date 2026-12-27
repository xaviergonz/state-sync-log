import { describe, expect, it } from "vitest"
import {
  MAX_BLOB_BATCH,
  MAX_BLOB_BATCH_BYTES,
  type StateSyncLogConnection,
  type StateSyncLogSyncResult,
} from "../../src/contracts/connection"
import type { StateSyncLogJSONValue } from "../../src/contracts/json"
import { assembleChunks, chunkToBytes } from "../../src/encoding/chunkAssembly"
import { encodeMissingChunks } from "../../src/encoding/chunks"
import { merkleRoot, TAG_REF } from "../../src/encoding/chunkTree"
import {
  draft,
  StateSyncLogDoc,
  type StateSyncLogStore,
  type StateSyncLogStoreDoc,
  update,
} from "../../src/index"
import { MAX_HEAD_KEYS } from "../../src/store/storeValidation"
import {
  backupOf,
  createTestStore,
  fetchEach,
  headOf,
  readLog,
  restoreBackup,
  writerOf,
} from "../utils"

type State = { n: number; items: { id: string; text: string }[] }

const stateOf = (count: number): State => ({
  n: 0,
  items: Array.from({ length: count }, (_, i) => ({ id: `c${i}`, text: `${i} `.repeat(80) })),
})

/** `keys` are the ones it was answered: what an answer leaves out is asked for again. */
type Asked = { waves: number; keys: string[]; hint: string[] | undefined; syncs: number }

/** Counts what a load asks for: `waves` is how many answers it had to wait for in a row. */
function watched(
  connection: StateSyncLogConnection,
  answered: (answer: StateSyncLogSyncResult) => StateSyncLogSyncResult = (answer) => answer
) {
  const asked: Asked = { waves: 0, keys: [], hint: undefined, syncs: 0 }
  let depth = 0
  const watchedConnection: StateSyncLogConnection = {
    ...connection,
    sync: async (args) => {
      const answer = answered(await connection.sync(args))
      if (++asked.syncs === 1 && answer.kind === "ok") asked.hint = answer.headKeys
      return answer
    },
    getBlobs: async (keys) => {
      const mine = depth + 1
      asked.waves = Math.max(asked.waves, mine)
      const blobs = await connection.getBlobs(keys)
      depth = Math.max(depth, mine)
      asked.keys.push(...keys.slice(0, blobs.length))
      return blobs
    },
  }
  return { asked, connection: watchedConnection }
}

const load = (connection: StateSyncLogConnection) =>
  StateSyncLogDoc.load<State>({ connection, autoCommit: false })

async function loadedState(connection: StateSyncLogConnection): Promise<State> {
  const doc = await load(connection)
  const state = doc.getSyncedState()
  doc.dispose()
  return state
}

const withoutHint = (answer: StateSyncLogSyncResult): StateSyncLogSyncResult =>
  answer.kind === "ok" ? { ...answer, headKeys: undefined } : answer

describe("the keys of the chunks that come with the head", () => {
  it("save a load the wait for each level, and no chunk is asked for twice", async () => {
    const { store } = createTestStore()
    const initialState = stateOf(300)
    const storeDoc = await store.createDoc({ initialState })

    const levels = watched(storeDoc.createConnection(), withoutHint)
    expect(await loadedState(levels.connection)).toEqual(initialState)
    expect(levels.asked.waves).toBeGreaterThan(1)

    const hinted = watched(storeDoc.createConnection())
    expect(await loadedState(hinted.connection)).toEqual(initialState)
    expect(hinted.asked.waves).toBe(1)
    // the same chunks, each of them once
    expect(new Set(hinted.asked.keys).size).toBe(hinted.asked.keys.length)
    expect([...hinted.asked.keys].sort()).toEqual([...levels.asked.keys].sort())
    store.dispose()
  })

  it("are at most so many, and the rest of the document is found from the root", async () => {
    const { store } = createTestStore()
    const initialState = stateOf(32_000)
    const storeDoc = await store.createDoc({ initialState })
    const { asked, connection } = watched(storeDoc.createConnection())
    expect((await loadedState(connection)).items.length).toBe(32_000)
    expect(asked.hint).toHaveLength(MAX_HEAD_KEYS)
    expect(asked.keys.length).toBeGreaterThan(MAX_HEAD_KEYS)
    expect(new Set(asked.keys).size).toBe(asked.keys.length)
    store.dispose()
  })

  it("are fewer when the entries of the answer are large", async () => {
    const { store } = createTestStore()
    const storeDoc = await store.createDoc({ initialState: stateOf(32_000) })
    const writer = await load(storeDoc.createConnection())
    const keysAfter = async (text: string) => {
      update(() => {
        draft(writer).items[0].text = text
      })
      await writer.whenSynced()
      const { asked, connection } = watched(storeDoc.createConnection())
      expect((await loadedState(connection)).items[0].text).toBe(text)
      return asked.hint?.length
    }
    expect(await keysAfter("short")).toBe(MAX_HEAD_KEYS)
    const some = await keysAfter("x".repeat(200 * 1024))
    expect(some).toBeGreaterThan(1000)
    expect(some).toBeLessThan(2000)
    expect(await keysAfter("y".repeat(100 * 1024))).toBeUndefined()
    writer.dispose()
    store.dispose()
  })

  it("make no answer longer than its limit, also when they are not the ones of chunks", async () => {
    const { store } = createTestStore()
    const storeDoc = await store.createDoc({ initialState: stateOf(10) })
    const connection = storeDoc.createConnection()
    const { version, ...history } = await writerOf(storeDoc)
    // the first of them take 3 bytes per character, and the others 6
    const keep = Array.from({ length: 4000 }, (_, i) =>
      `${i}`.padEnd(250, i < 100 ? "\u20ac" : "\u0001")
    )
    for (let i = 0; i < keep.length; i += MAX_BLOB_BATCH) {
      const blobs = keep
        .slice(i, i + MAX_BLOB_BATCH)
        .map((key) => ({ key, bytes: chunkToBytes("1") }))
      await connection.putBlobs({ ...history, blobs })
    }
    const { root, headVersion, through } = await headOf(connection)
    const committed = await connection.commit({
      version,
      ...history,
      expectedHeadVersion: headVersion,
      root,
      through,
      keep,
      drop: [],
    })
    expect(committed).toMatchObject({ ok: true })
    const { asked, connection: watchedConnection } = watched(connection)
    expect(await loadedState(watchedConnection)).toEqual(stateOf(10))
    const bytes = chunkToBytes(JSON.stringify(asked.hint)).length
    expect(bytes).toBeGreaterThan(0)
    expect(bytes).toBeLessThanOrEqual(MAX_BLOB_BATCH_BYTES)
    store.dispose()
  })

  it("are not given to a client that says where it is on its history", async () => {
    const { store } = createTestStore()
    const storeDoc = await store.createDoc({ initialState: stateOf(10) })
    const { asked, connection } = watched(storeDoc.createConnection())
    const head = await headOf(connection)
    expect(asked.hint?.length).toBeGreaterThan(0)
    const again = await readLog(connection, 0, 10, 1, 0)
    expect(head).toMatchObject(again.head!)
    expect(again).not.toHaveProperty("headKeys")
    store.dispose()
  })
})

describe("a key of the hint that is of no use does not stop a load", () => {
  const useless: [string, Uint8Array | null][] = [
    ["whose blob is gone", null],
    ["whose blob is not text", new Uint8Array([0xff, 0xfe, 0xfd])],
    ["whose blob is not a chunk", chunkToBytes("{ not json")],
    [
      "whose blob names chunks nobody has",
      chunkToBytes(JSON.stringify([TAG_REF, "nobody has it"])),
    ],
  ]
  it.each(useless)("one %s", async (_, blob) => {
    const { store } = createTestStore()
    const initialState = stateOf(300)
    const storeDoc = await store.createDoc({ initialState })
    const raw = storeDoc.createConnection()
    const { connection, asked } = watched(
      {
        ...raw,
        getBlobs: async (keys) => {
          const blobs = await raw.getBlobs(keys)
          return blobs.map((given, i) => (keys[i] === "useless" ? blob : given))
        },
      },
      (answer) =>
        answer.kind === "ok" && answer.headKeys
          ? { ...answer, headKeys: ["useless", ...answer.headKeys] }
          : answer
    )
    expect(await loadedState(connection)).toEqual(initialState)
    expect(asked.keys.filter((key) => key === "useless")).toHaveLength(1)
    expect(asked.syncs).toBeLessThanOrEqual(2)
    store.dispose()
  })
})

describe("a chunk that the hint brings before the root names it", () => {
  const state = stateOf(300) as StateSyncLogJSONValue
  const root = merkleRoot(state)
  const chunks = encodeMissingChunks(state, () => false)
  const child = [...chunks.keys()].find((key) => key !== root)!

  /** The answers for `child` are the given ones, in turn, and it comes before the root does. */
  const assembled = async (...answers: (string | null)[]) => {
    let asked = 0
    const childCame = Promise.withResolvers<void>()
    const value = await assembleChunks(
      root,
      async (keys) => {
        const texts = await fetchEach(async (key) => {
          if (key === root) await childCame.promise
          return key === child ? answers[asked++] : (chunks.get(key) ?? null)
        })(keys)
        if (keys.includes(child)) setTimeout(childCame.resolve, 0)
        return texts
      },
      undefined,
      undefined,
      // more than one call takes, so that the child does not go in the one of the root
      [...Array.from({ length: MAX_BLOB_BATCH }, (_, i) => `unknown-${i}`), child]
    ).catch((error) => error.code)
    return { value, asked }
  }

  it("is not asked for again when it is good", async () => {
    expect(await assembled(chunks.get(child)!)).toEqual({ value: state, asked: 1 })
  })

  it("is not asked for when another try brought it", async () => {
    const kept = new Map<string, unknown>([[child, JSON.parse(chunks.get(child)!)]])
    const asked: string[] = []
    const fetch = fetchEach(async (key) => {
      asked.push(key)
      return chunks.get(key) ?? null
    })
    expect(await assembleChunks(root, fetch, undefined, kept, [child])).toEqual(state)
    expect(asked).toContain(root)
    expect(asked).not.toContain(child)
  })

  it("is asked for again when it was missing or malformed, and fails only then", async () => {
    const good = chunks.get(child)!
    expect(await assembled(null, good)).toEqual({ value: state, asked: 2 })
    expect(await assembled("{ not json", good)).toEqual({ value: state, asked: 2 })
    // a reference that is not a key
    expect(await assembled(JSON.stringify([TAG_REF, 5]), good)).toEqual({ value: state, asked: 2 })
    expect(await assembled(null, null)).toEqual({ value: "unavailable", asked: 2 })
    expect(await assembled("{ not json", "{ not json")).toEqual({ value: "unavailable", asked: 2 })
  })
})

describe("what happens to the document between the keys and their chunks", () => {
  type Scene = {
    store: StateSyncLogStore
    storeDoc: StateSyncLogStoreDoc
    clock: { now: number }
    commitEdit(): Promise<void>
  }

  /** Loads the document while `during` happens, right before the first chunks are read. */
  async function loadDuring(during: (scene: Scene) => Promise<unknown>): Promise<State> {
    const { store, clock } = createTestStore()
    const storeDoc = await store.createDoc({ initialState: stateOf(2_000) })
    const commitEdit = async () => {
      const writer = await load(storeDoc.createConnection())
      update(() => {
        const state = draft(writer)
        state.n = 1
        for (let i = 0; i < 2_000; i += 50) state.items[i].text = `edited ${i}`
      })
      await writer.commit()
      writer.dispose()
    }
    const raw = storeDoc.createConnection()
    let happened: Promise<unknown> | undefined
    try {
      return await loadedState({
        ...raw,
        getBlobs: async (keys) => {
          happened ??= during({ store, storeDoc, clock, commitEdit })
          await happened
          return raw.getBlobs(keys)
        },
      })
    } finally {
      store.dispose()
    }
  }

  it("a commit that retires some of them", async () => {
    const state = await loadDuring(async ({ commitEdit, clock, store }) => {
      await commitEdit()
      clock.now += store.blobGraceMs + 1
      await store.storage.deleteExpiredBlobs(clock.now)
    })
    expect(state.n).toBe(1)
    expect(state.items[50].text).toBe("edited 50")
    expect(state.items[51]).toEqual(stateOf(52).items[51])
  })

  it("a delete", async () => {
    await expect(loadDuring(({ storeDoc }) => storeDoc.delete())).rejects.toMatchObject({
      code: "notFound",
    })
  })

  it("a backup that is restored", async () => {
    // the history it had started to read is gone: it is for the application to load again
    const loading = loadDuring(async ({ commitEdit, store }) => {
      const backup = backupOf(store)
      await commitEdit()
      await restoreBackup(store, backup)
    })
    await expect(loading).rejects.toMatchObject({ code: "stopped" })
  })
})
