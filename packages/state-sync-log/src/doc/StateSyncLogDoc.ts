import {
  HEAD_READ_ATTEMPTS,
  MAX_SYNC_CLIENTS,
  STORE_LIMIT_KEYS,
  type StateSyncLogAppendResult,
  type StateSyncLogConnection,
  type StateSyncLogEntry,
  type StateSyncLogHead,
  type StateSyncLogHistory,
  type StateSyncLogPush,
  type StateSyncLogReceipt,
  type StateSyncLogSyncArgs,
  type StateSyncLogSyncResult,
  type StoreLimits,
  storeLimitsOf,
  withoutDefaults,
} from "../contracts/connection"
import { newerCodeRequired, StateSyncLogError } from "../contracts/error"
import type { StateSyncLogJSONValue } from "../contracts/json"
import { assembleChunksSync, chunkFromBytes, isChunkMissing } from "../encoding/chunkAssembly"
import { indexLocalChunks } from "../encoding/chunks"
import { CODEC_ID } from "../encoding/chunkTree"
import { encodeTx, type Tx } from "../encoding/codec"
import type { StateSyncLogOp, StateSyncLogResolvedOp } from "../ops/ops"
import { cloneOps } from "../ops/valueDomain"
import { sameBytes } from "../utils/bytes"
import { callLogging } from "../utils/callLogging"
import { noteWholeRead } from "../validation/reads"
import { trackedValidatorOf } from "../validation/trackedValidator"
import { type Adopted, Canon, type OwnCommit } from "./canon"
import { Commits } from "./commits"
import { ChunksDriver, DiskDriver, Inputs, type Outcome } from "./drivers"
import { Leftovers } from "./leftovers"
import { Listeners } from "./listeners"
import { LocalCopy, type QueuedLocalWrite } from "./localCopy"
import {
  decodeLocalHead,
  decodeLocalRecords,
  encodeLocalHead,
  historyOf,
  type LocalData,
  type LocalHeadReceipts,
  localHistory,
  StampClock,
} from "./localRecords"
import {
  type DiscardReason,
  groupByView,
  Outbox,
  type PendingTx,
  type RevisableTx,
  toDiscardInfo,
  txIdOf,
} from "./outbox"
import { readSnapshotState } from "./readState"
import { Rules, type TxResult, ValidatorFault } from "./rules"
import {
  type EphemeralWatcher,
  type ObservedDecision,
  registerDocInternals,
  type TxObserver,
} from "./txObserver"
import type {
  StateSyncLogChange,
  StateSyncLogDocOptions,
  StateSyncLogFault,
  StateSyncLogSchema,
  StateSyncLogStatus,
  StateSyncLogStop,
  StateSyncLogTx,
  StateSyncLogTxId,
  StateSyncLogTxRejected,
} from "./types"

const READ_LIMIT = 500
const APPEND_LIMIT = 200
/** One append carries the entries that fit in this, and one at least. */
const APPEND_BYTES = 1024 * 1024
const FIRST_RETRY_MS = 500
const MAX_RETRY_MS = 30_000
/** How many times `commit()` tries before it gives up. */
const COMMIT_TRIES = 8

type Timer = ReturnType<typeof setTimeout>
type SyncOk = Extract<StateSyncLogSyncResult, { kind: "ok" }>
type LoadedHead = { info: StateSyncLogHead; state: StateSyncLogJSONValue }

/** Somebody waiting for the txs emitted up to `order` to be decided. */
type DecidedWaiter = {
  order: number
  /** Called with the cursor of the moment: every one of those txs is behind it. */
  resolve(index: number): void
  reject(error: StateSyncLogError): void
}

type HeadRetry = {
  /** How many heads could not be read, one after another. */
  attempts: number
  /** The chunks read so far, which are not asked for twice. */
  fetched: Map<string, unknown>
  /** The head whose chunks were missing, of which history (`localHistory`), and how it failed. */
  failed: { history: string; version: number; error: unknown }
}

/** A read of the log to its tip, with what comes before and after it. One at a time. */
type Reading = {
  kind: "reading"
  /**
   * "live": the answer is taken and with the tip the document is up to date.
   * "again": taken, and the log is asked for once more.
   * "restart": void (a push said what it cannot know), and the log is asked for again.
   */
  next: "live" | "again" | "restart"
  /** Set when chunks of a head were retired mid-read; cleared once a head is read. */
  headRetry: HeadRetry | null
}

type SyncPhase = Reading | { kind: "live" } | { kind: "offline"; retry: Timer }

/** The append in flight. */
type Appending<State> = {
  /** The txs it carries, once it has gone. */
  batch: readonly PendingTx<State>[]
  /** As in a read: what it is answered is of a connection that is gone, or was overtaken. */
  stale: boolean
}

type Running<State> = {
  kind: "running"
  sync: SyncPhase
  /** The append in flight: one at a time. The commits keep their own (`Commits`). */
  appending: Appending<State> | null
}

type Ended = {
  kind: "ended"
  /** What the connection was when it ended: what the status goes on saying. */
  connection: StateSyncLogStatus["connection"]
} & ({ stopped: null; disposed: true } | { stopped: StateSyncLogStop; disposed: boolean })

/**
 * What loads a document, as `StateSyncLogDoc.loader` gives it: it can be subscribed to, asked
 * for its status, told to load and disposed of. What is subscribed here also hears what
 * happens while the document loads, and when the load fails, and goes on hearing once it has
 * loaded.
 */
export type StateSyncLogDocLoader<State extends object> = Pick<
  StateSyncLogDoc<State>,
  "subscribe" | "subscribeStatus" | "subscribeTxRejected" | "subscribeFault" | "getStatus"
> & {
  /**
   * Starts the load, and gives the document once it has a state to show: what
   * `StateSyncLogDoc.load` resolves with, or the error it rejects with. Called again, it gives
   * the same promise.
   */
  load(): Promise<StateSyncLogDoc<State>>
  /** Ends the load: `load()` rejects with "stopped", also when it is called afterwards. */
  dispose(): void
}

/**
 * The object an application reads and edits a document with. Instances come from
 * `StateSyncLogDoc.load`.
 *
 * This class joins the parts a document is made of: its public face, the load, the read of the
 * log, replay, and sending. The parts:
 *
 * - `Rules` (./rules.ts): the version of the application, its migrations and its rules.
 * - `Canon` (./canon.ts): the canonical side and the head, a function of the log.
 * - `Outbox` (./outbox.ts): pending txs, their handles, receipts, batching, and classification.
 * - `Commits` (./commits.ts): who commits, and when.
 * - `LocalCopy` (./localCopy.ts): what is written to local persistence.
 * - `Leftovers` (./leftovers.ts): the work that is never sent, handed back to the application.
 * - `Listeners` (./listeners.ts): what the application is told.
 * - ./drivers.ts: the only code that waits.
 */
export class StateSyncLogDoc<State extends object> {
  readonly docId: string

  private readonly options: StateSyncLogDocOptions<State>
  private readonly connection: StateSyncLogConnection
  private readonly version: number
  private readonly rules: Rules<State>
  private readonly commits: Commits<State>
  private unsubscribeFromConnection: (() => void) | null = null

  // --- the only things that wait: the document asks them, and they call its handlers ---
  private readonly inputs = new Inputs()
  private readonly chunks: ChunksDriver
  private readonly local: DiskDriver

  /** The canonical side, and the head this client is based on. */
  private readonly canon: Canon<State>
  /**
   * The history the canonical side is of: the generation of the store and the incarnation of
   * the document. Null until known.
   */
  private history: StateSyncLogHistory | null = null
  private readonly leftovers: Leftovers<State>

  // --- this session ---
  private readonly outbox = new Outbox<State>()
  private readonly stamps = new StampClock()
  /**
   * What the store said of the authors it was asked about in the `sync` answer that brought
   * the head of that version: it goes to the local copy with that head, and with no other.
   */
  private headReceipts: { version: number; receipts: LocalHeadReceipts } | null = null
  /** Canonical plus `pending`. */
  private optimistic!: State

  /** What is running, or how it ended. The first read is the load. */
  private life: Running<State> | Ended = {
    kind: "running",
    sync: { kind: "reading", next: "live", headRetry: null },
    appending: null,
  }
  /** How long the next wait to read again is. */
  private retryMs = FIRST_RETRY_MS

  /**
   * What the server lets this client do: write, only read ("denied"), or only read because an
   * append or a commit was refused for lack of permission and what is pending has not been
   * dropped yet ("refused"), which no answer saying otherwise undoes until the log is read.
   */
  private permission: "write" | "denied" | "refused" = "write"

