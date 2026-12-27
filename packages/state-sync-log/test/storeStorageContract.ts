import { afterEach, describe, expect, it } from "vitest"
import type {
  StateSyncLogBlob,
  StateSyncLogBlobKey,
  StateSyncLogEntry,
  StateSyncLogHistory,
} from "../src/contracts/connection"
import { StateSyncLogError } from "../src/contracts/error"
import type {
  StateSyncLogStorageAppendResult,
  StateSyncLogStoreStorage,
} from "../src/store/StateSyncLogStoreStorage"
import { codeOf } from "./utils"

/** No limit of bytes for a read that is not about it. */
const ANY_BYTES = Number.MAX_SAFE_INTEGER

export type StoreStorageSetup = {
  storage: StateSyncLogStoreStorage
  /** Closes the storage and opens it again over the same data. Only for durable storages. */
  reopen?: () => Promise<StateSyncLogStoreStorage>
  cleanup?: () => Promise<void>
}

const bytes = (...values: number[]) => new Uint8Array(values)

/** The blob the heads of these tests hang from, unless a test says another. */
const ROOT = "root"
const CODEC = "codec"

async function failureOf(promise: Promise<unknown>): Promise<{ code: string; message: string }> {
  try {
    await promise
  } catch (error) {
    if (error instanceof StateSyncLogError) return { code: error.code, message: error.message }
    throw error
  }
  return { code: "no error", message: "" }
}

/** All that a refusal says, but for its `message`: each storage words its own. */
async function refusalOf(promise: Promise<unknown>) {
  const error = await promise.then(
    () => null,
    (error: unknown) => error
  )
  if (!(error instanceof StateSyncLogError)) throw error ?? new Error("it was not refused")
  const { code, requiredVersion, maxEntryBytes, history } = error
  return { code, requiredVersion, maxEntryBytes, history }
}

/** What `readLog` gives of the log. */
type LogRead =
  /** A gapless run starting at `after + 1`. */
  | { entries: StateSyncLogEntry[]; headVersion: number }
  /** That entry is no longer in the log: the run is from the head instead. */
  | { pruned: true; headVersion: number }

/**
 * The log from `after + 1`, as `readSnapshot` reads it: a `sync` that requires no version and
 * reads whatever the document requires.
 */
export async function readLog(
  storage: StateSyncLogStoreStorage,
  docId: string,
  after: number,
  limit: number,
  maxBytes: number
): Promise<LogRead> {
  const { log } = await storage.sync(docId, {
    version: null,
    write: false,
    // no head the storage has: it always comes with the answer
    at: { incarnation: (await storage.getHead(docId))?.incarnation ?? "", headVersion: -1, after },
    limit,
    maxBytes,
    maxBlobKeys: 0,
    clients: [],
  })
  if (log === null || log.head === null)
    throw new Error("a read with no version always has the log and the head")
  const headVersion = log.head.headVersion
  return log.entriesAfter === after
    ? { entries: log.entries, headVersion }
    : { pruned: true, headVersion }
}

function entriesOf(result: LogRead): StateSyncLogEntry[] {
  if (!("entries" in result)) throw new Error("expected entries, got pruned")
  return result.entries
}

/** What an append that wrote something appended. */
export function appendedBy(result: StateSyncLogStorageAppendResult): StateSyncLogEntry[] {
  if (result.entries.length === 0) throw new Error("expected an append that writes, got none")
  return result.entries
}

/** The generation the storages of these tests are of, unless a test sets another. */
export const GENERATION = "generation"

/** The incarnation the documents of these tests are created with, unless a test sets another. */
export const INCARNATION = "incarnation"

/** The history writes of these tests are for, unless a test says another. */
const HISTORY: StateSyncLogHistory = { generation: GENERATION, incarnation: INCARNATION }

let writers = 0

/** What an append says of who writes: a session that has written nothing, unless it says. */
export const by = <Args extends object>(args: Args) => ({
  ...HISTORY,
  client: `writer-${++writers}`,
  firstSeq: 1,
  baseIndex: Number.MAX_SAFE_INTEGER,
  ...args,
})

/** The head of the document, without its incarnation: as a commit and a sync give it. */
async function headInfoOf(storage: StateSyncLogStoreStorage, docId = "doc") {
  const head = await storage.getHead(docId)
  if (head === null) return null
  const { incarnation: _, ...info } = head
  return info
}

const indexesOf = (result: LogRead) => entriesOf(result).map((entry) => entry.index)

/** Puts blobs for `HISTORY`, unless it says another. */
const putBlobs = (
  storage: StateSyncLogStoreStorage,
  docId: string,
  blobs: StateSyncLogBlob[],
  expiresAt: number,
  history: StateSyncLogHistory = HISTORY
) => storage.putBlobs(docId, { ...history, blobs, expiresAt })

/** Renews blobs for `HISTORY`, unless it says another. */
const touchBlobs = (
  storage: StateSyncLogStoreStorage,
  docId: string,
  keys: StateSyncLogBlobKey[],
  expiresAt: number,
  history: StateSyncLogHistory = HISTORY
) => storage.touchBlobs(docId, { ...history, keys, expiresAt })

