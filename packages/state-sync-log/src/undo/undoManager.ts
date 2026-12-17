import { failure, isStateSyncLogError } from "../contracts/error"
import { callSafely, subscribeTo } from "../doc/listeners"
import type { StateSyncLogDoc } from "../doc/StateSyncLogDoc"
import {
  type DocInternals,
  docInternals,
  type ObservedDecision,
  type TxObserver,
} from "../doc/txObserver"
import type { StateSyncLogTx, StateSyncLogTxId } from "../doc/types"
import { tryApplyOps } from "../ops/applyOps"
import type { StateSyncLogOp } from "../ops/ops"
import type { StateSyncLogSynchronous } from "../state/update"
import { isCount } from "../utils/isCount"
import { ownExpectsOf, planHasEffect, planUndo, type UndoPlan, undoOpsOf } from "./facts"

/**
 * Application state that goes with each step, such as the selection or the focus. If `save`
 * or `restore` throws, its error surfaces as uncaught and the step goes on (with nothing saved).
 */
export type StateSyncLogUndoAttachedState<T> = {
  /**
   * Called as a step starts, and as it ends: once the code that made its tx has returned (in a
   * microtask), as a group ends, or when undo/redo or the next step comes first.
   */
  save(): T
  /**
   * Called with what was saved as the step that is undone (or redone) started, `undefined`
   * included; not if `save` threw then. What it emits while it runs is not recorded.
   */
  restore(saved: T): void
}

export type StateSyncLogUndoManagerOptions<T = unknown> = {
  /**
   * How many steps each stack keeps: the oldest one goes. A whole number, 0 or more, or
   * `Infinity`. Default: no limit.
   */
  maxSteps?: number
  attachedState?: StateSyncLogUndoAttachedState<T>
}

/**
 * What the undo or the redo stack holds: one or more txs, undone or redone as one. A frozen
 * snapshot: the same step gives the same object while its txs do not change.
 */
export type StateSyncLogUndoStep = {
  /**
   * "edit": txs of the application. "undo": the tx that undid a step (it is on the redo stack).
   * "redo": the tx that redid one (it is on the undo stack).
   */
  readonly kind: "edit" | "undo" | "redo"
  /** Its txs, in the order they were emitted. */
  readonly txIds: readonly StateSyncLogTxId[]
}

/** A step `undo()` or `redo()` passed over: it is still where it was. */
export type StateSyncLogUndoSkipped = {
  readonly step: StateSyncLogUndoStep
  /**
   * "inapplicable": its guards do not pass now, or it would change nothing. "validation",
   * "opError", "tooLarge": the code of the error its undo (or redo) was refused with.
   */
  readonly reason: "inapplicable" | "validation" | "opError" | "tooLarge"
}

/** What `undo()` or `redo()` did. */
export type StateSyncLogUndoResult =
  | {
      kind: "applied"
      /** The step that was undone (or redone): it is on the other stack now, as its inverse. */
      step: StateSyncLogUndoStep
      /** The steps above it that could not be applied now, from the top. */
      skipped: readonly StateSyncLogUndoSkipped[]
      /** The tx that undoes (or redoes) it. */
      tx: StateSyncLogTx
    }
  | {
      /** No step could be applied now (or the document is read-only: `skipped` is empty). */
      kind: "nothing"
      skipped: readonly StateSyncLogUndoSkipped[]
    }

/**
 * An undo or redo that had an effect on the view and then turned out to have none: the step is
 * back on its stack if `restored`, or gone.
 */
export type StateSyncLogUndoFailure = {
  /** The step that was undone (or redone). */
  step: StateSyncLogUndoStep
  direction: "undo" | "redo"
  /**
   * "conflict": once what it inverts was decided, or it was, something else had changed what it
   * undoes.
   * "tooLarge": it grew larger than an entry may be. "rejected": the log rejected it, or
   * the validator refused its final ops.
   * "originalFailed": what it inverts was rejected or discarded, or failed itself, or what
   * became of it cannot be known (it may be in the document).
   */
  reason: "conflict" | "tooLarge" | "rejected" | "originalFailed"
  /** The step is on its stack again (false if it is gone, or `maxSteps` pushed it out). */
  restored: boolean
}

/**
 * Several separate txs recorded as one step: a burst of keys, a drag. Its step grows while it is
 * the newest: once it was undone, or another edit or redo was made after it (one that changed
 * nothing so far included), what the group emits goes in a new step. Call `end` in a `finally`,
 * so that a group that throws ends too. Its methods work detached from it.
 */
