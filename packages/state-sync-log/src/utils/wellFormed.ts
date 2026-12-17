/** A lone surrogate has no encoding: a storage could take two such strings for the same one. */
export function isWellFormed(value: unknown): value is string {
  return typeof value === "string" && !/\p{Surrogate}/u.test(value)
}
