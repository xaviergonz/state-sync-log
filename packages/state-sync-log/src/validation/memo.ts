import type { StateSyncLogError } from "../contracts/error"
import type { StateSyncLogOp } from "../ops/ops"
import { plainOf } from "../ops/wideObject"
import { isObject, isPlainObject } from "../utils/object"
import { type Reads, type TrackingScope, trackingOf, trackReads } from "./reads"
import { readsChanged } from "./readsChanged"
import { TOUCH_ALL, type Touch, touchOf } from "./touch"
import { checkNothingReturned, rejectionOf } from "./validate"

function runForRejection(fn: () => unknown): StateSyncLogError | null {
  try {
    checkNothingReturned(fn())
    return null
  } catch (error) {
    return rejectionOf(error)
  }
}

/** A tracked run costs several plain ones: it pays if its outcome then holds for this many txs. */
const TXS_WORTH_TRACKING = 8
const MAX_PLAIN_RUNS = 1024

/**
 * The count of txs of the validator that is running: how long an outcome held is measured in
 * them. Each validator has its own, since each sees its own txs.
 */
let txClock = 0

/**
 * Decides, run by run, whether a function is worth tracking. Noting what a function reads costs
 * several times what the function costs, so it pays when its outcome then holds for many txs. A
 * function that has to run again after only a few is run directly for a while, each time for
 * longer, and is tried again with tracking now and then.
 */
export function adaptiveTracking() {
  let plainRuns = 0
  let plainRunsLeft = 0
  return {
    /**
     * Whether the run that is about to happen should note what it reads. `from` is the entry it
     * comes to replace, if there is one.
     */
    nextRunIsTracked(from: MemoEntry | undefined): boolean {
      if (from?.tracked) {
        if (txClock - from.at < TXS_WORTH_TRACKING) {
          plainRuns = Math.min(plainRuns * 2 || 1, MAX_PLAIN_RUNS)
          plainRunsLeft = plainRuns
        } else {
          plainRuns = 0
        }
      }
      if (plainRunsLeft > 0) {
        plainRunsLeft--
        return false
      }
      return true
    },
  }
}

/**
 * The tx a document is validating right now. A memoized function called with the whole state
 * sees in its ops, at once, where the state changed.
 */
export type TxBeingValidated = {
  candidate: object
  previous: object
  ops: readonly StateSyncLogOp[]
  touch: Touch | undefined
}

let txBeingValidated: TxBeingValidated | undefined

/**
 * Runs `fn` as the validation of a tx by one validator: `clock` is the count of txs of that
 * validator, and `tx` the tx when its ops are known.
 */
export function validatingTx<R>(clock: number, tx: TxBeingValidated | undefined, fn: () => R): R {
  const outerClock = txClock
  const outerTx = txBeingValidated
  txClock = clock
  txBeingValidated = tx
  try {
    return fn()
  } finally {
    txBeingValidated = outerTx
    txClock = outerClock
  }
}

export const touchOfTx = (tx: TxBeingValidated): Touch => {
  tx.touch ??= touchOf(tx.previous, tx.ops)
  return tx.touch
}

/** Something that is run and whose outcome is kept: a memoized function, or a validator. */
export type Memo = {
  /**
   * Runs it. `from` is the entry this run comes to replace, and `earlier` the calls of that
   * one, where outcomes are taken from.
   */
  run: (
    args: readonly unknown[],
    earlier: MemoCalls | null,
    from: MemoEntry | undefined
  ) => MemoEntry
  adaptive: ReturnType<typeof adaptiveTracking>
}

/**
 * The outcome of one run. It holds the outcomes of the calls to memoized functions that the
 * run made: they live as long as it does.
 *
 * It is never changed. When the arguments change in something that was not read, the entry
 * for the new ones is another one that shares with it what is the same.
 */
export type MemoEntry = {
  memo: Memo
  /** The arguments, out of their proxies. */
  args: readonly unknown[]
  /**
   * What the run itself read of each argument (null for one that is not tracked: a primitive,
   * an object that is not of the state). What the calls it made read is not here, but in them.
   * Null when the run did not note what it read.
   */
  reads: readonly (Reads | null)[] | null
  rejection: StateSyncLogError | null
  calls: MemoCalls | null
  /** The tx it ran for. */
  at: number
  /** Whether that run noted what it read. */
  tracked: boolean
}

type CallIndex = Map<unknown, CallIndex | number>

