import { describe, expect, it } from "vitest"
import { createOps } from "../../src/createOps/createOps"
import { editText } from "../../src/createOps/editText"
import type { StateSyncLogDraft } from "../../src/createOps/interface"
import { keyedList } from "../../src/createOps/keyedList"
import { orderedMap } from "../../src/createOps/orderedMap"
import { replace } from "../../src/createOps/replaceDraft"
import { sortList } from "../../src/createOps/sortList"
import { increment } from "../../src/createOps/valueHelpers"
import { applyOps } from "../../src/ops/applyOps"
import { isKeyReferenceCheckOn } from "../../src/ops/keyReferenceCheck"
import { seeded } from "../scheduler"
import { jsonCopy } from "../utils"

// Whether an item `keyedList` handed out is still the first one with its key is decided from
// the changes made since it was last found first, without looking through its list again. The
// suite runs with the reference check on (test/setup.ts): each of those answers, and each lookup
// of `keyedList`, is compared where it is given with `indexOfItemKey` over the whole list, read
// through the proxies. These tests run the recipes that could tell the two apart, and expect no
// difference.

type Sub = { id: string | number; n: number }
type Task = { id: string | number; n: number; subs: Sub[]; t?: string; code?: string }
type Board = { tasks: Task[]; other: Task[]; lists: (string | number)[][]; nums: number[][] }
type Draft = StateSyncLogDraft<Board>
/** Runs a part of a recipe; one that throws is written down, and the recipe goes on. */
type Step = (edit: () => unknown) => void

const task = (id: string | number): Task => ({ id, n: 0, subs: [{ id: "s1", n: 0 }] })
const board = (): Board => ({
  tasks: [task("a"), task("b"), task("c"), task("d")],
  other: [task("o1"), task("c"), task("o2")],
  lists: [["p", "x"], ["q"], ["c", "1"], ["r"]],
  nums: [[1], [2, 2], [3, 3, 3]],
})

/** What a recipe gives: what each step threw, and the ops and next state, as JSON. */
function outcome<B extends object = Board>(
  base: B,
  recipe: (d: StateSyncLogDraft<B>, step: Step) => void
): { steps: string[]; ops: Parameters<typeof applyOps>[1]; nextState: B } {
  const steps: string[] = []
  const step: Step = (edit) => {
    try {
      edit()
      steps.push("ok")
    } catch (error) {
      steps.push((error as Error).message)
    }
  }
  const { nextState, ops } = createOps(base, (d) => recipe(d, step))
  return jsonCopy({ steps, ops, nextState })
}

/** An item whose id is a string, as a text edit of it needs. */
const withTextId = (item: Task) => item as { id: string }
/** Lists of keys, keyed by their first one. */
const byFirst = (lists: (string | number)[][]) => lists as unknown as [string | number][]

const NOT_FIRST = "not the first one with that key"

/** Each one finds an item first, edits it, does something, and edits it again. */
const sequences: Record<
  string,
  { lastEditThrows: boolean; recipe: (d: Draft, step: Step) => void }
