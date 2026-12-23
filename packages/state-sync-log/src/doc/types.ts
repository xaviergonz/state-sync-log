import type { StateSyncLogConnection } from "../contracts/connection"
import type { StateSyncLogError } from "../contracts/error"
import type { StateSyncLogOp, StateSyncLogResolvedOp } from "../ops/ops"
import type { StateSyncLogValidate } from "../validation/validate"
import type { StateSyncLogLocalPersistence } from "./StateSyncLogLocalPersistence"

/** `${client}:${seq}` */
export type StateSyncLogTxId = string

export type StateSyncLogDocOptions<State extends object> = StateSyncLogDocBaseOptions<State> &
  StateSyncLogSchema<State>

/** The options of a document but for its schema, which a binding declares its own way. */
export type StateSyncLogDocBaseOptions<State extends object> = {
  /** Already bound to one document. */
  connection: StateSyncLogConnection
  persistence?: StateSyncLogLocalPersistence
  /**
   * `emit` throws "readOnly" and nothing is ever sent: neither txs nor commits. Not needed when
   * the server already refuses the appends of this client: the document finds out by itself
   * (`getStatus().readOnly`).
   */
  readOnly?: boolean
  /**
   * The state is frozen, all the way down, so that a write to it throws instead of corrupting
   * the document. `false` skips it: freezing a list costs about 15 ns per element each time a
   * tx changes that list, which shows with lists of many thousands.
   */
  freezeState?: boolean
  /** Automatic commit triggers. `false` leaves commits to `doc.commit()`. */
  autoCommit?: StateSyncLogAutoCommit | false
  /**
   * A cap for the outbox, in bytes of edits waiting to be decided. When it is reached, `emit`
   * throws "outboxFull". No limit by default.
   */
  maxOutboxBytes?: number
  /**
   * A limit of your own, below the one of the store: `emit` throws "tooLarge" above the lower of
   * the two. The one of the store needs no option: the document learns it from the server.
   */
  maxEntryBytes?: number
  /**
   * Called synchronously when local work that will never reach the document is dropped: it is
   * out of `getState()` already, and its stored records are deleted. Nothing waits for what it
   * does: this call is the one chance to keep that work.
   */
  beforeDiscardLocalChanges?: (info: StateSyncLogDiscardInfo<State>) => void | undefined
}

/**
 * What the application says of its data (algorithm.md section 7): the version of this code, what
 * took the state to the shape it has in this version, and the rules each tx is decided by.
 * `validate` and `applyTx` exclude each other. Without either, a tx that applies is valid.
 */
// biome-ignore lint/suspicious/noExplicitAny: a schema of any state, where the state does not matter
export type StateSyncLogSchema<State extends object = any> = StateSyncLogVersioning &
  (
    | { validate?: StateSyncLogValidate<State>; applyTx?: never }
    | { applyTx: StateSyncLogApplyTx<State>; validate?: never }
  )

/**
 * The version of this code, and the migrations that took the state to its shape. Migrations go
 * with a `version`: there is nothing to migrate to without one.
 */
export type StateSyncLogVersioning =
  | {
      /**
       * The version of this code: a whole number from 1, one more with each release that
       * changes the shape of the state or the rules. 1 by default.
       */
      version?: number
      migrations?: never
    }
  | {
      version: number
      /**
       * By the version that made the change, from 2 to `version`: what takes the state from the
       * shape of the version before to the shape of that one, as a recipe of `update` does. It
       * must give the same result in every client: no random ids, no dates, nothing that is not
       * in the state. A migration that has shipped is never changed or removed.
       */
      // biome-ignore lint/suspicious/noExplicitAny: each migration has the shape of its own version
      migrations?: { [version: number]: (draft: any) => void | undefined }
    }

export type StateSyncLogAutoCommit = {
  /** Commit when the log holds this many entries after the head. 500. */
  maxEntries?: number
  /** Or this many bytes. 512 KB. */
  maxBytes?: number
  /** Or when no entry has arrived for this long. 120 seconds. */
  idleMs?: number
  /**
   * How long a client that did not write the last covered entry waits before committing, so
   * that only one of the clients that are caught up does. Random between the two; 5 to 30 s.
   * For tests.
   * @internal
   */
  turnDelayMs?: { min: number; max: number }
}

