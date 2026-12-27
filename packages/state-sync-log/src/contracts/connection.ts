import { isWellFormed } from "../utils/wellFormed"
import { StateSyncLogError } from "./error"

/** The hash of the chunk, as text. */
export type StateSyncLogBlobKey = string

/** An entry of the log: the tx `seq` of the session `client`, at `index`. */
export type StateSyncLogEntry = {
  index: number
  /** The session that wrote it. */
  client: string
  /** Which of the txs of that session it is: they are numbered from 1, without gaps. */
  seq: number
  bytes: Uint8Array
}

/**
 * What the log has of a session: the last of its txs that got in, and the index of its entry.
 * Every tx of that session up to `seq` is in the log, at `index` or before it.
 */
export type StateSyncLogReceipt = { seq: number; index: number }

/** A head: which one it is, what it is made of and what it covers. */
export type StateSyncLogHead = {
  /** Which head of the document it is: it goes up by one with each commit. */
  headVersion: number
  /** The key of the chunk its state hangs from. */
  root: StateSyncLogBlobKey
  /** How its chunks are encoded. The one the document was created with. */
  codecId: string
  /**
   * The version of the code of the client that committed it: the shape its state is in, and
   * the one every entry after it was written for.
   */
  version: number
  /** The head covers the log up to this index. */
  through: number
}

export type StateSyncLogHeadInfo = StateSyncLogHead & {
  /** The last index of the log. */
  lastIndex: number
  /**
   * The version of the code a client needs to write to the document: the highest one a client
   * that writes has declared. The store compares it and never interprets it. While it is
   * higher than the `version` of the head the document is being upgraded: nothing is appended to
   * it, and the only commit it takes is one that covers its whole log.
   */
  requiredVersion: number
}

/** The sessions one `sync` asks about at most. */
export const MAX_SYNC_CLIENTS = 1000

/** The blobs of one `putBlobs`, and of one answer of `getBlobs`, at most. */
export const MAX_BLOB_BATCH = 256

/**
 * And the bytes they add up to. A `putBlobs` of more is refused, unless it is a single blob. An
 * answer of `getBlobs` ends with the blob that reaches it, so it may be longer by a part of that
 * blob. Far less than an answer of `sync`: a document that loads asks for all its chunks, and an
 * answer that a disconnection cuts is asked for again whole.
 */
export const MAX_BLOB_BATCH_BYTES = 256 * 1024

/** The keys of one `touchBlobs` at most. */
export const MAX_TOUCH_KEYS = 1000

/** Default maximum size of one serialized transaction entry, in bytes (1 MB). */
export const DEFAULT_MAX_ENTRY_BYTES = 1024 * 1024

/** Default maximum size of one ephemeral value, in bytes (8 KB). */
export const DEFAULT_MAX_EPHEMERAL_STATE_BYTES = 8 * 1024

/** Default maximum number of keys a session shows something under at once. */
export const DEFAULT_MAX_EPHEMERAL_STATE_KEYS = 64

/** The limits of a store a client goes by. */
export type StoreLimits = {
  maxEntryBytes: number
  maxEphemeralStateBytes: number
  maxEphemeralStateKeys: number
}

const DEFAULT_STORE_LIMITS: StoreLimits = {
  maxEntryBytes: DEFAULT_MAX_ENTRY_BYTES,
  maxEphemeralStateBytes: DEFAULT_MAX_EPHEMERAL_STATE_BYTES,
  maxEphemeralStateKeys: DEFAULT_MAX_EPHEMERAL_STATE_KEYS,
}

/** The fields the limits go in (a `sync` answer, a local head). */
export const STORE_LIMIT_KEYS = Object.keys(DEFAULT_STORE_LIMITS) as (keyof StoreLimits)[]

/** The limits said in `info`: the default for each one it leaves out. */
export function storeLimitsOf(info: Partial<StoreLimits>): StoreLimits {
  const limits = { ...DEFAULT_STORE_LIMITS }
  for (const key of STORE_LIMIT_KEYS) limits[key] = info[key] ?? limits[key]
  return limits
}

/** The limits as they are said: the ones at their default left out. */
export function withoutDefaults(limits: StoreLimits): Partial<StoreLimits> {
  const said: Partial<StoreLimits> = {}
  for (const key of STORE_LIMIT_KEYS) {
    if (limits[key] !== DEFAULT_STORE_LIMITS[key]) said[key] = limits[key]
  }
  return said
}

