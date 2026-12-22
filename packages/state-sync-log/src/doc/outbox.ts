import type { StateSyncLogReceipt } from "../contracts/connection"
import { failure, type StateSyncLogError } from "../contracts/error"
import { decodeEntry, encodeTx, type Tx } from "../encoding/codec"
import type { StateSyncLogOp, StateSyncLogResolvedOp } from "../ops/ops"
import { sameBytes } from "../utils/bytes"
import { generateID } from "../utils/id"
import type { LocalHead, LocalOutbox } from "./localRecords"
import type { Rules } from "./rules"
import type {
  StateSyncLogDiscardInfo,
  StateSyncLogTx,
  StateSyncLogTxDecision,
  StateSyncLogTxId,
  StateSyncLogTxRejected,
} from "./types"

// The txs a session has pending, their handles, what the store has said of their authors,
// and what is worked out from them (placement, batching, classification).

/**
 * What the store said of the authors it was asked about in the `sync` answer that brought a
 * head: the receipt of each one, null for one it has nothing of. Of that answer only: a receipt
 * of an earlier one says nothing of what got in since, which the head may cover (algorithm.md
 * section 6).
 */
export type SaidOfAuthors = ReadonlyMap<string, StateSyncLogReceipt | null>

type TxWaiter = {
  resolve(decision: StateSyncLogTxDecision): void
  reject(error: StateSyncLogError): void
}

/** A tx as its author holds it. The outbox tells it what the log decides. */
export class TxHandle implements StateSyncLogTx {
  /**
   * Waiting for the log, with whoever waits for it to decide; decided; or the document stopped
   * before the log decided.
   */
  private state:
    | { kind: "pending"; waiters: TxWaiter[] }
    | { kind: "decided"; decision: StateSyncLogTxDecision }
    | { kind: "stopped"; error: StateSyncLogError } = { kind: "pending", waiters: [] }

  constructor(readonly id: StateSyncLogTxId) {}

  get decision(): StateSyncLogTxDecision | null {
    return this.state.kind === "decided" ? this.state.decision : null
  }

  whenDecided(): Promise<StateSyncLogTxDecision> {
    const { state } = this
    switch (state.kind) {
      case "decided":
        return Promise.resolve(state.decision)
      case "stopped":
        return Promise.reject(state.error)
      case "pending":
        return new Promise((resolve, reject) => {
          state.waiters.push({ resolve, reject })
        })
    }
  }

  decide(decision: StateSyncLogTxDecision): void {
    const { state } = this
    this.state = { kind: "decided", decision: Object.freeze(decision) }
    if (state.kind === "pending") for (const waiter of state.waiters) waiter.resolve(decision)
  }

  stop(error: StateSyncLogError): void {
    const { state } = this
    if (state.kind !== "pending") return
    this.state = { kind: "stopped", error }
    for (const waiter of state.waiters) waiter.reject(error)
  }
}

export function txIdOf(tx: Tx): StateSyncLogTxId {
  return `${tx.client}:${tx.seq}`
}

/** Txs the document had pending, and the view that last showed them: null if none did. */
export type ShownTxs<State> = { view: State | null; txs: readonly Tx[] }

/** Builds a `StateSyncLogDiscardInfo` payload from dropped txs. */
export function toDiscardInfo<State>(
  reason: StateSyncLogDiscardInfo<State>["reason"],
  optimisticState: State | null,
  syncedState: State | null,
  txs: readonly Tx[]
): StateSyncLogDiscardInfo<State> {
  return {
    reason,
    optimisticState,
    syncedState,
    transactions: txs.map((tx) => ({ id: txIdOf(tx), ops: tx.ops })),
  }
}

/**
 * Pending txs that are handed over, by the view that last showed them: the one of now, or
 * the one before the head that took them out of it (`lastShown` of a hidden one). No single state
 * has all of them, so the hook is called once with each.
 */
export function groupByView<State, View extends State | null>(
  pending: readonly PendingTx<State>[],
  view: View
): { view: State | View; txs: Tx[] }[] {
  const groups: { view: State | View; txs: Tx[] }[] = []
  for (const { tx, placement } of pending) {
    const shown = (placement.kind === "hidden" ? placement.lastShown : undefined) ?? view
    const group = groups.find((it) => it.view === shown)
    if (group) group.txs.push(tx)
    else groups.push({ view: shown, txs: [tx] })
  }
  return groups
}

