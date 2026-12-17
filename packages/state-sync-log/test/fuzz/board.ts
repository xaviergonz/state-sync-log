import {
  editText,
  expectUnchanged,
  failValidation,
  increment,
  keyedList,
  orderedMap,
  reconcile,
  replace,
  type StateSyncLogSchema,
  setIf,
  setIfMissing,
  setList,
  sortList,
} from "../../src/index"
import { splitsPair } from "../../src/ops/text"
import { deepEqual } from "../../src/utils/deep"
import { seeded } from "../scheduler"

// The document of the fuzz: a board as an application has it, with lists of objects that hold
// lists, a collection kept as items by id plus their order, a list used as a set, a list of
// numbers and a few settings. The edits are what its users do to it, through the helpers an
// application uses.

export type Check = { text: string; ok: boolean }

export type Task = {
  id: string
  title: string
  done: boolean
  points: number
  tags: string[]
  meta: { due?: string; owner?: string; checklist: Check[] }
}

/** `body`, when there is one, is long: past what a chunk holds inline. */
export type Note = { text: string; pinned: boolean; rev: number; body?: string }

export type Board = {
  tasks: Task[]
  /** By id, in the order of `noteOrder`. */
  notes: Record<string, Note>
  noteOrder: string[]
  tags: string[]
  log: number[]
  settings: {
    title: string
    theme?: string
    /** `max` from the migration of version 2 on, which renames it. */
    limit?: number
    max?: number
    counters: Record<string, number>
    /** Put by the migration of version 2. */
    schema?: number
  }
  /** How far each note was read: only of notes that are there. */
  readUpTo: Record<string, number>
  /** A long list: stored in groups, as a wide list is. */
  stream: number[]
  /** An object of very many keys: stored in buckets, and replayed as a wide object. */
  index: Record<string, number>
}

/** Generous: the thermostat of the edits keeps the board well below them. */
export const CAPS = {
  tasks: 48,
  notes: 24,
  log: 32,
  tags: 12,
  checklist: 8,
  points: 100,
  stream: 200,
  index: 1200,
}

/** The bands the wide parts are kept in: above the widths where they are stored in pieces. */
const STREAM_BAND = { min: 70, max: 140 }
const INDEX_BAND = { min: 1030, max: 1100 }

/** Whether a board is in the shape of the migration of version 2. */
const migrated = (board: Board) => board.settings.schema === 2

/** A task has fewer items in its checklist from the migration of version 2 on. */
const checklistCap = (board: Board) => (migrated(board) ? CAPS.checklist - 3 : CAPS.checklist)

/**
 * The rules of the board, in either shape: version 2 with its migration has the rules of its
 * shape. Some tie entities together, so that concurrent edits can break them.
 */
export function validateBoard(board: Board): void {
  if (board.tasks.length > CAPS.tasks) failValidation("too many tasks")
  const ids = new Set<string>()
  for (const task of board.tasks) {
    if (ids.has(task.id)) failValidation("two tasks with one id")
    ids.add(task.id)
    const { points } = task
    if (!Number.isInteger(points) || points < 0 || points > CAPS.points) {
      failValidation("points out of range")
    }
    if (task.meta.checklist.length > checklistCap(board)) failValidation("checklist too long")
  }
  const noteIds = Object.keys(board.notes)
  if (noteIds.length > CAPS.notes) failValidation("too many notes")
  const order = board.noteOrder
  if (
    order.length !== noteIds.length ||
    new Set(order).size !== order.length ||
    order.some((id) => !Object.hasOwn(board.notes, id))
  ) {
    failValidation("the order and the notes disagree")
  }
  for (const id of Object.keys(board.readUpTo)) {
    if (!Object.hasOwn(board.notes, id)) failValidation("read up to a note that is not there")
  }
  if (board.log.length > CAPS.log) failValidation("log too long")
  if (board.tags.length > CAPS.tags) failValidation("too many tags")
  const limit = migrated(board) ? board.settings.max : board.settings.limit
  if (migrated(board) && board.settings.limit !== undefined) failValidation("limit after max")
  if (!Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > 100) {
    failValidation("limit out of range")
  }
  if (board.stream.length > CAPS.stream) failValidation("stream too long")
  if (Object.keys(board.index).length > CAPS.index) failValidation("index too large")
}

