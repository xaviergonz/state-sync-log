import {
  DEFAULT_MAX_ENTRY_BYTES,
  DEFAULT_MAX_EPHEMERAL_STATE_BYTES,
  DEFAULT_MAX_EPHEMERAL_STATE_KEYS,
  DEFAULT_WINDOW_MS,
  HEAD_READ_ATTEMPTS,
  type StateSyncLogBlob,
  type StateSyncLogConnection,
  type StateSyncLogEntry,
  type StateSyncLogPush,
} from "../contracts/connection"
import { StateSyncLogError } from "../contracts/error"
import type { StateSyncLogJSONObject, StateSyncLogJSONValue } from "../contracts/json"
import {
  assembleChunks,
  chunkFromBytes,
  chunkToBytes,
  fetchChunks,
  isChunkMissing,
} from "../encoding/chunkAssembly"
import { encodeMissingChunks } from "../encoding/chunks"
import { CODEC_ID, merkleRoot } from "../encoding/chunkTree"
import { encodeDocSnapshot } from "../encoding/docSnapshot"
import { cloneValue } from "../ops/valueDomain"
import { callLogging } from "../utils/callLogging"
import { generateID } from "../utils/id"
import { EphemeralRooms } from "./ephemeralRooms"
import { StateSyncLogMemoryStoreStorage } from "./StateSyncLogMemoryStoreStorage"
import type { StateSyncLogStoreStorage } from "./StateSyncLogStoreStorage"
import { createStoreConnection, readBlobs } from "./storeConnection"
import { checkDocId, checkHistoryId, MAX_READ_BYTES } from "./storeValidation"

export type StateSyncLogStoreOptions = {
  /** In memory by default. */
  storage?: StateSyncLogStoreStorage
  /** How long a blob lives without a commit that keeps it, or after one that drops it. 10 minutes. */
  blobGraceMs?: number
  /** 1 MB. */
  maxEntryBytes?: number
  /**
   * The bytes of one value of the ephemeral state (state-sync-log/ephemeral), which is never
   * saved: what a session shows under a key. 8 KB by default.
   */
  maxEphemeralStateBytes?: number
  /**
   * The keys a session shows something under at once, in the ephemeral state of a document.
   * 64 by default. The store holds them in memory: sessions x keys x bytes at most.
   */
  maxEphemeralStateKeys?: number
  /**
   * How long a session is remembered after its last tx, which is how long a client can stay
   * offline with edits to send: a commit forgets the ones that wrote before that, and what a
   * client wrote before a forgotten session did, and never sent, is not taken any more
   * (algorithm.md section 3). 90 days by default.
   *
   * `Infinity`: no session is forgotten, so no unsent work ever expires, at the cost of one
   * writer row kept forever per session that ever wrote (about 57 bytes each in SQLite): the
   * store grows with past sessions.
   */
  offlineWindowMs?: number
  /**
   * Clock, for tests.
   * @internal
   */
  now?: () => number
}

export type StateSyncLogCommittedState<State = StateSyncLogJSONValue> = {
  state: State
  /** The version of the code that committed it: the shape `state` is in. */
  version: number
  /** Entries of the log after the commit, which `state` does not have. 0: it is the latest. */
  uncommittedEntries: number
  /** The last entry of the log. It only grows: another one means something was written. */
  lastIndex: number
  /** Changes with every commit. */
  headVersion: number
  /** The version of the code a reader needs at least. It changes without a commit or an entry. */
  requiredVersion: number
  /**
   * The generation of the store: another one after a backup was restored
   * (`resetGeneration`), when the numbers above may repeat for a document that is not the same.
   */
  generation: string
  /**
   * The incarnation of the document: another one after it was deleted and created again under
   * the same id, or its data alone was taken back (`resetIncarnation`), when the numbers above
   * may repeat too.
   */
  incarnation: string
}

const SNAPSHOT_READ_LIMIT = 500
type Listener = (push: StateSyncLogPush) => void

/** A sweep is this long after the blobs it is for expire, so that none is missed by a moment. */
const BLOB_SWEEP_MARGIN_MS = 1000
/** The longest delay a timer takes. */
const MAX_TIMER_MS = 2 ** 31 - 1

