/**
 * Proxy draft implementation.
 * Adapted from mutative - removed Map/Set/unsafe/mark support.
 * Modified to use eager op logging - ops are pushed immediately when mutations happen.
 */

import type { StateSyncLogItemKey, StateSyncLogSpliceIndex } from "../ops/ops"
import { checkKey } from "../ops/valueDomain"
import { CANONICAL_ARRAY_INDEX, parseArrayIndex } from "../utils/object"
import { spliceArray } from "../utils/splice"
import { deepClone } from "./clone"
import { PROXY_DRAFT } from "./constant"
import {
  DraftType,
  type Finalities,
  type ProxyDraft,
  type StateSyncLogJSONValue,
  type StateSyncLogOp,
} from "./interface"
import { isNotingDraftReads, noteDraftRead } from "./property"
import { noteChange, type OpWithoutPath, pushOp } from "./pushOp"
import {
  ensureShallowCopy,
  get,
  getProxyDraft,
  getType,
  getValue,
  handleValue,
  has,
  isDraftable,
  latest,
  markChanged,
  peek,
  revokeProxy,
  set,
} from "./utils"

/**
 * Increment aliasCount for a draft (if the value is a draft). A draft at two places makes
 * every op from then on look for the places its draft is at.
 */
function incAliasCount(value: unknown, finalities: Finalities): void {
  const draft = getProxyDraft(value)
  if (draft && ++draft.aliasCount > 1) finalities.hasAliases = true
}

/**
 * Decrement aliasCount for a draft (if the value is a draft).
 */
export function decAliasCount(value: unknown): void {
  const draft = getProxyDraft(value)
  if (draft) draft.aliasCount--
}

/**
 * What a draft keeps of a value put into it. A draft stays as it is (the same item in two
 * places). Anything else is copied: the document owns its copy, so later changes to the object
 * the caller holds do not reach the state, and reading it back from the draft gives a draft
 * whose edits are recorded.
 */
function adopt(value: unknown, finalities: Finalities): unknown {
  const draft = getProxyDraft(value)
  if (draft) {
    if (++draft.aliasCount > 1) finalities.hasAliases = true
    return value
  }
  return isDraftable(value) ? deepClone(value) : value
}

/**
 * Throws if `value`, about to be put into `target`, is `target` itself or a draft that holds
 * it: a state is a tree, and the ops of a draft inside itself would not apply. Call it before
 * anything is recorded.
 *
 * Only a value that is itself a draft stays as it is in what it is put into (see `adopt`): a
 * plain object that holds drafts is copied, so it is not looked into.
 */
function checkNotInside(target: ProxyDraft, value: unknown): void {
  const draft = getProxyDraft(value)
  if (draft && holdsDraft(draft, target)) {
    throw new TypeError(
      "A draft cannot be put inside itself, nor inside something it holds: put a copy of it (current(draft))"
    )
  }
}

/**
 * Whether `draft` is `target` or holds it, however deep. What a draft holds is in its copy: one
 * without a copy has handed out no draft, and nothing was put into it. The drafts in a copy are
 * its direct entries, since whatever else is put in is copied without them.
 */
function holdsDraft(draft: ProxyDraft, target: ProxyDraft): boolean {
  if (draft === target) return true
  const { copy } = draft
  if (!copy) return false
  const { draftsCache } = draft.finalities
  for (const child of Array.isArray(copy) ? copy : Object.values(copy)) {
    if (typeof child === "object" && child !== null) {
      // a draft of another recording put in here is kept as it is, and is not in this cache
      const childDraft = draftsCache.get(child) ?? getProxyDraft(child)
      if (childDraft && holdsDraft(childDraft, target)) return true
    }
  }
  return false
}

/** The copy of a draft, which is changed from here on: call it once the op is recorded. */
function changedCopy<T = unknown[]>(proxyDraft: ProxyDraft): T {
  ensureShallowCopy(proxyDraft)
  markChanged(proxyDraft)
  return proxyDraft.copy as T
}