/**
 * The rules of version 2 with its migration: those of the board, and what goes up only goes up
 * (a task done stays done, its points and the counters never go down) and the first number of
 * the log stays, which edits of version 1 do not keep to.
 */
export function validateBoardV2(board: Board, context: { previous: Board }): void {
  validateBoard(board)
  const { previous } = context
  const before = new Map(previous.tasks.map((task) => [task.id, task]))
  for (const task of board.tasks) {
    const was = before.get(task.id)
    if (was === undefined) continue
    if (was.done && !task.done) failValidation("a task that is done is done for good")
    if (task.points < was.points) failValidation("the points of a task never go down")
  }
  if (previous.log.length > 0 && board.log[0] !== previous.log[0]) {
    failValidation("the first number of the log stays")
  }
  for (const [key, count] of Object.entries(previous.settings.counters)) {
    const now = board.settings.counters[key]
    if (now !== undefined && now < count) failValidation("a counter never goes down")
  }
}

/** The rules a version of the code decides with. */
export function rulesOf(
  version: 1 | 2,
  migrating: boolean
): (board: Board, context: { previous: Board }) => void {
  return version === 2 && migrating ? validateBoardV2 : validateBoard
}

/**
 * The migration of version 2, on a draft or a plain board: it renames a setting the edits of
 * version 1 write, and cuts the checklists to what its rules let them have.
 */
export const migrateBoard = (draft: any) => {
  const { settings } = draft
  settings.max = settings.limit
  delete settings.limit
  settings.schema = 2
  for (const task of draft.tasks) {
    const { checklist } = task.meta
    if (checklist.length > CAPS.checklist - 3) checklist.splice(CAPS.checklist - 3)
  }
}

/** The schema of the version: version 1, or 2 with the same rules and, if `migrating`, a migration. */
export function schemaOf(version: 1 | 2, migrating: boolean): StateSyncLogSchema<Board> {
  if (version === 1) return { validate: validateBoard }
  if (!migrating) return { version: 2, validate: validateBoard }
  return { version: 2, migrations: { 2: migrateBoard }, validate: validateBoardV2 }
}

export type Rand = {
  next(): number
  /** 0 to n - 1. */
  int(n: number): number
  pick<T>(items: readonly T[]): T | undefined
  chance(p: number): boolean
}

export function randOf(next: () => number): Rand {
  return {
    next,
    int: (n) => Math.floor(next() * n),
    pick: (items) => (items.length === 0 ? undefined : items[Math.floor(next() * items.length)]),
    chance: (p) => next() < p,
  }
}

const WORDS = ["plan", "ship", "fix", "test", "review", "draft", "call", "write", "design"]
const TAGS = ["urgent", "bug", "ui", "api", "docs", "later", "ops", "qa"]
const OWNERS = ["ana", "ben", "cai", "dee"]

/** A word, capitalised now and then: sorts that ignore case have something to ignore. */
const word = (r: Rand) => {
  const found = WORDS[r.int(WORDS.length)]
  return r.chance(0.3) ? found[0].toUpperCase() + found.slice(1) : found
}
const due = (r: Rand) => `2026-12-${String(r.int(28) + 1).padStart(2, "0")}`

function newTask(id: string, r: Rand): Task {
  return {
    id,
    title: `${word(r)} ${r.int(100)}`,
    done: false,
    points: r.int(30),
    tags: r.chance(0.5) ? [TAGS[r.int(TAGS.length)]] : [],
    meta: {
      checklist: r.chance(0.5) ? [{ text: word(r), ok: false }] : [],
      ...(r.chance(0.3) ? { due: due(r) } : null),
    },
  }
}