> = {
  "the same item put again before itself": {
    lastEditThrows: true,
    recipe: (d, step) => {
      const c = keyedList(d.tasks, "id").get("c")!
      step(() => (c.n = 1))
      step(() => d.tasks.unshift(c))
      step(() => (c.n = 2))
    },
  },
  "its own key rewritten to the one of an item before it": {
    lastEditThrows: true,
    recipe: (d, step) => {
      const c = keyedList(d.tasks, "id").get("c")!
      step(() => (c.n = 1))
      step(() => (c.id = "a"))
      step(() => (c.n = 2))
    },
  },
  // a key that is not equal to itself reaches no item, not even this one
  "its own key rewritten to NaN": {
    lastEditThrows: true,
    recipe: (d, step) => {
      const c = keyedList(d.tasks, "id").get("c")!
      step(() => (c.n = 1))
      step(() => (c.id = Number.NaN))
      step(() => (c.n = 2))
    },
  },
  "the key of an item before it rewritten to its key": {
    lastEditThrows: true,
    recipe: (d, step) => {
      const c = keyedList(d.tasks, "id").get("c")!
      step(() => (c.n = 1))
      step(() => (d.tasks[0].id = "c"))
      step(() => (c.n = 2))
    },
  },
  "an item with its key inserted before it": {
    lastEditThrows: true,
    recipe: (d, step) => {
      const c = keyedList(d.tasks, "id").get("c")!
      step(() => (c.n = 1))
      step(() => d.tasks.splice(1, 0, task("c")))
      step(() => (c.n = 2))
    },
  },
  "an item with its key inserted before it right after it was handed out": {
    lastEditThrows: true,
    recipe: (d, step) => {
      const c = keyedList(d.tasks, "id").get("c")!
      step(() => d.tasks.unshift(task("c")))
      step(() => (c.n = 1))
    },
  },
  // it is named by its key in the list that handed it out, though it was not read from it
  "an item moved in from another list, handed out there, then given an item with its key before it":
    {
      lastEditThrows: true,
      recipe: (d, step) => {
        const moved = d.other[0]
        step(() => d.other.splice(0, 1))
        step(() => d.tasks.push(moved))
        const o1 = keyedList(d.tasks, "id").get("o1")!
        step(() => d.tasks.splice(1, 0, task("o1")))
        step(() => (o1.n = 1))
      },
    },
  "an item with its key inserted exactly at its place": {
    lastEditThrows: true,
    recipe: (d, step) => {
      const c = keyedList(d.tasks, "id").get("c")!
      step(() => (c.n = 1))
      step(() => d.tasks.splice(2, 0, task("c")))
      step(() => (c.n = 2))
    },
  },
  "items with its key inserted, set and pushed after it": {
    lastEditThrows: false,
    recipe: (d, step) => {
      const c = keyedList(d.tasks, "id").get("c")!
      step(() => (c.n = 1))
      step(() => d.tasks.splice(3, 0, task("c")))
      step(() => (c.n = 2))
      step(() => (d.tasks[4] = task("c")))
      step(() => (c.n = 3))
      step(() => d.tasks.pop())
      step(() => d.tasks.push(task("c")))
      step(() => (c.n = 4))
    },
  },
  "its own place set to a copy of it": {
    lastEditThrows: false,
    recipe: (d, step) => {
      const c = keyedList(d.tasks, "id").get("c")!
      step(() => (c.n = 1))
      step(() => (d.tasks[2] = task("c")))
      step(() => (c.n = 2))
    },
  },
  "the place before it set to an item with its key": {
    lastEditThrows: true,
    recipe: (d, step) => {
      const c = keyedList(d.tasks, "id").get("c")!
      step(() => (c.n = 1))
      step(() => (d.tasks[1] = task("c")))
      step(() => (c.n = 2))
    },
  },
  "the list cut before it, an item with its key pushed, then it": {
    lastEditThrows: true,
    recipe: (d, step) => {
      const c = keyedList(d.tasks, "id").get("c")!
      step(() => (c.n = 1))
      step(() => (d.tasks.length = 2))
      step(() => d.tasks.push(task("c")))
      step(() => d.tasks.push(c))
      step(() => (c.n = 2))
    },
  },
  "a list that already had its key later, reversed": {
    lastEditThrows: true,
    recipe: (d, step) => {
      d.tasks.push(task("c"))
      const c = keyedList(d.tasks, "id").get("c")!
      step(() => (c.n = 1))
      step(() => d.tasks.reverse())
      step(() => (c.n = 2))
    },
  },
  "a list that already had its key later, sorted": {
    lastEditThrows: true,
    recipe: (d, step) => {
      d.tasks.push({ ...task("c"), n: -5 })
      const c = keyedList(d.tasks, "id").get("c")!
      step(() => (c.n = 1))
      step(() => sortList(d.tasks, { by: (t) => t.n }))
      step(() => (c.n = 2))
    },
  },
  "a list that already had its key later, sorted with a comparator": {
    lastEditThrows: true,
    recipe: (d, step) => {
      d.tasks.push({ ...task("c"), n: -5 })
      const c = keyedList(d.tasks, "id").get("c")!
      step(() => (c.n = 1))
      step(() => d.tasks.sort((x, y) => x.n - y.n))
      step(() => (c.n = 2))
    },
  },
  "a list that already had its key later, its items copied within": {
    lastEditThrows: true,
    recipe: (d, step) => {
      d.tasks.push(task("c"))
      const c = keyedList(d.tasks, "id").get("c")!
      step(() => (c.n = 1))
      step(() => d.tasks.copyWithin(0, 4, 5))
      step(() => (c.n = 2))
    },
  },
  "a list that already had its key later, moved by key": {
    lastEditThrows: false,
    recipe: (d, step) => {
      d.tasks.push(task("c"))
      const tasks = keyedList(d.tasks, "id")
      const c = tasks.get("c")!
      step(() => (c.n = 1))
      step(() => tasks.move("c", { after: "d" }))
      step(() => (c.n = 2))
    },
  },
  "the key of an item before it changed by text edits merged into one op": {
    lastEditThrows: true,
    recipe: (d, step) => {
      const c = keyedList(d.tasks, "id").get("c")!
      step(() => (c.n = 1))
      const text = editText(() => withTextId(d.tasks[0]).id)
      step(() => text.set("cc"))
      step(() => text.set("c"))
      step(() => (c.n = 2))
    },
  },
  "the key of an item before it changed by a text edit merged after it was found": {
    lastEditThrows: true,
    recipe: (d, step) => {
      const c = keyedList(d.tasks, "id").get("c")!
      const text = editText(() => withTextId(d.tasks[0]).id)
      step(() => text.set("x"))
      step(() => (c.n = 1))
      step(() => text.set("c"))
      step(() => (c.n = 2))
    },
  },
  "an item moved in from another list, then given its key": {
    lastEditThrows: true,
    recipe: (d, step) => {
      const c = keyedList(d.tasks, "id").get("c")!
      step(() => (c.n = 1))
      const moved = d.other[0]
      step(() => d.other.splice(0, 1))
      step(() => d.tasks.unshift(moved))
      step(() => (c.n = 2))
      step(() => (moved.id = "c"))
      step(() => (c.n = 3))
    },
  },
  "an item with its key moved in from another list": {
    lastEditThrows: true,
    recipe: (d, step) => {
      const c = keyedList(d.tasks, "id").get("c")!
      step(() => (c.n = 1))
      const moved = d.other[1]
      step(() => d.other.splice(1, 1))
      step(() => d.tasks.unshift(moved))
      step(() => (c.n = 2))
    },
  },
  "an item that is also in another list (an alias)": {
    lastEditThrows: false,
    recipe: (d, step) => {
      const c = keyedList(d.tasks, "id").get("c")!
      step(() => (c.n = 1))
      step(() => d.other.push(c))
      step(() => (c.n = 2))
      step(() => (d.other[0].id = "c"))
      step(() => (c.n = 3))
    },
  },
  "an item before it, also in another list, given its key there": {
    lastEditThrows: true,
    recipe: (d, step) => {
      const c = keyedList(d.tasks, "id").get("c")!
      step(() => (c.n = 1))
      step(() => d.other.push(d.tasks[0]))
      step(() => (c.n = 2))
      step(() => (d.other[3].id = "c"))
      step(() => (c.n = 3))
    },
  },
  'lists keyed by "0", where a shift in a list before it brings its key forward': {
    lastEditThrows: true,
    recipe: (d, step) => {
      const c = keyedList(byFirst(d.lists), "0").get("c")! as (string | number)[]
      step(() => c.push("y"))
      step(() => d.lists[0].splice(0, 1, "q2", "c"))
      step(() => c.push("w"))
      step(() => d.lists[0].shift())
      step(() => c.push("v"))
    },
  },
  'lists keyed by "length", where a push in a list before it gives it its length': {
    lastEditThrows: true,
    recipe: (d, step) => {
      const c = keyedList(d.nums, "length").get(3)!
      step(() => c.push(9))
      step(() => c.pop())
      step(() => d.nums[1].push(2))
      step(() => c.push(8))
    },
  },
  "the numeric key of an item before it incremented to its key": {
    lastEditThrows: true,
    recipe: (d, step) => {
      d.tasks[0].id = 1
      d.tasks[2].id = 2
      const c = keyedList(d.tasks, "id").get(2)!
      step(() => (c.n = 1))
      step(() => increment(() => d.tasks[0].id as number))
      step(() => (c.n = 2))
    },
  },
  'the key "1" of an item before it changed to 1': {
    lastEditThrows: true,
    recipe: (d, step) => {
      d.tasks[0].id = "1"
      d.tasks[2].id = 1
      const c = keyedList(d.tasks, "id").get(1)!
      step(() => (c.n = 1))
      step(() => (d.tasks[0].id = 1))
      step(() => (c.n = 2))
    },
  },
  "its list taken out, given an item with its key, and put back": {
    lastEditThrows: true,
    recipe: (d, step) => {
      const c = keyedList(d.tasks, "id").get("c")!
      step(() => (c.n = 1))
      const tasks = d.tasks
      step(() => (d.tasks = []))
      step(() => tasks.unshift(task("c")))
      step(() => (d.tasks = tasks))
      step(() => (c.n = 2))
    },
  },
  "an item before it replaced by one with its key": {
    lastEditThrows: true,
    recipe: (d, step) => {
      const c = keyedList(d.tasks, "id").get("c")!
      step(() => (c.n = 1))
      step(() => replace(d.tasks[1], task("c")))
      step(() => (c.n = 2))
    },
  },
  "the item handed out again by another key field, then that key taken before it": {
    lastEditThrows: true,
    recipe: (d, step) => {
      d.tasks[2].t = "x"
      const c = keyedList(d.tasks, "id").get("c")!
      step(() => (c.n = 1))
      step(() => keyedList(d.tasks as { t: string }[], "t").get("x"))
      step(() => (c.n = 2))
      step(() => (d.tasks[0].t = "x"))
      step(() => (c.n = 3))
    },
  },
  "an item before it given its key, then its old key back": {
    lastEditThrows: false,
    recipe: (d, step) => {
      const c = keyedList(d.tasks, "id").get("c")!
      step(() => (c.n = 1))
      step(() => (d.tasks[0].id = "c"))
      step(() => (c.n = 2))
      step(() => (d.tasks[0].id = "a"))
      step(() => (c.n = 3))
    },
  },
  "a keyed item inside a keyed item, given an item with its key before it": {
    lastEditThrows: true,
    recipe: (d, step) => {
      const c = keyedList(d.tasks, "id").get("c")!
      const s = keyedList(c.subs, "id").get("s1")!
      step(() => (s.n = 1))
      step(() => c.subs.unshift({ id: "s1", n: 9 }))
      step(() => (s.n = 2))
    },
  },
  "a keyed item inside a keyed item whose own key is taken before it": {
    lastEditThrows: true,
    recipe: (d, step) => {
      const c = keyedList(d.tasks, "id").get("c")!
      const s = keyedList(c.subs, "id").get("s1")!
      step(() => (s.n = 1))
      step(() => (d.tasks[1].id = "c"))
      step(() => (s.n = 2))
    },
  },
}