export type StateSyncLogUndoGroup = {
  /**
   * Runs `fn`, synchronous: what it emits goes in the step of the group. Throws a `TypeError`
   * after the group has ended.
   */
  run<R>(fn: () => StateSyncLogSynchronous<R>): R
  /** No more goes in the group. */
  end(): void
}

/** The undo manager of a document. Its methods work detached from it. */
export type StateSyncLogUndoManager = {
  /**
   * Undoes the top step that can be applied now, skipping the ones that cannot. While the
   * document is read-only it does nothing.
   */
  undo(): StateSyncLogUndoResult
  /**
   * Redoes the top step that can be applied now, skipping the ones that cannot. While the
   * document is read-only it does nothing.
   */
  redo(): StateSyncLogUndoResult
  /**
   * Whether some step of the undo stack passes its guards now (validation is not run). False
   * while the document is read-only.
   */
  readonly canUndo: boolean
  /**
   * Whether some step of the redo stack passes its guards now (validation is not run). False
   * while the document is read-only.
   */
  readonly canRedo: boolean
  /** The undo stack, from the bottom to the top: a frozen array, the same while it is. */
  readonly undoStack: readonly StateSyncLogUndoStep[]
  /** The redo stack, from the bottom to the top: a frozen array, the same while it is. */
  readonly redoStack: readonly StateSyncLogUndoStep[]
  /** Runs `fn`, synchronous, without recording what it emits. */
  withoutUndo<R>(fn: () => StateSyncLogSynchronous<R>): R
  /** Runs `fn`, synchronous, recording what it emits as one step. */
  withGroup<R>(fn: () => StateSyncLogSynchronous<R>): R
  createGroup(): StateSyncLogUndoGroup
  clearUndoStack(): void
  clearRedoStack(): void
  /**
   * Called when the stacks change, when the state of the document does and when its read-only
   * permission does (which may change `canUndo` and `canRedo`). A listener that throws does not
   * stop the others: its error surfaces as uncaught.
   */
  subscribe(listener: () => void): () => void
  /**
   * Called when an undo or redo that was applied turned out to have no effect, once the input
   * the document handled has returned: the view it reads has the failed one placed.
   */
  subscribeFailure(listener: (failure: StateSyncLogUndoFailure) => void): () => void
  /**
   * Stops recording, empties the stacks and lets the document have another manager. Undos and
   * redos made before the log decided what they undo still get their final ops when it does,
   * as if it had not been disposed of; nobody is told if they fail.
   */
  dispose(): void
}

/**
 * A tx this manager keeps: its facts are refreshed until the log decides it. Once its step is
 * decided as a whole, they are reduced to the plan of its undo, and `before` is let go.
 */
type Tracked = {
  readonly id: StateSyncLogTxId
  ops: readonly StateSyncLogOp[]
  /** Null while it does not apply where it is placed, and once it has a plan. */
  before: object | null
  decided: boolean
  /** The order of the newest step when it was emitted: the steps made before it are older. */
  readonly emitted: number
  plan?: UndoPlan
  /** It has had an effect where it was placed (noted once: see `noteEffect`). */
  effect?: true
}

/** Whether the tx applies where it is: it has something to undo. */
function applies(tx: Tracked): boolean {
  return tx.plan === undefined ? tx.before !== null : tx.plan !== null
}

/**
 * Whether the tx changed something where it is: its plan once it has one, or a strict one of its
 * facts (a pending tx's undo may be sent after edits its facts do not know of).
 */
function hasEffect(tx: Tracked): boolean {
  if (tx.plan !== undefined) return planHasEffect(tx.plan)
  return tx.before !== null && planHasEffect(planUndo({ before: tx.before, ops: tx.ops }, true))
}

/** What a step holds when `attachedState.save` gave nothing: there is none, or it threw. */
const NOTHING_SAVED = Symbol("nothing saved")
type Saved<T> = T | typeof NOTHING_SAVED

type SkipReason = StateSyncLogUndoSkipped["reason"]

class Step<T> {
  /** Changed only by `addTx` and `removeTx`, which keep `view` up to date. */
  readonly txs: Tracked[] = []
  /** What the application is given of it, while its txs do not change. */
  private view: StateSyncLogUndoStep | null = null
  /** On its stack: the redo stack for an undo, the undo stack otherwise. */
  stacked = false
  /** Dropped, or its inverse failed: it is never put back. */
  dead = false
  /** An undo or a redo whose failure was told. */
  failed = false
  /**
   * In a group that has not ended, and on top of its stack (or waiting, see `UndoManager.waiting`):
   * more txs may come.
   */
  growing = false
  savedBefore: Saved<T> = NOTHING_SAVED
  savedAfter: Saved<T> = NOTHING_SAVED
  /** The edit at the root of what an undo or a redo inverts. */
  readonly edit: Step<T> | null

