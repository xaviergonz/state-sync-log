import { expect, it } from "vitest"
import { draft, keyedList, type StateSyncLogOp, update } from "../../src/index"
import { createUndoManager } from "../../src/undo"
import { undoOpsOf } from "../../src/undo/facts"
import { settle } from "../utils"
import { openStore, twoClients } from "./helpers"

const expects = (ops: readonly StateSyncLogOp[]) => ops.filter((op) => op.kind === "expect")

it("the undo of a group of many edits of one item by position guards the item once", async () => {
  const { ana } = await twoClients()
  const undo = createUndoManager(ana.doc)
  undo.withGroup(() => {
    for (let i = 1; i <= 50; i++) {
      update(() => {
        draft(ana.doc).tasks[0].title = `A${i}`
      })
    }
  })
  await settle()
  const sentBefore = ana.appends.length
  expect(undo.undo().kind).toBe("applied")
  await settle()
  const sent = ana.appends.slice(sentBefore).flatMap(({ ops }) => ops)
  expect(ana.doc.getState().tasks[0]).toEqual({ id: "a", title: "A" })
  expect(sent).toHaveLength(1)
  expect(expects(sent[0])).toEqual([
    { kind: "expect", path: ["tasks", 0], value: { id: "a", title: "A50" } },
  ])
})

it("a group that edits position 0 before and after another client inserted there keeps both guards and is not undone", async () => {
  const { ana, luis } = await twoClients()
  const undo = createUndoManager(ana.doc)
  const group = undo.createGroup()
  group.run(() => {
    update(() => {
      draft(ana.doc).tasks[0].title = "A1"
    })
  })
  await settle()
  update(() => {
    draft(luis.doc).tasks.unshift({ id: "z", title: "A1" })
  })
  await settle()
  group.run(() => {
    update(() => {
      draft(ana.doc).tasks[0].title = "Z1"
    })
  })
  group.end()
  await settle()
  expect(undo.undo().kind).toBe("nothing")
})

it("a group that edits position 1, adds an item first by key and edits position 1 again keeps the guard of each item", async () => {
  const { ana, luis } = await twoClients()
  const undo = createUndoManager(ana.doc)
  undo.withGroup(() => {
    update(() => {
      draft(ana.doc).tasks[1].title = "B1"
    })
    update(() => {
      keyedList(draft(ana.doc).tasks, "id").unshift({ id: "z", title: "Z" })
    })
    update(() => {
      draft(ana.doc).tasks[1].title = "A1"
    })
  })
  await settle()
  // Luis puts another item, with the same title, where b was
  update(() => {
    draft(luis.doc).tasks[2] = { id: "y", title: "B1" }
  })
  await settle()
  expect(undo.undo().kind).toBe("nothing")
  expect(luis.doc.getState().tasks[2]).toEqual({ id: "y", title: "B1" })
})

it("a group whose item another client edited between its two edits is not undone", async () => {
  const { ana, luis } = await twoClients()
  const undo = createUndoManager(ana.doc)
  const group = undo.createGroup()
  group.run(() => {
    update(() => {
      draft(ana.doc).tasks[0].title = "A1"
    })
  })
  await settle()
  luis.doc.emit([{ kind: "set", path: ["tasks", 0], key: "note", value: "Luis" }])
  await settle()
  group.run(() => {
    update(() => {
      draft(ana.doc).tasks[0].title = "A2"
    })
  })
  group.end()
  await settle()
  expect(undo.undo().kind).toBe("nothing")
})

type Tree = {
  meta: Record<string, unknown>
  count: number
  tags: string[]
  title: string
  items: { id: number; name?: string }[]
}
const tree = (): Tree => ({ meta: {}, count: 0, tags: [], title: "A", items: [{ id: 1 }] })

/** Ana, with an undo manager, and Luis, on a store that starts with `state`. */
async function treeClients(state: Tree = tree()) {
  const env = await openStore<Tree>(state)
  const ana = await env.open()
  const luis = await env.open()
  return { ana, luis, undo: createUndoManager(ana.doc) }
}