/**
 * Where a pending tx is in the optimistic view, as the last placement left it. The states are
 * as the replay that placed it left them: they may hold wide objects (`Rules.plain`).
 */
export type Placement<State> =
  /** Not placed since it was taken over, or since it was shown again: the next placement does. */
  | { kind: "unplaced" }
  /**
   * The head this client is on may cover it, and the store has not said yet whether it does:
   * one left by an earlier session before the head this one opened on, or one written before
   * a head this client jumped to. It counts as pending, and is neither shown nor sent until
   * the store says (algorithm.md section 6). `lastShown` is the view that last showed it, for
   * one that a head this client jumped to took out of the view: what the application is handed
   * with it if it is dropped while hidden.
   */
  | { kind: "hidden"; lastShown?: State }
  /** It applies on top of `before`, giving `after`. */
  | {
      kind: "applied"
      before: State
      after: State
      resolvedOps: readonly StateSyncLogResolvedOp[]
      inverseOps: readonly StateSyncLogResolvedOp[]
    }
  /** It does not apply on top of `before`, and why. */
  | { kind: "failed"; before: State; reason: "validation" | "opError"; message?: string }
  /**
   * It was written for a shape of the state this code has migrated away from: it goes nowhere,
   * and is dropped once the log has been read to the tip.
   */
  | { kind: "outdated" }

const UNPLACED = { kind: "unplaced" } as const

/** Whether it is not shown until the store says whether the head covers it. */
export function isHidden(pending: Pick<PendingTx<unknown>, "placement">): boolean {
  return pending.placement.kind === "hidden"
}

/** A tx of this client that replay has not decided yet, and its place in the optimistic view. */
export type PendingTx<State> = {
  /** When it was emitted among the txs of this document. */
  order: number
  tx: Tx
  bytes: Uint8Array
  /** The index of the last entry this client had read when the tx was emitted. */
  baseIndex: number
  placement: Placement<State>
  /**
   * False for one this session wrote and has put in no append: the store cannot have it from
   * this session. With a local copy another session of the device may have sent it all the
   * same. Of one an earlier session left, it is not known.
   */
  sent: boolean
  /** For a tx whose ops are worked out again each time it is placed, until they are fixed. */
  revisable?: RevisableTx
}

/**
 * A tx of this session whose ops are worked out again each time the outbox is placed on a new
 * base, until they are fixed (an inverse of the undo manager, while what it inverts is not
 * decided). It is not sent before then: the send barrier.
 */
export type RevisableTx = {
  /** Its ops for the placement in course, while it is revised. */
  revise(): readonly StateSyncLogOp[]
  /**
   * It was fixed with no ops: its ops were larger than an entry may be ("tooLarge"), or its
   * final ops could not be worked out, or did not apply or changed nothing, where it was fixed
   * ("conflict"), or the validator refused them there ("rejected").
   */
  failed(reason: "tooLarge" | "conflict" | "rejected"): void
  stage: RevisableStage
  /** Of its record in the local copy, which is rewritten with the same ones. */
  stamp: number
}

/**
 * Where a revisable tx is. "revising": what it depends on is not decided, and its ops are
 * worked out again by `revise` each time it is placed. "fixing": it was given its final ops
 * (`final`, worked out where it is placed next, on `base`, plain JSON, or null if they cannot
 * be), and it is fixed with them there. "fixed": its ops do not change any more, and it may be
 * sent.
 */
export type RevisableStage =
  | { kind: "revising" }
  | { kind: "fixing"; final: (base: object) => readonly StateSyncLogOp[] | null }
  | { kind: "fixed" }

const FIXED: RevisableStage = { kind: "fixed" }

/** Why a pending tx is certain never to get in. */
export type DiscardReason = Exclude<
  StateSyncLogDiscardInfo<object>["reason"],
  "historyReplaced" | "documentDeleted"
>

