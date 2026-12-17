import { decodeEntry, type Tx } from "../encoding/codec"
import type { DiskDriver } from "./drivers"
import { callSafely } from "./listeners"
import { decodeLocalRecords, historyOf, parseLocalKey } from "./localRecords"
import { type ShownTxs, toDiscardInfo, txIdOf } from "./outbox"
import type {
  StateSyncLogLocalRecord,
  StateSyncLogLocalWrite,
} from "./StateSyncLogLocalPersistence"
import type { StateSyncLogDiscardInfo, StateSyncLogFault, StateSyncLogTxId } from "./types"

/** How many times the records of work that is never sent are tried to be deleted. */
const TRIES = 2

/** What the leftovers ask of the document they are of. */
type Host<State> = {
  /**
   * The history the document is on (`localHistory`), once it is known: the generation of the
   * store and the incarnation of the document.
   */
  history(): string | null
  /** What every client agrees on, in a document that has a state and has not stopped. */
  syncedState(): State | null
  /** The log has decided the tx: it is in the document, and not work that is being lost. */
  isDecided(tx: Tx): boolean
  reportFault(fault: StateSyncLogFault): void
}

type DropContext<State> = {
  reason: "historyReplaced" | "documentDeleted"
  histories: ReadonlySet<string>
  told: ReadonlySet<StateSyncLogTxId>
  view: State | null
  decided: ReadonlySet<string>
  done: () => void
  hookCalled: () => void
}

/**
 * The work that is never going to be sent, and how the application gets it back: the txs that
 * were never decided under a history the store no longer has (another generation of the store,
 * or another incarnation of the document), and the ones of a document that was deleted. The
 * document gives the ones it had pending, and the ones other sessions left on disk are looked
 * for there, in the transaction that deletes their records.
 */
export class Leftovers<State extends object> {
  /**
   * The histories this session knows the local copy to have records of: the ones it found
   * when it loaded.
   */
  private readonly localHistories = new Set<string>()
  /**
   * The txs handed over whose records may still be on disk: neither a replaced history nor a
   * deletion that comes later hands them over again.
   */
  private readonly handedOver = new Set<StateSyncLogTxId>()

  /**
   * @param local The disk, or null in a document that keeps no local copy.
   * @param hook `beforeDiscardLocalChanges`, as the application gave it.
   */
  constructor(
    private readonly local: DiskDriver | null,
    private readonly hook: ((info: StateSyncLogDiscardInfo<State>) => void | undefined) | undefined,
    private readonly host: Host<State>
  ) {}

  /** The local copy was read: which histories it has records of. */
  found(histories: Iterable<string>): void {
    for (const history of histories) this.localHistories.add(history)
  }

  /** Whether the local copy had records of a history that is not the one of the store. */
  others(store: string): boolean {
    for (const history of this.localHistories) if (history !== store) return true
    return false
  }

  /** Whether the local copy had records of another generation of the store than `generation`. */
  ofOtherGeneration(generation: string): boolean {
    for (const history of this.localHistories) {
      if (historyOf(history).generation !== generation) return true
    }
    return false
  }

  /**
   * A tx was handed over while its record may still be on disk: neither a replaced history nor
   * a deletion that comes later hands it over again.
   */
  noteHandedOver(tx: Tx): void {
    if (this.local !== null) this.handedOver.add(txIdOf(tx))
  }

  /**
   * Calls the hook of the application with work that was dropped. Nothing waits for what the
   * hook does, and the records of that work go after it was called.
   */
  handOver(info: StateSyncLogDiscardInfo<State>): void {
    if (this.hook) callSafely(this.hook, info)
  }

  /**
   * The document is of the history `store` (null: there is no document, and no history of it
   * is kept), and what this session knows of others is never going to be sent: the hook is told
   * about the txs the document had pending under another one, which are out of it already, and
   * then about the ones sessions left on disk under the histories this session knows to be
   * gone.
   */
  historyReplaced(
    store: string | null,
    pending: readonly ShownTxs<State>[],
    view: State | null,
    done: () => void,
    hookCalled: () => void = () => {}
  ): void {
    const histories = this.known()
    if (store !== null) histories.delete(store)
    this.drop("historyReplaced", histories, pending, view, new Set(), done, hookCalled)
  }

  /**
   * The document is gone: the hook is told about every tx that was never decided, and whatever
   * is held locally for it is dropped.
   */
  documentDeleted(
    pending: readonly ShownTxs<State>[],
    view: State | null,
    decided: ReadonlySet<string>,
    done: () => void
  ): void {
    this.drop("documentDeleted", this.known(), pending, view, decided, done)
  }

  /**
   * The histories this session knows the local copy to have records of: its own and the ones
   * it found when it loaded.
   */
  private known(): Set<string> {
    const histories = new Set(this.localHistories)
    const history = this.host.history()
    if (history !== null) histories.add(history)
    return histories
  }