/** An argument of an array method as the integer the native method would take it for. */
function toInteger(value: unknown): number {
  const number = Math.trunc(Number(value))
  return Number.isNaN(number) ? 0 : number
}

/**
 * Normalize an array index like native array methods do.
 * Handles negative indices and clamps to [0, len].
 */
function normalizeIndex(index: number | undefined, len: number, defaultValue: number): number {
  if (index === undefined) return defaultValue
  return index < 0 ? Math.max(len + index, 0) : Math.min(index, len)
}

/**
 * `splice` on the list of a draft: the op is logged and the list changes. `index` and
 * `deleteCount` are the ones the list has room for. `inserts` is an array, not arguments, so
 * their number has no limit. The items removed are not returned: reading them makes a draft of
 * each, which only the `splice` method of a draft gives back.
 *
 * @param moving The inserts are items the list already holds (sort, copyWithin): they are kept
 *   as they are, drafts included.
 * @param opIndex Explicit `splice.index` to record in the op (defaults to numeric `index`).
 */
function spliceDraft(
  proxyDraft: ProxyDraft,
  index: number,
  deleteCount: number,
  inserts: unknown[],
  moving = false,
  opIndex: StateSyncLogSpliceIndex = index,
  keyField?: string
): void {
  // items the list already holds are not under themselves
  if (!moving) {
    for (const insert of inserts) checkNotInside(proxyDraft, insert)
  }
  pushOp(
    proxyDraft,
    {
      kind: "splice",
      index: opIndex,
      deleteCount,
      inserts: inserts.map(deepClone) as StateSyncLogJSONValue[],
      ...(keyField === undefined ? {} : { keyField }),
    },
    index
  )
  const arr = changedCopy(proxyDraft)
  const end = Math.min(index + deleteCount, arr.length)
  for (let i = index; i < end; i++) decAliasCount(arr[i])

  let kept = inserts
  if (moving) {
    for (const insert of inserts) incAliasCount(insert, proxyDraft.finalities)
  } else {
    kept = inserts.map((insert) => adopt(insert, proxyDraft.finalities))
  }
  spliceArray(arr, index, deleteCount, kept)
}

/**
 * `draft.splice(start, deleteCount, ...items)` with the items as an array: a call takes a
 * limited number of arguments, and a list can hold more items than that.
 */
export function spliceDraftList(
  draft: unknown[],
  start: number,
  deleteCount: number,
  items: unknown[],
  opIndex?: StateSyncLogSpliceIndex,
  keyField?: string
): void {
  const proxyDraft = getProxyDraft(draft)
  if (proxyDraft) {
    spliceDraft(proxyDraft, start, deleteCount, items, false, opIndex, keyField)
  } else {
    spliceArray(draft, start, deleteCount, items)
  }
}

/**
 * Moves one item within a draft array and records a single `move` op.
 * `toIndexAfterRemoval` is the insertion position after `fromIndex` has been removed.
 */
export function moveDraftItem(
  proxyDraft: ProxyDraft,
  fromIndex: number,
  toIndexAfterRemoval: number,
  from: StateSyncLogItemKey,
  to: StateSyncLogSpliceIndex
): void {
  pushOp(proxyDraft, { kind: "move", from, to })
  ensureShallowCopy(proxyDraft)
  markChanged(proxyDraft)
  const items = proxyDraft.copy as unknown[]
  const [item] = items.splice(fromIndex, 1)
  items.splice(toIndexAfterRemoval, 0, item)
}

/**
 * Sets a property on a draft (object or array), optionally emitting a custom op (`setIf`, `add`,
 * `text`) instead of `set`, or none (null) when an op already recorded covers it. Returns
 * whether the draft was mutated.
 */