/**
 * The txs of this session, and of earlier ones whose outbox it inherited, that the log has not
 * decided yet, in the order they were emitted; their handles; the ids they are written under;
 * and what the store has said of those ids.
 */
export class Outbox<State extends object> {
  private list: PendingTx<State>[] = []
  /** The bytes of `pending`. */
  private pendingBytes = 0
  /** How many of `pending` are hidden: kept as they change, as the status reads it at each emit. */
  private hiddenTxs = 0
  private client = generateID()
  /** This session's ids, and the ids of earlier sessions whose outbox it inherited. */
  private readonly mine = new Set<string>([this.client])
  private nextSeq = 1
  private order = 0
  /**
   * The last tx the store has of each of those ids, as far as it has said: null when it has
   * none, and nothing when it has not been asked.
   */
  private readonly receipts = new Map<string, StateSyncLogReceipt | null>()
  /** Up to where the log may hold txs of authors the store has forgotten. */
  private swept = 0
  /** Txs emitted in this session that the log has not decided, as their author holds them. */
  private readonly undecided = new Map<StateSyncLogTxId, TxHandle>()
  /** Told of each tx of this session as its handle is decided, before the handle is. */
  onDecided: ((txId: StateSyncLogTxId, decision: StateSyncLogTxDecision) => void) | null = null
  /** Revisable txs whose bytes changed since their record was last written. */
  readonly revised = new Set<PendingTx<State>>()

  get pending(): readonly PendingTx<State>[] {
    return this.list
  }

  /** The bytes of the pending txs. */
  get bytes(): number {
    return this.pendingBytes
  }

  /** How many of the pending txs are not shown yet. */
  get hidden(): number {
    return this.hiddenTxs
  }

  /** The id this session writes under. */
  get clientId(): string {
    return this.client
  }

  /** When the last tx was emitted among the txs of this document. */
  get lastOrder(): number {
    return this.order
  }

  /** Whether a client is this session, or one whose outbox it inherited. */
  isMine(client: string): boolean {
    return this.mine.has(client)
  }

  /** The tx the next one emitted is: under this session's id, with the next number. */
  next(ops: Tx["ops"], ver: number): Tx {
    return { client: this.client, seq: this.nextSeq, ops, ver }
  }

  /** Emits a tx created by `next`, shown, registering and returning its `TxHandle`. */
  emit(pending: Omit<PendingTx<State>, "order">): TxHandle {
    const handle = new TxHandle(txIdOf(pending.tx))
    this.undecided.set(handle.id, handle)
    this.nextSeq++
    this.pendingBytes += pending.bytes.length
    this.list.push({ ...pending, order: ++this.order })
    return handle
  }

  /**
   * The txs earlier sessions left unsent under `history` become pending entries (not yet
   * added to `list`). A read-only document or older code leaves them for another session.
   */
  inherit(
    outboxes: readonly LocalOutbox[],
    history: string | null,
    through: number,
    version: number,
    readOnly: boolean
  ): PendingTx<State>[] {
    const inherited: PendingTx<State>[] = []
    for (const outbox of readOnly ? [] : outboxes) {
      if (outbox.history !== history) continue
      for (const { seq, baseIndex, bytes } of outbox.txs) {
        const tx = decodeEntry({ client: outbox.client, seq, bytes })
        if (tx === null || tx === "newerFormat" || tx.ver > version) continue
        this.mine.add(tx.client)
        inherited.push({
          order: ++this.order,
          tx,
          bytes,
          baseIndex,
          placement: baseIndex < through ? { kind: "hidden" } : UNPLACED,
          sent: true,
        })
      }
    }
    return inherited
  }

  /**
   * An inherited tx written on an entry the log this session knows of has not got to was
   * written on another history, or on entries the local copy lacks: it is not shown until what
   * the store says of its author tells that the log does not have it.
   */
  hideAhead(inherited: readonly PendingTx<State>[], tip: number): void {
    for (const pending of inherited) {
      if (pending.baseIndex > tip) pending.placement = { kind: "hidden" }
    }
  }

  /** Txs taken over are pending from now on, after the ones there are. */
  add(inherited: readonly PendingTx<State>[]): void {
    // one by one: an outbox has no limit, and the arguments of a call do
    for (const pending of inherited) this.list.push(pending)
    this.recount()
  }

