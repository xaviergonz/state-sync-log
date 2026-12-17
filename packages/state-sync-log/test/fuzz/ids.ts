/**
 * Ids that are the same in every run of a seed, for the fuzz files to mock `src/utils/id` with:
 *
 *     vi.mock("../../src/utils/id", () => import("./ids"))
 *
 * The client ids, the document id and the generations of the store are then a function of the
 * run, and so is everything that is ordered or hashed by them.
 */

let next = 0

export function generateID(): string {
  return `id${(next++).toString(36).padStart(4, "0")}`
}

/** Back to the first id: at the start of each run. */
export function resetIds(): void {
  next = 0
}
