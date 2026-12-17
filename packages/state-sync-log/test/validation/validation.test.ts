import { describe, expect, it } from "vitest"
import {
  applyOps,
  draft,
  failValidation,
  isStateSyncLogError,
  memoValidation,
  type StateSyncLogOp,
  StateSyncLogStore,
  type StateSyncLogTxRejected,
  type StateSyncLogValidate,
  update,
} from "../../src/index"
import { trackedValidatorOf } from "../../src/validation/trackedValidator"
import { loadDoc, settle } from "../utils"

type Task = { id: string; title: string; status: "todo" | "doing" | "done"; tags?: string[] }
type Board = {
  tasks: Task[]
  settings: { theme?: string; limit?: number }
  byId?: Record<string, string>
}

const board = (count: number): Board => ({
  tasks: Array.from({ length: count }, (_, i) => ({
    id: `t${i}`,
    title: `task ${i}`,
    status: "todo",
  })),
  settings: {},
})

/** Validates a chain of states the way a document does: each against the one before. */
function chain(validator: StateSyncLogValidate<Board>, start: Board) {
  let state = start
  const tracked = trackedValidatorOf(validator)
  const validate = (
    candidate: Board,
    { previous, ops }: { previous: Board; ops: StateSyncLogOp[] }
  ) => {
    const rejection = tracked(candidate, previous, ops)
    if (rejection) throw rejection
  }
  validate(state, { previous: state, ops: [] })
  return {
    get state() {
      return state
    },
    /** The message of the rejection, or null if the tx is valid (and then it is applied). */
    apply(ops: StateSyncLogOp[]): string | null | undefined {
      const candidate = applyOps(state, ops)
      try {
        validate(candidate, { previous: state, ops })
      } catch (error) {
        return (error as { message?: string }).message
      }
      state = candidate
      return null
    },
    /**
     * Txs that touch nothing a rule of these tests reads. Enough of them after a tracked run
     * make it worth it, so the rule stays tracked.
     */
    idle() {
      for (let i = 0; i < 8; i++) {
        const ops: StateSyncLogOp[] = [
          { kind: "set", path: ["tasks", state.tasks.length - 1], key: "tags", value: [`${i}`] },
        ]
        const candidate = applyOps(state, ops)
        validate(candidate, { previous: state, ops })
        state = candidate
      }
    },
  }
}

/**
 * A validator made of rules over the whole state: each is a memoized function, so it runs only
 * when a tx touches what it read. A rejection with no message gets the name of its rule.
 */
function validationRules<State extends object>(
  rules: Record<string, (state: State) => void>
): StateSyncLogValidate<State> {
  const memoized = Object.entries(rules).map(([name, rule]) =>
    memoValidation((state: State) => {
      try {
        rule(state)
      } catch (error) {
        if (isStateSyncLogError(error, "validation") && error.message === "validation") {
          failValidation(name)
        }
        throw error
      }
    })
  )
  return (state) => {
    for (const rule of memoized) rule(state)
  }
}

/** A rule written as a condition: rejects, with no message, when it does not hold. */
const check = (ok: boolean) => {
  if (!ok) failValidation()
}

const set = (
  path: (string | number)[],
  key: string | number,
  value: never | unknown
): StateSyncLogOp => ({ kind: "set", path, key, value }) as StateSyncLogOp

