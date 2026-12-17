import { describe, expect, it } from "vitest"
import {
  applyOps,
  check,
  createOps,
  draft,
  editText,
  keyedList,
  StateSyncLogDoc,
  StateSyncLogError,
  StateSyncLogStore,
  update,
} from "../../src/index"
import { textGuard } from "../../src/ops/text"
import { flakyConnection, settle } from "../utils"

type Task = { id: string; title: string; description?: string; points: number }
type Board = { task: Task; tasks: Task[]; lines: string[] }

const task = (id: string, description = "Buy bread"): Task => ({
  id,
  title: `task ${id}`,
  description,
  points: 0,
})
const board = (): Board => ({ task: task("t0"), tasks: [task("a"), task("b")], lines: ["one"] })

describe("editText()", () => {
  it("set records only what differs, guarded by the string it was made on", () => {
    const base = board()
    const { nextState, ops } = createOps(base, (root) => {
      editText(() => root.task.description).set("Buy wholemeal bread")
    })
    expect(nextState.task.description).toBe("Buy wholemeal bread")
    expect(ops).toEqual([
      {
        kind: "text",
        path: ["task"],
        key: "description",
        edits: [{ at: 4, del: 0, insert: "wholemeal " }],
        guard: textGuard("Buy bread"),
      },
    ])
    expect(applyOps(base, ops)).toEqual(nextState)
  })

  it("set with the same value records nothing", () => {
    const { nextState, ops } = createOps(board(), (root) => {
      editText(() => root.task.description).set("Buy bread")
    })
    expect(ops).toEqual([])
    expect(nextState.task.description).toBe("Buy bread")
  })

  it("set covers typing, deleting and replacing at one place", () => {
    const cases: [string, string, { at: number; del: number; insert: string }][] = [
      ["abc", "abXc", { at: 2, del: 0, insert: "X" }],
      ["abc", "ac", { at: 1, del: 1, insert: "" }],
      ["hello world", "hello there", { at: 6, del: 5, insert: "there" }],
      ["aaa", "aaaa", { at: 3, del: 0, insert: "a" }],
      ["", "new", { at: 0, del: 0, insert: "new" }],
      ["gone", "", { at: 0, del: 4, insert: "" }],
      // one emoji for another: they share their first code unit, and the edit does not cut it
      ["a😀b", "a😁b", { at: 1, del: 2, insert: "😁" }],
      ["😀", "😀😀", { at: 2, del: 0, insert: "😀" }],
    ]
    for (const [from, to, edit] of cases) {
      const { nextState, ops } = createOps({ s: from }, (root) => {
        editText(() => root.s).set(to)
      })
      expect(nextState.s).toBe(to)
      expect(ops).toEqual([
        { kind: "text", path: [], key: "s", edits: [edit], guard: textGuard(from) },
      ])
      expect(applyOps({ s: from }, ops).s).toBe(to)
    }
  })

  it("several edits of one string in a row go in one op, with one guard", () => {
    const base = board()
    const { nextState, ops } = createOps(base, (root) => {
      const description = editText(() => root.task.description)
      description.splice(9, 0, " and milk")
      description.splice(0, 3, "Get")
      description.set(`${description.get()}!`)
    })
    expect(nextState.task.description).toBe("Get bread and milk!")
    expect(ops).toEqual([
      {
        kind: "text",
        path: ["task"],
        key: "description",
        edits: [
          { at: 9, del: 0, insert: " and milk" },
          { at: 0, del: 3, insert: "Get" },
          { at: 18, del: 0, insert: "!" },
        ],
        guard: textGuard("Buy bread"),
      },
    ])
    expect(applyOps(base, ops)).toEqual(nextState)
  })

  it("an op in between starts a new text op, guarded by the string as it is by then", () => {
    const base = board()
    const { nextState, ops } = createOps(base, (root) => {
      editText(() => root.task.description).splice(0, 0, "1 ")
      root.task.points = 5
      editText(() => root.task.description).splice(0, 0, "2 ")
    })
    expect(ops.map((op) => op.kind)).toEqual(["text", "set", "text"])
    expect(ops[2]).toMatchObject({ guard: textGuard("1 Buy bread") })
    expect(applyOps(base, ops)).toEqual(nextState)
  })

  it("edits in a row of a draft that is at two places go in the op of each place", () => {
    const base = { task: task("t0"), other: null as Task | null }
    const { nextState, ops } = createOps(base, (root) => {
      root.other = root.task
      const description = editText(() => root.task.description)
      description.splice(0, 0, "1 ")
      description.splice(0, 0, "2 ")
    })
    const edits = [
      { at: 0, del: 0, insert: "1 " },
      { at: 0, del: 0, insert: "2 " },
    ]
    expect(ops.slice(1)).toEqual([
      { kind: "text", path: ["task"], key: "description", edits, guard: textGuard("Buy bread") },
      { kind: "text", path: ["other"], key: "description", edits, guard: textGuard("Buy bread") },
    ])
    expect(nextState.other?.description).toBe("2 1 Buy bread")
    expect(applyOps(base, ops)).toEqual(nextState)
  })

  it("an edit of a draft taken out of the state records nothing, and is in what is put back", () => {
    const base = { task: task("t0") as Task | null, back: null as Task | null }
    const { nextState, ops } = createOps(base, (root) => {
      const kept = root.task!
      editText(() => kept.description).splice(0, 0, "1 ")
      root.task = null
      editText(() => kept.description).splice(0, 0, "2 ")
      editText(() => kept.description).splice(0, 0, "3 ")
      root.back = kept
      editText(() => kept.description).splice(0, 0, "4 ")
    })
    expect(ops.map((op) => op.kind)).toEqual(["text", "set", "set", "text"])
    expect(ops[0]).toMatchObject({ edits: [{ at: 0, del: 0, insert: "1 " }] })
    expect(ops[3]).toMatchObject({
      path: ["back"],
      edits: [{ at: 0, del: 0, insert: "4 " }],
      guard: textGuard("3 2 1 Buy bread"),
    })
    expect(nextState.back?.description).toBe("4 3 2 1 Buy bread")
    expect(applyOps(base, ops)).toEqual(nextState)
  })

  it("an edit of an item by key right after one by position is recorded by key", () => {
    const base = board()
    const { nextState, ops } = createOps(base, (root) => {
      editText(() => root.tasks[0].title).splice(0, 0, "1 ")
      editText(() => keyedList(root.tasks, "id").get("a")!.title).splice(0, 0, "2 ")
    })
    expect(ops.map((op) => op.path)).toEqual([
      ["tasks", 0],
      ["tasks", { id: "a" }],
    ])
    expect(ops[1]).toMatchObject({ guard: textGuard("1 task a") })
    expect(applyOps(base, ops)).toEqual(nextState)
  })

  it("works on an item of a list by key, by position, and on a list of strings", () => {
    const base = board()
    const { nextState, ops } = createOps(base, (root) => {
      editText(() => keyedList(root.tasks, "id").get("b")!.title).splice(0, 0, "my ")
      editText(() => root.tasks[0].description).set("Buy milk")
      editText(() => root.lines[0]).splice(3, 0, "!")
    })
    expect(ops.map((op) => op.path)).toEqual([["tasks", { id: "b" }], ["tasks", 0], ["lines"]])
    expect(nextState.tasks.map((t) => [t.title, t.description])).toEqual([
      ["task a", "Buy milk"],
      ["my task b", "Buy bread"],
    ])
    expect(nextState.lines).toEqual(["one!"])
    expect(applyOps(base, ops)).toEqual(nextState)
  })

  it("a handle kept after its recipe throws, as a draft does, and changes nothing", () => {
    const base = board()
    let kept: ReturnType<typeof editText> | undefined
    const { nextState, ops } = createOps(base, (root) => {
      kept = editText(() => root.task.description)
      kept.set("Buy bread!")
    })
    const opsThen = JSON.parse(JSON.stringify(ops))
    expect(() => kept!.set("Buy bread!!!")).toThrow(TypeError)
    expect(() => kept!.splice(0, 0, "x")).toThrow(TypeError)
    expect(() => kept!.get()).toThrow(TypeError)
    expect(nextState.task.description).toBe("Buy bread!")
    expect(ops).toEqual(opsThen)
  })

  it("does not type for a list of what is not strings", () => {
    createOps(board(), (root) => {
      // @ts-expect-error the items are tasks
      expect(() => editText(() => root.tasks[0]).get()).toThrow("there is no string")
    })
  })

  it("throws for what is not a string of a draft, and for an edit that does not fit", () => {
    const base = board()
    const attempt = (recipe: (root: Board) => void) => () => createOps(base, recipe)
    expect(attempt(() => editText(() => base.task.description))).toThrow(
      "editText() takes a function that returns a property of the draft"
    )
    expect(attempt((root) => editText(() => root.task.description).splice(10, 0, "x"))).toThrow(
      "past the end"
    )
    expect(attempt((root) => editText(() => root.task.description).splice(-1, 0, "x"))).toThrow(
      "invalid text edit"
    )
    expect(
      attempt((root) => {
        root.task.description = "a😀"
        editText(() => root.task.description).splice(2, 0, "x")
      })
    ).toThrow("surrogate pair")
    // @ts-expect-error points is not a string
    expect(attempt((root) => editText(() => root.task.points).set("x"))).toThrow(
      "there is no string"
    )
    expect(
      attempt((root) => editText(() => (root.task as unknown as { __proto__: string }).__proto__))
    ).toThrow()
  })
})