  // --- local persistence & observers ---
  private readonly localCopy: LocalCopy
  private readonly listeners: Listeners<State>
  /** The limits of the store, as far as this client knows. */
  private storeLimits = storeLimitsOf({})
  /** Who hears of the ephemeral state of this document (state-sync-log/ephemeral). */
  private ephemeralWatcher: EphemeralWatcher | null = null
  /** Ending or ended: the ephemeral state says goodbye before the connection is let go of. */
  private ending = false
  /** The last append was refused for its size, and the log is read to learn the limit. */
  private refusedForSize = false
  /**
   * A write was refused for another history and no append or commit was taken since (a read
   * does not count: one that says this history would let the refusals loop). A read follows the
   * refusal; if it says this history after all, the next such refusal waits to read again, as
   * after a failure, instead of reading at once forever.
   */
  private refusedForHistory = false
  private syncedWaiters: DecidedWaiter[] = []

  /**
   * Until `load` resolves, with what settles it, until it has. It stays so in a document whose
   * load failed.
   */
  private loading: {
    settle: ((outcome: Outcome<void>) => void) | null
    /** What the local copy had when nothing could be shown from it, until the store answers. */
    found: LocalData | null
  } | null = { settle: null, found: null }
  /** Whoever waits for the read in course to end. */
  private readonly readWaiters: (() => void)[] = []
  /**
   * Who hears of the txs of this session (state-sync-log/undo): the undo manager, and one that
   * was disposed of while its undos wait to be fixed.
   */
  private readonly observers = new Set<TxObserver<State>>()
  /** The log is being replayed: a view placed again is placed at its end. */
  private replaying = false
  /** A revisable tx was given its final ops while the log was replayed. */
  private revisedInReplay = false
  /** The revisable txs given their final ops outside a replay, until the view is placed again. */
  private fixWaiting: Set<RevisableTx> | null = null

  private constructor(options: StateSyncLogDocOptions<State>) {
    this.options = options
    this.connection = options.connection
    this.docId = options.connection.docId
    this.chunks = new ChunksDriver(options.connection, this.inputs)
    this.local = new DiskDriver(options.persistence, this.docId, this.inputs)
    this.localCopy = new LocalCopy(this.local, {
      input: (run) => this.input(run),
      history: () => this.localKey as string,
      reportFault: (fault) => this.reportFault(fault),
      disposed: () => this.disposed,
      stamp: () => this.stamps.next(),
    })
    this.rules = new Rules(options, options.freezeState)
    this.version = this.rules.version
    this.canon = new Canon(this.rules)
    this.leftovers = new Leftovers(
      options.persistence ? this.local : null,
      options.beforeDiscardLocalChanges,
      {
        history: () => this.localKey,
        syncedState: () => (this.stopInfo !== null || !this.hasState ? null : this.canon.state),
        isDecided: (tx) => this.outbox.isDecided(tx),
        reportFault: (fault) => this.reportFault(fault),
      }
    )
    this.commits = new Commits(options, this.canon, this.connection, this.inputs, this.chunks, {
      ended: () => this.running === null,
      canCommit: () => this.canCommit(),
      isMine: (client) => this.outbox.isMine(client),
      failed: (error) => this.writeFailed(error),
      answered: () => {
        this.refusedForHistory = false
      },
      headVersionIs: (version) => this.noteHeadVersion(version),
      adopted: (how) => this.headAdopted(how),
      catchUp: () => this.catchUp(),
      writer: () => this.writer(),
    })
    this.listeners = new Listeners(() => this.computeStatus())
    this.outbox.onDecided = (txId, decision) => {
      // what is read from the log is told as it is replayed, with what it did
      if (decision.kind === "unknown") {
        this.tellDecided(txId, () => ({ state: "unknown" }))
      } else if (decision.kind === "rejected" && decision.reason === "discarded") {
        this.tellDecided(txId, () => ({ state: "rejected" }))
      }
    }
    registerDocInternals<State>(this, {
      observe: (observer) => {
        this.observers.add(observer)
        return () => {
          this.observers.delete(observer)
        }
      },
      emit: (ops, { revisable, recorded }) =>
        this.input(() => this.emitNow(ops, revisable, recorded)),
      fix: (txId, final) => this.input(() => this.fix(txId, final)),
      afterInput: (run) => this.inputs.after(run),
      ephemeral: {
        connection: this.connection,
        limits: () => this.storeLimits,
        ended: () => this.ending,
        watch: (watcher) => {
          this.ephemeralWatcher = watcher
        },
      },
    })
  }

  /**
   * Reads local persistence and the server, and returns the document as soon as it has a state
   * to show. With a local copy it works without the network; syncing goes on behind. Fails with
   * "notFound" if the document does not exist, with "unavailable" if there is no local copy
   * and the server does not answer, and with "versionRequired" if the document requires newer
   * code than this: the error says which version in `requiredVersion`.
   *
   * It is `loader(options).load()`: `loader` is for whoever needs to hear what happens
   * meanwhile.
   */
  static async load<State extends object>(
    options: StateSyncLogDocOptions<State>
  ): Promise<StateSyncLogDoc<State>> {
    return StateSyncLogDoc.loader(options).load()
  }

  /**
   * Gives what loads a document: something to subscribe to, to ask for its status and to
   * dispose of, and `load()`, which starts the load and gives the document. Nothing is asked
   * of the connection or of the disk before `load()` is called. What is subscribed before it
   * hears everything that happens while the document loads, also in a load that fails, and
   * goes on hearing afterwards.
   */
  static loader<State extends object>(
    options: StateSyncLogDocOptions<State>
  ): StateSyncLogDocLoader<State> {
    const doc = new StateSyncLogDoc(options)
    let loaded: Promise<StateSyncLogDoc<State>> | null = null
    return {
      load: () => {
        loaded ??= StateSyncLogDoc.whenLoaded(doc)
        return loaded
      },
      subscribe: (listener) => doc.subscribe(listener),
      subscribeStatus: (listener) => doc.subscribeStatus(listener),
      subscribeTxRejected: (listener) => doc.subscribeTxRejected(listener),
      subscribeFault: (listener) => doc.subscribeFault(listener),
      getStatus: () => doc.getStatus(),
      dispose: () => doc.dispose(),
    }
  }

  /** Starts the load, in the step it is called in, and gives the document once it has loaded. */
  private static async whenLoaded<State extends object>(
    doc: StateSyncLogDoc<State>
  ): Promise<StateSyncLogDoc<State>> {
    try {
      await new Promise<void>((resolve, reject) => {
        doc.startLoad((outcome) => {
          if ("error" in outcome) reject(outcome.error)
          else resolve()
        })
      })
      // disposed of by a listener in the same step it loaded in
      if (doc.disposed) throw new StateSyncLogError("stopped", "disposed of while loading")
    } catch (error) {
      doc.dispose()
      throw error instanceof ValidatorFault ? error.error : error
    }
    return doc
  }

  /** The load: the local copy first, and the store when there is nothing to show from it. */
  private startLoad(settle: (outcome: Outcome<void>) => void): void {
    this.input(() => {
      this.loading = { settle, found: null }
      const { life } = this
      if (life.kind !== "running" || life.sync.kind !== "reading") {
        this.failLoad(new StateSyncLogError("stopped", "disposed of while loading"))
        return
      }
      const reading = life.sync
      // subscribed before reading, so that nothing that lands meanwhile is missed for long
      this.unsubscribeFromConnection = this.connection.subscribe((push) =>
        this.input(() => this.onPush(push))
      )
      if (!this.options.persistence) {
        this.askSync(reading)
        return
      }
      this.local.load((outcome) =>
        this.inRead(reading, () => {
          let local: LocalData | null = null
          try {
            if ("error" in outcome) throw outcome.error
            local = decodeLocalRecords(outcome.value, (stamp) => this.stamps.observe(stamp))
          } catch (error) {
            this.localCopy.giveUp()
            this.reportFault({ kind: "persistence", error })
          }
          this.leftovers.found(local?.histories ?? [])
          if (local !== null && this.restoreLocal(local)) {
            if (this.running?.sync !== reading) return
            this.loadDone()
            this.read()
            return
          }
          if (this.loading !== null) this.loading.found = local
          this.askSync(reading)
        })
      )
    })
  }

  /** There is a state to show: `load` resolves. */
  private loadDone(): void {
    const settle = this.loading?.settle
    this.loading = null
    settle?.({ value: undefined })
  }

  /**
   * The document is not going to be shown: `load` rejects, once, and the document ends in the
   * same step if nothing ended it before.
   */
  private failLoad(error: unknown): void {
    const { loading } = this
    if (loading === null || loading.settle === null) return
    const { settle } = loading
    loading.settle = null
    if (!this.ended) this.disposeNow()
    settle({ error })
  }

