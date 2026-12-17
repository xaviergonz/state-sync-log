import { describe, expect, it } from "vitest"
import { decodeEntry, encodeTx } from "../../src/encoding/codec"
import {
  applyOps,
  createOps,
  expectUnchanged,
  increment,
  keyedList,
  type StateSyncLogOp,
  setIf,
  setIfMissing,
} from "../../src/index"
import { applyOpsCopyOnWrite } from "../../src/ops/applyOps"

type Task = { id: string; title: string }
type Board = {
  tasks: Task[]
  commentsByPost: { [postId: string]: string[] }
  post: { votes: number; title: string }
  scores: number[]
}

const board = (): Board => ({
  tasks: ["a", "b", "c", "d"].map((id) => ({ id, title: id })),
  commentsByPost: {},
  post: { votes: 5, title: "post" },
  scores: [1, 2],
})

const opsOf = (state: Board, recipe: (draft: Board) => void) => createOps(state, recipe)
const idsOf = (state: Board) => state.tasks.map((task) => task.id)
const codeOf = (run: () => unknown) => {
  try {
    run()
  } catch (error) {
    return (error as { code?: string }).code
  }
  return "no error"
}

describe("move", () => {
  it("moves the item as it is when the op is applied, with what others changed in it", () => {
    const state = board()
    const ana = opsOf(state, (draft) => keyedList(draft.tasks, "id").move("c", { before: "a" }))
    const luis = opsOf(state, (draft) => {
      const task = keyedList(draft.tasks, "id").get("c")
      if (task) {
        task.title = "renamed by Luis"
      }
    })
    expect(ana.ops).toEqual([{ kind: "move", path: ["tasks"], from: { id: "c" }, to: { id: "a" } }])
    // the log ordered the edit of Luis first: the move does not bring the old title back
    const after = applyOps(applyOps(state, luis.ops), ana.ops)
    expect(idsOf(after)).toEqual(["c", "a", "b", "d"])
    expect(after.tasks[0].title).toBe("renamed by Luis")
    // and in the other order
    expect(applyOps(applyOps(state, ana.ops), luis.ops)).toEqual(after)
  })

  it("is what the recipe saw, and keeps the identity of the item", () => {
    const state = board()
    for (const to of [{ before: "a" }, { after: "d" }, { after: "a" }, { before: "c" }]) {
      const { ops, nextState } = opsOf(state, (draft) => keyedList(draft.tasks, "id").move("b", to))
      const applied = applyOpsCopyOnWrite(state, ops)
      expect(applied.state).toEqual(nextState)
      expect(applied.state.tasks.find((task) => task.id === "b")).toBe(state.tasks[1])
      expect(applyOps(applied.state, applied.inverseOps)).toEqual(state)
    }
  })

  it("takes positions, the end and keys; a place where the item is already changes nothing", () => {
    const state = board()
    const move = (from: number | { id: string }, to: never) =>
      idsOf(applyOps(state, [{ kind: "move", path: ["tasks"], from, to }]))
    expect(move(0, "end" as never)).toEqual(["b", "c", "d", "a"])
    expect(move(3, 0 as never)).toEqual(["d", "a", "b", "c"])
    expect(move(0, 99 as never)).toEqual(["b", "c", "d", "a"])
    expect(move({ id: "a" }, { after: { id: "c" } } as never)).toEqual(["b", "c", "a", "d"])
    for (const to of [0, { id: "a" }, { after: { id: "a" } }, { id: "b" }]) {
      const same = applyOpsCopyOnWrite(state, [
        { kind: "move", path: ["tasks"], from: 0, to: to as never },
      ])
      expect(same.state).toBe(state)
      expect(same.resolvedOps).toEqual([])
    }
  })

  it("fails when the item or the one it goes next to is gone, or it is not a list", () => {
    const state = board()
    const fails = (op: object) => codeOf(() => applyOps(state, [op as StateSyncLogOp]))
    expect(fails({ kind: "move", path: ["tasks"], from: { id: "x" }, to: 0 })).toBe("opError")
    expect(fails({ kind: "move", path: ["tasks"], from: 0, to: { id: "x" } })).toBe("opError")
    expect(fails({ kind: "move", path: ["tasks"], from: 9, to: 0 })).toBe("opError")
    expect(fails({ kind: "move", path: ["tasks"], from: 0 })).toBe("opError")
    expect(fails({ kind: "move", path: ["post"], from: 0, to: 0 })).toBe("opError")
  })
})