describe("editText() on a property that is not there, or is null", () => {
  const opError = (message: string) => {
    const error = new StateSyncLogError("opError", message)
    return expect.objectContaining({ name: error.name, code: "opError", message })
  }

  it("throws an opError, as it depends on what others did: get, set and splice alike", () => {
    const base = board()
    const attempt = (recipe: (root: Board) => void) => () => createOps(base, recipe)
    const deleted = (use: (text: ReturnType<typeof editText>) => void) =>
      attempt((root) => {
        delete root.task.description
        use(editText(() => root.task.description))
      })
    const expected = opError('editText(): there is nothing at "description"')
    expect(deleted((text) => text.get())).toThrow(expected)
    expect(deleted((text) => text.set("x"))).toThrow(expected)
    expect(deleted((text) => text.splice(0, 0, "x"))).toThrow(expected)
    // a null is as much somebody else's doing: the property may be one
    expect(
      attempt((root) => {
        ;(root.task as { description?: string | null }).description = null
        editText(() => root.task.description).set("x")
      })
    ).toThrow(opError('editText(): there is nothing at "description"'))
    // an item past the end of a list is not there either
    expect(attempt((root) => editText(() => root.lines[1]).set("x"))).toThrow(
      opError('editText(): there is nothing at "1"')
    )
  })

  it("is the answer of check, and update throws it, when somebody deleted the property", async () => {
    const store = new StateSyncLogStore()
    const storeDoc = await store.createDoc<{ task: Task }>({ initialState: { task: task("t") } })
    const doc = await StateSyncLogDoc.load<{ task: Task }>({
      connection: flakyConnection(storeDoc),
    })
    try {
      update(() => {
        delete draft(doc).task.description
      })
      const edit = () => {
        editText(() => draft(doc).task.description).set("Buy milk")
      }
      expect(check(edit)).toMatchObject({
        code: "opError",
        message: 'editText(): there is nothing at "description"',
      })
      expect(() => update(edit)).toThrow(opError('editText(): there is nothing at "description"'))
      expect(doc.getState().task).not.toHaveProperty("description")
    } finally {
      doc.dispose()
      store.dispose()
    }
  })
})