  /** Inherited txs become pending, settling any already decided and resolving what receipts allow. */
  adopt(inherited: readonly PendingTx<State>[], cursor: number): Tx[] {
    this.add(inherited)
    const landed = this.settleLanded(cursor)
    this.resolveInherited()
    return landed
  }

  /** What is emitted from here on goes under a new id, which no other session can have. */
  renewClient(): void {
    this.client = generateID()
    this.mine.add(this.client)
    this.nextSeq = 1
  }

  /** Index of a pending tx matching `tx`, or -1. */
  findIndex(tx: Tx): number {
    return this.list.findIndex(
      (pending) => pending.tx.client === tx.client && pending.tx.seq === tx.seq
    )
  }

  /**
   * Takes out the ones `drop` says, and returns them. Of the ids they had, the ones with nothing
   * left to send are not this client's any more, unless `keepClients`.
   */
  remove(drop: (pending: PendingTx<State>) => boolean, keepClients = true): PendingTx<State>[] {
    const removed: PendingTx<State>[] = []
    this.list = this.list.filter((pending) => {
      if (!drop(pending)) return true
      removed.push(pending)
      return false
    })
    this.recount()
    if (!keepClients) {
      for (const { tx } of removed) {
        if (tx.client === this.client) continue
        if (!this.list.some((pending) => pending.tx.client === tx.client)) {
          this.mine.delete(tx.client)
        }
      }
    }
    return removed
  }

  /** The one at `index` was decided by the log. */
  take(index: number): PendingTx<State> {
    const [taken] = this.list.splice(index, 1)
    this.pendingBytes -= taken.bytes.length
    if (isHidden(taken)) this.hiddenTxs--
    return taken
  }

  /** It is shown from now on. */
  show(pending: PendingTx<State>): void {
    if (!isHidden(pending)) return
    pending.placement = UNPLACED
    this.hiddenTxs--
  }

  /** It is not shown until the store says whether the head covers it, and `view` last showed it. */
  hide(pending: PendingTx<State>, view: State): void {
    if (isHidden(pending)) return
    pending.placement = { kind: "hidden", lastShown: view }
    this.hiddenTxs++
  }

  // --- receipts and landing ---

  /** Whether the store has said it has decided `tx`. */
  isDecided(tx: Tx): boolean {
    return (this.receipts.get(tx.client)?.seq ?? 0) >= tx.seq
  }

  /**
   * The store has that tx of that author, and none of a later number; or, with null, it said it
   * has nothing of it.
   */
  noteReceipt(client: string, receipt: StateSyncLogReceipt | null): void {
    const known = this.receipts.get(client)
    // what it has of an author only grows
    if (known == null || receipt === null || receipt.seq > known.seq) {
      this.receipts.set(client, receipt)
    }
  }

  /** The store may have forgotten authors of txs up to `index`. */
  sweptTo(index: number): void {
    this.swept = Math.max(this.swept, index)
  }

  /** Whether a pending tx is in the log, behind where this client has read it to. */
  hasLanded({ client, seq }: Tx, cursor: number): boolean {
    const receipt = this.receipts.get(client)
    return receipt != null && seq <= receipt.seq && cursor >= receipt.index
  }

  /**
   * The pending txs that are in the log behind `cursor` leave the outbox with decision
   * `"unknown"`. Returns the removed txs (empty if none left).
   */
  settleLanded(cursor: number): Tx[] {
    if (!this.list.some(({ tx }) => this.hasLanded(tx, cursor))) return []
    const removed = this.remove(({ tx }) => this.hasLanded(tx, cursor))
    for (const { tx } of removed) this.settleDecided(txIdOf(tx), { kind: "unknown" })
    return removed.map(({ tx }) => tx)
  }

  /**
   * Inherited txs the head may cover (hidden ones), with what the store said of
   * their authors at a tip that head is behind. Returns whether any is shown from now on.
   */
  resolveInherited(): boolean {
    let shown = false
    for (const pending of this.list) {
      if (!isHidden(pending)) continue
      const receipt = this.receipts.get(pending.tx.client)
      if (receipt !== undefined && this.isProvenAbsent(pending, receipt)) {
        this.show(pending)
        shown = true
      }
    }
    return shown
  }