describe("setIfMissing", () => {
  it("two clients that make the same property both keep what they put in it", () => {
    const state = board()
    const ana = opsOf(state, (draft) => {
      setIfMissing(() => draft.commentsByPost.p1, []).push("from Ana")
    })
    const luis = opsOf(state, (draft) => {
      setIfMissing(() => draft.commentsByPost.p1, []).push("from Luis")
    })
    expect(ana.ops[0]).toEqual({
      kind: "setIf",
      path: ["commentsByPost"],
      key: "p1",
      if: "missing",
      value: [],
    })
    expect(ana.nextState.commentsByPost).toEqual({ p1: ["from Ana"] })
    const after = applyOps(applyOps(state, ana.ops), luis.ops)
    expect(after.commentsByPost).toEqual({ p1: ["from Ana", "from Luis"] })
  })

  it("gives what is there, and makes it again if it is gone when the op is applied", () => {
    const state = { ...board(), commentsByPost: { p1: ["first"] } }
    const postId = "p1"
    const { ops, nextState } = opsOf(state, (draft) => {
      setIfMissing(() => draft.commentsByPost[postId], []).push("second")
    })
    expect(nextState.commentsByPost.p1).toEqual(["first", "second"])
    // somebody deleted the list meanwhile
    expect(applyOps(board(), ops).commentsByPost).toEqual({ p1: ["second"] })
    // nothing to do: nothing changes, and nothing is cloned
    const same = applyOpsCopyOnWrite(state, [ops[0]])
    expect(same.state).toBe(state)
  })

  it("makes a chain of things that may be missing, one after the other", () => {
    type Nested = { byUser: { [user: string]: { [post: string]: string[] } } }
    const state: Nested = { byUser: {} }
    const { ops, nextState } = createOps(state, (draft) => {
      const posts = setIfMissing(() => draft.byUser.ana, {})
      setIfMissing(() => posts.p1, []).push("hi")
    })
    expect(nextState).toEqual({ byUser: { ana: { p1: ["hi"] } } })
    expect(applyOps(state, ops)).toEqual(nextState)
    expect(ops.map((op) => op.path)).toEqual([
      ["byUser"],
      ["byUser", "ana"],
      ["byUser", "ana", "p1"],
    ])
  })
})

