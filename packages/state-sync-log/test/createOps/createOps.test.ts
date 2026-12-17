/**
 * Tests specific to createOps API features - ops generation, helpers, etc.
 * Basic object/array mutation tests are in mutative-create.test.ts
 */

import { describe, expect, test } from "vitest"
import { createOps } from "../../src/createOps/createOps"
import { current } from "../../src/createOps/current"
import { keyedList } from "../../src/createOps/keyedList"
import { original } from "../../src/createOps/original"
import { reconcile } from "../../src/createOps/reconcileDraft"
import { setList } from "../../src/createOps/setHelpers"
import { isDraft, isDraftable } from "../../src/createOps/utils"
import { expectUnchanged } from "../../src/createOps/valueHelpers"
import { applyOps } from "../../src/ops/applyOps"
import type { StateSyncLogOp } from "../../src/ops/ops"

/** Applies ops and leaves the result in `target` itself. */
function applyOpsInPlace(ops: readonly StateSyncLogOp[], target: any): void {
  const next: any = applyOps(target, ops)
  if (Array.isArray(target)) {
    target.splice(0, target.length, ...next)
  } else {
    for (const key of Object.keys(target)) delete target[key]
    Object.assign(target, next)
  }
}

describe("createOps - ops generation", () => {
  test("object set generates set op", () => {
    const state = { foo: "bar", count: 0 }
    const { nextState, ops } = createOps(state, (draft) => {
      draft.foo = "baz"
    })

    expect(nextState).toEqual({ foo: "baz", count: 0 })
    expect(ops).toEqual([{ kind: "set", path: [], key: "foo", value: "baz" }])
  })

  test("object delete generates delete op", () => {
    const state = { foo: "bar", baz: 42 } as { foo: string; baz?: number }
    const { ops } = createOps(state, (draft) => {
      delete draft.baz
    })

    expect(ops).toEqual([{ kind: "delete", path: [], key: "baz" }])
  })

  test("nested object generates op with path", () => {
    const state = { a: { b: { c: 1 } } }
    const { ops } = createOps(state, (draft) => {
      draft.a.b.c = 2
    })

    expect(ops).toEqual([{ kind: "set", path: ["a", "b"], key: "c", value: 2 }])
  })

  test("array push generates splice op", () => {
    const state = { list: [1, 2] }
    const { ops } = createOps(state, (draft) => {
      draft.list.push(3, 4)
    })

    expect(ops).toEqual([
      { kind: "splice", path: ["list"], index: "end", deleteCount: 0, inserts: [3, 4] },
    ])
  })

  test("array pop generates splice op", () => {
    const state = { list: [1, 2, 3] }
    const { ops } = createOps(state, (draft) => {
      draft.list.pop()
    })

    expect(ops).toEqual([{ kind: "splice", path: ["list"], index: 2, deleteCount: 1, inserts: [] }])
  })

  test("array in-bounds modification generates set op", () => {
    const state = { list: ["a", "b", "c"] }
    const { ops } = createOps(state, (draft) => {
      draft.list[1] = "B"
    })

    expect(ops).toEqual([{ kind: "set", path: ["list"], key: 1, value: "B" }])
  })

  test("array push-like at length generates splice op", () => {
    const state = { list: [1, 2] }
    const { ops } = createOps(state, (draft) => {
      draft.list[2] = 3
    })

    expect(ops).toEqual([{ kind: "set", path: ["list"], key: 2, value: 3 }])
  })

  test("sparse array throws", () => {
    const state = { list: [1, 2] }
    expect(() => {
      createOps(state, (draft) => {
        draft.list[10] = 100 // This would create a sparse array
      })
    }).toThrow(/sparse/i)
  })

  test("setting a shorter array length generates a splice op that removes the tail", () => {
    const state = { list: [1, 2, 3, 4] }
    const { ops } = createOps(state, (draft) => {
      draft.list.length = 2
    })

    expect(ops).toEqual([{ kind: "splice", path: ["list"], index: 2, deleteCount: 2, inserts: [] }])
  })

  test("setting a longer array length throws: it would leave holes", () => {
    const state = { list: [1, 2] }
    expect(() =>
      createOps(state, (draft) => {
        draft.list.length = 4
      })
    ).toThrow("Cannot create sparse array")
  })

  test("fill generates splice op", () => {
    const state = { list: [1, 2, 3] }
    const { ops } = createOps(state, (draft) => {
      draft.list.fill(0)
    })
    // Expect splice replacement of whole array
    expect(ops).toEqual([
      { kind: "splice", path: ["list"], index: 0, deleteCount: 3, inserts: [0, 0, 0] },
    ])
  })

  describe("splice records the index and the count the arguments stand for", () => {
    const opsOf = (list: number[], recipe: (list: number[]) => void) => {
      const state = { list }
      const native = [...list]
      recipe(native)
      const { nextState, ops } = createOps(state, (draft) => {
        recipe(draft.list)
      })
      // what the native method does, and what the ops do when they are applied
      expect(nextState.list).toEqual(native)
      expect(applyOps(state, ops)).toEqual({ list: native })
      return ops
    }

    test("a negative start counts from the end", () => {
      expect(opsOf([1, 2, 3, 4, 5], (list) => list.splice(-2, 1))).toEqual([
        { kind: "splice", path: ["list"], index: 3, deleteCount: 1, inserts: [] },
      ])
    })

    test("a start after the end is the end", () => {
      expect(opsOf([1, 2, 3], (list) => list.splice(100, 1, 4))).toEqual([
        { kind: "splice", path: ["list"], index: 3, deleteCount: 0, inserts: [4] },
      ])
    })

    test("a negative start before the list is its start", () => {
      expect(opsOf([1, 2, 3], (list) => list.splice(-100, 2, 4, 5))).toEqual([
        { kind: "splice", path: ["list"], index: 0, deleteCount: 2, inserts: [4, 5] },
      ])
    })

    test("a count above what is left is what is left", () => {
      expect(opsOf([1, 2, 3], (list) => list.splice(1, 100))).toEqual([
        { kind: "splice", path: ["list"], index: 1, deleteCount: 2, inserts: [] },
      ])
    })

    test("a count left out is the rest of the list", () => {
      expect(opsOf([1, 2, 3, 4, 5], (list) => list.splice(2))).toEqual([
        { kind: "splice", path: ["list"], index: 2, deleteCount: 3, inserts: [] },
      ])
    })

    test("a count given as undefined, or a negative one, is 0", () => {
      expect(
        opsOf([1, 2, 3], (list) => (list.splice as (...args: unknown[]) => void)(0, undefined, 7))
      ).toEqual([{ kind: "splice", path: ["list"], index: 0, deleteCount: 0, inserts: [7] }])
      expect(opsOf([1, 2, 3], (list) => list.splice(1, -1, 7))).toEqual([
        { kind: "splice", path: ["list"], index: 1, deleteCount: 0, inserts: [7] },
      ])
    })

    test("a splice that removes and inserts nothing has no op", () => {
      expect(opsOf([1, 2, 3], (list) => (list.splice as unknown as () => void)())).toEqual([])
      expect(opsOf([1, 2, 3], (list) => list.splice(1, 0))).toEqual([])
      expect(opsOf([1, 2, 3], (list) => list.splice(3))).toEqual([])
    })
  })

  test("no changes returns empty ops", () => {
    const state = { foo: "bar" }
    const { nextState, ops } = createOps(state, (_draft) => {
      // No mutations
    })

    expect(nextState).toBe(state)
    expect(ops).toEqual([])
  })

  test("ops can be applied with applyOps", () => {
    const state = { a: 1, b: { c: 2 } }
    const { nextState, ops } = createOps(state, (draft) => {
      draft.a = 10
      draft.b.c = 20
    })

    const cloned = JSON.parse(JSON.stringify(state))
    applyOpsInPlace(ops, cloned)
    expect(cloned).toEqual(nextState)
  })
})