/** The length of a session id and of a key of the ephemeral state, at most. */
export const MAX_EPHEMERAL_ID_LENGTH = 256

/** A session id or a key: well formed, not empty and not too long. */
export const isEphemeralId = (value: unknown): value is string =>
  // the length first: a long string is not walked
  typeof value === "string" &&
  value !== "" &&
  value.length <= MAX_EPHEMERAL_ID_LENGTH &&
  isWellFormed(value)

/** What `joinEphemeral` refuses, with an `invalidValue`. */
export function checkEphemeralJoin(sessionId: unknown, listener: unknown): void {
  if (!isEphemeralId(sessionId)) {
    throw new StateSyncLogError(
      "invalidValue",
      "a session id is a well-formed string of 1 to 256 characters"
    )
  }
  if (typeof listener !== "function") throw new StateSyncLogError("invalidValue")
}

/** Default offline writer retention window in the store (90 days). */
export const DEFAULT_WINDOW_MS = 90 * 24 * 60 * 60 * 1000

/**
 * How many heads a reader goes through when a concurrent commit retires chunks of the one it is
 * reading. Each new attempt is against a newer head, so it only runs out under a storm of commits.
 */
export const HEAD_READ_ATTEMPTS = 4

/** A blob that goes up with `putBlobs`. */
export type StateSyncLogBlob = { key: StateSyncLogBlobKey; bytes: Uint8Array }

/**
 * Which history of a document a client is on: the generation of the store, which is another
 * one after the data of the whole store was taken back (a backup was restored), and the
 * incarnation of the document, which is another one when the document was deleted and created
 * again under the same id, or its data alone was taken back. Every write says the one it is
 * for, and is refused under another one.
 */
export type StateSyncLogHistory = {
  /** The generation of the store, as the last `sync` of the client said. */
  generation: string
  /** The incarnation of the document, as the last `sync` of the client said. */
  incarnation: string
}

/** Where a client is, when it asks for what it is missing (`sync`). */
export type StateSyncLogSyncArgs = {
  /** The version of the code of this client. */
  version: number
  /**
   * The client means to write. Only then does its version become the one the document
   * requires: a client that only reads stops nobody.
   */
  write: boolean
  /**
   * "head": the client knows no history of the document, and is answered from the head.
   * Otherwise the history of the document it is on (the generation of the store and the
   * incarnation of the document), the version of the head it is based on, and the index of the
   * last entry it has. 0 and 0 ask from the head of that history: the client holds nothing of
   * it, or loads its head again.
   * Only a client of the history there is (or of none) raises the version the document requires.
   */
  at: "head" | (StateSyncLogHistory & { headVersion: number; after: number })
  /**
   * The incarnation of the document the call is for, if it is for one: `null` for no document.
   * Under another one the call fails with "historyMismatch", having read and changed nothing. A
   * client leaves it out; a server sets it to bind what it serves to one document
   * (`StateSyncLogProtocolServer` does).
   */
  expected?: string | null
  /** The entries it takes at most. */
  limit: number
  /**
   * The sessions the client has txs to send of, `MAX_SYNC_CLIENTS` at most: the answer says
   * what the log has of each.
   */
  clients: string[]
}