/** The contract of `StateSyncLogStoreStorage`, to run against every implementation. */
export function describeStoreStorage(name: string, create: () => Promise<StoreStorageSetup>): void {
  describe(`store storage contract: ${name}`, () => {
    const cleanups: (() => Promise<void>)[] = []

    /** @param generation The one the storage is left with: null for one that has none yet. */
    async function setup(generation: string | null = GENERATION): Promise<StoreStorageSetup> {
      const created = await create()
      if (created.cleanup) cleanups.push(created.cleanup)
      if (generation !== null) {
        await created.storage.generation({ candidate: generation, replace: false })
      }
      return created
    }

    /**
     * Creates a document whose head hangs from the blob `root`, which it is created with,
     * along with `blobs`: of version 1 of the code and of `INCARNATION`, unless it says.
     */
    async function createDoc(
      storage: StateSyncLogStoreStorage,
      docId: string,
      args: {
        version?: number
        blobs?: StateSyncLogBlob[]
        root?: string
        incarnation?: string
      } = {}
    ): Promise<void> {
      const root = args.root ?? ROOT
      await storage.createDoc(docId, {
        root,
        codecId: CODEC,
        version: args.version ?? 1,
        incarnation: args.incarnation ?? INCARNATION,
        blobs: [{ key: root, bytes: bytes(255) }, ...(args.blobs ?? [])],
      })
    }

    /** A storage with the document "doc", with its head on `ROOT`. */
    async function setupDoc(): Promise<StateSyncLogStoreStorage> {
      const { storage } = await setup()
      await createDoc(storage, "doc")
      return storage
    }

    const appendTo = (
      storage: StateSyncLogStoreStorage,
      count: number,
      now = 1000,
      docId = "doc"
    ) =>
      storage.append(
        docId,
        by({
          version: 1,
          entries: Array.from({ length: count }, (_, i) => bytes(i + 1)),
          now,
        })
      )

    it("answers a sync from one moment, while an append starts during it", async () => {
      const storage = await setupDoc()
      const writer = by({ version: 1, entries: [bytes(1)], now: 1000 })
      const syncing = storage.sync("doc", {
        version: 1,
        write: false,
        at: null,
        limit: 10,
        maxBytes: ANY_BYTES,
        maxBlobKeys: 0,
        clients: [writer.client],
      })
      const appending = storage.append("doc", writer)
      const { log } = await syncing
      await appending
      if (log === null) throw new Error("expected a log")
      // the receipts are of the same moment as the entries: none of an entry it did not give
      for (const receipt of log.receipts) {
        if (receipt !== null) {
          expect(receipt.index).toBeLessThanOrEqual(log.lastIndex)
        }
      }
    })

    const commitArgs = (expectedHeadVersion: number, through: number) => ({
      expectedHeadVersion,
      // the one the document was created on, which stays permanent
      root: ROOT,
      through,
      keep: [] as string[],
      drop: [] as string[],
      version: 1,
      ...HISTORY,
      dropAt: 3000,
      forgetWritersBefore: 0,
    })

    afterEach(async () => {
      for (const cleanup of cleanups.splice(0)) await cleanup()
    })

    describe("documents", () => {
      it("has no head for a document that was never created", async () => {
        const { storage } = await setup()
        expect(await storage.getHead("doc")).toBeNull()
      })

      it("creates a document with head version 1 and an empty log", async () => {
        const { storage } = await setup()
        await createDoc(storage, "doc", { root: "first root" })
        expect(await storage.getHead("doc")).toEqual({
          headVersion: 1,
          root: "first root",
          codecId: CODEC,
          version: 1,
          through: 0,
          lastIndex: 0,
          requiredVersion: 1,
          incarnation: INCARNATION,
        })
        expect(await readLog(storage, "doc", 0, 10, ANY_BYTES)).toEqual({
          entries: [],
          headVersion: 1,
        })
      })

      it("requires the version of the code a document was created with", async () => {
        const { storage } = await setup()
        await createDoc(storage, "doc", { version: 2 })
        expect(await storage.getHead("doc")).toMatchObject({ version: 2, requiredVersion: 2 })
        expect(await storage.setRequiredVersion("doc", 2)).toEqual({
          changed: false,
          incarnation: INCARNATION,
        })
        expect(await codeOf(storage.setRequiredVersion("missing", 1))).toBe("notFound")
      })

      it("takes a write only from the version the document requires", async () => {
        const { storage } = await setup()
        await createDoc(storage, "doc", { version: 2 })
        const entries = [bytes(1)]
        const write = (version: number) =>
          storage.append("doc", by({ entries, now: 1000, version }))
        const commit = (version: number) => storage.commit("doc", { ...commitArgs(1, 0), version })

        // from an older one it says which one it takes; a newer one reads again
        expect(await refusalOf(write(1))).toEqual({ code: "versionRequired", requiredVersion: 2 })
        expect(await codeOf(write(3))).toBe("unavailable")
        expect(await codeOf(commit(1))).toBe("versionRequired")
        expect(await codeOf(commit(3))).toBe("unavailable")
        expect(await storage.getHead("doc")).toMatchObject({
          headVersion: 1,
          version: 2,
          lastIndex: 0,
        })

        expect(await write(2)).toMatchObject({ receipt: { index: 1 } })
        const result = await commit(2)
        expect(result.ok).toBe(true)
        expect(result.head).toMatchObject({
          headVersion: 2,
          version: 2,
          lastIndex: 1,
          requiredVersion: 2,
        })
      })

      it("says which version it requires to a write from an older one", async () => {
        const { storage } = await setup()
        await createDoc(storage, "doc", { version: 3 })
        const refusal = { code: "versionRequired", requiredVersion: 3 }
        const append = by({ entries: [bytes(1)], now: 1000, version: 2 })
        expect(await refusalOf(storage.append("doc", append))).toEqual(refusal)
        const commit = { ...commitArgs(1, 0), version: 2 }
        expect(await refusalOf(storage.commit("doc", commit))).toEqual(refusal)
      })

      it("never requires a version lower than the one its head is of", async () => {
        const { storage } = await setup()
        await createDoc(storage, "doc", { version: 2 })
        expect(await codeOf(storage.setRequiredVersion("doc", 1))).toBe("invalidValue")
        expect((await storage.getHead("doc"))!.requiredVersion).toBe(2)

        // raised by mistake, and taken back while no head is of that version
        expect(await storage.setRequiredVersion("doc", 4)).toEqual({
          changed: true,
          incarnation: INCARNATION,
        })
        expect(await storage.setRequiredVersion("doc", 3)).toEqual({
          changed: true,
          incarnation: INCARNATION,
        })
        expect(await storage.setRequiredVersion("doc", 2)).toEqual({
          changed: true,
          incarnation: INCARNATION,
        })
        expect(await storage.setRequiredVersion("doc", 3)).toEqual({
          changed: true,
          incarnation: INCARNATION,
        })

        // a head of version 3: from then on it is the lowest
        expect((await storage.commit("doc", { ...commitArgs(1, 0), version: 3 })).ok).toBe(true)
        expect(await codeOf(storage.setRequiredVersion("doc", 2))).toBe("invalidValue")
        expect(await storage.getHead("doc")).toMatchObject({ version: 3, requiredVersion: 3 })
      })

      it("refuses to create a document twice and leaves the first as it was", async () => {
        const storage = await setupDoc()
        await appendTo(storage, 2)
        const again = {
          root: ROOT,
          codecId: CODEC,
          version: 1,
          incarnation: "another",
          blobs: [{ key: ROOT, bytes: bytes(1) }],
        }
        expect(await codeOf(storage.createDoc("doc", again))).toBe("alreadyExists")
        // checked before the blobs
        expect(await codeOf(storage.createDoc("doc", { ...again, blobs: [] }))).toBe(
          "alreadyExists"
        )
        expect(await storage.getHead("doc")).toEqual({
          headVersion: 1,
          root: ROOT,
          codecId: CODEC,
          version: 1,
          through: 0,
          lastIndex: 2,
          requiredVersion: 1,
          incarnation: INCARNATION,
        })
        expect(await storage.getBlob("doc", ROOT)).toEqual(bytes(255))
      })

      it("creates a document with permanent blobs", async () => {
        const { storage } = await setup()
        await createDoc(storage, "doc", { blobs: [{ key: "kept", bytes: bytes(1) }] })
        await storage.deleteExpiredBlobs(1_000_000)
        expect(await storage.getBlob("doc", ROOT)).toEqual(bytes(255))
        expect(await storage.getBlob("doc", "kept")).toEqual(bytes(1))
      })

      it("refuses a create whose head does not hang from a blob it is created with", async () => {
        const { storage } = await setup()
        const failure = await failureOf(
          storage.createDoc("doc", {
            root: "missing root",
            codecId: CODEC,
            version: 1,
            incarnation: INCARNATION,
            blobs: [{ key: "there", bytes: bytes(1) }],
          })
        )
        expect(failure).toEqual({ code: "missingBlob", message: "missing root" })
        expect(await storage.getHead("doc")).toBeNull()
        // and nothing of it was put
        expect(await storage.getBlob("doc", "there")).toBeNull()

        await createDoc(storage, "doc")
        expect((await storage.getHead("doc"))?.headVersion).toBe(1)
      })

      it("fails with notFound on a document that does not exist, except for getHead and blobs", async () => {
        const { storage } = await setup()
        expect(
          await codeOf(storage.append("doc", by({ version: 1, entries: [bytes(1)], now: 1000 })))
        ).toBe("notFound")
        expect(await codeOf(readLog(storage, "doc", 0, 10, ANY_BYTES))).toBe("notFound")
        expect(await codeOf(storage.commit("doc", commitArgs(1, 0)))).toBe("notFound")
        expect(await codeOf(storage.deleteDoc("doc"))).toBe("notFound")
        expect(await codeOf(storage.resetIncarnation("doc", "another"))).toBe("notFound")
        expect(
          await codeOf(putBlobs(storage, "doc", [{ key: "key", bytes: bytes(1) }], 2000))
        ).toBe("notFound")
        expect(await codeOf(touchBlobs(storage, "doc", ["key"], 2000))).toBe("notFound")

        expect(await storage.getHead("doc")).toBeNull()
        expect(await storage.getBlob("doc", "key")).toBeNull()
        await storage.deleteExpiredBlobs(1000)
        // none of that created it
        expect(await storage.getHead("doc")).toBeNull()
      })
    })

    describe("incarnation", () => {
      const other: StateSyncLogHistory = { generation: GENERATION, incarnation: "another" }

      it("gives the head and a sync the incarnation the document was created with", async () => {
        const storage = await setupDoc()
        expect(await storage.getHead("doc")).toMatchObject({ incarnation: INCARNATION })
        const answer = await storage.sync("doc", {
          version: 1,
          write: false,
          at: null,
          limit: 10,
          maxBytes: ANY_BYTES,
          maxBlobKeys: 0,
          clients: [],
        })
        expect(answer.incarnation).toBe(INCARNATION)
      })

      it("refuses an append, a commit and blobs for another incarnation, and writes nothing", async () => {
        const storage = await setupDoc()
        const append = by({ ...other, version: 1, entries: [bytes(1)], now: 1000 })
        // each refusal says the history the storage is on, and nothing else
        const refusal = {
          code: "historyMismatch",
          history: { generation: GENERATION, incarnation: INCARNATION },
        }
        const blobs = [{ key: "key", bytes: bytes(1) }]
        for (const write of [
          () => storage.append("doc", append),
          () => storage.commit("doc", { ...commitArgs(1, 0), ...other }),
          () => putBlobs(storage, "doc", blobs, 9000, other),
          () => touchBlobs(storage, "doc", [ROOT], 9000, other),
        ]) {
          expect(await refusalOf(write())).toEqual(refusal)
        }

        expect(await storage.getHead("doc")).toMatchObject({ headVersion: 1, lastIndex: 0 })
        expect(await storage.getBlob("doc", "key")).toBeNull()
        // the writer was not remembered either: its first tx is still new
        expect(await storage.append("doc", { ...append, ...HISTORY })).toMatchObject({
          receipt: { index: 1, seq: 1 },
        })
      })

      it("answers a sync from another incarnation from the head", async () => {
        const storage = await setupDoc()
        await appendTo(storage, 2)
        expect((await storage.commit("doc", commitArgs(1, 1))).ok).toBe(true)
        await appendTo(storage, 1)
        const sync = (incarnation: string) =>
          storage.sync("doc", {
            version: 1,
            write: false,
            at: { incarnation, headVersion: 2, after: 3 },
            limit: 10,
            maxBytes: ANY_BYTES,
            maxBlobKeys: 0,
            clients: [],
          })
        // of this one, nothing is new
        expect((await sync(INCARNATION)).log).toMatchObject({ head: null, entriesAfter: 3 })
        // of another one, all of it, from the head
        const answer = await sync("another")
        expect(answer.incarnation).toBe(INCARNATION)
        expect(answer.log).toMatchObject({ head: { headVersion: 2 }, entriesAfter: 1 })
        expect(answer.log?.entries.map((entry) => entry.index)).toEqual([2, 3])
      })

      it("does not raise the version a document requires for a sync from another incarnation", async () => {
        const storage = await setupDoc()
        const sync = (incarnation: string) =>
          storage.sync("doc", {
            version: 2,
            write: true,
            at: { incarnation, headVersion: 1, after: 0 },
            limit: 10,
            maxBytes: ANY_BYTES,
            maxBlobKeys: 0,
            clients: [],
          })
        expect(await sync("another")).toMatchObject({ raised: false, requiredVersion: 1 })
        expect(await storage.getHead("doc")).toMatchObject({ requiredVersion: 1 })
        // from this one, it does
        expect(await sync(INCARNATION)).toMatchObject({ raised: true, requiredVersion: 2 })
        expect(await storage.getHead("doc")).toMatchObject({ requiredVersion: 2 })
      })

      it("refuses a sync stated for another incarnation, before raising anything", async () => {
        const storage = await setupDoc()
        const sync = (expected: string | null) =>
          storage.sync("doc", {
            version: 2,
            write: true,
            at: null,
            limit: 10,
            maxBytes: ANY_BYTES,
            maxBlobKeys: 0,
            clients: [],
            expected,
          })
        expect(await codeOf(sync("another"))).toBe("historyMismatch")
        // null states that there is no document
        expect(await codeOf(sync(null))).toBe("historyMismatch")
        expect(await storage.getHead("doc")).toMatchObject({ requiredVersion: 1 })

        expect(await sync(INCARNATION)).toMatchObject({ raised: true, requiredVersion: 2 })
      })

      it("answers a sync stated for any incarnation of a missing document with notFound, and a blob read with nothing", async () => {
        const { storage } = await setup()
        for (const expected of [null, INCARNATION]) {
          const sync = storage.sync("doc", {
            version: 1,
            write: true,
            at: null,
            limit: 10,
            maxBytes: ANY_BYTES,
            maxBlobKeys: 0,
            clients: [],
            expected,
          })
          expect(await codeOf(sync)).toBe("notFound")
        }
        expect(await storage.getBlob("doc", "key")).toBeNull()
        expect(await storage.getHead("doc")).toBeNull()
      })

      it("gives a document a new incarnation, keeping its log and permanent blobs", async () => {
        const storage = await setupDoc()
        await appendTo(storage, 2)
        await putBlobs(storage, "doc", [{ key: "loose", bytes: bytes(1) }], 9000)
        await storage.resetIncarnation("doc", "another")

        expect(await storage.getHead("doc")).toMatchObject({
          version: 1,
          lastIndex: 2,
          incarnation: "another",
        })
        expect(indexesOf(await readLog(storage, "doc", 0, 10, ANY_BYTES))).toEqual([1, 2])
        expect(await storage.getBlob("doc", ROOT)).toEqual(bytes(255))
        // what went up for the one it had is gone
        expect(await storage.getBlob("doc", "loose")).toBeNull()

        // writes for the one it had are refused, the ones for the new one are taken
        expect(await codeOf(appendTo(storage, 1))).toBe("historyMismatch")
        expect(
          await storage.append("doc", by({ ...other, version: 1, entries: [bytes(9)], now: 1000 }))
        ).toMatchObject({ receipt: { index: 3 } })
        await putBlobs(storage, "doc", [{ key: "next", bytes: bytes(2) }], 9000, other)
        expect(await storage.getBlob("doc", "next")).toEqual(bytes(2))
      })

      it("resolves a delete with the incarnation of the document it deleted", async () => {
        const storage = await setupDoc()
        expect(await storage.deleteDoc("doc")).toEqual({ incarnation: INCARNATION })
        await createDoc(storage, "doc", { incarnation: "another" })
        expect(await storage.getHead("doc")).toMatchObject({ incarnation: "another" })
        // a write for the document that was deleted is not taken by the one of the same id
        expect(await codeOf(appendTo(storage, 1))).toBe("historyMismatch")
        expect(await codeOf(touchBlobs(storage, "doc", [ROOT], 9000))).toBe("historyMismatch")
      })
    })

    describe("append", () => {
      it("appends at consecutive indexes and returns the stamped entries", async () => {
        const storage = await setupDoc()
        const first = [
          { index: 1, client: "a", seq: 1, bytes: bytes(1) },
          { index: 2, client: "a", seq: 2, bytes: bytes(2) },
        ]
        expect(
          await storage.append(
            "doc",
            by({ version: 1, client: "a", entries: [bytes(1), bytes(2)], now: 1100 })
          )
        ).toEqual({
          sweptIndex: 0,
          entries: first,
          receipt: { seq: 2, index: 2 },
          headVersion: 1,
        })
        // a session that has written nothing starts at any number
        const second = [{ index: 3, client: "b", seq: 7, bytes: bytes(3) }]
        expect(
          await storage.append(
            "doc",
            by({
              version: 1,
              client: "b",
              firstSeq: 7,
              baseIndex: 0,
              entries: [bytes(3)],
              now: 1200,
            })
          )
        ).toEqual({
          sweptIndex: 0,
          entries: second,
          receipt: { seq: 7, index: 3 },
          headVersion: 1,
        })
        expect(await readLog(storage, "doc", 0, 10, ANY_BYTES)).toEqual({
          entries: [...first, ...second],
          headVersion: 1,
        })
      })

      it("moves the last index of the head and nothing else of it", async () => {
        const storage = await setupDoc()
        await appendTo(storage, 3, 5000)
        expect(await storage.getHead("doc")).toEqual({
          headVersion: 1,
          root: ROOT,
          codecId: CODEC,
          version: 1,
          through: 0,
          lastIndex: 3,
          requiredVersion: 1,
          incarnation: INCARNATION,
        })
      })

      it("returns the bytes it was given, whatever they are", async () => {
        const storage = await setupDoc()
        const all = Uint8Array.from({ length: 256 }, (_, i) => i)
        const view = new Uint8Array(all.buffer, 10, 5)
        const large = Uint8Array.from({ length: 300_000 }, (_, i) => (i * 31) % 251)
        const entries = [bytes(), all, view, large]
        const appended = await storage.append("doc", by({ version: 1, entries, now: 1000 }))
        // the same objects: a client is not sent back the bytes it has just sent
        appendedBy(appended).forEach((entry, i) => {
          expect(entry.bytes).toBe(entries[i])
        })

        const read = entriesOf(await readLog(storage, "doc", 0, 10, ANY_BYTES))
        expect(read.length).toBe(4)
        read.forEach((entry, i) => {
          expect(entry.bytes).toBeInstanceOf(Uint8Array)
          expect(entry.bytes.length).toBe(entries[i].length)
          expect(Buffer.from(entry.bytes).equals(Buffer.from(entries[i]))).toBe(true)
        })
      })

      it("gives every entry its own index when appends run at once", async () => {
        const storage = await setupDoc()
        const results = await Promise.all(
          Array.from({ length: 20 }, (_, i) =>
            storage.append(
              "doc",
              by({
                version: 1,
                entries: [bytes(i, 0), bytes(i, 1), bytes(i, 2)],
                now: 1000,
              })
            )
          )
        )
        for (const [i, result] of results.entries()) {
          const first = appendedBy(result)[0].index
          expect(appendedBy(result).map((entry) => entry.index)).toMatchObject([
            first,
            first + 1,
            first + 2,
          ])
          // what was stored at those indexes is this batch, whole and in order
          expect(entriesOf(await readLog(storage, "doc", first - 1, 3, ANY_BYTES))).toMatchObject(
            [0, 1, 2].map((j) => ({ index: first + j, bytes: bytes(i, j) }))
          )
        }
        expect(indexesOf(await readLog(storage, "doc", 0, 100, ANY_BYTES))).toMatchObject(
          Array.from({ length: 60 }, (_, i) => i + 1)
        )
        expect((await storage.getHead("doc"))?.lastIndex).toBe(60)
      })
    })

    describe("read", () => {
      it("returns a gapless run from after + 1, up to the limit", async () => {
        const storage = await setupDoc()
        // more than 9, to catch indexes ordered as text
        await appendTo(storage, 12)
        expect(indexesOf(await readLog(storage, "doc", 0, 100, ANY_BYTES))).toMatchObject([
          1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
        ])
        expect(indexesOf(await readLog(storage, "doc", 0, 3, ANY_BYTES))).toMatchObject([1, 2, 3])
        expect(indexesOf(await readLog(storage, "doc", 3, 3, ANY_BYTES))).toMatchObject([4, 5, 6])
        expect(indexesOf(await readLog(storage, "doc", 8, 1, ANY_BYTES))).toMatchObject([9])
        expect(indexesOf(await readLog(storage, "doc", 10, 5, ANY_BYTES))).toMatchObject([11, 12])
        expect(
          indexesOf(await readLog(storage, "doc", 0, Number.MAX_SAFE_INTEGER, ANY_BYTES))
        ).toHaveLength(12)
        expect(entriesOf(await readLog(storage, "doc", 4, 1, ANY_BYTES))).toMatchObject([
          { index: 5, bytes: bytes(5) },
        ])
      })

      it("returns no entries at the tip, past it, or with a limit of 0", async () => {
        const storage = await setupDoc()
        await appendTo(storage, 3)
        expect(await readLog(storage, "doc", 3, 10, ANY_BYTES)).toEqual({
          entries: [],
          headVersion: 1,
        })
        expect(await readLog(storage, "doc", 50, 10, ANY_BYTES)).toEqual({
          entries: [],
          headVersion: 1,
        })
        expect(await readLog(storage, "doc", 0, 0, ANY_BYTES)).toEqual({
          entries: [],
          headVersion: 1,
        })
      })

      it("ends a run at the entry that fills the bytes asked for", async () => {
        const storage = await setupDoc()
        const sizes = [10, 10, 10, 50, 10]
        await storage.append(
          "doc",
          by({
            version: 1,
            entries: sizes.map((size) => new Uint8Array(size)),
            now: 1000,
          })
        )
        const run = async (after: number, limit: number, maxBytes: number) => {
          const result = await readLog(storage, "doc", after, limit, maxBytes)
          return "entries" in result ? result.entries.map((entry) => entry.index) : result
        }
        // the entry that reaches the bytes is the last one
        expect(await run(0, 10, 20)).toEqual([1, 2])
        expect(await run(0, 10, 21)).toEqual([1, 2, 3])
        // one at least, whatever its size
        expect(await run(3, 10, 1)).toEqual([4])
        expect(await run(0, 10, 0)).toEqual([1])
        // the end of the log, or the limit, ends it first
        expect(await run(0, 10, 90)).toEqual([1, 2, 3, 4, 5])
        expect(await run(4, 10, 1)).toEqual([5])
        expect(await run(0, 2, 20)).toEqual([1, 2])
      })

      it("reads from the head when the entry after the cursor is covered by it", async () => {
        const storage = await setupDoc()
        await appendTo(storage, 5)
        expect((await storage.commit("doc", commitArgs(1, 3))).ok).toBe(true)

        expect(await readLog(storage, "doc", 0, 10, ANY_BYTES)).toEqual({
          pruned: true,
          headVersion: 2,
        })
        expect(await readLog(storage, "doc", 2, 10, ANY_BYTES)).toEqual({
          pruned: true,
          headVersion: 2,
        })
        expect(indexesOf(await readLog(storage, "doc", 3, 10, ANY_BYTES))).toEqual([4, 5])
        expect(indexesOf(await readLog(storage, "doc", 4, 10, ANY_BYTES))).toEqual([5])
        expect(await readLog(storage, "doc", 5, 10, ANY_BYTES)).toEqual({
          entries: [],
          headVersion: 2,
        })
      })
    })

    describe("writers", () => {
      /** An append of the session `client`: its txs from `firstSeq`, `count` of them. */
      const write = (
        storage: StateSyncLogStoreStorage,
        client: string,
        firstSeq: number,
        count = 1,
        more: { baseIndex?: number; now?: number; generation?: string } = {}
      ) =>
        storage.append(
          "doc",
          by({
            version: 1,
            client,
            firstSeq,
            entries: Array.from({ length: count }, (_, i) => bytes(firstSeq + i)),
            now: 1000,
            ...more,
          })
        )
      /** What the document remembers of those sessions, and its swept index. */
      const known = async (storage: StateSyncLogStoreStorage, ...clients: string[]) => {
        const { log } = await storage.sync("doc", {
          version: 1,
          write: false,
          at: null,
          limit: 1,
          maxBytes: ANY_BYTES,
          maxBlobKeys: 0,
          clients,
        })
        if (log === null) throw new Error("expected a log")
        return { receipts: log.receipts, sweptIndex: log.sweptIndex }
      }
      const seqsOf = async (storage: StateSyncLogStoreStorage) =>
        entriesOf(await readLog(storage, "doc", 0, 100, ANY_BYTES)).map(
          (entry) => `${entry.client}:${entry.seq}`
        )

      it("takes again nothing of what it has of a session, and says what it has", async () => {
        const storage = await setupDoc()
        await write(storage, "a", 1, 3)
        // the same append again, as after an answer that was lost; and part of it
        expect(await write(storage, "a", 1, 3, { now: 5000 })).toEqual({
          sweptIndex: 0,
          entries: [],
          receipt: { seq: 3, index: 3 },
          headVersion: 1,
        })
        expect(await write(storage, "a", 2, 1)).toMatchObject({ entries: [] })
        expect(await storage.getHead("doc")).toMatchObject({ lastIndex: 3 })
        expect(await seqsOf(storage)).toEqual(["a:1", "a:2", "a:3"])
      })

      it("appends only what it does not have of an append it has part of", async () => {
        const storage = await setupDoc()
        await write(storage, "a", 1, 2)
        await write(storage, "b", 1)
        const entries = [bytes(2), bytes(3), bytes(4)]
        expect(
          await storage.append(
            "doc",
            by({ version: 1, client: "a", firstSeq: 2, entries, now: 1500 })
          )
        ).toEqual({
          sweptIndex: 0,
          entries: [
            { index: 4, client: "a", seq: 3, bytes: bytes(3) },
            { index: 5, client: "a", seq: 4, bytes: bytes(4) },
          ],
          receipt: { seq: 4, index: 5 },
          headVersion: 1,
        })
        expect(await seqsOf(storage)).toEqual(["a:1", "a:2", "b:1", "a:3", "a:4"])
      })

      it("refuses the txs of a session after one it does not have", async () => {
        const storage = await setupDoc()
        await write(storage, "a", 1, 2)
        expect(await write(storage, "a", 4, 2)).toEqual({
          entries: [],
          receipt: { seq: 2, index: 2 },
          sweptIndex: 0,
          headVersion: 1,
        })
        expect(await storage.getHead("doc")).toMatchObject({ lastIndex: 2 })
        expect(await known(storage, "a")).toEqual({
          receipts: [{ seq: 2, index: 2 }],
          sweptIndex: 0,
        })
        // the one that follows is taken
        expect(await write(storage, "a", 3)).toMatchObject({
          receipt: { seq: 3, index: 3 },
        })
      })

      it("lets a session it does not know start at any number", async () => {
        const storage = await setupDoc()
        expect(await write(storage, "a", 40, 2, { baseIndex: 0 })).toMatchObject({
          receipt: { seq: 41, index: 2 },
        })
        expect(await seqsOf(storage)).toEqual(["a:40", "a:41"])
        // from then on it is known: what comes before is in the log, as far as it can tell
        expect(await write(storage, "a", 1, 3)).toMatchObject({ entries: [] })
        expect(await write(storage, "a", 43)).toMatchObject({ entries: [], receipt: { seq: 41 } })
      })

      it("says what it has of the sessions it is asked about, in their order", async () => {
        const storage = await setupDoc()
        expect(await known(storage)).toEqual({ receipts: [], sweptIndex: 0 })
        await write(storage, "a", 1, 2)
        await write(storage, "b", 5)
        await write(storage, "a", 3)
        expect(await known(storage, "b", "nobody", "a", "b")).toEqual({
          receipts: [{ seq: 5, index: 3 }, null, { seq: 3, index: 4 }, { seq: 5, index: 3 }],
          sweptIndex: 0,
        })
        // a commit that prunes the log forgets none of them
        expect((await storage.commit("doc", commitArgs(1, 4))).ok).toBe(true)
        expect(await known(storage, "a", "b")).toEqual({
          receipts: [
            { seq: 3, index: 4 },
            { seq: 5, index: 3 },
          ],
          sweptIndex: 0,
        })
      })

      it("forgets at a commit the sessions that wrote last before the given time", async () => {
        const storage = await setupDoc()
        await write(storage, "early", 1, 1, { now: 2100 })
        await write(storage, "old", 1, 2, { now: 1000 })
        await write(storage, "older", 1, 1, { now: 900 })
        await write(storage, "recent", 1, 1, { now: 2200 })
        await write(storage, "back", 1, 1, { now: 1000 })
        await write(storage, "back", 2, 1, { now: 2200 })

        const forget = { ...commitArgs(1, 0), forgetWritersBefore: 2000 }
        expect((await storage.commit("doc", forget)).ok).toBe(true)
        // the highest index among the forgotten: the one of "older", written after "old"
        expect(await known(storage, "early", "old", "older", "recent", "back")).toEqual({
          receipts: [{ seq: 1, index: 1 }, null, null, { seq: 1, index: 5 }, { seq: 2, index: 7 }],
          sweptIndex: 4,
        })

        // whether the log has the txs of a session it does not know, written on a log that
        // ends before that index, it cannot tell
        const expired = { entries: [], receipt: null, sweptIndex: 4, headVersion: 2 }
        expect(await write(storage, "old", 3, 1, { baseIndex: 3 })).toEqual(expired)
        expect(await write(storage, "new", 1, 1, { baseIndex: 0 })).toEqual(expired)
        expect(await storage.getHead("doc")).toMatchObject({ lastIndex: 7 })
        expect(await known(storage, "old", "new")).toEqual({
          receipts: [null, null],
          sweptIndex: 4,
        })
        // written on a log that has it: they are not in the log
        expect(await write(storage, "new", 1, 1, { baseIndex: 4, now: 2500 })).toMatchObject({
          receipt: { seq: 1, index: 8 },
        })
        // and one it knows is never asked where it wrote
        expect(await write(storage, "recent", 2, 1, { baseIndex: 0, now: 2500 })).toMatchObject({
          receipt: { seq: 2, index: 9 },
        })

        // the swept index never goes back: "early" wrote before it
        const again = { ...commitArgs(2, 0), forgetWritersBefore: 2200 }
        expect((await storage.commit("doc", again)).ok).toBe(true)
        expect(await known(storage, "early", "back")).toEqual({
          receipts: [null, { seq: 2, index: 7 }],
          sweptIndex: 4,
        })
        const all = { ...commitArgs(3, 0), forgetWritersBefore: 9000 }
        expect((await storage.commit("doc", all)).ok).toBe(true)
        expect(await known(storage, "recent", "back", "new")).toEqual({
          receipts: [null, null, null],
          sweptIndex: 9,
        })
      })

      it("forgets none of them at a commit without a time to forget them before", async () => {
        const storage = await setupDoc()
        await write(storage, "old", 1, 2, { now: 1000 })
        await write(storage, "a", 1, 1, { now: 2000 })
        const keepAll = { ...commitArgs(1, 3), forgetWritersBefore: null }
        expect((await storage.commit("doc", keepAll)).ok).toBe(true)
        expect(await known(storage, "old", "a")).toEqual({
          receipts: [
            { seq: 2, index: 2 },
            { seq: 1, index: 3 },
          ],
          sweptIndex: 0,
        })
        // written on a log older than any write: still taken, as nothing was forgotten
        expect(await write(storage, "new", 1, 1, { baseIndex: 0 })).toMatchObject({
          receipt: { seq: 1, index: 4 },
        })
      })

      it("does not count as a write of a session an append that had nothing new", async () => {
        const storage = await setupDoc()
        await write(storage, "a", 1, 1, { now: 1000 })
        // sent again, as after an answer that was lost: nothing changes
        await write(storage, "a", 1, 1, { now: 5000 })
        const forget = { ...commitArgs(1, 0), forgetWritersBefore: 2000 }
        expect((await storage.commit("doc", forget)).ok).toBe(true)
        expect(await known(storage, "a")).toEqual({ receipts: [null], sweptIndex: 1 })
      })

      it("refuses a write for another generation, and writes nothing", async () => {
        const { storage } = await setup()
        await createDoc(storage, "doc")
        await write(storage, "a", 1)
        await putBlobs(storage, "doc", [{ key: "key", bytes: bytes(1) }], 1500)

        expect(await codeOf(write(storage, "a", 2, 1, { generation: "another" }))).toBe(
          "historyMismatch"
        )
        const stale = { ...commitArgs(1, 1), keep: ["key"], generation: "another" }
        expect(await codeOf(storage.commit("doc", stale))).toBe("historyMismatch")

        // the one the storage holds is the one that counts, when it is replaced too
        await storage.generation({ candidate: "replaced", replace: true })
        expect(await refusalOf(write(storage, "a", 2))).toEqual({
          code: "historyMismatch",
          history: { generation: "replaced", incarnation: INCARNATION },
        })
        expect(await codeOf(storage.commit("doc", { ...commitArgs(1, 1), keep: ["key"] }))).toBe(
          "historyMismatch"
        )
        expect(await storage.getHead("doc")).toMatchObject({
          headVersion: 1,
          through: 0,
          lastIndex: 1,
        })
        expect(await known(storage, "a")).toEqual({
          receipts: [{ seq: 1, index: 1 }],
          sweptIndex: 0,
        })
        // the blob was not made permanent
        await storage.deleteExpiredBlobs(1500)
        expect(await storage.getBlob("doc", "key")).toBeNull()

        expect(await write(storage, "a", 2, 1, { generation: "replaced" })).toMatchObject({
          receipt: { seq: 2, index: 2 },
        })
        const commit = { ...commitArgs(1, 2), generation: "replaced" }
        expect((await storage.commit("doc", commit)).ok).toBe(true)
      })

      it("leaves nothing of them behind for a document created again under that id", async () => {
        const storage = await setupDoc()
        await write(storage, "a", 1, 2)
        await write(storage, "b", 1)
        const forget = { ...commitArgs(1, 0), forgetWritersBefore: 9000 }
        expect((await storage.commit("doc", forget)).ok).toBe(true)
        await write(storage, "c", 1)
        expect(await known(storage, "c")).toEqual({
          receipts: [{ seq: 1, index: 4 }],
          sweptIndex: 3,
        })
        await storage.deleteDoc("doc")

        await createDoc(storage, "doc")
        expect(await known(storage, "a", "c")).toEqual({ receipts: [null, null], sweptIndex: 0 })
        expect(await write(storage, "c", 1, 1, { baseIndex: 0 })).toMatchObject({
          receipt: { seq: 1, index: 1 },
        })
      })

      it("keeps them when it is closed and opened again", async ({ skip }) => {
        const { storage, reopen } = await setup()
        if (!reopen) return skip()
        await createDoc(storage, "doc")
        await write(storage, "old", 1, 2, { now: 1000 })
        await write(storage, "a", 1, 2, { now: 2000 })
        const forget = { ...commitArgs(1, 0), forgetWritersBefore: 2000 }
        expect((await storage.commit("doc", forget)).ok).toBe(true)

        const reopened = await reopen()
        expect(await known(reopened, "old", "a")).toEqual({
          receipts: [null, { seq: 2, index: 4 }],
          sweptIndex: 2,
        })
        expect(await readLog(reopened, "doc", 2, 10, ANY_BYTES)).toEqual({
          entries: [
            { index: 3, client: "a", seq: 1, bytes: bytes(1) },
            { index: 4, client: "a", seq: 2, bytes: bytes(2) },
          ],
          headVersion: 2,
        })
        expect(await write(reopened, "a", 1, 2)).toMatchObject({ entries: [] })
        expect(await write(reopened, "old", 3, 1, { baseIndex: 1 })).toMatchObject({
          entries: [],
          receipt: null,
        })
      })
    })

    describe("sync", () => {
      type Ask = {
        version?: number
        write?: boolean
        /** Null for a client that has no head. */
        headVersion: number | null
        after?: number
        limit?: number
        maxBlobKeys?: number
        incarnation?: string
      }
      const ask = (
        storage: StateSyncLogStoreStorage,
        { headVersion, after = 0, incarnation = INCARNATION, ...args }: Ask
      ) =>
        storage.sync("doc", {
          version: 1,
          write: false,
          at: headVersion === null ? null : { incarnation, headVersion, after },
          limit: 10,
          maxBytes: ANY_BYTES,
          maxBlobKeys: 0,
          clients: [],
          ...args,
        })
      const seen = async (storage: StateSyncLogStoreStorage, args: Ask) => {
        const { log } = await ask(storage, args)
        if (log === null) throw new Error("expected a log")
        return {
          lastIndex: log.lastIndex,
          head: log.head === null ? null : log.head.headVersion,
          entriesAfter: log.entriesAfter,
          indexes: log.entries.map((entry) => entry.index),
        }
      }

      it("gives the head and the entries after it to a client that has nothing", async () => {
        const storage = await setupDoc()
        await appendTo(storage, 5)
        expect((await storage.commit("doc", commitArgs(1, 3))).ok).toBe(true)

        const answer = await ask(storage, { headVersion: null, after: 99 })
        expect(answer).toMatchObject({ requiredVersion: 1, raised: false })
        expect(answer.log!.head).toEqual(await headInfoOf(storage))
        expect(await seen(storage, { headVersion: null, after: 99 })).toEqual({
          lastIndex: 5,
          head: 2,
          entriesAfter: 3,
          indexes: [4, 5],
        })
      })

      it("gives keys of permanent blobs of the document, as many as it is asked for", async () => {
        const storage = await setupDoc()
        const keysOf = async (maxBlobKeys: number) =>
          (await ask(storage, { headVersion: null, maxBlobKeys })).log!.blobKeys
        await createDoc(storage, "other")
        // the same key in another document, where it is not permanent
        await putBlobs(storage, "other", [{ key: "a", bytes: bytes(1) }], 9000)
        for (const key of ["a", "b", "loose"]) {
          await putBlobs(storage, "doc", [{ key, bytes: bytes(1) }], 9000)
        }
        const keep = { ...commitArgs(1, 0), keep: ["a", "b"] }
        expect((await storage.commit("doc", keep)).ok).toBe(true)
        expect((await keysOf(10)).sort()).toEqual(["a", "b", ROOT])
        expect(new Set(await keysOf(2)).size).toBe(2)
        expect(await keysOf(0)).toEqual([])

        // the ones a commit drops are not of the head, though they are there for a while
        const drop = { ...commitArgs(2, 0), drop: ["a"], dropAt: 9000 }
        expect((await storage.commit("doc", drop)).ok).toBe(true)
        expect((await keysOf(10)).sort()).toEqual(["b", ROOT])
      })

      it("gives only the entries after the cursor to a client that has the head", async () => {
        const storage = await setupDoc()
        await appendTo(storage, 5)
        expect(await seen(storage, { headVersion: 1, after: 2 })).toEqual({
          lastIndex: 5,
          head: null,
          entriesAfter: 2,
          indexes: [3, 4, 5],
        })
        expect(await seen(storage, { headVersion: 1, after: 2, limit: 2 })).toEqual({
          lastIndex: 5,
          head: null,
          entriesAfter: 2,
          indexes: [3, 4],
        })
        expect(await seen(storage, { headVersion: 1, after: 5 })).toEqual({
          lastIndex: 5,
          head: null,
          entriesAfter: 5,
          indexes: [],
        })
      })

      it("gives the new head too, and the entries from where they can be read", async () => {
        const storage = await setupDoc()
        await appendTo(storage, 5)
        expect((await storage.commit("doc", commitArgs(1, 3))).ok).toBe(true)

        // the head covers no more than the client has: its entries go on from its cursor
        expect(await seen(storage, { headVersion: 1, after: 4 })).toEqual({
          lastIndex: 5,
          head: 2,
          entriesAfter: 4,
          indexes: [5],
        })
        expect(await seen(storage, { headVersion: 1, after: 3 })).toMatchObject({
          entriesAfter: 3,
          indexes: [4, 5],
        })
        // the entry after its cursor is gone: from the head, though it is the one it has
        expect(await seen(storage, { headVersion: 2, after: 1 })).toEqual({
          lastIndex: 5,
          head: 2,
          entriesAfter: 3,
          indexes: [4, 5],
        })
      })

      it("ends a run at the entry that fills the bytes asked for", async () => {
        const storage = await setupDoc()
        await storage.append(
          "doc",
          by({
            version: 1,
            entries: [10, 10, 10, 50, 10].map((size) => new Uint8Array(size)),
            now: 1000,
          })
        )
        const { log } = await storage.sync("doc", {
          version: 1,
          write: false,
          at: { incarnation: INCARNATION, headVersion: 1, after: 0 },
          limit: 10,
          maxBytes: 20,
          maxBlobKeys: 0,
          clients: [],
        })
        expect(log!.entries.map((entry) => entry.index)).toEqual([1, 2])
        expect(log!.lastIndex).toBe(5)
      })

      it("raises the version the document requires, and reads nothing for a lower one", async () => {
        const storage = await setupDoc()
        await appendTo(storage, 2)
        const raised = await ask(storage, { version: 3, write: true, headVersion: null })
        expect(raised).toMatchObject({ requiredVersion: 3, raised: true })
        expect(raised.log!.entries.map((entry) => entry.index)).toEqual([1, 2])
        expect((await storage.getHead("doc"))!.requiredVersion).toBe(3)

        expect(await ask(storage, { version: 3, write: true, headVersion: null })).toMatchObject({
          requiredVersion: 3,
          raised: false,
        })
        // whether it means to write or not
        for (const write of [true, false]) {
          expect(await ask(storage, { version: 2, write, headVersion: null })).toEqual({
            incarnation: INCARNATION,
            requiredVersion: 3,
            raised: false,
            log: null,
          })
        }
        expect((await storage.getHead("doc"))!.requiredVersion).toBe(3)
      })

      it("requires nothing for a client that only reads, which reads all the same", async () => {
        const storage = await setupDoc()
        await appendTo(storage, 2)
        const answer = await ask(storage, { version: 3, headVersion: null })
        expect(answer).toMatchObject({ requiredVersion: 1, raised: false })
        expect(answer.log!.head).toMatchObject({ version: 1, requiredVersion: 1 })
        expect(answer.log!.entries.map((entry) => entry.index)).toEqual([1, 2])
        expect((await storage.getHead("doc"))!.requiredVersion).toBe(1)
        // and the ones on the version it requires go on writing
        expect(appendedBy(await appendTo(storage, 1))[0].index).toBe(3)
      })

      it("fails with notFound on a document that does not exist", async () => {
        const { storage } = await setup()
        expect((await failureOf(ask(storage, { headVersion: null }))).code).toBe("notFound")
      })
    })

    describe("commit", () => {
      it("replaces the head when the expected version is the current one", async () => {
        const storage = await setupDoc()
        await appendTo(storage, 3, 1500)

        await putBlobs(storage, "doc", [{ key: "next root", bytes: bytes(7) }], 1500)
        const result = await storage.commit("doc", {
          ...commitArgs(1, 2),
          root: "next root",
          keep: ["next root"],
        })
        const head = {
          headVersion: 2,
          root: "next root",
          codecId: CODEC,
          version: 1,
          through: 2,
          lastIndex: 3,
          requiredVersion: 1,
        }
        expect(result).toEqual({ ok: true, head })
        expect(await storage.getHead("doc")).toMatchObject(head)

        // the entries it covers are gone, the rest stay, and new ones follow on
        expect(await readLog(storage, "doc", 1, 10, ANY_BYTES)).toMatchObject({
          pruned: true,
          headVersion: 2,
        })
        expect(await readLog(storage, "doc", 2, 10, ANY_BYTES)).toMatchObject({
          entries: [{ index: 3, bytes: bytes(3) }],
          headVersion: 2,
        })
        expect(
          await storage.append("doc", by({ version: 1, entries: [bytes(4)], now: 2500 }))
        ).toMatchObject({
          entries: [{ index: 4, bytes: bytes(4) }],
          headVersion: 2,
        })
      })

      it("can commit again through the same index, and through the tip", async () => {
        const storage = await setupDoc()
        expect(await storage.commit("doc", commitArgs(1, 0))).toMatchObject({
          ok: true,
          head: { headVersion: 2, through: 0, lastIndex: 0 },
        })
        await appendTo(storage, 2)
        expect(await storage.commit("doc", commitArgs(2, 2))).toMatchObject({
          ok: true,
          head: { headVersion: 3, through: 2, lastIndex: 2 },
        })
        expect(await storage.commit("doc", commitArgs(3, 2))).toMatchObject({
          ok: true,
          head: { headVersion: 4, through: 2, lastIndex: 2 },
        })
        expect(await readLog(storage, "doc", 2, 10, ANY_BYTES)).toEqual({
          entries: [],
          headVersion: 4,
        })
        expect(appendedBy(await appendTo(storage, 1))[0].index).toBe(3)
      })

      it("refuses a commit on another version, or through an index out of range", async () => {
        const storage = await setupDoc()
        await appendTo(storage, 4)
        await putBlobs(storage, "doc", [{ key: "blob", bytes: bytes(1) }], 2500)
        expect((await storage.commit("doc", commitArgs(1, 2))).ok).toBe(true)
        const head = await headInfoOf(storage)
        expect(head).toMatchObject({ headVersion: 2, through: 2, lastIndex: 4 })

        const refused = [
          commitArgs(1, 3),
          commitArgs(3, 3),
          commitArgs(0, 3),
          // behind the current head
          commitArgs(2, 1),
          // past the end of the log
          commitArgs(2, 5),
          // the version is checked before the blobs
          { ...commitArgs(1, 3), keep: ["missing"] },
        ]
        for (const args of refused) {
          const result = await storage.commit("doc", { ...args, keep: [...args.keep, "blob"] })
          expect(result).toEqual({ ok: false, head })
        }

        // nothing changed: same head, same log, and "blob" was not kept
        expect(await headInfoOf(storage)).toEqual(head)
        expect(indexesOf(await readLog(storage, "doc", 2, 10, ANY_BYTES))).toEqual([3, 4])
        await storage.deleteExpiredBlobs(2500)
        expect(await storage.getBlob("doc", "blob")).toBeNull()
      })

      it("lets only one of the commits on the same version win", async () => {
        const storage = await setupDoc()
        await appendTo(storage, 3)
        const roots = Array.from({ length: 8 }, (_, i) => `root ${i}`)
        for (const root of roots)
          await putBlobs(storage, "doc", [{ key: root, bytes: bytes(1) }], 1500)
        const results = await Promise.all(
          roots.map((root) => storage.commit("doc", { ...commitArgs(1, 3), root, keep: [root] }))
        )
        const winners = results.filter((result) => result.ok)
        expect(winners.length).toBe(1)
        const head = await headInfoOf(storage)
        expect(head).toEqual(winners[0].head)
        expect(head?.headVersion).toBe(2)
        for (const result of results) {
          if (!result.ok) expect(result.head.headVersion).toBeLessThanOrEqual(2)
        }
      })

      it("makes the blobs in keep permanent", async () => {
        const storage = await setupDoc()
        await putBlobs(storage, "doc", [{ key: "kept", bytes: bytes(1) }], 1500)
        await putBlobs(storage, "doc", [{ key: "loose", bytes: bytes(2) }], 1500)
        expect((await storage.commit("doc", { ...commitArgs(1, 0), keep: ["kept"] })).ok).toBe(true)

        await storage.deleteExpiredBlobs(1_000_000)
        expect(await storage.getBlob("doc", "kept")).toEqual(bytes(1))
        expect(await storage.getBlob("doc", "loose")).toBeNull()
      })

      it("renews the blobs it is touched for that are not permanent, and says which are missing", async () => {
        const storage = await setupDoc()
        await putBlobs(storage, "doc", [{ key: "kept", bytes: bytes(1) }], 1500)
        expect((await storage.commit("doc", { ...commitArgs(1, 0), keep: ["kept"] })).ok).toBe(true)
        await putBlobs(storage, "doc", [{ key: "renewed", bytes: bytes(2) }], 1500)
        await putBlobs(storage, "doc", [{ key: "left", bytes: bytes(3) }], 1500)

        expect(
          await touchBlobs(storage, "doc", ["gone", "kept", "renewed", "other"], 3000)
        ).toEqual(["gone", "other"])
        await storage.deleteExpiredBlobs(2000)
        expect(await storage.getBlob("doc", "left")).toBeNull()
        expect(await storage.getBlob("doc", "renewed")).toEqual(bytes(2))
        await storage.deleteExpiredBlobs(3000)
        expect(await storage.getBlob("doc", "renewed")).toBeNull()
        // a permanent one stays so
        await storage.deleteExpiredBlobs(1_000_000)
        expect(await storage.getBlob("doc", "kept")).toEqual(bytes(1))
        // and nothing is renewed of another document
        expect(await codeOf(touchBlobs(storage, "other doc", ["kept"], 9000))).toBe("notFound")
      })

      it("leaves the blobs in drop expiring at dropAt", async () => {
        const storage = await setupDoc()
        await putBlobs(storage, "doc", [{ key: "a", bytes: bytes(1) }], 1500)
        await putBlobs(storage, "doc", [{ key: "b", bytes: bytes(2) }], 1500)
        expect((await storage.commit("doc", { ...commitArgs(1, 0), keep: ["a", "b"] })).ok).toBe(
          true
        )
        // a key that does not exist is not an error
        const drop = { ...commitArgs(2, 0), keep: ["b"], drop: ["a", "never put"], dropAt: 3000 }
        expect((await storage.commit("doc", drop)).ok).toBe(true)

        await storage.deleteExpiredBlobs(2999)
        expect(await storage.getBlob("doc", "a")).toEqual(bytes(1))
        await storage.deleteExpiredBlobs(3000)
        expect(await storage.getBlob("doc", "a")).toBeNull()
        expect(await storage.getBlob("doc", "b")).toEqual(bytes(2))
        expect(await storage.getBlob("doc", "never put")).toBeNull()
      })

      it("lets keep win over drop, in the same commit and in a later one", async () => {
        const storage = await setupDoc()
        await putBlobs(storage, "doc", [{ key: "both", bytes: bytes(1) }], 1500)
        await putBlobs(storage, "doc", [{ key: "back", bytes: bytes(2) }], 1500)
        const first = { ...commitArgs(1, 0), keep: ["both", "back"], drop: ["both"] }
        expect((await storage.commit("doc", first)).ok).toBe(true)

        // dropped, and kept again before it expires
        const second = { ...commitArgs(2, 0), keep: ["both"], drop: ["back"], dropAt: 3000 }
        expect((await storage.commit("doc", second)).ok).toBe(true)
        expect((await storage.commit("doc", { ...commitArgs(3, 0), keep: ["back"] })).ok).toBe(true)

        await storage.deleteExpiredBlobs(1_000_000)
        expect(await storage.getBlob("doc", "both")).toEqual(bytes(1))
        expect(await storage.getBlob("doc", "back")).toEqual(bytes(2))
      })

      it("refuses a commit that keeps a missing blob and changes nothing", async () => {
        const storage = await setupDoc()
        await appendTo(storage, 2)
        await putBlobs(storage, "doc", [{ key: "there", bytes: bytes(1) }], 2500)
        await putBlobs(storage, "doc", [{ key: "permanent", bytes: bytes(2) }], 2500)
        expect((await storage.commit("doc", { ...commitArgs(1, 0), keep: ["permanent"] })).ok).toBe(
          true
        )
        const head = await storage.getHead("doc")

        const failure = await failureOf(
          storage.commit("doc", {
            ...commitArgs(2, 2),
            keep: ["there", "missing"],
            drop: ["permanent"],
            dropAt: 2500,
          })
        )
        expect(failure).toEqual({ code: "missingBlob", message: "missing" })

        expect(await storage.getHead("doc")).toEqual(head)
        expect(indexesOf(await readLog(storage, "doc", 0, 10, ANY_BYTES))).toEqual([1, 2])
        // "there" was not made permanent and "permanent" was not dropped
        await storage.deleteExpiredBlobs(2500)
        expect(await storage.getBlob("doc", "there")).toBeNull()
        expect(await storage.getBlob("doc", "permanent")).toEqual(bytes(2))

        // a blob that expired and was deleted is missing too, until it is put again
        expect(await codeOf(storage.commit("doc", { ...commitArgs(2, 2), keep: ["there"] }))).toBe(
          "missingBlob"
        )
        await putBlobs(storage, "doc", [{ key: "there", bytes: bytes(1) }], 9000)
        expect((await storage.commit("doc", { ...commitArgs(2, 2), keep: ["there"] })).ok).toBe(
          true
        )
      })

      it("refuses a commit whose head does not hang from a permanent blob", async () => {
        const storage = await setupDoc()
        await appendTo(storage, 2)
        await putBlobs(storage, "doc", [{ key: "there", bytes: bytes(1) }], 2500)
        await putBlobs(storage, "doc", [{ key: "loose root", bytes: bytes(2) }], 2500)
        const head = await storage.getHead("doc")

        for (const root of ["missing root", "loose root"]) {
          const commit = { ...commitArgs(1, 2), root, keep: ["there"], drop: [ROOT], dropAt: 2500 }
          expect(await failureOf(storage.commit("doc", commit))).toEqual({
            code: "missingBlob",
            message: root,
          })
        }
        expect(await storage.getHead("doc")).toEqual(head)
        expect(indexesOf(await readLog(storage, "doc", 0, 10, ANY_BYTES))).toEqual([1, 2])
        // "there" was not made permanent, and the root of the head there is was not dropped
        await storage.deleteExpiredBlobs(2500)
        expect(await storage.getBlob("doc", "there")).toBeNull()
        expect(await storage.getBlob("doc", ROOT)).toEqual(bytes(255))

        // kept by the commit that hangs its head from it, it is permanent
        await putBlobs(storage, "doc", [{ key: "loose root", bytes: bytes(2) }], 9000)
        const kept = { ...commitArgs(1, 2), root: "loose root", keep: ["loose root"], drop: [ROOT] }
        expect(await storage.commit("doc", kept)).toMatchObject({
          ok: true,
          head: { root: "loose root" },
        })
        await storage.deleteExpiredBlobs(1_000_000)
        expect(await storage.getBlob("doc", "loose root")).toEqual(bytes(2))
        expect(await storage.getBlob("doc", ROOT)).toBeNull()
        // and one left to expire is no longer a root to go back to
        await putBlobs(storage, "doc", [{ key: ROOT, bytes: bytes(255) }], 2_000_000)
        expect(await codeOf(storage.commit("doc", commitArgs(2, 2)))).toBe("missingBlob")
      })
    })

    describe("upgrades", () => {
      /** A document of version 1 with two entries, which a client of version 2 has opened. */
      async function setupUpgrading(): Promise<StateSyncLogStoreStorage> {
        const storage = await setupDoc()
        await appendTo(storage, 2)
        expect(await storage.setRequiredVersion("doc", 2)).toEqual({
          changed: true,
          incarnation: INCARNATION,
        })
        return storage
      }
      const write = (storage: StateSyncLogStoreStorage, version: number) =>
        storage.append("doc", by({ version, client: "upgrader", entries: [bytes(9)], now: 1500 }))

      it("takes no entries while it requires a version newer than its head", async () => {
        const storage = await setupUpgrading()
        expect(await storage.getHead("doc")).toMatchObject({ version: 1, requiredVersion: 2 })

        // neither from the version it requires nor from the one its head is of
        expect(await codeOf(write(storage, 2))).toBe("unavailable")
        expect(await codeOf(write(storage, 1))).toBe("versionRequired")
        expect(await storage.getHead("doc")).toMatchObject({ lastIndex: 2 })
        expect(indexesOf(await readLog(storage, "doc", 0, 10, ANY_BYTES))).toEqual([1, 2])
        // and nothing is remembered of who tried
        const { log } = await storage.sync("doc", {
          version: 2,
          write: true,
          at: null,
          limit: 10,
          maxBytes: ANY_BYTES,
          maxBlobKeys: 0,
          clients: ["upgrader"],
        })
        expect(log).toMatchObject({ lastIndex: 2, receipts: [null] })
      })

      it("is closed too by the client that raises what it requires as it opens it", async () => {
        const storage = await setupDoc()
        const opened = await storage.sync("doc", {
          version: 2,
          write: true,
          at: null,
          limit: 10,
          maxBytes: ANY_BYTES,
          maxBlobKeys: 0,
          clients: [],
        })
        expect(opened).toMatchObject({ requiredVersion: 2, raised: true })
        expect(opened.log!.head).toMatchObject({ version: 1, requiredVersion: 2 })
        expect(await codeOf(write(storage, 2))).toBe("unavailable")
      })

      it("takes only the commit that covers its whole log, which upgrades it", async () => {
        const storage = await setupUpgrading()
        await putBlobs(storage, "doc", [{ key: "blob", bytes: bytes(1) }], 2500)
        const before = await headInfoOf(storage)

        // through less than all of it: nothing changes, as for a commit on another head
        for (const through of [0, 1]) {
          const part = { ...commitArgs(1, through), version: 2, keep: ["blob"] }
          expect(await storage.commit("doc", part)).toEqual({ ok: false, head: before })
        }
        expect(indexesOf(await readLog(storage, "doc", 0, 10, ANY_BYTES))).toEqual([1, 2])
        expect(await codeOf(write(storage, 2))).toBe("unavailable")
        // the code that no longer writes does not commit either
        expect(await codeOf(storage.commit("doc", commitArgs(1, 2)))).toBe("versionRequired")

        const upgrade = await storage.commit("doc", { ...commitArgs(1, 2), version: 2 })
        expect(upgrade).toMatchObject({
          ok: true,
          head: { headVersion: 2, version: 2, through: 2, lastIndex: 2, requiredVersion: 2 },
        })
        expect(await headInfoOf(storage)).toEqual(upgrade.head)
        // "blob" was kept by none of them
        await storage.deleteExpiredBlobs(2500)
        expect(await storage.getBlob("doc", "blob")).toBeNull()

        // the log is open again, to the version of its head, and commits are as ever
        expect(await write(storage, 2)).toMatchObject({ receipt: { seq: 1, index: 3 } })
        await storage.append("doc", by({ version: 2, entries: [bytes(8)], now: 1500 }))
        expect(await storage.commit("doc", { ...commitArgs(2, 3), version: 2 })).toMatchObject({
          ok: true,
          head: { headVersion: 3, version: 2, through: 3, lastIndex: 4 },
        })
      })

      it("is upgraded by one commit when its log is empty", async () => {
        const storage = await setupDoc()
        await storage.setRequiredVersion("doc", 3)
        expect(await storage.commit("doc", { ...commitArgs(1, 0), version: 3 })).toMatchObject({
          ok: true,
          head: { headVersion: 2, version: 3, through: 0, lastIndex: 0, requiredVersion: 3 },
        })
      })

      it("lets only one of the commits that upgrade it win", async () => {
        const storage = await setupUpgrading()
        const results = await Promise.all(
          Array.from({ length: 4 }, () =>
            storage.commit("doc", { ...commitArgs(1, 2), version: 2 })
          )
        )
        expect(results.filter((result) => result.ok).length).toBe(1)
        for (const result of results) {
          expect(result.head).toMatchObject({ headVersion: 2, version: 2, through: 2 })
        }
      })

      it("goes back to the version of its head when what it requires is taken back", async () => {
        const storage = await setupUpgrading()
        expect(await storage.setRequiredVersion("doc", 1)).toEqual({
          changed: true,
          incarnation: INCARNATION,
        })
        expect(await codeOf(write(storage, 2))).toBe("unavailable")
        expect(await write(storage, 1)).toMatchObject({ receipt: { index: 3 } })
        expect(await storage.commit("doc", commitArgs(1, 1))).toMatchObject({
          ok: true,
          head: { version: 1, through: 1, lastIndex: 3 },
        })
      })

      it("keeps what it requires and the code of its head when it is opened again", async ({
        skip,
      }) => {
        const { storage, reopen } = await setup()
        if (!reopen) return skip()
        await createDoc(storage, "doc")
        await appendTo(storage, 1)
        await storage.setRequiredVersion("doc", 2)
        const upgrading = await reopen()
        expect(await upgrading.getHead("doc")).toMatchObject({ version: 1, requiredVersion: 2 })
        expect(await codeOf(write(upgrading, 2))).toBe("unavailable")
        expect((await upgrading.commit("doc", { ...commitArgs(1, 1), version: 2 })).ok).toBe(true)
        const upgraded = await reopen()
        expect(await upgraded.getHead("doc")).toMatchObject({ version: 2, requiredVersion: 2 })
        expect(await write(upgraded, 2)).toMatchObject({ entries: [{ seq: 1 }] })
      })
    })

    describe("blobs", () => {
      it("stores a blob and returns null for one it does not have", async () => {
        const storage = await setupDoc()
        expect(await storage.getBlob("doc", "key")).toBeNull()
        const large = Uint8Array.from({ length: 100_000 }, (_, i) => (i * 7) % 256)
        const view = new Uint8Array(large.buffer, 100, 4)
        await putBlobs(storage, "doc", [{ key: "key", bytes: bytes(1, 2, 3) }], 2000)
        await putBlobs(storage, "doc", [{ key: "empty", bytes: bytes() }], 2000)
        await putBlobs(storage, "doc", [{ key: "large", bytes: large }], 2000)
        await putBlobs(storage, "doc", [{ key: "view", bytes: view }], 2000)

        expect(await storage.getBlob("doc", "key")).toEqual(bytes(1, 2, 3))
        expect(await storage.getBlob("doc", "empty")).toEqual(bytes())
        expect(await storage.getBlob("doc", "view")).toEqual(large.slice(100, 104))
        const stored = await storage.getBlob("doc", "large")
        expect(stored).toBeInstanceOf(Uint8Array)
        expect(Buffer.from(stored!).equals(Buffer.from(large))).toBe(true)
        expect(await storage.getBlob("doc", "KEY")).toBeNull()
      })

      it("never overwrites a blob", async () => {
        const storage = await setupDoc()
        await putBlobs(storage, "doc", [{ key: "key", bytes: bytes(1) }], 2000)
        await putBlobs(storage, "doc", [{ key: "key", bytes: bytes(2, 2) }], 2000)
        expect(await storage.getBlob("doc", "key")).toEqual(bytes(1))

        expect((await storage.commit("doc", { ...commitArgs(1, 0), keep: ["key"] })).ok).toBe(true)
        await putBlobs(storage, "doc", [{ key: "key", bytes: bytes(3, 3, 3) }], 2000)
        expect(await storage.getBlob("doc", "key")).toEqual(bytes(1))
      })

      it("renews the expiry of a blob that is put again", async () => {
        const storage = await setupDoc()
        await putBlobs(storage, "doc", [{ key: "key", bytes: bytes(1) }], 2000)
        await putBlobs(storage, "doc", [{ key: "key", bytes: bytes(1) }], 4000)
        await storage.deleteExpiredBlobs(3999)
        expect(await storage.getBlob("doc", "key")).toEqual(bytes(1))
        await storage.deleteExpiredBlobs(4000)
        expect(await storage.getBlob("doc", "key")).toBeNull()

        // once deleted, a put stores it anew
        await putBlobs(storage, "doc", [{ key: "key", bytes: bytes(5) }], 6000)
        expect(await storage.getBlob("doc", "key")).toEqual(bytes(5))
      })

      it("sweeps the expired blobs of every document", async () => {
        const storage = await setupDoc()
        await createDoc(storage, "other")
        await putBlobs(storage, "doc", [{ key: "old", bytes: bytes(1) }], 2000)
        await putBlobs(storage, "doc", [{ key: "new", bytes: bytes(2) }], 9000)
        await putBlobs(storage, "other", [{ key: "old", bytes: bytes(3) }], 2000)
        await putBlobs(storage, "other", [{ key: "new", bytes: bytes(5) }], 9000)

        await storage.deleteExpiredBlobs(2000)
        expect(await storage.getBlob("doc", "old")).toBeNull()
        expect(await storage.getBlob("other", "old")).toBeNull()
        expect(await storage.getBlob("doc", "new")).toEqual(bytes(2))
        expect(await storage.getBlob("other", "new")).toEqual(bytes(5))
      })

      it("renews the expiry of a dropped blob that is put again", async () => {
        const storage = await setupDoc()
        await putBlobs(storage, "doc", [{ key: "key", bytes: bytes(1) }], 1500)
        expect((await storage.commit("doc", { ...commitArgs(1, 0), keep: ["key"] })).ok).toBe(true)
        const drop = { ...commitArgs(2, 0), drop: ["key"], dropAt: 3000 }
        expect((await storage.commit("doc", drop)).ok).toBe(true)

        await putBlobs(storage, "doc", [{ key: "key", bytes: bytes(8) }], 5000)
        await storage.deleteExpiredBlobs(4999)
        expect(await storage.getBlob("doc", "key")).toEqual(bytes(1))
        await storage.deleteExpiredBlobs(5000)
        expect(await storage.getBlob("doc", "key")).toBeNull()
      })

      it("leaves a permanent blob permanent when it is put again", async () => {
        const storage = await setupDoc()
        await putBlobs(storage, "doc", [{ key: "key", bytes: bytes(1) }], 1500)
        expect((await storage.commit("doc", { ...commitArgs(1, 0), keep: ["key"] })).ok).toBe(true)
        await putBlobs(storage, "doc", [{ key: "key", bytes: bytes(1) }], 1600)
        await storage.deleteExpiredBlobs(1_000_000)
        expect(await storage.getBlob("doc", "key")).toEqual(bytes(1))
      })

      it("deletes the blobs that expire at or before the given time", async () => {
        const storage = await setupDoc()
        await putBlobs(storage, "doc", [{ key: "early", bytes: bytes(1) }], 1000)
        await putBlobs(storage, "doc", [{ key: "exact", bytes: bytes(2) }], 2000)
        await putBlobs(storage, "doc", [{ key: "late", bytes: bytes(3) }], 2001)
        await putBlobs(storage, "doc", [{ key: "permanent", bytes: bytes(4) }], 1000)
        expect((await storage.commit("doc", { ...commitArgs(1, 0), keep: ["permanent"] })).ok).toBe(
          true
        )

        await storage.deleteExpiredBlobs(999)
        expect(await storage.getBlob("doc", "early")).toEqual(bytes(1))

        await storage.deleteExpiredBlobs(2000)
        expect(await storage.getBlob("doc", "early")).toBeNull()
        expect(await storage.getBlob("doc", "exact")).toBeNull()
        expect(await storage.getBlob("doc", "late")).toEqual(bytes(3))
        expect(await storage.getBlob("doc", "permanent")).toEqual(bytes(4))

        // again, with nothing to delete
        await storage.deleteExpiredBlobs(2000)
        expect(await storage.getBlob("doc", "late")).toEqual(bytes(3))
      })

      it("keeps once a blob given twice to createDoc", async () => {
        const { storage } = await setup()
        const a = { key: "a", bytes: bytes(1) }
        await createDoc(storage, "doc", { blobs: [a, { key: "b", bytes: bytes(2) }, a] })
        await storage.deleteExpiredBlobs(1_000_000)
        expect(await storage.getBlob("doc", "a")).toEqual(bytes(1))
        expect(await storage.getBlob("doc", "b")).toEqual(bytes(2))
      })
    })

    describe("deleteDoc", () => {
      it("deletes the head, the log and the blobs", async () => {
        const storage = await setupDoc()
        await putBlobs(storage, "doc", [{ key: "kept", bytes: bytes(1) }], 1500)
        await putBlobs(storage, "doc", [{ key: "loose", bytes: bytes(2) }], 9000)
        await appendTo(storage, 3)
        expect((await storage.commit("doc", { ...commitArgs(1, 1), keep: ["kept"] })).ok).toBe(true)

        await storage.deleteDoc("doc")

        expect(await storage.getHead("doc")).toBeNull()
        expect(await storage.getBlob("doc", "kept")).toBeNull()
        expect(await storage.getBlob("doc", "loose")).toBeNull()
        expect(
          await codeOf(storage.append("doc", by({ version: 1, entries: [bytes(1)], now: 3000 })))
        ).toBe("notFound")
        expect(await codeOf(readLog(storage, "doc", 0, 10, ANY_BYTES))).toBe("notFound")
        expect(await codeOf(readLog(storage, "doc", 1, 10, ANY_BYTES))).toBe("notFound")
        expect(await codeOf(storage.commit("doc", commitArgs(2, 3)))).toBe("notFound")
        expect(await codeOf(storage.deleteDoc("doc"))).toBe("notFound")
      })

      it("leaves nothing behind for a document created again under that id", async () => {
        const storage = await setupDoc()
        await putBlobs(storage, "doc", [{ key: "kept", bytes: bytes(1) }], 1500)
        await appendTo(storage, 3, 8000)
        expect((await storage.commit("doc", { ...commitArgs(1, 1), keep: ["kept"] })).ok).toBe(true)
        await storage.deleteDoc("doc")

        await createDoc(storage, "doc", { incarnation: "another" })
        expect(await storage.getBlob("doc", "kept")).toBeNull()
        expect(await storage.getHead("doc")).toMatchObject({
          headVersion: 1,
          root: ROOT,
          version: 1,
          through: 0,
          lastIndex: 0,
          requiredVersion: 1,
        })
        expect(await readLog(storage, "doc", 0, 10, ANY_BYTES)).toMatchObject({
          entries: [],
          headVersion: 1,
        })
        expect(
          await storage.append(
            "doc",
            by({ incarnation: "another", version: 1, entries: [bytes(6)], now: 600 })
          )
        ).toMatchObject({
          entries: [{ index: 1, bytes: bytes(6) }],
          headVersion: 1,
        })
      })
    })

    describe("isolation between documents", () => {
      // ids where one is the start of another, and one that is not plain text
      const ids = ["a", "ab", "a/b", "a\u0000", "b", ""]

      async function setupDocs(): Promise<StateSyncLogStoreStorage> {
        const { storage } = await setup()
        for (const [i, docId] of ids.entries()) {
          await createDoc(storage, docId, { blobs: [{ key: "shared key", bytes: bytes(i) }] })
          await putBlobs(storage, docId, [{ key: "loose", bytes: bytes(100 + i) }], 1500 + i)
          await appendTo(storage, i + 1, 1000, docId)
        }
        return storage
      }

      it("keeps the head, the log and the blobs of each document apart", async () => {
        const storage = await setupDocs()
        for (const [i, docId] of ids.entries()) {
          expect(await storage.getHead(docId)).toMatchObject({
            version: 1,
            root: ROOT,
            through: 0,
            lastIndex: i + 1,
            requiredVersion: 1,
          })
          expect(indexesOf(await readLog(storage, docId, 0, 100, ANY_BYTES))).toMatchObject(
            Array.from({ length: i + 1 }, (_, j) => j + 1)
          )
          expect(await storage.getBlob(docId, "shared key")).toMatchObject(bytes(i))
        }
        expect(await storage.getHead("a/")).toBeNull()
        expect(await storage.getBlob("a/", "shared key")).toBeNull()
      })

      it("commits, expires and deletes one document without touching the others", async () => {
        const storage = await setupDocs()
        // "ab" has 2 entries
        const commit = { ...commitArgs(1, 2), drop: ["shared key"], dropAt: 1500 }
        expect((await storage.commit("ab", commit)).ok).toBe(true)
        // the time at which the loose blob of "ab" expires: those of the later ones do not yet
        await storage.deleteExpiredBlobs(1501)
        expect(await storage.getBlob("ab", "shared key")).toBeNull()
        expect(await storage.getBlob("ab", "loose")).toBeNull()
        expect(await readLog(storage, "ab", 0, 10, ANY_BYTES)).toMatchObject({
          pruned: true,
          headVersion: 2,
        })

        await storage.deleteDoc("a")
        expect(await storage.getHead("a")).toBeNull()
        expect(await storage.getBlob("a", "shared key")).toBeNull()

        for (const [i, docId] of ids.entries()) {
          if (docId === "a" || docId === "ab") continue
          expect(await storage.getHead(docId)).toMatchObject({ headVersion: 1, lastIndex: i + 1 })
          expect(indexesOf(await readLog(storage, docId, 0, 100, ANY_BYTES)).length).toBe(i + 1)
          expect(await storage.getBlob(docId, "shared key")).toMatchObject(bytes(i))
          expect(await storage.getBlob(docId, "loose")).toMatchObject(bytes(100 + i))
        }
        expect(await storage.getHead("ab")).toMatchObject({
          headVersion: 2,
          through: 2,
          lastIndex: 2,
        })
      })
    })

    describe("generation", () => {
      it("stores the first candidate and gives it back from then on", async () => {
        const { storage } = await setup(null)
        expect(await storage.generation({ candidate: "first", replace: false })).toBe("first")
        expect(await storage.generation({ candidate: "second", replace: false })).toBe("first")
      })

      it("replaces the one stored when asked to", async () => {
        const { storage } = await setup(null)
        await storage.generation({ candidate: "first", replace: false })
        expect(await storage.generation({ candidate: "second", replace: true })).toBe("second")
        expect(await storage.generation({ candidate: "third", replace: false })).toBe("second")
        // also when there was none
        const fresh = (await setup(null)).storage
        expect(await fresh.generation({ candidate: "only", replace: true })).toBe("only")
      })

      it("gives the same one to all that ask at once", async () => {
        const { storage } = await setup(null)
        const answers = await Promise.all(
          ["a", "b", "c", "d"].map((candidate) => storage.generation({ candidate, replace: false }))
        )
        expect(new Set(answers).size).toBe(1)
        expect(["a", "b", "c", "d"]).toContain(answers[0])
      })

      it("does not change with what happens to the documents", async () => {
        const { storage } = await setup()
        await createDoc(storage, "doc")
        await appendTo(storage, 2, 2000)
        await storage.deleteDoc("doc")
        expect(await storage.generation({ candidate: "second", replace: false })).toBe(GENERATION)
      })

      it("is kept when the storage is closed and opened again", async ({ skip }) => {
        const { storage, reopen } = await setup(null)
        if (!reopen) return skip()
        await storage.generation({ candidate: "first", replace: false })
        await storage.generation({ candidate: "second", replace: true })
        const reopened = await reopen()
        expect(await reopened.generation({ candidate: "third", replace: false })).toBe("second")
      })
    })

    describe("persistence", () => {
      it("keeps everything when it is closed and opened again", async ({ skip }) => {
        const { storage, reopen } = await setup()
        if (!reopen) return skip()

        const kept = { key: "kept", bytes: bytes(1) }
        await createDoc(storage, "doc", { blobs: [kept, { key: "dropped", bytes: bytes(2) }] })
        await putBlobs(storage, "doc", [{ key: "loose", bytes: bytes(3) }], 4000)
        await appendTo(storage, 5, 5000)
        const commit = { ...commitArgs(1, 3), keep: ["kept"], drop: ["dropped"], dropAt: 6000 }
        const committed = await storage.commit("doc", commit)
        expect(committed.ok).toBe(true)
        await createDoc(storage, "other", { root: "other root", version: 2 })
        await createDoc(storage, "deleted")
        await storage.deleteDoc("deleted")

        const reopened = await reopen()

        expect(await reopened.getHead("doc")).toMatchObject(committed.head)
        expect(await reopened.getHead("doc")).toMatchObject({
          headVersion: 2,
          through: 3,
          lastIndex: 5,
          requiredVersion: 1,
        })
        expect(await reopened.getHead("other")).toMatchObject({
          headVersion: 1,
          root: "other root",
          codecId: CODEC,
          version: 2,
          requiredVersion: 2,
        })
        expect(await reopened.getHead("deleted")).toBeNull()
        expect(await readLog(reopened, "doc", 2, 10, ANY_BYTES)).toMatchObject({
          pruned: true,
          headVersion: 2,
        })
        expect(await readLog(reopened, "doc", 3, 10, ANY_BYTES)).toMatchObject({
          entries: [
            { index: 4, bytes: bytes(4) },
            { index: 5, bytes: bytes(5) },
          ],
          headVersion: 2,
        })
        expect(await codeOf(createDoc(reopened, "doc"))).toBe("alreadyExists")

        // indexes go on from where they were
        expect(
          await reopened.append("doc", by({ version: 1, entries: [bytes(6)], now: 1000 }))
        ).toMatchObject({
          entries: [{ index: 6, bytes: bytes(6) }],
          headVersion: 2,
        })

        // and so do the expiries of the blobs
        expect(await reopened.getBlob("doc", "kept")).toMatchObject(bytes(1))
        expect(await reopened.getBlob("doc", "dropped")).toMatchObject(bytes(2))
        expect(await reopened.getBlob("doc", "loose")).toMatchObject(bytes(3))
        await reopened.deleteExpiredBlobs(4000)
        expect(await reopened.getBlob("doc", "loose")).toBeNull()
        expect(await reopened.getBlob("doc", "dropped")).toMatchObject(bytes(2))
        await reopened.deleteExpiredBlobs(1_000_000)
        expect(await reopened.getBlob("doc", "dropped")).toBeNull()
        expect(await reopened.getBlob("doc", "kept")).toMatchObject(bytes(1))

        expect((await reopened.commit("doc", commitArgs(1, 6))).ok).toBe(false)
        expect(await reopened.commit("doc", commitArgs(2, 6))).toMatchObject({
          ok: true,
          head: { headVersion: 3, through: 6, lastIndex: 6 },
        })
      })
    })
  })
}
