import type { StateSyncLogEntry } from "../contracts/connection"
import type { StateSyncLogJSONValue } from "../contracts/json"
import { chunkToBytes } from "../encoding/chunkAssembly"
import { encodeMissingChunks } from "../encoding/chunks"
import type { DiskDriver, Outcome } from "./drivers"
import {
  deleteLocalChunk,
  localEntryKey,
  localOutboxKey,
  localOutboxStamp,
  parseLocalKey,
  putLocalChunk,
  putLocalEntry,
  putLocalHead,
  putLocalOutboxTx,
  rebaseLocalOutboxTx,
} from "./localRecords"
import type { StateSyncLogLocalWrite } from "./StateSyncLogLocalPersistence"
import type { StateSyncLogFault } from "./types"

const MIN_RETRY_MS = 1_000
const MAX_RETRY_MS = 30_000
/** Local writes kept in memory while the disk fails. Above it, persistence is given up. */
const MAX_QUEUED_WRITES = 10_000

/**
 * A local write as it waits: a head holds its state, not yet the chunks that travel, which are
 * worked out when it is written (`writeBatch`).
 */
export type QueuedLocalWrite =
  | {
      kind: "head"
      /** Which head of the store it is. */
      version: number
      through: number
      /** Its record (`LocalHead`). */
      bytes: Uint8Array
      /**
       * Its state, as its chunks hold it, with their keys. Null when only what its record says
       * changed (what the server lets this client do): the head is on disk already, or it is
       * not written.
       */
      state: { root: StateSyncLogJSONValue; keys: Set<string> } | null
    }
  | { kind: "entries"; entries: StateSyncLogEntry[] }
  /**
   * A record of the outbox. "outboxRewrite": written again with other bytes (a revisable tx),
   * if it is still there: one that is gone was sent, or handed over, and is not brought back.
   */
  | {
      kind: "outboxAdd" | "outboxRewrite"
      client: string
      seq: number
      stamp: number
      baseIndex: number
      bytes: Uint8Array
    }
  /** The txs of that client with those seqs: the storage deletes by key. */
  | { kind: "outboxRemove"; client: string; seqs: number[] }

type HeadWrite = Extract<QueuedLocalWrite, { kind: "head" }>

/** Where the queue of local writes is. */
type DiskPhase =
  | { kind: "idle" }
  /** Something was queued in this turn: it is written in a microtask. */
  | { kind: "scheduled" }
  | {
      kind: "writing"
      /** What it writes was dropped meanwhile: it is not tried again, and says nothing. */
      fenced: boolean
      batch: QueuedLocalWrite[]
    }
  /** The last write failed: the queue waits to be tried again. */
  | { kind: "retrying"; timer: ReturnType<typeof setTimeout> }
  /** Given up for this session: nothing more is written. */
  | { kind: "failed" }
type DiskWrite = Extract<DiskPhase, { kind: "writing" }>

/** What the queue needs of the document it writes for. */
type Host = {
  /** Runs a handler of the document: what a timer or a microtask of the queue sets off. */
  input(run: () => void): void
  /**
   * The history the document is on (`localHistory`): the generation of the store and the
   * incarnation of the document. Known before anything is queued.
   */
  history(): string
  reportFault(fault: StateSyncLogFault): void
  disposed(): boolean
  /** Monotonic outbox timestamp for this document (defaults to shared clock). */
  stamp?(): number
}

/**
 * The copy of a document in local persistence, as this session writes it: the queue of what
 * waits to be written, one batch at a time, and what the session knows of what is stored.
 * What is read from the copy, and what a deletion or a replaced history take from it, is the
 * business of the document.
 */
export class LocalCopy {
  /** Where the queue is. */
  private phase: DiskPhase = { kind: "idle" }
  private retryMs = MIN_RETRY_MS
  /** What waits to be written. */
  private writes: QueuedLocalWrite[] = []

  constructor(
    private readonly local: DiskDriver,
    private readonly host: Host
  ) {}

  /** Given up for this session: nothing more is written. */
  get failed(): boolean {
    return this.phase.kind === "failed"
  }