export function setDraftProperty(
  target: ProxyDraft,
  key: PropertyKey,
  value: unknown,
  buildOp?: (opKey: string | number, clonedValue: StateSyncLogJSONValue) => OpWithoutPath | null
): boolean {
  if (typeof key === "symbol") {
    throw new TypeError(`Cannot set symbol properties on drafts`)
  }

  let opKey: string | number = key as string | number
  if (target.type === DraftType.Array) {
    const source = latest(target) as unknown[]
    if (key === "length") {
      // A shorter length removes the tail, as a splice. A longer one would leave holes, as an
      // index past the end does, and JSON has none
      const length = source.length
      if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > length) {
        throw new TypeError(
          `Cannot create sparse array. Length ${String(value)} is out of bounds for array of length ${length}.`
        )
      }
      if (value < length) {
        spliceDraft(target, value, length - value, [])
        return true
      }
      return false
    }
    const numKey = typeof key === "number" ? key : parseArrayIndex(key as string)
    if (numKey === null) {
      throw new TypeError(`Only supports setting array indices and the 'length' property.`)
    }
    opKey = numKey
    if (numKey > source.length) {
      throw new TypeError(
        `Cannot create sparse array. Index ${numKey} is out of bounds for array of length ${source.length}.`
      )
    }
  } else {
    checkKey(key as string)
  }

  // JSON has no undefined: a property set to it is a property that is not there
  if (value === undefined && target.type === DraftType.Object) {
    deleteDraftProperty(target, key as string)
    return false
  }

  const current = peek(latest(target) as object, key)
  if (Object.is(value, current) && (value !== undefined || has(target.original as object, key))) {
    return false
  }

  // Clone and record before mutating copy: an invalid value or an item that cannot be named
  // throws cleanly, and an item named by key is named by the key it has when the op applies.
  // A null op looks for no place: it is an edit merged into the last op recorded, and nothing
  // has moved since that one was
  checkNotInside(target, value)
  const clonedValue = deepClone(value) as StateSyncLogJSONValue
  const op: OpWithoutPath | null = buildOp
    ? buildOp(opKey, clonedValue)
    : { kind: "set", key: opKey, value: clonedValue }
  if (op !== null) {
    pushOp(target, op)
  } else {
    noteChange(target, opKey)
  }

  ensureShallowCopy(target)
  markChanged(target)

  const copy = target.copy as Record<PropertyKey, unknown>
  decAliasCount(copy[opKey])
  copy[opKey] = adopt(value, target.finalities)
  return true
}

function deleteDraftProperty(target: ProxyDraft, key: PropertyKey): boolean {
  if (typeof key === "symbol") {
    throw new TypeError(`Cannot delete symbol properties from drafts`)
  }

  if (target.type === DraftType.Array) {
    // `delete` would leave a hole, and a list has none: an item is removed with `splice`
    throw new TypeError(
      `Cannot delete array items: it would leave a hole. Remove them with splice.`
    )
  }

  // it is never there, but `in` finds the one every object inherits
  checkKey(key as string)

  // only a property of its own: one it inherits (`toString`) is not there to delete
  if (has(latest(target) as object, key)) {
    pushOp(target, {
      kind: "delete",
      key: key as string,
    })

    const copy = changedCopy<Record<PropertyKey, unknown>>(target)
    decAliasCount(copy[key])
    delete copy[key]
  }
  return true
}

type MutatingArrayMethod =
  | "push"
  | "pop"
  | "shift"
  | "unshift"
  | "splice"
  | "sort"
  | "reverse"
  | "fill"
  | "copyWithin"

/**
 * Array methods that mutate the array and need to be intercepted for eager op logging.
 */
const MUTATING_ARRAY_METHODS = new Set<string>([
  "push",
  "pop",
  "shift",
  "unshift",
  "splice",
  "sort",
  "reverse",
  "fill",
  "copyWithin",
])

/**
 * Create a wrapped array method that logs ops eagerly.
 */