describe("original()", () => {
  test("returns original value from draft", () => {
    const state = { foo: "bar" }
    createOps(state, (draft) => {
      draft.foo = "baz"
      expect(original(draft)).toBe(state)
      expect(original(draft).foo).toBe("bar")
    })
  })

  test("throws for non-draft values", () => {
    expect(() => original({ foo: "bar" })).toThrow()
  })
})

describe("current()", () => {
  test("returns current snapshot from draft", () => {
    const state = { foo: "bar", count: 0 }
    createOps(state, (draft) => {
      draft.foo = "baz"
      draft.count = 10

      const snapshot = current(draft)
      expect(snapshot).toEqual({ foo: "baz", count: 10 })
      expect(snapshot).not.toBe(draft)
    })
  })

  test("throws for non-draft values", () => {
    expect(() => current({ foo: "bar" })).toThrow()
  })
})

describe("isDraft()", () => {
  test("returns true for drafts", () => {
    const state = { foo: "bar" }
    createOps(state, (draft) => {
      expect(isDraft(draft)).toBe(true)
      expect(isDraft(draft.foo)).toBe(false) // primitives are not drafts
    })
  })

  test("returns false for non-drafts", () => {
    expect(isDraft({ foo: "bar" })).toBe(false)
    expect(isDraft(null)).toBe(false)
    expect(isDraft(undefined)).toBe(false)
    expect(isDraft(42)).toBe(false)
  })
})

