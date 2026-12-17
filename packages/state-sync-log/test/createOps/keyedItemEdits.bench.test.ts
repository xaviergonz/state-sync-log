import { it } from "vitest"
import { createOps } from "../../src/createOps/createOps"
import type { StateSyncLogDraft } from "../../src/createOps/interface"
import { keyedList } from "../../src/createOps/keyedList"

// BENCH=1 npx vitest run keyedItemEdits.bench
// Many edits of items that `keyedList` handed out, in one recipe, near the end of a long list.

type Item = { id: string; n: number; subs: number[] }
type State = { tasks: Item[]; other: Item[] }
type Draft = StateSyncLogDraft<State>

const COUNT = 50_000
const OPS = 2000
const RUNS = 5

const state = (): State => ({
  tasks: Array.from({ length: COUNT }, (_, i) => ({ id: `t${i}`, n: 0, subs: [] })),
  other: Array.from({ length: 10 }, (_, i) => ({ id: `o${i}`, n: 0, subs: [] })),
})
const last = `t${COUNT - 1}`
const middle = `t${COUNT / 2}`
const item = (id: string): Item => ({ id, n: 0, subs: [] })

const cases: Record<string, (d: Draft) => void> = {
  "pushes under the last item": (d) => {
    const a = keyedList(d.tasks, "id").get(last)!
    for (let i = 0; i < OPS; i++) a.subs.push(i)
  },
  "sets on the last item": (d) => {
    const a = keyedList(d.tasks, "id").get(last)!
    for (let i = 0; i < OPS; i++) a.n = i
  },
  "sets alternating between two items": (d) => {
    const tasks = keyedList(d.tasks, "id")
    const a = tasks.get(last)!
    const b = tasks.get(middle)!
    for (let i = 0; i < OPS; i++) (i % 2 === 0 ? b : a).n = i
  },
  "pushes under the last item, each after a push to another list": (d) => {
    const a = keyedList(d.tasks, "id").get(last)!
    keyedList(d.other, "id").get("o0")
    for (let i = 0; i < OPS; i++) {
      d.other.push(item(`x${i}`))
      a.subs.push(i)
    }
  },
  "pushes under the last item, each after a push to its list": (d) => {
    const a = keyedList(d.tasks, "id").get(last)!
    for (let i = 0; i < OPS; i++) {
      d.tasks.push(item(`x${i}`))
      a.subs.push(i)
    }
  },
  "pushes under the last item, each after an insert at the start of its list": (d) => {
    const a = keyedList(d.tasks, "id").get(last)!
    for (let i = 0; i < OPS; i++) {
      d.tasks.unshift(item(`x${i}`))
      a.subs.push(i)
    }
  },
  "pushes under an item the recipe added": (d) => {
    const tasks = keyedList(d.tasks, "id")
    d.tasks.push(item("new"))
    const a = tasks.get("new")!
    for (let i = 0; i < OPS; i++) a.subs.push(i)
  },
  "pushes under the last item of a list read through drafts first": (d) => {
    d.tasks.find((t) => t.id === "none")
    const a = keyedList(d.tasks, "id").get(last)!
    for (let i = 0; i < OPS; i++) a.subs.push(i)
  },
  [`${COUNT} pushes to a list after keyedList`]: (d) => {
    keyedList(d.tasks, "id").get("t0")
    for (let i = 0; i < COUNT; i++) d.tasks.push(item(`p${i}`))
  },
  "pushes under the last item, by position": (d) => {
    const a = d.tasks[COUNT - 1]
    for (let i = 0; i < OPS; i++) a.subs.push(i)
  },
}

it("records many edits of keyed items", () => {
  for (const [name, recipe] of Object.entries(cases)) {
    const times: number[] = []
    for (let run = 0; run < RUNS; run++) {
      const base = state()
      const start = performance.now()
      createOps(base, recipe)
      times.push(performance.now() - start)
    }
    times.sort((a, b) => a - b)
    console.log(`${name}: median ${times[RUNS >> 1].toFixed(2)} ms, best ${times[0].toFixed(2)} ms`)
  }
}, 600_000)