/** A mirror of the state that decides whether each tx is valid. Replaces `validate`. */
export type StateSyncLogApplyTx<State> = {
  /**
   * The mirror must end up exactly in this state. Called at load and whenever the state jumps
   * without a sequence of ops (bootstrap from a head, discarded work).
   */
  reset(state: State): void

  /**
   * Wraps every `revert` and `apply` of one sync batch. It must call `run` exactly once,
   * synchronously.
   */
  batch?(run: () => void): void

  /**
   * Applies a tx to the mirror and decides whether it is valid, as a validator does: it returns
   * if it is, and rejects by throwing (`failValidation`). When it rejects, the mirror must be
   * left as it was before the call.
   *
   * `previous` and `candidate` are read-only and read as the state does, but an object with
   * very many keys may be a view that stands for it while the batch is replayed: within a batch
   * the `candidate` of a tx is the `previous` of the next, and to keep one, or to compare it
   * with `getState()` or with one of another batch, take `plainStateOf` of it.
   */
  apply(
    ops: readonly StateSyncLogResolvedOp[],
    context: {
      previous: State
      candidate: State
      /** They undo `ops`. */
      inverseOps: readonly StateSyncLogResolvedOp[]
      /** The ops as their author wrote them, with `addToSet` and `expect`. */
      txOps: readonly StateSyncLogOp[]
      /** "local": a synchronous call from an emit of this client. "remote": replaying the log. */
      source: "local" | "remote"
    }
  ): void | undefined

  /**
   * Undoes a tx the mirror had accepted. It gets the pair `apply` got: the mirror is in
   * `candidate` and must end up in `previous`.
   */
  revert(
    inverseOps: readonly StateSyncLogResolvedOp[],
    context: { previous: State; candidate: State }
  ): void
}

/** What changed the state, as `subscribe` tells it: an edit of this client, or the log. */
export type StateSyncLogChange =
  /** An emit of this client, just made. */
  | {
      source: "local"
      /**
       * The tx it applies, the one `emit` or `update` returns. A listener that makes an edit is
       * told of it after the change in course, so the order of changes does not say which tx
       * each one is.
       */
      txId: StateSyncLogTxId
      rebased: false
      /** Lazy. Applied to the previous state they give the new one. */
      getAppliedOps(): readonly StateSyncLogResolvedOp[]
    }
  /** Changes that arrived from the log. */
  | {
      source: "remote"
      /** Pending txs of this client had to be undone and applied again. */
      rebased: boolean
      /** Lazy. Applied to the previous state they give the new one. `null` if the state jumped. */
      getAppliedOps(): readonly StateSyncLogResolvedOp[] | null
    }

export type StateSyncLogStatus = {
  connection: "offline" | "catchingUp" | "live"
  /** Txs of this client that are not decided yet. */
  pendingTxs: number
  /**
   * The ones of `pendingTxs` that are not in the state shown: an earlier session left them
   * unsent, the local copy cannot tell whether the document has them already, and showing one
   * it has would apply it twice. The store says at the first sync, and they are shown or
   * dropped then. Only above 0 in a document loaded from its local copy, while it is offline
   * or catching up. An application can keep editing closed meanwhile, so that the user does
   * not redo work that is about to appear.
   */
  hiddenTxs: number
  /** Log entries after the head. */
  uncommittedEntries: number
  /** Why the document stopped, if it has: it does not come back. */
  stopped: StateSyncLogStop | null
  /** `emit` throws "readOnly": by the `readOnly` option, or because the connection is read-only. */
  readOnly: boolean
}

/** Why a document stopped, with what only that reason has. */
export type StateSyncLogStop =
  /**
   * The document requires newer code than this: `requiredVersion` is the one it takes, when it is
   * known. The application loads the new code (a reload of the page).
   */
  | { reason: "versionRequired"; requiredVersion: number | null }
  /**
   * While replaying the log, `validate` or `applyTx` threw something that is not a rejection,
   * or a migration threw. In an edit of this client the error is thrown to the caller instead,
   * and the document goes on.
   */
  | { reason: "validatorFault"; error: unknown }
  /** The server refused a call for lack of permission. */
  | { reason: "unauthorized"; error: StateSyncLogError }
  /** The server refused an entry this client wrote (too large for it, for instance). */
  | { reason: "refused"; error: StateSyncLogError }
  /**
   * The document was deleted. Edits that were never sent go to `beforeDiscardLocalChanges`.
   */
  | { reason: "documentDeleted" }
  /**
   * The document is not the one this client loaded: the store is of another generation (a
   * backup was restored), or the document is of another incarnation (it was deleted and created
   * again under the same id, or restored on its own and given a new one). Told while
   * `getState()` is still what the user was seeing, once edits not known to be in the store have
   * gone to `beforeDiscardLocalChanges` (which may include one that was sent and is in the
   * backup). Edits the store had accepted and no longer has are not told one by one: this stop is
   * what says that there may be some. The application loads the document again, to go on from
   * what the store has.
   */
  | { reason: "historyReplaced" }