/** A board with something in every part of it. */
export function initialBoard(): Board {
  const r = randOf(seeded(7))
  const tasks = Array.from({ length: 12 }, (_, i) => newTask(`t${i}`, r))
  const notes: Record<string, Note> = {}
  const noteOrder: string[] = []
  for (let i = 0; i < 6; i++) {
    notes[`n${i}`] = { text: `${word(r)} notes`, pinned: i === 0, rev: 0 }
    noteOrder.push(`n${i}`)
  }
  return {
    tasks,
    notes,
    noteOrder,
    tags: ["urgent", "bug", "ui", "docs"],
    log: [3, 1, 4, 1, 5, 9],
    settings: { title: "Board", limit: 50, counters: { views: 0, edits: 0 } },
    readUpTo: { n0: 2, n1: 5 },
    stream: Array.from({ length: 80 }, () => r.int(1000)),
    index: Object.fromEntries(
      Array.from({ length: 1050 }, (_, i) => [`k${String(i).padStart(4, "0")}`, r.int(100)])
    ),
  }
}

/** A text past what a chunk holds inline: 4 to 6 KiB. */
function longText(r: Rand): string {
  const words: string[] = []
  let length = 0
  const goal = 4200 + r.int(2000)
  while (length < goal) {
    const next = `${word(r)} ${r.int(1000)}`
    words.push(next)
    length += next.length + 1
  }
  return words.join(" ")
}

const GROW = ["addTask", "addNote"] as const
const SHRINK = ["removeTask", "removeNote"] as const
/** In place, with how often each is made. */
const IN_PLACE = {
  editTask: 6,
  checklist: 4,
  taskTags: 2,
  moveTask: 2,
  sortTasks: 1,
  reverseTasks: 0.5,
  editNote: 3,
  editText: 3,
  moveNote: 2,
  tag: 2,
  log: 5,
  settings: 4,
  readUpTo: 6,
  stream: 2,
  index: 2,
} as const

export type IntentKind = (typeof GROW)[number] | (typeof SHRINK)[number] | keyof typeof IN_PLACE

/**
 * An edit as a user means it: what it is, and the seed of what it picks, applied to whatever
 * the document shows when it is made. `id` is the one an item it creates takes.
 */
export type Intent = { kind: IntentKind; seed: number; id: string }

const inPlace = Object.entries(IN_PLACE) as [IntentKind, number][]
const inPlaceTotal = inPlace.reduce((sum, [, weight]) => sum + weight, 0)

/**
 * The band the number of tasks is kept in, so that the board stays rich. Below `low` it is
 * pushed up already: pushed only below `min`, a board with few edits stays around `min`, under
 * it half the time.
 */
export const TASK_BAND = { min: 8, low: 12, max: 30 }
const NOTE_BAND = { min: 4, max: 16 }

/**
 * What a user does next to this board: below the band it mostly grows, above it it mostly
 * shrinks, and inside it most edits change what is there.
 */
export function chooseIntent(board: Board, r: Rand): IntentKind {
  const tasks = board.tasks.length
  const notes = board.noteOrder.length
  let grow = 0.15
  let shrink = 0.13
  if (tasks < TASK_BAND.low) {
    grow = 0.35
    shrink *= 0.25
  } else if (tasks > TASK_BAND.max) {
    grow = 0.05
    shrink *= 2
  }
  const roll = r.next()
  // below the band of tasks, what grows is the tasks, and what shrinks the notes if it can
  const fewTasks = tasks < TASK_BAND.low
  if (roll < grow) {
    if (fewTasks) return "addTask"
    return notes < NOTE_BAND.min || (notes < NOTE_BAND.max && r.chance(0.3)) ? "addNote" : "addTask"
  }
  if (roll < grow + shrink) {
    if (fewTasks) return notes > NOTE_BAND.min ? "removeNote" : "removeTask"
    return notes > NOTE_BAND.max || (notes > NOTE_BAND.min && r.chance(0.3))
      ? "removeNote"
      : "removeTask"
  }
  let at = r.next() * inPlaceTotal
  for (const [kind, weight] of inPlace) {
    at -= weight
    if (at < 0) return kind
  }
  return "editTask"
}

