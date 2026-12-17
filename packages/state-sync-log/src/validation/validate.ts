import { StateSyncLogError } from "../contracts/error"

/**
 * Decides whether a tx is valid: it returns if it is, and throws
 * `new StateSyncLogError("validation", message)` if it is not (`failValidation(message)` does
 * exactly that). Anything else it throws is a bug in the rules, not a decision.
 *
 * It must be deterministic and depend only on its arguments: every client holds the same two
 * for a given log entry.
 *
 * A document notes what the validator reads of `candidate`, and does not run it for a tx that
 * touches none of that. A validator that asks for `previous` (a rule about the change) runs
 * for every tx. What a tx did not touch keeps its identity
 * (`candidate.items[3] === previous.items[3]`).
 *
 * It returns `void | undefined`, not plain `void`, so that a function that answers true or false
 * does not compile.
 */
export type StateSyncLogValidate<State> = (
  candidate: State,
  context: { previous: State }
) => void | undefined

/**
 * Rejects the tx being validated: throws `new StateSyncLogError("validation", message)`. The
 * message reaches whoever made the edit (`update` throws it, `subscribeTxRejected` gets it).
 */
export function failValidation(message?: string): never {
  throw new StateSyncLogError("validation", message)
}

/** The rejection a validator threw, or null. Anything else it threw is thrown again. */
export function rejectionOf(error: unknown): StateSyncLogError | null {
  if (error instanceof StateSyncLogError && error.code === "validation") return error
  throw error
}

/** The reason of a rejection, if one was given. */
export function rejectionMessage(rejection: StateSyncLogError): string | undefined {
  return rejection.message === rejection.code ? undefined : rejection.message
}

/** Validators reject by throwing: one that returns something is one written the old way. */
export function checkNothingReturned(result: unknown): void {
  if (result !== undefined) {
    throw new TypeError(
      `a validator returned ${JSON.stringify(result)}: validators return nothing, and reject by throwing (failValidation)`
    )
  }
}
