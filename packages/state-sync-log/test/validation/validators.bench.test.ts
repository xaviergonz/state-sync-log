import { describe, it } from "vitest"
import {
  applyOps,
  failValidation,
  memoValidation,
  type StateSyncLogOp,
  type StateSyncLogValidate,
} from "../../src/index"
import { trackedValidatorOf } from "../../src/validation/trackedValidator"

// BENCH=1 npx vitest run validators.bench

type Task = { id: string; title: string; status: "todo" | "doing" | "done"; blockedBy: string[] }
type Board = { tasks: Task[] }

const COUNT = 3000
// enough for the first, tracked runs of each rule to stop weighing
const ROUNDS = 3000

const maxDoing = (board: Board) => {
  if (board.tasks.filter((task) => task.status === "doing").length > 3) failValidation()
}
const validTitle = (task: Task) => {
  if (task.title.trim() === "") failValidation()
}

/** A rule over the whole board that is not cheap: no task waits, directly or not, for itself. */
function noCycles(board: Board): void {
  const blockedBy = new Map(board.tasks.map((task) => [task.id, task.blockedBy]))
  const state = new Map<string, 1 | 2>() // 1: being visited, 2: done
  const visit = (id: string): boolean => {
    const seen = state.get(id)
    if (seen !== undefined) return seen === 2
    state.set(id, 1)
    for (const other of blockedBy.get(id) ?? []) if (!visit(other)) return false
    state.set(id, 2)
    return true
  }
  if (!board.tasks.every((task) => visit(task.id))) failValidation()
}

const titles = (board: Board) => board.tasks.forEach(validTitle)

function validators(): Record<string, StateSyncLogValidate<Board>> {
  // one for each validator, as each would have in its own document
  const memoTitles = [0, 1, 2].map(() => memoValidation(validTitle))
  return {
    plain: (board) => {
      maxDoing(board)
      board.tasks.forEach(validTitle)
      noCycles(board)
    },
    "one memoValidation per rule": (() => {
      const rules = [memoValidation(maxDoing), memoValidation(titles), memoValidation(noCycles)]
      return (board: Board) => {
        for (const rule of rules) rule(board)
      }
    })(),
    memoValidation: (board) => {
      maxDoing(board)
      board.tasks.forEach(memoTitles[0])
      noCycles(board)
    },
    "previous + memoValidation": (board, { previous }) => {
      if (board.tasks === previous.tasks) return
      maxDoing(board)
      board.tasks.forEach(memoTitles[1])
      noCycles(board)
    },
    "one memoValidation per rule and per task": (() => {
      const rules = [
        memoValidation(maxDoing),
        memoValidation((board: Board) => board.tasks.forEach(memoTitles[2])),
        memoValidation(noCycles),
      ]
      return (board: Board) => {
        for (const rule of rules) rule(board)
      }
    })(),
  }
}

const edits: Record<string, (round: number) => StateSyncLogOp[]> = {
  "a title": (round) => [
    { kind: "set", path: ["tasks", (round * 7) % COUNT], key: "title", value: `title ${round}` },
  ],
  "a status": (round) => [
    {
      kind: "set",
      path: ["tasks", (round * 7) % COUNT],
      key: "status",
      value: round % 2 ? "done" : "todo",
    },
  ],
  "a new task": (round) => [
    {
      kind: "splice",
      path: ["tasks"],
      index: COUNT,
      deleteCount: round ? 1 : 0,
      inserts: [{ id: `n${round}`, title: "new", status: "todo", blockedBy: [] }],
    },
  ],
  // always to an earlier task, so that no cycle appears
  "a dependency": (round) => [
    {
      kind: "set",
      path: ["tasks", 1 + ((round * 7) % (COUNT - 1))],
      key: "blockedBy",
      value: [`t${(round * 7) % (COUNT - 1)}`],
    },
  ],
}

describe("validation bench", () => {
  it(`validates one edit in a board of ${COUNT} tasks`, { timeout: 120_000 }, () => {
    const start: Board = {
      tasks: Array.from({ length: COUNT }, (_, i) => ({
        id: `t${i}`,
        title: `task ${i}`,
        status: "todo",
        blockedBy: i > 0 && i % 3 === 0 ? [`t${i - 1}`] : [],
      })),
    }
    const rows: Record<string, Record<string, string>> = {}
    for (const [editName, edit] of Object.entries(edits)) {
      // the same states for every validator
      const states = [start]
      const ops: StateSyncLogOp[][] = []
      for (let round = 0; round < ROUNDS; round++) {
        ops.push(edit(round))
        states.push(applyOps(states[round], ops[round]))
      }
      const all = Object.entries(validators()).map(([name, validate]) => {
        // as a document runs it
        const tracked = trackedValidatorOf(validate)
        return [
          name,
          (candidate: Board, previous: Board, o: StateSyncLogOp[]) =>
            tracked(candidate, previous, o),
        ] as const
      })
      const { plain } = validators()
      all.unshift([
        "plain, called directly",
        (candidate, previous) => {
          plain(candidate, { previous })
          return null
        },
      ])
      for (const [name, validate] of all) {
        validate(start, start, [])
        const began = performance.now()
        for (let round = 0; round < ROUNDS; round++) {
          validate(states[round + 1], states[round], ops[round])
        }
        const micros = ((performance.now() - began) / ROUNDS) * 1000
        rows[name] = { ...rows[name], [editName]: `${micros.toFixed(1)} µs` }
      }
    }
    console.table(rows)
  })
})