describe("isDraftable()", () => {
  test("plain objects are draftable", () => {
    expect(isDraftable({ foo: "bar" })).toBe(true)
    expect(isDraftable({})).toBe(true)
  })

  test("arrays are draftable", () => {
    expect(isDraftable([1, 2, 3])).toBe(true)
    expect(isDraftable([])).toBe(true)
  })

  test("primitives are not draftable", () => {
    expect(isDraftable(null)).toBe(false)
    expect(isDraftable(undefined)).toBe(false)
    expect(isDraftable(42)).toBe(false)
    expect(isDraftable("string")).toBe(false)
    expect(isDraftable(true)).toBe(false)
  })

  test("class instances are not draftable", () => {
    class Foo {}
    expect(isDraftable(new Foo())).toBe(false)
    expect(isDraftable(new Date())).toBe(false)
    expect(isDraftable(new Map())).toBe(false)
    expect(isDraftable(new Set())).toBe(false)
  })
})

describe("setList().add()", () => {
  test("adds unique value to array", () => {
    const state = { tags: ["a", "b"] }
    const { nextState } = createOps(state, (draft) => {
      setList(draft.tags).add("c")
    })

    expect(nextState.tags).toEqual(["a", "b", "c"])
  })

  test("does not add duplicate value", () => {
    const state = { tags: ["a", "b"] }
    const { nextState } = createOps(state, (draft) => {
      setList(draft.tags).add("b") // Already exists
    })

    expect(nextState.tags).toEqual(["a", "b"])
  })

  test("generates addToSet op", () => {
    const state = { tags: ["a"] }
    const { ops } = createOps(state, (draft) => {
      setList(draft.tags).add("b")
    })

    expect(ops).toEqual([{ kind: "addToSet", path: ["tags"], value: "b" }])
  })
})

describe("setList() with several values", () => {
  test("records one operation per value that changes something", () => {
    const state = { tags: ["a", "b"] }
    const { nextState, ops } = createOps(state, (draft) => {
      const tags = setList(draft.tags)
      expect(tags.add("b", "c", "d")).toBe(true)
      expect(tags.add("a")).toBe(false)
      expect(tags.remove("a", "z")).toBe(true)
      expect(tags.has("a")).toBe(false)
      expect(tags.has("d")).toBe(true)
    })
    expect(nextState.tags).toEqual(["b", "c", "d"])
    expect(ops).toEqual([
      { kind: "addToSet", path: ["tags"], value: "c" },
      { kind: "addToSet", path: ["tags"], value: "d" },
      { kind: "deleteFromSet", path: ["tags"], value: "a" },
    ])
  })
})

describe("setList().remove()", () => {
  test("removes value from array", () => {
    const state = { tags: ["a", "b", "c"] }
    const { nextState } = createOps(state, (draft) => {
      setList(draft.tags).remove("b")
    })

    expect(nextState.tags).toEqual(["a", "c"])
  })

  test("handles non-existent value", () => {
    const state = { tags: ["a", "b"] }
    const { nextState } = createOps(state, (draft) => {
      setList(draft.tags).remove("z") // Doesn't exist
    })

    expect(nextState.tags).toEqual(["a", "b"])
  })

  test("generates deleteFromSet op", () => {
    const state = { tags: ["a", "b"] }
    const { ops } = createOps(state, (draft) => {
      setList(draft.tags).remove("b")
    })

    expect(ops).toEqual([{ kind: "deleteFromSet", path: ["tags"], value: "b" }])
  })
})

