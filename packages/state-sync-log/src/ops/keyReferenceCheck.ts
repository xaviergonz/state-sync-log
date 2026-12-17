/**
 * A check for the test suite, off unless a test setup turns it on. An item given by key is
 * found in two places without looking through its whole list each time: a recipe remembers the
 * changes since an item was last found the first one with its key, and applying ops remembers
 * where each key was found. With the check on, every such answer is also worked out the plain
 * way, from the start of the list, and a difference is counted and thrown.
 *
 * The count is there because the code under test may catch what is thrown: a suite asserts that
 * it stays at zero.
 */

let checking = false
let mismatches = 0

/** Turns the check on or off, for everything that runs from now on. */
export function setKeyReferenceCheck(on: boolean): void {
  checking = on
}

export function isKeyReferenceCheckOn(): boolean {
  return checking
}

/** How many answers differed from the plain lookup since the module was loaded. */
export function keyReferenceMismatches(): number {
  return mismatches
}

/** Counts a difference and throws. */
export function keyReferenceMismatch(what: string): never {
  mismatches++
  throw new Error(`key reference check: ${what}`)
}