describe("setIf", () => {
  type Chat = { readUpTo: { [user: string]: number }; assignee: string | null; name: string }
  const chat = (): Chat => ({ readUpTo: { ana: 10 }, assignee: null, name: "b" })
  const setIfOp = (
    key: string,
    condition: unknown,
    value: unknown,
    path: string[] = []
  ): StateSyncLogOp => ({ kind: "setIf", path, key, if: condition, value }) as StateSyncLogOp

  it("sets only if the condition is met when the op is applied", () => {
    const state = chat()
    const forward = createOps(state, (draft) => {
      expect(setIf(() => draft.readUpTo.ana, { "<": 20 }, 20)).toBe(20)
    })
    expect(forward.ops).toEqual([setIfOp("ana", { "<": 20 }, 20, ["readUpTo"])])
    // somebody got further meanwhile: it does not go back, and the tx is not rejected
    const further = { ...state, readUpTo: { ana: 30 } }
    expect(applyOpsCopyOnWrite(further, forward.ops).state).toBe(further)
    expect(applyOps(state, forward.ops).readUpTo.ana).toBe(20)
  })

  it("is written down even when it does nothing here", () => {
    const state = chat()
    const { ops, nextState } = createOps(state, (draft) => {
      expect(setIf(() => draft.readUpTo.ana, { "<": 5 }, 5)).toBe(10)
      // the value is the one that is there: nothing to change, but it may not be by then
      setIf(() => draft.name, { "!=": "x" }, "b")
    })
    expect(nextState).toBe(state)
    expect(ops).toEqual([
      setIfOp("ana", { "<": 5 }, 5, ["readUpTo"]),
      setIfOp("name", { "!=": "x" }, "b"),
    ])
    expect(applyOps({ ...state, readUpTo: { ana: 1 }, name: "z" }, ops)).toEqual({
      ...state,
      readUpTo: { ana: 5 },
    })
  })

  it('with "present", does not bring back what somebody deleted meanwhile', () => {
    const state = chat()
    const { ops, nextState } = createOps(state, (draft) => {
      setIf(() => draft.readUpTo.ana, "present", 99)
      setIf(() => draft.readUpTo.luis, "present", 99)
    })
    expect(nextState.readUpTo).toEqual({ ana: 99 })
    expect(ops.length).toBe(2)
    expect(applyOps({ ...state, readUpTo: {} }, ops).readUpTo).toEqual({})
  })

  it("only the first of two that take what nobody has gets it", () => {
    const state = chat()
    const take = (user: string) =>
      createOps(state, (draft) => {
        setIf(() => draft.assignee, { "==": null }, user)
      }).ops
    expect(applyOps(applyOps(state, take("ana")), take("luis")).assignee).toBe("ana")
  })

  it("compares by content, in order only numbers or strings, and never what is missing", () => {
    const state = { list: [1, { a: 1 }], n: 5, s: "b" }
    const sets = (key: string, condition: unknown) =>
      (applyOps(state, [setIfOp(key, condition, "set")]) as Record<string, unknown>)[key] === "set"
    expect(sets("list", { "==": [1, { a: 1 }] })).toBe(true)
    expect(sets("list", { "!=": [1, { a: 1 }] })).toBe(false)
    expect(sets("list", { "!=": [1] })).toBe(true)
    expect(sets("n", { "<": 5 })).toBe(false)
    expect(sets("n", { "<=": 5 })).toBe(true)
    expect(sets("n", { ">": 4 })).toBe(true)
    expect(sets("n", { ">=": 6 })).toBe(false)
    expect(sets("s", { ">": "a" })).toBe(true)
    expect(sets("s", { "<": "a" })).toBe(false)
    // a number is neither more nor less than a string
    expect(sets("n", { "<": "9" })).toBe(false)
    expect(sets("n", { ">": "1" })).toBe(false)
    expect(sets("missing", { "!=": 1 })).toBe(false)
    expect(sets("missing", { "<": 1 })).toBe(false)
    expect(sets("missing", "missing")).toBe(true)
    expect(sets("n", "missing")).toBe(false)
    expect(sets("n", "present")).toBe(true)
    expect(sets("missing", "present")).toBe(false)
  })

  it("is undone by its inverse, and works on an item of a list", () => {
    const state = board()
    const made = setIfOp("p", "missing", ["x"], ["commentsByPost"])
    const applied = applyOpsCopyOnWrite(state, [made])
    expect(applied.resolvedOps).toEqual([
      { kind: "set", path: ["commentsByPost"], key: "p", value: ["x"] },
    ])
    expect(applyOps(applied.state, applied.inverseOps)).toEqual(state)

    const { ops } = opsOf(state, (draft) => {
      setIf(() => draft.scores[1], { ">": 0 }, 0)
    })
    expect(ops).toEqual([{ kind: "setIf", path: ["scores"], key: 1, if: { ">": 0 }, value: 0 }])
    const item = applyOpsCopyOnWrite(state, ops)
    expect(item.state.scores).toEqual([1, 0])
    expect(applyOps(item.state, item.inverseOps)).toEqual(state)
  })

  it("fails with a condition or a value that is not one, or out of a list", () => {
    const state = board()
    const fails = (op: object) => codeOf(() => applyOps(state, [op as StateSyncLogOp]))
    const op = { kind: "setIf", path: ["post"], key: "votes", if: { "<": 9 }, value: 9 }
    expect(fails(op)).toBe("no error")
    expect(fails({ ...op, value: undefined })).toBe("opError")
    expect(fails({ ...op, if: undefined })).toBe("opError")
    expect(fails({ ...op, if: "absent" })).toBe("opError")
    expect(fails({ ...op, if: { "~": 1 } })).toBe("opError")
    expect(fails({ ...op, if: { "<": 1, ">": 0 } })).toBe("opError")
    expect(fails({ ...op, if: { "<": [1] } })).toBe("opError")
    expect(fails({ ...op, if: { "==": undefined } })).toBe("opError")
    expect(fails({ ...op, path: ["scores"], key: 5 })).toBe("opError")
    expect(fails({ ...op, path: ["scores"], key: "x" })).toBe("opError")
    expect(fails({ ...op, path: ["post"], key: 1 })).toBe("opError")
    expect(() =>
      opsOf(state, (draft) => {
        setIfMissing(() => draft.scores[7], 1)
      })
    ).toThrow("nothing at index 7")
  })
})

