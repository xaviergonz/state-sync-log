/**
 * The values whose chunking made a wide node (an object or an array): the ones a copy is worth
 * remembering the origin of. The chunking tells of each (`markWideOrigin`).
 */
const wideOrigins = new WeakSet<object>()

/**
 * Of a value that is a copy of another one with a few changes: the wide value it comes from,
 * whose buckets or groups are known. Weak both ways: it keeps no version of the state alive.
 */
const origins = new WeakMap<object, WeakRef<object>>()

/** Tells that the chunking of `value` made a wide node, so that copies of it are noted. */
export function markWideOrigin(value: object): void {
  wideOrigins.add(value)
}

/**
 * Tells that `copy` was made from `original`, to be changed a little. The buckets of a wide
 * object whose keys did not change, and the leaf groups of a wide array whose elements did not,
 * are then taken from the one it comes from, instead of being hashed again. Only a hint: a copy
 * nobody tells about is hashed whole. A copy of a copy that was not hashed comes from the same
 * one as its original.
 */
export function noteCopy(copy: object, original: object): void {
  if (wideOrigins.has(original)) origins.set(copy, new WeakRef(original))
  else {
    const origin = origins.get(original)
    if (origin !== undefined) origins.set(copy, origin)
  }
}

/** The wide value `value` is known to be a copy of, if it is still alive. */
export const copyOriginOf = (value: object): object | undefined => origins.get(value)?.deref()
