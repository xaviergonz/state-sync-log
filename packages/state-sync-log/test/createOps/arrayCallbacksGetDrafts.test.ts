import { describe, expect, test } from "vitest"
import { isDraft } from "../../src/createOps/utils"
import { applyOps, createOps, type StateSyncLogDraft } from "../../src/index"

type Row = { id: string; n: number }
type State = { rows: Row[] }

const rows = (): State => ({
  rows: [
    { id: "c", n: 3 },
    { id: "a", n: 1 },
    { id: "b", n: 2 },
  ],
})

/** Runs the recipe, and checks that the input is untouched and the ops make the next state. */
function check(recipe: (draft: StateSyncLogDraft<State>) => void, base = rows()) {
  const before = JSON.parse(JSON.stringify(base)) as State
  const result = createOps(base, recipe)
  expect(base).toEqual(before)
  expect(applyOps(before, result.ops)).toEqual(result.nextState)
  return result
}

describe("a draft list's sort", () => {
  test("hands its comparator drafts of the rows", () => {
    check((draft) => {
      draft.rows.sort((a, b) => {
        expect(isDraft(a)).toBe(true)
        expect(isDraft(b)).toBe(true)
        return a.n - b.n
      })
    })
  })

  test("a comparator that writes to a row records the write, and the input is untouched", () => {
    const { nextState, ops } = check((draft) => {
      draft.rows.sort((a, b) => {
        a.id = a.id.toUpperCase()
        b.id = b.id.toUpperCase()
        return a.n - b.n
      })
    })
    expect(nextState.rows.map((row) => row.id)).toEqual(["A", "B", "C"])
    // the writes come first, then the sort
    expect(ops.at(-1)?.kind).toBe("splice")
    expect(ops.slice(0, -1).every((op) => op.kind === "set")).toBe(true)
  })

  test("a comparator that writes and throws leaves the write recorded, and the input untouched", () => {
    const { nextState, ops } = check((draft) => {
      try {
        draft.rows.sort((a) => {
          a.id = "changed"
          throw new Error("no")
        })
      } catch {
        // the recipe goes on
      }
    })
    expect(ops).toHaveLength(1)
    expect(ops[0]).toMatchObject({ kind: "set", key: "id", value: "changed" })
    expect(nextState.rows.filter((row) => row.id === "changed")).toHaveLength(1)
  })

  test("a comparator that writes to a row the recipe inserted, and throws, records the write", () => {
    const inserted = { id: "z", n: 0 }
    const { nextState } = check((draft) => {
      draft.rows.push(inserted)
      try {
        draft.rows.sort((a, b) => {
          for (const row of [a, b]) {
            if (row.id === "z") {
              row.n = -1
              throw new Error("no")
            }
          }
          return a.n - b.n
        })
      } catch {
        // the recipe goes on
      }
    })
    expect(inserted).toEqual({ id: "z", n: 0 })
    expect(nextState.rows[3]).toEqual({ id: "z", n: -1 })
  })

  test("a comparator can write to frozen state, as any edit can", () => {
    const base = rows()
    for (const row of base.rows) Object.freeze(row)
    Object.freeze(base.rows)
    Object.freeze(base)
    const { nextState } = check((draft) => {
      draft.rows.sort((a, b) => {
        a.id = a.id.toUpperCase()
        b.id = b.id.toUpperCase()
        return a.n - b.n
      })
    }, base)
    expect(nextState.rows.map((row) => row.id)).toEqual(["A", "B", "C"])
  })

  test("the sort is the order the comparator's answers give", () => {
    const { nextState } = check((draft) => {
      draft.rows.sort((a, b) => a.n - b.n)
    })
    expect(nextState.rows.map((row) => row.id)).toEqual(["a", "b", "c"])
  })

  test("a comparator that changes the list itself throws, and what it changed is recorded", () => {
    for (const change of [
      (list: Row[]) => list.push({ id: "d", n: 4 }),
      (list: Row[]) => list.pop(),
      (list: Row[]) => {
        list[0] = { id: "x", n: 0 }
      },
    ]) {
      let changedOnce = false
      check((draft) => {
        expect(() =>
          draft.rows.sort((a, b) => {
            if (!changedOnce) {
              changedOnce = true
              change(draft.rows)
            }
            return a.n - b.n
          })
        ).toThrow("changed while it was being sorted")
      })
    }
  })

  test("without a comparator, primitives sort as the native sort does", () => {
    const { nextState } = createOps({ tags: ["b", "c", "a", "10", "9"] }, (draft) => {
      draft.tags.sort()
    })
    expect(nextState.tags).toEqual(["10", "9", "a", "b", "c"])
  })
})

describe("callbacks of the array methods that do not change the list get drafts", () => {
  /** Calls `seen` with the rows the method gives its callback; `seen` answers false. */
  type Call = (list: Row[], seen: (row: Row) => boolean) => void
  const calls: [string, Call][] = [
    ["find", (list, seen) => list.find((row) => seen(row))],
    ["findIndex", (list, seen) => list.findIndex((row) => seen(row))],
    ["findLast", (list, seen) => list.findLast((row) => seen(row))],
    ["findLastIndex", (list, seen) => list.findLastIndex((row) => seen(row))],
    ["some", (list, seen) => list.some((row) => seen(row))],
    ["every", (list, seen) => list.every((row) => !seen(row))],
    ["filter", (list, seen) => list.filter((row) => seen(row))],
    ["map", (list, seen) => list.map((row) => seen(row))],
    ["forEach", (list, seen) => list.forEach((row) => void seen(row))],
    ["reduce", (list, seen) => list.reduce((_, row) => seen(row), false)],
    ["reduceRight", (list, seen) => list.reduceRight((_, row) => seen(row), false)],
    ["flatMap", (list, seen) => list.flatMap((row) => [seen(row)])],
    ["toSorted", (list, seen) => list.toSorted((a, b) => Number(seen(a) || seen(b)))],
    [
      "for of",
      (list, seen) => {
        for (const row of list) seen(row)
      },
    ],
    [
      "values",
      (list, seen) => {
        for (const row of list.values()) seen(row)
      },
    ],
    [
      "entries",
      (list, seen) => {
        for (const [, row] of list.entries()) seen(row)
      },
    ],
    ["spread", (list, seen) => [...list].forEach((row) => void seen(row))],
    ["slice", (list, seen) => list.slice().forEach((row) => void seen(row))],
    [
      "at",
      (list, seen) => {
        for (let i = 0; i < list.length; i++) seen(list.at(i)!)
      },
    ],
  ]

  test.each(calls)("%s: a write to a row is a recorded edit", (_, call) => {
    const { nextState, ops } = check((draft) => {
      call(draft.rows, (row) => {
        expect(isDraft(row)).toBe(true)
        row.n += 100
        return false
      })
    })
    expect(ops.length).toBeGreaterThan(0)
    expect(nextState.rows.every((row) => row.n > 100)).toBe(true)
  })
})
