import { describe, expect, it } from "vitest"
import {
  applyOps,
  createOps,
  draft,
  expectUnchanged,
  failValidation,
  keyedList,
  StateSyncLogDoc,
  type StateSyncLogOp,
  StateSyncLogStore,
  update,
} from "../../src/index"
import { flakyConnection, settle } from "../utils"

type Task = { id: string; title: string; tags: string[]; sub?: { n: number } }
type Board = { tasks: Task[]; names: string[] }

const task = (id: string): Task => ({ id, title: `task ${id}`, tags: [] })
const board = (...ids: string[]): Board => ({ tasks: ids.map(task), names: [] })
const idsOf = (state: Board) => state.tasks.map((t) => t.id)

describe("item keys in ops", () => {
  it("reach the item wherever it is, and fail when it is gone", () => {
    const ops: StateSyncLogOp[] = [
      { kind: "set", path: ["tasks", { id: "b" }], key: "title", value: "renamed" },
      {
        kind: "splice",
        path: ["tasks", { id: "b" }, "tags"],
        index: 0,
        deleteCount: 0,
        inserts: ["x"],
      },
      { kind: "expect", path: ["tasks", { id: "c" }, "title"], value: "task c" },
    ]
    for (const state of [board("a", "b", "c"), board("c", "x", "y", "b")]) {
      const next = applyOps(state, ops)
      const at = idsOf(state).indexOf("b")
      expect(next.tasks[at]).toEqual({ id: "b", title: "renamed", tags: ["x"] })
      expect(next.tasks.filter((t, i) => t !== state.tasks[i]).length).toBe(1)
    }
    expect(() => applyOps(board("a", "c"), ops)).toThrow(
      expect.objectContaining({ code: "opError" })
    )
    // not a list, a key of another type, more than one property
    for (const path of [
      ["names", { id: "b" }],
      [{ id: "b" }],
      ["tasks", { id: "b", title: "x" }],
    ]) {
      const op = { kind: "set", path, key: "title", value: "x" } as StateSyncLogOp
      expect(() => applyOps(board("a", "b"), [op])).toThrow()
    }
  })

  it("place a splice at an item, or after it", () => {
    const state = board("a", "b", "c")
    const splice = (index: unknown, deleteCount: number, ...ids: string[]) =>
      idsOf(
        applyOps(state, [
          {
            kind: "splice",
            path: ["tasks"],
            index,
            deleteCount,
            inserts: ids.map(task),
          } as StateSyncLogOp,
        ])
      )
    expect(splice({ id: "b" }, 1)).toEqual(["a", "c"])
    expect(splice({ id: "b" }, 0, "x")).toEqual(["a", "x", "b", "c"])
    expect(splice({ after: { id: "b" } }, 0, "x", "y")).toEqual(["a", "b", "x", "y", "c"])
    expect(splice({ after: { id: "c" } }, 0, "x")).toEqual(["a", "b", "c", "x"])
    expect(() => splice({ id: "gone" }, 1)).toThrow()
    expect(() => splice({ after: { id: "gone" } }, 0, "x")).toThrow()
    expect(() => splice({ after: 1 }, 0, "x")).toThrow()
  })

  it("take the first of two items with the same key", () => {
    const state = {
      tasks: [task("a"), task("dup"), { ...task("dup"), title: "second" }],
      names: [],
    }
    const next = applyOps(state, [
      { kind: "splice", path: ["tasks"], index: { id: "dup" }, deleteCount: 1, inserts: [] },
    ])
    expect(next.tasks.map((t) => t.title)).toEqual(["task a", "second"])
  })
})

