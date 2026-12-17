/**
 * Utility functions for proxy drafts.
 * Adapted from mutative - removed Map/Set support, mark, deepFreeze.
 */

import { isKeyReferenceCheckOn, keyReferenceMismatch } from "../ops/keyReferenceCheck"
import { hasItemKey, indexOfItemKey, itemKeyField, type StateSyncLogItemKey } from "../ops/ops"
import { copyArray } from "../utils/copyArray"
import { CANONICAL_ARRAY_INDEX, isPlainObject } from "../utils/object"
import { PROXY_DRAFT } from "./constant"
import { DraftType, type Finalities, type ProxyDraft } from "./interface"

// ============================================================================
// Core Draft Utilities
// ============================================================================

/**
 * Get the latest value (copy if exists, otherwise original)
 */
export function latest<T>(proxyDraft: ProxyDraft<T>): T {
  return (proxyDraft.copy ?? proxyDraft.original) as T
}

/**
 * Check if the value is a draft
 */
export function isDraft(target: unknown): boolean {
  return !!getProxyDraft(target)
}

/**
 * Get the ProxyDraft from a draft value
 */
export function getProxyDraft<T = unknown>(value: unknown): ProxyDraft<T> | null {
  if (typeof value !== "object" || value === null) return null
  return (value as { [PROXY_DRAFT]?: ProxyDraft<T> })[PROXY_DRAFT] ?? null
}

/**
 * Get the actual value from a draft (copy or original)
 */
export function getValue<T extends object>(value: T): T {
  const proxyDraft = getProxyDraft<T>(value)
  return proxyDraft ? ((proxyDraft.copy ?? proxyDraft.original) as T) : value
}

/**
 * Check if a value is draftable (plain object or array)
 * We only support plain objects and arrays - no Map, Set, Date, etc.
 */
export function isDraftable(value: unknown): value is object {
  return Array.isArray(value) || isPlainObject(value)
}

/**
 * Get the draft type
 */
export function getType(target: unknown): DraftType {
  return Array.isArray(target) ? DraftType.Array : DraftType.Object
}

/**
 * Get a value by key
 */
export function get(target: object, key: PropertyKey): unknown {
  return (target as Record<PropertyKey, unknown>)[key]
}

/**
 * Set a value by key
 */
export function set(target: object, key: PropertyKey, value: unknown): void {
  ;(target as Record<PropertyKey, unknown>)[key] = value
}

/**
 * Check if a key exists (own property)
 */
export function has(target: object, key: PropertyKey): boolean {
  return Object.hasOwn(target, key)
}

/**
 * Peek at a value (through drafts)
 */
export function peek(target: object, key: PropertyKey): unknown {
  const state = getProxyDraft(target)
  const source = state ? latest(state) : target
  return (source as Record<PropertyKey, unknown>)[key]
}

/**
 * Revoke all proxies in a draft tree
 */
export function revokeProxy(proxyDraft: ProxyDraft | null): void {
  if (!proxyDraft) return
  while (proxyDraft.finalities.revoke.length > 0) {
    const revoke = proxyDraft.finalities.revoke.pop()!
    revoke()
  }
}

/**
 * How the paths name an item that `keyedList` handed out: by the key it has right now in
 * `field`, the key field of the list it is in.
 */
function itemKeyOf(target: ProxyDraft, field: string | undefined): StateSyncLogItemKey | undefined {
  if (field === undefined) return undefined
  const key = (latest(target) as Record<string, unknown>)[field]
  return typeof key === "string" || typeof key === "number" ? { [field]: key } : undefined
}

/**
 * The position of the first item with that key among the first `end` items of the list of a
 * draft, or -1: what `indexOfItemKey` gives for those items read through the list's proxy.
 *
 * The items are read as data. An item of the list as it is now is either a value (one the list
 * started with and nobody read, or one the recipe put in) or the proxy of a draft, and reading
 * a proxy costs many times more than reading the copy of its draft. Looking a draft up for an
 * item costs too, though, so it is done only when the list has drafts enough to be worth it:
 * with few of them (a long list where a few items were edited), each item is read as it is.
 * Either way the answer is the same.
 */
export function indexOfKeyIn(list: ProxyDraft, itemKey: StateSyncLogItemKey, end: number): number {
  const field = itemKeyField(itemKey)
  const key = itemKey[field]
  const items = latest(list) as unknown[]
  const original = list.original as unknown[]
  const { draftsCache } = list.finalities
  const lookUpDrafts = (list.itemDrafts ?? 0) * 16 > end
  let index = -1
  for (let i = 0; i < end; i++) {
    let item = items[i]
    if (lookUpDrafts && item !== original[i] && typeof item === "object" && item !== null) {
      const draft = draftsCache.get(item)
      if (draft !== undefined) item = latest(draft)
    }
    if (hasItemKey(item, field, key)) {
      index = i
      break
    }
  }
  if (isKeyReferenceCheckOn()) {
    // through the proxies of the drafts, which the scan does not read
    const reference = indexOfItemKey(items, itemKey)
    if (index !== (reference < end ? reference : -1)) {
      keyReferenceMismatch(`${JSON.stringify(itemKey)} was found at ${index} of the first ${end}`)
    }
  }
  return index
}

