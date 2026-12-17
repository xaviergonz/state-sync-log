export function isObject(value: unknown): value is object {
  return value !== null && typeof value === "object"
}

/** Plain JSON object (`{}` or `Object.create(null)`), not an array or class instance. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!isObject(value) || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** A canonical non-negative integer as text: `"0"`, `"12"`; not `"01"`, `"-0"`, `" 1 "` or `"1e2"`. */
export const CANONICAL_ARRAY_INDEX = /^(0|[1-9]\d*)$/

/** Max JavaScript array index (`2^32 - 2`). */
const MAX_ARRAY_INDEX = 0xffff_fffe

/** The number if `key` is a canonical JavaScript array index, or null. */
export function parseArrayIndex(key: unknown): number | null {
  if (typeof key !== "string" || !CANONICAL_ARRAY_INDEX.test(key)) return null
  const n = Number(key)
  return n <= MAX_ARRAY_INDEX ? n : null
}
