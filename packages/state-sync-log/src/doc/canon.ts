import type { StateSyncLogEntry, StateSyncLogHead } from "../contracts/connection"
import type { StateSyncLogJSONValue } from "../contracts/json"
import { collectChunkKeys } from "../encoding/chunks"
import { merkleRoot } from "../encoding/chunkTree"
import { decodeEntry, type Tx } from "../encoding/codec"
import type { StateSyncLogOp } from "../ops/ops"
import type { Rules, TxResult } from "./rules"

/** Count and byte commits land on multiples of it, so racing clients build identical heads. */
const VERIFY_STRIDE = 64
const KEPT_SNAPSHOTS = 16

/** The canonical side at one index: what a commit through that index needs. */
export type Snapshot<State> = {
  index: number
  /** In the shape of this code. */
  state: State
  /** The client that wrote the entry at `index`, if it is a tx. */
  author: string | null
  /** The bytes of the entries read up to `index`. */
  bytes: number
  /** How many times the client had started from a head when it was taken. */
  epoch: number
}

/** A commit this client is registering, so that its head is recognised when it comes back. */
export type OwnCommit = {
  root: string
  through: number
  keys: Set<string>
  /** The state it commits: the one at `through`. */
  state: StateSyncLogJSONValue
  /** `entryBytes` at `through`. */
  bytes: number
}

/**
 * What a client knows of the chunks of the head: the keys of every one of them, the root they
 * hang from (a head adopted without holding its state: what it takes to work the keys out), or
 * nothing (a document made from its local copy, which does not say what the head is made of).
 */
export type HeadChunks = {
  /** The chunk its state hangs from. */
  root: string
  /** The keys of all of its chunks, once they have been worked out. */
  keys: Set<string> | null
} | null

/** What the log says of an entry, before anything is done with it. */
export type EntryRead =
  /** It takes newer code to read it: the version, or null for a format this code cannot read. */
  | { requires: number | null }
  /** Not a tx: it only moves the log on. */
  | { tx: null }
  /** It goes on the state, if the rules take it. */
  | { tx: Tx }

/** How a head that changed under this client was taken (`Canon.adoptInPlace`). */
export type Adopted =
  /** Not in place: the client starts again from it. */
  | "no"
  /** Not in place either, and what this client holds disagrees with it. */
  | "diverged"
  /**
   * In place. `upgraded`: it is the head that upgrades the document to the version of this
   * code. `state`: its state, if this client holds it.
   */
  | { upgraded: boolean; state: StateSyncLogJSONValue | null }

/**
 * The canonical side of a document: what every client that is up to date agrees on. A pure
 * function of the head it started from and the log up to `cursor`, with what it knows of the
 * head the store has now. Nothing here knows of the connection, the disk or what this session
 * has pending: the document writes to it only through its methods.
 *
 * The head and every entry after it are of one version of the code (`headCode`). When that is
 * the one of this code, the document is this code's to read and write. When it is an older
 * one, this client is upgrading it (algorithm.md section 7): it takes the log there is to its
 * end, which nobody can add to meanwhile, and commits what that leaves as a head of its own
 * version. Until that head is the head, what is here is only what it will hold.
 */
export class Canon<State extends object> {
  /** In the shape of this code. */
  private _state!: State
  /**
   * While upgrading over a migration: the same state in the shape of the head, which is the
   * one the txs of the log are written for. Null otherwise: `state` is it.
   */
  private raw: StateSyncLogJSONValue | null = null
  private _codecId!: string
  /** The highest index processed, with every index before it. */
  private _cursor = 0
  /** The client that wrote the entry at `cursor`, if it is a tx. */
  private _lastAuthor: string | null = null
  /** The canonical side at the latest stride boundaries, to commit there and to check heads. */
  private readonly snapshots = new Map<number, Snapshot<State>>()
  /** Goes up each time it starts from a head: what was taken before is void. */
  private _epoch = 0

  // --- the head this client is based on ---
  private _headVersion = 0
  /** The version of the code that committed it, which the entries after it are of too. */
  private _headCode = 0
  private _through = 0
  /** What this client knows of the chunks of the head, which a commit has to tell apart. */
  private _headChunks: HeadChunks = null
  /** Bytes of every entry read since the document was loaded. It only goes up. */
  private _entryBytes = 0
  /** What `entryBytes` was at the entry the head covers through, or the closest known below. */
  private _baseBytes = 0

  constructor(private readonly rules: Rules<State>) {}

  get state(): State {
    return this._state
  }

  get codecId(): string {
    return this._codecId
  }

  get cursor(): number {
    return this._cursor
  }