  constructor(
    readonly kind: "edit" | "undo" | "redo",
    readonly order: number,
    /**
     * The step this one inverts, where it goes back if this one fails: let go once this one is
     * decided, so that undo and redo cycles do not keep every old step.
     */
    public reverts: Step<T> | null
  ) {
    this.edit = reverts === null ? null : (reverts.edit ?? reverts)
  }

  addTx(tx: Tracked): void {
    this.txs.push(tx)
    this.view = null
  }

  removeTx(tx: Tracked): void {
    this.txs.splice(this.txs.indexOf(tx), 1)
    this.view = null
  }

  /** The frozen snapshot the application is given: the same object while its txs do not change. */
  snapshot(): StateSyncLogUndoStep {
    this.view ??= Object.freeze({
      kind: this.kind,
      txIds: Object.freeze(this.txs.map(({ id }) => id)),
    })
    return this.view
  }

  get allDecided(): boolean {
    return this.txs.every(({ decided }) => decided)
  }
}

type Group<T> = { step: Step<T> | null; ended: boolean }

/**
 * What `canUndo` or `canRedo` gave last, and for what: and the step it found, with its ops, so
 * that `undo()` or `redo()` on the same view and stacks does not work them out again.
 */
type CanCache = {
  state: object | null
  version: number
  /** Where in its stack the step that applies is, and its ops: null if none does. */
  found: { at: number; ops: StateSyncLogOp[]; decided: boolean } | null
}

/** The stacks as the application sees them, for a version of them. */
type StackViews = {
  version: number
  undo: readonly StateSyncLogUndoStep[]
  redo: readonly StateSyncLogUndoStep[]
}

const managers = new WeakMap<object, StateSyncLogUndoManager>()

/** What a scope that must be synchronous gives back: it throws if `fn` gave a thenable. */
function synchronous<R>(result: R, scope: string): R {
  if (
    result !== null &&
    (typeof result === "object" || typeof result === "function") &&
    typeof (result as { then?: unknown }).then === "function"
  ) {
    throw new TypeError(
      `the function given to ${scope} must be synchronous, it returned a thenable`
    )
  }
  return result
}

/**
 * The undo manager of a document: it records the edits of this instance of the document, in
 * this tab, and undoes them by key, with guards, whether they are decided or not.
 *
 * ```ts
 * const undo = createUndoManager(doc, { maxSteps: 100 })
 * const result = undo.undo()
 * if (result.kind === "nothing") {
 *   showMessage("nothing to undo")
 * }
 * ```
 *
 * One per document: a second one throws a `TypeError` until the first one is disposed.
 */
export function createUndoManager<State extends object, T = unknown>(
  doc: StateSyncLogDoc<State>,
  options: StateSyncLogUndoManagerOptions<T> = {}
): StateSyncLogUndoManager {
  if (managers.has(doc)) throw new TypeError("the document has an undo manager already")
  const { maxSteps } = options
  if (maxSteps !== undefined && maxSteps !== Number.POSITIVE_INFINITY && !isCount(maxSteps)) {
    throw new TypeError("maxSteps must be a whole number, 0 or more, or Infinity")
  }
  const manager = new UndoManager<State, T>(doc, options)
  managers.set(doc, manager)
  return manager
}

/**
 * Runs `fn`, synchronous, without recording what it emits in the undo manager of `doc`, if it
 * has one (plainly if not), and gives what it returns.
 */
export function withoutUndo<State extends object, R>(
  doc: StateSyncLogDoc<State>,
  fn: () => StateSyncLogSynchronous<R>
): R {
  const manager = managers.get(doc)
  if (manager !== undefined) return manager.withoutUndo(fn)
  return synchronous<R>(fn(), "withoutUndo")
}

