import { expect, it } from "vitest"
import { check, draft, keyedList, orderedMap, StateSyncLogStore, update } from "../../src/index"
import { loadDoc, settle } from "../utils"

type Task = { id: string }
type Board = { tasks: Task[]; cards: Record<string, Task>; order: string[] }

async function setup() {
  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc<Board>({
    initialState: {
      tasks: [{ id: "a" }, { id: "b" }],
      cards: { a: { id: "a" }, b: { id: "b" } },
      order: ["a", "b"],
    },
  })
  const doc = await loadDoc<Board>({ connection: storeDoc.createConnection() })
  const other = await loadDoc<Board>({ connection: storeDoc.createConnection() })
  return { doc, other }
}

it("says that a move next to an item somebody else removed cannot be made now", async () => {
  const { doc, other } = await setup()
  const moveBeforeB = (draft: Board) => keyedList(draft.tasks, "id").move("a", { before: "b" })
  const answers: (string | null)[] = []
  // what a button does: it asks again whenever the state changes
  doc.subscribe(() => answers.push(check(() => moveBeforeB(draft(doc)))?.code ?? null))
  update(() => {
    keyedList(draft(other).tasks, "id").remove("b")
  })
  await settle()

  expect(answers).toEqual(["opError"])
  expect(() => update(() => moveBeforeB(draft(doc)))).toThrow(
    expect.objectContaining({ code: "opError", message: "keyedList: there is no item with id b" })
  )
})

it("gives the items that are not in a keyed list as an error of the edit", async () => {
  const { doc } = await setup()
  const list = (draft: Board) => keyedList(draft.tasks, "id")
  expect(check(() => list(draft(doc)).insertBefore("x", { id: "c" }))?.code).toBe("opError")
  expect(check(() => list(draft(doc)).insertAfter("x", { id: "c" }))?.code).toBe("opError")
  expect(check(() => list(draft(doc)).move("x", { after: "a" }))?.code).toBe("opError")
})

it("gives the items that are not in an ordered map, or already are, as an error of the edit", async () => {
  const { doc } = await setup()
  const map = (draft: Board) => orderedMap(draft.cards, draft.order)
  expect(check(() => map(draft(doc)).add("a", { id: "a" }))?.code).toBe("opError")
  expect(check(() => map(draft(doc)).add("c", { id: "c" }, { before: "x" }))?.code).toBe("opError")
  expect(check(() => map(draft(doc)).move("x", "end"))?.code).toBe("opError")
  expect(check(() => map(draft(doc)).move("a", { after: "x" }))?.code).toBe("opError")
})

it("still throws a plain error for a list helper that is not given a draft", async () => {
  expect(() => check(() => void keyedList([{ id: "a" }], "id"))).toThrow(
    "keyedList() can only be used on draft arrays"
  )
})