describe("the property a helper is given", () => {
  it("with ?. and something missing on the way it throws, and never names the wrong property", () => {
    type Maybe = { byPost?: { [postId: string]: string[] }; cursor?: number; list: number[] }
    const state: Maybe = { list: [1] }
    const nothingAt = 'there is nothing at "byPost", so nothing can be read from it'
    expect(() =>
      createOps(state, (draft) => {
        setIfMissing(() => draft.byPost?.p1, [])
      })
    ).toThrow(nothingAt)
    // what a build that does not keep ?. turns it into
    expect(() =>
      createOps(state, (draft) => {
        setIfMissing(() => {
          const byPost = draft.byPost
          return byPost === null || byPost === undefined ? undefined : byPost.p1
        }, [])
      })
    ).toThrow(nothingAt)
    // what is missing cannot be used to work out the property either
    expect(() =>
      createOps(state, (draft) => {
        increment(() => draft.list[draft.cursor ?? 0])
      })
    ).toThrow('there is nothing at "cursor"')
    // with everything on the way there, ?. is the same as without it
    const made = createOps<Maybe>({ ...state, byPost: {} }, (draft) => {
      setIfMissing(() => draft.byPost?.p1, []).push("x")
    })
    expect(made.nextState.byPost).toEqual({ p1: ["x"] })
    // without it, the same
    expect(() =>
      createOps(state, (draft) => {
        setIfMissing(() => (draft.byPost as { [postId: string]: string[] }).p1, [])
      })
    ).toThrow(nothingAt)
    expect(state).toEqual({ list: [1] })
  })

  it("has to be a property of the draft, and the very thing the function returns", () => {
    const state = board()
    const run = (recipe: (draft: Board) => void) => () => opsOf(state, recipe)
    const message = "takes a function that returns a property of the draft"
    expect(
      run((draft) => {
        increment(() => draft.post.votes + 1)
      })
    ).toThrow(message)
    expect(
      run(() => {
        increment(() => 5)
      })
    ).toThrow(message)
    expect(
      run((draft) => {
        increment(draft.post.votes as never)
      })
    ).toThrow(message)
    expect(
      run(() => {
        expectUnchanged(() => state.post.votes)
      })
    ).toThrow(message)
  })

  it("of a list, is an item: its length is not a property", () => {
    const state = board()
    const message = "takes a function that returns a property of the draft"
    expect(() =>
      opsOf(state, (draft) => {
        expectUnchanged(() => draft.scores.length)
      })
    ).toThrow(message)
    expect(() =>
      opsOf(state, (draft) => {
        setIf(() => draft.scores.length, { "<": 5 }, 5)
      })
    ).toThrow(message)
    expect(() =>
      opsOf(state, (draft) => {
        increment(() => draft.scores.length)
      })
    ).toThrow(message)
  })

  it("is the last one read: reads on the way do not count", () => {
    const state = board()
    const { ops } = opsOf(state, (draft) => {
      const index = () => draft.scores.length - 1
      increment(() => draft.scores[index()])
      expectUnchanged(() => draft.tasks[draft.scores.length].id)
    })
    expect(ops).toEqual([
      { kind: "add", path: ["scores"], key: 1, by: 1 },
      { kind: "expect", path: ["tasks", 2, "id"], value: "c" },
    ])
  })
})