class UndoManager<State extends object, T> implements StateSyncLogUndoManager {
  private readonly internals: DocInternals<State>
  private readonly unobserve: () => void
  private readonly unsubscribeDoc: () => void
  private readonly unsubscribeStatus: () => void
  private readonly maxSteps: number
  private readonly undoSteps: Step<T>[] = []
  private readonly redoSteps: Step<T>[] = []
  /** The document's read-only permission, as last heard. */
  private readOnly: boolean
  /**
   * The order up to which each stack was emptied: a step made up to it that was off its stack
   * then (inverted by an undo or a redo that may still fail) does not go back.
   */
  private readonly clearedUpTo = new Map<Step<T>[], number>()
  /** The undecided txs of the steps, by id. */
  private readonly tracked = new Map<StateSyncLogTxId, { tx: Tracked; step: Step<T> }>()
  /** Inverses not fixed yet, by tx id. */
  private readonly pending = new Map<StateSyncLogTxId, Step<T>>()
  /**
   * The edits whose txs changed nothing so far: on no stack, each goes on it, by its order, once
   * one of its txs has an effect where it is placed. Dropped if none has once decided.
   */
  private readonly waiting = new Set<Step<T>>()
  private readonly listeners = new Set<() => void>()
  private readonly failureListeners = new Set<(failure: StateSyncLogUndoFailure) => void>()
  private order = 0
  /** The order of the newest step made for the undo stack: an edit or a redo. */
  private newest = 0
  /** Changes with the stacks. */
  private version = 0
  private suppressed = 0
  private group: Group<T> | null = null
  /** The last step recorded, until its `after` is saved. */
  private open: Step<T> | null = null
  /** Disposed of: it only waits for its pending inverses, to fix them. */
  private disposed = false
  /** Its subscribers are to be told once the input the document handles returns. */
  private notifying = false
  /** `settlePending` is to run once the input the document handles returns. */
  private settling = false
  private readonly cache: { undo: CanCache; redo: CanCache } = {
    undo: { state: null, version: -1, found: null },
    redo: { state: null, version: -1, found: null },
  }
  private stacks: StackViews | null = null

  constructor(
    private readonly doc: StateSyncLogDoc<State>,
    private readonly options: StateSyncLogUndoManagerOptions<T>
  ) {
    this.internals = docInternals<State>(doc)
    this.maxSteps = options.maxSteps ?? Number.POSITIVE_INFINITY
    this.unobserve = this.internals.observe(this.observer())
    this.unsubscribeDoc = doc.subscribe(() => this.notifySoon())
    this.readOnly = doc.getStatus().readOnly
    this.unsubscribeStatus = doc.subscribeStatus(({ readOnly }) => {
      if (readOnly === this.readOnly) return
      this.readOnly = readOnly
      this.notifySoon()
    })
  }

  // --- what the document tells ---

  private observer(): TxObserver<State> {
    return {
      tracks: (txId) => this.tracked.has(txId),
      emitted: (txId, ops, before) => this.onEmitted(txId, ops, before),
      placed: (txId, ops, before) => {
        const found = this.tracked.get(txId)
        if (found === undefined) return
        found.tx.ops = ops
        found.tx.before = before
        this.noteEffect(found.step, found.tx)
        this.changed()
      },
      decided: (txId, decision) => this.onDecided(txId, decision),
      ended: () => this.clearAll(),
    }
  }

  private onEmitted(id: StateSyncLogTxId, ops: readonly StateSyncLogOp[], before: State): void {
    if (this.suppressed > 0 || this.disposed) return
    const tx: Tracked = { id, ops, before, decided: false, emitted: this.order }
    const { group } = this
    let step = group?.step
    // a group adds to its step while it grows: once it was undone, or another step for the undo
    // stack was made after it (on the stack or waiting for an effect), what the group emits is a
    // step of its own
    if (step?.growing && step.order < this.newest) this.stopGrowing(step)
    if (!step?.growing) {
      this.closeOpen()
      step = new Step<T>("edit", ++this.order, null)
      this.newest = step.order
      step.savedBefore = this.save()
      this.waiting.add(step)
      if (group) {
        group.step = step
        step.growing = true
      }
    }
    step.addTx(tx)
    this.tracked.set(id, { tx, step })
    this.open = step
    this.saveAfterSoon(step)
    // an edit that changes nothing is no step, and leaves the redo stack as it is
    this.noteEffect(step, tx)
    this.changed()
  }

  /**
   * The facts of `tx`, an edit's, changed: the first time it has an effect where it is placed,
   * it is a new edit, made when it was emitted: the redo steps made before it are dropped, as
   * they would have been had it had its effect then (even if its step was dropped since), and a
   * step waiting for an effect goes on its stack, by its order.
   */
  private noteEffect(step: Step<T>, tx: Tracked): void {
    if (step.kind !== "edit" || tx.effect || !hasEffect(tx)) return
    tx.effect = true
    if (this.waiting.delete(step)) this.put(step)
    this.dropAll(this.redoSteps, tx.emitted)
  }

  private registerInverse(inverse: Step<T>, decided: boolean, tx: Tracked): void {
    const of = inverse.reverts!
    if (inverse.kind === "redo") this.newest = inverse.order
    inverse.addTx(tx)
    this.tracked.set(tx.id, { tx, step: inverse })
    if (!decided) this.pending.set(tx.id, inverse)
    this.unstack(of)
    // undone, a group's step gets no more txs
    this.stopGrowing(of)
    inverse.savedBefore = of.savedAfter
    inverse.savedAfter = of.savedBefore
    this.put(inverse)
    this.changed()
    // attachedState is restored by `invert`, once the document has published the inverse's view
  }

