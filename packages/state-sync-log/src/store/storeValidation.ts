import {
  MAX_SYNC_CLIENTS,
  type StateSyncLogAppendArgs,
  type StateSyncLogBlob,
  type StateSyncLogBlobKey,
  type StateSyncLogCommitArgs,
  type StateSyncLogHistory,
  type StateSyncLogPutBlobsArgs,
  type StateSyncLogSyncArgs,
  type StateSyncLogTouchBlobsArgs,
} from "../contracts/connection"
import { StateSyncLogError } from "../contracts/error"
import { isBytes } from "../utils/bytes"
import { isCount } from "../utils/isCount"
import { isWellFormed } from "../utils/wellFormed"

// What a connection may ask for at most, whoever its client is. Fixed, and far above what the
// client of this library asks for: they are there for one that is not it.

/** The entries of one `append`. The document sends 200 at most. */
export const MAX_APPEND_ENTRIES = 1000
/** The entries of one `sync`: a higher limit is taken for this one. The document asks for 500. */
export const MAX_READ_ENTRIES = 1000
/** And these bytes of entries, with one entry at least: the rest is for the next `sync`. */
export const MAX_READ_BYTES = 4 * 1024 * 1024
/**
 * The keys of chunks in the answer to one `sync`, for a client that knows no history. Fewer when
 * the entries leave no room for them. The client finds the rest from the root.
 */
export const MAX_HEAD_KEYS = 4096
/** The length of the key of a blob. The keys of the document are hashes of 32 characters. */
const MAX_KEY_LENGTH = 256
/**
 * The bytes of a blob, and at least two entries of the largest size. A chunk is the longest
 * string of the state, which no entry can make longer than itself, or at most 64 keys with
 * what they hold inline: under 3 MiB, whatever the keys and the values.
 */
export const MIN_MAX_BLOB_BYTES = 8 * 1024 * 1024

function isKey(value: unknown): value is StateSyncLogBlobKey {
  // the length first: a long string is not walked
  return typeof value === "string" && value.length <= MAX_KEY_LENGTH && isWellFormed(value)
}

function isClient(value: unknown): value is string {
  return isKey(value) && value !== ""
}

function isBlob(value: unknown): value is StateSyncLogBlob {
  if (value === null || typeof value !== "object") return false
  const { key, bytes } = value as { key?: unknown; bytes?: unknown }
  return isKey(key) && isBytes(bytes)
}

export function isKeys(value: unknown): value is StateSyncLogBlobKey[] {
  return Array.isArray(value) && value.every(isKey)
}

export function checkDocId(docId: string): void {
  if (!isWellFormed(docId)) {
    throw new StateSyncLogError("invalidValue", "a document id is a well-formed string")
  }
}

/**
 * An id of a history as a storage gives it: it goes into the keys of the local copy of a
 * client, which take it for one part of a path.
 */
export function checkHistoryId(id: unknown, what: "generation" | "incarnation"): string {
  if (typeof id !== "string" || id === "" || id.includes("/")) {
    throw new StateSyncLogError("invalidValue", `a ${what} is a non-empty id without '/'`)
  }
  return id
}

export function isSyncArgs(args: unknown): args is StateSyncLogSyncArgs {
  if (args === null || typeof args !== "object") return false
  const { version, write, at, limit, clients, expected } = args as Record<string, unknown>
  if (!isCount(version, 1) || !isCount(limit, 1)) return false
  if (!isExpected(expected)) return false
  if (typeof write !== "boolean") return false
  if (!Array.isArray(clients) || clients.length > MAX_SYNC_CLIENTS || !clients.every(isClient)) {
    return false
  }
  if (at === "head") return true
  if (!isHistory(at)) return false
  const { headVersion, after } = at as Record<string, unknown>
  return isCount(headVersion) && isCount(after)
}

/** An incarnation a call is for: one, none (`null`), or any (`undefined`). */
function isExpected(value: unknown): value is string | null | undefined {
  return value === undefined || value === null || typeof value === "string"
}

function isHistory(args: unknown): args is StateSyncLogHistory {
  if (args === null || typeof args !== "object") return false
  const { generation, incarnation } = args as Record<string, unknown>
  return typeof generation === "string" && typeof incarnation === "string"
}

function isWriter(args: unknown): args is StateSyncLogHistory & { version: number } {
  return isHistory(args) && isCount((args as { version?: unknown }).version, 1)
}

export function isPutBlobsArgs(args: unknown): args is StateSyncLogPutBlobsArgs {
  if (!isHistory(args)) return false
  const { blobs } = args as { blobs?: unknown }
  return Array.isArray(blobs) && blobs.every(isBlob)
}

export function isTouchBlobsArgs(args: unknown): args is StateSyncLogTouchBlobsArgs {
  return isHistory(args) && isKeys((args as { keys?: unknown }).keys)
}

export function isAppendArgs(args: unknown): args is StateSyncLogAppendArgs {
  if (!isWriter(args)) return false
  const { client, firstSeq, baseIndex, entries } = args as Record<string, unknown>
  if (!isClient(client) || !isCount(firstSeq, 1) || !isCount(baseIndex)) return false
  return Array.isArray(entries) && entries.length > 0 && entries.every(isBytes)
}

export function isCommitArgs(args: unknown): args is StateSyncLogCommitArgs {
  if (!isWriter(args)) return false
  const { expectedHeadVersion, root, through, keep, drop } = args as Record<string, unknown>
  return (
    isCount(expectedHeadVersion) && isKey(root) && isCount(through) && isKeys(keep) && isKeys(drop)
  )
}
