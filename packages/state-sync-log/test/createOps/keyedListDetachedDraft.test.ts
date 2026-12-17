import { expect, it } from "vitest"
import { applyOps, createOps, keyedList } from "../../src/index"

type Task = { id: string; title: string }

it("an item taken out of a keyed list and put elsewhere is written where it is now", () => {
  const base = { tasks: [{ id: "t1", title: "a" }], archived: null as Task | null }
  const { nextState, ops } = createOps(base, (d) => {
    const tasks = keyedList(d.tasks, "id")
    const t1 = tasks.get("t1")!
    tasks.remove("t1")
    d.archived = t1
    t1.title = "b"
  })
  expect(nextState).toEqual({ tasks: [], archived: { id: "t1", title: "b" } })
  expect(applyOps(base, ops)).toEqual(nextState)
})

it("a write to an item taken out of a keyed list does not reach a new item with its key", () => {
  const base = { tasks: [{ id: "t1", title: "a" }] }
  const { nextState, ops } = createOps(base, (d) => {
    const tasks = keyedList(d.tasks, "id")
    const t1 = tasks.get("t1")!
    tasks.remove("t1")
    d.tasks.push({ id: "t1", title: "new" })
    t1.title = "ghost"
  })
  expect(nextState).toEqual({ tasks: [{ id: "t1", title: "new" }] })
  expect(applyOps(base, ops)).toEqual(nextState)
})