type Position = "start" | "end" | { before: string } | { after: string }
type SortKey<T> = {
  by?: (item: T) => unknown
  order?: "asc" | "desc"
  caseInsensitive?: boolean
}

/**
 * The helpers the edits are made with, given an object and a key where the library takes a
 * function that reads the property: so that they can be made on a plain board too.
 */
export type Kit = {
  keyedList<T extends { id: string }>(
    list: T[]
  ): {
    get(id: string): T | undefined
    remove(id: string): void
    insertAfter(id: string, item: T): void
    move(id: string, to: { before: string } | { after: string }): void
  }
  orderedMap<T>(
    items: Record<string, T>,
    order: string[]
  ): {
    has(id: string): boolean
    add(id: string, item: T, to?: Position): void
    remove(id: string): void
    move(id: string, to: Position): void
  }
  setList(list: string[]): {
    has(value: string): boolean
    add(value: string): void
    remove(value: string): void
  }
  sortList<T>(list: T[], ...keys: SortKey<T>[]): void
  increment<O>(owner: O, key: keyof O & string, by?: number): void
  setIf<O>(owner: O, key: keyof O & string, condition: { "<": number }, value: number): void
  setIfMissing<O>(owner: O, key: keyof O & string, value: string): void
  expectUnchanged<O>(owner: O, key: keyof O & string): void
  reconcile<T extends object>(draft: T, target: T): void
  replace<T extends object>(draft: T, target: T): void
  editText<O>(
    owner: O,
    key: keyof O & string
  ): {
    get(): string
    set(value: string): void
    splice(at: number, del: number, insert?: string): void
  }
}

type Loose = Record<string, any>

/** The helpers of the library, on a draft: what an application calls. */
export const draftKit: Kit = {
  keyedList: (list) => keyedList(list as { id: string }[], "id") as never,
  orderedMap: (items, order) => orderedMap(items, order),
  setList: (list) => setList(list),
  sortList: (list, ...keys) =>
    (sortList as (list: unknown[], ...keys: unknown[]) => void)(list, ...keys),
  increment: (owner, key, by) => {
    increment(() => (owner as Loose)[key], by)
  },
  setIf: (owner, key, condition, value) => {
    setIf(() => (owner as Loose)[key], condition, value)
  },
  setIfMissing: (owner, key, value) => {
    setIfMissing(() => (owner as Loose)[key], value)
  },
  expectUnchanged: (owner, key) => expectUnchanged(() => (owner as Loose)[key]),
  reconcile: (draft, target) => {
    reconcile(draft, target)
  },
  replace: (draft, target) => replace(draft, target),
  editText: (owner, key) => editText(() => (owner as Loose)[key]),
}

/** Where a value goes among others when sorted, as `sortList` says. */
function rankOf(value: unknown): number {
  if (value === null) return 0
  if (value === false) return 1
  if (value === true) return 2
  if (typeof value === "number") return 3
  if (typeof value === "string") return 4
  return 5
}

function compareValues(a: unknown, b: unknown, caseInsensitive: boolean): number {
  const ra = rankOf(a)
  const rb = rankOf(b)
  if (ra !== rb) return ra - rb
  if (ra === 3) return (a as number) - (b as number)
  if (ra === 4) {
    // only A to Z are taken as a to z
    const fold = (text: string) =>
      caseInsensitive ? text.replace(/[A-Z]/g, (c) => c.toLowerCase()) : text
    const x = fold(a as string)
    const y = fold(b as string)
    return x < y ? -1 : x > y ? 1 : 0
  }
  return 0
}