  private tell(
    reason: "historyReplaced" | "documentDeleted",
    txs: readonly Tx[],
    view: State | null
  ): void {
    if (txs.length === 0) return
    this.handOver(toDiscardInfo(reason, view, this.host.syncedState(), txs))
  }

  /**
   * Hands over `pending`, and then what the disk holds unsent under `histories`. One
   * transaction reads the records, deletes the ones that are not of work to hand over and
   * leaves those: the hook is told, and then exactly the records it was told about are deleted.
   */
  private drop(
    reason: "historyReplaced" | "documentDeleted",
    histories: ReadonlySet<string>,
    pending: readonly ShownTxs<State>[],
    view: State | null,
    decided: ReadonlySet<string>,
    done: () => void,
    hookCalled: () => void = () => {}
  ): void {
    const told = new Set(pending.flatMap(({ txs }) => txs.map(txIdOf)))
    for (const shown of pending) this.tell(reason, shown.txs, shown.view)
    this.cleanDisk({ reason, histories, told, view, decided, done, hookCalled }, TRIES)
  }

  private cleanDisk(ctx: DropContext<State>, tries: number): void {
    const { local, host } = this
    if (local === null || ctx.histories.size === 0) {
      ctx.hookCalled()
      ctx.done()
      return
    }
    let txs: Tx[] = []
    let kept = new Set<string>()
    local.readWrite(
      (records) => {
        const planned = this.planDiskCleanup(records, ctx)
        txs = planned.txs
        kept = planned.kept
        return planned.writes
      },
      (written) => {
        if ("error" in written) {
          // what is on disk cannot be shown to the hook: it stays there
          host.reportFault({ kind: "persistence", error: written.error })
          if (tries > 1) {
            this.cleanDisk(ctx, tries - 1)
            return
          }
        } else {
          for (const history of ctx.histories) this.localHistories.delete(history)
          if (txs.length > 0) {
            this.tell(ctx.reason, txs, ctx.view)
            // a deletion, or a replaced history, that comes later does not tell again
            for (const tx of txs) this.handedOver.add(txIdOf(tx))
            // queued before whoever waits for the hook goes on: what it writes comes after
            this.forgetKeys([...kept], TRIES, ctx.done)
            ctx.hookCalled()
            return
          }
        }
        ctx.hookCalled()
        ctx.done()
      }
    )
  }

  private planDiskCleanup(
    records: StateSyncLogLocalRecord[],
    ctx: DropContext<State>
  ): { txs: Tx[]; kept: Set<string>; writes: StateSyncLogLocalWrite[] } {
    const deleted = ctx.reason === "documentDeleted"
    const txs: Tx[] = []
    const kept = new Set<string>()
    const seen = new Set(ctx.told)
    /** Written by newer code: they cannot be shown, and stay for code that can. */
    const unreadable = new Set<string>()

    for (const outbox of decodeLocalRecords(records)?.outboxes ?? []) {
      if (!ctx.histories.has(outbox.history)) continue
      for (const { key, seq, bytes } of outbox.txs) {
        const tx = decodeEntry({ client: outbox.client, seq, bytes })
        if (tx === "newerFormat") {
          unreadable.add(key)
          continue
        }
        if (tx === null || (deleted && (ctx.decided.has(key) || this.host.isDecided(tx)))) continue
        const id = txIdOf(tx)
        if (seen.has(id) || this.handedOver.has(id)) continue
        seen.add(id)
        txs.push(tx)
        kept.add(key)
      }
    }

    const writes: StateSyncLogLocalWrite[] = []
    const chunks: string[] = []
    let inUse = false
    for (const { key } of records) {
      const parsed = parseLocalKey(key)
      if (parsed === null) {
        if (deleted) writes.push({ kind: "delete", key })
      } else if (parsed.kind === "chunk") {
        chunks.push(key)
      } else if (!ctx.histories.has(parsed.history)) {
        inUse = true
      } else if (!unreadable.has(key) && !kept.has(key)) {
        writes.push({ kind: "delete", key })
      }
    }
    // the chunks are shared: they go unless another history is using the copy. The ones of a
    // history that was replaced are left for whoever writes the copy next
    if (deleted && !inUse) for (const key of chunks) writes.push({ kind: "delete", key })
    return { txs, kept, writes }
  }

  /** The records of what was handed over go, now that it was. */
  private forgetKeys(keys: readonly string[], tries: number, done: () => void): void {
    const { local, host } = this
    if (local === null) return
    local.write(
      { read: "nothing", plan: () => keys.map((key) => ({ kind: "delete", key })) },
      (written) => {
        if ("error" in written) {
          // they stay, and the next session of the device hands them over again
          host.reportFault({ kind: "persistence", error: written.error })
          if (tries > 1) {
            this.forgetKeys(keys, tries - 1, done)
            return
          }
        }
        done()
      }
    )
  }
}
