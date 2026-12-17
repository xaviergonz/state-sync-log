import { it } from "vitest"
import { applyOps, type StateSyncLogOp } from "../../src/index"

// BENCH=1 npx vitest run keyedPaths.bench

type Item = { id: string; n: number; subs: number[] }
type State = { list: Item[] }

const COUNT = 50_000
const OPS = 2000
const RUNS = 7

const state: State = {
  list: Array.from({ length: COUNT }, (_, i) => ({ id: `t${i}`, n: 0, subs: [] })),
}
const last = { id: `t${COUNT - 1}` }
const middle = { id: `t${COUNT / 2}` }

const cases: Record<string, StateSyncLogOp[]> = {
  "pushes under the last item, by key": Array.from({ length: OPS }, (_, i) => ({
    kind: "splice",
    path: ["list", last, "subs"],
    index: "end",
    deleteCount: 0,
    inserts: [i],
  })),
  "sets on the last item, by key": Array.from({ length: OPS }, (_, i) => ({
    kind: "set",
    path: ["list", last],
    key: "n",
    value: i,
  })),
  "sets alternating between two items, by key": Array.from({ length: OPS }, (_, i) => ({
    kind: "set",
    path: ["list", i % 2 === 0 ? middle : last],
    key: "n",
    value: i,
  })),
  "pushes under the last item, by position": Array.from({ length: OPS }, (_, i) => ({
    kind: "splice",
    path: ["list", COUNT - 1, "subs"],
    index: "end",
    deleteCount: 0,
    inserts: [i],
  })),
  "sets on the last item, by position": Array.from({ length: OPS }, (_, i) => ({
    kind: "set",
    path: ["list", COUNT - 1],
    key: "n",
    value: i,
  })),
}

it("applies many ops to one keyed item", () => {
  for (const [name, ops] of Object.entries(cases)) {
    const times: number[] = []
    for (let run = 0; run < RUNS; run++) {
      const start = performance.now()
      applyOps(state, ops)
      times.push(performance.now() - start)
    }
    times.sort((a, b) => a - b)
    console.log(`${name}: median ${times[RUNS >> 1].toFixed(2)} ms, best ${times[0].toFixed(2)} ms`)
  }
}, 60_000)
