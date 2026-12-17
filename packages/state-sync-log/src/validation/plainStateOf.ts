import { plainOf } from "../ops/wideObject"
import { isObject } from "../utils/object"
import { trackingOf } from "./reads"

/**
 * The plain, immutable JSON behind a state (or any part of one) that a validator or `applyTx`
 * was given.
 *
 * What those functions get may be a read-only view instead of the object itself: a validator
 * reads through a view that notes what it reads, and while a batch of transactions is replayed
 * an object with very many keys is one that stands for it without being copied per transaction.
 * A view reads as the object does, but it is not `===` to it, and a view of the same data in
 * another batch is another one. `plainStateOf` gives the object: the same one each time for the
 * same data, the one `getState()` holds once the batch is done, safe to keep.
 *
 * Inside a validator the result is not followed any more, so all of it counts as read: the
 * rule runs again whenever anything in it changes. Asking for the plain object of something
 * large costs what copying it does.
 *
 * ```ts
 * apply(ops, { previous, candidate }) {
 *   if (plainStateOf(previous) !== mirroredState) {
 *     rebuildMirror(plainStateOf(previous))
 *   }
 *   mirroredState = plainStateOf(candidate)
 * }
 * ```
 */
export function plainStateOf<T>(value: T): T {
  if (!isObject(value)) return value
  const tracking = trackingOf(value)
  if (tracking === undefined) return plainOf(value)
  tracking.reads.whole = true
  return plainOf(tracking.raw)
}