export type StateSyncLogTxRejected = {
  txId: StateSyncLogTxId
  ops: readonly StateSyncLogOp[]
  reason: "validation" | "opError"
  /** The one given to `failValidation(message)`. */
  message?: string
}

/** What the log decided about a tx of this client. */
export type StateSyncLogTxDecision =
  /** It is in the document, for everybody. */
  | { kind: "accepted" }
  /**
   * It was decided while this client was away and a snapshot already covers it: the log that
   * told whether it was accepted is gone. What it left, if anything, is in `getState()`. Or
   * another tab on the same local copy discarded it as "expired", and its hook was told.
   */
  | { kind: "unknown" }
  | {
      kind: "rejected"
      /**
       * The first two as in `subscribeTxRejected`. "discarded": it will not be sent again (one
       * sent before may already be in the log: see "historyReplaced" and "expired"): it is out
       * of the document, and `beforeDiscardLocalChanges` is told.
       */
      reason: "validation" | "opError" | "discarded"
      /** The one given to `failValidation(message)`. */
      message?: string
    }

/** A tx this client emitted in this session: what `emit` and `update` return. */
export type StateSyncLogTx = {
  /** The id `subscribeTxRejected` names it by. */
  readonly id: StateSyncLogTxId
  /** What the log decided about it: null while it is pending. The same object once decided. */
  readonly decision: StateSyncLogTxDecision | null
  /**
   * Resolves with what became of it, at once if that is known already. Rejects with "stopped"
   * if the document stops or is disposed before that, other than by being deleted: the edits
   * pending then are decided as "discarded".
   */
  whenDecided(): Promise<StateSyncLogTxDecision>
}

export type StateSyncLogDiscardInfo<State> = {
  /**
   * "expired": the edits waited offline longer than the server remembers their session (its
   * offline window): whether they are in the document already can no longer be told, so they
   * may be there.
   * "documentDeleted": the document was deleted, and edits that were never sent go with it.
   * "readOnly": the server stopped accepting what this client writes. "historyReplaced": the
   * data of the server was taken back (a backup was restored), or the document was replaced by
   * another of the same id, and edits not known to be in it were made on a history it no longer
   * has. One that was sent and whose answer never came may be in the backup: look at the
   * document loaded again before making one again. "outdatedVersion": edits an earlier session
   * left unsent were written for a shape of the state that a migration of this code has changed.
   * "outOfSequence": an edit made before these, by the same session, is neither in the document
   * nor here to send, and the log does not take them without it. "tooLarge": an edit is larger
   * than the server takes now (its limit was lowered since the edit was made); it comes with
   * the ones its session made after it, which the log does not take without it.
   */
  reason:
    | "expired"
    | "documentDeleted"
    | "readOnly"
    | "historyReplaced"
    | "outdatedVersion"
    | "outOfSequence"
    | "tooLarge"
  /**
   * What the user was seeing, pending edits included. With "expired", when the edits were taken
   * out of the view because a newer committed state that may already hold them was read, it is
   * the view from before that: the last one that showed them, so it lacks what others did
   * since (`syncedState` has it). With "outdatedVersion" it does not have
   * them: they cannot be applied to the state in its new shape. `null` when there was no state
   * to show: with "documentDeleted" when the document was found deleted while loading, and with
   * "historyReplaced" when the edits were left by an earlier session and this one never had
   * its state.
   */
  optimisticState: State | null
  /**
   * The document now, without them. `null` if it was deleted, if its history was replaced
   * while this session was on it, or if it now requires newer code than this.
   */
  syncedState: State | null
  /**
   * Each dropped tx, in order: its id, the one its handle had (`StateSyncLogTx.id`), and its
   * ops. The ops are to show or to keep, not to emit again as they are: they were written for
   * a state that may not be the one there is now. The same tx can be handed over more than
   * once (with "historyReplaced" and "documentDeleted", to another session open on this
   * device too, or to the next one when this one ended before its records were deleted): the
   * id is what tells that apart from two edits that do the same.
   */
  transactions: readonly {
    readonly id: StateSyncLogTxId
    readonly ops: readonly StateSyncLogOp[]
  }[]
}

/** Something went wrong that does not stop the document. */
export type StateSyncLogFault =
  /** Local persistence failed. The document goes on, in memory only. */
  | { kind: "persistence"; error: unknown }
  /** A head does not match what was computed here. The head is adopted. */
  | { kind: "divergence"; through: number }
