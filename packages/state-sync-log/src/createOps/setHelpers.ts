/**
 * Helper functions for set-like array operations.
 * Uses eager op logging - ops are pushed immediately when mutations happen.
 */

import type { StateSyncLogJSONValue } from "../contracts/json"
import { deepEqual } from "../utils/deep"
import { deepClone } from "./clone"
import { decAliasCount } from "./draft"
import { pushOp } from "./pushOp"
import { ensureShallowCopy, getProxyDraft, latest, markChanged } from "./utils"

/** What `setList` returns: a list of the draft handled as a set. */
export type StateSyncLogSetList<T> = {
  /** Whether an equal value is in the list. */
  has(value: T): boolean
  /** Adds each value unless an equal one is there. Returns whether any was added. */
  add(...values: T[]): boolean
  /** Removes every item equal to any of the values. Returns whether there was any. */
  remove(...values: T[]): boolean
}

/**
 * Inside a recipe: handles a list as a set (`setList(draft.tags)`), so that the operations say
 * "this value is in the list" or "is not" instead of naming positions. Applied later, on a list
 * that others have changed, adding a value that is already there and removing one that is gone
 * do nothing instead of duplicating or failing. Values are compared by content.
 *
 * @example
 * ```ts
 * update(() => {
 *   const tags = setList(draft(doc).tags)
 *   tags.add("urgent") // an `addToSet` operation
 *   tags.remove("old") // a `deleteFromSet` operation
 * })
 * ```
 */
export function setList<T extends StateSyncLogJSONValue>(draft: T[]): StateSyncLogSetList<T> {
  const found = getProxyDraft(draft)
  if (!found || !Array.isArray(draft)) {
    throw new TypeError("setList() can only be used on draft arrays")
  }
  const proxyDraft = found
  const equals = (value: T) => (item: T) => item === value || deepEqual(item, value)

  const has = (value: T) => (latest(proxyDraft) as T[]).some(equals(value))
  /** One operation per value, so that each one is decided by itself when the log orders it. */
  const each = (values: T[], one: (value: T) => boolean) => {
    let changed = false
    for (const value of values) changed = one(value) || changed
    return changed
  }

  return {
    has,
    add: (...values) => each(values, add),
    remove: (...values) => each(values, remove),
  }

  function add(value: T): boolean {
    if (has(value)) return false
    pushOp(proxyDraft, { kind: "addToSet", value: deepClone(value) as StateSyncLogJSONValue })
    ensureShallowCopy(proxyDraft)
    markChanged(proxyDraft)
    ;(proxyDraft.copy as T[]).push(deepClone(value))
    return true
  }

  function remove(value: T): boolean {
    if (!has(value)) return false
    pushOp(proxyDraft, {
      kind: "deleteFromSet",
      value: deepClone(value) as StateSyncLogJSONValue,
    })
    ensureShallowCopy(proxyDraft)
    markChanged(proxyDraft)
    const items = proxyDraft.copy as T[]
    const isEqual = equals(value)
    for (let i = items.length - 1; i >= 0; i--) {
      if (isEqual(items[i])) {
        decAliasCount(items[i])
        items.splice(i, 1)
      }
    }
    return true
  }
}
