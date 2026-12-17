/** Above this many inserts the native call is not used: it takes each one as an argument. */
const NATIVE_INSERTS = 1024

function toInteger(value: number): number {
  const n = Math.trunc(value)
  return Number.isNaN(n) ? 0 : n
}

/**
 * `array.splice(index, deleteCount, ...inserts)` for any number of inserts. An engine takes a
 * limited number of arguments in a call, and the limit is not the same in every engine: a
 * splice that is valid in the log has to apply everywhere.
 */
export function spliceArray<T>(
  array: T[],
  index: number,
  deleteCount: number,
  inserts: readonly T[]
): T[] {
  if (inserts.length <= NATIVE_INSERTS) return array.splice(index, deleteCount, ...inserts)
  const { length } = array
  const at = toInteger(index)
  const del = toInteger(deleteCount)
  const start = at < 0 ? Math.max(length + at, 0) : Math.min(at, length)
  const end = start + Math.min(Math.max(del, 0), length - start)
  const removed = array.slice(start, end)
  const tail = array.slice(end)
  array.length = start
  for (let i = 0; i < inserts.length; i++) array.push(inserts[i])
  for (let i = 0; i < tail.length; i++) array.push(tail[i])
  return removed
}
