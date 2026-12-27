import type {
  StateSyncLogAppendArgs,
  StateSyncLogAppendResult,
  StateSyncLogBlob,
  StateSyncLogBlobKey,
  StateSyncLogCommitArgs,
  StateSyncLogCommitResult,
  StateSyncLogEntry,
  StateSyncLogHeadInfo,
  StateSyncLogPutBlobsArgs,
  StateSyncLogReceipt,
  StateSyncLogTouchBlobsArgs,
} from "../contracts/connection"

export type StateSyncLogStorageCreateDocArgs = {
  root: StateSyncLogBlobKey
  codecId: string
  /** The version of the code its state is in the shape of, which it also requires. */
  version: number
  /** The incarnation of the document: an id it never had, nor any document of that id. */
  incarnation: string
  /** The chunks of its state, which the head keeps: `root` is one of them. */
  blobs: readonly StateSyncLogBlob[]
}

/** The head of a document as the storage holds it, with the incarnation of the document. */
export type StateSyncLogStorageHead = StateSyncLogHeadInfo & { incarnation: string }

export type StateSyncLogStorageSyncArgs = {
  version: number | null
  write: boolean
  /**
   * Where the client is: the incarnation it is on, the version of the head it is based on and
   * the last index it has. Null, or of another incarnation than the one of the document, for a
   * client that is answered from the head.
   */
  at: { incarnation: string; headVersion: number; after: number } | null
  /**
   * The incarnation the sync is for, when it is for one: `null` for no document at all. Under
   * another one it fails with "historyMismatch", before anything is read or raised.
   */
  expected?: string | null
  limit: number
  maxBytes: number
  /** How many keys of permanent blobs to give at most, whichever they are. 0 for none. */
  maxBlobKeys: number
  clients: string[]
}

export type StateSyncLogStorageAppendArgs = StateSyncLogAppendArgs & { now: number }

/**
 * What an `append` did: the entries it appended (maybe none), and what the document has of the
 * session afterwards (`StateSyncLogAppendResult`).
 */
export type StateSyncLogStorageAppendResult = StateSyncLogAppendResult & {
  entries: StateSyncLogEntry[]
}

/** What `putBlobs` puts, for which history of the document, and until when it keeps them. */
export type StateSyncLogStoragePutBlobsArgs = StateSyncLogPutBlobsArgs & { expiresAt: number }

/** What `touchBlobs` renews, for which history of the document, and until when. */
export type StateSyncLogStorageTouchBlobsArgs = StateSyncLogTouchBlobsArgs & { expiresAt: number }

export type StateSyncLogStorageCommitArgs = StateSyncLogCommitArgs & {
  dropAt: number
  /**
   * What the document remembers of the sessions that last wrote before this time goes. null
   * (a store whose window is `Infinity`): it forgets none, and `sweptIndex` stays as it is.
   */
  forgetWritersBefore: number | null
}

export type StateSyncLogStorageSyncResult = {
  /** The incarnation of the document, read in the same step as the rest. */
  incarnation: string
  requiredVersion: number
  raised: boolean
  log: {
    lastIndex: number
    head: StateSyncLogHeadInfo | null
    entriesAfter: number
    entries: StateSyncLogEntry[]
    /** What the document remembers of each session of `clients`, in their order. */
    receipts: (StateSyncLogReceipt | null)[]
    sweptIndex: number
    /** Keys of permanent blobs of the document: `maxBlobKeys` of them, or all if it has fewer. */
    blobKeys: StateSyncLogBlobKey[]
  } | null
}

