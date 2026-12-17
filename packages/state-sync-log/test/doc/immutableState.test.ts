import { expect, it } from "vitest"
import {
  draft,
  StateSyncLogDoc,
  type StateSyncLogImmutable,
  StateSyncLogStore,
  update,
} from "../../src/index"

type Board = StateSyncLogImmutable<{ title: string; todos: { text: string; done: boolean }[] }>

it("an immutable state refuses writes in its type, and a recipe still writes its draft", async () => {
  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc<Board>({ initialState: { title: "t", todos: [] } })
  const doc = await StateSyncLogDoc.load<Board>({
    connection: storeDoc.createConnection(),
    validate: (board) => {
      // the rules read it as it is
      if (board.todos.length > 2) throw new Error("too many")
    },
  })
  update(() => {
    const root = draft(doc)
    root.title = "renamed"
    root.todos.push({ text: "a", done: false })
    root.todos[0].done = true
  })
  const state = doc.getState()
  expect(state.todos[0].done).toBe(true)
  // what the type refuses, the frozen state refuses at run time
  // @ts-expect-error readonly
  expect(() => (state.todos[0].done = false)).toThrow()
  // @ts-expect-error readonly
  expect(() => state.todos.push({ text: "b", done: false })).toThrow()
  // and it can be read where a readonly view of the plain type is asked for
  const texts = (todos: readonly { readonly text: string }[]) => todos.map((todo) => todo.text)
  expect(texts(state.todos)).toEqual(["a"])
})
