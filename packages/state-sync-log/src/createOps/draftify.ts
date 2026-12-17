/**
 * Create a draft from a base state.
 * Simplified from mutative - removed patches/freeze/mark support.
 */

import { createDraft, finalizeDraft } from "./draft"
import type { Finalities, StateSyncLogOp } from "./interface"
import { getProxyDraft, isDraftable } from "./utils"

/**
 * Create a draft and return a finalize function
 */
export function draftify<T extends object>(
  baseState: T,
  trackFinalize = true
): [T, () => [T, StateSyncLogOp[]]] {
  const finalities: Finalities = {
    draft: [],
    trackFinalize,
    revoke: [],
    handledSet: new WeakSet<object>(),
    draftsCache: new WeakMap(),
    ops: [],
    hasAliases: false,
    rootDraft: null,
    changes: null,
    keyBindings: 0,
  }

  if (!isDraftable(baseState)) {
    throw new TypeError(`createOps() only supports plain objects and arrays.`)
  }

  const draft = createDraft({
    original: baseState,
    parentDraft: null,
    finalities,
  })

  finalities.rootDraft = getProxyDraft(draft)

  return [draft, () => finalizeDraft(draft)]
}
