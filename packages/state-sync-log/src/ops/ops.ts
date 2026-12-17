import type { StateSyncLogJSONValue, StateSyncLogPath } from "../contracts/json"
import { deepEqual } from "../utils/deep"
import { isValidKey, isValidNumber } from "./valueDomain"

/**
 * An item of a list, by the value of one of its properties instead of by its position:
 * `{ id: "t7" }` is the first item whose `id` is "t7". One property, a string or a number.
 *
 * With the empty property name the item is the value itself: `{ "": "t7" }` is the first item
 * that is "t7", in a list of strings or numbers.
 */
export type StateSyncLogItemKey = Readonly<Record<string, string | number>>

/** A path whose list items may be given by key. */
export type StateSyncLogOpPath = readonly (string | number | StateSyncLogItemKey)[]

/**
 * Where a splice starts: a position, the place of an item (to remove it, or to insert before
 * it), the place after an item, or the end of the list as it is when the op is applied.
 */
export type StateSyncLogSpliceIndex =
  | number
  | "end"
  | StateSyncLogItemKey
  | { readonly after: StateSyncLogItemKey }

/**
 * When a `setIf` sets. "missing": the object does not have the property. "present": it has it,
 * whatever it holds. The others compare what is there with a value, and are not met by a
 * property that is missing: `==` and `!=` by content, the rest between two numbers or between
 * two strings only.
 */
export type StateSyncLogSetIfCondition =
  | "missing"
  | "present"
  | { readonly "==": StateSyncLogJSONValue }
  | { readonly "!=": StateSyncLogJSONValue }
  | { readonly "<": number | string }
  | { readonly "<=": number | string }
  | { readonly ">": number | string }
  | { readonly ">=": number | string }

const COMPARISONS = ["==", "!=", "<", "<=", ">", ">="] as const

/** The comparison of a condition and what it compares with, or null if it is not a condition. */
export function comparisonOf(
  condition: unknown
): { is: (typeof COMPARISONS)[number]; than: unknown } | null {
  if (typeof condition !== "object" || condition === null || Array.isArray(condition)) return null
  const keys = Object.keys(condition)
  const is = COMPARISONS.find((comparison) => comparison === keys[0])
  if (keys.length !== 1 || is === undefined) return null
  return { is, than: (condition as Record<string, unknown>)[is] }
}

/** Whether a property meets a condition. `exists` is false for a property that is missing. */
export function meetsCondition(
  condition: StateSyncLogSetIfCondition,
  exists: boolean,
  value: StateSyncLogJSONValue
): boolean {
  if (condition === "missing") return !exists
  if (condition === "present") return exists
  const comparison = comparisonOf(condition)
  if (!exists || comparison === null) return false
  const than = comparison.than as StateSyncLogJSONValue
  if (comparison.is === "==") return deepEqual(value, than)
  if (comparison.is === "!=") return !deepEqual(value, than)
  const comparable =
    (typeof value === "number" && typeof than === "number") ||
    (typeof value === "string" && typeof than === "string")
  if (!comparable) return false
  switch (comparison.is) {
    case "<":
      return value < than
    case "<=":
      return value <= than
    case ">":
      return value > than
    default:
      return value >= than
  }
}

/**
 * Operations of a transaction. They are applied in order; if one fails, the whole tx fails.
 * A list item given by key that is not there when the op is applied fails the op.
 */
export type StateSyncLogOp =
  | { kind: "set"; path: StateSyncLogOpPath; key: string | number; value: StateSyncLogJSONValue }
  | { kind: "delete"; path: StateSyncLogOpPath; key: string }
  | {
      kind: "splice"
      path: StateSyncLogOpPath
      index: StateSyncLogSpliceIndex
      deleteCount: number
      inserts: StateSyncLogJSONValue[]
      /**
       * The property that is the item key of the items of the list (`""`: the item itself), when
       * the author handles them by key. Applying the op ignores it; it says that `inserts` are
       * items with a key, so that what undoes the op can take them out by their keys wherever
       * they are by then, also when `index` is a position or "end".
       */
      keyField?: string
    }
  | { kind: "addToSet"; path: StateSyncLogOpPath; value: StateSyncLogJSONValue }
  | { kind: "deleteFromSet"; path: StateSyncLogOpPath; value: StateSyncLogJSONValue }
  /** Fails the tx unless the value at `path` deep-equals `value`. */
  | { kind: "expect"; path: StateSyncLogOpPath; value: StateSyncLogJSONValue }
  /**
   * Fails the tx if the object at `path` has the property `key`, or if the list at `path` has an
   * item with the item key `key`; and if there is no object or list at `path`. It changes
   * nothing: it makes a tx that puts something back apply only where it is not there already.
   */
  | {
      kind: "expectMissing"
      path: StateSyncLogOpPath
      key: string | StateSyncLogItemKey
    }
  /**
   * The opposite of `expectMissing`: fails the tx unless the object at `path` has the property
   * `key`, or the list at `path` an item with the item key `key`. It changes nothing: it makes a
   * tx that takes something out apply only where it is still there.
   */
  | {
      kind: "expectPresent"
      path: StateSyncLogOpPath
      key: string | StateSyncLogItemKey
    }
  /**
   * Takes an item of a list to another place of the same list, as the item is when the op is
   * applied: what others changed in it meanwhile goes with it. `to` is a place in the list
   * without the item.
   */
  | {
      kind: "move"
      path: StateSyncLogOpPath
      from: number | StateSyncLogItemKey
      to: StateSyncLogSpliceIndex
    }
  /**
   * A `set` that is made only if what is at `key` meets the condition when the op is applied.
   * One that is not made is skipped: it does not fail the tx.
   */
  | {
      kind: "setIf"
      path: StateSyncLogOpPath
      key: string | number
      if: StateSyncLogSetIfCondition
      value: StateSyncLogJSONValue
    }
  /** Adds `by` to the number at `key`. Fails if what is there is not a number. */
  | { kind: "add"; path: StateSyncLogOpPath; key: string | number; by: number }
  /**
   * Sorts the list as it is when the op is applied, by `by`: what others added, removed or
   * changed in it meanwhile is sorted too. It sorts once: what is inserted later is not.
   */
  | { kind: "sort"; path: StateSyncLogOpPath; by: readonly StateSyncLogSortKey[] }
  /** Reverses the list as it is when the op is applied. */
  | { kind: "reverse"; path: StateSyncLogOpPath }
  /**
   * Edits the string at `key` in place. Applied only if that string is still the one the edits
   * were made on, the one whose hash is `guard`; otherwise it fails the tx. It comes out as a
   * `set` of the whole string.
   */
  | {
      kind: "text"
      path: StateSyncLogOpPath
      key: string | number
      edits: StateSyncLogTextEdit[]
      guard: string
    }