describe("text edits through a document", () => {
  type Doc = { task: Task }

  async function twoUsers() {
    const store = new StateSyncLogStore()
    const storeDoc = await store.createDoc<Doc>({ initialState: { task: task("t") } })
    const anaConnection = flakyConnection(storeDoc)
    const ana = await StateSyncLogDoc.load<Doc>({ connection: anaConnection, autoCommit: false })
    const luisConnection = flakyConnection(storeDoc)
    const luis = await StateSyncLogDoc.load<Doc>({ connection: luisConnection, autoCommit: false })
    const dispose = () => {
      ana.dispose()
      luis.dispose()
      store.dispose()
    }
    return { ana, anaConnection, luis, luisConnection, dispose }
  }

  const type = (doc: StateSyncLogDoc<Doc>, value: string) =>
    update(() => {
      editText(() => draft(doc).task.description).set(value)
    })!

  it("rejects the second of two edits of one field instead of losing the first", async () => {
    const { ana, anaConnection, luis, dispose } = await twoUsers()
    try {
      anaConnection.setOnline(false)
      const anas = type(ana, "Buy bread wholemeal")
      const luiss = type(luis, "Buy bread and milk")
      await luis.whenSynced()
      anaConnection.setOnline(true)
      await ana.whenSynced()
      await settle()

      expect(await luiss.whenDecided()).toMatchObject({ kind: "accepted" })
      expect(await anas.whenDecided()).toMatchObject({ kind: "rejected", reason: "opError" })
      expect(ana.getState().task.description).toBe("Buy bread and milk")
      expect(luis.getState()).toStrictEqual(ana.getState())
    } finally {
      dispose()
    }
  })

  it("a chain of own edits made offline all go in, each guarded by the one before", async () => {
    const { ana, anaConnection, luis, dispose } = await twoUsers()
    try {
      anaConnection.setOnline(false)
      const txs = ["Buy b", "Buy br", "Buy bre", "Buy brea", "Buy bread!"].map((value) =>
        type(ana, value)
      )
      anaConnection.setOnline(true)
      await ana.whenSynced()
      await luis.whenSynced()
      await settle()
      for (const tx of txs) expect(await tx.whenDecided()).toMatchObject({ kind: "accepted" })
      expect(luis.getState().task.description).toBe("Buy bread!")
    } finally {
      dispose()
    }
  })

  it("once one edit of a chain is rejected, the ones after it are too, and land nowhere", async () => {
    const { ana, anaConnection, luis, dispose } = await twoUsers()
    try {
      anaConnection.setOnline(false)
      const txs = ["Buy bread.", "Buy bread..", "Buy bread..."].map((value) => type(ana, value))
      type(luis, "Sell bread")
      await luis.whenSynced()
      anaConnection.setOnline(true)
      await ana.whenSynced()
      await settle()
      for (const tx of txs) {
        expect(await tx.whenDecided()).toMatchObject({ kind: "rejected", reason: "opError" })
      }
      expect(ana.getState().task.description).toBe("Sell bread")
      expect(luis.getState()).toStrictEqual(ana.getState())
    } finally {
      dispose()
    }
  })

  it("an edit of another property of the same object does not reject it", async () => {
    const { ana, anaConnection, luis, dispose } = await twoUsers()
    try {
      anaConnection.setOnline(false)
      const anas = type(ana, "Buy bread today")
      update(() => {
        draft(luis).task.points = 3
      })
      await luis.whenSynced()
      anaConnection.setOnline(true)
      await ana.whenSynced()
      await settle()
      expect(await anas.whenDecided()).toMatchObject({ kind: "accepted" })
      expect(luis.getState().task).toMatchObject({ description: "Buy bread today", points: 3 })
    } finally {
      dispose()
    }
  })
})