/** The calls to memoized functions that one run made, in the order it made them. */
type MemoCalls = {
  entries: MemoEntry[]
  /** Where each call is, by its function and its arguments. Made when it is needed. */
  index: CallIndex | undefined
  /**
   * Calls that were given an object the run made (a list it filtered, say). They cannot be
   * run again on their own, since that object would have to be made again.
   */
  bound: Set<number> | null
}

/** A run that is going on. */
type MemoRun = MemoCalls & {
  /** The calls of the run this one comes after. */
  earlier: MemoCalls | null
  /** How far the calls of this run are from where they were in the one before. */
  shift: number
  /** The proxies of this run, when it notes what it reads. */
  scope: TrackingScope | undefined
}

/** The run that is going on. Without one (outside a document) nothing is remembered. */
let currentRun: MemoRun | undefined

/** Plain objects and arrays, which is what the state is made of, are what can be tracked. */
function isTrackable(value: unknown): value is object {
  return Array.isArray(value) || isPlainObject(value)
}

function sameArgs(a: readonly unknown[], b: readonly unknown[]): boolean {
  for (let i = 0; i < b.length; i++) if (!Object.is(a[i], b[i])) return false
  return true
}

/** How far from where a call was it is looked for before taking it for another one. */
const NEAR = 16

/** Whether the call at that point was that function with exactly these arguments. */
function madeAt(calls: MemoCalls, at: number, memo: Memo, args: readonly unknown[]): boolean {
  if (at < 0 || at >= calls.entries.length) return false
  const entry = calls.entries[at]
  return entry.memo === memo && sameArgs(entry.args, args)
}

function indexCall(index: CallIndex, entry: MemoEntry, at: number): void {
  let level = index
  let key: unknown = entry.memo
  for (const arg of entry.args) {
    let next = level.get(key)
    if (!(next instanceof Map)) {
      next = new Map()
      level.set(key, next)
    }
    level = next
    key = arg
  }
  level.set(key, at)
}

/** Where the call of that function with these arguments is, or -1. */
function callAt(calls: MemoCalls, memo: Memo, args: readonly unknown[]): number {
  let index = calls.index
  if (index === undefined) {
    index = new Map()
    for (let i = 0; i < calls.entries.length; i++) indexCall(index, calls.entries[i], i)
    calls.index = index
  }
  let found: CallIndex | number | undefined = index.get(memo)
  for (let i = 0; i < args.length && found instanceof Map; i++) {
    found = found.get(args[i])
  }
  // a map takes 0 and -0 for the same key
  return typeof found === "number" && sameArgs(calls.entries[found].args, args) ? found : -1
}

/** Whether whoever made the call would see the same: nothing, or the same rejection. */
function sameOutcome(a: StateSyncLogError | null, b: StateSyncLogError | null): boolean {
  return a === b || (a !== null && b !== null && a.message === b.message)
}

/**
 * Runs `fn` with these arguments as a run of `memo`: the calls to memoized functions it makes
 * are its own, and, if `tracked`, so is what it reads.
 */
export function runMemo(
  memo: Memo,
  fn: (args: readonly unknown[], run: MemoRun) => unknown,
  args: readonly unknown[],
  earlier: MemoCalls | null,
  before: readonly unknown[] | undefined,
  tracked: boolean
): MemoEntry {
  const run: MemoRun = {
    entries: [],
    // with no run before, the calls of this one are told apart as they are made
    index: earlier === null ? new Map() : undefined,
    bound: null,
    earlier,
    shift: 0,
    scope: tracked ? new Map() : undefined,
  }
  let reads: (Reads | null)[] | null = null
  let views = args
  if (run.scope !== undefined) {
    const scope = run.scope
    reads = []
    views = args.map((arg, i) => {
      // a primitive, or an object that is not of the state, is told apart by what it is
      if (!isTrackable(arg)) {
        reads?.push(null)
        return arg
      }
      const view = trackReads(arg, before?.[i], scope)
      reads?.push(view.reads)
      return view.view
    })
  } else {
    // read as they are: plain, which a function that reads all of them reads fastest
    views = args.map((arg) => plainOf(arg))
  }
  const outer = currentRun
  currentRun = run
  let rejection: StateSyncLogError | null
  try {
    rejection = runForRejection(() => fn(views, run))
  } finally {
    currentRun = outer
  }
  const calls =
    run.entries.length === 0 ? null : { entries: run.entries, index: run.index, bound: run.bound }
  return { memo, args, reads, rejection, calls, at: txClock, tracked }
}

