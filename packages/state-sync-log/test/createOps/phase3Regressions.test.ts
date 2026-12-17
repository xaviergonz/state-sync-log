import { describe, expect, test } from "vitest"
import { createOps } from "../../src/createOps/createOps"
import { keyedList } from "../../src/createOps/keyedList"
import { isDraftable } from "../../src/createOps/utils"
import { expectUnchanged, increment, setIf } from "../../src/createOps/valueHelpers"
import { applyOps } from "../../src/ops/applyOps"
import { trackedValidatorOf } from "../../src/validation/trackedValidator"
import { failValidation } from "../../src/validation/validate"

describe("Phase 3 createOps and validation regressions", () => {
  test("keyedList items keep keyed paths when aliases exist in the draft", () => {
    type State = {
      tasks: { id: string; title: string }[]
      selected: { id: string; title: string } | null
    }
    const base: State = {
      tasks: [
        { id: "t1", title: "One" },
        { id: "t2", title: "Two" },
      ],
      selected: null,
    }
    const { nextState, ops } = createOps(base, (draft) => {
      const tasks = keyedList(draft.tasks, "id")
      const t2 = tasks.get("t2")!
      draft.selected = t2
      t2.title = "Updated"
    })

    // In `tasks` (array), the segment is keyed; at `selected` (object), it is the property name
    expect(ops).toContainEqual({
      kind: "set",
      path: ["tasks", { id: "t2" }],
      key: "title",
      value: "Updated",
    })
    expect(ops).toContainEqual({
      kind: "set",
      path: ["selected"],
      key: "title",
      value: "Updated",
    })
    expect(applyOps(base, ops)).toEqual(nextState)
    // Concurrent prepend shifts t2's index, yet keyed path still targets t2
    const concurrent: State = {
      tasks: [{ id: "t0", title: "Zero" }, ...base.tasks],
      selected: null,
    }
    const merged = applyOps(concurrent, ops) as State
    expect(merged.tasks.find((t) => t.id === "t2")?.title).toBe("Updated")
    expect(merged.selected?.title).toBe("Updated")
  })

  test("Object.create(null) is draftable and clones consistently", () => {
    const nullProto = Object.create(null) as Record<string, number>
    nullProto.a = 1
    expect(isDraftable(nullProto)).toBe(true)

    const { nextState, ops } = createOps(nullProto, (draft) => {
      draft.b = 2
    })
    expect(ops).toEqual([{ kind: "set", path: [], key: "b", value: 2 }])
    expect(nextState).toEqual({ a: 1, b: 2 })
  })

  test("Array.prototype.fill normalizes NaN and fractional indices like native fill", () => {
    const base = { nums: [1, 2, 3, 4] }
    const { nextState, ops } = createOps(base, (draft) => {
      draft.nums.fill(9, Number.NaN, 2.9)
    })
    expect(nextState.nums).toEqual([9, 9, 3, 4])
    expect(applyOps(base, ops)).toEqual(nextState)
  })

  test("setIf, increment, and expectUnchanged work cleanly on aliased drafts", () => {
    const base = { a: { count: 1 }, b: { count: 0 } }
    const { nextState, ops } = createOps(base, (draft) => {
      draft.b = draft.a
      expectUnchanged(() => draft.a.count)
      increment(() => draft.a.count, 2)
      setIf(() => draft.a.count, { "==": 3 }, 10)
    })
    expect(nextState).toEqual({ a: { count: 10 }, b: { count: 10 } })
    expect(applyOps(base, ops)).toEqual(nextState)
  })

  test("trackedValidator restores previousState/usedPrevious on nested re-entrant validation", () => {
    type S = { v: number; nested?: boolean }
    let reentered = false
    const validate = (candidate: S, ctx: { previous: S }) => {
      if (candidate.nested && !reentered) {
        reentered = true
        // Nested call reads `ctx.previous` while outer call does NOT read `ctx.previous`
        const inner = trackedValidatorOf(validate)
        const err = inner({ v: 99 }, { v: 1 }, undefined, true)
        expect(err?.code).toBe("validation")
      }
      if (candidate.v === 99 && ctx.previous.v === 1) {
        failValidation("delta rejected")
      }
    }

    const tracked = trackedValidatorOf(validate)
    const s0: S = { v: 1 }
    const s1: S = { v: 2, nested: true }
    expect(tracked(s1, s0, undefined)).toBeNull()
    // Outer call never read ctx.previous, so s1 should remain cached as a state-only entry
    // and validating the exact same s1 again hits cache without error
    expect(tracked(s1, s0, undefined)).toBeNull()
  })

  test("add and existing-key setIf ops only touch the modified key, not object shape", () => {
    type S = { a: number; b: number }
    let runs = 0
    const validate = (s: S) => {
      runs++
      // reads only `b` and `Object.keys(s)`
      if (Object.keys(s).length === 0 || s.b < 0) failValidation("bad")
    }
    const tracked = trackedValidatorOf(validate)
    const s0: S = { a: 1, b: 1 }
    expect(tracked(s0, s0, undefined)).toBeNull()
    expect(runs).toBe(1)

    // `add` on existing key `a` should not invalidate a validator reading `b` + `Object.keys`
    const addOps = [{ kind: "add", path: [], key: "a", by: 1 }] as const
    const s1 = applyOps(s0, addOps)
    expect(tracked(s1, s0, addOps)).toBeNull()
    expect(runs).toBe(1)

    // `setIf` on existing key `a` should also not invalidate `Object.keys` or `b`
    const setIfOps = [{ kind: "setIf", path: [], key: "a", if: { "==": 2 }, value: 3 }] as const
    const s2 = applyOps(s1, setIfOps)
    expect(tracked(s2, s1, setIfOps)).toBeNull()
    expect(runs).toBe(1)
  })
})