describe("an item found the first one with its key, edited again", () => {
  for (const [name, { lastEditThrows, recipe }] of Object.entries(sequences)) {
    it(`gives what looking through its list gives: ${name}`, () => {
      const { steps, ops, nextState } = outcome(board(), recipe)
      // nothing else was thrown on the way
      for (const thrown of steps.filter((step) => step !== "ok"))
        expect(thrown).toContain(NOT_FIRST)
      expect(steps.at(-1)?.includes(NOT_FIRST)).toBe(lastEditThrows)
      // the ops reach, applied to the same state, the items the recipe edited
      expect(jsonCopy(applyOps(board(), ops))).toStrictEqual(nextState)
    })
  }

  it("runs with the reference check on", () => {
    expect(isKeyReferenceCheckOn()).toBe(true)
  })

  it("is named by its own key field after it was out, handed out elsewhere by another field, and back", () => {
    type Row = { id: string; code: string; n: number }
    const base = {
      rows: Array.from({ length: 9 }, (_, i): Row => ({ id: String(i), code: "x", n: 0 })),
      tmp: [] as Row[],
    }
    const { steps, ops, nextState } = outcome(jsonCopy(base), (d, step) => {
      const a = keyedList(d.rows, "id").get("8")!
      step(() => d.rows.splice(8, 1))
      step(() => d.tmp.push(a))
      step(() => keyedList(d.tmp, "code").get("x"))
      step(() => d.tmp.splice(0, 1))
      step(() => d.rows.splice(8, 0, a))
      step(() => (a.n = 1))
    })
    expect(steps).toStrictEqual(Array(6).fill("ok"))
    expect(ops.at(-1)).toStrictEqual({
      kind: "set",
      path: ["rows", { id: "8" }],
      key: "n",
      value: 1,
    })
    expect(jsonCopy(applyOps(jsonCopy(base), ops))).toStrictEqual(nextState)
  })
})

