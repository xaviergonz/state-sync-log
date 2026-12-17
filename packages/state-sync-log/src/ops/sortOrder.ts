import { CANONICAL_ARRAY_INDEX } from "../utils/object"
import type { StateSyncLogSortKey } from "./ops"
import { isValidKey, MAX_DEPTH } from "./valueDomain"

/** How many keys a `sort` may have. */
const MAX_SORT_KEYS = 16

const KEY_FIELDS = new Set(["path", "order", "caseInsensitive"])

/** Whether `by` is the keys of a `sort`, as every client takes them. */
export function isSortKeys(by: unknown): by is readonly StateSyncLogSortKey[] {
  if (!Array.isArray(by) || by.length === 0 || by.length > MAX_SORT_KEYS) return false
  return by.every((key: unknown) => {
    if (typeof key !== "object" || key === null || Array.isArray(key)) return false
    if (!Object.keys(key).every((field) => KEY_FIELDS.has(field))) return false
    const { path, order, caseInsensitive } = key as Record<string, unknown>
    return (
      Array.isArray(path) &&
      path.length < MAX_DEPTH &&
      path.every((segment) => typeof segment === "string" && isValidKey(segment)) &&
      (order === undefined || order === "asc" || order === "desc") &&
      (caseInsensitive === undefined || typeof caseInsensitive === "boolean")
    )
  })
}

/** What there is at a path that leads nowhere. */
const MISSING = Symbol("missing")

/** The value at `path` inside `item`, or `MISSING`. */
function valueAt(
  item: unknown,
  path: readonly string[],
  read: (value: object) => unknown
): unknown {
  let current = item
  for (const segment of path) {
    if (typeof current !== "object" || current === null) return MISSING
    const container = read(current) as Record<string, unknown>
    if (Array.isArray(container)) {
      // only a position in it: an array has its own "length" too
      if (!CANONICAL_ARRAY_INDEX.test(segment) || Number(segment) >= container.length) {
        return MISSING
      }
    } else if (!Object.hasOwn(container, segment)) {
      return MISSING
    }
    current = container[segment]
  }
  return typeof current === "object" && current !== null ? read(current) : current
}

/** The place of a value among the kinds of value, in the order of a `sort`. */
function rankOf(value: unknown): number {
  if (value === null) return 0
  switch (typeof value) {
    case "boolean":
      return 1
    case "number":
      return 2
    case "string":
      return 3
    default:
      return Array.isArray(value) ? 4 : 5
  }
}

/** The letters `A` to `Z` as `a` to `z`, and nothing else changed. */
function foldAscii(text: string): string {
  return /[A-Z]/.test(text) ? text.replace(/[A-Z]/g, (letter) => letter.toLowerCase()) : text
}

/** Below zero if `a` goes first, above if `b` does: both present. */
function compareValues(a: unknown, b: unknown): number {
  const rank = rankOf(a) - rankOf(b)
  if (rank !== 0) return rank
  if (typeof a === "boolean" || typeof a === "number" || typeof a === "string") {
    // +0 and -0 are one value: neither is below the other
    return a < (b as typeof a) ? -1 : a > (b as typeof a) ? 1 : 0
  }
  return 0
}

/**
 * The order of the items once sorted by `by`: `order[i]` is the position, in `items`, of the
 * one that goes at `i`. `null` if they are in that order already. The same on every engine:
 * the sort is this one, not the engine's.
 *
 * @param read What a value of the list is to read: a draft reads as what it has now.
 */
export function sortedOrder(
  items: readonly unknown[],
  by: readonly StateSyncLogSortKey[],
  read: (value: object) => unknown = (value) => value
): number[] | null {
  const count = items.length
  if (count < 2) return null
  // what each item is compared by, worked out once
  const values = by.map((key) =>
    items.map((item) => {
      const found = valueAt(item, key.path, read)
      return key.caseInsensitive && typeof found === "string" ? foldAscii(found) : found
    })
  )
  const compare = (i: number, j: number): number => {
    for (let k = 0; k < by.length; k++) {
      const a = values[k][i]
      const b = values[k][j]
      if (a === MISSING || b === MISSING) {
        if (a !== b) return a === MISSING ? 1 : -1
        continue
      }
      const result = compareValues(a, b)
      if (result !== 0) return by[k].order === "desc" ? -result : result
    }
    return 0
  }
  const order = mergeSort(count, compare)
  for (let i = 0; i < count; i++) if (order[i] !== i) return order
  return null
}

/** The positions `0` to `count - 1` sorted by `compare`; those that tie keep their order. */
function mergeSort(count: number, compare: (i: number, j: number) => number): number[] {
  let from = Array.from({ length: count }, (_, i) => i)
  let to = new Array<number>(count)
  for (let width = 1; width < count; width *= 2) {
    for (let start = 0; start < count; start += 2 * width) {
      const middle = Math.min(start + width, count)
      const end = Math.min(start + 2 * width, count)
      let left = start
      let right = middle
      let out = start
      while (left < middle && right < end) {
        to[out++] = compare(from[right], from[left]) < 0 ? from[right++] : from[left++]
      }
      while (left < middle) to[out++] = from[left++]
      while (right < end) to[out++] = from[right++]
    }
    ;[from, to] = [to, from]
  }
  return from
}
