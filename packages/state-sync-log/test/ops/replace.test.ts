import { describe, expect, it } from "vitest"
import {
  applyOps,
  createOps,
  draft,
  replace,
  StateSyncLogDoc,
  StateSyncLogStore,
  update,
} from "../../src/index"
import { settle } from "../utils"

type Board = { tasks: { id: string; title: string }[]; theme: string; note?: string }

const board = (): Board => ({ tasks: [{ id: "a", title: "A" }], theme: "light", note: "n" })

describe("replace", () => {
  it("writes every property of the root whole, and deletes those the target does not have", () => {
    const state = board()
    const target: Board = { tasks: [{ id: "a", title: "A" }], theme: "light" }
    const { ops } = createOps(state, (draft) => replace(draft, target))
    expect(ops).toEqual([
      { kind: "delete", path: [], key: "note" },
      { kind: "set", path: [], key: "tasks", value: [{ id: "a", title: "A" }] },
      // equal to what is there, and written anyway
      { kind: "set", path: [], key: "theme", value: "light" },
    ])
    expect(applyOps(state, ops)).toEqual(target)
  })

  it("replaces a list whole", () => {
    const state = board()
    const { ops } = createOps(state, (draft) => replace(draft.tasks, [{ id: "b", title: "B" }]))
    expect(ops).toEqual([
      {
        kind: "splice",
        path: ["tasks"],
        index: 0,
        deleteCount: 1,
        inserts: [{ id: "b", title: "B" }],
      },
    ])
  })

  it("does not keep the target, which may share parts with the state", () => {
    const state = board()
    const target = { ...state, theme: "dark" }
    const next = applyOps(state, createOps(state, (draft) => replace(draft, target)).ops)
    expect(next).toEqual(target)
    expect(next.tasks).not.toBe(target.tasks)
  })

  it("only takes drafts, and does not turn an object into a list", () => {
    expect(() => replace(board(), board())).toThrow("draft")
    expect(() => createOps(board(), (draft) => replace(draft, [] as never))).toThrow("list")
  })

  it("overwrites what others changed meanwhile, where reconcile would keep it", async () => {
    const store = new StateSyncLogStore()
    const storeDoc = await store.createDoc<Board>({ initialState: board() })
    const alice = await StateSyncLogDoc.load<Board>({
      connection: storeDoc.createConnection(),
    })
    const bob = await StateSyncLogDoc.load<Board>({
      connection: storeDoc.createConnection(),
    })
    const backup = alice.getState()

    // both at once: neither has seen the other's edit
    update(() => {
      const root = draft(bob)
      root.theme = "dark"
      root.tasks[0].title = "renamed by Bob"
    })
    update(() => replace(draft(alice), backup))
    await settle()

    expect(alice.getSyncedState()).toEqual(backup)
    expect(bob.getSyncedState()).toEqual(backup)
  })
})
