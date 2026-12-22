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

/** What a call for another incarnation of the document than the one it has is told. */
export const OTHER_INCARNATION = "the document is of another incarnation"

/**
 * A write (`append`, `commit`, `putBlobs`, `touchBlobs`) is taken only for the generation the
 * storage currently holds and the incarnation the document has: for another one it fails with
 * "historyMismatch", which says the history the storage is on. Returns the document.
 *
 * @param storedGeneration The generation the storage holds, if any.
 * @param doc The document, if it exists: of it, only its incarnation is looked at.
 */
export function checkHistory<D extends { incarnation: string }>(
  storedGeneration: string | null | undefined,
  doc: D | undefined,
  history: StateSyncLogHistory
): D {
  const mismatch = (what: string) =>
    new StateSyncLogError("historyMismatch", what, {
      // a storage that holds no generation yet says nothing of one
      history:
        typeof storedGeneration === "string"
          ? { generation: storedGeneration, incarnation: doc?.incarnation ?? null }
          : undefined,
    })
  if (storedGeneration !== history.generation) throw mismatch("the store is of another generation")
  if (doc === undefined) throw new StateSyncLogError("notFound")
  if (doc.incarnation !== history.incarnation) throw mismatch(OTHER_INCARNATION)
  return doc
}

/**
 * A call for an incarnation of the document (`expected`) that is not the one it has fails with
 * "historyMismatch". `null` expects no document at all; `undefined` expects nothing.
 */
export function checkIncarnation(incarnation: string, expected: string | null | undefined): void {
  if (expected !== undefined && incarnation !== expected) {
    throw new StateSyncLogError("historyMismatch", OTHER_INCARNATION)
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
 * What an append does (`StateSyncLogStoreStorage.append`), as it is answered: when it has
 * entries, they are to be written, and the session is remembered with the receipt.
 *
 * @param writer What the document remembers of the session, if it does.
 */
export function planAppend(
  doc: StoredDoc,
  args: StateSyncLogStorageAppendArgs,
  writer: StateSyncLogReceipt | undefined
): StateSyncLogStorageAppendResult {
  if (args.entries.length === 0) {
    throw new StateSyncLogError("invalidValue", "append requires at least one entry")
  }
  checkVersion(args.version, doc.requiredVersion)
  if (doc.requiredVersion > doc.version) {
    throw new StateSyncLogError("unavailable", "the document is being upgraded")
  }
  const { client, firstSeq } = args
  const { headVersion, sweptIndex } = doc
  let skipped = 0
  if (writer === undefined) {
    // it cannot tell whether it has them: it may have forgotten their session
    if (args.baseIndex < sweptIndex) {
      return { entries: [], receipt: null, sweptIndex, headVersion }
    }
  } else {
    const receipt = { seq: writer.seq, index: writer.index }
    // one before them is missing, or it has them all: nothing is written
    skipped = Math.min(writer.seq + 1 - firstSeq, args.entries.length)
    if (firstSeq > writer.seq + 1 || skipped === args.entries.length) {
      return { entries: [], receipt, sweptIndex, headVersion }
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
  return { entries, receipt, sweptIndex, headVersion }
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