function createArrayMethodWrapper(
  proxyDraft: ProxyDraft,
  proxyRef: unknown,
  method: MutatingArrayMethod
): (...args: unknown[]) => unknown {
  return function (this: unknown[], ...args: unknown[]): unknown {
    // the list is changed, and marked so, once its op is recorded: an op that throws leaves it
    // as it was
    const originalLength = (latest(proxyDraft) as unknown[]).length
    const proxy = proxyRef as unknown[]

    switch (method) {
      case "push": {
        // not the length seen here: the end of the list as it is when the op is applied
        spliceDraft(proxyDraft, originalLength, 0, args, false, "end")
        return originalLength + args.length
      }

      case "pop": {
        if (originalLength === 0) return undefined
        pushOp(
          proxyDraft,
          { kind: "splice", index: originalLength - 1, deleteCount: 1, inserts: [] },
          originalLength - 1
        )
        const returnValue = proxy[originalLength - 1]
        const arr = changedCopy(proxyDraft)
        decAliasCount(arr[originalLength - 1])
        arr.pop()
        return returnValue
      }

      case "shift": {
        if (originalLength === 0) return undefined
        pushOp(proxyDraft, { kind: "splice", index: 0, deleteCount: 1, inserts: [] }, 0)
        const returnValue = proxy[0]
        const arr = changedCopy(proxyDraft)
        decAliasCount(arr[0])
        arr.shift()
        return returnValue
      }

      case "unshift": {
        spliceDraft(proxyDraft, 0, 0, args)
        return originalLength + args.length
      }

      case "splice": {
        // the arguments as the native method takes them: the op holds the index and the count
        // they stand for in the list as it is here, as the op of `pop` does
        if (args.length === 0) return []
        const start = toInteger(args[0])
        const index =
          start < 0 ? Math.max(originalLength + start, 0) : Math.min(start, originalLength)
        const rest = originalLength - index
        // left out, it is the rest of the list; given as `undefined`, it is 0
        const deleteCount =
          args.length === 1 ? rest : Math.min(Math.max(toInteger(args[1]), 0), rest)
        const inserts = args.slice(2)
        if (deleteCount === 0 && inserts.length === 0) return []
        // what it returns is read through the proxy, so that a removed item is a draft as
        // anything read from the list is
        const removed: unknown[] = []
        for (let i = index; i < index + deleteCount; i++) removed.push(proxy[i])
        spliceDraft(proxyDraft, index, deleteCount, inserts)
        return removed
      }

      case "fill": {
        const fillValue = args[0]
        const startArg = args[1] === undefined ? undefined : toInteger(args[1])
        const endArg = args[2] === undefined ? undefined : toInteger(args[2])

        const len = originalLength
        const start = normalizeIndex(startArg, len, 0)
        const end = normalizeIndex(endArg, len, len)

        const fillCount = end - start
        if (fillCount > 0) {
          spliceDraft(proxyDraft, start, fillCount, Array(fillCount).fill(fillValue))
        }

        return proxy
      }

      case "sort": {
        const compareFn = args[0] as ((a: unknown, b: unknown) => number) | undefined
        let sorted: unknown[]
        if (compareFn === undefined) {
          // the native order compares strings, and calls nothing of the application
          sorted = [...(latest(proxyDraft) as unknown[])].sort()
        } else {
          // The comparator gets the items as drafts, as any callback of a draft list does: what
          // it writes to one is an edit recorded before the sort's own op. The list itself
          // has to stay as it is: the sort puts back the items it read
          sorted = []
          for (let i = 0; i < originalLength; i++) sorted.push(proxy[i])
          const entries = (latest(proxyDraft) as unknown[]).slice()
          sorted.sort(compareFn)
          const after = latest(proxyDraft) as unknown[]
          if (after.length !== entries.length || after.some((item, i) => item !== entries[i])) {
            throw new TypeError(
              "A list was changed while it was being sorted: the comparator of sort() may edit the items, not add, remove or replace them"
            )
          }
        }
        if (originalLength > 0) {
          spliceDraft(proxyDraft, 0, originalLength, sorted, true)
        }
        return proxy
      }

      case "reverse": {
        // the items themselves change place, drafts included; what is written down is one
        // `reverse`, which reverses the list as it is when it is applied
        pushOp(proxyDraft, { kind: "reverse" })
        changedCopy(proxyDraft).reverse()
        return proxy
      }

      case "copyWithin": {
        const len = originalLength
        const targetIdx = normalizeIndex(toInteger(args[0]), len, 0)
        const startIdx = normalizeIndex(toInteger(args[1]), len, 0)
        const endIdx = normalizeIndex(args[2] === undefined ? len : toInteger(args[2]), len, len)

        const copyCount = Math.min(endIdx - startIdx, len - targetIdx)

        if (copyCount > 0) {
          // The whole source range, read before anything is overwritten, and through the proxy:
          // an item that ends at two places is one draft at both, so an edit reaches the two
          const elementsToCopy: unknown[] = []
          for (let i = 0; i < copyCount; i++) elementsToCopy.push(proxy[startIdx + i])
          spliceDraft(proxyDraft, targetIdx, copyCount, elementsToCopy, true)
        }

        return proxy
      }
    }
  }
}