  /**
   * The state of the document at the moment `storeDoc.readSnapshot()` was called, as this code
   * sees it: migrated and decided with this schema, without becoming a client of the document.
   */
  static readState<State extends object>(
    options: StateSyncLogSchema<State> & { snapshot: Uint8Array; freezeState?: boolean }
  ): State {
    return readSnapshotState(options)
  }

  // --- what it is doing ------------------------------------------------------------------------
  //
  // Nothing in this class waits: no `await`, no promise chained, but for the two faces that
  // return a promise of their own (`load` and `commit`). What takes time is asked of a driver
  // (./drivers.ts), which calls a handler of this class when it is answered, and every handler
  // starts by looking at whether what asked is still there (test/doc/waits.test.ts).

  /** Handles something that happens to the document: what it asks the drivers for starts after. */
  private input<T>(run: () => T): T {
    return this.inputs.handle(run)
  }

  private get ended(): boolean {
    return this.life.kind === "ended"
  }

  /** What is running, in a document that has not ended. */
  private get running(): Running<State> | null {
    return this.life.kind === "running" ? this.life : null
  }

  /** Why it stopped, in a document that has. */
  private get stopInfo(): StateSyncLogStop | null {
    return this.life.kind === "ended" ? this.life.stopped : null
  }

  private get disposed(): boolean {
    return this.life.kind === "ended" && this.life.disposed
  }

  /** The history the document is on, as the keys of the local copy say it. Null until known. */
  private get localKey(): string | null {
    const { history } = this
    return history === null ? null : localHistory(history)
  }

  /** What a write says of this client: the version of its code and the history it is on. */
  private writer() {
    return { version: this.version, ...(this.history as StateSyncLogHistory) }
  }

  private get loaded(): boolean {
    return this.loading === null
  }

  /** There is a state to show: read from the local copy, or from a head of the store. */
  private get hasState(): boolean {
    return this.optimistic !== undefined
  }

  /** The head this client is registering right now, if it is registering one. */
  private get ownCommit(): OwnCommit | null {
    return this.running === null ? null : this.commits.own
  }

  /** What the status says of the connection. */
  private get connectionState(): StateSyncLogStatus["connection"] {
    const { life } = this
    if (life.kind === "ended") return life.connection
    const { sync } = life
    return sync.kind === "reading" ? "catchingUp" : sync.kind
  }

  /** Optimistic: the canonical state plus the pending txs of this client. */
  readonly getState = (): State => {
    return this.optimistic
  }

  /** What every client that is up to date agrees on. */
  readonly getSyncedState = (): State => {
    return this.canon.state
  }

  /** One synchronous call per batch: one per local emit and one per batch received. */
  readonly subscribe = (
    listener: (state: State, change: StateSyncLogChange) => void
  ): (() => void) => {
    return this.listeners.onChange(listener)
  }

  /**
   * An atomic tx. Throws a `StateSyncLogError` without sending anything if it cannot be applied to
   * the local view.
   */
  readonly emit = (ops: readonly StateSyncLogOp[]): StateSyncLogTx => {
    return this.input(() => this.emitNow(ops))
  }

  private emitNow(
    ops: readonly StateSyncLogOp[],
    revisable?: Pick<RevisableTx, "revise" | "failed">,
    recorded?: (txId: StateSyncLogTxId, ops: readonly StateSyncLogOp[], before: State) => void
  ): StateSyncLogTx {
    const { tx, bytes, result } = this.prepareTx(ops)
    const { resolvedOps, inverseOps } = result
    const stamp = this.stamps.next()
    const before = this.optimistic
    const handle = this.outbox.emit({
      tx,
      bytes,
      baseIndex: this.canon.cursor,
      before,
      after: result.state,
      resolvedOps,
      inverseOps,
      failure: null,
      unresolved: false,
      sent: false,
      revisable: revisable && { ...revisable, final: null, fixed: false, stamp },
    })
    this.persist({
      kind: "outboxAdd",
      client: tx.client,
      seq: tx.seq,
      stamp,
      baseIndex: this.canon.cursor,
      bytes,
    })
    this.persistRevisions()
    // published before the observers hear of it: what they run sees it, and may emit on it
    const changed = result.state !== before
    if (changed) this.optimistic = result.state
    if (recorded) {
      recorded(handle.id, tx.ops, this.rules.plain(before))
    } else if (this.observers.size > 0) {
      const plain = this.rules.plain(before)
      for (const observer of [...this.observers]) observer.emitted(handle.id, tx.ops, plain)
    }
    if (changed) {
      this.notify({
        source: "local",
        txId: handle.id,
        rebased: false,
        getAppliedOps: () => resolvedOps,
      })
      if (this.ended) return handle
    }
    this.statusMayHaveChanged()
    this.send()
    return handle
  }

  /**
   * What `emit` would throw right now for these ops, or null if they would go through. Nothing
   * changes and nothing is sent. What is not a `StateSyncLogError` (a bug in the rules) is
   * thrown, as `emit` would.
   */
  readonly check = (ops: readonly StateSyncLogOp[]): StateSyncLogError | null => {
    const { applyTx, validate } = this.rules
    // the answer is for the state as it is: a computed value that asks depends on all of it
    noteWholeRead(this)
    const run = () => {
      // what the rules read of the state as it is, so that only what the edit touches is looked at
      if (validate) trackedValidatorOf(validate)(this.optimistic, this.optimistic, undefined)
      const { result } = this.prepareTx(ops, true)
      // a mirror took the tx to decide: it goes back
      applyTx?.revert(result.inverseOps, { previous: this.optimistic, candidate: result.state })
    }
    try {
      if (applyTx?.batch) applyTx.batch(run)
      else run()
      return null
    } catch (error) {
      if (error instanceof StateSyncLogError) return error
      throw error
    }
  }

  /** The tx these ops would be, applied to the local view. Throws what `emit` throws. */
  private prepareTx(ops: readonly StateSyncLogOp[], probe = false) {
    if (this.ended) throw new StateSyncLogError("stopped")
    if (this.isReadOnly()) throw new StateSyncLogError("readOnly")

    const ownOps = cloneOps(ops)
    const tx = this.outbox.next(ownOps, this.version)
    const bytes = encodeTx(tx)
    if (bytes.length > this.maxEntryBytes()) throw new StateSyncLogError("tooLarge")
    const maxOutboxBytes = this.options.maxOutboxBytes ?? Number.POSITIVE_INFINITY
    if (this.outbox.bytes + bytes.length > maxOutboxBytes) throw new StateSyncLogError("outboxFull")

    let result: TxResult<State>
    try {
      result = this.rules.run(this.optimistic, ownOps, "local", { probe })
    } catch (error) {
      if (!(error instanceof ValidatorFault)) throw error
      throw error.error
    }
    if (!result.ok) throw new StateSyncLogError(result.reason, result.message)
    return { tx, bytes, result }
  }

  /**
   * Resolves once a head covers everything emitted up to the call, whoever registers it. With
   * `force` it commits at once, without waiting for the pending txs to be decided: the call to
   * make when leaving, best effort. Rejects with "stopped", with "unauthorized" if this client
   * may not commit (it is read-only, or the server does not let it), and with "unavailable" if
   * the commit could not be registered (with `force`, also when offline; without, it waits).
   */
  readonly commit = async (options: { force?: boolean } = {}): Promise<void> => {
    // offline, only the commit that must happen now fails: the other one waits, as whenSynced
    this.checkCanCommit(!options.force)
    // what is emitted from here on is not this call's to wait for
    const index = options.force ? this.canon.cursor : await this.whenDecided(this.outbox.lastOrder)
    for (let tries = 0; ; ) {
      // made, whatever became of the connection since: by the last try too
      if (this.canon.through >= index && this.canon.upgraded) return
      if (tries >= COMMIT_TRIES) break
      this.checkCanCommit(!options.force)
      if (this.connectionState === "offline") {
        // not a try: the commit waits until the document is up to date again, or has ended
        await this.whenDecided(-1)
        continue
      }
      const tried = await new Promise<boolean>((resolve) => {
        this.commitOrWait(resolve)
      })
      // a read that was waited for is not a try
      if (tried) tries++
    }
    throw new StateSyncLogError("unavailable", "the commit could not be registered")
  }

  private commitOrWait(then: (tried: boolean) => void): void {
    this.input(() => {
      const running = this.running
      if (running === null) {
        then(true)
        return
      }
      if (!this.commits.inCourse && running.sync.kind === "reading") {
        this.readWaiters.push(() => then(false))
        return
      }
      this.commits.runTip(() => then(true))
    })
  }

  /** Resolves once the document is up to date and none of its txs is waiting to be decided. */
  readonly whenSynced = (): Promise<void> => {
    if (this.ended) return Promise.reject(new StateSyncLogError("stopped"))
    if (this.isDecidedThrough(Number.POSITIVE_INFINITY)) return Promise.resolve()
    return new Promise((resolve, reject) => {
      this.syncedWaiters.push({
        order: Number.POSITIVE_INFINITY,
        resolve: () => resolve(),
        reject,
      })
    })
  }

