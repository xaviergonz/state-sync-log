import { isObject } from "../utils/object"
import type { Reads } from "./reads"
import { TOUCH_ALL, type Touch } from "./touch"

/** Nothing is known of what was done with the object: it was taken, and not read. */
const isOpaque = (reads: Reads) =>
  reads.props.size === 0 && !reads.keys && reads.has === null && reads.calls === null

/**
 * Whether something that was read of `previous` is different in `next`. Both are immutable:
 * what is the same object in the two is the same all the way down. `touch` says where to look.
 *
 * What was given to a memoized function is not looked into: `onCall` is told of each call
 * whose argument is now another object, with that object and where it may be different.
 */
export function readsChanged(
  reads: Reads,
  previous: unknown,
  next: unknown,
  touch: Touch,
  onCall: (call: number, argument: number, next: unknown, touch: Touch) => void
): boolean {
  if (previous === next) return false
  if (!isObject(previous) || !isObject(next)) return true
  if (Array.isArray(previous) !== Array.isArray(next)) return true
  if (reads.whole || isOpaque(reads)) return true
  const { calls } = reads
  // the calls were made with one object, and now there may be two
  if (calls !== null && reads.aliased) return true

  if (!touch.all) {
    if (touch.keys !== null) {
      for (const [key, at] of touch.keys) {
        const childReads = reads.props.get(key)
        if (childReads === undefined) continue
        const before = (previous as Record<string, unknown>)[key]
        const after = (next as Record<string, unknown>)[key]
        if (before === after) continue
        if (childReads === null || readsChanged(childReads, before, after, at, onCall)) return true
      }
    }
    if (calls !== null) {
      for (let i = 0; i < calls.length; i += 2) onCall(calls[i], calls[i + 1], next, touch)
    }
    return false
  }

  // The items of a list may have moved. A run that went through them made a call for each:
  // only by running again does it find which call is of which item now.
  if (touch.shape && Array.isArray(previous) && reads.props.size > 0) return true
  if (reads.keys && !sameKeys(previous, next)) return true
  if (reads.has) {
    // own keys: between two JSON values that says what `in` says too, and a key named as a
    // method of every object (`toString`) is not taken for one that is there
    for (const key of reads.has) {
      if (Object.hasOwn(previous, key) !== Object.hasOwn(next, key)) return true
    }
  }
  for (const [key, childReads] of reads.props) {
    const before = (previous as Record<string, unknown>)[key]
    const after = (next as Record<string, unknown>)[key]
    if (before === after) continue
    if (childReads === null || readsChanged(childReads, before, after, TOUCH_ALL, onCall)) {
      return true
    }
  }
  if (calls !== null) {
    for (let i = 0; i < calls.length; i += 2) onCall(calls[i], calls[i + 1], next, touch)
  }
  return false
}

/** Whether the two have the same keys, in the same order (for a list: the same length). */
function sameKeys(a: object, b: object): boolean {
  if (Array.isArray(a)) return a.length === (b as unknown[]).length
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (let i = 0; i < keysA.length; i++) if (keysA[i] !== keysB[i]) return false
  return true
}