  /** Whether what the store said of its author (`receipt`) proves the log does not have a tx. */
  private isProvenAbsent(
    { tx, baseIndex }: PendingTx<State>,
    receipt: StateSyncLogReceipt | null
  ): boolean {
    // of an author it has nothing of, unless it may have forgotten it since the tx was written
    return receipt === null ? baseIndex >= this.swept : tx.seq > receipt.seq
  }

  /** Shows the hidden txs that the local head record already proved uncovered. */
  showFromUncovered(uncovered: readonly [client: string, fromSeq: number][]): void {
    const from = new Map(uncovered)
    for (const pending of this.list) {
      if (
        isHidden(pending) &&
        pending.tx.seq >= (from.get(pending.tx.client) ?? Number.POSITIVE_INFINITY)
      ) {
        this.show(pending)
      }
    }
  }

  /**
   * What the record of the head this client is on says of the txs it shows as pending before
   * `through`: the head does not cover them, nor any later one of their authors.
   */
  uncoveredFor(through: number): Pick<LocalHead, "uncovered"> | null {
    const from = new Map<string, number>()
    for (const pending of this.list) {
      const { tx, baseIndex } = pending
      if (isHidden(pending) || baseIndex >= through) continue
      from.set(tx.client, Math.min(tx.seq, from.get(tx.client) ?? Number.POSITIVE_INFINITY))
    }
    return from.size > 0 ? { uncovered: [...from] } : null
  }

  /**
   * Hides pending txs written before `through` after jumping to a head without reading entries
   * before it, unless what the answer that brought it `said` proves they are not covered.
   */
  hideCovered(through: number, said: SaidOfAuthors, stored: boolean, view: State): void {
    for (const pending of this.list) {
      if (isHidden(pending) || pending.baseIndex >= through) continue
      if (!pending.sent && !stored) continue
      const { client } = pending.tx
      const receipt = said.get(client)
      if (receipt === undefined) {
        // what an earlier answer said of it tells nothing of this head
        this.receipts.delete(client)
      } else if (this.isProvenAbsent(pending, receipt)) {
        continue
      }
      this.hide(pending, view)
    }
  }

  /** Whether any pending tx is hidden and the store was not asked about its author yet. */
  hasUnasked(): boolean {
    return this.list.some((pending) => this.isUnasked(pending))
  }

  private isUnasked(pending: PendingTx<State>): boolean {
    return isHidden(pending) && !this.receipts.has(pending.tx.client)
  }

  /**
   * Whether a revisable tx was given its final ops and waits to be placed to be fixed. A hidden
   * one is not placed until it is shown.
   */
  hasFixing(): boolean {
    return this.list.some((one) => !isHidden(one) && one.revisable?.stage.kind === "fixing")
  }

  /**
   * Up to `limit` authors of pending txs to ask about in `sync`: first those of hidden txs not
   * asked about yet, so that each answered sync resolves at least one, then those of the other
   * hidden txs, then the rest.
   */
  syncClients(limit: number): string[] {
    const authors = new Set<string>()
    const rank = (pending: PendingTx<State>) =>
      this.isUnasked(pending) ? 0 : isHidden(pending) ? 1 : 2
    for (const wanted of [0, 1, 2]) {
      for (const pending of this.list) {
        if (authors.size >= limit) break
        if (rank(pending) === wanted) authors.add(pending.tx.client)
      }
    }
    return [...authors]
  }

  // --- handles ---

  settleDecided(txId: StateSyncLogTxId, decision: StateSyncLogTxDecision): void {
    const handle = this.undecided.get(txId)
    if (handle === undefined) return
    this.undecided.delete(txId)
    this.onDecided?.(txId, decision)
    handle.decide(decision)
  }

  /** Settles handles for rejections and for every undecided tx that has left `pending`. */
  settleReplayed(rejections: readonly StateSyncLogTxRejected[]): void {
    if (this.undecided.size === 0) return
    for (const { txId, reason, message } of rejections) {
      this.settleDecided(txId, { kind: "rejected", reason, message })
    }
    const stillPending = new Set(this.list.map(({ tx }) => txIdOf(tx)))
    for (const txId of [...this.undecided.keys()]) {
      if (!stillPending.has(txId)) this.settleDecided(txId, { kind: "accepted" })
    }
  }