/**
 * Where the store keeps the log, the head and the blobs. Every operation is atomic for its
 * document. Calls on a document that does not exist fail with "notFound", except `getHead`,
 * `getBlob` and `deleteExpiredBlobs`.
 *
 * Next to the log, a document remembers its writers: for each session that wrote, the number
 * of its last tx that got in (`seq`), the index of that entry and when it was written. And one
 * number, `sweptIndex`, 0 in a new document: the highest index among the writers it has
 * forgotten. An `append` reads and writes them, a `commit` forgets the old ones (none when
 * the store's window is `Infinity`), and they go with the document.
 *
 * A document has an incarnation: the id `createDoc` is given, which `resetIncarnation` replaces.
 * `append`, `commit`, `putBlobs` and `touchBlobs` are for one generation of the store and one
 * incarnation of the document, and are checked against the ones the storage holds in the same
 * atomic step that writes: one for another generation or another incarnation fails with
 * "historyMismatch" and writes nothing.
 *
 * Bytes are never written to once they are handed over, in either direction: a storage may keep
 * the ones it is given without copying them, and may return the ones it holds.
 */
export interface StateSyncLogStoreStorage {
  /**
   * Creates the document with its blobs, which are permanent, in one atomic step. Fails with
   * "alreadyExists", or with "missingBlob" if `root` is not among `blobs`. A storage whose
   * transactions are too small may write the blobs first with an expiry, as `putBlobs` does,
   * and make them permanent with the document: if it fails half way, the sweep deletes them.
   */
  createDoc(docId: string, args: StateSyncLogStorageCreateDocArgs): Promise<void>
  getHead(docId: string): Promise<StateSyncLogStorageHead | null>

  /**
   * Appends the txs `firstSeq`, `firstSeq + 1`... of the session `client` that the log does
   * not have, in one atomic step.
   */
  append(
    docId: string,
    args: StateSyncLogStorageAppendArgs
  ): Promise<StateSyncLogStorageAppendResult>

  /**
   * Sets the version the document requires, also to a lower one, and resolves with whether
   * it was another one and with the incarnation of the document, read in the same step. Never
   * lower than the `version` of the head: fails with "invalidValue".
   */
  setRequiredVersion(
    docId: string,
    version: number
  ): Promise<{ changed: boolean; incarnation: string }>

  /** What a client needs to catch up, in one atomic step. */
  sync(docId: string, args: StateSyncLogStorageSyncArgs): Promise<StateSyncLogStorageSyncResult>

  /** Replaces the head if `expectedHeadVersion` is current, deletes covered entries, updates blobs. */
  commit(docId: string, args: StateSyncLogStorageCommitArgs): Promise<StateSyncLogCommitResult>

  /** Deletes the document, its log, its writers and its blobs. Resolves with its incarnation. */
  deleteDoc(docId: string): Promise<{ incarnation: string }>

  /**
   * In one atomic step, gives the document the incarnation `incarnation`, and deletes the blobs
   * of the document that are not permanent: what went up for the one it had, and no head keeps.
   */
  resetIncarnation(docId: string, incarnation: string): Promise<void>

  /**
   * The generation of the store: an id of everything this storage holds, the same for every
   * server over the same data. If there is none yet, or with `replace`, `candidate` is stored;
   * resolves with the one that is stored afterwards.
   */
  generation(args: { candidate: string; replace: boolean }): Promise<string>

  /**
   * All of them in one atomic step. Never overwrites: of a blob that exists and is not
   * permanent, only the expiry is renewed.
   */
  putBlobs(docId: string, args: StateSyncLogStoragePutBlobsArgs): Promise<void>
  /**
   * In one atomic step: of the blobs under `keys` that exist and are not permanent, the expiry
   * becomes `expiresAt`. Resolves with the keys that have no blob, in their order.
   */
  touchBlobs(docId: string, args: StateSyncLogStorageTouchBlobsArgs): Promise<StateSyncLogBlobKey[]>
  /** A document that does not exist has no blobs. */
  getBlob(docId: string, key: StateSyncLogBlobKey): Promise<Uint8Array | null>
  /** Deletes the blobs whose expiry is not after `now`, of every document. */
  deleteExpiredBlobs(now: number): Promise<void>
}
