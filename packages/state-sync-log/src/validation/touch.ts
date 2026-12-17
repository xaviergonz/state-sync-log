import { indexOfItemKey, isGuardOp, type StateSyncLogOp } from "../ops/ops"
import { isObject } from "../utils/object"

/**
 * Where the ops of a tx changed a value, as a tree that follows their paths. At a node that is
 * not `all`, the only keys whose values may be different are the ones it has, and the keys
 * themselves are the same.
 */
export type Touch = {
  /** Anything here may be different. */
  all: boolean
  /** Its keys may be others: for a list, its items may have moved. */
  shape: boolean
  keys: Map<string, Touch> | null
}

export const TOUCH_ALL: Touch = { all: true, shape: false, keys: null }

function touchAt(touch: Touch, key: string): Touch {
  touch.keys ??= new Map()
  let next = touch.keys.get(key)
  if (next === undefined) {
    next = { all: false, shape: false, keys: null }
    touch.keys.set(key, next)
  }
  return next
}

function touchAll(touch: Touch, shape: boolean): void {
  touch.all = true
  touch.shape ||= shape
  touch.keys = null
}

/** What the ops that turn `previous` into the next state may have changed of it. */
export function touchOf(previous: unknown, ops: readonly StateSyncLogOp[]): Touch {
  const root: Touch = { all: false, shape: false, keys: null }
  let first = true
  for (const op of ops) {
    if (isGuardOp(op)) continue
    let touch = root
    let value = previous
    for (const segment of op.path) {
      if (touch.all) break
      let key: string | number
      if (typeof segment === "object") {
        // An item named by what it holds is looked for in the state before the tx, which is
        // where it is only if no op of this tx came before.
        key = first && Array.isArray(value) ? indexOfItemKey(value, segment) : -1
      } else {
        key = segment
      }
      // the path goes through something an earlier op of this tx made
      if (key === -1 || !isObject(value) || !Object.hasOwn(value, key)) {
        touchAll(touch, true)
        break
      }
      touch = touchAt(touch, String(key))
      value = (value as Record<string, unknown>)[key]
    }
    first = false
    if (touch.all) continue
    if (
      (op.kind === "set" || op.kind === "add" || op.kind === "setIf" || op.kind === "text") &&
      isObject(value) &&
      Object.hasOwn(value, op.key)
    ) {
      // the value of a key that was there: the keys of the object, or the length, do not change
      touchAll(touchAt(touch, String(op.key)), false)
    } else {
      touchAll(touch, true)
    }
  }
  return root
}
