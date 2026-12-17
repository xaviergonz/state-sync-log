/** A whole number that is safe to count with, of at least `min` (rejecting `-0`). */
export function isCount(value: unknown, min = 0): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= min &&
    !Object.is(value, -0)
  )
}
