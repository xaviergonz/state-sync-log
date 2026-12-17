import { describe, expect, test } from "vitest"
import { parseLocalKey, StampClock } from "../../src/doc/localRecords"
import { Rules, ValidatorFault } from "../../src/doc/rules"

describe("Phase 4 doc architecture regressions", () => {
  test("Rules.batch wraps synchronous exceptions from applyTx.batch in ValidatorFault", () => {
    const boom = new Error("batch boom")
    const rules = new Rules<{ n: number }>(
      {
        applyTx: {
          reset() {},
          apply() {},
          revert() {},
          batch() {
            throw boom
          },
        },
      },
      true
    )
    let caught: unknown
    try {
      rules.batch(() => {})
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(ValidatorFault)
    expect((caught as ValidatorFault).error).toBe(boom)
  })

  test("StampClock instances are independent and stay monotonic after observing future stamps", () => {
    const a = new StampClock()
    const b = new StampClock()
    const farFuture = Date.now() + 10_000_000
    a.observe(farFuture)
    expect(a.next()).toBeGreaterThan(farFuture)
    // Document B is unaffected by Document A's observed future stamp
    expect(b.next()).toBeLessThan(farFuture)
  })

  test("parseLocalKey rejects numbers exceeding MAX_SAFE_INTEGER", () => {
    expect(parseLocalKey("e/g/k/999999999999999999999999")).toBeNull()
    expect(parseLocalKey("h/g/k/999999999999999999999999")).toBeNull()
    expect(parseLocalKey("o/g/k/client/999999999999999999999999")).toBeNull()
    expect(parseLocalKey("e/g/k/42")).toEqual({ kind: "entry", history: "g/k", index: 42 })
  })
})