  /** The copy could not be read: nothing is written over it by this session. */
  giveUp(): void {
    this.phase = { kind: "failed" }
  }

  /**
   * Calls `then` once everything queued so far is written (with true), or once a write failed
   * and the queue waits to try again, or was given up on (with false).
   */
  whenPersisted(then: (written: boolean) => void): void {
    const say = () => then(this.phase.kind !== "retrying" && this.phase.kind !== "failed")
    // The disk says when: what does not go in a batch (what a deletion or a replaced history
    // takes away) is waited for too. A batch that is scheduled gets to the disk first: its
    // microtask was queued before this one
    if (this.phase.kind !== "scheduled") this.local.whenIdle(say)
    else queueMicrotask(() => this.host.input(() => this.local.whenIdle(say)))
  }

  /** Queues a write. It goes in a microtask, with whatever else is queued by then. */
  queue(write: QueuedLocalWrite): void {
    if (this.phase.kind === "failed") return
    this.writes.push(write)
    // otherwise whatever is going on takes it when it ends
    if (this.phase.kind !== "idle") return
    this.phase = { kind: "scheduled" }
    queueMicrotask(() => this.host.input(() => this.flush()))
  }

  /** One batch at a time: the next one waits for the write in course. */
  private flush(): void {
    const disk = this.phase
    if (disk.kind === "writing") return
    if (disk.kind === "retrying") clearTimeout(disk.timer)
    const batch = this.writes
    this.writes = []
    if (batch.length === 0 || disk.kind === "failed") {
      if (disk.kind !== "failed") this.phase = { kind: "idle" }
      return
    }
    // known before anything is queued: from the local copy, or from the store
    const history = this.host.history()
    const write: DiskWrite = { kind: "writing", fenced: false, batch }
    this.phase = write
    this.writeBatch(batch, history, write)
  }

  /** A batch was written, or could not be: the next one goes, or this one is tried again. */
  private onWritten(batch: QueuedLocalWrite[], write: DiskWrite, result: Outcome<void>): void {
    // the next write can go, whatever became of this one
    this.phase = { kind: "scheduled" }
    if (!("error" in result)) {
      this.retryMs = MIN_RETRY_MS
      this.flush()
      return
    }
    this.host.reportFault({ kind: "persistence", error: result.error })
    if (write.fenced) {
      // what it was writing has been dropped since: it is not written again
      this.flush()
      return
    }
    if (this.host.disposed() || batch.length + this.writes.length > MAX_QUEUED_WRITES) {
      // given up: the copy on disk stays as it was, older but whole
      this.phase = { kind: "failed" }
      this.flush()
      return
    }
    // a batch is all or nothing, so writing it again later is safe
    this.writes = [...batch, ...this.writes]
    this.phase = {
      kind: "retrying",
      timer: setTimeout(() => this.host.input(() => this.flush()), this.retryMs),
    }
    this.retryMs = Math.min(this.retryMs * 2, MAX_RETRY_MS)
  }

  /**
   * Drops what was waiting to be written. The write in course is not tried again if it fails
   * and writes nothing if it has not got to the disk yet: what they hold is of a history, or of
   * a document, that is gone. Whatever is asked of the disk after this goes behind that write.
   *
   * @returns The keys of the records of txs that were to leave the disk in what is dropped:
   *   the log decided them, or they were handed over, and whoever cleans the copy next is not
   *   to take them for work that was never sent.
   */
  fence(): Set<string> {
    const decided = new Set<string>()
    const dropped =
      this.phase.kind === "writing" ? [...this.phase.batch, ...this.writes] : this.writes
    if (dropped.length > 0) {
      const history = this.host.history()
      for (const write of dropped) {
        if (write.kind === "outboxRemove") {
          for (const seq of write.seqs) decided.add(localOutboxKey(history, write.client, seq))
        } else if (write.kind === "entries") {
          for (const { client, seq } of write.entries) {
            decided.add(localOutboxKey(history, client, seq))
          }
        }
      }
    }
    this.writes = []
    const disk = this.phase
    if (disk.kind === "retrying") {
      clearTimeout(disk.timer)
      this.phase = { kind: "idle" }
    } else if (disk.kind === "writing") {
      disk.fenced = true
    }
    return decided
  }