  private whenDecided(order: number): Promise<number> {
    if (this.isDecidedThrough(order)) return Promise.resolve(this.canon.cursor)
    return new Promise((resolve, reject) => {
      this.syncedWaiters.push({ order, resolve, reject })
    })
  }

  private isDecidedThrough(order: number): boolean {
    return (
      this.connectionState === "live" &&
      !this.outbox.pending.some((pending) => pending.order <= order)
    )
  }

  /**
   * Resolves once nothing done so far is left to write to local persistence: with true if all
   * of it is written, with false if a write failed. Without local persistence, true.
   */
  readonly whenPersisted = (): Promise<boolean> => {
    return new Promise((resolve) => this.localCopy.whenPersisted(resolve))
  }

  readonly subscribeTxRejected = (
    listener: (event: StateSyncLogTxRejected) => void
  ): (() => void) => {
    return this.listeners.onTxRejected(listener)
  }

  readonly subscribeFault = (listener: (fault: StateSyncLogFault) => void): (() => void) => {
    return this.listeners.onFault(listener)
  }

  private reportFault(fault: StateSyncLogFault): void {
    this.listeners.faulted(fault)
  }

  /** As the document is now, also inside a listener that is told of something else. */
  readonly getStatus = (): StateSyncLogStatus => {
    return this.listeners.getStatus()
  }

  readonly subscribeStatus = (listener: (status: StateSyncLogStatus) => void): (() => void) => {
    return this.listeners.onStatus(listener)
  }

  /** Retry now, without waiting for the next attempt. */
  readonly resync = (): void => {
    this.input(() => this.retryNowAll())
  }

  private voidAnswers(): void {
    const { running } = this
    if (running === null) return
    if (running.sync.kind === "reading") running.sync.next = "restart"
    if (running.appending !== null) running.appending.stale = true
  }

  private retryNowAll(): void {
    this.localCopy.retryNow()
    if (this.ended) return
    this.voidAnswers()
    this.catchUp()
  }

  /**
   * Synchronous. Does not commit and does not close the connection. While the document is
   * loading, `load` rejects with "stopped".
   */
  readonly dispose = (): void => {
    this.input(() => {
      this.listeners.close()
      this.disposeNow()
    })
  }

  private disposeNow(): void {
    const { life } = this
    if (life.kind !== "ended") this.end(null)
    else if (life.disposed) return
    else life.disposed = true
    this.localCopy.retryNow()
  }

  // --- local persistence -----------------------------------------------------------------------

  /**
   * Takes over what earlier sessions left: the head the store had, the entries after it, and
   * the outboxes of its history. Returns whether there is a state to show.
   */
  private restoreLocal(local: LocalData): boolean {
    const stored = local.head
    if (stored === null) return false
    const head = decodeLocalHead(stored.bytes)
    if (head === null) {
      this.localCopy.dropHead()
      return false
    }
    const info: StateSyncLogHead = { ...head, headVersion: stored.version }
    if (this.versionFor(info) !== undefined) return false
    const chunks = new Map(local.chunks.map(({ key, bytes }) => [key, bytes]))
    let state: StateSyncLogJSONValue
    try {
      state = assembleChunksSync(info.root, (key) => chunkFromBytes(chunks.get(key) ?? null))
    } catch {
      this.localCopy.dropHead()
      return false
    }
    try {
      this.canon.startFrom(info, state)
    } catch {
      // a migration that throws: the load from the store is what fails with it
      return false
    }
    this.history = historyOf(stored.history)
    const inherited = this.outbox.inherit(
      local.outboxes,
      stored.history,
      info.through,
      this.version,
      this.options.readOnly === true
    )

    this.permission = head.readOnly === true ? "denied" : "write"
    this.storeLimits = storeLimitsOf(head)
    this.optimistic = this.canon.state
    this.rules.reset(this.canon.state)

    // the ones after the head, as far as none is missing
    const entries: StateSyncLogEntry[] = []
    for (const entry of local.entries) {
      if (entry.index <= info.through) continue
      if (entry.index !== info.through + entries.length + 1) break
      entries.push(entry)
    }
    const replayed = this.replayEntries(entries)
    this.listeners.rejected(replayed.rejections, () => true)
    if (replayed.fault) {
      this.onConnectionError(replayed.fault)
    } else if (replayed.requires !== undefined) {
      this.stopForVersion(replayed.requires)
    } else {
      this.statusMayHaveChanged()
    }
    if (this.ended) return true
    this.outbox.hideAhead(inherited, this.canon.cursor)
    const landed = this.outbox.adopt(inherited, this.canon.cursor)
    if (landed.length > 0) this.forgetStored(landed)
    if (head.receipts) {
      this.headReceipts = { version: info.headVersion, receipts: head.receipts }
      const said = new Map(head.receipts.clients)
      const headLanded = this.outbox.settleLanded(this.canon.cursor, said)
      if (headLanded.length > 0) this.forgetStored(headLanded)
      this.outbox.resolveInherited(said, head.receipts.sweptIndex)
    }
    if (head.uncovered) this.outbox.showFromUncovered(head.uncovered)
    this.rebuildOptimistic()
    return true
  }

  /** Settles landed pending txs behind `cursor` and removes their disk records. */
  private settleLanded(receipts?: ReadonlyMap<string, StateSyncLogReceipt | null>): boolean {
    const landed = this.outbox.settleLanded(this.canon.cursor, receipts)
    if (landed.length === 0) return false
    this.forgetStored(landed)
    return true
  }

  /** The records of txs that left the outbox leave the disk: each one by its key. */
  private forgetStored(txs: readonly Tx[]): void {
    const seqs = new Map<string, number[]>()
    for (const { client, seq } of txs) {
      const of = seqs.get(client)
      if (of) of.push(seq)
      else seqs.set(client, [seq])
    }
    for (const [client, of] of seqs) this.persist({ kind: "outboxRemove", client, seqs: of })
  }

  private persist(write: QueuedLocalWrite): void {
    if (!this.options.persistence) return
    const reason = this.stopInfo?.reason
    if (reason === "documentDeleted" || reason === "historyReplaced") return
    this.localCopy.queue(write)
  }

  /**
   * The records of the revisable txs whose ops changed since they were written are written
   * again, if they are still there: with the stamp and base they were written with.
   */
  private persistRevisions(): void {
    const { revised } = this.outbox
    if (revised.size === 0) return
    const ones = [...revised]
    revised.clear()
    // one that left the outbox meanwhile left the disk too: its rewrite finds no record
    for (const { revisable, tx, baseIndex, bytes } of ones) {
      if (!revisable) continue
      this.persist({
        kind: "outboxRewrite",
        client: tx.client,
        seq: tx.seq,
        stamp: revisable.stamp,
        baseIndex,
        bytes,
      })
    }
  }

  /**
   * Tells the observers that keep something of a tx what became of it: `decision` is worked out
   * only if one does.
   */
  private tellDecided(txId: StateSyncLogTxId, decision: () => ObservedDecision<State>): void {
    if (this.observers.size === 0) return
    const observers = [...this.observers].filter((observer) => observer.tracks(txId))
    if (observers.length === 0) return
    const observed = decision()
    for (const observer of observers) observer.decided(txId, observed)
  }

  /**
   * What gives the final ops of a revisable tx (`DocInternals.fix`): it is fixed where it is
   * placed next, in a replay at its end, and only then may it be sent.
   */
  private fix(txId: string, final: (base: State) => readonly StateSyncLogOp[] | null): void {
    const one = this.outbox.pending.find((pending) => txIdOf(pending.tx) === txId)
    const revisable = one?.revisable
    if (one === undefined || revisable === undefined || revisable.fixed) return
    // the ops come from the manager's plans, encoded at once and never changed: not cloned, as
    // those of `revise` are not
    revisable.final = final as (base: object) => readonly StateSyncLogOp[] | null
    if (this.replaying) {
      this.revisedInReplay = true
      return
    }
    // outside a replay (an outcome told by a head, or the discard of a tx): placed again once
    // what told it is done with the outbox, on a view rebuilt from the canonical state (the
    // rules still hold the pending txs), unless what told it placed it already
    if (this.fixWaiting !== null) {
      this.fixWaiting.add(revisable)
      return
    }
    const waiting = new Set([revisable])
    this.fixWaiting = waiting
    this.inputs.after(() =>
      this.input(() => {
        this.fixWaiting = null
        if (this.ended) return
        const unplaced = this.outbox.pending.some(
          (pending) =>
            pending.revisable && waiting.has(pending.revisable) && !pending.revisable.fixed
        )
        if (!unplaced) {
          this.send()
          return
        }
        try {
          this.resetView(true)
        } catch (error) {
          this.onConnectionError(
            error instanceof ValidatorFault ? error : new ValidatorFault(error)
          )
          return
        }
        this.send()
      })
    )
  }