/**
 * A path names an item that `keyedList` handed out by its key, and a key reaches the first item
 * that has it: one that is not the first one with its key cannot be named. `index` is the place
 * of the item in `list`: it is the first one if no item before it has the key.
 */
function isFirstWithKey(list: ProxyDraft, index: number, itemKey: StateSyncLogItemKey): boolean {
  const field = itemKeyField(itemKey)
  // NaN is not equal to itself: the key reaches no item, this one neither
  return !Number.isNaN(itemKey[field]) && indexOfKeyIn(list, itemKey, index) === -1
}

/**
 * `isFirstWithKey` for `item`, which `keyedList` handed out, at `index` in `list`. Once it was
 * found the first one with its key, it still is unless a change noted since then can have put
 * another item with that key before it; only then is the list looked through again. Those
 * changes are: one of the list at the item's place or before it, a write of a property named as
 * the key field on any draft (wherever that draft is now), and, when the field is one that
 * lists have (`"0"`, `"length"`), a change of any list.
 *
 * The key field may be another one than when it was found first: `keyedList` hands out an item
 * only when it is the first one with its key, and anything since is among the changes.
 *
 * Reading the changes costs about what reading the list does: past `index` of them, the list
 * is read instead.
 */
function isStillFirstWithKey(
  item: ProxyDraft,
  list: ProxyDraft,
  index: number,
  itemKey: StateSyncLogItemKey
): boolean {
  const { changes } = item.finalities
  if (changes === null) return isFirstWithKey(list, index, itemKey)
  const end = changes.drafts.length
  const from = item.firstWithKeyAt
  if (
    from === undefined ||
    end - from > index ||
    changedBefore(changes, from, list, index, item.keyField!)
  ) {
    if (!isFirstWithKey(list, index, itemKey)) return false
  } else if (
    isKeyReferenceCheckOn() &&
    indexOfItemKey(latest(list) as unknown[], itemKey) !== index
  ) {
    // the answer that the changes save working out, through the proxies of the drafts
    keyReferenceMismatch(
      `the item at ${index} was taken for the first one with ${JSON.stringify(itemKey)}`
    )
  }
  item.firstWithKeyAt = end
  return true
}

/**
 * Whether a change noted from `start` on can have put an item with a key in `field` before
 * `index` in `list`. A change of the list after a place leaves that place where it was: when
 * there is none at `index` or before, the item is still at `index`, and so it was at each change.
 */
function changedBefore(
  changes: NonNullable<Finalities["changes"]>,
  start: number,
  list: ProxyDraft,
  index: number,
  field: string
): boolean {
  const listField = field === "length" || CANONICAL_ARRAY_INDEX.test(field)
  const { drafts, at } = changes
  for (let i = start; i < drafts.length; i++) {
    const changed = drafts[i]
    if (changed === list) {
      const changedAt = at[i]
      if (typeof changedAt !== "number" || changedAt <= index) return true
    } else if (at[i] === field || (listField && changed.type === DraftType.Array)) {
      return true
    }
  }
  return false
}

function notFirstWithKeyError(itemKey: StateSyncLogItemKey): TypeError {
  const [[field, key]] = Object.entries(itemKey)
  return new TypeError(
    `keyedList: the item with ${field} ${JSON.stringify(key)} is not the first one with that key ` +
      "in its list, and an edit names it by its key, which reaches the first one. Edit it while it " +
      "is the first one: before another item with that key is put ahead of it, or once that " +
      "one is removed"
  )
}

/**
 * Get the path from root to this draft, or null if it is no longer where it was read from.
 *
 * Throws if the path names an item by a key that another item before it has (see
 * `isFirstWithKey`).
 */
export function getPath(target: ProxyDraft): (string | number | StateSyncLogItemKey)[] | null {
  const path: (string | number | StateSyncLogItemKey)[] = []
  // an item that cannot be named, on the way to a draft that turns out to be nowhere, is no
  // error: there is no op to record
  let notFirst: StateSyncLogItemKey | undefined
  let current = target
  while (true) {
    if (current.key !== undefined) {
      // Is the draft still where it was read from?
      const parentCopy = current.parent?.copy
      if (parentCopy && get(parentCopy as object, current.key) !== current.proxy) {
        // a list may have moved it (shift, splice, sort...), or it is no longer in it: one that
        // `keyedList` handed out too, whose key may by now be the one of another item
        const index = Array.isArray(parentCopy) ? parentCopy.indexOf(current.proxy) : -1
        if (index === -1) return null
        current.key = index
      }
      // an item that `keyedList` handed out goes by its key, wherever the list has it by now
      const itemKey = itemKeyOf(current, current.keyField)
      if (
        itemKey !== undefined &&
        notFirst === undefined &&
        current.parent &&
        !isStillFirstWithKey(current, current.parent, current.key as number, itemKey)
      ) {
        notFirst = itemKey
      }
      path.push(itemKey ?? current.key)
    }
    if (!current.parent) break
    current = current.parent
  }
  if (notFirst !== undefined) throw notFirstWithKeyError(notFirst)
  // the root draft is reached
  path.reverse()
  return path
}