  /**
   * The store is behind what this copy holds of its history, which is so of a history that
   * is gone: the head and the entries go, and the txs that were never sent stay, with nothing
   * known of the log they were written on (their base goes to 0). In one transaction, behind
   * the write in course: the ones of this session that had not got to the disk are written
   * with it, and the ones the old log had decided go with it too.
   *
   * @param unsent What this session has pending.
   */
  rebase(
    unsent: readonly { client: string; seq: number; bytes: Uint8Array }[],
    done: (outcome: Outcome<void>) => void
  ): void {
    const history = this.host.history()
    const stamp = this.host.stamp ?? localOutboxStamp
    const decided = this.fence()
    this.local.readWrite((records) => {
      const writes: StateSyncLogLocalWrite[] = []
      const mine = new Map(
        unsent.map((tx) => [localOutboxKey(history, tx.client, tx.seq), tx] as const)
      )
      for (const { key, bytes } of records) {
        const parsed = parseLocalKey(key)
        // the chunks are shared: they are left for whoever writes the copy next
        if (parsed === null || parsed.kind === "chunk" || parsed.history !== history) {
          continue
        }
        // with the bytes this session holds: those on disk may be older ones of a revisable tx
        const rebased =
          parsed.kind === "outbox" && !decided.has(key)
            ? rebaseLocalOutboxTx(key, bytes, mine.get(key)?.bytes)
            : null
        if (rebased === null) {
          writes.push({ kind: "delete", key })
        } else {
          writes.push(rebased)
          mine.delete(key)
        }
      }
      for (const { client, seq, bytes } of mine.values()) {
        writes.push(putLocalOutboxTx(history, client, seq, stamp(), 0, bytes))
      }
      return writes
    }, done)
  }

  /**
   * Writes a batch as records, under the history it was queued in. What a head does is
   * decided against the keys the storage holds, read in the transaction that writes, and
   * nothing is remembered of what was seen before: another tab on the same storage may have
   * written a later head meanwhile, or the same one.
   *
   * The head on disk only goes forward: a head is written when the storage has none of its
   * history, or an earlier one. It is written with the chunks of it the storage lacks, and
   * with it go the heads before it, the entries it covers and the chunks it does not use (these
   * stay while there is a head of another history, which may be using them). An entry is
   * written whatever the head is: one the head covers is not read, and goes with the next head.
   */
  private writeBatch(batch: QueuedLocalWrite[], history: string, write: DiskWrite): void {
    const whole = batch.findLast(
      (item): item is HeadWrite => item.kind === "head" && item.state !== null
    )
    const hasHead = batch.some((item) => item.kind === "head")
    const hasRewrite = batch.some((item) => item.kind === "outboxRewrite")

    const plan = (keys: string[]) => {
      if (write.fenced) return []
      const writes: StateSyncLogLocalWrite[] = []
      const through = hasHead ? planHeadWrites(batch, whole, history, keys, writes) : -1
      const present = hasRewrite ? new Set(keys) : null
      planBatchWrites(batch, history, through, writes, present)
      return writes
    }
    this.local.write(
      hasHead || hasRewrite ? { read: "keys", plan } : { read: "nothing", plan: () => plan([]) },
      (outcome) => this.onWritten(batch, write, outcome)
    )
  }

  /**
   * The head on disk cannot be read (its record, or a chunk of it): it goes, with every chunk,
   * so that the next head is written whole whatever version it is. The entries and what is
   * unsent stay.
   */
  dropHead(): void {
    this.local.write(
      {
        read: "keys",
        plan: (keys) =>
          keys
            .filter((key) => {
              const kind = parseLocalKey(key)?.kind
              return kind === "head" || kind === "chunk"
            })
            .map((key) => ({ kind: "delete", key })),
      },
      (outcome) => {
        if ("error" in outcome) this.host.reportFault({ kind: "persistence", error: outcome.error })
      }
    )
  }