/**
 * The entry of the same run with other arguments, which are what the ones of `entry` became
 * (`touches` says where each may be different, when that is known).
 *
 * - If something the run itself read is different, it is run again.
 * - If not, it would do what it did: make the same calls. The ones whose arguments are
 *   different are looked at the same way, and only if the outcome of one of them is another
 *   does this one have to run.
 *
 * So a change deep in the state runs the function that read it, and nothing above it.
 *
 * Without `mayRun`, undefined is returned where it would have to run.
 */
export function entryFor(
  entry: MemoEntry,
  args: readonly unknown[],
  touches: readonly (Touch | undefined)[] | undefined,
  mayRun: boolean
): MemoEntry | undefined {
  const { memo, reads } = entry
  const before = entry.args
  if (sameArgs(before, args)) return entry
  if (reads === null) return mayRun ? memo.run(args, entry.calls, entry) : undefined

  // The calls that were given something that is now another object, with their new arguments.
  let changed: Map<number, { args: unknown[]; touches: (Touch | undefined)[] }> | undefined
  const onCall = (at: number, argument: number, next: unknown, touch: Touch): void => {
    changed ??= new Map()
    let call = changed.get(at)
    if (call === undefined) {
      call = { args: (entry.calls as MemoCalls).entries[at].args.slice(), touches: [] }
      changed.set(at, call)
    }
    call.args[argument] = next
    call.touches[argument] = touch
  }
  for (let i = 0; i < args.length; i++) {
    if (Object.is(before[i], args[i])) continue
    const read = reads[i]
    if (
      read === null ||
      readsChanged(read, before[i], args[i], touches?.[i] ?? TOUCH_ALL, onCall)
    ) {
      return mayRun ? memo.run(args, entry.calls, entry) : undefined
    }
  }

  let calls = entry.calls
  if (changed !== undefined && calls !== null) {
    const entries = calls.entries.slice()
    const { bound } = calls
    calls = { entries, index: undefined, bound }
    for (const [at, call] of changed) {
      const was = entries[at]
      const now = entryFor(was, call.args, call.touches, bound === null || !bound.has(at))
      // It has to run to make that call again, or to see what the call says now. What was
      // found on the way is not lost: the run takes it from these calls.
      if (now === undefined || !sameOutcome(was.rejection, now.rejection)) {
        if (now !== undefined) entries[at] = now
        return mayRun ? memo.run(args, calls, entry) : undefined
      }
      entries[at] = now
    }
  }
  return { memo, args, reads, rejection: entry.rejection, calls, at: entry.at, tracked: true }
}

/**
 * Looks up a matching or reusable outcome for `(memo, args)` in the current run (or the run it
 * replaces), reusing what `earlier` computed when reads did not change.
 */
function findEarlierEntry(
  run: MemoRun,
  memo: Memo,
  args: readonly unknown[],
  earlierArgs: readonly unknown[] | undefined,
  count: number,
  called: WeakSet<object>,
  position: number
): MemoEntry | undefined {
  const first = args[0]
  const { earlier } = run
  if (earlier === null) {
    // the same call, made before in this run
    const at = callAt(run, memo, args)
    if (at !== -1) return run.entries[at]
    if (isObject(first)) called.add(first)
    return undefined
  }

  // where it was, or near: calls were added before this one, or some are gone
  const at = position + run.shift
  let found = -1
  const there = earlier.entries[at]
  if (
    there !== undefined &&
    there.memo === memo &&
    // (most memoized functions take one argument)
    (count === 1 ? there.args[0] === first : sameArgs(there.args, args))
  ) {
    found = at
  } else {
    for (let by = 1; by <= NEAR && found === -1; by++) {
      if (madeAt(earlier, at + by, memo, args)) found = at + by
      else if (madeAt(earlier, at - by, memo, args)) found = at - by
    }
  }
  if (found !== -1) {
    run.shift = found - position
    return earlier.entries[found]
  }

  // the call that was made at this point: most often, for what this object was before
  let before: MemoEntry | undefined = earlier.entries[at]
  if (before !== undefined && before.memo !== memo) before = undefined
  // An object that was called with before is one that moved: then by the arguments.
  // (One that is new came in the place of another, and there is nothing to look for.)
  const moved = isObject(first)
    ? called.has(first) && before?.args[0] !== first
    : before === undefined || !Object.is(before.args[0], first)
  if (isObject(first)) called.add(first)

  if (earlier.index !== undefined || moved) {
    found = callAt(earlier, memo, args)
    if (found !== -1) {
      run.shift = found - position
      return earlier.entries[found]
    }
    if (earlierArgs !== undefined) {
      found = callAt(earlier, memo, earlierArgs)
      if (found !== -1) before = earlier.entries[found]
    }
  }
  if (before === undefined) return undefined

  // the state before the tx: its ops say where to look
  const tx = txBeingValidated
  const touches =
    tx !== undefined && tx.candidate === first && tx.previous === before.args[0]
      ? [touchOfTx(tx)]
      : undefined
  return entryFor(before, args, touches, true)
}

