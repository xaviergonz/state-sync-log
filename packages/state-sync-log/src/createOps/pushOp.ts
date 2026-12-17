/**
 * Eager op generation - ops are pushed immediately when mutations happen.
 *
 * This module provides the pushOp function that records operations at mutation time,
 * rather than diffing at finalization time.
 *
 * When a draft exists at multiple positions (aliasing), ops are emitted for ALL positions
 * to ensure consistency when applied.
 */

import { failure } from "../contracts/error"
import type { ProxyDraft, StateSyncLogOp } from "./interface"
import { getAllPathsForDraft, getPath } from "./utils"

/** An operation before it is known where its target is. */
export type OpWithoutPath = StateSyncLogOp extends infer O
  ? O extends StateSyncLogOp
    ? Omit<O, "path">
    : never
  : never

/**
 * Every path at which `proxyDraft` currently lives in the draft tree.
 *
 * Throws if one of them names an item that `keyedList` handed out and that is not the first one
 * with its key.
 */
export function pathsOf(proxyDraft: ProxyDraft): StateSyncLogOp["path"][] {
  const { finalities } = proxyDraft
  const rootDraft = finalities.rootDraft
  if (!rootDraft) {
    failure("rootDraft is not set - cannot emit op")
  }
  // Fast path: nothing is at two places and the draft is where it was read from
  if (!finalities.hasAliases) {
    const path = getPath(proxyDraft)
    if (path !== null) return [path]
  }
  // Slow path: find every place the draft is at
  return getAllPathsForDraft(rootDraft, proxyDraft)
}

/**
 * Push an operation on a draft to the ops log, once per place the draft is at. Call it before
 * the draft changes: if looking for the places throws (see `pathsOf`), a recipe that catches
 * that and goes on keeps no change without its op. Values should already be cloned by the
 * caller to avoid aliasing issues.
 *
 * A draft is usually at one place, the one it was read from. A recipe can also put it at
 * several (`draft.a = draft.b`), move it somewhere else, or take it out of the state: then
 * the places are looked for, and a draft that is nowhere produces no operation.
 *
 * @param from In a list, the first position the op changes, if it leaves the ones before it as
 *   they are (a splice, a push); left out, the whole list.
 */
export function pushOp(proxyDraft: ProxyDraft, op: OpWithoutPath, from?: number): void {
  const paths = pathsOf(proxyDraft)
  noteChange(proxyDraft, from ?? ("key" in op && typeof op.key !== "object" ? op.key : undefined))
  for (const path of paths) {
    proxyDraft.finalities.ops.push({ ...op, path } as StateSyncLogOp)
  }
}

/**
 * Notes that a draft is about to change: `at` is the property it changes or, in a list, the
 * first position that changes (undefined: the whole list). `getPath` reads these to know that an
 * item `keyedList` handed out is still the first one with its key without looking through its
 * list again (see `isStillFirstWithKey`), so every change of a draft has to be noted, also one
 * that records no op (a draft that is nowhere, an edit merged into the op before it).
 *
 * The rule that keeps that true: change a draft only after `pushOp`, or call `noteChange` when
 * folding a change into an existing op.
 */
export function noteChange(proxyDraft: ProxyDraft, at: string | number | undefined): void {
  const { changes } = proxyDraft.finalities
  // null until `keyedList` hands out an item, which is looked for in its list then
  if (changes === null) return
  changes.drafts.push(proxyDraft)
  changes.at.push(at)
}