  get lastAuthor(): string | null {
    return this._lastAuthor
  }

  get epoch(): number {
    return this._epoch
  }

  get headVersion(): number {
    return this._headVersion
  }

  get headCode(): number {
    return this._headCode
  }

  get through(): number {
    return this._through
  }

  get headChunks(): HeadChunks {
    return this._headChunks
  }

  get entryBytes(): number {
    return this._entryBytes
  }

  get baseBytes(): number {
    return this._baseBytes
  }

  /** The head is of the version of this code: the document is not to be upgraded. */
  get upgraded(): boolean {
    return this._headCode === this.rules.version
  }

  /** The roots of the chunks this client holds: the state, in each shape it has it in. */
  get held(): StateSyncLogJSONValue[] {
    return [this._state as StateSyncLogJSONValue, ...(this.raw !== null ? [this.raw] : [])]
  }

  // --- where it starts ---

  /** Starts again from a head that was read whole: `state` is in the shape of its code. */
  startFrom(head: StateSyncLogHead, state: StateSyncLogJSONValue): void {
    const { rules } = this
    const frozen = rules.frozen(state as State)
    // before anything changes: a migration that throws leaves this as it was
    const migrates = rules.migratesBetween(head.version, rules.version)
    const migrated = migrates
      ? (rules.migrate(frozen as StateSyncLogJSONValue, head.version, rules.version) as State)
      : frozen
    this._epoch++
    this._state = migrated
    this.raw = migrates ? (frozen as StateSyncLogJSONValue) : null
    this._codecId = head.codecId
    this._cursor = this._through = head.through
    this._lastAuthor = null
    this._headCode = head.version
    this.snapshots.clear()
    this._headVersion = head.headVersion
    this._headChunks = { root: head.root, keys: collectChunkKeys(state) }
    this._baseBytes = this._entryBytes
  }

  // --- replay: `read`, then `apply` or `decidedAs` if it is a tx, then `advance` ---

  /**
   * What the log says of the entry after `cursor` (algorithm.md section 3). Every tx in the
   * log is there once, and after the ones its author wrote before it: the store sees to that
   * when it takes them. And every tx in it was written for the shape the log is in: a client
   * drops what it has unsent of a shape before it instead of sending it (`place`), and
   * one that sends it all the same is outside the contract.
   */
  read(entry: StateSyncLogEntry): EntryRead {
    const tx = decodeEntry(entry)
    if (tx === "newerFormat") return { requires: null }
    if (tx === null) return { tx }
    const { rules } = this
    if (tx.ver > rules.version) return { requires: tx.ver }
    return { tx }
  }

  /** A tx goes on the state, if the rules take it. */
  apply(ops: readonly StateSyncLogOp[]): TxResult<State> {
    let result: TxResult<State>
    if (this.raw !== null) {
      // written for the shape of the head, which this code has a migration ahead of
      const older = this.rules.runOlder(this._state, this.raw, this._headCode, ops)
      this.raw = older.raw
      result = older.result
    } else {
      result = this.rules.run(this._state, ops, "remote", { replayed: true })
    }
    if (result.ok) this._state = result.state
    return result
  }

  /**
   * Whether a tx leaves what its author already worked out, which was on top of
   * `before`: nothing has to be run again for it.
   */
  isOn(before: State): boolean {
    const { rules } = this
    // as plain states: either may be as a batch left it
    return this.raw === null && rules.plain(before) === rules.plain(this._state)
  }

  /** A tx was run by its author on this very state (`isOn`), and left `after`. */
  decidedAs(after: State): void {
    this._state = after
  }

  /** The entry is processed: the log is at it. */
  advance(entry: StateSyncLogEntry, author: string | null): void {
    this._cursor = entry.index
    this._lastAuthor = author
    this._entryBytes += entry.bytes.length
    // an upgrade commits the tip, and nothing else
    if (this._cursor % VERIFY_STRIDE !== 0 || !this.upgraded) return
    this.snapshots.set(this._cursor, this.commitTip())
    if (this.snapshots.size > KEPT_SNAPSHOTS) {
      this.snapshots.delete(this.snapshots.keys().next().value as number)
    }
  }

  /**
   * A batch of entries was replayed. Until here the state, and the ones kept at the stride
   * boundaries the batch went through, may hold wide objects: from here on they are plain.
   */
  settle(): void {
    const { rules } = this
    this._state = rules.plain(this._state)
    for (const snapshot of this.snapshots.values()) snapshot.state = rules.plain(snapshot.state)
  }

  // --- what a commit is made of ---

