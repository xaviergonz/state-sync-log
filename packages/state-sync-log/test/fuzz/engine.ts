import { appendFileSync, mkdirSync, rmSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { afterAll, describe, expect, it } from "vitest"
import type { StateSyncLogJSONValue } from "../../src/contracts/json"
import { parseLocalKey } from "../../src/doc/localRecords"
import {
  draft,
  isStateSyncLogError,
  plainStateOf,
  type StateSyncLogApplyTx,
  type StateSyncLogConnection,
  type StateSyncLogDiscardInfo,
  StateSyncLogDoc,
  type StateSyncLogDocLoader,
  StateSyncLogError,
  type StateSyncLogLocalPersistence,
  StateSyncLogMemoryStoreStorage,
  type StateSyncLogPush,
  type StateSyncLogSchema,
  type StateSyncLogStop,
  StateSyncLogStore,
  type StateSyncLogStoreDoc,
  type StateSyncLogStoreStorage,
  type StateSyncLogTx,
  type StateSyncLogTxDecision,
  update,
} from "../../src/index"
import { applyOps } from "../../src/ops/applyOps"
import type { StateSyncLogOp } from "../../src/ops/ops"
import { deepEqual } from "../../src/utils/deep"
import { type Gate, type GatedConnection, Scheduler, seeded } from "../scheduler"
import {
  backupOf,
  changePlan,
  MemoryLocalPersistence,
  restoreBackup,
  type StoreBackup,
} from "../utils"
import {
  applyIntent,
  type Board,
  chooseIntent,
  type Intent,
  initialBoard,
  migrateBoard,
  plainKit,
  type Rand,
  randOf,
  rulesOf,
  schemaOf,
  TASK_BAND,
  validateBoard,
  validateBoardV2,
} from "./board"
import { resetIds } from "./ids"
import { type Head, Reference } from "./reference"

// One engine for every fuzz of the document: a few clients edit a board as users do, go offline
// and come back, close and open their tabs, while every event from outside (a call, its answer,
// a push, a disk write, a timer) waits at a gate of the scheduler and is opened in an order the
// seed picks. A preset turns on what else may happen: backups restored, a deploy of newer code,
// the offline window passing, faults of the storage, the disk and the network.
//
// After every gate, the synced state of each client is what the log gives at the index it is
// at (`Reference`). At each rest, every client that is online agrees with the store, and with
// nothing pending. At the end, a commit, a reopen without the network, and every edit is
// somewhere: in the log, handed to the hook, or in an outbox.

export type Preset = {
  name: string
  /** The test file, for the line that replays a seed. */
  file: string
  seeds: number
  steps: number
  /**
   * The same users all along: the first two always have their tab open; of the others, the
   * last one opens with an empty disk each time (a private window), and the rest close their
   * tab now and then and open it again on their disk.
   */
  clients: number
  /**
   * What a step does, by weight; what is left of 1 opens gates. `churn`: one of the users who
   * come and go closes the tab, or comes back.
   */
  weights: { edit: number; offline: number; commit: number; reopen: number; churn: number }
  /** The chance, at each step, that a tab that is offline comes back: 1 / how long it stays. */
  backOnline: number
  /** How many entries after the head make a client commit: 8 if left out. */
  commitEvery?: number
  /** Comes to rest, and checks there, after every step: never two things in flight at once. */
  lockstep?: boolean
  /** Otherwise it comes to rest every this many steps. */
  restEvery?: number
  offlineWindowMs?: number
  /**
   * How long the chunks of a commit wait for it before they may be swept. Short: the sweep
   * timer of the store is opened now and then, and a commit may find its chunks gone.
   */
  blobGraceMs?: number
  /** One seed in three has a client that may only read: the last one, which comes and goes. */
  readOnlyClient?: boolean
  /** Backups taken as it goes, and one or two restored. */
  restores?: boolean
  /** Newer code is deployed, with a migration in one seed of two. */
  deploys?: boolean
  /** The clock of the store jumps past the offline window while a client waits to send. */
  expiry?: boolean
  /** The storage, the disk and the network fail now and then; tabs lose a record of the disk. */
  faults?: boolean
  /**
   * The server restarts now and then: a new store over the same storage, which drops the
   * connections, and one time in three takes edits only up to a lower size than before.
   */
  restarts?: boolean
  /** One seed in four deletes the document near its end. */
  deletes?: boolean
  /**
   * One seed in three, the tabs talk to the store over the protocol: a client and a server on
   * a channel that carries each way in order, and is closed when the tab goes offline.
   */
  protocol?: boolean
  /** At most this share of the emitted txs may be handed to the hook (`Stats.discarded`). */
  maxDiscarded: number
  /** The share of the emitted txs the log rejects is in this band. */
  rejected: [number, number]
  /** What the runs of the preset have to have been through, between them all. */
  covers: string[]
}

export type Stats = {
  runs: number
  /** Txs of edits, not counting the ones made again after a discard. */
  emitted: number
  reemitted: number
  /**
   * Of `emitted`, the ones handed to the hook, but for a deletion, what the server takes, a
   * restore or a migration: the ones the library could have kept.
   */
  discarded: number
  /** Of `emitted`, the ones handed to the hook because the document was deleted. */
  discardedByDeletion: number
  /**
   * Of `emitted`, the ones handed to the hook because the server changed what it takes: the user
   * may no longer write, or an edit is over a limit it lowered.
   */
  discardedByServer: number
  /**
   * Of `emitted`, the ones handed to the hook because a backup was restored: they were made on a
   * history the store no longer has.
   */
  discardedByRestore: number
  /**
   * Of `emitted`, the ones handed to the hook because their tab reloaded on code that migrates
   * the state: they were written for the shape before.
   */
  discardedByMigration: number
  /** Of `emitted`, the ones that were only on the disk of a private window, gone with it. */
  lostWithDisk: number
  /** Of what is emitted, the txs the log rejected. */
  rejected: number
  /** Edits that `update` refused: they never were txs. */
  localRejected: number
  restPoints: number
  /** Rest points after the warmup, and the ones of them with the board as rich as it should. */
  warmRestPoints: number
  richRestPoints: number
  seen: Record<string, number>
}

export function newStats(): Stats {
  return {
    runs: 0,
    emitted: 0,
    reemitted: 0,
    discarded: 0,
    discardedByDeletion: 0,
    discardedByServer: 0,
    discardedByRestore: 0,
    discardedByMigration: 0,
    lostWithDisk: 0,
    rejected: 0,
    localRejected: 0,
    restPoints: 0,
    warmRestPoints: 0,
    richRestPoints: 0,
    seen: {},
  }
}

/** Steps before the board is expected to be in its band. */
const WARMUP = 20
/** How far a rest lets the clock go on, for the timers that are due by then. */
const REST_HORIZON_MS = 30_000
/** The users whose tab is always open. */
const STEADY = 2
const AUTO_COMMIT = { maxEntries: 8, idleMs: 60_000, turnDelayMs: { min: 2_000, max: 20_000 } }

type Session = {
  name: string
  slot: Slot
  version: 1 | 2
  loader: StateSyncLogDocLoader<Board>
  doc: StateSyncLogDoc<Board> | null
  /** Why it did not load, if it did not. */
  failed: string | null
  connection: GatedConnection
  /** How many times the hook was handed each tx. */
  told: Map<string, number>
  /** The state, kept by applying the ops of each change. */
  mirror: Board | null
  /** What must never happen, seen in a listener: thrown at the next check. */
  broken: string | null
  putsAfterDeletion: number
  notified: number
  /** Closed by the test, as a tab that is closed. */
  closed: boolean
  /**
   * A mirror of the state decides each tx (`applyTx`) instead of the validator: what it holds,
   * which the document keeps where its view is.
   */
  decider: { state: Board | null } | null
  /** What it showed when it ended: none of it changes after. */
  ended: { state: Board; synced: Board; notified: number } | null
}

/** A tab of the application, on its disk: one session after another. */
type Slot = {
  name: string
  disk: MemoryLocalPersistence
  sessions: number
  current: Session
  readOnly: boolean
  /**
   * "steady": its tab is always open. "disk": it closes it and opens it again on its disk.
   * "fresh": the same, but each time it opens, its disk is empty.
   */
  kind: "steady" | "disk" | "fresh"
  /** Edits the hook was handed that the user makes again. */
  redo: Intent[]
}

/** The phases of a document, which are private to it. */
type Phases = {
  sync: { kind: string; pushed?: object | null }
  appending: object | null
}

/** What a document has pending, which is private to it. */
type PendingProbe = {
  pending: {
    tx: { client: string; seq: number; ops: StateSyncLogOp[]; ver: number }
    bytes: Uint8Array
    placement:
      | { kind: "unplaced" | "hidden" | "applied" | "outdated" }
      | { kind: "failed"; reason: string }
  }[]
  bytes: number
}

/** A tx as the application holds it, and what it was told of it. */
type Handle = {
  session: Session
  tx: StateSyncLogTx
  /** The decision it was last seen with. */
  seen: StateSyncLogTx["decision"]
  /** What `whenDecided` gave, once it did. */
  settled: { decision: StateSyncLogTxDecision } | { error: unknown } | null
}

/** What the document holds of the log, which is private to it. */
type CanonProbe = {
  canon: { cursor: number; headCode: number; through: number; upgraded: boolean }
}

/** A seed for each step of a run, so that a step taken out leaves the others as they were. */
function mix(seed: number, step: number): number {
  let h = Math.imul(seed ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(step + 1, 0xc2b2ae35)
  h ^= h >>> 16
  h = Math.imul(h, 0x27d4eb2f)
  return (h ^ (h >>> 15)) >>> 0
}

/** Where two values first differ, for the message of a failure. */
function difference(a: unknown, b: unknown, path = ""): string {
  if (deepEqual(a as StateSyncLogJSONValue, b as StateSyncLogJSONValue)) return "(none)"
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return `${path || "/"}: ${JSON.stringify(a)} against ${JSON.stringify(b)}`
  }
  const keys = new Set([...Object.keys(a), ...Object.keys(b)])
  for (const key of keys) {
    const x = (a as Record<string, unknown>)[key]
    const y = (b as Record<string, unknown>)[key]
    if (!deepEqual(x as StateSyncLogJSONValue, y as StateSyncLogJSONValue))
      return difference(x, y, `${path}/${key}`)
  }
  return `${path || "/"}: the same keys in another order`
}

const same = (a: Board, b: Board) =>
  deepEqual(a as unknown as StateSyncLogJSONValue, b as unknown as StateSyncLogJSONValue)

export class Run {
  readonly scheduler = new Scheduler()
  /** For the application: whether an edit handed to the hook is made again. */
  private readonly random: Rand
  private readonly faultRandom: Rand
  /** How far the clock of the store is ahead of the one of the clients. */
  private skew = 0
  private faultsOn = false
  /** Whether the tabs of this run talk to the store over the protocol. */
  private readonly overProtocol: boolean
  private store!: StateSyncLogStore
  /** The storage of every store of the run, which a restart keeps. */
  private storageOfRun!: StateSyncLogStoreStorage
  /** The connections of the tabs, which a restart moves to the new store. */
  private readonly relays: (() => void)[] = []
  private maxEntryBytes: number | undefined = undefined
  private storeDoc!: StateSyncLogStoreDoc
  private generation = ""
  private readonly ref = new Reference<Board>(validateBoard, (id) => {
    // what the hook was handed is out of the document for good
    const reason = this.told.get(id)
    if (reason !== undefined) {
      this.broken ??= `${id} went in the log after it was handed over (${reason})`
    }
  })
  /** The tabs that are open. */
  private readonly slots: Slot[] = []
  /** The users who closed their tab, and may come back to it. */
  private readonly away: Slot[] = []
  /** The users who have not opened theirs yet. */
  private readonly unopened: {
    name: string
    readOnly: boolean
    kind: Slot["kind"]
    disk: MemoryLocalPersistence
  }[] = []
  private readonly sessions: Session[] = []
  /** The code a session that opens from now on runs. */
  private version: 1 | 2 = 1
  private migrating = false
  private deleted = false
  private readonly backups: {
    data: StoreBackup
    generation: string
    lastIndex: number
    heads: Head[]
  }[] = []
  /** When the events of the preset happen: the first step at or after each. */
  private readonly plan: {
    restores: number[]
    deploy: number
    expiry: number
    deletion: number
  }
  private expired = false
  private deployed = false
  /** The intent of each tx emitted, by its id. */
  private readonly intents = new Map<string, Intent>()
  /** The ops of each tx emitted, by its id. */
  private readonly opsOf = new Map<string, StateSyncLogOp[]>()
  /** The tx of each edit, as `update` gave it. */
  private readonly handles: Handle[] = []
  /** What must never happen, seen where it cannot be thrown: thrown at the next check. */
  private broken: string | null = null
  /** The txs that made an edit again. */
  private readonly reemitted = new Set<string>()
  /** Every tx handed to the hook, of any session. */
  private readonly told = new Map<string, StateSyncLogDiscardInfo<Board>["reason"]>()
  /** Txs a tab had not written to its disk when it was closed: lost with it. */
  private readonly unpersistedAtClose = new Set<string>()
  /**
   * The connections that lost a push while they stayed up. The heartbeat of the transport finds
   * it within a beat, and tells the document it is behind (docs/08-connections-and-transports.md).
   */
  private readonly beats = new Set<GatedConnection>()
  /** Txs whose record was lost from the disk. */
  private readonly lostRecords = new Set<string>()
  /** Txs on the disk of a fresh tab when it opened again: gone with it. */
  private readonly wiped = new Set<string>()
  /** The generations whose upgrade was counted. */
  private readonly counted = new Set<string>()
  private nextItem = 0
  private step = 0
  /** The state of the store at the last rest. */
  private expected: Board | null = null

  constructor(
    readonly preset: Preset,
    readonly seed: number,
    private readonly stats: Stats
  ) {
    this.random = randOf(seeded(mix(seed, -1)))
    this.faultRandom = randOf(seeded(mix(seed, -2)))
    this.overProtocol = preset.protocol === true && seed % 3 === 1
    const at = randOf(seeded(mix(seed, -3)))
    const { steps } = preset
    const between = (from: number, to: number) =>
      Math.floor(steps * (from + (to - from) * at.next()))
    const restores = 1 + (seed % 2)
    this.plan = {
      restores: preset.restores
        ? Array.from({ length: restores }, () => between(0.3, 0.85)).sort((a, b) => a - b)
        : [],
      deploy: preset.deploys ? between(0.3, 0.6) : Number.POSITIVE_INFINITY,
      expiry: preset.expiry ? between(0.3, 0.6) : Number.POSITIVE_INFINITY,
      deletion: preset.deletes && seed % 4 === 0 ? between(0.85, 0.95) : Number.POSITIVE_INFINITY,
    }
  }

  private count(what: string): void {
    this.stats.seen[what] = (this.stats.seen[what] ?? 0) + 1
  }

  /** The whole run, or only the steps given. */
  async play(only?: readonly number[]): Promise<void> {
    try {
      await this.start()
      const steps = only ?? Array.from({ length: this.preset.steps }, (_, i) => i)
      for (const step of steps) {
        this.step = step
        await this.stepOnce(randOf(seeded(mix(this.seed, step))))
        if (this.preset.lockstep || (step + 1) % (this.preset.restEvery ?? 1) === 0) {
          await this.rest()
        }
      }
      await this.finish()
      this.tally()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const { preset, seed } = this
      throw new Error(
        `${preset.name}, seed ${seed}, step ${this.step}: ${message}\n` +
          `replay: FUZZ_SEED=${seed} npx vitest run ${preset.file}\n` +
          this.scheduler.trace.slice(-80).join("\n"),
        { cause: error }
      )
    } finally {
      if (process.env.FUZZ_TRACE) {
        const notes = this.scheduler.trace.filter((line) => line.startsWith("# "))
        process.stderr.write(`${this.preset.name}, seed ${this.seed}:\n${notes.join("\n")}\n`)
      }
      this.scheduler.uninstall()
      this.store?.dispose()
    }
  }

  private async start(): Promise<void> {
    resetIds()
    this.scheduler.install(seeded(mix(this.seed, -4)))
    this.storageOfRun = this.storage()
    this.store = this.newStore()
    this.storeDoc = await this.store.createDoc({ initialState: initialBoard() })
    this.generation = await this.store.generation()
    this.ref.begin(this.generation, initialBoard())
    this.scheduler.invariant(() => this.checkAlways())
    const who = randOf(seeded(mix(this.seed, -5)))
    const { clients, readOnlyClient } = this.preset
    const disks: MemoryLocalPersistence[] = []
    const users = (
      name: string,
      readOnly: boolean,
      kind: Slot["kind"],
      disk: MemoryLocalPersistence
    ) => {
      // the ones who come and go may be there from the start, or not yet
      if (kind === "steady" || who.chance(0.5)) this.addSlot(name, readOnly, kind, disk)
      else this.unopened.push({ name, readOnly, kind, disk })
    }
    for (let i = 0; i < clients; i++) {
      const readOnly = readOnlyClient === true && this.seed % 3 === 0 && i === clients - 1
      const kind = i < STEADY ? "steady" : i === clients - 1 ? "fresh" : "disk"
      disks.push(new MemoryLocalPersistence())
      users(String.fromCharCode(97 + i), readOnly, kind, disks[i])
    }
    // one seed in two, the first who keeps a disk has a second tab open on it now and then
    const first = disks[STEADY]
    if (this.seed % 2 === 1 && clients > STEADY + 1) {
      users(String.fromCharCode(97 + clients), false, "disk", first)
    }
    this.faultsOn = this.preset.faults === true
    // they load in peace: what a load meets is for the one that opens later
    await this.rest()
  }

  private newStore(): StateSyncLogStore {
    return new StateSyncLogStore({
      storage: this.storageOfRun,
      now: () => Date.now() + this.skew,
      offlineWindowMs: this.preset.offlineWindowMs,
      blobGraceMs: this.preset.blobGraceMs,
      maxEntryBytes: this.maxEntryBytes,
    })
  }

  /**
   * The server stops and starts again: what the store held in memory is gone, the sockets drop,
   * and the tabs that were online connect again to the new one.
   */
  private restart(r: Rand): void {
    this.store.dispose()
    if (r.chance(1 / 3)) {
      this.maxEntryBytes = this.maxEntryBytes === undefined ? 5 * 1024 : undefined
    }
    this.store = this.newStore()
    this.storeDoc = this.store.doc(this.storeDoc.docId)
    for (const attach of this.relays) attach()
    const lower = this.maxEntryBytes !== undefined
    this.scheduler.note(`the server restarts${lower ? ", taking edits up to 5 KiB" : ""}`)
    this.count(lower ? "the server restarts, with a lower limit" : "the server restarts")
    for (const slot of this.slots) {
      const { connection } = slot.current
      if (!connection.online) continue
      connection.disconnect()
      connection.reconnect()
    }
  }

  /** A connection to the store there is now: a restart moves it to the new one. */
  private relay(readOnly: boolean): StateSyncLogConnection {
    const listeners = new Set<(push: StateSyncLogPush) => void>()
    let inner!: StateSyncLogConnection
    let unsubscribe = () => {}
    const attach = () => {
      unsubscribe()
      inner = this.storeDoc.createConnection({ readOnly })
      unsubscribe = inner.subscribe((push) => {
        for (const listener of [...listeners]) listener(push)
      })
    }
    attach()
    this.relays.push(attach)
    return {
      docId: inner.docId,
      sync: (args) => inner.sync(args),
      append: (args) => inner.append(args),
      commit: (args) => inner.commit(args),
      putBlobs: (blobs) => inner.putBlobs(blobs),
      touchBlobs: (keys) => inner.touchBlobs(keys),
      joinEphemeral: (sessionId, listener) => inner.joinEphemeral(sessionId, listener),
      getBlobs: async (keys) => {
        const blobs = await inner.getBlobs(keys)
        if (blobs.includes(null)) this.count("chunks read after they were swept")
        return blobs
      },
      subscribe: (listener) => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    }
  }

  /**
   * The storage of the store, in memory: what each append took goes to the reference before
   * anything can go wrong with its answer. With faults, a call fails now and then, before it
   * is made or after (the answer of the database is lost).
   */
  private storage(): StateSyncLogStoreStorage {
    const inner = new StateSyncLogMemoryStoreStorage()
    const faulty = new Set([
      "append",
      "commit",
      "sync",
      "read",
      "putBlobs",
      "touchBlobs",
      "getBlob",
    ])
    return new Proxy(inner, {
      get: (target, name) => {
        const value = Reflect.get(target, name)
        if (typeof value !== "function") return value
        if (!faulty.has(name as string)) return value.bind(target)
        return async (...args: unknown[]) => {
          // commits are few while faults are on (most of them end at rest, where nothing
          // fails): they fail more often, or they would hardly fail, and mostly after, where the
          // head is in and the committer does not know it
          const commit = name === "commit"
          const odds = commit ? 0.85 : 0.03
          const roll = this.faultsOn ? this.faultRandom.next() : 1
          if (roll < (commit ? 0.1 : odds / 2)) {
            this.count(`storage fails before ${String(name)}`)
            throw new StateSyncLogError("unavailable")
          }
          const result = await value.apply(target, args).catch((error: unknown) => {
            if (isStateSyncLogError(error)) this.count(`storage ${String(name)}: ${error.code}`)
            throw error
          })
          if (name === "append") {
            this.ref.record((args[1] as { generation: string }).generation, result.entries)
          }
          if (name === "commit" && result.ok) {
            const { generation, through } = args[1] as { generation: string; through: number }
            this.ref.committed(generation, { through, version: result.head.version })
          }
          if (roll < odds) {
            this.count(`storage fails after ${String(name)}`)
            throw new StateSyncLogError("unavailable")
          }
          return result
        }
      },
    }) as StateSyncLogStoreStorage
  }

  private addSlot(
    name: string,
    readOnly: boolean,
    kind: Slot["kind"],
    disk: MemoryLocalPersistence
  ): void {
    const slot = { name, disk, sessions: 0, readOnly, kind, redo: [] }
    this.slots.push(slot as unknown as Slot)
    this.open(slot as unknown as Slot, true)
  }

  /** A new session of the tab, on its disk, with the code there is now. */
  private open(slot: Slot, online: boolean): Session {
    const { scheduler } = this
    if (slot.kind === "fresh" && slot.sessions > 0) {
      // a private window: what its disk had is gone, and what it had not sent with it
      for (const id of this.outboxIds(slot)) this.wiped.add(id)
      slot.disk = new MemoryLocalPersistence()
      this.count("a user opens with an empty disk")
    }
    slot.sessions++
    const name = `${slot.name}${slot.sessions}`
    const relay = () => this.relay(slot.readOnly)
    const connection = this.overProtocol
      ? scheduler.protocolConnection(
          name,
          this.storeDoc.docId,
          // the store there is when the server reads, which a restart replaces
          {
            incarnationOf: (docId) => this.store.incarnationOf(docId),
            doc: () => ({ createConnection: relay }),
          }
        )
      : scheduler.connection(name, relay())
    if (!online) connection.disconnect()
    const session: Session = {
      name,
      slot,
      version: this.version,
      loader: null as unknown as StateSyncLogDocLoader<Board>,
      doc: null,
      failed: null,
      connection,
      told: new Map(),
      mirror: null,
      broken: null,
      putsAfterDeletion: 0,
      notified: 0,
      closed: false,
      ended: null,
      decider: this.random.chance(0.3) ? { state: null } : null,
    }
    const inner = scheduler.persistence(name, slot.disk)
    const persistence: StateSyncLogLocalPersistence = {
      load: inner.load,
      write: (docId, request) =>
        inner.write(
          docId,
          changePlan(request, (writes) => {
            const status = session.doc?.getStatus() ?? session.loader.getStatus()
            if (status.stopped?.reason === "documentDeleted") {
              session.putsAfterDeletion += writes.filter((write) => write.kind === "put").length
            }
            return writes
          })
        ),
    }
    const loader = StateSyncLogDoc.loader<Board>({
      ...this.schemaFor(session),
      connection,
      persistence,
      autoCommit: { ...AUTO_COMMIT, maxEntries: this.preset.commitEvery ?? AUTO_COMMIT.maxEntries },
      beforeDiscardLocalChanges: (info) => this.onDiscard(session, info),
    })
    session.loader = loader
    loader.subscribeTxRejected((event) => {
      this.count(`rejected ${event.reason}`)
      if (this.intents.has(event.txId) && !this.reemitted.has(event.txId)) this.stats.rejected++
    })
    loader.subscribeFault((fault) => {
      this.count(`fault ${fault.kind}`)
      if (fault.kind === "divergence") session.broken = `a fault: divergence at ${fault.through}`
    })
    let stop: StateSyncLogStop | null = null
    loader.subscribeStatus(({ stopped }) => {
      if (stopped === stop) return
      stop = stopped
      if (stopped !== null) this.count(`stop ${stopped.reason}`)
      if (stopped?.reason === "validatorFault") {
        session.broken = `the rules broke: ${String(stopped.error)}`
      }
    })
    loader.subscribe((state, change) => {
      session.notified++
      if (change.rebased) this.count("rebased")
      if (session.mirror === null) return
      const ops = change.getAppliedOps()
      if (ops === null) this.count("a change without its ops")
      session.mirror = ops ? applyOps(session.mirror, ops) : state
      if (!same(session.mirror, state)) {
        session.broken = `its applied ops do not give its state: ${difference(session.mirror, state)}`
      }
      if (change.source === "remote") this.fromListener(session)
    })
    loader.load().then(
      (doc) => {
        session.doc = doc
        session.mirror ??= doc.getState()
      },
      (error) => {
        session.failed = isStateSyncLogError(error) ? error.code : String(error)
      }
    )
    slot.current = session
    this.sessions.push(session)
    if (this.slots.some((other) => other !== slot && other.disk === slot.disk)) {
      this.count("two tabs open on one disk")
    }
    scheduler.note(`${name} opens${online ? "" : " offline"}, on version ${this.version}`)
    return session
  }

  /** The schema a tab opens with: its rules by a mirror, in some tabs. */
  private schemaFor(session: Session): StateSyncLogSchema<Board> {
    const { version, migrations } = schemaOf(this.version, this.migrating)
    if (session.decider === null) return schemaOf(this.version, this.migrating)
    this.count("a tab decides by a mirror (applyTx)")
    return { version: version ?? 1, migrations, applyTx: this.applyTxOf(session, session.decider) }
  }

  /**
   * The rules of the board as a mirror of the state: it checks that each call finds it where
   * the one before left it, and that the ops given go from one state to the other.
   */
  private applyTxOf(
    session: Session,
    decider: { state: Board | null }
  ): StateSyncLogApplyTx<Board> {
    const validate = rulesOf(this.version, this.migrating)
    const fail = (what: string) => {
      session.broken ??= `its mirror (applyTx): ${what}`
    }
    return {
      reset: (state) => {
        decider.state = plainStateOf(state)
        this.count("applyTx reset")
      },
      apply: (ops, { previous, candidate, inverseOps, source }) => {
        const before = plainStateOf(previous)
        const after = plainStateOf(candidate)
        if (decider.state === null || !same(decider.state, before)) {
          fail(`a ${source} tx applies to another state than the one it holds`)
        }
        if (!same(applyOps(before, ops), after))
          fail(`the ops of a ${source} tx do not give its candidate`)
        if (!same(applyOps(after, inverseOps), before))
          fail(`the inverse ops of a ${source} tx do not undo it`)
        validate(after, { previous: before })
        decider.state = after
        this.count(`applyTx apply ${source}`)
      },
      revert: (inverseOps, { previous, candidate }) => {
        const before = plainStateOf(previous)
        if (decider.state === null || !same(decider.state, plainStateOf(candidate))) {
          fail("a revert from another state than the one it holds")
        }
        if (!same(applyOps(decider.state as Board, inverseOps), before)) {
          fail("a revert whose ops do not give the previous state")
        }
        decider.state = before
        this.count("applyTx revert")
      },
    }
  }

  /**
   * Now and then the application answers a change from the log from inside its listener: an
   * edit, a commit, a retry, or the tab closed and opened again.
   */
  private fromListener(session: Session): void {
    const { slot, doc } = session
    if (doc === null || slot.current !== session || session.closed) return
    if (this.step >= this.preset.steps || !this.random.chance(0.04)) return
    const roll = this.random.int(4)
    this.count("something done from a listener")
    this.scheduler.note(
      `${session.name}, from a listener: ${["edit", "commit", "resync", "reopen"][roll]}`
    )
    if (roll === 0) {
      this.count("an edit from a listener")
      this.edit(slot, this.random)
    } else if (roll === 1) {
      if (slot.readOnly || doc.getStatus().stopped !== null) return
      this.count("a commit from a listener")
      doc.commit().catch(() => {})
    } else if (roll === 2) {
      this.count("a resync from a listener")
      doc.resync()
    } else {
      this.count("a reopen from a listener")
      this.reopen(slot, session.connection.online)
    }
  }

  /** The tab is closed, and opened again on its disk. With `lose`, a record of it is lost. */
  private reopen(slot: Slot, online: boolean, lose = false): void {
    this.close(slot, lose)
    this.open(slot, online)
  }

  /**
   * One of the users who come and go closes the tab, or comes back to it, or opens it for the
   * first time; never more than `clients` at once, and the same users all along.
   */
  private churn(r: Rand): void {
    const goes = this.slots.filter((slot) => slot.kind !== "steady")
    const choices = goes.length + this.away.length + this.unopened.length
    if (choices === 0) return
    let i = r.int(choices)
    if (i < goes.length) {
      const slot = goes[i]
      this.close(slot)
      this.slots.splice(this.slots.indexOf(slot), 1)
      this.away.push(slot)
      this.count("a user leaves")
      return
    }
    i -= goes.length
    if (i < this.away.length) {
      const [slot] = this.away.splice(i, 1)
      this.slots.push(slot)
      const online = r.chance(0.8)
      this.open(slot, online)
      this.count(online ? "a user comes back" : "a user comes back offline")
      return
    }
    const [user] = this.unopened.splice(i - this.away.length, 1)
    this.addSlot(user.name, user.readOnly, user.kind, user.disk)
    this.count("opens later")
  }

  /** The tab is closed: its disk is kept. With `lose`, a record of it is lost. */
  private close(slot: Slot, lose = false): void {
    const old = slot.current
    const { doc } = old
    if (doc !== null) {
      const stored = this.outboxIds(slot)
      const { pending } = (doc as unknown as { outbox: PendingProbe }).outbox
      for (const { tx } of pending) {
        const id = `${tx.client}:${tx.seq}`
        if (!stored.has(id)) this.unpersistedAtClose.add(id)
      }
      doc.dispose()
      old.ended ??= { state: doc.getState(), synced: doc.getSyncedState(), notified: old.notified }
    } else {
      old.loader.dispose()
    }
    old.closed = true
    // the socket goes with the tab
    old.connection.disconnect()
    let lost = false
    // a damaged record is an accepted limit of one tab: another tab still open on the disk holds
    // what it had, and sends what this record was of
    const shared = this.slots.some(
      (other) => other !== slot && other.disk === slot.disk && !other.current.closed
    )
    if (lose && !shared) {
      const key = this.firstOfAuthorWithTwo(slot)
      if (key !== null) {
        const parsed = parseLocalKey(key)
        if (parsed?.kind === "outbox") this.lostRecords.add(`${parsed.client}:${parsed.seq}`)
        slot.disk.docs.get(this.storeDoc.docId)?.delete(key)
        lost = true
        this.count("a record of the disk is lost")
      }
    }
    this.scheduler.note(`${old.name} is closed${lost ? ", and a record of its disk lost" : ""}`)
  }

  /** The ids of the txs in the outbox on the disk of a tab. */
  private outboxIds(slot: Slot): Set<string> {
    const ids = new Set<string>()
    for (const key of slot.disk.keys(this.storeDoc.docId)) {
      const parsed = parseLocalKey(key)
      if (parsed?.kind === "outbox") ids.add(`${parsed.client}:${parsed.seq}`)
    }
    return ids
  }

  /** The key of the first tx of an author that has two or more on the disk of a tab. */
  private firstOfAuthorWithTwo(slot: Slot): string | null {
    const keys = new Map<string, { seq: number; key: string }[]>()
    for (const key of slot.disk.keys(this.storeDoc.docId)) {
      const parsed = parseLocalKey(key)
      if (parsed?.kind !== "outbox") continue
      const author = `${parsed.history}/${parsed.client}`
      const of = keys.get(author) ?? []
      of.push({ seq: parsed.seq, key })
      keys.set(author, of)
    }
    for (const of of keys.values()) {
      if (of.length >= 2) return of.sort((a, b) => a.seq - b.seq)[0].key
    }
    return null
  }

  private onDiscard(session: Session, info: StateSyncLogDiscardInfo<Board>): void {
    this.count(`discard ${info.reason}`)
    this.scheduler.note(
      `${session.name} discards ${info.transactions.map((tx) => tx.id).join(", ")}: ${info.reason}`
    )
    this.checkDiscard(session, info)
    for (const { id } of info.transactions) {
      session.told.set(id, (session.told.get(id) ?? 0) + 1)
      if (this.told.has(id)) continue
      this.told.set(id, info.reason)
      // the user makes one edit of two again: now and then from inside the hook
      const intent = this.intents.get(id)
      if (intent === undefined || !this.random.chance(0.5)) continue
      const { slot } = session
      const doc = slot.current === session ? session.doc : null
      if (doc !== null && doc.getStatus().stopped === null && this.random.chance(0.5)) {
        this.count("made again from inside the hook")
        this.edit(slot, this.random, intent)
      } else {
        slot.redo.push(intent)
      }
    }
  }

  /** What the hook is handed is what was made, and none of it is in the document. */
  private checkDiscard(session: Session, info: StateSyncLogDiscardInfo<Board>): void {
    const fail = (what: string) => {
      session.broken ??= `the hook was handed ${info.transactions.map((tx) => tx.id).join(", ")} (${info.reason}): ${what}`
    }
    const { transactions } = info
    if (transactions.length === 0) fail("nothing")
    if (new Set(transactions.map((tx) => tx.id)).size !== transactions.length) fail("an id twice")
    transactions.forEach(({ id, ops: handed }) => {
      const ops = this.opsOf.get(id)
      if (
        ops !== undefined &&
        !deepEqual(ops as unknown as StateSyncLogJSONValue, handed as never)
      ) {
        fail(`other ops than the ones of ${id}`)
      }
      // a deleted document has no log for anything to be in
      if (info.reason === "documentDeleted") return
      if (this.ref.indexOf(this.generation, id) === undefined) return
      // the store forgot its author: it may be in the log, and nothing can tell
      if (info.reason === "expired") {
        this.count("handed over as expired, and in the log")
        return
      }
      // a restore hands over what was pending, sent or not, without asking the store: one the
      // backup has is handed over all the same, an accepted limit (algorithm.md section 11)
      if (info.reason === "historyReplaced") {
        this.count("handed over after a restore, and in the restored log")
        return
      }
      fail(`${id} is in the log, at ${this.ref.indexOf(this.generation, id)}`)
    })
  }

  /**
   * The tx of each edit says what the log made of it, as the reference does, and says it once:
   * what it says does not change after, and `whenDecided` gives the same.
   */
  private checkHandles(): void {
    for (const handle of this.handles) {
      const { session, tx, seen } = handle
      const { decision: status } = tx
      const name = `${session.name}: ${tx.id}`
      if (seen !== null) {
        if (status !== seen) {
          throw new Error(`${name} was ${seen.kind}, and then ${status?.kind ?? "pending"}`)
        }
        continue
      }
      if (status === null) continue
      handle.seen = status
      this.count(`a tx is ${status.kind}${status.kind === "rejected" ? ` (${status.reason})` : ""}`)
      const generation = generationOf(session.doc)
      if (generation === null || !this.ref.has(generation)) {
        throw new Error(`${name} was decided in a generation the store never had`)
      }
      const index = this.ref.indexOf(generation, tx.id)
      if (status.kind === "rejected" && status.reason === "discarded") {
        if (!this.told.has(tx.id)) throw new Error(`${name} was discarded, and the hook not told`)
        continue
      }
      if (index === undefined && status.kind === "unknown" && this.told.get(tx.id) === "expired") {
        // another tab on its disk handed it over, and the later ones of its session got in: their
        // receipt covers it too, an accepted limit (algorithm.md section 11)
        this.count("unknown, and handed over as expired by another tab")
        continue
      }
      if (index === undefined) throw new Error(`${name} is ${status.kind}, and not in the log`)
      if (status.kind === "unknown") continue
      const { canon } = session.doc as unknown as CanonProbe
      // a client that upgrades the document decides the log after its head by its own rules
      const verdict =
        this.migrating && session.version === 2 && canon.headCode === 1
          ? this.ref.windowVerdictOf(
              generation,
              { through: canon.through, version: canon.headCode },
              tx.id
            )
          : this.ref.verdictOf(generation, tx.id)
      if (verdict !== this.ref.verdictOf(generation, tx.id)) {
        this.count("a tx the newer rules decide otherwise")
      }
      const said = status.kind === "accepted" ? "accepted" : status.reason
      if (said !== verdict) {
        throw new Error(`${name} is ${said}, and the log, at ${index}, ${verdict} it`)
      }
    }
  }

  /**
   * What the application is shown is the synced state with what is pending on top, in the order
   * it was made, but for what does not apply and what is hidden.
   */
  private checkView(session: Session, doc: StateSyncLogDoc<Board>): void {
    const { pending } = (doc as unknown as { outbox: PendingProbe }).outbox
    let view = doc.getSyncedState()
    for (const { tx, placement } of pending) {
      if (placement.kind === "hidden") continue
      const id = `${tx.client}:${tx.seq}`
      if (this.migrating && session.version === 2 && tx.ver === 1) {
        if (placement.kind !== "outdated") {
          throw new Error(`${session.name}: ${id}, of version 1, applies after a migration`)
        }
        continue
      }
      let next: Board | null = null
      try {
        next = applyOps(view, tx.ops)
        rulesOf(session.version, this.migrating)(next, { previous: view })
      } catch (error) {
        if (!isStateSyncLogError(error)) throw error
        next = null
      }
      const failure =
        placement.kind === "outdated"
          ? "outdatedVersion"
          : placement.kind === "failed"
            ? placement.reason
            : null
      if ((next === null) !== (failure !== null)) {
        throw new Error(
          `${session.name}: ${id} ${failure ? `fails (${failure})` : "applies"} in its view, and it ${next === null ? "does not" : "does"} on top of what is before it`
        )
      }
      if (next !== null) view = next
    }
    if (!same(doc.getState(), view)) {
      throw new Error(
        `${session.name}: shows what its synced state and pending txs do not give: ${difference(doc.getState(), view)}`
      )
    }
    if (session.mirror !== null && !same(session.mirror, doc.getState())) {
      throw new Error(
        `${session.name}: its state changed without its listeners being told: ${difference(session.mirror, doc.getState())}`
      )
    }
  }

  /** An edit of the user of a tab, if it takes edits now. */
  private edit(slot: Slot, r: Rand, again?: Intent): void {
    const session = slot.current
    const { doc } = session
    if (doc === null || slot.readOnly || doc.getStatus().stopped !== null) return
    const intent: Intent = again ?? {
      kind: chooseIntent(doc.getState(), r),
      seed: r.int(2 ** 31),
      id: `${slot.name}-${this.nextItem++}`,
    }
    const before = doc.getState()
    let tx: ReturnType<typeof update>
    try {
      tx = update(() => applyIntent(draft(doc) as unknown as Board, intent))
    } catch (error) {
      if (!isStateSyncLogError(error)) throw error
      this.stats.localRejected++
      this.count(`refused by update: ${error.code}`)
      return
    }
    // what the edit does, made on a plain copy without the ops: what the user sees after it.
    // Not `structuredClone`: the state may hold one object in two places, as it never changes
    const meant = JSON.parse(JSON.stringify(before)) as Board
    applyIntent(meant, intent, plainKit)
    if (!same(doc.getState(), meant)) {
      throw new Error(
        `${session.name}: ${intent.kind} (seed ${intent.seed}), ${tx === null ? "no tx" : `${tx.id} ${JSON.stringify((doc as unknown as { outbox: PendingProbe }).outbox.pending.at(-1)?.placement.kind)}`}, shows what the edit does not do: ${difference(doc.getState(), meant)}`
      )
    }
    if (tx === null) {
      this.count("an edit that changed nothing")
      return
    }
    this.intents.set(tx.id, intent)
    const { pending } = (doc as unknown as { outbox: PendingProbe }).outbox
    const last = pending[pending.length - 1]
    if (`${last.tx.client}:${last.tx.seq}` !== tx.id) {
      throw new Error(`${session.name}: ${tx.id} is not the last of what it has pending`)
    }
    this.opsOf.set(tx.id, last.tx.ops)
    const handle: Handle = { session, tx, seen: tx.decision, settled: null }
    if (tx.decision !== null) {
      throw new Error(`${session.name}: ${tx.id} is ${tx.decision.kind} as it is made`)
    }
    tx.whenDecided().then(
      (decision) => {
        handle.settled = { decision }
      },
      (error: unknown) => {
        handle.settled = { error }
      }
    )
    this.handles.push(handle)
    if (again === undefined) {
      this.stats.emitted++
      this.count(`edit ${intent.kind}`)
    } else {
      this.stats.reemitted++
      this.reemitted.add(tx.id)
      this.count("made again after a discard")
    }
    const offline = doc.getStatus().connection === "offline"
    if (offline) this.count("edit offline")
    this.scheduler.note(`${session.name} ${intent.kind} ${tx.id}${offline ? " offline" : ""}`)
  }

  private async stepOnce(r: Rand): Promise<void> {
    const { weights, lockstep, backOnline } = this.preset
    for (const { current } of this.slots) {
      if (!current.connection.online && r.chance(backOnline)) {
        current.connection.reconnect()
        this.count("comes back online")
      }
    }
    if (await this.event(r)) return
    const slot = r.pick(this.slots) as Slot
    let roll = r.next()
    if ((roll -= weights.edit) < 0) {
      this.edit(slot, r)
    } else if ((roll -= weights.offline) < 0) {
      const { connection } = slot.current
      if (connection.online) {
        // over a network that keeps what it was carrying: the answers come after it is back
        const hold = !lockstep && r.chance(0.25)
        if (hold)
          this.scheduler.note(`${slot.current.name} goes offline, its calls still on their way`)
        connection.disconnect({ hold })
        this.count(hold ? "goes offline, its calls still on their way" : "goes offline")
      }
    } else if ((roll -= weights.commit) < 0) {
      const { doc } = slot.current
      if (doc !== null && !slot.readOnly && doc.getStatus().stopped === null) {
        this.count("commit asked")
        doc.commit({ force: r.chance(0.3) }).catch(() => {})
      }
      // the application retries now, as on a "retry" button
      if (doc !== null && r.chance(0.3)) {
        this.count("resync")
        doc.resync()
      }
    } else if ((roll -= weights.churn) < 0) {
      this.churn(r)
    } else if ((roll -= weights.reopen) < 0) {
      if (slot.current.doc === null) return
      const lose = this.preset.faults === true && r.chance(0.8)
      // the server gives the user other permissions, which the tab reads as it opens
      // of a disk no other tab uses: the tabs of one browser are of one user, with one permission
      const alone = ![...this.slots, ...this.away, ...this.unopened].some(
        (other) => other !== slot && other.disk === slot.disk
      )
      if (this.preset.readOnlyClient && slot.kind === "disk" && alone && r.chance(0.4)) {
        slot.readOnly = !slot.readOnly
        this.count(slot.readOnly ? "the user may only read now" : "the user may write again")
      }
      this.count(slot.current.connection.online ? "reopens" : "reopens offline")
      this.reopen(slot, slot.current.connection.online, lose)
    } else if (!lockstep) {
      await this.openGates(r)
    }
    // what an application does when it is told to load the document again
    if (!lockstep && r.chance(0.5)) this.applyPolicy()
  }

  /** What the preset has happen, at the step the plan says, or about as often as it says. */
  private async event(r: Rand): Promise<boolean> {
    const { preset, step } = this
    const plan = this.plan
    if (preset.restores && step >= 25 && r.chance(0.06)) {
      this.backups.push({
        data: backupOf(this.store),
        generation: this.generation,
        lastIndex: this.ref.lastIndex(this.generation),
        heads: this.ref.headsOf(this.generation),
      })
      if (this.backups.length > 3) this.backups.shift()
      this.scheduler.note(`backup at ${this.ref.lastIndex(this.generation)}`)
      this.count("backup")
      return true
    }
    if (plan.restores.length > 0 && step >= plan.restores[0] && this.backups.length > 0) {
      plan.restores.shift()
      await this.restore(r)
      return true
    }
    if (!this.deployed && step >= plan.deploy) {
      this.deploy(r)
      return true
    }
    if (!this.expired && step >= plan.expiry && this.expire()) return true
    if (!this.deleted && step >= plan.deletion) {
      this.scheduler.note("the document is deleted")
      await this.storeDoc.delete()
      this.deleted = true
      this.count("delete")
      return true
    }
    if (preset.restarts && step >= 10 && r.chance(0.015)) {
      this.restart(r)
      return true
    }
    if (preset.faults && r.chance(0.02)) {
      const slot = r.pick(this.slots) as Slot
      slot.disk.failWrites = !slot.disk.failWrites
      this.count(slot.disk.failWrites ? "the disk fails" : "the disk works again")
      return true
    }
    return false
  }

  /** A backup of the newest three, most likely the newest, is restored. */
  private async restore(r: Rand): Promise<void> {
    const roll = r.next()
    const back = roll < 0.6 ? 0 : roll < 0.85 ? 1 : 2
    const backup = this.backups[Math.max(0, this.backups.length - 1 - back)]
    // as the runbook says, with the servers stopped; or with the connections still open
    const live = r.chance(0.35)
    this.scheduler.note(`before the restore: ${this.describeSlots()}`)
    const online = this.slots.map((slot) => slot.current.connection.online)
    if (!live) for (const slot of this.slots) slot.current.connection.disconnect()
    await restoreBackup(this.store, backup.data)
    const generation = await this.store.generation()
    this.ref.fork(backup.generation, generation, backup.lastIndex, backup.heads)
    this.generation = generation
    if (!live) {
      this.slots.forEach((slot, i) => {
        if (online[i]) slot.current.connection.reconnect()
      })
    }
    this.scheduler.note(`a backup at ${backup.lastIndex} is restored${live ? ", live" : ""}`)
    this.count(live ? "restore, live" : "restore")
  }

  /** Newer code goes out: one tab reloads on it now, the others when they are told to. */
  private deploy(r: Rand): void {
    this.deployed = true
    this.version = 2
    this.migrating = this.seed % 2 === 0
    if (this.migrating) {
      this.ref.deployUpgrade(validateBoardV2, (board) => {
        const migrated = JSON.parse(JSON.stringify(board)) as Board
        migrateBoard(migrated)
        return migrated
      })
    }
    this.scheduler.note(`version 2 is deployed${this.migrating ? ", with a migration" : ""}`)
    this.count(this.migrating ? "deploy with a migration" : "deploy")
    const slot = r.pick(this.slots.filter((s) => s.current.connection.online)) ?? this.slots[0]
    this.reopen(slot, slot.current.connection.online)
  }

  /**
   * The clock of the store passes the window, while one tab, and only one, is offline with
   * edits to send: one user comes back after too long, not the whole team.
   */
  private expire(): boolean {
    const waiting = this.slots.filter(
      (slot) =>
        !slot.current.connection.online && (slot.current.doc?.getStatus().pendingTxs ?? 0) > 0
    )
    const offline = this.slots.filter((slot) => !slot.current.connection.online)
    // one who closed the tab with edits on its disk is waiting to send too
    const awayWithEdits = this.away.filter((slot) => this.outboxIds(slot).size > 0)
    if (waiting.length !== 1 || offline.length !== 1 || awayWithEdits.length > 0) return false
    this.expired = true
    this.skew += (this.preset.offlineWindowMs as number) + 1
    this.scheduler.note(`the window passes, with ${waiting[0].current.name} offline`)
    this.count("the window passes")
    return true
  }

  /**
   * One to five gates the seed picks, timers less often: the network keeps up with the users,
   * mostly. Some fail with faults on.
   */
  private async openGates(r: Rand): Promise<void> {
    const { scheduler } = this
    const times = 1 + r.int(5)
    if (this.beats.size > 0 && r.chance(0.3)) {
      this.count("the heartbeat finds a lost push")
      this.beat()
    }
    // the sweep of the store, when it is due: what was left of commits that did not get in goes
    if (this.preset.blobGraceMs !== undefined && r.chance(0.15)) {
      const sweep = scheduler.waiting.find((gate) => gate.label.startsWith("store timer"))
      if (sweep !== undefined) {
        this.count("the store sweeps its blobs")
        await scheduler.openExact(sweep)
      }
    }
    for (let i = 0; i < times; i++) {
      const gates = scheduler.openable()
      if (gates.length === 0) return
      const others = gates.filter((gate) => gate.kind !== "timer")
      const pool = others.length > 0 && r.chance(0.85) ? others : gates
      const gate = pool[r.int(pool.length)]
      this.countGate(gate)
      // a read of chunks the head they are of no longer keeps, or a commit of chunks that
      // expired as they went up: the store swept them first
      if (
        / call (getBlobs|commit)$/.test(gate.label) &&
        this.preset.blobGraceMs !== undefined &&
        r.chance(0.5)
      ) {
        const sweep = scheduler.waiting.find((other) => other.label.startsWith("store timer"))
        if (sweep !== undefined) {
          this.count(
            gate.label.endsWith("commit")
              ? "the store sweeps its blobs before a commit"
              : "the store sweeps its blobs before a read of chunks"
          )
          await scheduler.openExact(sweep)
        }
      }
      // pushes are hints: one that is lost is made up for by reading
      if (this.faultsOn && gate.kind === "push" && r.chance(0.05)) {
        this.count("a push is lost")
        const owner = gate.label.split(" ")[0]
        const session = this.slots.find((slot) => slot.current.name === owner)?.current
        if (session !== undefined) this.beats.add(session.connection)
        await scheduler.dropExact(gate)
        continue
      }
      // chunks are fewer calls than the rest: they fail more often, or they would hardly fail
      // (not the renewals of an upload, which are many)
      const chunks = / call (getBlobs|putBlobs)$/.test(gate.label)
      if (this.faultsOn && gate.fail && r.chance(chunks ? 0.3 : 0.05)) {
        this.count(
          chunks ? "chunks fail" : gate.kind === "call" ? "a call is lost" : "an answer is lost"
        )
        await scheduler.failExact(gate)
      } else {
        await scheduler.openExact(gate)
      }
    }
  }

  /** Where the document was when the gate came. */
  private countGate(gate: Gate): void {
    const owner = this.sessions.find((session) => gate.label.startsWith(`${session.name} `))
    const what = gate.label.split(" ").slice(1, 3).join(" ")
    if (owner === undefined) {
      this.count(gate.kind)
      return
    }
    const status = owner.doc?.getStatus()
    this.count(`${status ? (status.stopped?.reason ?? status.connection) : "loading"}: ${what}`)
  }

  /**
   * What an application does: it loads the document again when told to, or when its load
   * failed and it is online, and makes again what the user chose to make again.
   */
  private applyPolicy(): boolean {
    let changed = false
    for (const slot of this.slots) {
      const session = slot.current
      const stopped = session.doc?.getStatus().stopped?.reason ?? null
      if (stopped === "historyReplaced" || stopped === "versionRequired") {
        if (stopped === "versionRequired" && session.version === this.version) {
          throw new Error(`${session.name}: told to reload for a version it runs already`)
        }
        this.count(`reloads after ${stopped}`)
        this.reopen(slot, session.connection.online)
        changed = true
      } else if (stopped !== null && stopped !== "documentDeleted") {
        throw new Error(`${session.name} stopped: ${stopped}`)
      } else if (
        session.doc === null &&
        session.failed !== null &&
        session.failed !== "notFound" &&
        session.connection.online
      ) {
        this.count(`reloads after a failed load: ${session.failed}`)
        this.reopen(slot, true)
        changed = true
      }
      const { doc } = slot.current
      if (doc !== null && slot.redo.length > 0 && doc.getStatus().stopped === null) {
        for (const intent of slot.redo.splice(0)) this.edit(slot, this.random, intent)
        changed = true
      }
    }
    return changed
  }

  /** What must hold after every gate. */
  private checkAlways(): void {
    for (const session of this.sessions) {
      const { doc, name } = session
      if (doc !== null && session.ended === null && doc.getStatus().stopped !== null) {
        session.ended = {
          state: doc.getState(),
          synced: doc.getSyncedState(),
          notified: session.notified,
        }
      }
      const { ended } = session
      if (doc !== null && ended !== null) {
        // an answer that comes late changes nothing in a document that has ended
        if (doc.getState() !== ended.state || doc.getSyncedState() !== ended.synced) {
          throw new Error(`${name}: its state changed after it ended`)
        }
        if (session.notified !== ended.notified) {
          throw new Error(`${name}: its listeners were told of a change after it ended`)
        }
      }
      for (const [id, times] of session.told) {
        if (times > 1) throw new Error(`${name}: ${id} was handed to the hook ${times} times`)
      }
      // a tx never goes before the one before it, and one commit registers at a time
      for (const method of ["append", "commit"]) {
        const calls = session.connection.inFlight[method] ?? 0
        if (calls > 1) throw new Error(`${name}: ${calls} calls of ${method} at once`)
      }
      if (session.putsAfterDeletion > 0) {
        throw new Error(`${name}: wrote to its disk for a document that was deleted`)
      }
      if (session.broken !== null) throw new Error(`${name}: ${session.broken}`)
      if (doc !== null && ended === null) {
        // what the document counts as it goes is what counting again gives
        const { pending, bytes: pendingBytes } = (doc as unknown as { outbox: PendingProbe }).outbox
        const bytes = pending.reduce((sum, tx) => sum + tx.bytes.length, 0)
        if (pendingBytes !== bytes) {
          throw new Error(`${name}: counts ${pendingBytes} bytes pending, and there are ${bytes}`)
        }
        this.checkView(session, doc)
        const { decider } = session
        if (decider !== null && (decider.state === null || !same(decider.state, doc.getState()))) {
          throw new Error(
            `${name}: its mirror (applyTx) is not what it shows: ${difference(decider.state, doc.getState())}`
          )
        }
      }
    }
    if (this.broken !== null) throw new Error(this.broken)
    this.checkHandles()
    this.checkOracle()
    let appending = 0
    for (const slot of this.slots) {
      const { doc, connection } = slot.current
      if ((connection.inFlight.append ?? 0) > 0) appending++
      if (doc === null || slot.current.ended !== null) continue
      const { sync, appending: sending } = (doc as unknown as { life: Phases }).life
      const committing = (doc as unknown as { commits: { phase: { kind: string } } }).commits.phase
      const { phase } = (doc as unknown as { localCopy: { phase: { kind: string } } }).localCopy
      const reading = sync.kind === "reading" ? ` ${sync.pushed === null ? "again" : "live"}` : ""
      this.count(`sync ${sync.kind}${reading}`)
      this.count(`commit ${committing.kind}`)
      this.count(`disk ${phase.kind}`)
      if (sending !== null) this.count("appending")
    }
    if (appending >= 2) this.count("appends of two clients at once")
  }

  /**
   * The synced state of each client is what the log gives at the index it is at, in the
   * generation it is of, by the rules of its code from the head it is based on.
   */
  private checkOracle(): void {
    for (const slot of this.slots) {
      const session = slot.current
      const { doc } = session
      if (doc === null || session.ended !== null) continue
      const { canon } = doc as unknown as CanonProbe
      const generation = generationOf(doc)
      if (generation === null) continue
      if (!this.ref.has(generation)) {
        throw new Error(`${session.name}: of a generation the store never had`)
      }
      const synced = doc.getSyncedState()
      const base = { through: canon.through, version: canon.headCode }
      const expected = this.expectedOf(session, generation, base, canon.cursor)
      if (!canon.upgraded) this.count(`upgrading, from a head of ${base.version}`)
      if (!same(synced, expected)) {
        throw new Error(
          `${session.name}: at ${canon.cursor}, on a head of ${base.version} through ${base.through}, ` +
            `it is not what the log gives there: ${difference(synced, expected)}`
        )
      }
    }
  }

  /** What a session holds at `index`, based on a head, by the rules of its code. */
  private expectedOf(session: Session, generation: string, base: Head, index: number): Board {
    if (this.migrating && session.version === 2) return this.ref.migratedAt(generation, base, index)
    return this.ref.stateAt(generation, index)
  }

  /** The tabs that are online and running have nothing left to do. */
  private quiet(): boolean {
    for (const slot of this.slots) {
      const session = slot.current
      if (!session.connection.online) continue
      const { doc } = session
      if (doc === null) {
        if (this.deleted && session.failed === "notFound") continue
        return false
      }
      const status = doc.getStatus()
      if (this.deleted && status.stopped?.reason === "documentDeleted") continue
      if (status.stopped !== null || status.connection !== "live") return false
      if (status.pendingTxs !== 0 || status.hiddenTxs !== 0) return false
    }
    return !this.scheduler.openable().some((gate) => gate.kind !== "timer")
  }

  private describeSlots(): string {
    return this.slots
      .map(({ current: session }) => {
        const status = session.doc?.getStatus()
        const where = status
          ? `${status.stopped?.reason ?? status.connection}, ${status.pendingTxs} pending, ${status.hiddenTxs} hidden`
          : `loading${session.failed ? ` (failed: ${session.failed})` : ""}`
        return `${session.name} ${session.connection.online ? "online" : "offline"}: ${where}`
      })
      .join("; ")
  }

  /**
   * Without faults, everything that is online is let through, with the timers due within the
   * horizon, and the application does what it is told, until nothing is left to do. Then the
   * tabs that are online agree with the store.
   */
  /** The heartbeat of each connection that lost a push says it is behind. */
  private beat(): void {
    for (const connection of this.beats) {
      // one that went offline hears it as it comes back
      if (connection.online) connection.push({ kind: "behind" })
    }
    this.beats.clear()
  }

  private async rest(): Promise<void> {
    const { scheduler } = this
    const faulty = this.faultsOn
    this.faultsOn = false
    // a disk that fails works while things come to rest, and fails again after
    const failing = this.slots.map((slot) => slot.disk).filter((disk) => disk.failWrites)
    for (const disk of failing) disk.failWrites = false
    // a beat goes by: what lost a push hears it is behind
    this.beat()
    const horizon = scheduler.now + REST_HORIZON_MS
    for (let round = 0; ; round++) {
      if (round > 400) throw new Error(`no rest after ${round} rounds: ${this.describeSlots()}`)
      this.applyPolicy()
      await scheduler.run({ timers: false, maxSteps: 5000 })
      if (this.applyPolicy()) continue
      const quiet = this.quiet()
      const timer = scheduler.openable().find((gate) => gate.kind === "timer")
      if (timer !== undefined && ((timer.due as number) <= horizon || !quiet)) {
        await scheduler.openExact(timer)
        continue
      }
      if (!quiet) throw new Error(`not at rest, and nothing to open: ${this.describeSlots()}`)
      break
    }
    await this.checkRest()
    this.faultsOn = faulty
    if (faulty) for (const disk of failing) disk.failWrites = true
  }

  private async checkRest(): Promise<void> {
    this.stats.restPoints++
    this.count("rest")
    if (this.deleted) {
      for (const { current: session } of this.slots) {
        if (!session.connection.online) continue
        const stopped = session.doc?.getStatus().stopped?.reason
        if (stopped !== "documentDeleted" && session.failed !== "notFound") {
          throw new Error(`${session.name}: online, and does not know the document is deleted`)
        }
      }
      return
    }
    const snapshot = await this.storeDoc.readSnapshot()
    const fresh = StateSyncLogDoc.readState<Board>({
      snapshot,
      ...schemaOf(this.version, this.migrating),
    })
    const heads = this.ref.headsOf(this.generation)
    const head = heads[heads.length - 1]
    const last = this.ref.lastIndex(this.generation)
    const expected =
      this.migrating && this.version === 2
        ? this.ref.migratedAt(this.generation, head, last)
        : this.ref.stateAt(this.generation, last)
    if (!same(fresh, expected)) {
      throw new Error(`the store is not what its log gives: ${difference(fresh, expected)}`)
    }
    // the head is what its log gives where it ends, in the shape of the code that made it
    const committed = await this.storeDoc.readCommittedState<Board>()
    if (committed.lastIndex - committed.uncommittedEntries !== head.through) {
      throw new Error(`the store has a head through another index than the last one it took`)
    }
    if (committed.version !== head.version) {
      throw new Error(
        `the store has a head of ${committed.version}, the last one it took is of ${head.version}`
      )
    }
    if (head.version === 2 && this.migrating && !this.counted.has(this.generation)) {
      this.counted.add(this.generation)
      const again = this.ref.decidedAgainOtherwise(this.generation)
      this.stats.seen["an entry the upgrade decides otherwise"] =
        (this.stats.seen["an entry the upgrade decides otherwise"] ?? 0) + again
    }
    const atHead = this.ref.headState(this.generation, head)
    if (!same(committed.state, atHead)) {
      throw new Error(`the head is not what its log gives: ${difference(committed.state, atHead)}`)
    }
    // a tab still on the code before a migration sees the state in the shape of its version,
    // until a commit on the newer code moves the head on and stops it
    const older = (): Board | "versionRequired" => {
      try {
        return StateSyncLogDoc.readState<Board>({ snapshot, ...schemaOf(1, false) })
      } catch (error) {
        if (isStateSyncLogError(error, "versionRequired")) return "versionRequired"
        throw error
      }
    }
    for (const { current: session } of this.slots) {
      if (!session.connection.online) continue
      const doc = session.doc as StateSyncLogDoc<Board>
      if (!same(doc.getState(), doc.getSyncedState())) {
        throw new Error(`${session.name}: at rest, it shows what it has not synced`)
      }
      const theirs = this.migrating && session.version === 1 ? older() : fresh
      if (theirs === "versionRequired") {
        if (doc.getStatus().stopped?.reason !== "versionRequired") {
          throw new Error(`${session.name}: on older code than the head, and goes on`)
        }
        continue
      }
      if (!same(doc.getSyncedState(), theirs)) {
        throw new Error(
          `${session.name}: at rest, it is not what the store has: ${difference(doc.getSyncedState(), theirs)}`
        )
      }
    }
    this.expected = fresh
    if (this.step >= WARMUP) {
      this.stats.warmRestPoints++
      if (fresh.tasks.length >= TASK_BAND.min) this.stats.richRestPoints++
    }
  }

  /** Runs the gates until the promise settles. */
  private async until<T>(promise: Promise<T>): Promise<T> {
    let done = false
    promise.then(
      () => {
        done = true
      },
      () => {
        done = true
      }
    )
    await this.scheduler.run({ until: () => done, maxSteps: 5000 })
    if (!done) throw new Error(`it never settled: ${this.describeSlots()}`)
    return promise
  }

  /**
   * Everyone back online and at rest. Then a commit leaves the state in the store, every tab
   * opens to it without the network, and every edit is somewhere.
   */
  private async finish(): Promise<void> {
    this.step = this.preset.steps
    this.faultsOn = false
    // the ones who left come back, with what their disk has
    for (const slot of this.away.splice(0)) {
      this.slots.push(slot)
      this.open(slot, true)
    }
    for (const slot of this.slots) slot.current.connection.reconnect()
    await this.rest()
    // a tab closed with a write on its way may have written it after the next one loaded: the
    // one after that finds it and sends it
    for (const slot of this.slots) this.reopen(slot, true)
    await this.rest()
    if (!this.deleted) {
      const expected = this.expected as Board
      const committer = this.slots.find(
        (slot) => !slot.readOnly && slot.current.doc?.getStatus().stopped === null
      )
      if (committer !== undefined) {
        await this.until(committer.current.doc!.commit())
        await this.rest()
        const committed = await this.storeDoc.readCommittedState<Board>()
        if (committed.uncommittedEntries !== 0) {
          throw new Error(`${committed.uncommittedEntries} entries after a commit of everything`)
        }
        if (committed.version === this.version) {
          expect(committed.state, "the committed state").toEqual(expected)
        }
        this.count("commit of everything")
      }
      for (const slot of this.slots) {
        const { doc } = slot.current
        if (doc === null) throw new Error(`${slot.current.name}: online at the end, and not loaded`)
        if (slot.kind === "fresh") {
          // it opens with nothing on its disk: there is nothing to open without the network
          if (doc.getStatus().pendingTxs !== 0) {
            throw new Error(`${slot.current.name}: at the end, with txs pending`)
          }
          continue
        }
        await this.until(doc.whenPersisted())
        this.reopen(slot, false)
        const again = slot.current
        await this.scheduler.run({
          until: () => again.doc !== null || again.failed !== null,
          timers: false,
          maxSteps: 2000,
        })
        if (again.doc === null) {
          throw new Error(`${again.name}: does not open without the network (${again.failed})`)
        }
        if (!same(again.doc.getState(), expected)) {
          throw new Error(
            `${again.name}: opens without the network to another state: ${difference(again.doc.getState(), expected)}`
          )
        }
        const status = again.doc.getStatus()
        if (status.pendingTxs !== 0) {
          const outbox = [...this.outboxIds(slot)].map(
            (id) =>
              `${id}${this.ref.logged.has(id) ? " (in the log)" : ""}${this.unpersistedAtClose.has(id) ? " (not on disk at close)" : ""}`
          )
          throw new Error(
            `${again.name}: opens without the network with ${status.pendingTxs} txs pending ` +
              `(${status.hiddenTxs} hidden); its outbox: ${outbox.join(", ")}`
          )
        }
      }
    }
    // every edit is in a log, was handed to the hook, or waits in an outbox
    const outbox = new Set<string>()
    for (const slot of this.slots) for (const id of this.outboxIds(slot)) outbox.add(id)
    for (const id of this.intents.keys()) {
      if (this.ref.logged.has(id) || this.told.has(id) || outbox.has(id)) continue
      if (this.unpersistedAtClose.has(id) || this.lostRecords.has(id)) continue
      if (this.wiped.has(id)) continue
      throw new Error(`${id} was emitted, and it is nowhere`)
    }
    for (const session of this.sessions) {
      if (session.doc !== null) session.doc.dispose()
      else session.loader.dispose()
    }
    // every tx of an edit is decided, or its document ended before it was
    for (let i = 0; i < 5; i++) await Promise.resolve()
    this.checkHandles()
    for (const { session, tx, settled } of this.handles) {
      const name = `${session.name}: ${tx.id}`
      if (settled === null) throw new Error(`${name}: whenDecided never settled`)
      if ("decision" in settled) {
        if (settled.decision !== tx.decision) {
          throw new Error(
            `${name}: whenDecided gave ${settled.decision.kind}, it is ${tx.decision?.kind ?? "pending"}`
          )
        }
      } else if (tx.decision !== null || !isStateSyncLogError(settled.error, "stopped")) {
        throw new Error(
          `${name}: whenDecided failed with ${String(settled.error)} (${tx.decision?.kind})`
        )
      } else {
        this.count("a tx is left undecided as its document ends")
      }
    }
    const left = this.scheduler.docTimers().map((gate) => gate.label)
    if (left.length > 0) throw new Error(`timers left after dispose: ${left.join(", ")}`)
  }

  private tally(): void {
    this.stats.runs++
    if (this.overProtocol) this.count("over the protocol")
    for (const { connection } of this.sessions) {
      for (const [what, times] of Object.entries(connection.seen ?? {})) {
        this.stats.seen[what] = (this.stats.seen[what] ?? 0) + times
      }
      if (connection.late > 0) {
        this.stats.seen["an answer after the connection came back"] =
          (this.stats.seen["an answer after the connection came back"] ?? 0) + connection.late
      }
    }
    // the sessions with a tx the server would not take, and from which one on
    const byServer = new Map<string, number>()
    for (const [id, reason] of this.told) {
      if (reason !== "readOnly" && reason !== "tooLarge") continue
      const [client, seq] = splitTxId(id)
      byServer.set(client, Math.min(byServer.get(client) ?? seq, seq))
    }
    for (const [id, reason] of this.told) {
      if (!this.intents.has(id) || this.reemitted.has(id)) continue
      const [client, seq] = splitTxId(id)
      // one that comes after such a tx of its session (a later session found it on the disk,
      // where it had landed late) is lost with it, not on its own
      const afterServer = reason === "outOfSequence" && seq > (byServer.get(client) ?? seq)
      if (reason === "documentDeleted") {
        this.stats.discardedByDeletion++
      } else if (reason === "readOnly" || reason === "tooLarge" || afterServer) {
        this.stats.discardedByServer++
      } else if (reason === "historyReplaced") {
        this.stats.discardedByRestore++
      } else if (reason === "outdatedVersion") {
        this.stats.discardedByMigration++
      } else {
        this.stats.discarded++
      }
    }
    for (const id of this.wiped) {
      if (this.intents.has(id) && !this.ref.logged.has(id) && !this.told.has(id)) {
        this.stats.lostWithDisk++
      }
    }
  }
}

/** The smallest set of the steps the run still fails with, by delta debugging. */
async function shrink(preset: Preset, seed: number): Promise<number[]> {
  const fails = async (steps: number[]) => {
    try {
      await new Run(preset, seed, newStats()).play(steps)
      return false
    } catch {
      return true
    }
  }
  let steps = Array.from({ length: preset.steps }, (_, i) => i)
  let parts = 2
  while (steps.length >= 2) {
    const size = Math.ceil(steps.length / parts)
    let reduced = false
    for (let part = 0; part < parts; part++) {
      const rest = steps.filter((_, i) => Math.floor(i / size) !== part)
      if (rest.length < steps.length && (await fails(rest))) {
        steps = rest
        parts = Math.max(parts - 1, 2)
        reduced = true
        break
      }
    }
    if (!reduced) {
      if (parts >= steps.length) break
      parts = Math.min(steps.length, parts * 2)
    }
  }
  return steps
}

/**
 * The tests of a preset: one per seed, and one that the runs, between them, kept the board
 * rich, discarded little and went through what the preset is for.
 *
 * The seeds are new each time: from a first one picked at random, which is printed, as is the
 * seed of a run that fails. To play them again:
 * - `FUZZ_SEED=n`: only that seed (and no rates, which need them all).
 * - `FUZZ_FIRST=n`: the seeds from n on, as a batch that was printed.
 * - `FUZZ_RUNS=n`: that many seeds.
 * - `FUZZ_STEPS=1,5,9`: with `FUZZ_SEED`, only those steps.
 * - `FUZZ_SHRINK=1`: with `FUZZ_SEED`, a failure is shrunk to the fewest steps that fail.
 * - `FUZZ_PRESET=name`: only that preset.
 * - `FUZZ_STATS=1`: prints what the runs went through.
 * - `FUZZ_TRACE=1`: prints what each run did, without the gates.
 */
/** The session and the number of a tx id. */
function splitTxId(id: string): [string, number] {
  const at = id.lastIndexOf(":")
  return [id.slice(0, at), Number(id.slice(at + 1))]
}

/**
 * Where a batch writes what it runs as it runs, so that nothing of it is lost: the output cut
 * or filtered, the process killed. Gone when the batch passes, unless `FUZZ_KEEP` is set.
 */
const RUNS_DIR = fileURLToPath(new URL("../../.fuzz-runs/", import.meta.url))

/** A first seed for the runs, new each time. */
function randomFirst(): number {
  return 1 + Math.floor(Math.random() * 1_000_000_000)
}

export function fuzzPreset(preset: Preset): void {
  const { env } = process
  const skip = env.FUZZ_PRESET !== undefined && env.FUZZ_PRESET !== preset.name
  describe.skipIf(skip)(`fuzz: ${preset.name}`, () => {
    const stats = newStats()
    const single = env.FUZZ_SEED === undefined ? null : Number(env.FUZZ_SEED)
    const runs = Number(env.FUZZ_RUNS) || preset.seeds
    const first = env.FUZZ_FIRST === undefined ? randomFirst() : Number(env.FUZZ_FIRST)
    if (single === null && !skip) {
      process.stderr.write(`fuzz ${preset.name}: FUZZ_FIRST=${first} FUZZ_RUNS=${runs}\n`)
    }
    const seeds = single !== null ? [single] : Array.from({ length: runs }, (_, i) => first + i)
    const only = env.FUZZ_STEPS?.split(",").map(Number)
    const logFile = `${RUNS_DIR}${preset.name}-${single ?? first}.log`
    let failed = false
    const log = (text: string) => {
      if (!skip) appendFileSync(logFile, `${text}\n`)
    }
    const failure = (what: string, error: unknown) => {
      failed = true
      const message = error instanceof Error ? (error.stack ?? error.message) : String(error)
      log(`FAILED ${what}:\n${message}\n`)
    }
    if (!skip) {
      mkdirSync(RUNS_DIR, { recursive: true })
      rmSync(logFile, { force: true })
      log(
        single !== null
          ? `replay: FUZZ_SEED=${single} npx vitest run ${preset.file}`
          : `replay: FUZZ_FIRST=${first} FUZZ_RUNS=${runs} npx vitest run ${preset.file}`
      )
    }
    afterAll(() => {
      if (!skip && !failed && !env.FUZZ_KEEP) rmSync(logFile, { force: true })
    })

    for (const seed of seeds) {
      it(`seed ${seed}`, async () => {
        log(`seed ${seed}`)
        try {
          await new Run(preset, seed, stats).play(single !== null ? only : undefined)
        } catch (error) {
          failure(`seed ${seed}`, error)
          if (single === null || !env.FUZZ_SHRINK) throw error
          const steps = await shrink(preset, seed)
          const shrunk = await new Run(preset, seed, newStats()).play(steps).then(
            () => "(it passes)",
            (failure: Error) => failure.message
          )
          throw new Error(`shrunk to FUZZ_STEPS=${steps.join(",")}\n${shrunk}`, { cause: error })
        }
      }, 120_000)
    }

    it.skipIf(single !== null)(
      `kept the board rich, discarded little, went where it is meant to (FUZZ_FIRST=${first} FUZZ_RUNS=${runs})`,
      () => {
        try {
          checkBatch()
        } catch (error) {
          failure("the batch", error)
          throw error
        }
      }
    )

    function checkBatch(): void {
      if (env.FUZZ_STATS)
        process.stderr.write(`${preset.name}: ${JSON.stringify(stats, null, 1)}\n`)
      const { emitted } = stats
      expect(stats.runs).toBe(seeds.length)
      expect(emitted).toBeGreaterThan(0)
      expect(stats.discarded / emitted, "the share of edits discarded").toBeLessThanOrEqual(
        preset.maxDiscarded
      )
      const [min, max] = preset.rejected
      const rejected = stats.rejected / emitted
      expect(rejected, "the share of edits the log rejected").toBeGreaterThanOrEqual(min)
      expect(rejected, "the share of edits the log rejected").toBeLessThanOrEqual(max)
      expect(
        stats.richRestPoints / stats.warmRestPoints,
        `rest points with at least ${TASK_BAND.min} tasks`
      ).toBeGreaterThanOrEqual(0.9)
      for (const what of preset.covers) {
        expect(stats.seen[what] ?? 0, `${what}, of ${JSON.stringify(stats.seen)}`).toBeGreaterThan(
          0
        )
      }
    }
  })
}

/** The generation of the store the document is on, or null before it knows one. */
function generationOf(doc: object | null): string | null {
  return (doc as { history?: { generation: string } | null } | null)?.history?.generation ?? null
}