function checkNonNegativeFinite(value: number, name: string): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new TypeError(`${name} must be a non-negative finite number`)
  }
  return value
}

function checkNonNegative(value: number, name: string): number {
  if (Number.isNaN(value) || value < 0) {
    throw new TypeError(`${name} must be a non-negative number`)
  }
  return value
}

function checkPositiveFinite(value: number, name: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new TypeError(`${name} must be a positive finite number`)
  }
  return value
}

function checkPositiveCount(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${name} must be a positive integer`)
  }
  return value
}

/**
 * The server side: the store contract of algorithm.md section 1 over a pluggable storage. It
 * never interprets what it stores, and knows nothing about users or transports.
 */
export class StateSyncLogStore {
  /** @internal */
  readonly storage: StateSyncLogStoreStorage
  /** @internal */
  readonly blobGraceMs: number
  /** @internal */
  readonly maxEntryBytes: number
  /** @internal */
  readonly maxEphemeralStateBytes: number
  /** @internal */
  readonly maxEphemeralStateKeys: number
  /**
   * What the sessions of each document show, in memory.
   * @internal
   */
  readonly ephemeral: EphemeralRooms
  /** @internal */
  readonly offlineWindowMs: number
  /** @internal */
  readonly now: () => number
  private readonly listeners = new Map<string, Set<Listener>>()
  /**
   * The documents with a call that failed in the storage and may have been written all the
   * same, as when the answer of a database is lost: nobody was told of what it wrote.
   *
   * @internal
   */
  readonly inDoubt = new Map<string, { suppressed: boolean }>()
  private storedGeneration: Promise<string> | null = null
  /**
   * The timer of the next sweep, while there is one. `owed`: something that expires was written
   * after it was set, and one more sweep is owed after it.
   */
  private sweep: { timer: ReturnType<typeof setTimeout>; owed: boolean } | null = null
  private disposed = false

  constructor(options: StateSyncLogStoreOptions = {}) {
    this.storage = options.storage ?? new StateSyncLogMemoryStoreStorage()
    this.blobGraceMs = checkNonNegativeFinite(options.blobGraceMs ?? 10 * 60 * 1000, "blobGraceMs")
    this.maxEntryBytes = checkPositiveFinite(
      options.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES,
      "maxEntryBytes"
    )
    this.maxEphemeralStateBytes = checkPositiveCount(
      options.maxEphemeralStateBytes ?? DEFAULT_MAX_EPHEMERAL_STATE_BYTES,
      "maxEphemeralStateBytes"
    )
    this.maxEphemeralStateKeys = checkPositiveCount(
      options.maxEphemeralStateKeys ?? DEFAULT_MAX_EPHEMERAL_STATE_KEYS,
      "maxEphemeralStateKeys"
    )
    this.ephemeral = new EphemeralRooms(this.maxEphemeralStateBytes, this.maxEphemeralStateKeys)
    this.offlineWindowMs = checkNonNegative(
      options.offlineWindowMs ?? DEFAULT_WINDOW_MS,
      "offlineWindowMs"
    )
    this.now = options.now ?? Date.now
    // for what an earlier run left in a persistent storage
    if (options.storage !== undefined) this.blobsWillExpire()
  }

  /**
   * Stops the timer of the store, which deletes the uploads nothing kept. Call it when the
   * server stops. It closes nothing else: neither the storage nor the connections.
   */
  dispose(): void {
    this.disposed = true
    if (this.sweep !== null) clearTimeout(this.sweep.timer)
    this.sweep = null
  }

  /** Fails with "alreadyExists" if there is already a document with that id. */
  async createDoc<State extends object = StateSyncLogJSONObject>(options: {
    initialState: State
    /**
     * Random if missing. The id of a document that was deleted can be given again: the new
     * document has another incarnation, and the clients of the old one stop with
     * "historyReplaced" instead of taking it for theirs.
     */
    docId?: string
    /** The version of the code that creates it (algorithm.md section 7). 1 by default. */
    version?: number
  }): Promise<StateSyncLogStoreDoc> {
    const state = cloneValue(options.initialState as StateSyncLogJSONValue)
    if (state === null || typeof state !== "object") {
      throw new TypeError("the initial state must be an object or an array")
    }
    const docId = options.docId ?? generateID()
    checkDocId(docId)
    const version = options.version ?? 1
    if (!Number.isSafeInteger(version) || version < 1) {
      throw new TypeError("a version is a positive integer")
    }
    if ((await this.storage.getHead(docId)) !== null) throw new StateSyncLogError("alreadyExists")

    const chunks = encodeMissingChunks(state, () => false)
    const blobs = [...chunks].map(([key, text]) => ({ key, bytes: chunkToBytes(text) }))
    // with the document, in the storage's own step: nothing here is sent over a network
    try {
      await this.storage.createDoc(docId, {
        root: merkleRoot(state),
        codecId: CODEC_ID,
        version: version,
        incarnation: generateID(),
        blobs,
      })
    } catch (error) {
      // a storage that staged the blobs with an expiry leaves them to the sweep
      this.blobsWillExpire()
      throw error
    }
    this.ephemeral.end(docId)
    return new StateSyncLogStoreDoc(this, docId)
  }

  /**
   * The id of the data of this store, which its clients compare with the one they knew. Made
   * the first time a store is opened over a storage, and kept there.
   *
   * @internal
   */
  generation(): Promise<string> {
    this.storedGeneration ??= this.askGeneration(false)
    return this.storedGeneration
  }

  /**
   * Gives the store a generation it never had. To call once after restoring a backup of its
   * storage (or taking any of its data back in another way), with every server over that
   * storage stopped, before they start again.
   */
  async resetGeneration(): Promise<void> {
    this.storedGeneration = this.askGeneration(true)
    await this.storedGeneration
    for (const docId of [...this.listeners.keys()]) this.toldToRead(docId)
  }

  /**
   * Whoever listens to the document reads it: what was in doubt about it is not any longer, as
   * after its history was replaced.
   *
   * @internal
   */
  toldToRead(docId: string): void {
    this.clearInDoubt(docId)
    this.notify(docId, { kind: "behind" })
  }

  private askGeneration(replace: boolean): Promise<string> {
    const asked = this.storage
      .generation({ candidate: generateID(), replace })
      .then((id) => checkHistoryId(id, "generation"))
    asked.catch(() => {
      if (this.storedGeneration === asked) this.storedGeneration = null
    })
    return asked
  }

  /**
   * The incarnation of the document under `docId` now, or null if there is none. Reads that
   * alone, and changes nothing: what a protocol server binds the connection it opens to.
   */
  async incarnationOf(docId: string): Promise<string | null> {
    checkDocId(docId)
    return (await this.storage.getHead(docId))?.incarnation ?? null
  }

  /** Synchronous and unchecked: returns a handle even if the document does not exist. */
  doc(docId: string): StateSyncLogStoreDoc {
    checkDocId(docId)
    return new StateSyncLogStoreDoc(this, docId)
  }

  /**
   * Deletes the blobs that have expired, of every document. Resolves with whether it could.
   * @internal
   */
  async sweepBlobs(now: number): Promise<boolean> {
    return this.storage.deleteExpiredBlobs(now).then(
      () => true,
      () => false
    )
  }

  /**
   * Blobs were written that expire a grace period from now: a sweep is due then, also if
   * nothing else happens in the store. One timer at most, and none while nothing is to expire.
   * @internal
   */
  blobsWillExpire(): void {
    if (this.disposed) return
    if (this.sweep !== null) {
      this.sweep.owed = true
      return
    }
    this.sweep = { timer: this.sweepIn(this.blobGraceMs + BLOB_SWEEP_MARGIN_MS), owed: false }
  }

  private sweepIn(remainingMs: number): ReturnType<typeof setTimeout> {
    const delay = Math.min(remainingMs, MAX_TIMER_MS)
    const leftAfter = remainingMs - delay
    const timer = setTimeout(async () => {
      const { sweep } = this
      // disposed of
      if (sweep === null) return
      if (leftAfter > 0) {
        sweep.timer = this.sweepIn(leftAfter)
        return
      }
      const swept = await this.sweepBlobs(this.now())
      this.sweep = null
      if (sweep.owed || !swept) this.blobsWillExpire()
    }, delay)
    // it does not keep a Node process running by itself
    ;(timer as { unref?: () => void }).unref?.()
    return timer
  }

  /** @internal */
  subscribe(docId: string, listener: Listener): () => void {
    let listeners = this.listeners.get(docId)
    if (!listeners) {
      listeners = new Set()
      this.listeners.set(docId, listeners)
    }
    listeners.add(listener)
    return () => {
      const current = this.listeners.get(docId)
      current?.delete(listener)
      if (current?.size === 0) {
        this.listeners.delete(docId)
        this.clearInDoubt(docId)
      }
    }
  }

  /** @internal */
  isListenedTo(docId: string): boolean {
    return this.listeners.has(docId)
  }

  /** @internal */
  clearInDoubt(docId: string): void {
    this.inDoubt.delete(docId)
  }

  /**
   * A call that writes failed in the storage. Unless the storage refused it, it may be written:
   * whoever listens reads, and finds out.
   *
   * @internal
   */
  failed(docId: string, error: unknown): void {
    const refused = error instanceof StateSyncLogError && error.code !== "unavailable"
    if (refused || !this.isListenedTo(docId)) return
    const doubt = this.inDoubt.get(docId)
    if (doubt !== undefined) {
      doubt.suppressed = true
      return
    }
    this.inDoubt.set(docId, { suppressed: false })
    this.notify(docId, { kind: "behind" })
  }

  /**
   * The storage answered a read that started after `doubt` did: what was in doubt then is
   * there to be read, or is not. Whoever was told while the storage failed is told again.
   *
   * @internal
   */
  answered(docId: string, doubt: { suppressed: boolean } | undefined): void {
    if (doubt === undefined || this.inDoubt.get(docId) !== doubt) return
    this.inDoubt.delete(docId)
    if (doubt.suppressed) this.notify(docId, { kind: "behind" })
  }

  /** @internal */
  notify(docId: string, push: StateSyncLogPush): void {
    const listeners = this.listeners.get(docId)
    if (!listeners) return
    // a subscriber that throws must not break the call that caused the push
    for (const listener of [...listeners]) callLogging(listener, push)
  }
}

/**
 * Whether two heads read of a document are the same one. A document deleted and created again
 * under the same id may have a head of the same version, of another incarnation.
 */
const sameHead = (
  a: { headVersion: number; incarnation: string },
  b: { headVersion: number; incarnation: string }
) => a.headVersion === b.headVersion && a.incarnation === b.incarnation

/** A document as seen from the store, which knows nothing about what is in it. */
export class StateSyncLogStoreDoc {
  /** @internal */
  constructor(
    private readonly store: StateSyncLogStore,
    readonly docId: string
  ) {}

  /**
   * A direct connection to this document, within the same process. It may always read. With
   * `readOnly` it may do nothing else: writing transactions and committing snapshots fail with
   * "unauthorized". Arguments are checked, so a server can pass on what it received from the
   * network.
   */
  createConnection(options: { readOnly?: boolean } = {}): StateSyncLogConnection {
    return createStoreConnection(this.store, this.docId, options.readOnly === true)
  }

  async exists(): Promise<boolean> {
    return (await this.store.storage.getHead(this.docId)) !== null
  }

  /**
   * The state of the last commit: no validator runs and no op is applied. `State` is what the
   * caller says it is: nothing checks it.
   */
  async readCommittedState<State extends object = StateSyncLogJSONObject>(): Promise<
    StateSyncLogCommittedState<State>
  > {
    const { storage } = this.store
    const read = new Map<string, unknown>()
    const fetch = async (keys: string[]) =>
      (await readBlobs(storage, this.docId, keys)).map(chunkFromBytes)
    const generation = await this.store.generation()
    let info = await storage.getHead(this.docId)
    for (let attempt = 1; ; attempt++) {
      if (!info) throw new StateSyncLogError("notFound")
      try {
        const state = await assembleChunks(info.root, fetch, undefined, read)
        return {
          generation,
          incarnation: info.incarnation,
          state: state as State,
          version: info.version,
          uncommittedEntries: info.lastIndex - info.through,
          lastIndex: info.lastIndex,
          headVersion: info.headVersion,
          requiredVersion: info.requiredVersion,
        }
      } catch (error) {
        if (!isChunkMissing(error)) throw error
        const now = await storage.getHead(this.docId)
        if (now === null) throw new StateSyncLogError("notFound")
        if (attempt >= HEAD_READ_ATTEMPTS || sameHead(now, info)) throw error
        info = now
      }
    }
  }

  /**
   * Everything it takes to work out the state of the document as it is now, in bytes to hand
   * to `StateSyncLogDoc.readState` wherever the code that knows the data runs: the last commit
   * and the log after it. No validator runs and no op is applied.
   */
  async readSnapshot(): Promise<Uint8Array> {
    const { docId } = this
    const { storage } = this.store
    for (let attempt = 1; ; attempt++) {
      const head = await storage.getHead(docId)
      if (!head) throw new StateSyncLogError("notFound")
      const blobs: StateSyncLogBlob[] = []
      const fetch = async (keys: string[]) => {
        const read = await readBlobs(storage, docId, keys)
        const texts = read.map(chunkFromBytes)
        read.forEach((bytes, i) => {
          if (bytes !== null) blobs.push({ key: keys[i], bytes })
        })
        return texts
      }
      try {
        await fetchChunks(head.root, fetch)
      } catch (error) {
        if (!isChunkMissing(error)) throw error
        const now = await storage.getHead(docId)
        if (now === null) throw new StateSyncLogError("notFound")
        if (attempt < HEAD_READ_ATTEMPTS && !sameHead(now, head)) continue
        throw error
      }
      const entries: StateSyncLogEntry[] = []
      let consistent = true
      let after = head.through
      while (consistent && after < head.lastIndex) {
        const limit = Math.min(SNAPSHOT_READ_LIMIT, head.lastIndex - after)
        const { log } = await storage.sync(docId, {
          version: null,
          write: false,
          at: { incarnation: head.incarnation, headVersion: head.headVersion, after },
          limit,
          maxBytes: MAX_READ_BYTES,
          maxBlobKeys: 0,
          clients: [],
        })
        consistent = log !== null && log.head === null
        if (!consistent || log === null) break
        if (log.entries.length === 0) {
          throw new StateSyncLogError("unavailable", "the document log ended before its last index")
        }
        entries.push(...log.entries)
        after = log.entries[log.entries.length - 1].index
      }
      if (consistent) {
        return encodeDocSnapshot({ docId, head: { ...head, lastIndex: after }, blobs, entries })
      }
      if (attempt >= HEAD_READ_ATTEMPTS) {
        throw new StateSyncLogError("unavailable", "the document changed while it was read")
      }
    }
  }

  /**
   * Sets the version of the code a client needs to write to the document, also to a lower one.
   * Once a client of that version has committed, a lower one fails with "invalidValue".
   */
  async setRequiredVersion(version: number): Promise<void> {
    if (!Number.isSafeInteger(version) || version < 1) {
      throw new TypeError("a version is a positive integer")
    }
    const { store, docId } = this
    let result: { changed: boolean; incarnation: string }
    try {
      result = await store.storage.setRequiredVersion(docId, version)
    } catch (error) {
      store.failed(docId, error)
      throw error
    }
    if (result.changed) {
      const { incarnation } = result
      store.notify(docId, { kind: "versionRequired", requiredVersion: version, incarnation })
    }
  }

  /**
   * Deletes the head, the log and the blobs, and tells the connected documents. The id can be
   * given to a new document afterwards.
   */
  async delete(): Promise<void> {
    let deleted: { incarnation: string }
    try {
      deleted = await this.store.storage.deleteDoc(this.docId)
    } catch (error) {
      this.store.failed(this.docId, error)
      throw error
    }
    this.store.clearInDoubt(this.docId)
    this.store.notify(this.docId, { kind: "deleted", incarnation: deleted.incarnation })
    this.store.ephemeral.end(this.docId)
  }

  /**
   * Gives the document an incarnation it never had. To call once after taking the data of this
   * document alone back (restoring its records from a backup): its clients stop with
   * "historyReplaced", and the clients of other documents go on. The uploads made for the
   * incarnation it had, which no head keeps, are deleted, and writes made for it are refused.
   */
  async resetIncarnation(): Promise<void> {
    const { store, docId } = this
    try {
      await store.storage.resetIncarnation(docId, generateID())
    } catch (error) {
      store.failed(docId, error)
      throw error
    }
    store.toldToRead(docId)
    store.ephemeral.end(docId)
  }
}