  /** The tip, as a head of this code holds it. */
  commitTip(): Snapshot<State> {
    return {
      index: this._cursor,
      state: this._state,
      author: this._lastAuthor,
      bytes: this._entryBytes,
      epoch: this._epoch,
    }
  }

  /** The latest stride boundary after the head, if any. */
  strideAfterHead(): Snapshot<State> | undefined {
    let onStride: Snapshot<State> | undefined
    for (const snapshot of this.snapshots.values()) {
      if (snapshot.index > this._through) onStride = snapshot
    }
    return onStride
  }

  /**
   * Whether a commit at `index` would change anything: it covers more of the log, or it is the
   * one that upgrades the document, which covers all of it.
   */
  isCommittable(index: number): boolean {
    return this.upgraded ? index > this._through : index === this._cursor
  }

  // --- the head changed under a client that is past it ---

  /**
   * The store has another head than the one this client is based on. If this client is already
   * past it and agrees with it, only what it knows about the head changes. Otherwise it has to
   * start again from it: a head of another version of the code, or one that disagrees, is
   * canonical.
   *
   * A client that is upgrading the document takes in place the head that upgrades it, its own
   * or the one of another client that got there first. When that head comes right after the one
   * this client is based on, both decided the same log from the same head, so the two hold the
   * same state, or one of them is wrong. After a later head of the older code, it decided part
   * of the log by the older rules, and this client starts again from it.
   *
   * @param own The head this client is registering right now, if it is registering one.
   */
  adoptInPlace(head: StateSyncLogHead, own: OwnCommit | null): Adopted {
    // a head never covers less than the one before: one that does is not adopted as it is
    if (head.through < this._through || head.through > this._cursor) return "no"
    if (head.version !== this.rules.version) return "no"
    if (own !== null && own.through === head.through && own.root === head.root) {
      return this.adoptOwnCommit(head, own)
    }
    const { root } = head
    // an upgrade covers the whole log there was: another cut is not the one this client took
    if (!this.upgraded && head.through !== this._cursor) return "no"
    const snapshot =
      this.snapshots.get(head.through) ??
      (head.through === this._cursor ? this.commitTip() : undefined)
    if (!snapshot) {
      // off the stride and already behind this client: nothing to compare it with
      return this.adoptHead(head, { root, keys: null }, null)
    }
    const state = snapshot.state as StateSyncLogJSONValue
    if (merkleRoot(state) !== root) {
      // a head of the newer code that comes right after this client's own was made from it, and
      // has to agree. One after a later head of the older code decided the log after that one,
      // which this client decides by its own rules: it starts again from it
      if (!this.upgraded && head.headVersion !== this._headVersion + 1) return "no"
      return "diverged"
    }
    return this.adoptHead(head, { root, keys: collectChunkKeys(state) }, state, snapshot.bytes)
  }

  /**
   * The head is the one this client committed. If it is the one that upgrades the document,
   * it covers everything this client has read: "no" when it does not, and this client has to
   * start again from it.
   */
  adoptOwnCommit(head: StateSyncLogHead, own: OwnCommit): Adopted {
    if (!this.upgraded && this._cursor !== head.through) return "no"
    return this.adoptHead(head, { root: own.root, keys: own.keys }, own.state, own.bytes)
  }

  /**
   * @param chunks The keys of its chunks, or the root they hang from.
   * @param state Its state, if this client holds it.
   * @param bytes What `entryBytes` was at the entry the head covers through, if it is known.
   */
  private adoptHead(
    info: StateSyncLogHead,
    chunks: NonNullable<HeadChunks>,
    state: StateSyncLogJSONValue | null,
    bytes?: number
  ): Adopted {
    const upgraded = !this.upgraded
    // the log goes on in the shape of this code from this head on
    this.raw = null
    this._headCode = this.rules.version
    this._headVersion = info.headVersion
    this._through = info.through
    this._headChunks = chunks
    const behind = this._through < this._cursor
    let base = behind ? bytes : this._entryBytes
    for (const [index, snapshot] of this.snapshots) {
      if (index > this._through) continue
      // without the exact count, the closest one below (they are in order): some bytes the
      // head covers stay counted, which at worst brings the next commit forward
      if (behind && bytes === undefined) base = snapshot.bytes
      this.snapshots.delete(index)
    }
    if (base !== undefined && base > this._baseBytes) this._baseBytes = base
    return { upgraded, state }
  }

  /** The keys of the chunks of the head were worked out. */
  headKeysAre(keys: Set<string>): void {
    if (this._headChunks !== null) this._headChunks = { root: this._headChunks.root, keys }
  }
}
