/** Whether two byte strings are the same. */
export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

const tagOf = (value: unknown): string => Object.prototype.toString.call(value)

/**
 * Whether it is a Uint8Array, of this realm or of another: the ones of a TextEncoder or a socket
 * in jsdom, or of an iframe, are not `instanceof` the one here.
 */
export function isBytes(value: unknown): value is Uint8Array {
  return (
    value instanceof Uint8Array ||
    (ArrayBuffer.isView(value) && tagOf(value) === "[object Uint8Array]")
  )
}

/** Whether it is an ArrayBuffer, of this realm or of another. */
export function isArrayBuffer(value: unknown): value is ArrayBuffer {
  return value instanceof ArrayBuffer || tagOf(value) === "[object ArrayBuffer]"
}