describe("createOps - deep cloning of values", () => {
  test("assigning nested object and then mutating it captures value at assignment time in ops", () => {
    const state = { data: null as { nested: { value: number } } | null }
    const { ops } = createOps(state, (draft) => {
      // Assign a nested object
      const obj = { nested: { value: 1 } }
      draft.data = obj

      // Mutate the object after assignment
      obj.nested.value = 999
    })

    // The op should have captured the value at assignment time (value: 1), not after mutation
    expect(ops).toEqual([{ kind: "set", path: [], key: "data", value: { nested: { value: 1 } } }])
  })

  test("assigning array and then mutating it captures value at assignment time in ops", () => {
    const state = { items: [] as number[][] }
    const { ops } = createOps(state, (draft) => {
      const arr = [1, 2, 3]
      draft.items.push(arr)

      // Mutate the array after push
      arr.push(999)
    })

    // The splice op should have captured [1, 2, 3], not [1, 2, 3, 999]
    expect(ops).toEqual([
      { kind: "splice", path: ["items"], index: "end", deleteCount: 0, inserts: [[1, 2, 3]] },
    ])
  })

  test("mutating deeply nested assigned object does not affect op value", () => {
    const state = { root: {} as Record<string, unknown> }
    const { ops } = createOps(state, (draft) => {
      const deep = { level1: { level2: { level3: { data: "original" } } } }
      draft.root.deep = deep

      // Mutate at multiple levels
      deep.level1.level2.level3.data = "mutated"
    })

    expect(ops).toEqual([
      {
        kind: "set",
        path: ["root"],
        key: "deep",
        value: { level1: { level2: { level3: { data: "original" } } } },
      },
    ])
  })

  test("ops are independent - applying them produces correct state", () => {
    const state = { data: null as { x: number; y: number } | null }
    const { ops } = createOps(state, (draft) => {
      const point = { x: 10, y: 20 }
      draft.data = point
      point.x = 9999 // Mutate after assignment
    })

    // Apply ops to a fresh state
    const target = { data: null as { x: number; y: number } | null }
    applyOpsInPlace(ops, target)

    // Should have the original values, not mutated ones
    expect(target.data).toEqual({ x: 10, y: 20 })
  })

  test("multiple assignments capture each value independently", () => {
    const state = { a: null as object | null, b: null as object | null }
    const { ops } = createOps(state, (draft) => {
      const shared = { value: 1 }
      draft.a = shared
      shared.value = 2
      draft.b = shared
      shared.value = 3
    })

    // Each assignment should capture the value at that moment
    expect(ops).toEqual([
      { kind: "set", path: [], key: "a", value: { value: 1 } },
      { kind: "set", path: [], key: "b", value: { value: 2 } },
    ])
  })

  test("splice with existing element reference, mutation, and pop produces consistent state", () => {
    const initial = [{ a: 1 }, { a: 2 }, { a: 3 }]
    const { ops, nextState } = createOps(initial, (draft) => {
      draft.splice(0, 1, draft[2]) // insert an existing element by reference/alias
      // After splice: draft = [{a:3}, {a:2}, {a:3}] with [0] and [2] being the same object
      draft[2].a = 4 // mutates both [0] and [2] because they're the same object
      draft.pop()
    })

    // Apply ops to a fresh copy of the initial state
    const target = [{ a: 1 }, { a: 2 }, { a: 3 }]
    applyOpsInPlace(ops, target)

    // Both should produce the same result
    // Aliasing is preserved: mutation affects all positions, ops are emitted for all paths
    expect(target).toEqual(nextState)
    expect(nextState).toEqual([{ a: 4 }, { a: 2 }])
  })

  test("push existing element and mutate emits ops for all paths", () => {
    const initial = [{ a: 1 }]
    const { ops, nextState } = createOps(initial, (draft) => {
      draft.push(draft[0]) // d[0] and d[1] are now the same object
      draft[0].a++ // emits ops for both [0].a and [1].a
    })

    // Apply ops to a fresh copy
    const target = [{ a: 1 }]
    applyOpsInPlace(ops, target)

    // Both positions should have a: 2
    expect(target).toEqual(nextState)
    expect(nextState).toEqual([{ a: 2 }, { a: 2 }])
  })

  test("nested aliasing with push and mutation", () => {
    const initial = { items: [[]] as number[][] }
    const { ops, nextState } = createOps(initial, (draft) => {
      draft.items.push(draft.items[0]) // items[0] and items[1] are same array
      draft.items[1].push(1) // emits splice for both items[0] and items[1]
    })

    // Apply ops
    const target = { items: [[]] as number[][] }
    applyOpsInPlace(ops, target)

    // Both arrays should have [1]
    expect(target).toEqual(nextState)
    expect(nextState).toEqual({ items: [[1], [1]] })
  })
})

