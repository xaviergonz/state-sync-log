import { StateSyncLogStore } from "state-sync-log"
import { expect, it } from "vitest"
import { TodoList } from "./models"
import { openTree } from "./openTree"

// BENCH=1 npx vitest run largeTree.bench: the cost of one edit in a list of 10,000 todos.
it("cost of an edit in a large tree", async () => {
  const todos = Array.from({ length: 10_000 }, (_, i) => ({
    $modelType: "todos/Todo",
    id: `t${i}`,
    text: `todo ${i}`,
    done: false,
  }))
  for (const mode of ["validateSnapshot", "validateTree"] as const) {
    const store = new StateSyncLogStore()
    const storeDoc = await store.createDoc({
      initialState: { $modelType: "todos/TodoList", title: "t", todos },
    })
    const start = performance.now()
    const options = {
      connection: storeDoc.createConnection(),
      rootType: TodoList,
      autoCommit: false as const,
    }
    const { root, doc } = await openTree(
      mode === "validateTree" ? { ...options, validateTree: () => {} } : options
    )
    const loaded = performance.now()
    for (let i = 0; i < 1000; i++) root.todos[(i * 7) % 10_000].toggle()
    const edited = performance.now()
    await doc.whenSynced()
    console.log(
      `${mode}: load ${(loaded - start).toFixed(0)} ms, edit ${((edited - loaded) / 1000).toFixed(3)} ms each`
    )
    expect(doc.getState()).toBeDefined()
  }
})
