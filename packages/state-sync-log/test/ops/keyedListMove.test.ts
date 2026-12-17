import { expect, it } from "vitest"
import { applyOps, createOps, keyedList } from "../../src/index"

it("an item held from before keyedList.move is still the item after it", () => {
  const base = {
    tasks: [
      { id: "t1", title: "one" },
      { id: "t2", title: "two" },
    ],
  }
  let seenAfterMove = ""
  const res1 = createOps(base, (d) => {
    const tasks = keyedList(d.tasks, "id")
    const t1 = tasks.get("t1")!
    tasks.move("t1", { after: "t2" })
    t1.title = "updated"
    seenAfterMove = tasks.get("t1")!.title
  })
  expect(seenAfterMove).toBe("updated")
  expect(res1.nextState.tasks[1].title).toBe("updated")
  expect(applyOps(base, res1.ops)).toEqual(res1.nextState)

  const res2 = createOps(base, (d) => {
    const t1 = d.tasks[0]
    keyedList(d.tasks, "id").move("t1", { after: "t2" })
    t1.title = "updated"
  })
  expect(res2.nextState.tasks[1].title).toBe("updated")
  expect(applyOps(base, res2.ops)).toEqual(res2.nextState)
})

it("keyedList.move takes an item to the start or the end of the list as it is when applied", () => {
  const base = {
    tasks: [
      { id: "t1", title: "one" },
      { id: "t2", title: "two" },
      { id: "t3", title: "three" },
    ],
  }
  const toEnd = createOps(base, (d) => {
    keyedList(d.tasks, "id").move("t1", "end")
  })
  expect(toEnd.nextState.tasks.map((task) => task.id)).toEqual(["t2", "t3", "t1"])
  expect(toEnd.ops).toEqual([{ kind: "move", path: ["tasks"], from: { id: "t1" }, to: "end" }])
  const toStart = createOps(base, (d) => {
    keyedList(d.tasks, "id").move("t3", "start")
  })
  expect(toStart.nextState.tasks.map((task) => task.id)).toEqual(["t3", "t1", "t2"])
  expect(toStart.ops).toEqual([{ kind: "move", path: ["tasks"], from: { id: "t3" }, to: 0 }])

  // on a list somebody else added to meanwhile, it is still the end, and still the start
  const grown = { tasks: [{ id: "t0", title: "zero" }, ...base.tasks, { id: "t4", title: "four" }] }
  expect(applyOps(grown, toEnd.ops).tasks.map((task) => task.id)).toEqual([
    "t0",
    "t2",
    "t3",
    "t4",
    "t1",
  ])
  expect(applyOps(grown, toStart.ops).tasks.map((task) => task.id)).toEqual([
    "t3",
    "t0",
    "t1",
    "t2",
    "t4",
  ])
})