  private persistHead(state: StateSyncLogJSONValue | null): void {
    const { canon } = this
    const { headChunks } = canon
    if (!this.options.persistence || headChunks === null) return
    this.persist({
      kind: "head",
      version: canon.headVersion,
      through: canon.through,
      state:
        state !== null && headChunks.keys !== null ? { root: state, keys: headChunks.keys } : null,
      bytes: encodeLocalHead({
        codecId: canon.codecId,
        root: headChunks.root,
        version: canon.headCode,
        through: canon.through,
        ...(this.permission !== "write" ? { readOnly: true } : null),
        ...withoutDefaults(this.storeLimits),
        ...(this.headReceipts?.version === canon.headVersion
          ? { receipts: this.headReceipts.receipts }
          : null),
        ...this.outbox.uncoveredFor(canon.through),
      }),
    })
  }

  // --- reading ---------------------------------------------------------------------------------

  private adoptInPlace(info: StateSyncLogHead): boolean {
    const how = this.canon.adoptInPlace(info, this.ownCommit)
    if (how === "diverged") this.reportFault({ kind: "divergence", through: info.through })
    return this.headAdopted(how)
  }

  private headAdopted(how: Adopted): boolean {
    if (how === "no" || how === "diverged") return false
    if (how.state !== null) this.persistHead(how.state)
    if (how.upgraded) this.send()
    this.statusMayHaveChanged()
    return true
  }

  private startFrom(info: StateSyncLogHead, state: StateSyncLogJSONValue): void {
    const jumped = this.hasState
    this.canon.startFrom(info, state)

    this.settleLanded()
    if (jumped) {
      const said =
        this.headReceipts?.version === info.headVersion ? this.headReceipts.receipts : null
      this.outbox.hideCovered(
        info.through,
        said,
        this.options.persistence !== undefined,
        this.optimistic
      )
    }
    this.resetView(jumped)
    this.persistHead(state)
    this.statusMayHaveChanged()
  }

  private resetView(notify: boolean): void {
    const previous = this.optimistic
    this.rules.reset(this.canon.state)
    this.rebuildOptimistic()
    if (notify && this.optimistic !== previous) {
      this.notify({ source: "remote", rebased: false, getAppliedOps: () => null })
    }
  }

  private askSync(reading: Reading): void {
    let history: StateSyncLogHistory | null = null
    let clients: string[] = []
    let was: Position | null = null
    this.inputs.call(
      (): StateSyncLogSyncArgs | null => {
        if (this.running?.sync !== reading) return null
        reading.next = "live"
        history = this.history
        clients = this.outbox.syncClients(MAX_SYNC_CLIENTS)
        const { canon } = this
        was =
          history !== null && this.hasState
            ? { cursor: canon.cursor, headVersion: canon.headVersion, through: canon.through }
            : null
        // a client that knows its history always says it, so that what it declares raises
        // nothing of another document under the id; 0 and 0 ask from the head of that history
        const fromHead = !this.hasState || reading.headRetry !== null
        const from = fromHead
          ? { headVersion: 0, after: 0 }
          : { headVersion: canon.headVersion, after: canon.cursor }
        return {
          version: this.version,
          write: !this.isReadOnly(),
          clients,
          at: history === null ? "head" : { ...history, ...from },
          limit: READ_LIMIT,
        }
      },
      (args) => this.connection.sync(args),
      (outcome) =>
        this.inRead(reading, () => {
          if ("error" in outcome) {
            const { error } = outcome
            const code = error instanceof StateSyncLogError ? error.code : "unavailable"
            if (code !== "unavailable" && reading.next === "restart") {
              this.askSync(reading)
              return
            }
            throw error
          }
          this.onSyncAnswer(reading, outcome.value, history, clients, was)
        })
    )
  }

  private onSyncAnswer(
    reading: Reading,
    answer: StateSyncLogSyncResult,
    history: StateSyncLogHistory | null,
    clients: readonly string[],
    was: Position | null
  ): void {
    if (reading.next === "restart") {
      this.askSync(reading)
      return
    }
    // a document that is not there has no incarnation
    const store = answer.kind === "notFound" ? null : localHistory(answer)
    if (history === null) {
      if (answer.kind !== "notFound") {
        this.history = { generation: answer.generation, incarnation: answer.incarnation }
      }
    } else if (
      answer.generation !== history.generation ||
      (answer.kind !== "notFound" && answer.incarnation !== history.incarnation)
    ) {
      // the store was restored, or the document was deleted and created again, or restored alone
      this.onHistoryReplaced(store)
      return
    }
    if (answer.kind === "notFound") {
      // deleted, unless the local copy is of a generation of the store that is gone: a backup
      // from before the document existed was restored
      if (history === null && this.leftovers.ofOtherGeneration(answer.generation)) {
        this.onHistoryReplaced(null)
      } else {
        this.onDeleted()
      }
      return
    }
    if (answer.kind === "versionRequired") {
      this.stopForVersion(answer.requiredVersion)
      return
    }
    const found = this.loading?.found ?? null
    if (history === null && found !== null && this.loading !== null) {
      this.loading.found = null
      const inherited = this.outbox.inherit(
        found.outboxes,
        store,
        answer.head?.through ?? 0,
        this.version,
        this.options.readOnly === true
      )
      this.outbox.hideAhead(inherited, answer.lastIndex)
      this.outbox.add(inherited)
    }
    if (was !== null && isBehind(answer, was)) {
      this.onHistoryRegressed()
      return
    }
    this.outbox.sweptTo(answer.sweptIndex)
    clients.forEach((client, i) => {
      const receipt = answer.receipts[i] ?? null
      if (receipt === null) this.outbox.setNoReceipt(client)
      else this.outbox.noteReceipt(client, receipt)
    })
    if (answer.head !== undefined) {
      this.headReceipts = {
        version: answer.head.headVersion,
        receipts: {
          sweptIndex: this.outbox.sweptIndex,
          clients: clients.map((client, i) => [client, answer.receipts[i] ?? null]),
        },
      }
    }
    if (this.outbox.resolveInherited()) {
      this.resetView(true)
      this.statusMayHaveChanged()
    }
    this.notePermissions(answer)
    if (this.running?.sync !== reading) return
    if (answer.head === undefined) this.takeEntries(reading, answer)
    else this.takeHead(reading, answer.head, answer, store as string)
  }

  private takeHead(reading: Reading, info: StateSyncLogHead, answer: SyncOk, store: string): void {
    if (this.hasState) {
      if (
        reading.headRetry === null &&
        this.versionFor(info) === undefined &&
        this.adoptInPlace(info)
      ) {
        reading.headRetry = null
        if (this.running?.sync === reading) this.takeEntries(reading, answer)
        return
      }
      if (this.running?.sync !== reading) return
    }
    this.loadHead(reading, store, info, (found) => {
      if ("requires" in found) {
        this.stopForVersion(found.requires)
        return
      }
      this.startFrom(found.info, found.state)
      if (this.running?.sync !== reading) return
      if (answer.entriesAfter === info.through && reading.next !== "restart") {
        this.takeEntries(reading, answer)
      } else {
        this.askSync(reading)
      }
    })
  }

  private takeEntries(reading: Reading, answer: SyncOk): void {
    const before = this.canon.cursor
    this.processEntries(answer.entries)
    if (this.running?.sync !== reading) return
    const asked = reading.next !== "live"
    if (this.canon.cursor >= answer.lastIndex) {
      if (asked) this.askSync(reading)
      else this.atTip(reading)
      return
    }
    if (this.canon.cursor === before && !asked) {
      throw new StateSyncLogError("unavailable", "the store gave no entries after the cursor")
    }
    this.askSync(reading)
  }

  private atTip(reading: Reading): void {
    if (this.permission === "refused") this.permission = "denied"
    if (this.settleLanded()) {
      this.resetView(true)
      this.statusMayHaveChanged()
      if (this.running?.sync !== reading) return
    }
    // a hidden tx may be in the log: what the store has of its author is asked before any
    // pending tx is classified
    if (this.outbox.hasUnknownUnresolved()) {
      this.askSync(reading)
      return
    }
    this.classifyPending()
    if (this.running?.sync !== reading) return
    this.dropOthers(
      () => {},
      () => {
        if (this.running?.sync !== reading) return
        if (reading.next !== "live") this.askSync(reading)
        else this.readEnded(reading, undefined)
      }
    )
  }