/**
 * One edit of a `text` op: removes `del` characters at `at` and puts `insert` there. Positions
 * and counts are in UTF-16 code units, as `String.prototype.length` counts them, and an edit may
 * not cut a surrogate pair in two. The edits of an op are applied in order, each one to the
 * string the ones before it left: its `at` is a position in that string.
 */
export type StateSyncLogTextEdit = { at: number; del: number; insert: string }

/**
 * A key of a `sort`. Items are compared by the first key, those that tie by the next one, and
 * those that tie on every key keep their order.
 *
 * What is compared: `null`, then `false` and `true`, then numbers, strings (by UTF-16 code
 * unit), lists and objects. Lists tie with lists and objects with objects. An item that has
 * nothing at `path` goes after the rest, in either order.
 */
export type StateSyncLogSortKey = {
  /**
   * Where the value is inside each item: keys of objects, and positions of lists written as
   * text (`"0"`). `[]`: the item itself. On a list, only a position in it leads somewhere:
   * `"length"` or `"01"` lead nowhere.
   */
  readonly path: readonly string[]
  /** `"asc"` if left out. */
  readonly order?: "asc" | "desc"
  /**
   * Strings compare with the letters `A` to `Z` taken as `a` to `z`. Only those: the case of
   * any other letter depends on the version of Unicode of each engine, and two clients would
   * sort differently.
   */
  readonly caseInsensitive?: boolean
}

/**
 * An op already resolved against a state: only `set`, `delete` and `splice`, and only positions.
 * An `addToSet` that added comes out as a `splice`, a `move` as two, a `sort` or a `reverse`
 * that changed the order as one of the whole list, a `setIf` that set, an `add` and a `text` as a
 * `set`;
 * an op that did nothing, and every `expect`, `expectMissing` and `expectPresent`, do not come out.
 */
export type StateSyncLogResolvedOp =
  | { kind: "set"; path: StateSyncLogPath; key: string | number; value: StateSyncLogJSONValue }
  | { kind: "delete"; path: StateSyncLogPath; key: string }
  | {
      kind: "splice"
      path: StateSyncLogPath
      index: number
      deleteCount: number
      inserts: StateSyncLogJSONValue[]
      /**
       * The items it took out, `deleteCount` of them. In a `move`, the one it takes out is the
       * very value the next splice puts back.
       */
      removed: StateSyncLogJSONValue[]
    }

/** Whether a path segment, or the index of a splice, gives an item by key. */
export function isItemKey(value: unknown): value is StateSyncLogItemKey {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const keys = Object.keys(value)
  if (keys.length !== 1) return false
  if (!isValidKey(keys[0])) return false
  const key = (value as Record<string, unknown>)[keys[0]]
  return typeof key === "string" || (typeof key === "number" && isValidNumber(key))
}

/** Whether an op only checks the state (`expect`, `expectMissing`, `expectPresent`). */
export function isGuardOp(op: StateSyncLogOp): boolean {
  return op.kind === "expect" || op.kind === "expectMissing" || op.kind === "expectPresent"
}

/** The field of an item key: its one property. */
export function itemKeyField(itemKey: StateSyncLogItemKey): string {
  for (const field in itemKey) return field
  return ""
}

/** The position of the first item of `list` with that key, or -1. */
export function indexOfItemKey(list: readonly unknown[], itemKey: StateSyncLogItemKey): number {
  const field = itemKeyField(itemKey)
  const key = itemKey[field]
  for (let i = 0; i < list.length; i++) {
    if (hasItemKey(list[i], field, key)) return i
  }
  return -1
}

/**
 * Whether a list item has `key` in `field`, the one field of an item key. The empty field is the
 * one of a list of strings or numbers: each is its own key.
 */
export function hasItemKey(item: unknown, field: string, key: string | number): boolean {
  if (field === "") return item === key
  return (
    typeof item === "object" &&
    item !== null &&
    (item as Record<string, unknown>)[field] === key &&
    Object.hasOwn(item, field)
  )
}
