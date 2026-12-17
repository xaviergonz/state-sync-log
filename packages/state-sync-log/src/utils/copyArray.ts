/**
 * A copy of a JSON array, or of its items from `start` up to `end` (not included). Not `slice`:
 * on a frozen array, which is what the states are, V8 makes it about a hundred times slower. A
 * JSON array has no holes, so a spread or a loop copies the same items.
 */
export function copyArray<T>(array: readonly T[], start = 0, end = array.length): T[] {
  const from = Math.max(0, start)
  const to = Math.min(end, array.length)
  if (from === 0 && to === array.length) return [...array]
  const copy: T[] = []
  for (let i = from; i < to; i++) copy.push(array[i])
  return copy
}