it("a step that made an object and set a value is not undone once another client deleted the object", async () => {
  const { ana, luis, undo } = await treeClients()
  ana.doc.emit([
    { kind: "set", path: ["meta"], key: "child", value: {} },
    { kind: "set", path: [], key: "count", value: 5 },
  ])
  await settle()
  luis.doc.emit([{ kind: "delete", path: ["meta"], key: "child" }])
  await settle()
  expect(undo.undo().kind).toBe("nothing")
  await settle()
  expect(luis.doc.getState().count).toBe(5)
})

it("a step that added a value to a set and set a title is not undone once another client took the value out", async () => {
  const { ana, luis, undo } = await treeClients()
  ana.doc.emit([
    { kind: "addToSet", path: ["tags"], value: "u" },
    { kind: "set", path: [], key: "title", value: "B" },
  ])
  await settle()
  luis.doc.emit([{ kind: "deleteFromSet", path: ["tags"], value: "u" }])
  await settle()
  expect(undo.undo().kind).toBe("nothing")
  await settle()
  expect(luis.doc.getState().title).toBe("B")
})

it("a step that took a value out of a set and set a title is not undone once another client put the value back", async () => {
  const { ana, luis, undo } = await treeClients({ ...tree(), tags: ["u"] })
  ana.doc.emit([
    { kind: "deleteFromSet", path: ["tags"], value: "u" },
    { kind: "set", path: [], key: "title", value: "B" },
  ])
  await settle()
  luis.doc.emit([{ kind: "addToSet", path: ["tags"], value: "u" }])
  await settle()
  expect(undo.undo().kind).toBe("nothing")
  await settle()
  expect(luis.doc.getState()).toEqual({ ...tree(), tags: ["u"], title: "B" })
})

it("an add to the key an item is named by is never undone, so another item with the old key is left alone", async () => {
  const { ana, luis, undo } = await treeClients()
  ana.doc.emit([{ kind: "add", path: ["items", { id: 1 }], key: "id", by: 1 }])
  await settle()
  luis.doc.emit([
    { kind: "splice", path: ["items"], index: 0, deleteCount: 0, inserts: [{ id: 1, name: "L" }] },
  ])
  await settle()
  expect(undo.undo().kind).toBe("nothing")
  await settle()
  expect(luis.doc.getState().items).toEqual([{ id: 1, name: "L" }, { id: 2 }])
})

it("undoing an add of a fraction gives back exactly the value before", async () => {
  const { ana } = await twoClients()
  ana.doc.emit([{ kind: "set", path: [], key: "count", value: 0.1 }])
  const undo = createUndoManager(ana.doc)
  ana.doc.emit([{ kind: "add", path: [], key: "count", by: 0.2 }])
  await settle()
  expect(undo.undo().kind).toBe("applied")
  await settle()
  expect(ana.doc.getState().count).toBe(0.1)
})

it("undoing an add of a whole number still adds back over another client's add ordered first", async () => {
  const { ana, luis } = await twoClients()
  const undo = createUndoManager(ana.doc)
  ana.doc.emit([{ kind: "add", path: [], key: "count", by: 2 }])
  await settle()
  ana.line.setOnline(false)
  await settle()
  expect(undo.undo().kind).toBe("applied")
  luis.doc.emit([{ kind: "add", path: [], key: "count", by: 3 }])
  await settle()
  ana.line.setOnline(true)
  await settle()
  expect(ana.doc.getState().count).toBe(3)
  expect(luis.doc.getState().count).toBe(3)
})

it("a guard under an item that an earlier op of the undo renamed is kept: its path names another item then", () => {
  const item = { id: "a", title: "A" }
  const renamed: StateSyncLogOp[] = [
    { kind: "expect", path: ["tasks", { id: "a" }], value: item },
    { kind: "set", path: ["tasks", { id: "a" }], key: "id", value: "z" },
    { kind: "expect", path: ["tasks", { id: "a" }, "title"], value: "A" },
  ]
  expect(undoOpsOf([[renamed]])).toEqual(renamed)
})
