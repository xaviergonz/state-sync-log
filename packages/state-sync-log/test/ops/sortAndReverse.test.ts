import { describe, expect, it } from "vitest"
import {
  applyOps,
  createOps,
  type StateSyncLogOp,
  type StateSyncLogSortListKey,
  sortList,
} from "../../src/index"
import { applyOpsCopyOnWrite } from "../../src/ops/applyOps"

type Task = { id: string; title: string; due?: number; tags?: string[] }

// lists of anything: `by` may read any property
const sortedBy = (list: unknown[], ...keys: StateSyncLogSortListKey<any>[]) =>
  createOps({ list }, (d) => {
    sortList(d.list as any[], ...keys)
  }).nextState.list

describe("sortList", () => {
  it("sorts by the first key, and those that tie by the next one", () => {
    const base = {
      tasks: [
        { id: "a", title: "write", due: 2 },
        { id: "b", title: "Read", due: 1 },
        { id: "c", title: "plan", due: 2 },
        { id: "d", title: "zip", due: 1 },
      ] as Task[],
    }
    const { nextState, ops } = createOps(base, (d) => {
      sortList(
        d.tasks,
        { by: (t) => t.due },
        { by: (t) => t.title, order: "desc", caseInsensitive: true }
      )
    })
    expect(nextState.tasks.map((t) => t.id)).toEqual(["d", "b", "a", "c"])
    expect(ops).toEqual([
      {
        kind: "sort",
        path: ["tasks"],
        by: [{ path: ["due"] }, { path: ["title"], order: "desc", caseInsensitive: true }],
      },
    ])
    expect(applyOps(base, ops)).toEqual(nextState)
  })

  it("sorts the list that others changed meanwhile, with what they added and edited", () => {
    const base = {
      tasks: [
        { id: "a", title: "a", due: 1 },
        { id: "b", title: "b", due: 2 },
      ] as Task[],
    }
    // sorted already here: the op is written down all the same
    const { ops } = createOps(base, (d) => {
      sortList(d.tasks, { by: (t) => t.due })
    })
    expect(ops).toHaveLength(1)
    const theirs = {
      tasks: [
        { id: "a", title: "a", due: 1 },
        { id: "b", title: "b", due: -1 },
        { id: "c", title: "c", due: 0 },
      ],
    }
    expect(applyOps(theirs, ops).tasks.map((t) => t.id)).toEqual(["b", "c", "a"])
  })

  it("sorts what the recipe changed before it", () => {
    const base = {
      tasks: [
        { id: "a", title: "a", due: 1 },
        { id: "b", title: "b", due: 2 },
      ],
    }
    const { nextState, ops } = createOps(base, (d) => {
      d.tasks[0].due = 3
      sortList(d.tasks, { by: (t) => t.due })
    })
    expect(nextState.tasks.map((t) => t.id)).toEqual(["b", "a"])
    expect(applyOps(base, ops)).toEqual(nextState)
  })

  it("keeps a draft the recipe holds pointing at its item", () => {
    const base = {
      tasks: [
        { id: "a", title: "a", due: 2 },
        { id: "b", title: "b", due: 1 },
      ],
    }
    const { nextState, ops } = createOps(base, (d) => {
      const a = d.tasks[0]
      sortList(d.tasks, { by: (t) => t.due })
      a.title = "edited"
    })
    expect(nextState.tasks).toEqual([
      { id: "b", title: "b", due: 1 },
      { id: "a", title: "edited", due: 2 },
    ])
    expect(applyOps(base, ops)).toEqual(nextState)
  })

  it("compares null, booleans, numbers, strings, lists and objects in that order", () => {
    const list = ["b", 2, null, { x: 1 }, true, [1], false, 1, "B", "a", [0], -0, 0]
    expect(sortedBy(list, {})).toEqual([
      null,
      false,
      true,
      -0,
      0,
      1,
      2,
      "B",
      "a",
      "b",
      [1],
      [0],
      { x: 1 },
    ])
    expect(sortedBy(list, { caseInsensitive: true }).slice(7, 10)).toEqual(["a", "b", "B"])
    expect(sortedBy(list, { order: "desc" })).toEqual([
      { x: 1 },
      [1],
      [0],
      "b",
      "a",
      "B",
      2,
      1,
      -0,
      0,
      true,
      false,
      null,
    ])
  })

  it("takes as the same letter only A to Z and a to z, when the case does not count", () => {
    expect(sortedBy(["é", "É", "b", "A"], { caseInsensitive: true })).toEqual(["A", "b", "É", "é"])
  })

  it("puts last the items that have nothing at the key, in either order", () => {
    const list = [{ due: 2 }, {}, { due: 1 }, { due: null }, "text", { due: 3 }]
    expect(sortedBy(list, { by: (t) => t.due })).toEqual([
      { due: null },
      { due: 1 },
      { due: 2 },
      { due: 3 },
      {},
      "text",
    ])
    expect(sortedBy(list, { by: (t) => t.due, order: "desc" })).toEqual([
      { due: 3 },
      { due: 2 },
      { due: 1 },
      { due: null },
      {},
      "text",
    ])
  })

  it("reaches inside the items by keys and positions, and a position of an object is its key", () => {
    const list = [{ tags: ["b"] }, { tags: [] }, { tags: ["a"] }, { tags: { 0: "0" } }]
    expect(sortedBy(list, { by: (t) => t.tags[0] })).toEqual([
      { tags: { 0: "0" } },
      { tags: ["a"] },
      { tags: ["b"] },
      { tags: [] },
    ])
  })

  it("writes down the path that `by` reads, and the item itself for one that reads nothing", () => {
    type Row = { meta?: { due: number }; dates: string[] }
    const { ops } = createOps({ rows: [] as Row[], tags: ["b", "a"] }, (d) => {
      sortList(d.rows, { by: (r) => r.meta?.due }, { by: (r) => r.dates[0] })
      sortList(d.tags)
      sortList(d.tags, { by: (tag) => tag, order: "desc" })
    })
    expect(ops.map((op) => op.kind === "sort" && op.by)).toEqual([
      [{ path: ["meta", "due"] }, { path: ["dates", "0"] }],
      [{ path: [] }],
      [{ path: [], order: "desc" }],
    ])
  })

  it("throws on a `by` that does more than read a path, also on an empty list", () => {
    const notAPath = [
      (t: any) => t.due ?? 0,
      (t: any) => t.a || t.b,
      (t: any) => !t.done,
      (t: any) => (t.a ? t.a : t.b),
      (t: any) => ("a" in t ? t.a : t.b),
      (t: any) => t.title.toLowerCase(),
      (t: any) => `${t.title}`,
      (t: any) => t.n + 1,
      (t: any) => t.n === 1,
      (t: any) => Object.keys(t),
      (t: any) => t.__proto__,
      (t: any) => {
        t.n = 1
        return t.n
      },
      "due",
    ]
    for (const by of notAPath) {
      expect(() =>
        createOps({ list: [] as any[] }, (d) => {
          sortList(d.list, { by: by as never })
        })
      ).toThrow("sortList(): `by` has to return what it reads from the item")
    }
  })

  it("types only paths, with `?.` where there may be nothing", () => {
    type Row = { title: string; due?: number; meta?: { due: number }; dates: string[] }
    // only type-checked
    const typed = (rows: Row[], tags: string[]) => {
      sortList(rows, { by: (r) => r.meta?.due }, { by: (r) => r.dates[0] })
      sortList(tags)
      // @ts-expect-error a list of objects needs a `by`
      sortList(rows)
      // @ts-expect-error a list of objects needs a `by`
      sortList(rows, { order: "desc" })
      // @ts-expect-error `meta` may be missing
      sortList(rows, { by: (r) => r.meta.due })
      // @ts-expect-error a value in place of a missing one
      sortList(rows, { by: (r) => r.due ?? 0 })
      // @ts-expect-error a length is not a key
      sortList(rows, { by: (r) => r.dates.length })
      // @ts-expect-error a call
      sortList(rows, { by: (r) => r.title.toLowerCase() })
      // @ts-expect-error a key the items do not have
      sortList(rows, { by: (r) => r.nope })
    }
    expect(typed).toBeTypeOf("function")
  })

  it("gives the order of a stable sort, for lists of any length", () => {
    let seed = 7
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648
      return seed / 2147483648
    }
    for (let round = 0; round < 200; round++) {
      const list = Array.from({ length: Math.floor(random() * 40) }, (_, i) => ({
        k: Math.floor(random() * 5),
        i,
      }))
      const expected = [...list].sort((a, b) => b.k - a.k)
      expect(sortedBy(list, { by: (t) => t.k, order: "desc" })).toEqual(expected)
    }
  })

  it("throws on keys that are not keys of a sort", () => {
    expect(() =>
      createOps({ list: [1] }, (d) => {
        sortList(d.list, { order: "up" as never })
      })
    ).toThrow("sortList: invalid keys")
    expect(() => sortList([1, 2], {})).toThrow("sortList() can only be used on draft arrays")
  })
})

