import {
  computedNode,
  type StateSyncLogComputed,
  type StateSyncLogSource,
  type StateSyncLogStateSource,
  type StateSyncLogStatesOf,
  splitSources,
} from "./computed"

/** The options of `reaction`. */
export type StateSyncLogReactionOptions<Value> = {
  /** Calls the effect also at once, with the value as it is and no previous one. */
  fireImmediately?: boolean
  /** When two values are the same one (`Object.is` if not given). */
  equals?: (a: Value, b: Value) => boolean
}

/**
 * Calls `effect` when what `select` gives of the state of a document is another value, as a
 * MobX reaction does. What `select` reads is noted as it runs: it runs again only after a
 * change of something it read, and `effect` is called only if the value is then another one.
 *
 * With `fireImmediately`, `effect` is also called now, with the value as it is and no previous
 * one. `equals` says when two values are the same one (`Object.is` if not given): for a
 * `select` that makes a list or an object each time it runs. Returns what stops it.
 *
 * ```ts
 * const stop = reaction(
 *   doc,
 *   (board) => board.tasks.filter((task) => !task.done).length,
 *   (left, previous) => showBadge(left),
 *   { fireImmediately: true }
 * )
 * ```
 *
 * A computed value may be given in place of the document, and `select` gets what it gives.
 * With a list of documents or computed values, `select` gets one state each. Each document tells
 * of its changes by itself: an `effect` over two documents is called once for a change of each.
 *
 * With no sources, `reaction(get, effect, options?)` follows the computed values `get` calls:
 * `reaction(openCount, (count) => showBadge(count))`.
 */
export function reaction<State extends object, Value>(
  doc: StateSyncLogStateSource<State>,
  select: (state: State) => Value,
  effect: (value: Value, previous: Value | undefined) => void,
  options?: StateSyncLogReactionOptions<Value>
): () => void
export function reaction<From, Value>(
  from: StateSyncLogComputed<From>,
  select: (value: From) => Value,
  effect: (value: Value, previous: Value | undefined) => void,
  options?: StateSyncLogReactionOptions<Value>
): () => void
export function reaction<const Sources extends readonly StateSyncLogSource[], Value>(
  sources: Sources,
  select: (...states: StateSyncLogStatesOf<Sources>) => Value,
  effect: (value: Value, previous: Value | undefined) => void,
  options?: StateSyncLogReactionOptions<Value>
): () => void
export function reaction<Value>(
  get: () => Value,
  effect: (value: Value, previous: Value | undefined) => void,
  options?: StateSyncLogReactionOptions<Value>
): () => void
export function reaction<Value>(...args: unknown[]): () => void {
  const { sources, rest } = splitSources(args, 2)
  // biome-ignore lint/suspicious/noExplicitAny: typed by the overloads
  const select = rest[0] as (...states: any[]) => Value
  const effect = rest[1] as (value: Value, previous: Value | undefined) => void
  const options = (rest[2] ?? {}) as StateSyncLogReactionOptions<Value>
  const node = computedNode(sources, select, options.equals)
  const stops = new Map<StateSyncLogStateSource, () => void>()
  let stopped = false
  let value = node.evaluate()

  /** Listens to what the last run depends on: the computed values it used may be others. */
  const follow = () => {
    const sources = new Set<StateSyncLogStateSource>()
    node.collectSources(sources)
    for (const [source, stop] of stops) {
      if (sources.has(source)) continue
      stop()
      stops.delete(source)
    }
    for (const source of sources) {
      if (!stops.has(source)) stops.set(source, source.subscribe(onChange))
    }
  }
  const onChange = () => {
    if (stopped) return
    let next: Value
    try {
      next = node.evaluate()
    } finally {
      // also when it throws: what it read then is what may make it give a value again
      follow()
    }
    if (Object.is(next, value)) return
    const previous = value
    value = next
    effect(next, previous)
  }
  const stop = () => {
    stopped = true
    for (const stopSource of stops.values()) stopSource()
    stops.clear()
  }

  follow()
  if (options.fireImmediately) {
    try {
      effect(value, undefined)
    } catch (error) {
      stop()
      throw error
    }
  }
  return stop
}
