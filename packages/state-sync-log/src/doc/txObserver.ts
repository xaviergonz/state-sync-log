import type { StateSyncLogConnection, StoreLimits } from "../contracts/connection"
import type { StateSyncLogOp } from "../ops/ops"
import type { StateSyncLogTx, StateSyncLogTxId } from "./types"

// What a document tells the undo manager (state-sync-log/undo) of its own txs, and the
// revisable txs it lets it emit, and what the ephemeral state (state-sync-log/ephemeral) uses of
// it. Not part of the public API: the add-ons reach it through `docInternals`.

/** What became of a tx of this session, as the observer hears it. */
export type ObservedDecision<State> =
  /** Read from the log and applied: on `before`, the canonical state, with the ops the log has. */
  | { state: "accepted"; before: State; ops: readonly StateSyncLogOp[] }
  /**
   * Read from the log and rejected, or discarded ("rejected"); or decided otherwise, with
   * nothing known of its effect ("unknown").
   */
  | { state: "rejected" | "unknown" }

/** Hears what happens to the txs this document emits. Every call is synchronous. */
export type TxObserver<State> = {
  /**
   * Whether it keeps something of that tx. Only for those are the states it is given made
   * plain, which costs something while a batch is replayed.
   */
  tracks(txId: StateSyncLogTxId): boolean
  /**
   * A tx was emitted (not through `DocInternals.emit`): its ops applied on `before`, the view
   * of the moment. The view after it is already published.
   */
  emitted(txId: StateSyncLogTxId, ops: readonly StateSyncLogOp[], before: State): void
  /**
   * The pending txs are placed again, on a new base, one by one in order: this one on `before`
   * with `ops`, or it does not apply there (null), for now.
   */
  placed(txId: StateSyncLogTxId, ops: readonly StateSyncLogOp[], before: State | null): void
  /** The tx left the pending ones: what became of it. */
  decided(txId: StateSyncLogTxId, decision: ObservedDecision<State>): void
  /** The document ended: nothing more is told. */
  ended(): void
}

/** What the ephemeral state hears of a document. Every call is synchronous. */
export type EphemeralWatcher = {
  /** The limits of the store are others. */
  limitsChanged(): void
  /** The document ends: called before it lets go of its connection, once. */
  ending(): void
}

/** What the add-ons can do with a document. */
export type DocInternals<State> = {
  /** Adds an observer (there may be several). Returns what stops it. */
  observe(observer: TxObserver<State>): () => void
  /**
   * Emits a tx as `emit` does, and tells `recorded` of it (instead of the observers' `emitted`)
   * as soon as it is in, with what `emitted` would be given; the view after it is published by
   * then. With `revisable`, its ops are given again by `revise` each time the pending txs are
   * placed on a new base, until `fix` gives the final ones. It is not sent before that (the send
   * barrier), and neither is what is emitted after it. One whose ops grow above the largest
   * entry is fixed with no ops, and `failed("tooLarge")` is called. Throws what `emit` throws.
   */
  emit(
    ops: readonly StateSyncLogOp[],
    options: {
      revisable?: {
        revise(): readonly StateSyncLogOp[]
        failed(reason: "tooLarge" | "conflict" | "rejected"): void
      }
      recorded(txId: StateSyncLogTxId, ops: readonly StateSyncLogOp[], before: State): void
    }
  ): StateSyncLogTx
  /**
   * What gives the final ops of a revisable tx that is still pending. They are worked out where
   * it is placed next, on the state there, and it is fixed with them: from then on it may be
   * sent. If `final` gives null, or the ops do not apply or change nothing there, or are larger
   * than an entry may be, it is fixed with no ops instead and `failed` is called ("rejected" if
   * the validator refused them there).
   */
  fix(txId: StateSyncLogTxId, final: (base: State) => readonly StateSyncLogOp[] | null): void
  /**
   * Runs `run` once the input the document is handling has returned, with everything it
   * published and told; now if it is handling none.
   */
  afterInput(run: () => void): void
  /** What the ephemeral state uses of the document. */
  ephemeral: {
    readonly connection: StateSyncLogConnection
    /** The limits of the store, as far as the document knows. */
    limits(): StoreLimits
    /** It has ended, or it is ending. */
    ended(): boolean
    /** Sets the one watcher (the document's ephemeral state). */
    watch(watcher: EphemeralWatcher): void
  }
}

const internals = new WeakMap<object, DocInternals<never>>()

/** Called by the document as it is made. */
export function registerDocInternals<State>(doc: object, value: DocInternals<State>): void {
  internals.set(doc, value as DocInternals<never>)
}

/** The internals of a document. */
export function docInternals<State>(doc: object): DocInternals<State> {
  const found = internals.get(doc)
  if (found === undefined) throw new TypeError("not a StateSyncLogDoc")
  return found as unknown as DocInternals<State>
}
