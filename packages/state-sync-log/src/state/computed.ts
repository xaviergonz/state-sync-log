import { isObject } from "../utils/object"
import { plainStateOf } from "../validation/plainStateOf"
import {
  type Reads,
  setActiveSources,
  type TrackingScope,
  trackingOf,
  trackReads,
} from "../validation/reads"
import { readsChanged } from "../validation/readsChanged"
import { TOUCH_ALL } from "../validation/touch"

/** Something with a state that a computed value may be made from: a document. */
export type StateSyncLogStateSource<State extends object = object> = {
  /** The state as it is now, the object itself. */
  getState(): State
  /** Tells of each change of that state. */
  subscribe(listener: () => void): () => void
}

declare const computedBrand: unique symbol

/** A computed value: the function that gives it, which other ones may be made from. */
export type StateSyncLogComputed<Value> = (() => Value) & { readonly [computedBrand]: true }

/** What a computed value or a reaction is made from: a document, or a computed value. */
// biome-ignore lint/suspicious/noExplicitAny: any document, any value
export type StateSyncLogSource = StateSyncLogStateSource<any> | StateSyncLogComputed<any>

/** What each of a list of sources gives, in its order. */
export type StateSyncLogStatesOf<Sources extends readonly StateSyncLogSource[]> = {
  -readonly [Index in keyof Sources]: Sources[Index] extends StateSyncLogComputed<infer Value>
    ? Value
    : Sources[Index] extends StateSyncLogStateSource<infer State>
      ? State
      : never
}

/**
 * What a run read of a source: what the source gave, and what was read of it (nothing to note
 * if it was not an object).
 */
type SourceReads = { source: StateSyncLogSource; state: unknown; reads: Reads | null }

/** The node of each function that `computed` gave. */
const nodes = new WeakMap<object, ComputedNode<unknown>>()

/** What a source gives now. */
const read = (source: StateSyncLogSource): unknown =>
  typeof source === "function" ? nodeOf(source).evaluate() : source.getState()

function nodeOf(source: object): ComputedNode<unknown> {
  const node = nodes.get(source)
  if (node === undefined) {
    throw new TypeError("a function given as a source has to be one that `computed` gave")
  }
  return node
}

/** A call a computed value made to another one, and the value it got (`THREW` if it threw). */
type Call = { node: ComputedNode<unknown>; value: unknown }

/** The value of a call that threw: no value is the same as it. */
const THREW: unique symbol = Symbol("threw")

/** A run of a function: what it read of each of its sources, and the computed values it used. */
type Run = { sources: SourceReads[]; calls: Call[] }

let currentRun: Run | undefined

/** One source or several, as a list. */
export function sourcesOf(
  from: StateSyncLogSource | readonly StateSyncLogSource[]
): readonly StateSyncLogSource[] {
  return Array.isArray(from) ? from : [from as StateSyncLogSource]
}

/**
 * The sources of the arguments of `computed` (`functions` 1) or `reaction` (2), and the rest of
 * them. With no sources the first argument is already a function: then the one at `functions`,
 * which with sources is the last function, is not one.
 */
export function splitSources(
  args: readonly unknown[],
  functions: number
): { sources: readonly StateSyncLogSource[]; rest: readonly unknown[] } {
  if (typeof args[functions] !== "function") return { sources: [], rest: args }
  return { sources: sourcesOf(args[0] as StateSyncLogSource), rest: args.slice(1) }
}

/** A computed value as the ones that use it see it. */
export type ComputedNode<Value> = {
  /** The value, running the function again if something it depends on is different. */
  evaluate(): Value
  /** Adds the documents the value depends on, also through the computed values it uses. */
  collectSources(into: Set<StateSyncLogStateSource>): void
}

export function computedNode<Value>(
  sources: readonly StateSyncLogSource[],
  // biome-ignore lint/suspicious/noExplicitAny: what `sources` give, which the callers type
  fn: (...states: any[]) => Value,
  equals: ((a: Value, b: Value) => boolean) | undefined
): ComputedNode<Value> {
  // the latest run that gave a value, which `equals` compares with
  let last: (Run & { value: Value }) | undefined
  // the latest run, also one that threw (which is not kept): what the value depends on
  let lastRun: Run | undefined
  const node: ComputedNode<Value> = {
    evaluate() {
      if (last !== undefined && lastRun === last && !isStale(last)) return last.value
      const scope: TrackingScope = new Map()
      const views: unknown[] = []
      const run: Run = { sources: [], calls: [] }
      for (const source of sources) {
        const state = read(source)
        if (isObject(state)) {
          const { view, reads } = trackReads(state, undefined, scope)
          views.push(view)
          run.sources.push({ source, state, reads })
        } else {
          views.push(state)
          run.sources.push({ source, state, reads: null })
        }
      }
      const outer = currentRun
      const outerSources = setActiveSources(run.sources)
      currentRun = run
      let value: Value
      try {
        value = withoutViews(fn(...views), new Set()) as Value
      } catch (error) {
        lastRun = run
        throw error
      } finally {
        currentRun = outer
        setActiveSources(outerSources)
      }
      if (last !== undefined && equals?.(last.value, value)) value = last.value
      last = { ...run, value }
      lastRun = last
      return value
    },
    collectSources(into) {
      for (const source of sources) {
        if (typeof source === "function") nodeOf(source).collectSources(into)
        else into.add(source)
      }
      if (lastRun === undefined) return
      for (const call of lastRun.calls) call.node.collectSources(into)
    },
  }
  return node
}