  private onDecided(txId: StateSyncLogTxId, decision: ObservedDecision<State>): void {
    const found = this.tracked.get(txId)
    if (found === undefined) return
    this.tracked.delete(txId)
    // it left the outbox: there is nothing to fix (another session sent it)
    this.pending.delete(txId)
    const { tx, step } = found
    if (decision.state === "accepted") {
      tx.decided = true
      tx.before = decision.before
      tx.ops = decision.ops
      this.noteEffect(step, tx)
    } else if (decision.state === "unknown") {
      // it may be in the document or not: the step can be neither undone nor put back
      this.dropWhole(step)
    } else {
      step.removeTx(tx)
      if (step.txs.length === 0) {
        if (step.kind === "edit") this.drop(step)
        else this.inverseFailed(step, "rejected")
      }
    }
    // an accepted one's undo is worked out for the state now, not strict: that may change
    // canUndo even if the view does not
    this.changed()
    this.compact(step)
    this.settlePending()
  }

  /**
   * A step decided as a whole, that no group adds to any more, keeps only the plan of its undo
   * (worked out for the state it will be for), not the states its txs were applied on; and it
   * can no longer fail, so it lets go of what it inverts.
   */
  private compact(step: Step<T>): void {
    if (step.growing || !step.allDecided) return
    // a dropped edit is never undone: it needs no plan
    const unused = step.kind === "edit" && step.dead
    for (const tx of step.txs) {
      if (tx.plan !== undefined) continue
      tx.plan =
        tx.before === null || unused ? null : planUndo({ before: tx.before, ops: tx.ops }, false)
      tx.before = null
    }
    if (step.kind === "edit") {
      // decided, it changed nothing: there is nothing to undo, and what undoes it fails
      if (!step.dead && !step.txs.some(hasEffect)) {
        this.drop(step)
        this.changed()
      }
    } else if (!step.txs.some(hasEffect)) {
      // an undo or a redo that changed nothing, even one dropped from its stack: what it
      // inverts goes back (told once)
      this.inverseFailed(step, "conflict")
    }
    step.reverts = null
  }

  /** A group's step gets no more txs: it is compacted once decided. */
  private stopGrowing(step: Step<T>): void {
    if (!step.growing) return
    step.growing = false
    this.compact(step)
  }

  /**
   * The inverses whose originals are all decided now get their final ops, worked out where they
   * are placed next. One whose original failed, or was dropped (as one decided with no effect
   * is, by `compact`), is fixed with none and fails, and so on through what inverts it in turn.
   */
  private settlePending(): void {
    let again = true
    while (again) {
      again = false
      for (const [id, inverse] of this.pending) {
        const of = inverse.reverts!
        if (!of.dead && !of.allDecided) continue
        this.pending.delete(id)
        if (of.dead) {
          this.internals.fix(id, () => [])
          this.inverseFailed(inverse, "originalFailed")
          again = true
        } else {
          this.internals.fix(id, (base) => this.inverseOpsOf(of, base))
        }
      }
    }
    this.stopIfDrained()
  }

  // --- undo and redo ---

  get canUndo(): boolean {
    return !this.isReadOnly() && this.can(this.undoSteps, this.cache.undo)
  }

  get canRedo(): boolean {
    return !this.isReadOnly() && this.can(this.redoSteps, this.cache.redo)
  }

  get undoStack(): readonly StateSyncLogUndoStep[] {
    return this.snapshot().undo
  }

  get redoStack(): readonly StateSyncLogUndoStep[] {
    return this.snapshot().redo
  }

  readonly undo = (): StateSyncLogUndoResult => {
    return this.apply(this.undoSteps, this.cache.undo)
  }

  readonly redo = (): StateSyncLogUndoResult => {
    return this.apply(this.redoSteps, this.cache.redo)
  }

  private isReadOnly(): boolean {
    return this.doc.getStatus().readOnly
  }

