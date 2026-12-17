import { it } from "vitest"
import type { StateSyncLogJSONValue } from "../../src/contracts/json"
import { merkleRoot } from "../../src/encoding/chunkTree"
import { applyOps, type StateSyncLogOp } from "../../src/index"

// BENCH=1 npx vitest run wideArrayHash.bench

const RUNS = 15

/** A card of about 450 bytes of JSON. */
const card = (i: number, version = 0) => ({
  id: `card-${i}`,
  title: `Card number ${i}`,
  done: i % 3 === 0,
  version,
  notes: `${"lorem ipsum dolor sit amet ".repeat(14)}${i}`,
})

type ListState = { list: StateSyncLogJSONValue[] }
type MapState = { map: Record<string, StateSyncLogJSONValue> }

const insert = (index: number, value: StateSyncLogJSONValue): StateSyncLogOp => ({
  kind: "splice",
  path: ["list"],
  index,
  deleteCount: 0,
  inserts: [value],
})

/** The ops of one edit of a list of `count` cards, the `run`-th time. */
const listEdits: Record<string, (count: number, run: number) => StateSyncLogOp[]> = {
  "change one": (count, run) => [
    { kind: "set", path: ["list"], key: count >> 1, value: card(count >> 1, run + 1) },
  ],
  "insert at the start": (_, run) => [insert(0, card(-1 - run))],
  "append at the end": (_, run) => [
    { kind: "splice", path: ["list"], index: "end", deleteCount: 0, inserts: [card(1e7 + run)] },
  ],
  "two far inserts": (count, run) => [
    insert(count >> 2, card(2e7 + run)),
    insert((count >> 2) * 3, card(3e7 + run)),
  ],
  move: (count, run) => [
    { kind: "move", path: ["list"], from: (count >> 2) + run, to: (count >> 2) * 3 },
  ],
}

/** The median time `merkleRoot` takes on `state` after each of RUNS edits of it. */
function medianHashTime<S extends StateSyncLogJSONValue>(
  state: S,
  edit: (state: S, run: number) => S
): string {
  merkleRoot(state)
  const times: number[] = []
  for (let run = 0; run < RUNS; run++) {
    state = edit(state, run)
    const start = performance.now()
    merkleRoot(state)
    times.push(performance.now() - start)
  }
  times.sort((a, b) => a - b)
  return times[times.length >> 1].toFixed(2)
}

it("hashes a wide array or object after one edit", () => {
  for (const count of [20_000, 100_000]) {
    for (const [name, edit] of Object.entries(listEdits)) {
      const state: ListState = { list: Array.from({ length: count }, (_, i) => card(i)) }
      const median = medianHashTime(state, (before, run) => applyOps(before, edit(count, run)))
      console.log(`array of ${count}, ${name}: median ${median} ms`)
    }

    const state: MapState = { map: {} }
    for (let i = 0; i < count; i++) state.map[`k${i}`] = card(i)
    const median = medianHashTime(state, (before, run) =>
      applyOps(before, [
        { kind: "set", path: ["map"], key: `k${run * 7}`, value: card(run, run + 1) },
      ])
    )
    console.log(`object of ${count} keys, change one: median ${median} ms`)
  }
}, 300_000)
