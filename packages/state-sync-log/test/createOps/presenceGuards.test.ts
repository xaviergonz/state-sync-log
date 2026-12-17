import { describe, expect, it } from "vitest"
import {
  applyOps,
  check,
  createOps,
  draft,
  expectMissing,
  expectPresent,
  keyedList,
  StateSyncLogDoc,
  StateSyncLogError,
  StateSyncLogStore,
  update,
} from "../../src/index"
import { settle } from "../utils"

type Task = { id: string; title: string }
type Board = {
  userByName: Record<string, string>
  projects: Record<string, { name: string }>
  tasks: Task[]
}

const board = (): Board => ({
  userByName: { ana: "u1" },
  projects: { p1: { name: "home" } },
  tasks: [
    { id: "a", title: "bread" },
    { id: "b", title: "milk" },
  ],
})

const opError = (message: string) => new StateSyncLogError("opError", message)

describe("expectMissing() and expectPresent() of a property", () => {
  it("record a guard of the property, and change nothing", () => {
    const base = board()
    const { nextState, ops } = createOps(base, (root) => {
      expectMissing(() => root.userByName.luis)
      expectPresent(() => root.projects.p1)
    })
    expect(nextState).toBe(base)
    expect(ops).toEqual([
      { kind: "expectMissing", path: ["userByName"], key: "luis" },
      { kind: "expectPresent", path: ["projects"], key: "p1" },
    ])
  })

  it("guards hold on the state they were made on, and fail the ops where they do not", () => {
    const { ops } = createOps(board(), (root) => {
      expectMissing(() => root.userByName.luis)
      root.userByName.luis = "u2"
    })
    expect(applyOps(board(), ops).userByName).toEqual({ ana: "u1", luis: "u2" })
    const taken = { ...board(), userByName: { ana: "u1", luis: "u3" } }
    expect(() => applyOps(taken, ops)).toThrow(StateSyncLogError)
  })

  it("throw an opError when what they expect is already not so", () => {
    const attempt = (recipe: (root: Board) => void) => () => createOps(board(), recipe)
    expect(attempt((root) => expectMissing(() => root.userByName.ana))).toThrow(
      opError('expectMissing(): there is something at "ana"')
    )
    expect(attempt((root) => expectPresent(() => root.projects.p2))).toThrow(
      opError('expectPresent(): there is nothing at "p2"')
    )
  })

  it("take a property of an object, not an item of a list", () => {
    expect(() => createOps(board(), (root) => expectPresent(() => root.tasks[0]))).toThrow(
      TypeError
    )
  })

  it("reject the edit of a user who took a name another user took first", async () => {
    const store = new StateSyncLogStore()
    const storeDoc = await store.createDoc<Board>({ initialState: board() })
    const ana = await StateSyncLogDoc.load<Board>({ connection: storeDoc.createConnection() })
    const luis = await StateSyncLogDoc.load<Board>({ connection: storeDoc.createConnection() })
    try {
      const take = (doc: StateSyncLogDoc<Board>, userId: string) =>
        update(() => {
          const root = draft(doc)
          expectMissing(() => root.userByName.eva)
          root.userByName.eva = userId
        })!
      const first = take(ana, "u2")
      const second = take(luis, "u3")
      expect(await first.whenDecided()).toEqual({ kind: "accepted" })
      expect(await second.whenDecided()).toMatchObject({ kind: "rejected", reason: "opError" })
      await settle()
      expect(luis.getState().userByName).toEqual({ ana: "u1", eva: "u2" })
      // the recipe of before now finds the name taken: check gives the answer
      expect(
        check(() => {
          expectMissing(() => draft(luis).userByName.eva)
        })
      ).toMatchObject({ code: "opError" })
    } finally {
      ana.dispose()
      luis.dispose()
      store.dispose()
    }
  })
})

describe("keyedList().expectMissing() and expectPresent()", () => {
  it("record a guard of the item by its key, and change nothing", () => {
    const base = board()
    const { nextState, ops } = createOps(base, (root) => {
      const tasks = keyedList(root.tasks, "id")
      tasks.expectPresent("a")
      tasks.expectMissing("c")
    })
    expect(nextState).toBe(base)
    expect(ops).toEqual([
      { kind: "expectPresent", path: ["tasks"], key: { id: "a" } },
      { kind: "expectMissing", path: ["tasks"], key: { id: "c" } },
    ])
  })

  it("fail the ops where the item is gone, or is there", () => {
    const { ops } = createOps(board(), (root) => {
      keyedList(root.tasks, "id").expectPresent("a")
      root.tasks.push({ id: "c", title: "eggs" })
    })
    expect(applyOps(board(), ops).tasks).toHaveLength(3)
    const withoutA = { ...board(), tasks: [{ id: "b", title: "milk" }] }
    expect(() => applyOps(withoutA, ops)).toThrow(StateSyncLogError)
  })

  it("throw an opError when what they expect is already not so", () => {
    const attempt = (recipe: (root: Board) => void) => () => createOps(board(), recipe)
    expect(attempt((root) => keyedList(root.tasks, "id").expectPresent("c"))).toThrow(
      opError("keyedList: there is no item with id c")
    )
    expect(attempt((root) => keyedList(root.tasks, "id").expectMissing("a"))).toThrow(
      opError("keyedList.expectMissing(): there is an item with id a")
    )
  })
})