  private apply(stack: Step<T>[], cache: CanCache): StateSyncLogUndoResult {
    // a read-only document can emit nothing: the stacks stay as they are
    if (this.isReadOnly()) return { kind: "nothing", skipped: [] }
    this.closeOpen()
    // what `canUndo` (or `canRedo`) found on this view and these stacks: the steps above the one
    // it found do not apply, and its ops are those (if the validator refuses them, the steps
    // under it are looked at)
    const cached = this.cached(cache) ? cache.found : undefined
    // used once: what is applied changes the stacks
    cache.found = null
    cache.version = -1
    const from = cached === undefined ? stack.length - 1 : (cached?.at ?? -1)
    const skipped: StateSyncLogUndoSkipped[] = []
    for (let i = stack.length - 1; i > from; i--) {
      skipped.push({ step: stack[i].snapshot(), reason: "inapplicable" })
    }
    for (let i = from; i >= 0; i--) {
      const step = stack[i]
      const tx = this.invert(step, i === cached?.at ? cached : undefined)
      if (typeof tx === "string") {
        skipped.push({ step: step.snapshot(), reason: tx })
        continue
      }
      return { kind: "applied", step: step.snapshot(), skipped, tx }
    }
    return { kind: "nothing", skipped }
  }

  /** Whether `cache` is for the view and the stacks as they are. */
  private cached(cache: CanCache): boolean {
    return cache.state === this.doc.getState() && cache.version === this.version
  }

  /**
   * Emits the inverse of a step, if it can be applied now (with `known`, its ops for now); if
   * not, why.
   */
  private invert(
    step: Step<T>,
    known?: { ops: StateSyncLogOp[]; decided: boolean }
  ): StateSyncLogTx | SkipReason {
    const now = known ?? this.opsNow(step, this.doc.getState())
    if (now === null) return "inapplicable"
    const { ops, decided } = now
    const inverse = new Step<T>(step.kind === "undo" ? "redo" : "undo", ++this.order, step)
    let tx: StateSyncLogTx
    try {
      tx = this.internals.emit(ops, {
        revisable: decided
          ? undefined
          : {
              revise: () => this.inverseOpsOf(step) ?? [],
              failed: (reason) => {
                // fixed with no ops: it waits no more, and what inverts it fails with it
                const id = inverse.txs[0]?.id
                if (id !== undefined) this.pending.delete(id)
                this.inverseFailed(inverse, reason)
                this.settleSoon()
              },
            },
        // registered before the document tells its listeners, which may emit
        recorded: (id, txOps, before) => {
          this.registerInverse(inverse, decided, {
            id,
            ops: txOps,
            before,
            decided: false,
            emitted: inverse.order,
          })
        },
      })
    } catch (error) {
      if (isStateSyncLogError(error, "validation", "opError", "tooLarge")) {
        return error.code as SkipReason
      }
      throw error
    }
    const { attachedState } = this.options
    const saved = step.savedBefore
    if (attachedState && saved !== NOTHING_SAVED) {
      // what it edits is not recorded: as a step of its own it would empty the redo stack
      this.withoutUndo(() => callSafely(() => attachedState.restore(saved)))
    }
    return tx
  }

  /**
   * The inverse ops of a step that apply now on `state` (their guards pass) and change it, and
   * whether its txs are all decided (they are worked out for `state` then). Null if there are
   * none.
   */
  private opsNow(step: Step<T>, state: object): { ops: StateSyncLogOp[]; decided: boolean } | null {
    const decided = step.allDecided
    const ops = this.inverseOpsOf(step, decided ? state : undefined)
    return ops !== null && this.changesView(ops) ? { ops, decided } : null
  }

  /**
   * The ops that invert a step, on the facts known now; with `now`, the state they are for
   * (the step is decided), or strict without it (see `undoOpsOf`). Null if they cannot be
   * applied there.
   */
  private inverseOpsOf(step: Step<T>, now?: object): StateSyncLogOp[] | null {
    const strict = now === undefined
    const plans = step.txs.map((tx): UndoPlan => {
      if (tx.plan === undefined) {
        return tx.before === null ? null : planUndo({ before: tx.before, ops: tx.ops }, strict)
      }
      // a step has plans once it is decided, and a decided step is undone for a state
      if (strict) failure("a decided step was undone in strict mode")
      return tx.plan
    })
    const ops = undoOpsOf(plans, now)
    if (ops === null || !strict || step.kind !== "undo" || ops.length === 0) return ops
    // a redo made before the undo it inverts is decided keeps what the edit expected first
    const first = step.edit?.txs.find(applies)
    return first === undefined ? ops : [...ownExpectsOf(first.ops), ...ops]
  }

  /** Whether the ops apply on the view (their guards pass) and change it: validation is not run. */
  private changesView(ops: readonly StateSyncLogOp[]): boolean {
    if (ops.length === 0) return false
    const state = this.doc.getState()
    const left = tryApplyOps(state, ops)
    return left !== null && left !== state
  }

  private can(stack: Step<T>[], cache: CanCache): boolean {
    if (this.cached(cache)) return cache.found !== null
    const state = this.doc.getState()
    let found: CanCache["found"] = null
    for (let i = stack.length - 1; i >= 0 && found === null; i--) {
      const now = this.opsNow(stack[i], state)
      if (now !== null) found = { at: i, ...now }
    }
    cache.state = state
    cache.version = this.version
    cache.found = found
    return found !== null
  }

