/**
 * createOps - Main API for generating operations from mutable-style mutations.
 *
 * Forked from mutative (https://github.com/unadlib/mutative)
 * MIT License
 */

import { current } from "./current"
import { draftify } from "./draftify"
import type { StateSyncLogCreateOpsResult, StateSyncLogDraft, StateSyncLogOp } from "./interface"
import { getProxyDraft, isDraft, isDraftable, revokeProxy } from "./utils"

function prepareState<T extends object>(base: T): T {
  const state = isDraft(base) ? current(base as StateSyncLogDraft<T>) : base
  if (!isDraftable(state)) {
    throw new TypeError(`createOps() only supports plain objects and arrays.`)
  }
  return state
}

/**
 * Create operations from mutable-style mutations.
 *
 * @param base - The base state (will not be mutated): a JSON value, made of plain objects,
 *   arrays without holes and JSON primitives
 * @param mutate - A function that mutates the draft
 * @returns An object containing the next state and the operations performed
 *
 * @example
 * ```ts
 * const state = { list: [{ text: 'Learn', done: false }] };
 *
 * const { nextState, ops } = createOps(state, (draft) => {
 *   draft.list[0].done = true;
 *   draft.list.push({ text: 'Practice', done: false });
 * });
 *
 * // ops contains the operations that were performed:
 * // [
 * //   { kind: 'set', path: ['list', 0], key: 'done', value: true },
 * //   { kind: 'splice', path: ['list'], index: 1, deleteCount: 0, inserts: [{ text: 'Practice', done: false }] }
 * // ]
 * ```
 */
export function createOps<T extends object>(
  base: T,
  mutate: (draft: StateSyncLogDraft<T>) => void | undefined
): StateSyncLogCreateOpsResult<T> {
  const [draft, finalize] = draftify(prepareState(base))
  try {
    checkReturned(mutate(draft as StateSyncLogDraft<T>), draft)
  } catch (error) {
    revokeProxy(getProxyDraft(draft))
    throw error
  }
  const [nextState, ops] = finalize()
  return { nextState, ops }
}

/**
 * What a recipe returns: nothing, or the draft it was given. Anything else would be a value it
 * meant as the next state, which no op says.
 */
function checkReturned(result: unknown, draft: unknown): void {
  if (result !== undefined && result !== draft) {
    throw new TypeError(
      "A recipe returns nothing: it changes the draft it is given (replace(draft, value) puts a whole new value)"
    )
  }
}

/**
 * The ops of a recipe, without the next state, which is not put together: what an edit, a check
 * and a migration need, since they apply the ops themselves. The ops are recorded as the recipe
 * writes, and what it returns is checked as `createOps` checks it.
 */
export function recordOps<T extends object>(
  base: T,
  mutate: (draft: StateSyncLogDraft<T>) => void | undefined
): StateSyncLogOp[] {
  const recording = startRecording(base)
  try {
    checkReturned(mutate(recording.draft), recording.draft)
  } finally {
    recording.finish()
  }
  return recording.ops
}

/**
 * A draft of `base` whose ops are recorded as it is written, for a recipe that is not one
 * function of that draft. `finish` has to be called, whatever happens: the draft is no good
 * after it, and `ops` are the ones written until then.
 */
export function startRecording<T extends object>(
  base: T
): { draft: StateSyncLogDraft<T>; ops: StateSyncLogOp[]; finish(): void } {
  const [draft] = draftify(prepareState(base), false)
  const proxyDraft = getProxyDraft(draft)!
  return {
    draft: draft as StateSyncLogDraft<T>,
    ops: proxyDraft.finalities.ops,
    finish: () => revokeProxy(proxyDraft),
  }
}