describe("add", () => {
  it("two clients that add at once are both counted", () => {
    const state = board()
    const ana = opsOf(state, (draft) => {
      expect(increment(() => draft.post.votes)).toBe(6)
    })
    const luis = opsOf(state, (draft) => {
      increment(() => draft.post.votes, 2)
      increment(() => draft.scores[1], -5)
    })
    expect(ana.ops).toEqual([{ kind: "add", path: ["post"], key: "votes", by: 1 }])
    expect(luis.nextState.post.votes).toBe(7)
    const after = applyOps(applyOps(state, ana.ops), luis.ops)
    expect(after.post.votes).toBe(8)
    expect(after.scores).toEqual([1, -3])
  })

  it("is undone by its inverse; adding nothing changes nothing", () => {
    const state = board()
    const applied = applyOpsCopyOnWrite(state, [
      { kind: "add", path: ["post"], key: "votes", by: 3 },
    ])
    expect(applied.resolvedOps).toEqual([{ kind: "set", path: ["post"], key: "votes", value: 8 }])
    expect(applyOps(applied.state, applied.inverseOps)).toEqual(state)
    expect(
      applyOpsCopyOnWrite(state, [{ kind: "add", path: ["post"], key: "votes", by: 0 }]).state
    ).toBe(state)
    expect(createOps(state, (draft) => void increment(() => draft.post.votes, 0)).ops).toEqual([])
  })

  it("fails when what is there is not a number, or the result cannot be kept", () => {
    const state = board()
    const fails = (op: object) => codeOf(() => applyOps(state, [op as StateSyncLogOp]))
    expect(fails({ kind: "add", path: ["post"], key: "title", by: 1 })).toBe("opError")
    expect(fails({ kind: "add", path: ["post"], key: "missing", by: 1 })).toBe("opError")
    expect(fails({ kind: "add", path: ["scores"], key: 5, by: 1 })).toBe("opError")
    expect(fails({ kind: "add", path: ["post"], key: "votes", by: "1" })).toBe("opError")
    expect(fails({ kind: "add", path: ["post"], key: "votes", by: Number.MAX_VALUE * 2 })).toBe(
      "opError"
    )
    expect(() =>
      createOps(state, (draft) => void increment(() => draft.post.title as never))
    ).toThrow("no number")
  })
})

it("the new ops come back from an entry as they were written", () => {
  const ops: StateSyncLogOp[] = [
    { kind: "move", path: ["tasks"], from: { id: "c" }, to: { after: { id: "a" } } },
    { kind: "move", path: ["tasks"], from: 2, to: "end" },
    { kind: "setIf", path: ["commentsByPost"], key: "p1", if: "missing", value: [] },
    { kind: "setIf", path: ["post"], key: "votes", if: { "<=": 3 }, value: 3 },
    { kind: "add", path: ["post"], key: "votes", by: -1.5 },
  ]
  const tx = { client: "c", seq: 1, ops, ver: 1 }
  expect(decodeEntry({ client: "c", seq: 1, bytes: encodeTx(tx) })).toEqual(tx)
})
