import { expect, it } from "vitest"
import { applyOps, failValidation, memoValidation, type StateSyncLogOp } from "../../src/index"
import { trackedValidatorOf } from "../../src/validation/trackedValidator"

type S = { items: number[]; other: number }
const make = (useDescriptor: boolean) => {
  const limit = memoValidation((items: number[]) => {
    const length = useDescriptor
      ? Object.getOwnPropertyDescriptor(items, "length")!.value
      : items.length
    if (Object.hasOwn(items, 0) && length > 1) failValidation("one item at most")
  })
  return trackedValidatorOf<S>((s) => limit(s.items))
}
for (const useDescriptor of [false, true]) {
  it(`one document, descriptor=${useDescriptor}`, () => {
    const tracked = make(useDescriptor)
    let state: S = { items: [1], other: 0 }
    expect(tracked(state, state, [])).toBeNull()
    for (let i = 1; i < 12; i++) {
      const ops = [{ kind: "set", path: [], key: "other", value: i } as StateSyncLogOp]
      const next = applyOps(state, ops)
      expect(tracked(next, state, ops)).toBeNull()
      state = next
    }
    const ops = [
      { kind: "splice", path: ["items"], index: 1, deleteCount: 0, inserts: [2] } as StateSyncLogOp,
    ]
    const next = applyOps(state, ops)
    expect(tracked(next, state, ops)?.message).toBe("one item at most")
  })
  it(`two documents, descriptor=${useDescriptor}`, () => {
    const tracked = make(useDescriptor)
    let a: S = { items: [1], other: 0 }
    expect(tracked(a, a, [])).toBeNull()
    for (let i = 1; i < 12; i++) {
      const ops = [{ kind: "set", path: [], key: "other", value: i } as StateSyncLogOp]
      const next = applyOps(a, ops)
      expect(tracked(next, a, ops)).toBeNull()
      a = next
    }
    // another document, whose state before is not known to the validator
    const b: S = { items: [1, 2], other: 0 }
    expect(tracked(b, { items: [1], other: 0 }, [])?.message).toBe("one item at most")
  })
}
