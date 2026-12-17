import { describe, expect, it } from "vitest"
import {
  applyOps,
  createOps,
  editText,
  expectUnchanged,
  increment,
  isStateSyncLogError,
  keyedList,
  replace,
  type StateSyncLogDraft,
  setIf,
  setIfMissing,
  setList,
  sortList,
} from "../../src/index"

type Sub = { id: string; n: number }
type Task = { id: string; title: string; n: number; note?: string; tags: string[]; subs: Sub[] }
type Board = { tasks: Task[]; other: Task[]; pinned: Task | null }

const task = (id: string, title = `task ${id}`): Task => ({
  id,
  title,
  n: 1,
  note: "note",
  tags: ["q", "p"],
  subs: [
    { id: "s1", n: 1 },
    { id: "s2", n: 2 },
  ],
})
const board = (...tasks: Task[]): Board => ({ tasks, other: [], pinned: null })
const titles = (state: Board) => state.tasks.map((t) => t.title)

/** The error a recipe gets when it edits an item that is not the first one with its key. */
function expectNotFirst(error: unknown, key: string) {
  expect(error).toBeInstanceOf(Error)
  // it depends on the recipe, not on what others did
  expect(isStateSyncLogError(error)).toBe(false)
  expect((error as Error).message).toContain(`"${key}"`)
  expect((error as Error).message).toContain("not the first one with that key")
}

function expectThrowsNotFirst(
  base: Board,
  key: string,
  recipe: (d: StateSyncLogDraft<Board>) => void
) {
  let error: unknown
  try {
    createOps(base, recipe)
  } catch (e) {
    error = e
  }
  expectNotFirst(error, key)
}

// one of each way to get there; the edits that throw are all in the next block
describe("an edit of a keyed item that is not the first one with its key throws", () => {
  it("when it took the key of another item", () => {
    expectThrowsNotFirst(board(task("a"), task("b")), "a", (d) => {
      const b = keyedList(d.tasks, "id").get("b")!
      b.id = "a"
      b.title = "new"
    })
  })

  it("when an item before it took its key", () => {
    expectThrowsNotFirst(board(task("a"), task("b")), "b", (d) => {
      const b = keyedList(d.tasks, "id").get("b")!
      d.tasks[0].id = "b"
      b.title = "new"
    })
  })

  it("when a reorder put the other item with its key before it", () => {
    expectThrowsNotFirst(board(task("b", "first"), task("b", "second")), "b", (d) => {
      const b = keyedList(d.tasks, "id").get("b")!
      d.tasks.reverse()
      b.title = "new"
    })
  })
})

/** Edits of a keyed item `a`, or of what it holds, each one with an op. */
const editsOfA: [string, (a: StateSyncLogDraft<Task>) => void][] = [
  [
    "set",
    (a) => {
      a.title = "new"
    },
  ],
  [
    "delete",
    (a) => {
      delete a.note
    },
  ],
  ["increment", (a) => increment(() => a.n)],
  ["setIf", (a) => setIf(() => a.n, { "==": 1 }, 5)],
  ["setIfMissing", (a) => setIfMissing(() => a.subs[0], { id: "s0", n: 0 })],
  ["expectUnchanged", (a) => expectUnchanged(() => a.title)],
  ["editText", (a) => editText(() => a.title).set("new")],
  ["replace of the item", (a) => replace(a, task("a", "replaced"))],
  ["push", (a) => a.tags.push("x")],
  ["pop", (a) => a.tags.pop()],
  ["shift", (a) => a.tags.shift()],
  ["unshift", (a) => a.tags.unshift("x")],
  ["splice", (a) => a.tags.splice(0, 1, "x", "y")],
  ["reverse", (a) => a.tags.reverse()],
  ["sort", (a) => a.tags.sort()],
  [
    "length",
    (a) => {
      a.tags.length = 1
    },
  ],
  ["fill", (a) => a.tags.fill("x")],
  ["copyWithin", (a) => a.tags.copyWithin(0, 1)],
  ["index", (a) => (a.tags[0] = "x")],
  ["sortList", (a) => sortList(a.tags)],
  ["setList add", (a) => setList(a.tags).add("x")],
  ["setList remove", (a) => setList(a.tags).remove("p")],
  ["replace of a list", (a) => replace(a.tags, ["x"])],
  ["keyedList move", (a) => keyedList(a.subs, "id").move("s1", { after: "s2" })],
  ["keyedList remove", (a) => keyedList(a.subs, "id").remove("s1")],
  ["keyedList insert", (a) => keyedList(a.subs, "id").insertAfter("s1", { id: "s3", n: 3 })],
  [
    "edit of a keyed item in it",
    (a) => {
      keyedList(a.subs, "id").get("s2")!.n = 5
    },
  ],
]

/** Ways to make `a` an item that is not the first one with its key. */
const shadowings: [string, (d: StateSyncLogDraft<Board>, a: StateSyncLogDraft<Task>) => void][] = [
  ["also later in the list", (d, a) => d.tasks.push(a)],
  ["after another item with its key", (d) => d.tasks.unshift(task("a", "inserted"))],
]

describe.each(shadowings)("an edit that throws changes nothing (item %s)", (_, shadow) => {
  it.each(editsOfA)("%s", (_name, edit) => {
    const base = board(task("a", "old"), task("b"))
    let error: unknown
    const { nextState, ops } = createOps(base, (d) => {
      const a = keyedList(d.tasks, "id").get("a")!
      shadow(d, a)
      try {
        edit(a)
      } catch (e) {
        error = e
      }
    })
    expectNotFirst(error, "a")
    // the item is the one it was, not even copied, and the ops do what the recipe saw
    expect(nextState.tasks.find((t) => t.title === "old")).toBe(base.tasks[0])
    expect(applyOps(base, ops)).toEqual(nextState)
  })
})