  /** The queue that waits to be tried again is tried now. */
  retryNow(): void {
    if (this.phase.kind === "retrying") this.flush()
  }
}

/** Plans head, chunk, and superseded-entry writes against the keys currently in storage. */
function planHeadWrites(
  batch: QueuedLocalWrite[],
  whole: HeadWrite | undefined,
  history: string,
  keys: string[],
  writes: StateSyncLogLocalWrite[]
): number {
  const chunks = new Set<string>()
  const entries: number[] = []
  const heads: string[] = []
  let version = -1
  let otherHistory = false

  for (const key of keys) {
    const parsed = parseLocalKey(key)
    if (parsed === null) continue
    if (parsed.kind === "chunk") chunks.add(parsed.key)
    else if (parsed.kind === "head" && parsed.history !== history) otherHistory = true
    else if (parsed.kind === "head") {
      heads.push(key)
      version = Math.max(version, parsed.version)
    } else if (parsed.kind === "entry" && parsed.history === history) {
      entries.push(parsed.index)
    }
  }

  if (whole?.state && whole.version > version) {
    const { root, keys } = whole.state
    const through = whole.through
    // a chunk that is there is taken to have what is under it: the others are written
    for (const [key, text] of encodeMissingChunks(root, (key) => chunks.has(key))) {
      writes.push(putLocalChunk(key, chunkToBytes(text)))
    }
    // with what its record said last: a later head of the batch that came without its state is
    // not written, and says nothing of this one
    const record = lastRecordOf(batch, whole.version) ?? whole
    writes.push(putLocalHead(history, record.version, record.bytes))
    for (const key of heads) writes.push({ kind: "delete", key })
    for (const index of entries) {
      if (index <= through) writes.push({ kind: "delete", key: localEntryKey(history, index) })
    }
    if (!otherHistory) {
      for (const key of chunks) if (!keys.has(key)) writes.push(deleteLocalChunk(key))
    }
    return through
  }

  // the head that is there, with what its record says now
  const record = lastRecordOf(batch, version)
  if (record?.state === null) writes.push(putLocalHead(history, record.version, record.bytes))
  return -1
}

/**
 * @param present The keys the storage holds, as the batch found them, when the batch has
 *   rewrites: kept up to date as the batch adds and deletes, so that a rewrite only goes where
 *   the record is.
 */
function planBatchWrites(
  batch: QueuedLocalWrite[],
  history: string,
  through: number,
  writes: StateSyncLogLocalWrite[],
  present: Set<string> | null = null
): void {
  for (const write of batch) {
    switch (write.kind) {
      case "entries":
        for (const entry of write.entries) {
          if (entry.index > through) writes.push(putLocalEntry(history, entry))
          // if it was left unsent on this device, by this session or by another one, it is not
          // any longer: nobody inherits a tx whose entry is here
          const key = localOutboxKey(history, entry.client, entry.seq)
          writes.push({ kind: "delete", key })
          present?.delete(key)
        }
        break
      case "outboxAdd":
      case "outboxRewrite": {
        const key = localOutboxKey(history, write.client, write.seq)
        if (write.kind === "outboxAdd") present?.add(key)
        else if (!present?.has(key)) break
        const { client, seq, stamp, baseIndex, bytes } = write
        writes.push(putLocalOutboxTx(history, client, seq, stamp, baseIndex, bytes))
        break
      }
      case "outboxRemove":
        for (const seq of write.seqs) {
          const key = localOutboxKey(history, write.client, seq)
          writes.push({ kind: "delete", key })
          present?.delete(key)
        }
        break
    }
  }
}

/** The last record the batch has of that head, if it has any. */
function lastRecordOf(batch: QueuedLocalWrite[], version: number): HeadWrite | undefined {
  for (let i = batch.length - 1; i >= 0; i--) {
    const write = batch[i]
    if (write.kind === "head" && write.version === version) return write
  }
  return undefined
}