  /** Drops the pending work that is certain never to get in, and hands it to the application. */
  private classifyPending(): void {
    if (this.outbox.pending.length === 0) return
    const reasons = this.outbox.classify(
      this.rules,
      this.permission === "write",
      this.running?.appending?.batch ?? [],
      this.storeLimits.maxEntryBytes
    )
    if (reasons.size === 0) return
    if ([...reasons.values()].includes("tooLarge")) this.refusedForSize = false

    const own = this.outbox.clientId
    const byReason = new Map<DiscardReason, PendingTx<State>[]>()
    const clients = new Set<string>()
    for (const [pending, reason] of reasons) {
      const of = byReason.get(reason)
      if (of) of.push(pending)
      else byReason.set(reason, [pending])
      clients.add(pending.tx.client)
    }
    const groups = [...byReason].flatMap(([reason, pending]) =>
      groupByView(pending, this.optimistic).map((group) => ({ reason, ...group }))
    )
    if (clients.has(own)) this.outbox.renewClient()
    this.outbox.remove((pending) => reasons.has(pending), false)
    for (const { tx } of reasons.keys()) {
      this.leftovers.noteHandedOver(tx)
      this.outbox.settleDecided(txIdOf(tx), { kind: "rejected", reason: "discarded" })
    }
    this.resetView(true)
    this.statusMayHaveChanged()

    for (const { txs } of groups) this.forgetStored(txs)
    const syncedState = this.canon.state
    for (const { reason, view, txs } of groups) {
      this.leftovers.handOver(toDiscardInfo(reason, view, syncedState, txs))
    }
  }

  private dropOthers(done: () => void, hookCalled: () => void = () => {}): void {
    const history = this.localKey
    if (history === null || !this.leftovers.others(history)) {
      hookCalled()
      done()
    } else {
      this.leftovers.historyReplaced(history, [], null, done, hookCalled)
    }
  }

  /**
   * The history the document was on is gone: the store is of another generation, or the
   * document of another incarnation (`store`, null when there is no document).
   */
  private onHistoryReplaced(store: string | null): void {
    const { pending, view } = this.discardAll({ reason: "historyReplaced" })
    const done = () => this.failLoad(new StateSyncLogError("stopped"))
    this.leftovers.historyReplaced(store, pending, view, done)
    this.tellHistoryReplaced()
  }

  private discardAll(stopped: StateSyncLogStop): {
    pending: { view: State | null; txs: Tx[] }[]
    view: State | null
    fenced: ReadonlySet<string>
  } {
    const view = this.hasState ? this.optimistic : null
    const pending = this.outbox.discardAll(view)
    this.end(stopped)
    const fenced = this.options.persistence ? this.localCopy.fence() : new Set<string>()
    return { pending, view, fenced }
  }

  private tellHistoryReplaced(): void {
    this.inputs.after(() =>
      this.input(() => {
        this.statusMayHaveChanged()
      })
    )
  }

  private onHistoryRegressed(): void {
    if (!this.options.persistence || this.localCopy.failed) {
      this.onHistoryReplaced(this.localKey)
      return
    }
    const pending = this.outbox.pending.map(({ tx, bytes }) => ({ tx, bytes }))
    const shown = groupByView(this.outbox.pending, this.optimistic)
    const done = () => this.failLoad(new StateSyncLogError("stopped"))
    this.end({ reason: "historyReplaced" })
    this.localCopy.rebase(
      pending.map(({ tx, bytes }) => ({ client: tx.client, seq: tx.seq, bytes })),
      (written) => {
        if ("error" in written) {
          this.reportFault({ kind: "persistence", error: written.error })
          for (const { view, txs } of shown) {
            this.leftovers.handOver(toDiscardInfo("historyReplaced", view, null, txs))
          }
        }
        done()
      }
    )
    this.tellHistoryReplaced()
  }

  private versionFor(head: StateSyncLogHead): number | null | undefined {
    if (head.codecId !== CODEC_ID) return null
    return head.version > this.version ? head.version : undefined
  }

  private loadHead(
    reading: Reading,
    history: string,
    info: StateSyncLogHead,
    then: (found: LoadedHead | { requires: number | null }) => void
  ): void {
    const requires = this.versionFor(info)
    if (requires !== undefined) {
      then({ requires })
      return
    }
    const retry = reading.headRetry
    if (retry?.failed.history === history && retry.failed.version === info.headVersion) {
      throw retry.failed.error
    }
    const fetched = retry?.fetched ?? new Map<string, unknown>()
    const local = this.hasState ? indexLocalChunks(this.canon.held) : undefined
    const wanted = () => this.running?.sync === reading
    this.chunks.download(
      () => (wanted() ? { root: info.root, local, kept: fetched } : null),
      () => !wanted(),
      (outcome) =>
        this.inRead(reading, () => {
          if (!("error" in outcome)) {
            reading.headRetry = null
            then({ info, state: outcome.value })
            return
          }
          const { error } = outcome
          const attempts = (retry?.attempts ?? 0) + 1
          // a chunk a commit retired, or a read the server refused because the document under the
          // id is another one now: the head is asked for again
          const refused = error instanceof StateSyncLogError && error.code === "historyMismatch"
          if (!(isChunkMissing(error) || refused) || attempts >= HEAD_READ_ATTEMPTS) throw error
          const failed = { history, version: info.headVersion, error }
          reading.headRetry = { attempts, fetched, failed }
          this.askSync(reading)
        })
    )
  }

  private isReadOnly(): boolean {
    return this.options.readOnly === true || this.permission !== "write"
  }

  private notePermissions(info: { readOnly?: boolean } & Partial<StoreLimits>): void {
    const limits = storeLimitsOf(info)
    const was = this.storeLimits
    if (STORE_LIMIT_KEYS.some((key) => limits[key] !== was[key])) {
      this.storeLimits = limits
      if (this.hasState) this.persistHead(null)
      this.ephemeralWatcher?.limitsChanged()
    }
    if (this.permission !== "refused") {
      this.setPermission(info.readOnly === true ? "denied" : "write")
    }
  }

  private setPermission(permission: "write" | "denied" | "refused"): void {
    const could = this.permission === "write"
    this.permission = permission
    if (could === (permission === "write")) return
    if (this.hasState) this.persistHead(null)
    this.statusMayHaveChanged()
  }

  // --- who reads the log, and when -------------------------------------------------------------

  private catchUp(): void {
    const { life } = this
    if (life.kind !== "running") return
    const { sync } = life
    switch (sync.kind) {
      case "reading":
        if (sync.next === "live") sync.next = "again"
        return
      case "offline":
        clearTimeout(sync.retry)
        this.read()
        return
      case "live":
        this.read()
        return
    }
  }

  private read(): void {
    const { life } = this
    if (life.kind !== "running") return
    const reading: Reading = { kind: "reading", next: "live", headRetry: null }
    life.sync = reading
    this.statusMayHaveChanged()
    this.askSync(reading)
  }

  private inRead(reading: Reading, step: () => void): void {
    if (this.running?.sync !== reading) return
    try {
      step()
    } catch (error) {
      this.readEnded(reading, error)
    }
  }

  private readEnded(reading: Reading, error: unknown): void {
    if (this.running?.sync !== reading) return
    if (!this.loaded) {
      if (error !== undefined) {
        if (error instanceof StateSyncLogError && error.code === "notFound") this.onDeleted()
        else if (error instanceof ValidatorFault) this.onConnectionError(error)
        else this.failLoad(error)
        return
      }
      this.loadDone()
    } else if (error !== undefined) {
      const asked = reading.next !== "live"
      this.onConnectionError(error)
      if (asked) this.catchUp()
      return
    }
    if (reading.next !== "live") {
      this.read()
      return
    }
    this.retryMs = FIRST_RETRY_MS
    this.becomeLive()
    this.readOver()
  }

  private readOver(): void {
    for (const then of this.readWaiters.splice(0)) then()
  }

  private waitToRead(): void {
    const { life } = this
    if (life.kind !== "running") return
    const retry = setTimeout(() => this.input(() => this.read()), this.retryMs)
    this.retryMs = Math.min(this.retryMs * 2, MAX_RETRY_MS)
    life.sync = { kind: "offline", retry }
    this.statusMayHaveChanged()
  }

  private becomeLive(): void {
    const { life } = this
    if (life.kind !== "running") return
    life.sync = { kind: "live" }
    this.persistRevisions()
    this.statusMayHaveChanged()
    if (this.life !== life) return
    this.send()
    this.commits.whenLive()
  }

  /**
   * The document this client holds is not the one under its id: the answer in hand may be of
   * the other one, and the sync says which one there is, if any.
   */
  private otherIncarnation(): void {
    this.voidAnswers()
    this.catchUp()
  }