it("a push that throws on an invalid item changes nothing", () => {
  const base = board(task("a"))
  let error: unknown
  const { nextState, ops } = createOps(base, (d) => {
    try {
      d.tasks.push(task("b"), JSON.parse('{"__proto__": 1}'))
    } catch (e) {
      error = e
    }
  })
  expect(isStateSyncLogError(error, "invalidValue")).toBe(true)
  expect(nextState).toEqual(base)
  expect(ops).toEqual([])
})

describe("what keeps working", () => {
  it("an item that is at two places of its list by position", () => {
    const base = board(task("a"), task("b"))
    const { nextState, ops } = createOps(base, (d) => {
      d.tasks.push(d.tasks[0])
      d.tasks[0].title = "new"
    })
    expect(titles(nextState)).toEqual(["new", "task b", "new"])
    expect(ops.filter((op) => op.kind === "set").map((op) => op.path)).toEqual([
      ["tasks", 0],
      ["tasks", 2],
    ])
    expect(applyOps(base, ops)).toEqual(nextState)
  })

  it("a keyed item also put outside its list", () => {
    const base = board(task("a"), task("b"))
    const { nextState, ops } = createOps(base, (d) => {
      const a = keyedList(d.tasks, "id").get("a")!
      d.pinned = a
      d.other.push(a)
      a.title = "new"
    })
    expect(nextState.tasks[0].title).toBe("new")
    expect(nextState.pinned?.title).toBe("new")
    expect(nextState.other[0].title).toBe("new")
    expect(applyOps(base, ops)).toEqual(nextState)
  })

  it("an item of a list that is at two places", () => {
    const base = board(task("a"), task("b"))
    const { nextState, ops } = createOps(base, (d) => {
      const b = keyedList(d.tasks, "id").get("b")!
      d.other = d.tasks
      b.title = "new"
    })
    expect(titles(nextState)).toEqual(["task a", "new"])
    expect(nextState.other).toEqual(nextState.tasks)
    expect(applyOps(base, ops)).toEqual(nextState)
  })

  it("keyed items swapped by destructuring", () => {
    const base = board(task("a"), task("b"))
    const { nextState, ops } = createOps(base, (d) => {
      const tasks = keyedList(d.tasks, "id")
      const a = tasks.get("a")!
      const b = tasks.get("b")!
      ;[d.tasks[0], d.tasks[1]] = [d.tasks[1], d.tasks[0]]
      a.title = "new a"
      b.title = "new b"
    })
    expect(titles(nextState)).toEqual(["new b", "new a"])
    expect(applyOps(base, ops)).toEqual(nextState)
  })

  it("a move by hand that removes the item before it is edited", () => {
    const base = board(task("a"), task("b"))
    const { nextState, ops } = createOps(base, (d) => {
      const tasks = keyedList(d.tasks, "id")
      const a = tasks.get("a")!
      d.tasks.push(a)
      tasks.remove("a")
      a.title = "new"
    })
    expect(titles(nextState)).toEqual(["task b", "new"])
    expect(ops.filter((op) => op.kind === "set")).toEqual([
      { kind: "set", path: ["tasks", { id: "a" }], key: "title", value: "new" },
    ])
    expect(applyOps(base, ops)).toEqual(nextState)
  })

  it("a move and replacements written as the docs show", () => {
    const base = board(task("t3"), task("t4"), task("t7"))
    const newT3 = task("t3", "new t3")
    const newT4 = task("t4", "new t4")
    const { nextState, ops } = createOps(base, (d) => {
      const tasks = keyedList(d.tasks, "id")
      const t7 = tasks.get("t7")!
      d.tasks.push(t7)
      expect(() => {
        t7.title = "x"
      }).toThrow("not the first one with that key")
      tasks.remove("t7")
      t7.title = "moved"
      replace(tasks.get("t3")!, newT3)
      tasks.remove("t4")
      tasks.insertAfter("t3", newT4)
    })
    expect(titles(nextState)).toEqual(["new t3", "new t4", "moved"])
    expect(applyOps(base, ops)).toEqual(nextState)
  })

  it("an edit of the first of two items with the same key already in the state", () => {
    const base = board(task("a", "first"), task("a", "second"))
    const { nextState, ops } = createOps(base, (d) => {
      keyedList(d.tasks, "id").get("a")!.title = "new"
    })
    expect(titles(nextState)).toEqual(["new", "second"])
    expect(applyOps(base, ops)).toEqual(nextState)
  })

  it("an edit of another item while one is not the first with its key", () => {
    const base = board(task("a"), task("b"))
    const { nextState, ops } = createOps(base, (d) => {
      const tasks = keyedList(d.tasks, "id")
      const a = tasks.get("a")!
      const b = tasks.get("b")!
      d.tasks.push(a)
      b.title = "new"
      d.tasks.push(b)
      d.tasks.pop()
      b.tags.push("x")
    })
    expect(titles(nextState)).toEqual(["task a", "new", "task a"])
    expect(nextState.tasks[1].tags).toEqual(["q", "p", "x"])
    expect(applyOps(base, ops)).toEqual(nextState)
  })

  it("an edit of a keyed item that is no longer in the state records nothing", () => {
    const base = board(task("a"), task("b"))
    const { nextState, ops } = createOps(base, (d) => {
      const b = keyedList(d.tasks, "id").get("b")!
      d.tasks.unshift(task("b", "inserted"))
      d.tasks = []
      b.title = "new"
    })
    expect(nextState.tasks).toEqual([])
    expect(ops.some((op) => op.kind === "set" && op.key === "title")).toBe(false)
    expect(applyOps(base, ops)).toEqual(nextState)
  })
})