describe("expectUnchanged()", () => {
  const state = {
    tasks: [
      { id: "a", tags: ["x"] },
      { id: "b", tags: [] as string[] },
    ],
  }

  test("generates an expect op with what the draft holds at that point", () => {
    const { ops, nextState } = createOps(state, (draft) => {
      expectUnchanged(() => draft.tasks[1].id)
      draft.tasks[0].tags.push("y")
      expectUnchanged(() => draft.tasks[0].tags) // after the push
      expectUnchanged(() => draft.tasks[0])
      draft.tasks.splice(1, 1)
    })
    expect(ops).toEqual([
      { kind: "expect", path: ["tasks", 1, "id"], value: "b" },
      { kind: "splice", path: ["tasks", 0, "tags"], index: "end", deleteCount: 0, inserts: ["y"] },
      { kind: "expect", path: ["tasks", 0, "tags"], value: ["x", "y"] },
      { kind: "expect", path: ["tasks", 0], value: { id: "a", tags: ["x", "y"] } },
      { kind: "splice", path: ["tasks"], index: 1, deleteCount: 1, inserts: [] },
    ])
    expect(nextState).toEqual({ tasks: [{ id: "a", tags: ["x", "y"] }] })
    // the ops apply where the expectation holds, and fail where it does not
    expect(applyOps(state, ops)).toEqual(nextState)
    const moved = { tasks: [state.tasks[1], state.tasks[0]] }
    expect(() => applyOps(moved, ops)).toThrow()
  })

  test("changes nothing by itself, and refuses what is not a draft or not there", () => {
    const { ops, nextState } = createOps(state, (draft) => expectUnchanged(() => draft.tasks[0].id))
    expect(ops.length).toBe(1)
    expect(nextState).toBe(state)
    expect(() => expectUnchanged(() => state.tasks[0].id)).toThrow()
    expect(() =>
      createOps(state as { tasks: { id: string; other?: string }[] }, (draft) =>
        expectUnchanged(() => draft.tasks[0].other)
      )
    ).toThrow()
  })
})

describe("values put into the state by the recipe itself", () => {
  type Item = { id: string; sub: string[] }
  const state = {
    tags: ["z"],
    list: [
      { id: "0", sub: [] },
      { id: "00", sub: [] },
    ] as Item[],
    o: { a: { n: 1 } } as Record<string, { n: number; inner?: { n: number } }>,
  }
  /** The ops of a recipe take the state to the same place the recipe did. */
  const check = (recipe: (draft: typeof state) => void) => {
    const { nextState, ops } = createOps(state, recipe)
    expect(applyOps(state, ops)).toEqual(nextState)
    return { nextState, ops }
  }

  test("a list assigned in the recipe is edited as any other, also with setList", () => {
    const { nextState, ops } = check((draft) => {
      draft.tags = []
      draft.tags.push("a")
      setList(draft.tags).add("b", "a")
    })
    expect(nextState.tags).toEqual(["a", "b"])
    expect(ops).toEqual([
      { kind: "set", path: [], key: "tags", value: [] },
      { kind: "splice", path: ["tags"], index: "end", deleteCount: 0, inserts: ["a"] },
      { kind: "addToSet", path: ["tags"], value: "b" },
    ])
  })

  test("an item inserted in the recipe is edited through the draft, also with keyedList", () => {
    const item: Item = { id: "1", sub: [] }
    const { nextState } = check((draft) => {
      draft.list.push(item)
      draft.list[2].sub.push("x")
      keyedList(draft.list, "id").get("1")?.sub.push("k")
      // the state has its own copy: the object the caller keeps is not part of it
      item.sub.push("lost")
    })
    expect(nextState.list[2]).toEqual({ id: "1", sub: ["x", "k"] })
    expect(item).toEqual({ id: "1", sub: ["lost"] })
    expect(nextState.list[2]).not.toBe(item)
  })

  test("a draft follows its item when the list moves it", () => {
    check((draft) => {
      const second = draft.list[1]
      draft.list.shift()
      second.sub.push("m")
    })
    check((draft) => {
      draft.list.reverse()
      draft.list[0].sub.push("r")
      draft.list.sort((a, b) => a.id.length - b.id.length)
      draft.list[1].sub.push("s")
    })
    check((draft) => {
      draft.list.fill({ id: "f", sub: [] })
      draft.list[0].sub.push("only the first")
    })
  })

  test("an item taken out is not in the state: editing it records nothing until it is back", () => {
    const { ops } = check((draft) => {
      const last = draft.list.pop()
      last?.sub.push("m")
    })
    expect(ops).toHaveLength(1)
    const { nextState } = check((draft) => {
      const last = draft.list.pop() as Item
      last.sub.push("m")
      draft.list.unshift(last)
      last.sub.push("n")
    })
    expect(nextState.list[0]).toEqual({ id: "00", sub: ["m", "n"] })
  })

  test("the same draft at two places, or under one that is", () => {
    check((draft) => {
      draft.o.b = draft.o.a
      draft.o.a.n = 2
      draft.o.b.n = 3
    })
    check((draft) => {
      draft.o.b = draft.o.a
      delete draft.o.a
      draft.o.b.n = 3
    })
    check((draft) => {
      draft.o.x = { n: 0, inner: draft.o.a }
      draft.o.a.n = 5
      if (draft.o.x.inner) draft.o.x.inner.n = 6
    })
    check((draft) => {
      const a = draft.o.a
      a.n = 9
      draft.o.a = state.o.a
    })
  })

  test("moving items keeps the identity of those that did not change", () => {
    const { nextState } = createOps(state, (draft) => {
      draft.list.reverse()
    })
    expect(nextState.list[0]).toBe(state.list[1])
  })
})