/** Whether something a run read is different now, or a computed value it used is another one. */
function isStale(run: Run): boolean {
  for (const was of run.sources) {
    const now = read(was.source)
    if (now === was.state) continue
    if (was.reads === null) return true
    if (readsChanged(was.reads, was.state, now, TOUCH_ALL, noCall)) return true
    // the same in all that was read: what was read of the one is what is read of the other
    was.state = now
  }
  for (const call of run.calls) {
    let now: unknown
    try {
      now = call.node.evaluate()
    } catch {
      // threw again: the same as before, if it threw then
      now = THREW
    }
    if (!Object.is(now, call.value)) return true
  }
  return false
}

// a memoized validation called from a tracked function just runs: its reads are of that function
const noCall = () => {}

/**
 * A value made from the state of a document, as a computed of MobX: the function it gives runs
 * `fn` again only when something `fn` read of the state is different, and gives the value of
 * before otherwise, the same object. What `fn` reads is noted as it runs.
 *
 * ```ts
 * const openTasks = computed(boardDoc, (board) => board.tasks.filter((task) => !task.done))
 *
 * // of several documents: one state each, in their order
 * const owners = computed([boardDoc, usersDoc], (board, users) =>
 *   board.tasks.map((task) => users.byId[task.owner]?.name)
 * )
 * ```
 *
 * - A computed value may be given in place of a document: `fn` gets what it gives, and what
 *   `fn` reads of it is noted the same way. So one that finds an item is something to make
 *   others from, by whoever does not know where the item is:
 *   `computed(task, (task) => task?.title)`.
 * - A computed value used inside `fn` is one more thing it depends on, by the value it gives,
 *   not by what it read: `fn` runs again only when that value is another one.
 * - What it gives has no views in it: an object of a state is the object itself, also inside
 *   the arrays and plain objects that `fn` made. An object of a state that is returned counts
 *   as read whole.
 * - `fn` has to depend on the states it is given alone: it is not run again because something
 *   else it uses changed.
 * - With `equals`, a run that gives a value equal to the one before gives the one before.
 * - With no sources, `computed(fn, options?)` depends only on the computed values `fn` calls:
 *   `computed(() => openCount() * 2)`.
 *
 * It is lazy and holds on to nothing but its last runs (the last that gave a value, and one that
 * threw after it): there is nothing to dispose of.
 */
export function computed<State extends object, Value>(
  doc: StateSyncLogStateSource<State>,
  fn: (state: State) => Value,
  options?: StateSyncLogComputedOptions<Value>
): StateSyncLogComputed<Value>
export function computed<From, Value>(
  from: StateSyncLogComputed<From>,
  fn: (value: From) => Value,
  options?: StateSyncLogComputedOptions<Value>
): StateSyncLogComputed<Value>
export function computed<const Sources extends readonly StateSyncLogSource[], Value>(
  sources: Sources,
  fn: (...states: StateSyncLogStatesOf<Sources>) => Value,
  options?: StateSyncLogComputedOptions<Value>
): StateSyncLogComputed<Value>
export function computed<Value>(
  fn: () => Value,
  options?: StateSyncLogComputedOptions<Value>
): StateSyncLogComputed<Value>
export function computed<Value>(...args: unknown[]): StateSyncLogComputed<Value> {
  const { sources, rest } = splitSources(args, 1)
  // biome-ignore lint/suspicious/noExplicitAny: typed by the overloads
  const fn = rest[0] as (...states: any[]) => Value
  const options = (rest[1] ?? {}) as StateSyncLogComputedOptions<Value>
  const node = computedNode(sources, fn, options.equals)
  const get = () => {
    let value: Value
    try {
      value = node.evaluate()
    } catch (error) {
      // and on it when it throws, through what it read
      currentRun?.calls.push({ node, value: THREW })
      throw error
    }
    // by the value it gave, whoever is running depends on it
    currentRun?.calls.push({ node, value })
    return value
  }
  nodes.set(get, node)
  return get as StateSyncLogComputed<Value>
}

/** The options of `computed`. */
export type StateSyncLogComputedOptions<Value> = {
  /** When two values are the same one: a run that gives one equal to the last keeps the last. */
  equals?: (a: Value, b: Value) => boolean
}

/**
 * `value` with the objects of the state in place of their views, in it and in the arrays and
 * plain objects that are not of the state (those are frozen, and hold no views).
 */
function withoutViews(value: unknown, seen: Set<object>): unknown {
  if (!isObject(value)) return value
  if (trackingOf(value) !== undefined) return plainStateOf(value)
  if (Object.isFrozen(value) || seen.has(value)) return value
  seen.add(value)
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) value[i] = withoutViews(value[i], seen)
  } else if (Object.getPrototypeOf(value) === Object.prototype) {
    const record = value as Record<string, unknown>
    for (const key of Object.keys(record)) record[key] = withoutViews(record[key], seen)
  }
  return value
}