describe("the sort op", () => {
  it("leaves the items as they are, in the new order, in one splice of the whole list", () => {
    const base = { list: [{ n: 3 }, { n: 1 }, { n: 2 }] }
    const op: StateSyncLogOp = { kind: "sort", path: ["list"], by: [{ path: ["n"] }] }
    const { state, resolvedOps, inverseOps } = applyOpsCopyOnWrite(base, [op])
    expect(state.list).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }])
    expect(state.list[0]).toBe(base.list[1])
    expect(resolvedOps).toEqual([
      {
        kind: "splice",
        path: ["list"],
        index: 0,
        deleteCount: 3,
        inserts: [base.list[1], base.list[2], base.list[0]],
        removed: base.list,
      },
    ])
    expect(applyOps(state, inverseOps as StateSyncLogOp[])).toEqual(base)
  })

  it("reads from a list only a position in it", () => {
    const sorted = (path: string[], list: unknown[]) =>
      applyOps({ list }, [{ kind: "sort", path: ["list"], by: [{ path }] }]).list
    // a list has its own "length", and "01" is not how a position is written
    expect(sorted(["tags", "length"], [{ tags: [1, 2] }, { tags: { length: 1 } }])).toEqual([
      { tags: { length: 1 } },
      { tags: [1, 2] },
    ])
    expect(sorted(["tags", "01"], [{ tags: [1, 2] }, { tags: { "01": 1 } }])).toEqual([
      { tags: { "01": 1 } },
      { tags: [1, 2] },
    ])
    expect(sorted(["tags", "1"], [{ tags: [3, 2] }, { tags: [3] }, { tags: [0, 1] }])).toEqual([
      { tags: [0, 1] },
      { tags: [3, 2] },
      { tags: [3] },
    ])
  })

  it("changes nothing on a list that is in order already", () => {
    const base = { list: [0, -0, 1, 1, 2] }
    const { state, resolvedOps } = applyOpsCopyOnWrite(base, [
      { kind: "sort", path: ["list"], by: [{ path: [] }] },
    ])
    expect(state).toBe(base)
    expect(resolvedOps).toEqual([])
  })

  it("fails on keys that are not keys of a sort, the same on every client", () => {
    const fails = (by: unknown) =>
      expect(() =>
        applyOps({ list: [2, 1] }, [{ kind: "sort", path: ["list"], by } as StateSyncLogOp])
      ).toThrow("invalid sort")
    fails([])
    fails(undefined)
    fails([{ path: [], extra: 1 }])
    fails([{ path: [0] }])
    fails([{ path: ["__proto__"] }])
    fails([{ path: [], order: "up" }])
    fails([{ path: [], caseInsensitive: 1 }])
    fails(Array.from({ length: 17 }, () => ({ path: [] })))
    expect(() =>
      applyOps({ list: {} }, [{ kind: "sort", path: ["list"], by: [{ path: [] }] }])
    ).toThrow("sort requires an array container")
  })
})