export type StateSyncLogSyncResult =
  /** The document requires newer code than the client's: nothing of it was read. */
  | ({ kind: "versionRequired"; requiredVersion: number } & StateSyncLogHistory)
  /**
   * The store has no such document. With the generation, so that a client on another one knows
   * that a backup from before the document existed was restored, not that it was deleted. With
   * no incarnation: there is no document to have one.
   */
  | { kind: "notFound"; generation: string }
  | {
      kind: "ok"
      generation: string
      /** The incarnation of the document. */
      incarnation: string
      /**
       * True if this connection may only read, so that a client knows it is a reader before
       * trying. The connection fills it in, not the storage. A connection that refuses writes
       * with "unauthorized" says true.
       */
      readOnly?: boolean
      /**
       * The largest entry the store takes, in bytes: the one a "tooLarge" refusal of an append
       * says. Missing means the default, 1 MB.
       */
      maxEntryBytes?: number
      /**
       * The largest ephemeral value the store takes, in bytes. Missing means the default, 8 KB.
       */
      maxEphemeralStateBytes?: number
      /**
       * The keys a session may show something under at once. Missing means the default, 64.
       */
      maxEphemeralStateKeys?: number
      /** The last index of the log: a client that has that entry is up to date. */
      lastIndex: number
      /**
       * The head, when it is not the one the client said it is based on (and always for a
       * client that asked from the head, or was on another history).
       */
      head?: StateSyncLogHead
      /**
       * For a client that asked from "head": keys of the chunks of the head, so that it asks for
       * them at once and not level by level. A hint: any may be left out, or be of no use, but
       * `getBlobs` has to take them all.
       */
      headKeys?: StateSyncLogBlobKey[]
      /**
       * A gapless run of entries from `entriesAfter + 1`: the index the client gave, or the
       * one the head covers through when the client asked from the head, was on another
       * history, or gave an index the head has since covered.
       */
      entriesAfter: number
      entries: StateSyncLogEntry[]
      /**
       * What the log has of each session of `clients`, in their order, at `lastIndex`. Null
       * for one it knows nothing of: it never wrote, or what was known of it was forgotten.
       */
      receipts: (StateSyncLogReceipt | null)[]
      /**
       * A tx of a session the log knows nothing of is not taken if its author had read the log
       * to an index lower than this one when it wrote it: the log may have had it, and
       * forgotten.
       */
      sweptIndex: number
    }

/** What `putBlobs` puts, and for which history of the document. */
export type StateSyncLogPutBlobsArgs = StateSyncLogHistory & { blobs: StateSyncLogBlob[] }

/** What `touchBlobs` renews, and for which history of the document. */
export type StateSyncLogTouchBlobsArgs = StateSyncLogHistory & { keys: StateSyncLogBlobKey[] }

/**
 * What an `append` writes. Like a `commit`, it says the version of the code of the client that
 * writes and the history of the document it knows: it is taken only from code that is new
 * enough, and for that history.
 */
export type StateSyncLogAppendArgs = StateSyncLogHistory & {
  /** The version of the code of this client. */
  version: number
  /** The session whose txs these are. */
  client: string
  /** The number of the first one among the txs of that session. The rest follow it. */
  firstSeq: number
  /** The index of the last entry its author had read when it wrote the first one. */
  baseIndex: number
  entries: Uint8Array[]
}

/**
 * What the log has of the session of an append once the call is done, as a `sync` would say
 * it. The txs of the call it took were appended, in order, and the ones it had are not there
 * twice. It takes none when one of that session before the first of the call is missing (the
 * receipt is behind the call), nor when it knows nothing of that session and what it knew of
 * sessions that wrote after `baseIndex` was forgotten (no receipt): it cannot tell whether it
 * has them.
 */
export type StateSyncLogAppendResult = {
  /** The last tx the log has of that session: null when it has none. */
  receipt: StateSyncLogReceipt | null
  /** As in `sync`: up to where the log may hold txs of sessions it has forgotten. */
  sweptIndex: number
  headVersion: number
}

/** What a `commit` writes, with what an `append` says of its writer. */
export type StateSyncLogCommitArgs = StateSyncLogHistory & {
  /** The version of the code of this client. */
  version: number
  expectedHeadVersion: number
  /** The key of the chunk the state of the new head hangs from. */
  root: StateSyncLogBlobKey
  /** The new head covers the log up to this index. */
  through: number
  /** Blobs the new head uses. */
  keep: StateSyncLogBlobKey[]
  /** Blobs only the previous head used. */
  drop: StateSyncLogBlobKey[]
}

/** What `touchBlobs` found. */
export type StateSyncLogTouchBlobsResult = {
  /** The keys asked about whose blobs are not there, in the order they were asked. */
  missing: StateSyncLogBlobKey[]
  /**
   * How long from now the store keeps a blob that went up, or was renewed, and no head keeps:
   * what goes up for a commit has to be renewed within this until the commit is made.
   */
  keptForMs: number
}

/** With `ok: false` nothing changed and `head` is the current one. */
export type StateSyncLogCommitResult = { ok: boolean; head: StateSyncLogHeadInfo }

/**
 * What the store pushes to the listeners of a document. The pushes about what was written say
 * the incarnation of the document it was written to (`incarnation`): a client on another one
 * catches up with `sync` instead of taking them.
 */