  /**
   * An undo or a redo that turned out to have no effect: the step it inverted goes back to its
   * stack, if it is still there to go back.
   */
  private inverseFailed(inverse: Step<T>, reason: StateSyncLogUndoFailure["reason"]): void {
    // it failed already (it was fixed with no ops, and what it inverts failed too): told once
    if (inverse.failed) return
    inverse.failed = true
    this.drop(inverse)
    const step = inverse.reverts
    if (step === null) return
    let restored = false
    const stack = this.stackOf(step)
    const cleared = step.order <= (this.clearedUpTo.get(stack) ?? 0)
    if (!step.dead && !cleared && !step.stacked && !this.disposed) {
      this.put(step)
      // maxSteps may have pushed it out at once
      restored = step.stacked
    }
    this.changed()
    if (this.disposed) return
    const failure: StateSyncLogUndoFailure = {
      step: step.snapshot(),
      direction: inverse.kind === "undo" ? "undo" : "redo",
      reason,
      restored,
    }
    // told once the input the document handles has returned, with its view published: what
    // they read and edit is what the document shows. What fails with it is told first
    this.internals.afterInput(() => {
      this.settleNow()
      if (this.disposed) return
      for (const listener of [...this.failureListeners]) callSafely(listener, failure)
    })
  }

  /** `settlePending` once the input the document handles has returned (not inside `place`). */
  private settleSoon(): void {
    if (this.settling) return
    this.settling = true
    this.internals.afterInput(() => this.settleNow())
  }

  /** Runs a `settlePending` that waits, if one does. */
  private settleNow(): void {
    if (!this.settling) return
    this.settling = false
    this.settlePending()
  }

  // --- recording ---

  readonly withoutUndo = <R>(fn: () => StateSyncLogSynchronous<R>): R => {
    this.suppressed++
    let result: R
    try {
      result = fn()
    } finally {
      this.suppressed--
    }
    return synchronous(result, "withoutUndo")
  }

  readonly withGroup = <R>(fn: () => StateSyncLogSynchronous<R>): R => {
    if (this.group !== null) return synchronous<R>(fn(), "withGroup")
    const group = this.createGroup()
    try {
      return group.run(fn)
    } finally {
      group.end()
    }
  }

  readonly createGroup = (): StateSyncLogUndoGroup => {
    const group: Group<T> = { step: null, ended: false }
    return {
      run: <R>(fn: () => StateSyncLogSynchronous<R>): R => {
        if (group.ended) throw new TypeError("the undo group has ended")
        if (this.group !== null) return synchronous<R>(fn(), "run")
        this.group = group
        let result: R
        try {
          result = fn()
        } finally {
          this.group = null
        }
        return synchronous(result, "run")
      },
      end: () => {
        if (group.ended) return
        group.ended = true
        const { step } = group
        if (step === null || step.dead || this.disposed) return
        // what the group leaves is saved as it ends
        if (this.open === step) this.open = null
        step.savedAfter = this.save()
        this.stopGrowing(step)
      },
    }
  }

  readonly clearUndoStack = (): void => {
    this.dropAll(this.undoSteps)
    this.changed()
  }

  readonly clearRedoStack = (): void => {
    this.dropAll(this.redoSteps)
    this.changed()
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    return subscribeTo(this.listeners, listener)
  }

  readonly subscribeFailure = (
    listener: (failure: StateSyncLogUndoFailure) => void
  ): (() => void) => {
    return subscribeTo(this.failureListeners, listener)
  }

  readonly dispose = (): void => {
    if (this.disposed) return
    this.disposed = true
    if (managers.get(this.doc) === this) managers.delete(this.doc)
    this.unsubscribeDoc()
    this.unsubscribeStatus()
    this.listeners.clear()
    this.failureListeners.clear()
    this.dropStacks()
    this.version++
    // what the inverses that wait need is kept until they are fixed, as if it had not been
    // disposed of: fixing them now, with the ops of the moment, could undo an edit of somebody
    // else that the log orders before what they invert
    const needed = new Set<Step<T>>()
    for (const inverse of this.pending.values()) {
      needed.add(inverse.reverts!)
      needed.add(inverse)
    }
    for (const [id, { step }] of this.tracked) if (!needed.has(step)) this.tracked.delete(id)
    this.stopIfDrained()
  }

