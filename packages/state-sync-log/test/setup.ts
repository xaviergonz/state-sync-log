import { afterEach, beforeEach, expect } from "vitest"
import { keyReferenceMismatches, setKeyReferenceCheck } from "../src/ops/keyReferenceCheck"

// Every test runs with the reference check of the lookups by key on (see keyReferenceCheck.ts):
// each answer worked out from what is remembered is compared with a plain lookup. Not the
// benchmarks: the plain lookup is the cost they measure the saving of.
if (!process.env.BENCH) setKeyReferenceCheck(true)

// a difference throws where it is found, but what runs there may catch it: the count does not
// go. Counted per test, so that only the test that made a difference fails
let mismatchesBefore = 0
beforeEach(() => {
  mismatchesBefore = keyReferenceMismatches()
})
afterEach(() => {
  expect(keyReferenceMismatches() - mismatchesBefore).toBe(0)
})
