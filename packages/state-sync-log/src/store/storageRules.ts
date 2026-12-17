import type {
  StateSyncLogBlob,
  StateSyncLogBlobKey,
  StateSyncLogEntry,
  StateSyncLogHeadInfo,
  StateSyncLogHistory,
  StateSyncLogReceipt,
} from "../contracts/connection"
import { StateSyncLogError } from "../contracts/error"
import type {
  StateSyncLogStorageAppendArgs,
  StateSyncLogStorageAppendResult,
  StateSyncLogStorageCommitArgs,
  StateSyncLogStorageHead,
  StateSyncLogStorageSyncArgs,
} from "./StateSyncLogStoreStorage"

// What a store storage decides, the same in every one of them: each reads what these look at
// and writes what they say, in the transaction of the call.

/** What the rules look at of a document. */
export type StoredDoc = StateSyncLogStorageHead & { sweptIndex: number }

/** A write is taken from the version the document requires, and from no other. */
function checkVersion(version: number, requiredVersion: number): void {
  if (version < requiredVersion) {
    throw new StateSyncLogError("versionRequired", undefined, { requiredVersion })
  }
  if (version > requiredVersion) {
    throw new StateSyncLogError("unavailable", "the document requires an older version")
  }
}

/**
 * A write (`append`, `commit`, `putBlobs`, `touchBlobs`) is taken only for the generation the
 * storage currently holds and the incarnation the document has: for another one it fails with
 * "historyMismatch". Returns the document.
 *
 * @param storedGeneration The generation the storage holds, if any.
 * @param doc The document, if it exists: of it, only its incarnation is looked at.
 */
export function checkHistory<D extends { incarnation: string }>(
  storedGeneration: string | null | undefined,
  doc: D | undefined,
  history: StateSyncLogHistory
): D {
  if (storedGeneration !== history.generation) {
    throw new StateSyncLogError("historyMismatch", "the store is of another generation")
  }
  if (doc === undefined) throw new StateSyncLogError("notFound")
  checkIncarnation(doc.incarnation, history.incarnation)
  return doc
}

/**
 * A call for an incarnation of the document (`expected`) that is not the one it has fails with
 * "historyMismatch". `null` expects no document at all; `undefined` expects nothing.
 */
export function checkIncarnation(incarnation: string, expected: string | null | undefined): void {
  if (expected !== undefined && incarnation !== expected) {
    throw new StateSyncLogError("historyMismatch", "the document is of another incarnation")
  }
}

/** The blobs a document is created with: its root is one of them. */
export function checkCreateBlobs(
  root: StateSyncLogBlobKey,
  blobs: readonly StateSyncLogBlob[]
): void {
  if (!blobs.some((blob) => blob.key === root)) throw new StateSyncLogError("missingBlob", root)
}

/** The version a document requires is never lower than the code its head is of. */
export function checkNotBelowHead(version: number, code: number): void {
  if (version < code) {
    throw new StateSyncLogError(
      "invalidValue",
      `the head of the document is of version ${code}: it cannot require a lower one`
    )
  }
}

/**
 * What an append does (`StateSyncLogStoreStorage.append`): an answer with nothing to write, or
 * the entries to write, and what the writer is remembered with afterwards.
 *
 * @param writer What the document remembers of the session, if it does.
 */
export function planAppend(
  doc: StoredDoc,
  args: StateSyncLogStorageAppendArgs,
  writer: StateSyncLogReceipt | undefined
):
  | { answer: StateSyncLogStorageAppendResult }
  | { entries: StateSyncLogEntry[]; receipt: StateSyncLogReceipt } {
  if (args.entries.length === 0) {
    throw new StateSyncLogError("invalidValue", "append requires at least one entry")
  }
  checkVersion(args.version, doc.requiredVersion)
  if (doc.requiredVersion > doc.version) {
    throw new StateSyncLogError("unavailable", "the document is being upgraded")
  }
  const { client, firstSeq } = args
  const headVersion = doc.headVersion
  let skipped = 0
  if (writer === undefined) {
    if (args.baseIndex < doc.sweptIndex) {
      return { answer: { kind: "expired", sweptIndex: doc.sweptIndex, headVersion } }
    }
  } else {
    const receipt = { seq: writer.seq, index: writer.index }
    if (firstSeq > writer.seq + 1) {
      return { answer: { kind: "outOfSequence", receipt, headVersion } }
    }
    skipped = Math.min(writer.seq + 1 - firstSeq, args.entries.length)
    if (skipped === args.entries.length) {
      return { answer: { kind: "ok", entries: [], receipt, headVersion } }
    }
  }
  const entries: StateSyncLogEntry[] = []
  for (let i = skipped; i < args.entries.length; i++) {
    entries.push({
      index: doc.lastIndex + 1 + i - skipped,
      client,
      seq: firstSeq + i,
      bytes: args.entries[i],
    })
  }
  const receipt = { seq: firstSeq + args.entries.length - 1, index: doc.lastIndex + entries.length }
  return { entries, receipt }
}

/**
 * What a sync reads (`StateSyncLogStoreStorage.sync`): whether it raises the version the
 * document requires, and, if the client may read, from where and whether with the head. A sync
 * for another incarnation than the one it `expects` fails with "historyMismatch"; one from a
 * client on another incarnation (`at`) raises nothing: what it declares is of another document.
 */
export function planSync(
  doc: StoredDoc,
  args: Pick<StateSyncLogStorageSyncArgs, "version" | "write" | "at" | "expected">
): {
  raised: boolean
  requiredVersion: number
  read: { entriesAfter: number; withHead: boolean } | null
} {
  checkIncarnation(doc.incarnation, args.expected)
  const { version } = args
  // a client of another incarnation is answered from the head, as one that has nothing
  const stale = args.at !== null && args.at.incarnation !== doc.incarnation
  const at = stale ? null : args.at
  const raised = version !== null && args.write && !stale && version > doc.requiredVersion
  const requiredVersion = raised ? version : doc.requiredVersion
  if (version !== null && requiredVersion > version) return { raised, requiredVersion, read: null }
  const fromAfter = at !== null && at.after >= doc.through
  return {
    raised,
    requiredVersion,
    read: {
      entriesAfter: fromAfter ? at.after : doc.through,
      withHead: !(fromAfter && at.headVersion === doc.headVersion),
    },
  }
}

/**
 * Plans a commit (`StateSyncLogStoreStorage.commit`). Returns null when the commit is not taken
 * (stale head version or invalid `through`); otherwise returns the deduplicated `drop` list
 * (`keep` wins over `drop`) and the resulting head info.
 */
export function planCommit(
  doc: StoredDoc,
  args: StateSyncLogStorageCommitArgs
): { drop: StateSyncLogBlobKey[]; nextHead: StateSyncLogHeadInfo } | null {
  checkVersion(args.version, doc.requiredVersion)
  if (
    args.expectedHeadVersion !== doc.headVersion ||
    args.through < doc.through ||
    args.through > doc.lastIndex ||
    // being upgraded: only a head that covers the whole log
    (doc.requiredVersion > doc.version && args.through !== doc.lastIndex)
  ) {
    return null
  }
  const kept = new Set(args.keep)
  const drop = args.drop.filter((key) => !kept.has(key))
  const nextHead: StateSyncLogHeadInfo = {
    headVersion: doc.headVersion + 1,
    root: args.root,
    codecId: doc.codecId,
    version: args.version,
    through: args.through,
    lastIndex: doc.lastIndex,
    requiredVersion: doc.requiredVersion,
  }
  return { drop, nextHead }
}