  /** Disposed of, and no inverse waits any more: it stops hearing the document. */
  private stopIfDrained(): void {
    // it may run again after the observer stopped: what it does is done once
    if (!this.disposed || this.pending.size > 0) return
    this.tracked.clear()
    this.unobserve()
  }

  // --- the stacks ---

  /** What `attachedState.save` gives, or nothing if there is none or it throws. */
  private save(): Saved<T> {
    const { attachedState } = this.options
    if (!attachedState) return NOTHING_SAVED
    let saved: Saved<T> = NOTHING_SAVED
    callSafely(() => {
      saved = attachedState.save()
    })
    return saved
  }

  /**
   * The `after` of a step is saved once the code that made its tx has returned (it may still
   * set the selection), unless something saves it before.
   */
  private saveAfterSoon(step: Step<T>): void {
    if (!this.options.attachedState) return
    queueMicrotask(() => {
      if (this.open === step) this.closeOpen()
    })
  }

  private closeOpen(): void {
    const { open } = this
    if (open === null) return
    this.open = null
    if (!open.dead) open.savedAfter = this.save()
  }

  /** The stack a step goes on: an undo on the redo stack, an edit or a redo on the undo stack. */
  private stackOf(step: Step<T>): Step<T>[] {
    return step.kind === "undo" ? this.redoSteps : this.undoSteps
  }

  /** Puts a step on its stack where its order says (on top, for a new one). */
  private put(step: Step<T>): void {
    const stack = this.stackOf(step)
    let at = stack.length
    while (at > 0 && stack[at - 1].order > step.order) at--
    stack.splice(at, 0, step)
    step.stacked = true
    // a group's step under another one gets no more txs
    if (at > 0) this.stopGrowing(stack[at - 1])
    if (at < stack.length - 1) this.stopGrowing(step)
    while (stack.length > this.maxSteps) this.drop(stack[0])
  }

  private unstack(step: Step<T>): void {
    if (!step.stacked) return
    const stack = this.stackOf(step)
    const at = stack.indexOf(step)
    if (at !== -1) stack.splice(at, 1)
    step.stacked = false
  }

  private drop(step: Step<T>): void {
    this.unstack(step)
    this.waiting.delete(step)
    step.dead = true
    step.growing = false
    if (this.open === step) this.open = null
  }

  /**
   * A step with a tx of unknown fate: none of it is kept, nor is the step it inverts put back.
   * What inverts it fails with it (`settlePending`).
   */
  private dropWhole(step: Step<T>): void {
    for (const { id } of step.txs) {
      this.tracked.delete(id)
      this.pending.delete(id)
    }
    this.drop(step)
  }

  /**
   * Empties a stack of its steps made up to the order `upTo` (all by default), and lets no such
   * step that would go back to it come back: those inverted by undos or redos that may still
   * fail.
   */
  private dropAll(stack: Step<T>[], upTo = Number.POSITIVE_INFINITY): void {
    // a stack is sorted by order
    let count = 0
    while (count < stack.length && stack[count].order <= upTo) count++
    for (const step of stack.splice(0, count)) {
      step.stacked = false
      this.drop(step)
    }
    // what an undo or a redo that can still fail inverts does not go back either
    const cleared = Math.min(upTo, this.order)
    if (cleared > (this.clearedUpTo.get(stack) ?? 0)) this.clearedUpTo.set(stack, cleared)
    // an edit that has had no effect yet would go on the emptied stack
    if (stack === this.undoSteps) {
      for (const step of this.waiting) if (step.order <= upTo) this.drop(step)
    }
  }

  private dropStacks(): void {
    this.dropAll(this.undoSteps)
    this.dropAll(this.redoSteps)
    this.open = null
    this.group = null
  }

  private clearAll(): void {
    this.dropStacks()
    this.tracked.clear()
    this.pending.clear()
    this.changed()
  }

  /** The stacks as the application sees them: made again only when they change. */
  private snapshot(): StackViews {
    if (this.stacks?.version !== this.version) {
      const view = (stack: Step<T>[]) => Object.freeze(stack.map((step) => step.snapshot()))
      this.stacks = {
        version: this.version,
        undo: view(this.undoSteps),
        redo: view(this.redoSteps),
      }
    }
    return this.stacks
  }

  private changed(): void {
    this.version++
    this.notifySoon()
  }

  /**
   * Its subscribers are told once the input the document handles has returned: by then the
   * view is published and this manager has heard all the input did (a tx decided in a batch of
   * the log, its view), so what they read agrees. Several changes are told once.
   */
  private notifySoon(): void {
    if (this.notifying) return
    this.notifying = true
    this.internals.afterInput(() => {
      this.notifying = false
      this.settleNow()
      for (const listener of [...this.listeners]) callSafely(listener)
    })
  }
}