export type StateSyncLogPush =
  | { kind: "entries"; entries: StateSyncLogEntry[]; headVersion: number; incarnation: string }
  | { kind: "head"; headVersion: number; incarnation: string }
  /** Pushes may have been lost: catch up with `sync`. */
  | { kind: "behind" }
  /** Pushes have stopped arriving. They come back with a `behind`. */
  | { kind: "disconnected" }
  /** The document was deleted: the incarnation it had, which a client on another one ignores. */
  | { kind: "deleted"; incarnation: string }
  /** A client on newer code has opened the document: older ones have to stop. */
  | { kind: "versionRequired"; requiredVersion: number; incarnation: string }

/** What a session shows under a key of the ephemeral state of a document. */
export type StateSyncLogEphemeralValue = {
  readonly sessionId: string
  readonly key: string
  readonly bytes: Uint8Array
}

/** What the store pushes to a session that joined the ephemeral state of a document. */
export type StateSyncLogEphemeralPush =
  /** All there is: first after joining, and after each reconnection. */
  | { kind: "all"; values: readonly StateSyncLogEphemeralValue[] }
  /** A session shows something else under a key, or nothing (null). */
  | { kind: "value"; sessionId: string; key: string; bytes: Uint8Array | null }
  /** A session left, or its connection was lost (`lost`): then it may come back. */
  | { kind: "left"; sessionId: string; lost: boolean }
  /** Pushes have stopped. They come back with an "all". */
  | { kind: "disconnected" }
  /** Another join with the same `sessionId` replaced this one: its last push. */
  | { kind: "replaced" }
  /** The document ended, or was restored, and everybody is out: its last push. */
  | { kind: "ended" }

/** A session in the ephemeral state of a document, as `joinEphemeral` gives it. */
export type StateSyncLogEphemeralMembership = {
  /** Never throws and is never retried: what is lost is sent again after the next "all". */
  show(key: string, bytes: Uint8Array | null): void
  /** `lost` if the connection was lost, instead of left. Only the first call counts. */
  leave(lost: boolean): void
}

/**
 * How a `StateSyncLogDoc` talks to one document of the store. All bytes are opaque, and none is
 * written to once handed over: the store may keep the ones it is given (entries, heads, blobs)
 * without copying them, and the ones it gives may be the ones it holds. The same goes for a
 * push: it is not changed after it is given to a listener. Calls fail with a
 * `StateSyncLogError`; the document retries them, the connection never does.
 *
 * A connection that has more than one listener cannot tell which of them appends: it pushes
 * the entries to all of them, so that two documents loaded with one connection see what the
 * other writes.
 *
 * A connection does not outlive the server it talks to in silence: when the server stops, the
 * calls in flight fail and a "disconnected" push is given, before the "behind" of whatever
 * comes back. The document takes the failure of a call made before a "disconnected" for
 * nothing, and that of a call answered after a "behind" alone for the word of the server that
 * answers it. The server that answers afterwards
 * may hold other data (a restored backup), and the document finds out with its next `sync`,
 * which says which generation the store is of and which incarnation the document is of.
 *
 * What a `sync` says of writes is what the connection does with them: one that refuses writes
 * with "unauthorized" says `readOnly: true` in it, and the limit a "tooLarge" refusal says
 * (`maxEntryBytes`) is the one it says. The document reads after either refusal and goes by
 * the read: a connection whose reads say otherwise makes it write and read again without end.
 */
export interface StateSyncLogConnection {
  readonly docId: string