  /** Rejects every undecided tx handle with `error` when the document stops. */
  stopUndecided(error: StateSyncLogError): void {
    for (const handle of this.undecided.values()) handle.stop(error)
    this.undecided.clear()
  }

  /** Discards every pending tx (on deletion or replaced history), settling handles as discarded. */
  discardAll(view: State | null): { view: State | null; txs: Tx[] }[] {
    const grouped = groupByView(this.list, view)
    for (const { tx } of this.list) {
      this.settleDecided(txIdOf(tx), { kind: "rejected", reason: "discarded" })
    }
    this.remove(() => true)
    return grouped
  }

  // --- placement, batching, classification ---

  /**
   * Replays the pending txs on top of `baseState` and returns the optimistic view (plain JSON).
   * Each tx records where it goes (`placement`).
   */
  place(
    rules: Rules<State>,
    baseState: State,
    options?: {
      /** The largest a revised tx may be: one above it is fixed with no ops. */
      maxEntryBytes: number
      /** Called with each tx once it is placed. */
      placed(one: PendingTx<State>): void
    }
  ): State {
    let state = baseState
    for (const one of this.list) {
      const { revisable } = one
      let fixedHere = false
      if (revisable && revisable.stage.kind !== "fixed" && !isHidden(one) && options) {
        const { stage } = revisable
        const ops = stage.kind === "fixing" ? stage.final(rules.plain(state)) : revisable.revise()
        const bytes = ops === null ? null : encodeTx({ ops, ver: one.tx.ver })
        if (ops !== null && bytes !== null && bytes.length <= options.maxEntryBytes) {
          // one place checks the size of a revision, the ones while it waits and the final one
          if (stage.kind === "fixing") {
            revisable.stage = FIXED
            fixedHere = true
          }
          this.setOps(one, ops, bytes)
        } else {
          // its ops could not be worked out, or do not fit in an entry: it is fixed with none
          revisable.stage = FIXED
          this.setOps(one, [])
          revisable.failed(ops === null ? "conflict" : "tooLarge")
        }
      }
      this.placeOne(rules, one, state)
      const placed = one.placement
      const failed = placed.kind === "failed"
      if (fixedHere && (failed || (placed.kind === "applied" && placed.after === state))) {
        // its final ops do not apply where it goes, or change nothing there: it goes with none.
        // It was never sent: the barrier held it until now
        if (one.sent) failure("a revisable tx was sent before it was fixed")
        this.setOps(one, [])
        this.placeOne(rules, one, state)
        revisable?.failed(failed && placed.reason === "validation" ? "rejected" : "conflict")
      }
      if (one.placement.kind === "applied") state = one.placement.after
      options?.placed(one)
    }
    return rules.plain(state)
  }

  private setOps(
    one: PendingTx<State>,
    ops: readonly StateSyncLogOp[],
    bytes: Uint8Array = encodeTx({ ops, ver: one.tx.ver })
  ): void {
    if (sameBytes(bytes, one.bytes)) return
    one.tx = { ...one.tx, ops: ops as StateSyncLogOp[] }
    this.pendingBytes += bytes.length - one.bytes.length
    one.bytes = bytes
    if (one.revisable) this.revised.add(one)
  }

  private placeOne(rules: Rules<State>, one: PendingTx<State>, state: State): void {
    // a hidden one goes nowhere: nothing of it is run, nor told to the mirror
    if (isHidden(one)) return
    if (rules.isOutdated(one.tx)) {
      // dropped, after telling the application, once the log has been read to the tip
      one.placement = { kind: "outdated" }
      return
    }
    const result = rules.run(state, one.tx.ops, "remote", { replayed: true })
    one.placement = result.ok
      ? {
          kind: "applied",
          before: state,
          after: result.state,
          resolvedOps: result.resolvedOps,
          inverseOps: result.inverseOps,
        }
      : { kind: "failed", before: state, reason: result.reason, message: result.message }
  }