/**
 * Find all paths to a given draft by searching the tree.
 * This handles aliasing where the same draft exists at multiple positions.
 *
 * Throws if one of them names an item by a key that another item before it has (see
 * `isFirstWithKey`).
 */
export function getAllPathsForDraft(
  rootDraft: ProxyDraft,
  targetDraft: ProxyDraft
): (string | number | StateSyncLogItemKey)[][] {
  const result: (string | number | StateSyncLogItemKey)[][] = []
  const visited = new Set<ProxyDraft>()

  function search(
    current: ProxyDraft,
    currentPath: (string | number | StateSyncLogItemKey)[]
  ): void {
    if (current === targetDraft) {
      result.push([...currentPath])
    }
    if (visited.has(current)) return
    visited.add(current)

    const source = latest(current)
    if (source && typeof source === "object") {
      if (Array.isArray(source)) {
        for (let i = 0; i < source.length; i++) {
          const childDraft = getProxyDraft(source[i])
          if (childDraft) {
            // by the key field of this list: the one `keyedList` gave the item here, which
            // for a list that is not its parent is kept apart
            const itemKey = itemKeyOf(
              childDraft,
              childDraft.parent === current
                ? childDraft.keyField
                : childDraft.keyFieldByList?.get(current)
            )
            const found = result.length
            currentPath.push(itemKey ?? i)
            search(childDraft, currentPath)
            currentPath.pop()
            // only a path to the draft has to name the item: an item in another place of the
            // tree is no business of this op. One scan per keyed item a path goes through
            if (
              itemKey !== undefined &&
              result.length > found &&
              !isFirstWithKey(current, i, itemKey)
            ) {
              throw notFirstWithKeyError(itemKey)
            }
          }
        }
      } else {
        for (const key of Object.keys(source)) {
          const childDraft = getProxyDraft((source as Record<string, unknown>)[key])
          if (childDraft) {
            currentPath.push(key)
            search(childDraft, currentPath)
            currentPath.pop()
          }
        }
      }
    }

    visited.delete(current)
  }

  search(rootDraft, [])
  return result
}

// ============================================================================
// Copy Utilities
// ============================================================================

/**
 * Create a shallow copy of an object or array
 */
export function shallowCopy<T>(original: T): T {
  if (Array.isArray(original)) {
    return copyArray(original) as T
  }
  const copy: Record<string, unknown> = {}
  for (const key of Object.keys(original as object)) {
    copy[key] = (original as Record<string, unknown>)[key]
  }
  return copy as T
}

/**
 * Ensure a draft has a shallow copy
 */
export function ensureShallowCopy(target: ProxyDraft): void {
  if (target.copy) return
  target.copy = shallowCopy(target.original)
}

// ============================================================================
// Draft State Utilities
// ============================================================================

/**
 * Mark a draft as changed (operated)
 */
export function markChanged(target: ProxyDraft): void {
  if (!target.operated) {
    target.operated = true
    if (target.parent) {
      markChanged(target.parent)
    }
  }
}

/**
 * Iterate over object/array entries
 */
export function forEach<T extends object>(
  target: T,
  callback: (key: PropertyKey, value: unknown, target: T) => void
): void {
  if (Array.isArray(target)) {
    for (let i = 0; i < target.length; i++) {
      callback(i, target[i], target)
    }
  } else {
    for (const key of Reflect.ownKeys(target)) {
      callback(key, (target as Record<PropertyKey, unknown>)[key], target)
    }
  }
}

// ============================================================================
// Finalization Utilities
// ============================================================================

/**
 * Handle nested values during finalization
 */
export function handleValue(target: unknown, handledSet: WeakSet<object>): void {
  if (
    !isDraftable(target) ||
    isDraft(target) ||
    handledSet.has(target as object) ||
    Object.isFrozen(target)
  ) {
    return
  }

  handledSet.add(target as object)

  forEach(target as object, (key, value) => {
    if (isDraft(value)) {
      const proxyDraft = getProxyDraft(value)!
      const updatedValue = proxyDraft.operated ? proxyDraft.copy : proxyDraft.original
      set(target as object, key, updatedValue)
      // a draft that was moved may still hold drafts of its own
      handleValue(updatedValue, handledSet)
    } else {
      handleValue(value, handledSet)
    }
  })
}
