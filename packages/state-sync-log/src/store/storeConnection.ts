import {
  MAX_BLOB_BATCH,
  MAX_BLOB_BATCH_BYTES,
  MAX_TOUCH_KEYS,
  type StateSyncLogBlobKey,
  type StateSyncLogConnection,
  type StateSyncLogEntry,
  withoutDefaults,
} from "../contracts/connection"
import { StateSyncLogError } from "../contracts/error"
import { utf8Encoder } from "../encoding/utf8"
import type { StateSyncLogStore } from "./StateSyncLogStore"
import type {
  StateSyncLogStorageAppendResult,
  StateSyncLogStoreStorage,
} from "./StateSyncLogStoreStorage"
import {
  checkHistoryId,
  isAppendArgs,
  isCommitArgs,
  isKeys,
  isPutBlobsArgs,
  isSyncArgs,
  isTouchBlobsArgs,
  MAX_APPEND_ENTRIES,
  MAX_HEAD_KEYS,
  MAX_READ_BYTES,
  MAX_READ_ENTRIES,
  MIN_MAX_BLOB_BYTES,
} from "./storeValidation"

/**
 * The first of `keys` that do not make an answer with `entries` longer than one of `getBlobs`: the
 * load waits for it before it asks for any chunk, and finds the rest from the root.
 */
function keysWithRoom(
  keys: StateSyncLogBlobKey[],
  entries: readonly StateSyncLogEntry[]
): StateSyncLogBlobKey[] {
  let room = MAX_BLOB_BATCH_BYTES - entries.reduce((sum, entry) => sum + entry.bytes.length, 0)
  // as they travel, with a comma: a key may be any text, and not a hash as the ones of this library
  const end = keys.findIndex((key) => {
    room -= utf8Encoder.encode(JSON.stringify(key)).length + 1
    return room < 0
  })
  return end < 0 ? keys : keys.slice(0, end)
}

/** How many blobs are read from storage in parallel per batch. */
const BLOB_READS_AT_ONCE = 32

/**
 * The blobs under the first of `keys`, in their order: stops at `MAX_BLOB_BATCH` of them or
 * once they add up to `MAX_BLOB_BATCH_BYTES`, so that an answer is never much more than that.
 */
export async function readBlobs(
  storage: StateSyncLogStoreStorage,
  docId: string,
  keys: readonly StateSyncLogBlobKey[]
): Promise<(Uint8Array | null)[]> {
  const blobs: (Uint8Array | null)[] = []
  const most = Math.min(keys.length, MAX_BLOB_BATCH)
  let bytes = 0
  while (blobs.length < most && bytes < MAX_BLOB_BATCH_BYTES) {
    const group = keys.slice(blobs.length, Math.min(blobs.length + BLOB_READS_AT_ONCE, most))
    for (const blob of await Promise.all(group.map((key) => storage.getBlob(docId, key)))) {
      if (bytes >= MAX_BLOB_BATCH_BYTES) break
      blobs.push(blob)
      bytes += blob?.length ?? 0
    }
  }
  return blobs
}

/**
 * Creates a direct `StateSyncLogConnection` for `docId` over `store`. All arguments are
 * runtime-validated so a protocol server can forward untrusted network payloads safely.
 */