/**
 * Makes of `fn` a computed validation: it runs for its arguments, and runs again only if
 * something it read of them changed. Otherwise the outcome is the one it had: nothing if they
 * were valid, the same error thrown again if they were rejected.
 *
 * An outcome belongs to the run that made the call: the validator of a document, or another
 * memoized function.
 *
 * - While that run does not have to happen again, its calls are not made again either. A tx
 *   that changes something one of them read runs that one, and if it says what it said, nothing
 *   else: not the function that called it, nor the calls next to it.
 * - When that run does happen again, each call takes its outcome from the run before: the one
 *   of the same arguments, or of the ones that were in their place if they are the same in
 *   everything that was read.
 * - What no call asked for again is forgotten with the run that held it.
 *
 * The arguments are objects of the state, which are tracked, or anything else: a primitive is
 * compared by value, and an object that is not of the state by identity. Only the arguments
 * that `fn` declares count, so `list.forEach(memoized)` works.
 *
 * A function over the whole state is a rule that runs only when a tx touches what it reads.
 *
 * Outside a document there is no run to hold the outcomes, and `fn` just runs.
 */
export function memoValidation<T, Rest extends unknown[] = []>(
  fn: (value: T, ...rest: Rest) => void | undefined
): (value: T, ...rest: Rest) => void {
  // only what `fn` declares: `list.forEach(memoized)` also passes the index and the list
  const count = Math.max(fn.length, 1)
  const call = fn as (...args: unknown[]) => unknown
  // The objects it was called with. Only to tell one that moved from one that is new, without
  // making the index of the calls of a run for every tx that changes an object.
  const called = new WeakSet<object>()
  const memo: Memo = {
    adaptive: adaptiveTracking(),
    run: (args, earlier, from) =>
      runMemo(
        memo,
        (views) => call(...views),
        args,
        earlier,
        from?.args,
        memo.adaptive.nextRunIsTracked(from)
      ),
  }

  return (...given: unknown[]): void => {
    const run = currentRun
    if (run === undefined) {
      checkNothingReturned(call(...(given.length > count ? given.slice(0, count) : given)))
      return
    }

    // The arguments out of their proxies, and for the ones that came in a proxy of this run,
    // where its reads go and what was in its place before.
    const args = given
    args.length = count
    let nodes: (Reads | undefined)[] | undefined
    let earlierArgs: unknown[] | undefined
    let bound = false
    // a run that notes nothing gave no proxies
    if (run.scope !== undefined) {
      for (let i = 0; i < count; i++) {
        const arg = args[i]
        if (!isObject(arg)) continue
        const tracking = trackingOf(arg)
        if (tracking !== undefined && tracking.scope === run.scope) {
          nodes ??= []
          nodes[i] = tracking.reads
          args[i] = tracking.raw
          if (isObject(tracking.previous) && tracking.previous !== tracking.raw) {
            earlierArgs ??= args.slice()
            earlierArgs[i] = tracking.previous
          }
        } else {
          // an object the run made: only the run can make it again
          bound = true
        }
      }
    }
    const position = run.entries.length
    const entry =
      findEarlierEntry(run, memo, args, earlierArgs, count, called, position) ??
      memo.run(args, null, undefined)

    run.entries.push(entry)
    if (run.index !== undefined) indexCall(run.index, entry, position)
    if (bound) {
      run.bound ??= new Set()
      run.bound.add(position)
    }
    // what this call read is its own: the run only notes that it made it with these objects
    if (nodes !== undefined) {
      for (let i = 0; i < nodes.length; i++) {
        const node = nodes[i]
        if (node === undefined) continue
        node.calls ??= []
        node.calls.push(position, i)
      }
    }
    if (entry.rejection) throw entry.rejection
  }
}