describe("reverse", () => {
  it("is written down as a reverse, which reverses the list as it is when it is applied", () => {
    const base = { list: ["a", "b"] }
    const { nextState, ops } = createOps(base, (d) => {
      d.list.reverse()
    })
    expect(nextState.list).toEqual(["b", "a"])
    expect(ops).toEqual([{ kind: "reverse", path: ["list"] }])
    expect(applyOps({ list: ["a", "b", "c"] }, ops).list).toEqual(["c", "b", "a"])
  })

  it("keeps a draft the recipe holds pointing at its item", () => {
    const base = { list: [{ n: 1 }, { n: 2 }, { n: 3 }] }
    const { nextState, ops } = createOps(base, (d) => {
      const first = d.list[0]
      d.list.reverse()
      first.n = 10
      d.list[0].n = 30
    })
    expect(nextState.list).toEqual([{ n: 30 }, { n: 2 }, { n: 10 }])
    expect(applyOps(base, ops)).toEqual(nextState)
  })

  it("leaves the items as they are, and changes nothing where the order does not change", () => {
    const base = { list: [{ n: 1 }, { n: 2 }], one: [{ n: 1 }], same: [1, 1] }
    const { state, resolvedOps } = applyOpsCopyOnWrite(base, [
      { kind: "reverse", path: ["one"] },
      { kind: "reverse", path: ["same"] },
    ])
    expect(state).toBe(base)
    expect(resolvedOps).toEqual([])
    const reversed = applyOpsCopyOnWrite(base, [{ kind: "reverse", path: ["list"] }]).state
    expect(reversed.list[0]).toBe(base.list[1])
  })
})