export function createStoreConnection(
  store: StateSyncLogStore,
  docId: string,
  readOnly: boolean
): StateSyncLogConnection {
  const { storage } = store
  const connection: StateSyncLogConnection = {
    docId,

    async sync(args) {
      if (!isSyncArgs(args)) throw new StateSyncLogError("invalidValue", "invalid sync")
      const generation = await store.generation()
      // a client on another generation is answered from the head, and declares nothing. Safe to
      // compare here and not in the storage step: a generation changes only with the servers stopped
      const otherGeneration = args.at !== "head" && args.at.generation !== generation
      const at = args.at === "head" || otherGeneration ? null : args.at
      const doubt = store.inDoubt.get(docId)
      const write = args.write && !readOnly && !otherGeneration
      let result: Awaited<ReturnType<typeof storage.sync>>
      try {
        result = await storage.sync(docId, {
          version: args.version,
          write,
          // the storage compares the incarnation, which it reads in the same step
          at,
          expected: args.expected,
          limit: Math.min(args.limit, MAX_READ_ENTRIES),
          maxBytes: MAX_READ_BYTES,
          maxBlobKeys: args.at === "head" ? MAX_HEAD_KEYS : 0,
          clients: args.clients,
        })
      } catch (error) {
        if (write) store.failed(docId, error)
        if (error instanceof StateSyncLogError && error.code === "notFound") {
          return { kind: "notFound", generation }
        }
        throw error
      }
      store.answered(docId, doubt)
      if (result.raised) {
        store.notify(docId, {
          kind: "versionRequired",
          requiredVersion: result.requiredVersion,
          incarnation: result.incarnation,
        })
      }
      const incarnation = checkHistoryId(result.incarnation, "incarnation")
      const { log } = result
      if (log === null) {
        return {
          kind: "versionRequired",
          generation,
          incarnation,
          requiredVersion: result.requiredVersion,
        }
      }
      const head = log.head
      const headKeys = keysWithRoom(log.blobKeys, log.entries)
      return {
        kind: "ok",
        generation,
        incarnation,
        ...(readOnly ? { readOnly } : null),
        ...withoutDefaults(store),
        lastIndex: log.lastIndex,
        ...(head === null
          ? null
          : {
              head: {
                headVersion: head.headVersion,
                root: head.root,
                codecId: head.codecId,
                version: head.version,
                through: head.through,
              },
            }),
        ...(headKeys.length > 0 ? { headKeys } : null),
        entriesAfter: log.entriesAfter,
        entries: log.entries,
        receipts: log.receipts,
        sweptIndex: log.sweptIndex,
      }
    },

    async append(args) {
      if (readOnly) throw new StateSyncLogError("unauthorized")
      if (!isAppendArgs(args)) {
        throw new StateSyncLogError("invalidValue", "invalid append")
      }
      // Snapshot the entries array before checking and writing so caller mutations cannot race
      const entries = args.entries.slice()
      // an entry larger than the store takes says the largest it takes; too many of them do not
      if (entries.some((bytes) => bytes.length > store.maxEntryBytes)) {
        throw new StateSyncLogError("tooLarge", undefined, { maxEntryBytes: store.maxEntryBytes })
      }
      if (entries.length > MAX_APPEND_ENTRIES) throw new StateSyncLogError("tooLarge")
      let result: StateSyncLogStorageAppendResult
      try {
        result = await storage.append(docId, {
          version: args.version,
          generation: args.generation,
          incarnation: args.incarnation,
          client: args.client,
          firstSeq: args.firstSeq,
          baseIndex: args.baseIndex,
          entries,
          now: store.now(),
        })
      } catch (error) {
        store.failed(docId, error)
        throw error
      }
      const { entries: written, receipt, sweptIndex, headVersion } = result
      if (written.length > 0) {
        // the incarnation the write was taken for, which the storage checked in the same step
        const { incarnation } = args
        store.notify(docId, { kind: "entries", entries: written, headVersion, incarnation })
      }
      return { receipt, sweptIndex, headVersion }
    },

    async commit(args) {
      if (readOnly) throw new StateSyncLogError("unauthorized")
      if (!isCommitArgs(args)) throw new StateSyncLogError("invalidValue", "invalid commit")
      const now = store.now()
      const { expectedHeadVersion, root, through, keep, drop, version, generation, incarnation } =
        args
      let result: Awaited<ReturnType<typeof storage.commit>>
      try {
        result = await storage.commit(docId, {
          expectedHeadVersion,
          root,
          through,
          keep,
          drop,
          version,
          generation,
          incarnation,
          dropAt: now + store.blobGraceMs,
          forgetWritersBefore:
            store.offlineWindowMs === Number.POSITIVE_INFINITY ? null : now - store.offlineWindowMs,
        })
      } catch (error) {
        store.failed(docId, error)
        throw error
      }
      if (result.ok) {
        store.notify(docId, { kind: "head", headVersion: result.head.headVersion, incarnation })
        void store.sweepBlobs(now)
        if (args.drop.length > 0) store.blobsWillExpire()
      }
      return result
    },

    async putBlobs(args) {
      if (readOnly) throw new StateSyncLogError("unauthorized")
      if (!isPutBlobsArgs(args)) {
        throw new StateSyncLogError("invalidValue", "putBlobs requires a history, keys and bytes")
      }
      const most = Math.max(MIN_MAX_BLOB_BYTES, 2 * store.maxEntryBytes)
      let size = 0
      for (const blob of args.blobs) {
        if (blob.bytes.length > most) throw new StateSyncLogError("tooLarge")
        size += blob.bytes.length
      }
      const { length } = args.blobs
      if (length > MAX_BLOB_BATCH || (length > 1 && size > MAX_BLOB_BATCH_BYTES)) {
        throw new StateSyncLogError("tooLarge", "too many blobs, or bytes, in one call")
      }
      // a copy, so that what the caller does with its array afterwards changes nothing here
      const blobs = args.blobs.map(({ key, bytes }) => ({ key, bytes }))
      const { generation, incarnation } = args
      try {
        const expiresAt = store.now() + store.blobGraceMs
        await storage.putBlobs(docId, { generation, incarnation, blobs, expiresAt })
      } finally {
        if (blobs.length > 0) store.blobsWillExpire()
      }
    },

    async touchBlobs(args) {
      if (readOnly) throw new StateSyncLogError("unauthorized")
      if (!isTouchBlobsArgs(args)) throw new StateSyncLogError("invalidValue", "invalid keys")
      if (args.keys.length > MAX_TOUCH_KEYS) {
        throw new StateSyncLogError("tooLarge", "too many keys")
      }
      // a copy, so that what the caller does with its array afterwards changes nothing here
      const keys = args.keys.slice()
      const { generation, incarnation } = args
      try {
        const expiresAt = store.now() + store.blobGraceMs
        const missing = await storage.touchBlobs(docId, {
          generation,
          incarnation,
          keys,
          expiresAt,
        })
        return { missing, keptForMs: store.blobGraceMs }
      } finally {
        if (keys.length > 0) store.blobsWillExpire()
      }
    },

    async getBlobs(keys) {
      if (!isKeys(keys)) throw new StateSyncLogError("invalidValue", "invalid keys")
      return readBlobs(storage, docId, keys)
    },

    subscribe(listener) {
      // a wrapper, so that the same function subscribed twice counts as two listeners
      return store.subscribe(docId, (push) => listener(push))
    },

    joinEphemeral(sessionId, listener) {
      // a reader too: whoever only reads has a cursor as well
      return store.ephemeral.join(docId, sessionId, listener)
    },
  }
  // Calls fail with a `StateSyncLogError`, whatever the storage throws (its database is closed,
  // its disk is full): that is "unavailable", and what was thrown is its cause.
  const guarded =
    <Args extends unknown[], Result>(call: (...args: Args) => Promise<Result>) =>
    (...args: Args) =>
      call(...args).catch((error: unknown) => {
        if (error instanceof StateSyncLogError) throw error
        const message = error instanceof Error ? error.message : undefined
        throw new StateSyncLogError("unavailable", message, { cause: error })
      })
  return {
    ...connection,
    sync: guarded(connection.sync),
    append: guarded(connection.append),
    commit: guarded(connection.commit),
    putBlobs: guarded(connection.putBlobs),
    touchBlobs: guarded(connection.touchBlobs),
    getBlobs: guarded(connection.getBlobs),
  }
}