/** The same edits, made on a plain board as the documentation of each helper says. */
export const plainKit: Kit = {
  keyedList(list) {
    const at = (id: string) => list.findIndex((item) => item.id === id)
    return {
      get: (id) => list[at(id)],
      remove(id) {
        if (at(id) >= 0) list.splice(at(id), 1)
      },
      insertAfter(id, item) {
        list.splice(at(id) + 1, 0, item)
      },
      move(id, to) {
        const anchor = "before" in to ? to.before : to.after
        if (anchor === id) return
        const [item] = list.splice(at(id), 1)
        list.splice(at(anchor) + ("before" in to ? 0 : 1), 0, item)
      },
    }
  },
  orderedMap(items, order) {
    const place = (id: string, to: Position) => {
      if (to === "start") order.unshift(id)
      else if (to === "end") order.push(id)
      else if ("before" in to) order.splice(order.indexOf(to.before), 0, id)
      else order.splice(order.indexOf(to.after) + 1, 0, id)
    }
    return {
      has: (id) => Object.hasOwn(items, id),
      add(id, item, to = "end") {
        items[id] = item
        place(id, to)
      },
      remove(id) {
        delete items[id]
        for (let i = order.length - 1; i >= 0; i--) if (order[i] === id) order.splice(i, 1)
      },
      move(id, to) {
        if (typeof to === "object" && ("before" in to ? to.before : to.after) === id) return
        order.splice(order.indexOf(id), 1)
        place(id, to)
      },
    }
  },
  setList(list) {
    const has = (value: string) => list.some((item) => deepEqual(item, value))
    return {
      has,
      add(value) {
        if (!has(value)) list.push(value)
      },
      remove(value) {
        for (let i = list.length - 1; i >= 0; i--) if (deepEqual(list[i], value)) list.splice(i, 1)
      },
    }
  },
  sortList(list, ...given) {
    const keys = given.length === 0 ? [{}] : given
    const ranked = list.map((item, i) => ({ item, i }))
    ranked.sort((a, b) => {
      for (const { by, order, caseInsensitive } of keys) {
        const x = by ? by(a.item) : a.item
        const y = by ? by(b.item) : b.item
        // what has nothing at the key goes last, in either order
        if (x === undefined || y === undefined) {
          if (x === undefined && y === undefined) continue
          return x === undefined ? 1 : -1
        }
        const c = compareValues(x, y, caseInsensitive === true)
        if (c !== 0) return order === "desc" ? -c : c
      }
      return a.i - b.i
    })
    ranked.forEach(({ item }, i) => {
      list[i] = item
    })
  },
  increment(owner, key, by = 1) {
    ;(owner as Loose)[key] += by
  },
  setIf(owner, key, condition, value) {
    const held = (owner as Loose)[key]
    if (typeof held === "number" && held < condition["<"]) (owner as Loose)[key] = value
  },
  setIfMissing(owner, key, value) {
    if ((owner as Loose)[key] === undefined) (owner as Loose)[key] = value
  },
  expectUnchanged() {},
  reconcile(draft, target) {
    plainKit.replace(draft, target)
  },
  replace(draft, target) {
    const loose = draft as Loose
    for (const key of Object.keys(loose)) delete loose[key]
    Object.assign(loose, structuredClone(target))
  },
  editText(owner, key) {
    const loose = owner as Loose
    return {
      get: () => loose[key],
      set(value) {
        loose[key] = value
      },
      splice(at, del, insert = "") {
        const text: string = loose[key]
        loose[key] = text.slice(0, at) + insert + text.slice(at + del)
      },
    }
  },
}

/** A place in `text` that does not cut a surrogate pair: `at`, or the unit after it. */
const safeAt = (text: string, at: number) => (splitsPair(text, at) ? at + 1 : at)

/**
 * Edits of a text where it is, as a user types: a few splices in a row, which make one op, or
 * the whole text set to another one. Rejected if another user changed the text first.
 */
