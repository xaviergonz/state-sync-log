import type { StateSyncLogJSONValue } from "../contracts/json"

/**
 * Whether two values of the value domain are the same. Nothing of what is compared is called:
 * a field named `valueOf`, `toString` or `constructor` is a field like any other.
 */
export function deepEqual(a: StateSyncLogJSONValue, b: StateSyncLogJSONValue): boolean {
  if (a === b) return true
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false
  if (Array.isArray(a)) {
    if (!Array.isArray(b)) return false
    let i = a.length
    if (i !== b.length) return false
    while (i-- !== 0) {
      if (!deepEqual(a[i], b[i])) return false
    }
    return true
  }
  if (Array.isArray(b)) return false
  const keys = Object.keys(a)
  let i = keys.length
  if (i !== Object.keys(b).length) return false
  while (i-- !== 0) {
    const key = keys[i]
    if (!Object.hasOwn(b, key) || !deepEqual(a[key], b[key])) return false
  }
  return true
}

/**
 * Freezes `value` and everything in it. What is already frozen is taken as frozen all the way
 * down, so freezing a state that shares most of its parts with a frozen one costs what is new.
 */
export function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) return value
  Object.freeze(value)
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) deepFreeze(value[i])
  } else {
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key])
  }
  return value
}