describe("an item found the first one with its key by a check that records no op", () => {
  it("is looked for again after a text edit merged into the op before that check", () => {
    type Entry = { id: string; n: number; byId: Record<string, { n: number }>; ids: string[] }
    const entry = (id: string): Entry => ({ id, n: 0, byId: {}, ids: [] })
    const base = { entries: [entry("y"), entry("xy")] }
    const recipe = (d: StateSyncLogDraft<typeof base>) => {
      const entries = keyedList(d.entries, "id")
      const y = entries.get("y")!
      const xy = entries.get("xy")!
      const text = editText(() => y.id)
      text.set("x")
      // finds `xy` the first one with its key on the way to its list of ids, then throws before
      // recording anything: the next text edit is merged into the last one
      expect(() => orderedMap(xy.byId, xy.ids).add("n", { n: 0 }, { before: "missing" })).toThrow(
        "there is no item with id missing"
      )
      text.set("xy")
      xy.n = 1
    }
    // without the note of the merged edit, `xy` would be taken for the first one still
    expect(() => createOps(jsonCopy(base), recipe)).toThrow(NOT_FIRST)
  })
})

describe("random recipes", () => {
  it("give what looking through the list on every op gives", () => {
    const KEYS: readonly (string | number)[] = ["x", "y", "z", 1, "1"]
    const CODES = ["p", "q"] as const
    let editsThatThrew = 0
    let editsRecorded = 0
    for (let seed = 1; seed <= 1500; seed++) {
      const random = seeded(seed)
      const int = (n: number) => Math.floor(random() * n)
      const pick = <T>(items: readonly T[]): T => items[int(items.length)]
      const item = (): Task => ({ id: pick(KEYS), n: 0, subs: [], code: pick(CODES) })
      const base: Board = {
        tasks: Array.from({ length: 6 }, item),
        other: Array.from({ length: 3 }, item),
        lists: [["x", 1], ["y"], ["z", "1", 2]],
        nums: [],
      }
      const choices = Array.from({ length: 40 * 6 }, () => random())
      const recipe = (d: Draft, step: Step) => {
        let next = 0
        const choice = () => choices[next++ % choices.length]
        const pickC = <T>(items: readonly T[]): T => items[Math.floor(choice() * items.length)]
        const place = (list: unknown[]) => Math.floor(choice() * (list.length + 1))
        const newItem = (): Task => ({ id: pickC(KEYS), n: 0, subs: [], code: pickC(CODES) })
        const held: Task[] = []
        const heldLists: (string | number)[][] = []
        for (let i = 0; i < 40; i++) {
          const list = choice() < 0.75 ? d.tasks : d.other
          // edits of the items handed out are most of what a recipe does
          const kind = choice() < 0.4 ? 2 : Math.floor(choice() * 17)
          step(() => {
            switch (kind) {
              case 0:
              case 1: {
                const found = keyedList(list, "id").get(pickC(KEYS))
                if (found) held.push(found)
                break
              }
              case 2:
              case 3:
              case 4:
                if (held.length > 0) pickC(held).n++
                break
              case 5:
                if (held.length > 0) pickC(held).subs.push({ id: "s", n: 0 })
                break
              case 6:
                if (list.length > 0) list[Math.floor(choice() * list.length)].id = pickC(KEYS)
                break
              case 7:
                list.splice(place(list), choice() < 0.5 ? 0 : 1, newItem())
                break
              case 8:
                if (held.length > 0) list.splice(place(list), 0, pickC(held))
                break
              case 9:
                if (choice() < 0.5) {
                  list.reverse()
                } else {
                  list.sort((a, b) => String(a.id).localeCompare(String(b.id)))
                }
                break
              case 10: {
                const keyed = keyedList(list, "id")
                const key = pickC(KEYS)
                const anchor = pickC(KEYS)
                if (keyed.has(key) && keyed.has(anchor)) keyed.move(key, { before: anchor })
                break
              }
              case 11:
                if (list.length > 0) {
                  const it = list[Math.floor(choice() * list.length)]
                  if (typeof it.id === "string") {
                    editText(() => withTextId(it).id).set(String(pickC(KEYS)))
                  } else {
                    increment(() => it.id as number)
                  }
                }
                break
              case 12: {
                // an item taken from the other list
                const from = list === d.tasks ? d.other : d.tasks
                if (from.length > 0) {
                  const at = Math.floor(choice() * from.length)
                  const it = from[at]
                  from.splice(at, 1)
                  list.unshift(it)
                }
                break
              }
              case 13: {
                // the list taken out, changed, and put back
                const tasks = d.tasks
                d.tasks = []
                tasks.unshift(newItem())
                d.tasks = tasks
                break
              }
              case 14:
                if (list.length > 0) replace(list[Math.floor(choice() * list.length)], newItem())
                break
              case 15: {
                // a held item taken out of its list, handed out in the other one by another key
                // field, and put back where it was
                if (held.length === 0) break
                const it = pickC(held)
                const at = list.indexOf(it)
                if (at === -1) break
                const away = list === d.tasks ? d.other : d.tasks
                list.splice(at, 1)
                away.push(it)
                keyedList(away as { code: string }[], "code").get(it.code!)
                away.splice(away.indexOf(it), 1)
                list.splice(at, 0, it)
                break
              }
              default: {
                if (choice() < 0.5) {
                  const found = keyedList(byFirst(d.lists), "0").get(pickC(["x", "y", "z", "1", 2]))
                  if (found) heldLists.push(found as (string | number)[])
                } else if (heldLists.length > 0) {
                  pickC(heldLists).push(pickC(KEYS))
                }
                const inner = pickC(d.lists)
                if (choice() < 0.5 && inner.length > 0) {
                  inner.shift()
                } else {
                  inner.unshift(pickC(KEYS))
                }
              }
            }
          })
        }
      }
      const { steps, ops, nextState } = outcome(jsonCopy(base), recipe)
      // a recipe also throws for other reasons (a draft put under itself)
      editsThatThrew += steps.filter((thrown) => thrown.includes(NOT_FIRST)).length
      editsRecorded += ops.length
      expect(jsonCopy(applyOps(jsonCopy(base), ops))).toStrictEqual(nextState)
    }
    // both kinds are there
    expect(editsThatThrew).toBeGreaterThan(1000)
    expect(editsRecorded).toBeGreaterThan(10000)
  })
})