  /**
   * What one append carries: the first pending txs the store does not have, in order, while
   * they are of one author and their numbers follow.
   */
  nextBatch(maxCount: number, maxBytes: number): PendingTx<State>[] {
    const batch: PendingTx<State>[] = []
    let batchBytes = 0
    for (const pending of this.list) {
      const { client, seq } = pending.tx
      // the send barrier: its ops are not final until what it inverts is decided and it is
      // placed with its final ones (where they are checked), and the ones after it wait behind,
      // hidden or not
      if (pending.revisable && pending.revisable.stage.kind !== "fixed") break
      // whether the store has it is not known yet: it says before anything of it is sent
      if (isHidden(pending)) {
        if (batch.length > 0) break
        continue
      }
      if (batch.length === 0) {
        // in the log already: it leaves the outbox when the log is read up to it
        if (seq <= (this.receipts.get(client)?.seq ?? 0)) continue
      }
      if (batch.length > 0) {
        const last = batch[batch.length - 1].tx
        if (client !== last.client || seq !== last.seq + 1) break
        if (batch.length >= maxCount) break
      }
      batchBytes += pending.bytes.length
      if (batch.length > 0 && batchBytes > maxBytes) break
      batch.push(pending)
    }
    return batch
  }

  /**
   * The pending txs that are certain never to get in, with why, once the log has been read to
   * the tip (algorithm.md section 4).
   */
  classify(
    rules: Rules<State>,
    mayWrite: boolean,
    onTheirWay: readonly PendingTx<State>[],
    maxEntryBytes: number
  ): Map<PendingTx<State>, DiscardReason> {
    const reasons = new Map<PendingTx<State>, DiscardReason>()
    // a hidden tx of an author the store was not asked about may be in the log: no reason
    // holds for any tx of that author until it is asked
    const unasked = new Set<string>()
    for (const pending of this.list) {
      if (this.isUnasked(pending)) unasked.add(pending.tx.client)
    }
    if (!mayWrite) {
      for (const one of this.list) {
        if (!onTheirWay.includes(one) && !unasked.has(one.tx.client)) reasons.set(one, "readOnly")
      }
      return reasons
    }
    // expired and outdated take every tx of their author
    const authors = new Map<string, DiscardReason>()
    const started = new Set<string>(unasked)
    for (const { tx, baseIndex } of this.list) {
      if (started.has(tx.client)) continue
      started.add(tx.client)
      if (this.receipts.get(tx.client) === null && baseIndex < this.swept) {
        authors.set(tx.client, "expired")
      }
    }
    for (const { tx } of this.list) {
      if (unasked.has(tx.client) || authors.has(tx.client)) continue
      if (rules.isOutdated(tx)) authors.set(tx.client, "outdatedVersion")
    }
    const next = new Map<string, number>()
    const gaps = new Map<string, DiscardReason>()
    for (const one of this.list) {
      const { tx } = one
      if (unasked.has(tx.client)) continue
      const reason = authors.get(tx.client) ?? gaps.get(tx.client)
      if (reason !== undefined) {
        reasons.set(one, reason)
        continue
      }
      const last = this.receipts.get(tx.client)
      // in the log already: it leaves the list when the log is read up to it
      if (last != null && tx.seq <= last.seq) continue
      // an author the store does not know starts at any number
      const expected = next.get(tx.client) ?? (last != null ? last.seq + 1 : tx.seq)
      const sizeIsKnownToFail =
        one.bytes.length > maxEntryBytes && !isHidden(one) && !onTheirWay.includes(one)
      const gap = tx.seq > expected ? "outOfSequence" : sizeIsKnownToFail ? "tooLarge" : undefined
      if (gap !== undefined) {
        reasons.set(one, gap)
        gaps.set(tx.client, gap)
      } else {
        next.set(tx.client, tx.seq + 1)
      }
    }
    return reasons
  }

  private recount(): void {
    let bytes = 0
    let hidden = 0
    for (const pending of this.list) {
      bytes += pending.bytes.length
      if (isHidden(pending)) hidden++
    }
    this.pendingBytes = bytes
    this.hiddenTxs = hidden
  }
}