function typeInto(text: ReturnType<Kit["editText"]>, r: Rand, most: number): void {
  if (r.chance(0.15)) {
    text.set(`${word(r)} ${r.int(1000)}`)
    return
  }
  const count = 1 + r.int(3)
  for (let i = 0; i < count; i++) {
    const before = text.get()
    const at = safeAt(before, r.int(before.length + 1))
    if (before.length > most || (r.chance(0.4) && at < before.length)) {
      const end = safeAt(
        before,
        Math.min(before.length, at + 1 + r.int(before.length > most ? 400 : 30))
      )
      text.splice(at, end - at)
    } else {
      text.splice(at, 0, r.chance(0.2) ? "🎉" : ` ${word(r)}`)
    }
  }
}

/** A task of the board, reached by its id: its edits fail if it is gone when they apply. */
function pickTask(board: Board, r: Rand, kit: Kit): Task | undefined {
  const id = r.pick(board.tasks)?.id
  return id === undefined ? undefined : kit.keyedList(board.tasks).get(id)
}

/**
 * Applies an intent to a draft of the board, or to a plain board with `plainKit`. It may find
 * nothing to do.
 */
export function applyIntent(board: Board, intent: Intent, kit: Kit = draftKit): void {
  const r = randOf(seeded(intent.seed))
  const { tasks, settings } = board
  switch (intent.kind) {
    case "addTask": {
      const task = newTask(intent.id, r)
      const at = r.pick(tasks)
      const how = r.int(4)
      if (how === 0 || at === undefined) {
        tasks.push(task)
      } else if (how === 1) {
        tasks.unshift(task)
      } else if (how === 2) {
        tasks.splice(r.int(tasks.length + 1), 0, task)
      } else {
        kit.keyedList(tasks).insertAfter(at.id, task)
      }
      return
    }
    case "removeTask": {
      const at = r.pick(tasks)
      if (at === undefined) return
      const how = r.int(4)
      if (how === 0) {
        tasks.pop()
      } else if (how === 1) {
        tasks.shift()
      } else if (how === 2) {
        tasks.splice(r.int(tasks.length), 1)
      } else {
        kit.keyedList(tasks).remove(at.id)
      }
      return
    }
    case "editTask": {
      const task = pickTask(board, r, kit)
      if (task === undefined) return
      switch (r.int(7)) {
        case 0:
          task.title = `${task.title.split(" ")[0]} ${r.int(1000)}`
          return
        case 1:
          // with the rules of version 2, what is done stays done
          task.done = migrated(board) || !task.done
          return
        case 2: {
          const by = Math.min(r.int(20) + 1, CAPS.points - task.points)
          if (by > 0) kit.increment(task, "points", by)
          return
        }
        case 3:
          if (r.chance(0.5)) {
            task.meta.due = due(r)
          } else {
            delete task.meta.due
          }
          return
        case 4:
          kit.setIfMissing(task.meta, "owner", OWNERS[r.int(OWNERS.length)])
          return
        case 5: {
          // with the rules of version 2, points only go up
          const points = r.int(90)
          kit.setIf(task, "points", { "<": migrated(board) ? points : 90 }, points)
          return
        }
        default:
          delete task.meta.owner
          return
      }
    }
    case "checklist": {
      const task = pickTask(board, r, kit)
      if (task === undefined) return
      const list = task.meta.checklist
      const how = r.int(5)
      if (how === 1 && list.length > 0) {
        list.pop()
      } else if (how === 2 && list.length > 0) {
        const item = list[r.int(list.length)]
        item.ok = !item.ok
      } else if (how === 3 && list.length > 1) {
        list.splice(r.int(list.length), 1)
      } else if (list.length < checklistCap(board) - 2) {
        const check = { text: word(r), ok: r.chance(0.3) }
        if (how === 0) {
          list.push(check)
        } else {
          list.unshift(check)
        }
      }
      return
    }
    case "taskTags": {
      const task = pickTask(board, r, kit)
      if (task === undefined) return
      const tags = kit.setList(task.tags)
      const tag = TAGS[r.int(TAGS.length)]
      if (tags.has(tag)) {
        tags.remove(tag)
      } else {
        tags.add(tag)
      }
      return
    }
    case "moveTask": {
      const task = r.pick(tasks)
      const other = r.pick(tasks)
      if (task === undefined || other === undefined || task.id === other.id) return
      kit.keyedList(tasks).move(task.id, r.chance(0.5) ? { before: other.id } : { after: other.id })
      return
    }
    case "sortTasks": {
      const how = r.int(3)
      if (how === 0) {
        kit.sortList(tasks, { by: (task) => task.points, order: "desc" }, { by: (task) => task.id })
      } else if (how === 1) {
        kit.sortList(tasks, { by: (task) => task.title, caseInsensitive: true })
      } else {
        kit.sortList(tasks, { by: (task) => task.meta.due }, { by: (task) => task.id })
      }
      return
    }
    case "reverseTasks":
      tasks.reverse()
      return
    case "addNote": {
      const notes = kit.orderedMap(board.notes, board.noteOrder)
      // made again, and it is there already
      if (notes.has(intent.id)) return
      const at = r.pick(board.noteOrder)
      const how = r.int(4)
      const note = { text: `${word(r)} notes`, pinned: false, rev: 0 }
      if (at === undefined || how === 0) {
        notes.add(intent.id, note)
      } else if (how === 1) {
        notes.add(intent.id, note, "start")
      } else {
        notes.add(intent.id, note, how === 2 ? { before: at } : { after: at })
      }
      return
    }
    case "removeNote": {
      // the note on top is the one users read and clear the most
      const id = r.chance(0.5) ? board.noteOrder[0] : r.pick(board.noteOrder)
      if (id === undefined) return
      kit.orderedMap(board.notes, board.noteOrder).remove(id)
      // what was read of it goes with it: the rules want no reading of a note that is gone
      if (Object.hasOwn(board.readUpTo, id)) delete board.readUpTo[id]
      return
    }
    case "editNote": {
      const id = r.pick(board.noteOrder)
      const note = id === undefined ? undefined : board.notes[id]
      if (note === undefined) return
      const how = r.int(4)
      if (how === 0) {
        note.text = `${word(r)} ${r.int(1000)}`
      } else if (how === 3) {
        if (note.body === undefined || r.chance(0.7)) {
          note.body = longText(r)
        } else {
          delete note.body
        }
      } else if (how === 1) {
        kit.increment(note, "rev")
      } else {
        note.pinned = !note.pinned
      }
      return
    }
    case "editText": {
      const how = r.int(3)
      if (how === 0) {
        // a task by its id
        const task = pickTask(board, r, kit)
        if (task !== undefined) typeInto(kit.editText(task, "title"), r, 40)
      } else if (how === 1) {
        // a task by where it is in the list
        const task = tasks[r.int(tasks.length)]
        if (task !== undefined) typeInto(kit.editText(task, "title"), r, 40)
      } else {
        const id = r.pick(board.noteOrder)
        const note = id === undefined ? undefined : board.notes[id]
        if (note === undefined) return
        if (note.body === undefined) {
          typeInto(kit.editText(note, "text"), r, 40)
        } else {
          typeInto(kit.editText(note, "body"), r, 8000)
        }
      }
      return
    }
    case "moveNote": {
      const id = r.pick(board.noteOrder)
      const other = r.pick(board.noteOrder)
      if (id === undefined || other === undefined || id === other) return
      const how = r.int(4)
      const to =
        how === 0 ? "start" : how === 1 ? "end" : how === 2 ? { before: other } : { after: other }
      kit.orderedMap(board.notes, board.noteOrder).move(id, to)
      return
    }
    case "tag": {
      const tags = kit.setList(board.tags)
      const tag = TAGS[r.int(TAGS.length)]
      if (tags.has(tag)) {
        tags.remove(tag)
      } else {
        tags.add(tag)
      }
      return
    }
    case "log": {
      const { log } = board
      // it keeps to a few numbers too
      const short = log.length < 4
      const long = log.length > 20
      const how = r.int(9)
      if (migrated(board) && log.length > 0) {
        // with the rules of version 2 the first number stays: the rest is edited
        if (short || (how < 3 && !long)) {
          log.push(r.int(100))
        } else if (long || how < 6) {
          log.splice(1 + r.int(log.length - 1), 1)
        } else {
          log[1 + r.int(log.length - 1)] = r.int(100)
        }
      } else if ((how === 0 || short) && !long) {
        log.push(r.int(100))
      } else if (how === 1 && !short) {
        log.pop()
      } else if ((how === 2 || long) && !short) {
        log.shift()
      } else if (how === 3) {
        log.unshift(r.int(100))
      } else if (how === 4 && log.length > 0) {
        log.splice(r.int(log.length), r.int(2), ...(r.chance(0.5) ? [r.int(100)] : []))
      } else if (how === 5 && log.length > 0) {
        log[r.int(log.length)] = r.int(100)
      } else if (how === 6) {
        log.sort((a, b) => a - b)
      } else if (how === 7) {
        kit.sortList(log, { order: "desc" })
      } else {
        log.reverse()
      }
      return
    }
    case "settings": {
      switch (r.int(6)) {
        case 0:
          if (migrated(board)) {
            kit.setIf(settings, "max", { "<": 80 }, (settings.max as number) + 5)
          } else {
            kit.setIf(settings, "limit", { "<": 80 }, (settings.limit as number) + 5)
          }
          return
        case 1:
          if (settings.theme === undefined) {
            kit.setIfMissing(settings, "theme", r.chance(0.5) ? "dark" : "light")
          } else {
            delete settings.theme
          }
          return
        case 2:
          kit.increment(settings.counters, "views")
          return
        case 3:
          kit.expectUnchanged(settings, "title")
          settings.title = `Board ${r.int(100)}`
          return
        case 4:
          kit.reconcile(settings.counters, {
            views: settings.counters.views,
            edits: (settings.counters.edits ?? 0) + 1,
          })
          return
        default:
          kit.replace(settings.counters, {
            views: settings.counters.views,
            // with the rules of version 2, counters only go up
            edits: migrated(board) ? (settings.counters.edits ?? 0) + 2 : 0,
          })
          return
      }
    }
    case "stream": {
      const { stream } = board
      const short = stream.length < STREAM_BAND.min
      const long = stream.length > STREAM_BAND.max
      const how = r.int(6)
      if (short || (how === 0 && !long)) {
        stream.push(...Array.from({ length: 1 + r.int(8) }, () => r.int(1000)))
      } else if (long || how === 1) {
        stream.splice(r.int(stream.length), 1 + r.int(4))
      } else if (how === 2) {
        stream.splice(r.int(stream.length + 1), 0, r.int(1000))
      } else if (how === 3) {
        stream[r.int(stream.length)] = r.int(1000)
      } else if (how === 4) {
        kit.sortList(stream)
      } else {
        stream.shift()
      }
      return
    }
    case "index": {
      const { index } = board
      const keys = Object.keys(index)
      const how = r.int(4)
      if (keys.length < INDEX_BAND.min || (how === 0 && keys.length <= INDEX_BAND.max)) {
        index[`k${String(1050 + r.int(500)).padStart(4, "0")}`] = r.int(100)
      } else if (keys.length > INDEX_BAND.max || how === 1) {
        delete index[keys[r.int(keys.length)]]
      } else if (how === 2) {
        kit.increment(index, keys[r.int(keys.length)], 1 + r.int(5))
      } else {
        index[keys[r.int(keys.length)]] = r.int(100)
      }
      return
    }
    case "readUpTo": {
      const id = r.chance(0.5) ? board.noteOrder[0] : r.pick(board.noteOrder)
      if (id === undefined) return
      if (r.chance(0.8)) {
        board.readUpTo[id] = r.int(50)
      } else if (Object.hasOwn(board.readUpTo, id)) {
        delete board.readUpTo[id]
      }
      return
    }
  }
}
