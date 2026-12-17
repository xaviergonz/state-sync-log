import type { StateSyncLogError } from "../contracts/error"
import type { StateSyncLogOp } from "../ops/ops"
import { originOf, plainOf } from "../ops/wideObject"
import {
  adaptiveTracking,
  entryFor,
  type Memo,
  type MemoEntry,
  runMemo,
  touchOfTx,
  validatingTx,
} from "./memo"
import { trackReads } from "./reads"
import type { StateSyncLogValidate } from "./validate"

/**
 * A validator as a document runs it. `ops` are the ones that turn `previous` into `candidate`,
 * when known. It returns the rejection, and throws what is not one.
 */
type TrackedValidator<State> = (
  candidate: State,
  previous: State,
  ops: readonly StateSyncLogOp[] | undefined,
  /**
   * The tx is only being asked about: its outcome is not kept, and it does not count as one of
   * the txs the validator has seen.
   */
  probe?: boolean
) => StateSyncLogError | null

/**
 * Runs a validator as the outermost memoized function: noting what it reads of the state (while
 * that pays: see `adaptiveTracking`), and running it again only when a tx changes something it
 * read itself, or the outcome of a memoized function it called.
 *
 * A validator that asks for the previous state decides about the change, not about the state:
 * it runs for every tx.
 */
function trackValidator<State extends object>(
  validate: StateSyncLogValidate<State>
): TrackedValidator<State> {
  // per state, and shared by the states the validator did not have to run for
  const entries = new WeakMap<object, MemoEntry>()
  // The last one: where the memoized functions look when the state before is not known.
  let last: MemoEntry | undefined
  // of the run that is going on
  let previousState: State | undefined
  let usedPrevious = false
  let clock = 0
  // The entries of a validator that asked for the previous state: each holds for that pair of
  // states only.
  const ofTheChange = new WeakSet<MemoEntry>()

  const memo: Memo = {
    adaptive: adaptiveTracking(),
    run: (args, earlier, from) => {
      const previous = previousState as State
      const entry = runMemo(
        memo,
        ([state], run) =>
          validate(state as State, {
            get previous() {
              usedPrevious = true
              // through the same proxies: `===` with what comes from the candidate still works
              return run.scope ? trackReads(previous, undefined, run.scope).view : plainOf(previous)
            },
          }),
        args,
        earlier,
        from?.args,
        memo.adaptive.nextRunIsTracked(from)
      )
      if (!usedPrevious) return entry
      const ofThePair = { ...entry, reads: null }
      ofTheChange.add(ofThePair)
      return ofThePair
    },
  }

  return (candidate, previous, ops, probe = false) => {
    const known = entries.get(originOf(candidate))
    if (known !== undefined && !ofTheChange.has(known)) return known.rejection

    // A state that was given back as plain JSON is known by what it was made from (a batch
    // works with wide objects): what was worked out for that holds for it, and it is where
    // the memoized functions find what they were called with.
    const before = entries.get(originOf(previous))
    const tx = ops && { candidate, previous: originOf(previous), ops, touch: undefined }
    const outerPrevious = previousState
    const outerUsedPrevious = usedPrevious
    previousState = previous
    usedPrevious = false
    try {
      return validatingTx(probe ? clock : ++clock, tx, () => {
        // What a rule that asked for the previous state said holds for that pair of states only:
        // it runs again, also for a tx that changed nothing (the candidate is then the very
        // object it was run with)
        const entry =
          before === undefined
            ? memo.run([candidate], last?.calls ?? null, undefined)
            : ofTheChange.has(before)
              ? memo.run([candidate], before.calls, before)
              : (entryFor(before, [candidate], tx && [touchOfTx(tx)], true) as MemoEntry)
        if (!probe) {
          entries.set(originOf(candidate), entry)
          last = entry
        }
        return entry.rejection
      })
    } finally {
      previousState = outerPrevious
      usedPrevious = outerUsedPrevious
    }
  }
}

const trackedValidators = new WeakMap<object, TrackedValidator<object>>()

/** The validator of a document, run with tracking. */
export function trackedValidatorOf<State>(
  validate: StateSyncLogValidate<State>
): TrackedValidator<State> {
  let tracked = trackedValidators.get(validate)
  if (tracked === undefined) {
    tracked = trackValidator(validate as StateSyncLogValidate<object>)
    trackedValidators.set(validate, tracked)
  }
  return tracked as unknown as TrackedValidator<State>
}