  private onPush(push: StateSyncLogPush): void {
    if (this.ended) return
    if (push.kind === "deleted" && push.incarnation !== this.history?.incarnation) {
      // of an incarnation this client is not on, or does not know it is on
      this.otherIncarnation()
      return
    }
    if (
      (push.kind === "entries" || push.kind === "head" || push.kind === "versionRequired") &&
      this.history !== null &&
      push.incarnation !== this.history.incarnation
    ) {
      // written to another document under this id
      this.otherIncarnation()
      return
    }
    if (push.kind === "versionRequired") {
      if (push.requiredVersion === this.version) return
      this.voidAnswers()
      this.catchUp()
      return
    }
    if (!this.hasState) {
      if (push.kind === "deleted") this.onDeleted()
      else if (push.kind !== "disconnected") {
        // the store may be another one now (a backup was restored): the entries of the answer
        // in hand are shown to nobody before it is asked again
        if (push.kind === "behind") this.voidAnswers()
        this.catchUp()
      }
      return
    }
    switch (push.kind) {
      case "entries": {
        const next = push.entries.find((entry) => entry.index > this.canon.cursor)
        const sameHead = push.headVersion === this.canon.headVersion
        const live = this.connectionState === "live"
        if (next && next.index === this.canon.cursor + 1 && live && sameHead) {
          this.processEntries(push.entries)
        } else if (next) {
          this.catchUp()
        }
        this.noteHeadVersion(push.headVersion)
        break
      }
      case "head":
        this.noteHeadVersion(push.headVersion)
        break
      case "behind":
        this.retryNowAll()
        break
      case "disconnected":
        this.onConnectionError(new StateSyncLogError("unavailable"))
        break
      case "deleted":
        this.onDeleted()
        break
    }
  }

  private noteHeadVersion(headVersion: number): void {
    if (headVersion !== this.canon.headVersion) this.catchUp()
  }

  private onConnectionError(error: unknown): void {
    if (this.ended) return
    if (error instanceof ValidatorFault) {
      this.stop({ reason: "validatorFault", error: error.error })
      return
    }
    const code = error instanceof StateSyncLogError ? error.code : "unavailable"
    if (code === "notFound") {
      this.onDeleted()
    } else if (code === "unauthorized") {
      this.stop({ reason: "unauthorized", error: error as StateSyncLogError })
    } else if (code === "versionRequired") {
      this.stopForVersion((error as StateSyncLogError).requiredVersion ?? null)
    } else {
      this.voidAnswers()
      const sync = this.running?.sync
      if (sync?.kind === "reading" && !this.loaded) {
        this.failLoad(error)
      } else if (sync?.kind === "reading" || sync?.kind === "live") {
        this.waitToRead()
        this.readOver()
      }
    }
  }

  private onDeleted(): void {
    if (this.ended) return
    const { pending, view, fenced } = this.discardAll({ reason: "documentDeleted" })
    const done = () => this.failLoad(new StateSyncLogError("notFound"))
    this.leftovers.documentDeleted(pending, view, fenced, done)
    this.statusMayHaveChanged()
  }

  private stopForVersion(version: number | null): void {
    this.stop({ reason: "versionRequired", requiredVersion: version })
  }

  private newerCodeRequired(version?: number | null): StateSyncLogError {
    const stop = this.stopInfo
    if (version === undefined)
      version = stop?.reason === "versionRequired" ? stop.requiredVersion : null
    return newerCodeRequired(version)
  }

  // --- replay ----------------------------------------------------------------------------------

  private processEntries(entries: readonly StateSyncLogEntry[]): void {
    this.publishReplay(this.replayEntries(entries), entries.length > 0)
  }

  private replayEntries(entries: readonly StateSyncLogEntry[]): Replayed {
    const view: { undone: (readonly StateSyncLogResolvedOp[])[] | null } = { undone: null }
    const applied: (readonly StateSyncLogResolvedOp[])[] = []
    const rejections: StateSyncLogTxRejected[] = []
    const processed: StateSyncLogEntry[] = []
    let gap = false
    let fault: ValidatorFault | null = null
    let requires: number | null | undefined

    const touchView = () => {
      if (view.undone !== null) return
      view.undone = []
      for (let i = this.outbox.pending.length - 1; i >= 0; i--) {
        const pending = this.outbox.pending[i]
        if (pending.failure) continue
        view.undone.push(pending.inverseOps)
        this.rules.revert(pending.inverseOps, pending.before, pending.after)
      }
    }
    const reject = (tx: Tx, reason: StateSyncLogTxRejected["reason"], message?: string) => {
      if (!this.outbox.isMine(tx.client)) return
      rejections.push({ txId: txIdOf(tx), ops: tx.ops, reason, message })
    }
    /** The observers hear what a pending tx of this client did on the canonical state. */
    const observe = (tx: Tx, ok: boolean, before: State) => {
      // the hot path of a replay: nothing is worked out when nobody observes
      if (this.observers.size === 0) return
      this.tellDecided(txIdOf(tx), () =>
        ok
          ? { state: "accepted", before: this.rules.plain(before), ops: tx.ops }
          : { state: "rejected" }
      )
    }

    const { canon, outbox } = this
    this.revisedInReplay = false
    const replay = () => {
      for (const entry of entries) {
        if (entry.index <= canon.cursor) continue
        if (entry.index !== canon.cursor + 1) {
          gap = true
          break
        }
        const read = canon.read(entry)
        if ("requires" in read) {
          requires = read.requires
          break
        }
        const { tx } = read
        if (tx !== null) {
          const own = outbox.isMine(tx.client)
          const mine = own ? outbox.findIndex(tx) : -1
          const first = outbox.pending[0]
          // the copy pending here is taken for what the log has only if it is the same bytes:
          // the ops of a revisable tx change, and another session may have sent an older one
          if (
            mine === 0 &&
            view.undone === null &&
            !first.unresolved &&
            first.failure?.reason !== "outdatedVersion" &&
            sameBytes(entry.bytes, first.bytes) &&
            canon.isOn(first.before)
          ) {
            const before = canon.state
            outbox.take(0)
            if (first.failure) reject(tx, first.failure.reason, first.failure.message)
            else canon.decidedAs(first.after)
            observe(tx, first.failure === null, before)
          } else {
            touchView()
            const before = canon.state
            const result = canon.apply(tx.ops)
            if (mine >= 0) outbox.take(mine)
            if (!result.ok) reject(tx, result.reason, result.message)
            else if (canon.state !== before) applied.push(result.resolvedOps)
            if (mine >= 0) observe(tx, result.ok, before)
          }
          // a revisable tx that what was just decided gave its final ops is placed again, to be
          // fixed with them
          if (this.revisedInReplay) {
            this.revisedInReplay = false
            touchView()
          }
          if (own) outbox.noteReceipt(tx.client, { seq: tx.seq, index: entry.index })
        }
        canon.advance(entry, tx?.client ?? null)
        processed.push(entry)
      }
      if (outbox.pending.some((pending) => outbox.hasLanded(pending.tx, canon.cursor))) {
        touchView()
        this.settleLanded()
      }
      if (view.undone !== null) this.rebuildOptimistic()
    }

    this.replaying = true
    try {
      this.rules.batch(replay)
    } catch (error) {
      fault = error instanceof ValidatorFault ? error : new ValidatorFault(error)
    } finally {
      this.replaying = false
    }
    canon.settle()
    return { processed, rejections, undone: view.undone, applied, gap, fault, requires }
  }

  private publishReplay(replayed: Replayed, read: boolean): void {
    const { processed, rejections, undone, applied, gap, fault, requires } = replayed
    if (processed.length > 0) this.persist({ kind: "entries", entries: processed })
    if (fault) {
      this.settleLanded()
      this.outbox.settleReplayed(rejections)
      this.listeners.rejected(rejections, () => this.ended)
      if (this.ended) return
      this.onConnectionError(fault)
      return
    }

    this.outbox.settleReplayed(rejections)
    if (undone !== null) {
      const undoneOps = undone
      const redone = this.outbox.pending.map((pending) => pending.resolvedOps)
      this.notify({
        source: "remote",
        rebased: undoneOps.some((ops) => ops.length > 0),
        getAppliedOps: () => [...undoneOps, ...applied, ...redone].flat(),
      })
    }
    this.listeners.rejected(rejections, () => this.ended)
    if (this.ended) return
    if (requires !== undefined) {
      this.stopForVersion(requires)
      return
    }
    this.statusMayHaveChanged()
    if (this.ended) return
    if (gap) this.catchUp()
    this.commits.look(read)
  }