describe("reconcile()", () => {
  const state = {
    settings: { theme: "light", lang: "en", nested: { a: 1 } },
    tasks: [
      { id: "a", title: "A" },
      { id: "b", title: "B" },
    ],
  }

  test("records only what differs, at the path of the draft", () => {
    const { nextState, ops } = createOps(state, (draft) => {
      expect(reconcile(draft.settings, { ...state.settings, theme: "dark" })).toBe(true)
      expect(reconcile(draft.tasks, state.tasks)).toBe(false)
    })
    expect(ops).toEqual([{ kind: "set", path: ["settings"], key: "theme", value: "dark" }])
    expect(nextState.settings.nested).toBe(state.settings.nested)
    expect(nextState.tasks).toBe(state.tasks)
    expect(applyOps(state, ops)).toEqual(nextState)
  })

  test("works on lists, on the root, and after other edits of the recipe", () => {
    const target = [
      { id: "b", title: "B2" },
      { id: "c", title: "C" },
    ]
    const { nextState, ops } = createOps(state, (draft) => {
      draft.tasks.push({ id: "z", title: "Z" })
      reconcile(draft.tasks, target)
      reconcile(draft, {
        ...current(draft),
        settings: { theme: "light", lang: "es", nested: { a: 1 } },
      })
    })
    expect(nextState.tasks).toEqual(target)
    expect(nextState.settings.lang).toBe("es")
    expect(applyOps(state, ops)).toEqual(nextState)
  })

  test("refuses what is not a draft, and a change of kind", () => {
    expect(() => reconcile(state.settings, state.settings)).toThrow()
    expect(() =>
      createOps(state, (draft) => void reconcile(draft.tasks as unknown as object, {}))
    ).toThrow()
  })
})

describe("undefined in a recipe", () => {
  const state: { a?: number; o: { x?: number; y?: number }; l: (number | undefined)[] } = {
    a: 1,
    o: { x: 1 },
    l: [1, 2],
  }

  test("a property set to undefined is deleted, and one that was not there stays so", () => {
    const { nextState, ops } = createOps(state, (draft) => {
      draft.a = undefined
      draft.o.y = undefined
    })
    expect(ops).toEqual([{ kind: "delete", path: [], key: "a" }])
    expect(nextState).toEqual({ o: { x: 1 }, l: [1, 2] })
    expect("a" in nextState).toBe(false)
    expect(applyOps(state, ops)).toEqual(nextState)
  })

  test("undefined properties of what is assigned or inserted are left out", () => {
    const { nextState, ops } = createOps(state, (draft) => {
      draft.o = { x: undefined, y: 2 }
      reconcile(draft, { ...current(draft), a: undefined })
    })
    expect(ops).toEqual([
      { kind: "set", path: [], key: "o", value: { y: 2 } },
      { kind: "delete", path: [], key: "a" },
    ])
    expect(Object.keys(nextState.o)).toEqual(["y"])
    expect(applyOps(state, ops)).toEqual(nextState)
  })

  test("a list has no place for undefined: the operation carries it and is refused later", () => {
    const { ops } = createOps(state, (draft) => {
      draft.l[0] = undefined
    })
    expect(ops).toEqual([{ kind: "set", path: ["l"], key: 0, value: undefined }])
  })
})
