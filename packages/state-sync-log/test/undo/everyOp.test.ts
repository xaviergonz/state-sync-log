import { expect, it } from "vitest"
import { type StateSyncLogOp, textGuard } from "../../src/index"
import { createUndoManager } from "../../src/undo"
import { jsonCopy, settle } from "../utils"
import { converged, openStore } from "./helpers"

type State = {
  title: string
  count: number
  props: Record<string, unknown>
  list: number[]
  items: { id: string; n: number; tags: string[] }[]
}

const initial = (): State => ({
  title: "hello world",
  count: 1,
  props: { a: 1, deep: { x: 1 } },
  list: [3, 1, 2],
  items: [
    { id: "a", n: 1, tags: ["red"] },
    { id: "b", n: 2, tags: [] },
    { id: "c", n: 3, tags: ["blue", "red"] },
  ],
})

const cases: [string, StateSyncLogOp[]][] = [
  ["a set of a property that was there", [{ kind: "set", path: [], key: "title", value: "x" }]],
  ["a set of a new property", [{ kind: "set", path: ["props"], key: "b", value: 2 }]],
  ["a set of a new object", [{ kind: "set", path: ["props"], key: "o", value: { y: [1] } }]],
  ["a delete", [{ kind: "delete", path: ["props"], key: "deep" }]],
  ["a set of an item by position", [{ kind: "set", path: ["list"], key: 1, value: 9 }]],
  ["a set at the end of a list", [{ kind: "set", path: ["list"], key: 3, value: 9 }]],
  [
    "a splice by position",
    [{ kind: "splice", path: ["list"], index: 1, deleteCount: 1, inserts: [7, 8] }],
  ],
  ["a push", [{ kind: "splice", path: ["list"], index: "end", deleteCount: 0, inserts: [4] }]],
  [
    "an insert after an item key",
    [
      {
        kind: "splice",
        path: ["items"],
        index: { after: { id: "a" } },
        deleteCount: 0,
        inserts: [{ id: "n", n: 0, tags: [] }],
      },
    ],
  ],
  [
    "a removal of two items by key",
    [{ kind: "splice", path: ["items"], index: { id: "b" }, deleteCount: 2, inserts: [] }],
  ],
  [
    "a removal of the first item by key",
    [{ kind: "splice", path: ["items"], index: { id: "a" }, deleteCount: 1, inserts: [] }],
  ],
  ["a move by position", [{ kind: "move", path: ["list"], from: 0, to: 2 }]],
  ["a move by key", [{ kind: "move", path: ["items"], from: { id: "c" }, to: 0 }]],
  ["a sort", [{ kind: "sort", path: ["list"], by: [{ path: [] }] }]],
  ["a reverse", [{ kind: "reverse", path: ["items"] }]],
  ["an addToSet", [{ kind: "addToSet", path: ["items", { id: "a" }, "tags"], value: "green" }]],
  // the value goes back at the end of the set: here, where it was
  ["a deleteFromSet", [{ kind: "deleteFromSet", path: ["items", 2, "tags"], value: "red" }]],
  ["an add", [{ kind: "add", path: [], key: "count", by: 4 }]],
  [
    "a text edit",
    [
      {
        kind: "text",
        path: [],
        key: "title",
        edits: [{ at: 6, del: 5, insert: "there" }],
        guard: textGuard("hello world"),
      },
    ],
  ],
  [
    "a setIf that applies",
    [{ kind: "setIf", path: ["props"], key: "a", if: { "==": 1 }, value: 5 }],
  ],
  [
    "several ops on the same place",
    [
      { kind: "set", path: [], key: "title", value: "one" },
      { kind: "set", path: [], key: "title", value: "two" },
      { kind: "set", path: ["items", { id: "b" }], key: "n", value: 20 },
      { kind: "splice", path: ["items"], index: { id: "b" }, deleteCount: 1, inserts: [] },
    ],
  ],
  ["a field of an item by position", [{ kind: "set", path: ["items", 1], key: "n", value: 9 }]],
]

for (const [name, ops] of cases) {
  it(`undo and redo of ${name} give back the state before and after, on every client`, async () => {
    const env = await openStore<State>(initial())
    const ana = await env.open()
    const luis = await env.open()
    const undo = createUndoManager(ana.doc)
    const before = jsonCopy(ana.doc.getState())
    ana.doc.emit(ops)
    const after = jsonCopy(ana.doc.getState())
    await settle()

    expect(undo.undo().kind).toBe("applied")
    expect(ana.doc.getState()).toEqual(before)
    await settle()
    expect(luis.doc.getState()).toEqual(before)

    expect(undo.redo().kind).toBe("applied")
    expect(ana.doc.getState()).toEqual(after)
    await settle()
    expect(luis.doc.getState()).toEqual(after)

    // and again, offline, before anything is decided
    ana.line.setOnline(false)
    await settle()
    undo.undo()
    undo.redo()
    undo.undo()
    expect(ana.doc.getState()).toEqual(before)
    ana.line.setOnline(true)
    await settle()
    expect(luis.doc.getState()).toEqual(before)
    expect((await converged(ana.doc, luis.doc)).same).toBe(true)
    expect(ana.rejected).toEqual([])
  })
}