describe("a plain validator, as a document runs it", () => {
  it("runs again only when a tx touches something it read", () => {
    let runs = 0
    const doc = chain((b) => {
      runs++
      check(b.tasks.filter((task) => task.status === "doing").length <= 2)
    }, board(30))
    expect(runs).toBe(1)

    doc.idle() // tags, which it never read
    expect(doc.apply([set(["tasks", 3], "title", "renamed")])).toBeNull()
    expect(doc.apply([set(["settings"], "theme", "dark")])).toBeNull()
    expect(runs).toBe(1)

    expect(doc.apply([set(["tasks", 3], "status", "doing")])).toBeNull()
    expect(runs).toBe(2)
    doc.idle()
    expect(doc.apply([set(["tasks", 4], "status", "doing")])).toBeNull()
    doc.idle()
    expect(doc.apply([set(["tasks", 5], "status", "doing")])).toBe("validation")
    // a rejected state is not the next one: what follows is decided against the same state
    expect(doc.apply([set(["tasks", 5], "title", "x")])).toBeNull()
    expect(runs).toBe(4)
  })

  it("runs for every tx when it asks for the previous state, where `===` still works", () => {
    let runs = 0
    const changed: number[] = []
    const doc = chain((b, { previous }) => {
      runs++
      // a rule about the change: at most one task per tx
      const count = b.tasks.filter((task, i) => task !== previous.tasks[i]).length
      changed.push(count)
      if (count > 1) failValidation("one task at a time")
      // and the usual shortcut holds, tracked or not
      if (b.settings === previous.settings) return
      check(b.settings.theme !== "ugly")
    }, board(6))

    for (let i = 0; i < 20; i++) {
      expect(doc.apply([set(["tasks", i % 6], "title", `title ${i}`)])).toBeNull()
    }
    expect(doc.apply([set(["settings"], "limit", 1)])).toBeNull()
    expect(runs).toBe(22)
    expect(changed).toEqual([0, ...Array.from({ length: 20 }, () => 1), 0])
    expect(doc.apply([set(["tasks", 0], "title", "a"), set(["tasks", 1], "title", "b")])).toBe(
      "one task at a time"
    )
    expect(doc.apply([set(["settings"], "theme", "ugly")])).toBe("validation")
  })

  it("gives the same object the same proxy, wherever it is reached from", () => {
    const seen: boolean[] = []
    const doc = chain((b) => {
      const first = b.tasks[0]
      seen.push(first === b.tasks.at(0) && b.tasks.indexOf(b.tasks[1]) === 1)
    }, board(3))
    doc.apply([set(["tasks", 0], "title", "x")])
    expect(seen).toEqual([true, true])
  })

  it("runs a memoized function only for what changed in what it read", () => {
    const runs = { validator: 0, task: 0 }
    const validTask = memoValidation((task: Task) => {
      runs.task++
      check(task.title.trim() !== "")
    })
    const doc = chain((b) => {
      runs.validator++
      b.tasks.forEach(validTask)
    }, board(20))
    expect(runs).toEqual({ validator: 1, task: 20 })

    doc.idle() // changes the tags of the last task, 8 times
    expect(doc.apply([set(["tasks", 3], "status", "doing")])).toBeNull()
    expect(runs).toEqual({ validator: 1, task: 20 })

    // the task is checked again, and since it says what it said, the validator does not run
    expect(doc.apply([set(["tasks", 3], "title", "renamed")])).toBeNull()
    expect(runs).toEqual({ validator: 1, task: 21 })
    doc.idle()
    // now it says something else: the validator runs to see what it does with that
    expect(doc.apply([set(["tasks", 7], "title", " ")])).toBe("validation")
    expect(runs).toEqual({ validator: 2, task: 22 })
  })
})