  private rebuildOptimistic(): void {
    const observers = [...this.observers]
    const revisions = observers.length > 0 || this.outbox.pending.some((one) => one.revisable)
    this.optimistic = this.outbox.place(
      this.rules,
      this.canon.state,
      revisions
        ? {
            maxEntryBytes: this.maxEntryBytes(),
            placed: (one) => {
              if (observers.length === 0) return
              const txId = txIdOf(one.tx)
              const told = observers.filter((observer) => observer.tracks(txId))
              if (told.length === 0) return
              const applies = one.failure === null && !one.unresolved
              const before = applies ? this.rules.plain(one.before) : null
              for (const observer of told) observer.placed(txId, one.tx.ops, before)
            },
          }
        : undefined
    )
    // what changed in a revisable tx reaches the disk now (only those whose bytes changed)
    this.persistRevisions()
  }

  /** The largest entry this client may write: the lower of its own limit and the store's. */
  private maxEntryBytes(): number {
    return Math.min(
      this.options.maxEntryBytes ?? Number.POSITIVE_INFINITY,
      this.storeLimits.maxEntryBytes
    )
  }

  // --- sending ---------------------------------------------------------------------------------

  private send(): void {
    const { life } = this
    if (life.kind !== "running" || life.appending !== null) return
    if (this.connectionState !== "live" || this.isReadOnly()) return
    if (this.outbox.pending.length === 0 || !this.canon.upgraded) return
    const appending: Appending<State> = { batch: [], stale: false }
    life.appending = appending
    let batch: PendingTx<State>[] = []
    this.inputs.call(
      () => {
        const may = this.connectionState === "live" && !this.isReadOnly() && this.canon.upgraded
        if (this.life === life && may) batch = this.outbox.nextBatch(APPEND_LIMIT, APPEND_BYTES)
        if (batch.length === 0) {
          life.appending = null
          return null
        }
        appending.batch = batch
        appending.stale = false
        for (const pending of batch) pending.sent = true
        const [first] = batch
        return {
          ...this.writer(),
          client: first.tx.client,
          firstSeq: first.tx.seq,
          baseIndex: first.baseIndex,
          entries: batch.map((pending) => pending.bytes),
        }
      },
      (args) => this.connection.append(args),
      (outcome) => this.onAppendAnswer(life, appending, batch, outcome)
    )
  }

  private onAppendAnswer(
    life: Running<State>,
    appending: Appending<State>,
    batch: PendingTx<State>[],
    answer: Outcome<StateSyncLogAppendResult>
  ): void {
    life.appending = null
    if ("error" in answer) {
      const { error } = answer
      if (this.ended) return
      const code = error instanceof StateSyncLogError ? error.code : null
      const { stale } = appending
      const refused = code !== null && code !== "unavailable"
      if (stale && (refused || this.running?.sync.kind === "live")) {
        this.catchUp()
      } else if (code === "tooLarge" && !this.refusedForSize) {
        this.refusedForSize = true
        this.catchUp()
      } else {
        this.writeFailed(error)
      }
      return
    }

    if (this.ended) return
    this.refusedForSize = false
    this.refusedForHistory = false
    const result = answer.value
    this.noteHeadVersion(result.headVersion)
    const { client } = batch[0].tx
    if (!isAppendResult(result)) {
      this.catchUp()
      this.send()
      return
    }
    if (result.kind === "expired") {
      this.outbox.setNoReceipt(client)
      this.outbox.sweptTo(result.sweptIndex)
      this.catchUp()
      return
    }
    this.outbox.noteReceipt(client, result.receipt)
    if (result.kind === "outOfSequence") {
      this.catchUp()
      return
    }
    if (result.receipt.index > this.canon.cursor) {
      this.catchUp()
    } else if (this.settleLanded()) {
      try {
        this.resetView(true)
      } catch (error) {
        this.onConnectionError(error instanceof ValidatorFault ? error : new ValidatorFault(error))
        return
      }
      this.statusMayHaveChanged()
    }
    this.send()
  }

  // --- commits ---------------------------------------------------------------------------------

  private canCommit(): boolean {
    return !this.ended && !this.isReadOnly() && this.connectionState === "live"
  }

  private checkCanCommit(mayBeOffline = false): void {
    if (this.ended) throw new StateSyncLogError("stopped")
    if (this.isReadOnly()) throw new StateSyncLogError("unauthorized")
    if (!mayBeOffline && this.connectionState === "offline") {
      throw new StateSyncLogError("unavailable")
    }
  }

  private writeFailed(error: unknown): void {
    const code = error instanceof StateSyncLogError ? error.code : "unavailable"
    if (code === "tooLarge" || code === "invalidValue") {
      this.stop({ reason: "refused", error: error as StateSyncLogError })
    } else if (code === "unauthorized") {
      this.setPermission("refused")
      this.catchUp()
    } else if (code === "historyMismatch" && !this.refusedForHistory) {
      this.refusedForHistory = true
      this.otherIncarnation()
    } else {
      this.onConnectionError(error)
    }
  }

  // --- notifications and status ----------------------------------------------------------------

  private notify(change: StateSyncLogChange): void {
    this.listeners.changed(this.optimistic, change)
  }

  private computeStatus(): StateSyncLogStatus {
    return {
      connection: this.connectionState,
      pendingTxs: this.outbox.pending.length,
      hiddenTxs: this.outbox.hidden,
      uncommittedEntries: this.canon.cursor - this.canon.through,
      stopped: this.stopInfo,
      readOnly: this.isReadOnly(),
    }
  }

  private statusMayHaveChanged(): void {
    if (!this.listeners.statusMayHaveChanged()) return
    if (this.syncedWaiters.length > 0 && this.connectionState === "live") {
      const waiting: DecidedWaiter[] = []
      const decided: DecidedWaiter[] = []
      for (const waiter of this.syncedWaiters) {
        ;(this.isDecidedThrough(waiter.order) ? decided : waiting).push(waiter)
      }
      this.syncedWaiters = waiting
      for (const waiter of decided) waiter.resolve(this.canon.cursor)
    }
  }

  // --- the end ---------------------------------------------------------------------------------

  private stop(stop: StateSyncLogStop): void {
    if (this.ended) return
    this.end(stop)
    this.statusMayHaveChanged()
    this.dropOthers(() => {
      if (stop.reason === "versionRequired") this.failLoad(this.newerCodeRequired())
      else if (stop.reason === "validatorFault") this.failLoad(stop.error)
      else this.failLoad(new StateSyncLogError("stopped"))
    })
  }

  private end(stopped: StateSyncLogStop | null): void {
    const { life } = this
    if (life.kind !== "running") return
    if (life.sync.kind === "offline") clearTimeout(life.sync.retry)
    const connection = this.connectionState
    // the ephemeral state says goodbye while the connection is still there
    this.ending = true
    const watcher = this.ephemeralWatcher
    this.ephemeralWatcher = null
    if (watcher !== null) callLogging(() => watcher.ending())
    this.commits.stop()
    this.life =
      stopped === null
        ? { kind: "ended", connection, stopped, disposed: true }
        : { kind: "ended", connection, stopped, disposed: false }
    this.unsubscribeFromConnection?.()
    this.unsubscribeFromConnection = null
    const waiters = this.syncedWaiters
    this.syncedWaiters = []
    for (const waiter of waiters) waiter.reject(new StateSyncLogError("stopped"))
    this.outbox.stopUndecided(new StateSyncLogError("stopped"))
    const observers = [...this.observers]
    this.observers.clear()
    for (const observer of observers) observer.ended()
    for (const then of this.readWaiters.splice(0)) then()
    if (stopped === null) {
      this.failLoad(new StateSyncLogError("stopped", "disposed of while loading"))
    }
  }
}

/** Where a client is in the log of its store. */
type Position = { cursor: number; headVersion: number; through: number }

/** What a replay of entries left to publish (`StateSyncLogDoc.replayEntries`). */
type Replayed = {
  processed: StateSyncLogEntry[]
  rejections: StateSyncLogTxRejected[]
  undone: (readonly StateSyncLogResolvedOp[])[] | null
  applied: (readonly StateSyncLogResolvedOp[])[]
  gap: boolean
  fault: ValidatorFault | null
  requires: number | null | undefined
}

/** Whether the store is behind where a client of its history was when it asked. */
function isBehind(answer: SyncOk, was: Position): boolean {
  if (answer.lastIndex < was.cursor) return true
  const { head } = answer
  return head !== undefined && (head.headVersion < was.headVersion || head.through < was.through)
}

/** Whether the answer of an append says what the store has of that author. */
function isAppendResult(result: StateSyncLogAppendResult): boolean {
  const { kind, sweptIndex, receipt } = result as {
    kind?: unknown
    sweptIndex?: unknown
    receipt?: Partial<StateSyncLogReceipt> | null
  }
  if (kind === "expired") return Number.isSafeInteger(sweptIndex)
  if (kind !== "ok" && kind !== "outOfSequence") return false
  return Number.isSafeInteger(receipt?.seq) && Number.isSafeInteger(receipt?.index)
}