describe("keyedList()", () => {
  it("writes edits, removals and insertions by key", () => {
    const state = board("a", "b", "c")
    const { ops, nextState } = createOps(state, (draft) => {
      const tasks = keyedList(draft.tasks, "id")
      const b = tasks.get("b")
      if (!b) throw new Error("unreachable")
      b.title = "renamed"
      b.tags.push("x")
      b.sub = { n: 1 }
      expectUnchanged(() => b.title)
      expect(tasks.get("gone")).toBeUndefined()
      expect(tasks.has("c") && !tasks.has("gone")).toBe(true)
      expect(tasks.remove("a")).toBe(true)
      expect(tasks.remove("gone")).toBe(false)
      // after the removal b is the first one, and its edits still say "b"
      b.title = "again"
      tasks.insertAfter("b", task("x"), task("y"))
      tasks.insertBefore("b", task("w"))
    })
    const b = { id: "b" }
    expect(ops).toEqual([
      { kind: "set", path: ["tasks", b], key: "title", value: "renamed" },
      { kind: "splice", path: ["tasks", b, "tags"], index: "end", deleteCount: 0, inserts: ["x"] },
      { kind: "set", path: ["tasks", b], key: "sub", value: { n: 1 } },
      { kind: "expect", path: ["tasks", b, "title"], value: "renamed" },
      { kind: "splice", path: ["tasks"], index: { id: "a" }, deleteCount: 1, inserts: [] },
      { kind: "set", path: ["tasks", b], key: "title", value: "again" },
      {
        kind: "splice",
        path: ["tasks"],
        index: { after: b },
        deleteCount: 0,
        inserts: [task("x"), task("y")],
      },
      { kind: "splice", path: ["tasks"], index: b, deleteCount: 0, inserts: [task("w")] },
    ])
    expect(idsOf(nextState)).toEqual(["w", "b", "x", "y", "c"])
    // what the recipe saw is what the ops do
    expect(applyOps(state, ops)).toEqual(nextState)
    // and they do the same to a list that others reordered meanwhile
    const moved = applyOps(
      { ...state, tasks: [state.tasks[2], state.tasks[1], state.tasks[0]] },
      ops
    )
    expect(idsOf(moved)).toEqual(["c", "w", "b", "x", "y"])
    expect(moved.tasks[2]).toEqual(nextState.tasks[1])
  })

  it("moves an item next to another", () => {
    const state = board("a", "b", "c", "d")
    const move = (key: string, to: { before: string } | { after: string }) => {
      const { ops, nextState } = createOps(state, (draft) =>
        keyedList(draft.tasks, "id").move(key, to)
      )
      expect(applyOps(state, ops)).toEqual(nextState)
      return idsOf(nextState)
    }
    expect(move("a", { after: "c" })).toEqual(["b", "c", "a", "d"])
    expect(move("d", { before: "a" })).toEqual(["d", "a", "b", "c"])
    expect(move("b", { after: "b" })).toEqual(["a", "b", "c", "d"])
    expect(() => move("gone", { after: "a" })).toThrow()
    expect(() => move("a", { after: "gone" })).toThrow()
  })

  it("follows a key that the recipe changes, and refuses what is not a draft list", () => {
    const state = board("a", "b")
    const { ops, nextState } = createOps(state, (draft) => {
      const b = keyedList(draft.tasks, "id").get("b")
      if (!b) throw new Error("unreachable")
      b.id = "b2"
      b.title = "renamed"
    })
    expect(ops).toEqual([
      { kind: "set", path: ["tasks", { id: "b" }], key: "id", value: "b2" },
      { kind: "set", path: ["tasks", { id: "b2" }], key: "title", value: "renamed" },
    ])
    expect(applyOps(state, ops)).toEqual(nextState)
    expect(() => keyedList(state.tasks, "id")).toThrow()
    // @ts-expect-error tags is not a string or a number
    createOps(state, (draft) => void keyedList(draft.tasks, "tags"))
  })
})

describe("keyed edits through a document", () => {
  it("land on the right item when others moved the list, where positions would not", async () => {
    const store = new StateSyncLogStore()
    const storeDoc = await store.createDoc<Board>({ initialState: board("a", "b", "c") })
    const validate = (state: Board) => {
      if (state.tasks.some((t) => t.title === "")) failValidation()
      if (state.tasks.length >= 10) failValidation()
    }
    const aliceConnection = flakyConnection(storeDoc)
    const alice = await StateSyncLogDoc.load<Board>({
      connection: aliceConnection,
      validate,
    })
    const bob = await StateSyncLogDoc.load<Board>({
      connection: storeDoc.createConnection(),
      validate,
    })
    const rejected: string[] = []
    alice.subscribeTxRejected((event) => rejected.push(`${event.reason}: ${event.message}`))

    aliceConnection.setOnline(false)
    update(() => {
      const c = keyedList(draft(alice).tasks, "id").get("c")
      if (c) c.title = "by key"
    })
    update(() => {
      draft(alice).tasks[1].title = "by position" // b, as Alice sees it
    })
    const gone = update(() => {
      keyedList(draft(alice).tasks, "id").insertAfter("a", task("next to a"))
    })!
    // meanwhile
    update(() => {
      const root = draft(bob)
      root.tasks.unshift(task("new"))
      keyedList(root.tasks, "id").remove("a")
    })
    await bob.whenSynced()
    const outcome = gone.whenDecided()
    aliceConnection.setOnline(true)
    await alice.whenSynced()
    await settle()

    expect(alice.getState()).toStrictEqual(bob.getState())
    const titles = Object.fromEntries(alice.getState().tasks.map((t) => [t.id, t.title]))
    expect(titles).toEqual({
      new: "task new",
      b: "by position", // by luck: one in, one out before it
      c: "by key",
    })
    expect(await outcome).toMatchObject({ kind: "rejected", reason: "opError" })
    expect(rejected.length).toBe(1)
  })
})