/**
 * Proxy handler for drafts
 */
function readDraftProperty(target: ProxyDraft, key: PropertyKey, receiver: unknown): unknown {
  // Return cached draft if available
  const copy = target.copy ? (target.copy as Record<PropertyKey, unknown>)[key] : undefined
  if (copy && target.finalities.draftsCache.has(copy as object)) {
    return copy
  }

  // Return the ProxyDraft itself when accessing the symbol
  if (key === PROXY_DRAFT) return target

  const source = latest(target) as object

  // Intercept mutating array methods for eager op logging
  if (
    target.type === DraftType.Array &&
    typeof key === "string" &&
    MUTATING_ARRAY_METHODS.has(key)
  ) {
    const originalMethod = (source as unknown[])[key as keyof unknown[]]
    if (typeof originalMethod === "function") {
      return createArrayMethodWrapper(target, receiver, key as MutatingArrayMethod)
    }
  }

  // Property doesn't exist - read from prototype chain (array methods, etc.)
  if (!has(source, key)) {
    return Reflect.get(source, key, target.proxy)
  }

  const value = (source as Record<PropertyKey, unknown>)[key]

  // Already finalized or not draftable - return as-is
  if (target.finalized || !isDraftable(value)) {
    return value
  }

  // A draft put here by the recipe (the same item in two places)
  const valueDraft = getProxyDraft(value)
  if (valueDraft) {
    target.finalities.draftsCache.set(value as object, valueDraft)
    return value
  }

  // Anything else is read as a draft of its own, whether it was in the state before the recipe
  // or the recipe put it there: its edits are operations either way
  ensureShallowCopy(target)
  const isList = target.type === DraftType.Array
  const nestedKey = isList ? Number(key) : key
  if (isList) target.itemDrafts = (target.itemDrafts ?? 0) + 1
  const child = createDraft({
    original: value as object,
    parentDraft: target,
    key: nestedKey as string | number,
    finalities: target.finalities,
  })
  ;(target.copy as Record<PropertyKey, unknown>)[key] = child
  return child
}