  /**
   * The one call a client catches up with: before anything else, after each reconnection and
   * whenever it knows it is missing something. In one step it declares the version of the code
   * of the client, says which generation the store is of and which incarnation the document is
   * of, and gives what the client is missing from where it says it is: the head, if it is
   * another one, and a run of entries.
   *
   * The version of a client that means to write (`write`, on a connection that may) becomes
   * the one the document requires if it is the newest so far, in which case the clients on
   * older code are told to stop. A client on code older than the document requires is answered
   * "versionRequired", and nothing else.
   *
   * The generation of the store is an id that is another one only after the data of the store
   * was taken back (a backup was restored). The incarnation of the document is an id given to
   * it when it is created, and another one only after its data alone was taken back
   * (`resetIncarnation`): a document deleted and created again under the same id has another
   * one. A client that was on another generation or another incarnation is answered from the
   * head, and keeps nothing of what it had.
   *
   * The run has `limit` entries whenever the log has that many after it, but for a run cut
   * short for its size, which has one entry at least: a client is up to date once it has the
   * entry at `lastIndex`.
   */
  sync(args: StateSyncLogSyncArgs): Promise<StateSyncLogSyncResult>
  /**
   * Appends txs of one session, which follow one another, exactly once: the log remembers the
   * last tx it has of each session, so the ones of a call that it already has are skipped,
   * and a call that is sent again, by anybody, changes nothing. Resolves with what the log has
   * of the session afterwards. The entries that were appended are pushed to every listener of
   * the document, the ones of the connection that appended them too: the answer only lets a
   * caller that missed that push know that it has to read.
   *
   * A write says which version of the code makes it and which history of the document it is
   * for (the generation of the store and the incarnation of the document), and nothing is
   * remembered of the client between calls. It is taken only from the version the document
   * requires: it fails with "versionRequired" from an older one (the error says which is
   * required, `requiredVersion`), and with "unavailable" from a newer one. If the store is of
   * another generation or the document of another incarnation it fails with "historyMismatch".
   * Nothing is written, and the `sync` the client catches up with says where things are.
   *
   * It also fails with "unavailable" while the document is being upgraded (it requires a
   * version newer than the `version` of its head): the log is closed until a head of that version
   * covers it.
   */
  append(args: StateSyncLogAppendArgs): Promise<StateSyncLogAppendResult>
  /**
   * Replaces the head with one made by the code of the caller (its `version` is the `version`
   * of the new head), if `expectedHeadVersion` is the head there is. Refused as an `append` is, for
   * its version or its history. While the document is being upgraded the only commit it
   * takes is one through the last index of its log: that head is what upgrades it.
   */
  commit(args: StateSyncLogCommitArgs): Promise<StateSyncLogCommitResult>
  /**
   * Puts blobs in the store, all of them or none: `MAX_BLOB_BATCH` at most, adding up to
   * `MAX_BLOB_BATCH_BYTES` at most unless it is a single one. Fails with "tooLarge" otherwise,
   * or when one blob is larger than the store takes. Safe to repeat: a blob that is there is
   * kept, and only how long it is kept is renewed. Refused as an `append` is for its history,
   * so that what goes up for a document that is gone never lands in the one that took its id.
   */
  putBlobs(args: StateSyncLogPutBlobsArgs): Promise<void>
  /**
   * Renews how long the store keeps the blobs under `keys` that no head keeps, as a `putBlobs`
   * of them would, without their bytes, and says which ones are not there. `MAX_TOUCH_KEYS` at
   * most; fails with "tooLarge" for more. An upload that takes longer than the store keeps
   * what went up (`keptForMs`) is not lost: the client renews what it has put while it puts
   * the rest. Refused as an `append` is for its history.
   */
  touchBlobs(args: StateSyncLogTouchBlobsArgs): Promise<StateSyncLogTouchBlobsResult>
  /**
   * One result for each key and in their order, null for a blob that is not there. When they
   * add up to a lot, the answer has the first ones only (one at least): the caller asks again
   * for the rest.
   */
  getBlobs(keys: StateSyncLogBlobKey[]): Promise<(Uint8Array | null)[]>

  /**
   * Synchronous. Pushes are hints: whatever is lost is repaired with `sync`. Every listener
   * is pushed everything that gets in the log of the document, in the order of the log and
   * whoever wrote it: the entries a connection appends and the head it commits are pushed to
   * its own listeners as to the rest, before the call is answered when the transport keeps
   * the order. It does not throw because the server cannot be reached: the `sync` that comes
   * next says so, and the pushes start with the connection.
   */
  subscribe(listener: (push: StateSyncLogPush) => void): () => void

  /**
   * Joins the ephemeral state of the document as `sessionId`, until `leave`, also across
   * reconnections. `listener` is never called before this returns. Joining again with the same
   * `sessionId` replaces the earlier join, which is pushed "replaced" and whose `show` and `leave`
   * are then ignored, and keeps its values: "all" includes those of `sessionId` too. A session id
   * is of one client: two that join with the same one take it from each other without end.
   *
   * When the document is deleted, restored or created, every session is out of it: each one is
   * pushed "ended", and what was joined is ignored from then on. A connection to a
   * `StateSyncLogProtocolServer` does not push it: the server joins the sessions again.
   *
   * A session is never pushed what it shows itself, and a value over the limits the store
   * announces in `sync` is ignored. A connection with no support for it returns functions that
   * do nothing.
   */
  joinEphemeral(
    sessionId: string,
    listener: (push: StateSyncLogEphemeralPush) => void
  ): StateSyncLogEphemeralMembership
}