describe("rules as memoized functions of the whole state", () => {
  it("runs a rule again only when something it read changed", () => {
    const runs = { maxDoing: 0, titles: 0, theme: 0 }
    const validate = validationRules<Board>({
      maxDoing: (b) => {
        runs.maxDoing++
        check(b.tasks.filter((task) => task.status === "doing").length <= 2)
      },
      titles: (b) => {
        runs.titles++
        check(b.tasks.every((task) => task.title.trim() !== ""))
      },
      theme: (b) => {
        runs.theme++
        check(b.settings.theme !== "ugly")
      },
    })
    const doc = chain(validate, board(50))
    expect(runs).toEqual({ maxDoing: 1, titles: 1, theme: 1 })

    doc.idle()
    expect(doc.apply([set(["tasks", 3], "title", "renamed")])).toBeNull()
    expect(runs).toEqual({ maxDoing: 1, titles: 2, theme: 1 })

    doc.idle()
    expect(doc.apply([set(["tasks", 3], "status", "doing")])).toBeNull()
    expect(runs).toEqual({ maxDoing: 2, titles: 2, theme: 1 })

    // something no rule read
    doc.idle()
    expect(doc.apply([set(["tasks", 4], "tags", ["x"]), set(["settings"], "limit", 3)])).toBeNull()
    expect(runs).toEqual({ maxDoing: 2, titles: 2, theme: 1 })

    doc.idle()
    expect(doc.apply([set(["settings"], "theme", "dark")])).toBeNull()
    expect(runs).toEqual({ maxDoing: 2, titles: 2, theme: 2 })

    // a list that changes length was read by whoever went through it
    doc.idle()
    expect(
      doc.apply([{ kind: "splice", path: ["tasks"], index: 0, deleteCount: 1, inserts: [] }])
    ).toBeNull()
    expect(runs).toEqual({ maxDoing: 3, titles: 3, theme: 2 })
  })

  it("rejects with the name of the rule, or with the message given to failValidation", () => {
    const validate = validationRules<Board>({
      maxDoing: (b) => {
        if (b.tasks.filter((task) => task.status === "doing").length > 1) failValidation()
      },
      titles: (b) => {
        for (const task of b.tasks) {
          if (task.title === "") failValidation(`task ${task.id} has no title`)
        }
      },
    })
    const doc = chain(validate, board(4))
    expect(doc.apply([set(["tasks", 0], "status", "doing")])).toBeNull()
    expect(doc.apply([set(["tasks", 1], "status", "doing")])).toBe("maxDoing")
    expect(doc.apply([set(["tasks", 2], "title", "")])).toBe("task t2 has no title")
    // the same state again gives the same answer, without running
    expect(doc.apply([set(["tasks", 2], "title", "")])).toBe("task t2 has no title")
    expect(doc.apply([set(["tasks", 2], "title", "fine")])).toBeNull()
  })

  it("notes keys, `in`, missing keys and whole objects", () => {
    const runs = { keys: 0, has: 0, missing: 0, whole: 0, json: 0 }
    const validate = validationRules<Board>({
      keys: (b) => {
        runs.keys++
        check(Object.keys(b.settings).length <= 2)
      },
      has: (b) => {
        runs.has++
        check(!("forbidden" in b.settings))
      },
      missing: (b) => {
        runs.missing++
        check(b.byId?.a !== "bad")
      },
      whole: (b) => {
        runs.whole++
        validSettings(b.settings)
      },
      json: (b) => {
        runs.json++
        check(JSON.stringify(b.tasks[0]).length < 200)
      },
    })
    const validSettings = memoValidation((settings: Board["settings"]) =>
      check(settings.limit !== 0)
    )
    const doc = chain(validate, board(2))
    const before = { ...runs }

    doc.idle()
    doc.apply([set(["tasks", 1], "title", "x")])
    expect(runs).toEqual(before)

    doc.idle()
    doc.apply([set(["settings"], "theme", "dark")])
    // `whole` goes through a memo that read only `limit`
    expect(runs).toEqual({ keys: 2, has: 1, missing: 1, whole: 1, json: 1 })

    doc.idle()
    doc.apply([set(["settings"], "theme", "light")]) // same keys
    expect(runs).toEqual({ keys: 2, has: 1, missing: 1, whole: 1, json: 1 })

    doc.idle()
    expect(doc.apply([set(["settings"], "forbidden", 1)])).toBe("has")
    doc.idle()
    expect(doc.apply([set(["settings"], "limit", 0)])).toBe("whole")
    doc.idle()
    expect(doc.apply([set([], "byId", { a: "bad" })])).toBe("missing")
    doc.idle()
    expect(doc.apply([set([], "byId", { a: "good" })])).toBeNull()
    doc.idle()
    expect(doc.apply([set(["tasks", 0], "tags", ["a"])])).toBeNull()
    expect(runs.json).toBe(2)
  })

  it("depends, through memoValidation, only on what the memoized function read", () => {
    const runs = { rule: 0, task: 0 }
    const validTask = memoValidation((task: Task) => {
      runs.task++
      check(task.title.trim() !== "")
    })
    const validate = validationRules<Board>({
      titles: (b) => {
        runs.rule++
        b.tasks.forEach(validTask)
      },
    })
    const doc = chain(validate, board(20))
    expect(runs).toEqual({ rule: 1, task: 20 })

    // a field of a task that the function never read
    doc.idle()
    expect(doc.apply([set(["tasks", 3], "status", "doing")])).toBeNull()
    expect(runs).toEqual({ rule: 1, task: 20 })

    // one it read: only that task is checked again. It says what it said, so the rule that
    // called it does not run
    doc.idle()
    expect(doc.apply([set(["tasks", 3], "title", "renamed")])).toBeNull()
    expect(runs).toEqual({ rule: 1, task: 21 })

    // the objects whose results were kept still carry what was read of them
    doc.idle()
    expect(doc.apply([set(["tasks", 5], "status", "done")])).toBeNull()
    expect(runs).toEqual({ rule: 1, task: 21 })
    doc.idle()
    // it says something else: the rule runs, to do with that what it does
    expect(doc.apply([set(["tasks", 5], "title", "")])).toBe("titles")
    expect(runs).toEqual({ rule: 2, task: 22 })
  })

  it("runs a memoized function again only if what it read changed, also when nested", () => {
    type Element = { id: string; x: number; note?: string }
    type Slide = { name: string; width: number; elements: Element[] }
    type Deck = { slides: Slide[] }
    const runs = { slide: 0, element: 0 }
    const validElement = memoValidation((element: Element) => {
      runs.element++
      check(element.x >= 0)
    })
    const validSlide = memoValidation((slide: Slide) => {
      runs.slide++
      slide.elements.forEach(validElement)
      check(slide.width > 0)
    })
    const validate = validationRules<Deck>({
      slides: (deck) => deck.slides.forEach(validSlide),
    })
    let state: Deck = {
      slides: Array.from({ length: 4 }, (_, s) => ({
        name: `slide ${s}`,
        width: 100 + s,
        elements: Array.from({ length: 5 }, (_, e) => ({ id: `${s}-${e}`, x: s * 10 + e })),
      })),
    }
    const tracked = trackedValidatorOf(validate)
    tracked(state, state, undefined)
    expect(runs).toEqual({ slide: 4, element: 20 })
    const apply = (...ops: StateSyncLogOp[]) => {
      const candidate = applyOps(state, ops)
      const rejection = tracked(candidate, state, ops)
      if (rejection) return rejection.message
      state = candidate
      return null
    }
    // nothing read: the rule does not run, and stays tracked
    for (let i = 0; i < 8; i++) expect(apply(set(["slides", 3], "name", `renamed ${i}`))).toBeNull()
    expect(apply(set(["slides", 2, "elements", 1], "note", "hello"))).toBeNull()
    expect(runs).toEqual({ slide: 4, element: 20 })

    // the width of slide 0: its function runs, its elements come from the cache. Slides 2 and
    // 3 are other objects by now, but the same in what was read of them
    expect(apply(set(["slides", 0], "width", 50))).toBeNull()
    expect(runs).toEqual({ slide: 5, element: 20 })

    // one element: that element, and not its slide, since the element says what it said
    for (let i = 0; i < 8; i++) expect(apply(set(["slides", 3], "name", `again ${i}`))).toBeNull()
    expect(apply(set(["slides", 1, "elements", 4], "x", 9))).toBeNull()
    expect(runs).toEqual({ slide: 5, element: 21 })

    // an element that is now rejected: its slide runs, to do with that what it does
    for (let i = 0; i < 8; i++) expect(apply(set(["slides", 3], "name", `more ${i}`))).toBeNull()
    expect(apply(set(["slides", 2, "elements", 1], "x", -1))).toBe("slides")
    expect(runs).toEqual({ slide: 6, element: 22 })
  })

  it("decides like the plain validator with memoized functions, when items move", () => {
    const validTask = memoValidation((task: Task) => {
      check(task.title.trim() !== "")
      check((task.tags?.length ?? 0) <= 2)
    })
    const validate = validationRules<Board>({
      tasks: (b) => b.tasks.forEach(validTask),
      few: (b) => check(b.tasks.length <= 12),
    })
    const plain = (b: Board) =>
      b.tasks.length <= 12 &&
      b.tasks.every((task) => task.title.trim() !== "" && (task.tags?.length ?? 0) <= 2)
    let seed = 5
    const random = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0
      return seed / 2 ** 32
    }
    const lines = [chain(validate, board(3)), chain(validate, board(3))]
    let rejected = 0
    for (let step = 0; step < 4000; step++) {
      const line = lines[step % 2]
      const { tasks } = line.state
      const at = Math.floor(random() * tasks.length)
      const roll = random()
      let ops: StateSyncLogOp[]
      if (roll < 0.15 || tasks.length === 0) {
        const task = { id: `n${step}`, title: random() < 0.1 ? " " : `new ${step}`, status: "todo" }
        ops = [{ kind: "splice", path: ["tasks"], index: at, deleteCount: 0, inserts: [task] }]
      } else if (roll < 0.3) {
        ops = [{ kind: "splice", path: ["tasks"], index: at, deleteCount: 1, inserts: [] }]
      } else if (roll < 0.4) {
        // a move: what is in each place is then another task
        const moved = tasks[at]
        ops = [
          { kind: "splice", path: ["tasks"], index: at, deleteCount: 1, inserts: [] },
          { kind: "splice", path: ["tasks"], index: 0, deleteCount: 0, inserts: [moved] },
        ]
      } else if (roll < 0.6) {
        ops = [set(["tasks", at], "status", ["todo", "doing", "done"][Math.floor(random() * 3)])]
      } else if (roll < 0.8) {
        ops = [set(["tasks", at], "title", random() < 0.15 ? "" : `title ${step}`)]
      } else {
        ops = [set(["tasks", at], "tags", Array.from({ length: Math.floor(random() * 4) }, String))]
      }
      const expected = plain(applyOps(line.state, ops))
      expect(line.apply(ops) === null).toBe(expected)
      if (!expected) rejected++
    }
    expect(rejected).toBeGreaterThan(100)
  })

  it("tracks the other arguments of a memoized function as it tracks the object", () => {
    type Element = { id: string; x: number; note?: string }
    type Slide = { title: string; width: number; elements: Element[] }
    type Deck = { slides: Slide[]; settings: { maxTitle: number; theme: string; scale?: number } }
    const runs = { slide: 0, element: 0 }
    const validElement = memoValidation((element: Element, slide: Slide) => {
      runs.element++
      if (element.x > slide.width) failValidation(`element ${element.id} is outside`)
    })
    const validSlide = memoValidation(
      (slide: Slide, settings: Deck["settings"], factor: number) => {
        runs.slide++
        if (slide.title.length > settings.maxTitle * factor) failValidation("title too long")
        for (const element of slide.elements) validElement(element, slide)
      }
    )
    const validate = validationRules<Deck>({
      slides: (deck) => {
        const scale = deck.settings.scale ?? 1
        for (const slide of deck.slides) validSlide(slide, deck.settings, scale)
      },
    })
    const tracked = trackedValidatorOf(validate)
    let state: Deck = {
      slides: Array.from({ length: 3 }, (_, s) => ({
        title: `slide ${s}`,
        width: 100 + s,
        elements: Array.from({ length: 4 }, (_, e) => ({ id: `${s}-${e}`, x: e })),
      })),
      settings: { maxTitle: 20, theme: "light" },
    }
    const apply = (...ops: StateSyncLogOp[]) => {
      const candidate = applyOps(state, ops)
      const rejection = tracked(candidate, state, ops)
      if (rejection) return rejection.message
      state = candidate
      return null
    }
    tracked(state, state, [])
    expect(runs).toEqual({ slide: 3, element: 12 })

    // something of the settings that nothing read
    for (let i = 0; i < 8; i++) expect(apply(set(["settings"], "theme", `theme ${i}`))).toBeNull()
    expect(runs).toEqual({ slide: 3, element: 12 })

    // what the slides read of the settings: every slide again, no element
    expect(apply(set(["settings"], "maxTitle", 10))).toBeNull()
    expect(runs).toEqual({ slide: 6, element: 12 })
    for (let i = 0; i < 8; i++) expect(apply(set(["settings"], "theme", `again ${i}`))).toBeNull()
    expect(apply(set(["settings"], "maxTitle", 3))).toBe("title too long")
    expect(runs).toEqual({ slide: 7, element: 12 }) // stopped at the first slide

    // what the elements read of their slide: that slide, and its elements
    for (let i = 0; i < 8; i++) expect(apply(set(["settings"], "theme", `more ${i}`))).toBeNull()
    // (slide 0 still has the outcome it had with these settings, from before the rejected try)
    expect(apply(set(["slides", 1], "width", 2))).toBe("element 1-3 is outside")
    expect(runs).toEqual({ slide: 8, element: 16 })
    expect(apply(set(["slides", 1], "width", 50))).toBeNull()

    // the title of a slide: that slide, and none of its elements (they did not read it)
    for (let i = 0; i < 8; i++) expect(apply(set(["settings"], "theme", `last ${i}`))).toBeNull()
    const before = { ...runs }
    expect(apply(set(["slides", 2], "title", "short"))).toBeNull()
    expect(runs).toEqual({ slide: before.slide + 1, element: before.element })

    // a primitive argument is compared by value
    const slides = runs.slide
    expect(apply(set(["settings"], "scale", 2))).toBeNull()
    expect(runs.slide).toBe(slides + 3)
  })

  it("finds the outcomes again when calls are added, removed or made in another order", () => {
    let ran: string[] = []
    const validTask = memoValidation((task: Task) => {
      ran.push(task.id)
      check(task.title.trim() !== "")
    })
    const tracked = trackedValidatorOf<Board>((b) => b.tasks.forEach(validTask))
    let state = board(30)
    tracked(state, state, undefined)
    const apply = (...ops: StateSyncLogOp[]) => {
      const previous = state
      state = applyOps(state, ops)
      ran = []
      expect(tracked(state, previous, ops)).toBeNull()
      return ran
    }
    const added = (id: string): Task => ({ id, title: id, status: "todo" })
    const splice = (index: number, deleteCount: number, ...inserts: Task[]): StateSyncLogOp => ({
      kind: "splice",
      path: ["tasks"],
      index,
      deleteCount,
      inserts,
    })

    expect(apply(splice(0, 0, added("first")))).toEqual(["first"])
    expect(apply(splice(10, 0, added("a"), added("b"), added("c")))).toEqual(["a", "b", "c"])
    expect(apply(splice(3, 1))).toEqual([])
    expect(apply(splice(5, 4))).toEqual([])
    // one that changes while others come and go
    expect(apply(splice(0, 1), set(["tasks", 7], "title", "renamed"))).toEqual([state.tasks[7].id])
    // all of them, in another order
    const reversed = [...state.tasks].reverse()
    expect(apply(splice(0, reversed.length, ...reversed))).toEqual([])
    // what is not asked for again is forgotten: it runs if it comes back
    const [gone] = state.tasks
    expect(apply(splice(0, 1))).toEqual([])
    expect(apply(splice(0, 0, gone))).toEqual([gone.id])
  })

  it("takes a primitive as the first argument, with the outcome of each value", () => {
    type Indexed = { order: string[]; byId: Record<string, { title: string; note?: string }> }
    let ran: string[] = []
    const validById = memoValidation((id: string, byId: Indexed["byId"]) => {
      ran.push(id)
      if (byId[id].title === "") failValidation(`${id} needs a title`)
    })
    const tracked = trackedValidatorOf<Indexed>((state) => {
      for (const id of state.order) validById(id, state.byId)
    })
    let state: Indexed = {
      order: ["a", "b", "c", "d"],
      byId: { a: { title: "A" }, b: { title: "B" }, c: { title: "C" }, d: { title: "D" } },
    }
    tracked(state, state, undefined)
    expect(ran).toEqual(["a", "b", "c", "d"])
    const apply = (...ops: StateSyncLogOp[]) => {
      const previous = state
      const candidate = applyOps(state, ops)
      ran = []
      const rejection = tracked(candidate, previous, ops)
      if (!rejection) state = candidate
      return rejection?.message ?? ran
    }
    // something of an entry that was not read
    expect(apply(set(["byId", "b"], "note", "hello"))).toEqual([])
    // one entry: `byId` is another object for every id, and the same in what each read of it
    expect(apply(set(["byId", "c"], "title", "C2"))).toEqual(["c"])
    // the ids in another order
    expect(
      apply({
        kind: "splice",
        path: ["order"],
        index: 0,
        deleteCount: 4,
        inserts: ["d", "c", "b", "a"],
      })
    ).toEqual([])
    expect(apply(set(["byId", "a"], "title", ""))).toBe("a needs a title")
  })

  it("just runs outside a document, where there is no run to hold the outcomes", () => {
    let runs = 0
    const validTask = memoValidation((task: Task, max: number) => {
      runs++
      if (task.title.length > max) failValidation("title too long")
    })
    const [task] = board(1).tasks
    validTask(task, 10)
    validTask(task, 10)
    expect(runs).toBe(2)
    expect(() => validTask(task, 2)).toThrow("title too long")
    // and as the callback of a `forEach`, which also passes the index and the list
    const noMax = memoValidation((each: Task) => {
      runs++
      if (each.title === "") failValidation()
    })
    board(3).tasks.forEach(noMax)
    expect(runs).toBe(6)
  })

  it("keeps an outcome for every set of arguments, whichever of them is the one that varies", () => {
    type Limits = { max: number; theme: string }
    type State = { limits: Limits; tasks: Task[] }
    let runs = 0
    // the object that stays is the first argument, and the many are the second
    const withinLimits = memoValidation((limits: Limits, task: Task) => {
      runs++
      if (task.title.length > limits.max) failValidation(`${task.id} is too long`)
    })
    const limits = { max: 10, theme: "light" }
    const tasks = board(50).tasks
    const tracked = trackedValidatorOf<State>((state) => {
      for (const task of state.tasks) withinLimits(state.limits, task)
    })
    let state: State = { limits, tasks }
    const apply = (ops: StateSyncLogOp[]) => {
      const previous = state
      state = applyOps(state, ops)
      return tracked(state, previous, ops)
    }
    tracked(state, state, undefined)
    expect(runs).toBe(50)
    runs = 0
    // something of a task that was not read, and something of the limits that was not read
    apply([{ kind: "set", path: ["tasks", 20], key: "status", value: "done" }])
    apply([{ kind: "set", path: ["limits"], key: "theme", value: "dark" }])
    expect(runs).toBe(0)
    apply([{ kind: "set", path: ["tasks", 20], key: "title", value: "renamed" }])
    expect(runs).toBe(1)
    expect(
      apply([{ kind: "set", path: ["tasks", 30], key: "title", value: "a very long title" }])
        ?.message
    ).toBe(`${tasks[30].id} is too long`)
  })

  it("does not let a rule change the state", () => {
    const validate = validationRules<Board>({
      cheat: (b) => {
        b.tasks.push({ id: "x", title: "x", status: "todo" })
      },
    })
    const state = board(1)
    expect(() => trackedValidatorOf(validate)(state, state, undefined)).toThrow(TypeError)
    expect(state.tasks.length).toBe(1)
  })

  it("runs a rule directly when tracking it does not pay", () => {
    const tracked: boolean[] = []
    let state = board(5)
    const validate = validationRules<Board>({
      titles: (b) => {
        tracked.push(b !== state)
        check(b.tasks.every((task) => task.title.trim() !== ""))
      },
    })
    validate(state, { previous: state })
    const edit = (title: string) => {
      const ops = [set(["tasks", 0], "title", title)]
      const previous = state
      state = applyOps(state, ops)
      try {
        validate(state, { previous })
        return true
      } catch {
        state = previous
        return false
      }
    }

    // every tx changes a title: tracking is tried less and less often
    for (let i = 0; i < 40; i++) expect(edit(`title ${i}`)).toBe(true)
    expect(tracked.length).toBe(41)
    expect(tracked.filter(Boolean).length).toBeLessThan(10)
    expect(edit(" ")).toBe(false)
    expect(edit("fine")).toBe(true)
  })

  it("decides like the plain validator, on every state of a random run", () => {
    const rules = {
      maxDoing: (b: Board) => b.tasks.filter((task) => task.status === "doing").length <= 3,
      titles: (b: Board) => b.tasks.every((task) => task.title.trim() !== ""),
      size: (b: Board) => b.tasks.length <= 12 && Object.keys(b.settings).length <= 1,
      tags: (b: Board) => b.tasks.every((task) => (task.tags?.length ?? 0) <= 2),
    }
    const plain = (b: Board) => Object.values(rules).every((rule) => rule(b))
    const validate = validationRules<Board>(
      Object.fromEntries(
        Object.entries(rules).map(([name, rule]) => [name, (b: Board) => check(rule(b))])
      )
    )

    let seed = 11
    const random = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0
      return seed / 2 ** 32
    }
    // two lines of states, as the canonical and the optimistic one
    const lines = [chain(validate, board(3)), chain(validate, board(3))]
    let rejected = 0
    for (let step = 0; step < 3000; step++) {
      const line = lines[step % 2]
      const { tasks } = line.state
      const at = Math.floor(random() * tasks.length)
      const roll = random()
      let ops: StateSyncLogOp[]
      if (roll < 0.2 || tasks.length === 0) {
        const task = { id: `n${step}`, title: random() < 0.1 ? " " : `new ${step}`, status: "todo" }
        ops = [{ kind: "splice", path: ["tasks"], index: at, deleteCount: 0, inserts: [task] }]
      } else if (roll < 0.35) {
        ops = [{ kind: "splice", path: ["tasks"], index: at, deleteCount: 1, inserts: [] }]
      } else if (roll < 0.6) {
        ops = [set(["tasks", at], "status", ["todo", "doing", "done"][Math.floor(random() * 3)])]
      } else if (roll < 0.75) {
        ops = [set(["tasks", at], "title", random() < 0.15 ? "" : `title ${step}`)]
      } else if (roll < 0.85) {
        ops = [set(["tasks", at], "tags", Array.from({ length: Math.floor(random() * 4) }, String))]
      } else if (roll < 0.95) {
        ops = [set(["settings"], random() < 0.5 ? "theme" : "limit", step)]
      } else {
        ops = [{ kind: "delete", path: ["settings"], key: random() < 0.5 ? "theme" : "limit" }]
      }
      const expected = plain(applyOps(line.state, ops))
      const message = line.apply(ops)
      expect(message === null).toBe(expected)
      if (!expected) rejected++
    }
    expect(rejected).toBeGreaterThan(100)
  })

  it("works as the validator of a document", async () => {
    const store = new StateSyncLogStore()
    const storeDoc = await store.createDoc<Board>({ initialState: board(3) })
    const rejections: StateSyncLogTxRejected[] = []
    const open = () =>
      loadDoc<Board>({
        connection: storeDoc.createConnection(),
        validate: validationRules<Board>({
          maxDoing: (b) => {
            if (b.tasks.filter((task) => task.status === "doing").length > 1) failValidation()
          },
        }),
        whileLoading: (doc) => doc.subscribeTxRejected((event) => rejections.push(event)),
      })
    const alice = await open()
    const bob = await open()

    update(() => {
      draft(alice).tasks[0].status = "doing"
    })
    update(() => {
      draft(bob).tasks[1].status = "doing"
    })
    await alice.whenSynced()
    await bob.whenSynced()
    await settle()

    expect(bob.getState()).toStrictEqual(alice.getState())
    expect(bob.getState().tasks.map((task) => task.status)).toEqual(["doing", "todo", "todo"])
    expect(rejections).toMatchObject([{ reason: "validation", message: "maxDoing" }])
    expect(() =>
      update(() => {
        draft(alice).tasks[2].status = "doing"
      })
    ).toThrow(expect.objectContaining({ code: "validation", message: "maxDoing" }))
  })

  it("takes anything else a rule throws, or returns, as a bug of the rules", () => {
    const state = board(1)
    const throws = validationRules<Board>({
      broken: () => {
        throw new TypeError("bug")
      },
    })
    expect(() => throws(state, { previous: state })).toThrow(TypeError)
    // a rule written to answer true or false: `false` would otherwise pass for "valid"
    const answers = memoValidation((() => false) as unknown as (b: Board) => void)
    expect(() => answers(state)).toThrow(/validators return nothing/)
  })
})