const proxyHandler: ProxyHandler<ProxyDraft> = {
  get(target: ProxyDraft, key: PropertyKey, receiver: unknown) {
    const value = readDraftProperty(target, key, receiver)
    // a helper is asking which property a function names
    if (isNotingDraftReads() && typeof key === "string") {
      const isItem = target.type === DraftType.Array && CANONICAL_ARRAY_INDEX.test(key)
      return noteDraftRead(target, isItem ? Number(key) : key, value)
    }
    return value
  },

  set(target: ProxyDraft, key: PropertyKey, value: unknown) {
    setDraftProperty(target, key, value)
    return true
  },

  has(target: ProxyDraft, key: PropertyKey) {
    return key in (latest(target) as object)
  },

  ownKeys(target: ProxyDraft) {
    return Reflect.ownKeys(latest(target) as object)
  },

  getOwnPropertyDescriptor(target: ProxyDraft, key: PropertyKey) {
    const source = latest(target) as object
    const descriptor = Reflect.getOwnPropertyDescriptor(source, key)
    if (!descriptor) return descriptor
    return {
      writable: true,
      configurable: target.type !== DraftType.Array || key !== "length",
      enumerable: descriptor.enumerable,
      value: (source as Record<PropertyKey, unknown>)[key],
    }
  },

  getPrototypeOf(target: ProxyDraft) {
    return Reflect.getPrototypeOf(target.original as object)
  },

  setPrototypeOf() {
    throw new TypeError(`Cannot call 'setPrototypeOf()' on drafts`)
  },

  defineProperty() {
    throw new TypeError(`Cannot call 'defineProperty()' on drafts`)
  },

  deleteProperty(target: ProxyDraft, key: PropertyKey) {
    return deleteDraftProperty(target, key)
  },
}

/**
 * Create a draft proxy for a value
 */
export function createDraft<T extends object>(options: {
  original: T
  parentDraft?: ProxyDraft | null
  key?: string | number
  finalities: Finalities
}): T {
  const { original, parentDraft, key, finalities } = options
  const type = getType(original)

  const proxyDraft: ProxyDraft<T> = {
    type,
    finalized: false,
    parent: parentDraft ?? null,
    original,
    copy: null,
    proxy: null,
    finalities,
    aliasCount: 1,
  }

  if (key !== undefined || "key" in options) {
    proxyDraft.key = key
  }

  // what the handler gets, and what getProxyDraft gives: for a list, an array that carries the fields
  const handlerTarget: ProxyDraft<T> =
    type === DraftType.Array ? Object.assign([], proxyDraft) : proxyDraft
  const { proxy, revoke } = Proxy.revocable<T>(
    handlerTarget as unknown as T,
    proxyHandler as ProxyHandler<T>
  )

  finalities.revoke.push(revoke)
  finalities.draftsCache.set(proxy, handlerTarget as ProxyDraft)
  handlerTarget.proxy = proxy

  // Set up finalization callback to unwrap child drafts in parent copy
  if (parentDraft && finalities.trackFinalize) {
    parentDraft.finalities.draft.push(() => {
      const copy = parentDraft.copy
      if (!copy) return

      const draft = get(copy as object, key!)
      const childProxyDraft = getProxyDraft(draft)

      if (childProxyDraft) {
        let updatedValue = childProxyDraft.original
        if (childProxyDraft.operated) {
          updatedValue = getValue(draft as object)
        }
        childProxyDraft.finalized = true
        set(copy as object, key!, updatedValue)
      }
    })
  }

  return proxy
}

/**
 * Finalize a draft and return the result with ops
 */
export function finalizeDraft<T>(result: T): [T, StateSyncLogOp[]] {
  const proxyDraft = getProxyDraft<T>(result)

  // Run finalization callbacks to unwrap child drafts
  if (proxyDraft?.operated) {
    while (proxyDraft.finalities.draft.length > 0) {
      const finalize = proxyDraft.finalities.draft.pop()!
      finalize()
    }
    proxyDraft.finalized = true
  }

  const state = proxyDraft
    ? proxyDraft.operated
      ? (proxyDraft.copy as T)
      : proxyDraft.original
    : result

  // Handle any remaining nested drafts in the state (e.g., from assignments like draft.a = draft.b)
  if (proxyDraft && state && typeof state === "object") {
    handleValue(state, proxyDraft.finalities.handledSet)
  }

  const ops = proxyDraft?.finalities.ops ?? []

  if (proxyDraft) {
    revokeProxy(proxyDraft)
  }

  return [state, ops]
}
