import { type DependencyList, useRef, useSyncExternalStore } from "react"
import {
  computed,
  reaction,
  type StateSyncLogComputed,
  type StateSyncLogSource,
  type StateSyncLogStateSource,
  type StateSyncLogStatesOf,
} from "state-sync-log"

/**
 * The state of a document, or what `select` gives of it. The component renders again only
 * when something `select` read is different: what it reads is noted as it runs, so there is
 * nothing to declare and no equality function to give.
 *
 * ```tsx
 * function TasksLeft({ doc }: { doc: StateSyncLogDoc<Board> }) {
 *   // does not render again when a title changes
 *   const left = useStateSyncLogState(doc, (board) => board.tasks.filter((task) => !task.done).length)
 *   return <span>{left} left</span>
 * }
 * ```
 *
 * The value is kept (the same object) while what was read is the same and `select` is the same
 * function. A `select` written in the component is another function in each render, so it runs
 * in each render: give `deps`, as to `useMemo`, to say when it is really another one.
 *
 * ```tsx
 * const task = useStateSyncLogState(doc, (board) => board.tasks.find((task) => task.id === id), [id])
 * ```
 *
 * A computed value may be given in place of the document, for a component that is given an
 * item and not where it is: `useStateSyncLogState(task, (task) => task?.title)`.
 *
 * With a list of documents or computed values, `select` gets one state each, and each is
 * followed for what was read of it.
 *
 * ```tsx
 * const owners = useStateSyncLogState([boardDoc, usersDoc], (board, users) =>
 *   board.tasks.map((task) => users.byId[task.owner]?.name)
 * )
 * ```
 */
export function useStateSyncLogState<State extends object>(
  doc: StateSyncLogStateSource<State>
): State
export function useStateSyncLogState<State extends object, Value>(
  doc: StateSyncLogStateSource<State>,
  select: (state: State) => Value,
  deps?: DependencyList
): Value
export function useStateSyncLogState<Value>(value: StateSyncLogComputed<Value>): Value
export function useStateSyncLogState<From, Value>(
  from: StateSyncLogComputed<From>,
  select: (value: From) => Value,
  deps?: DependencyList
): Value
export function useStateSyncLogState<const Sources extends readonly StateSyncLogSource[], Value>(
  sources: Sources,
  select: (...states: StateSyncLogStatesOf<Sources>) => Value,
  deps?: DependencyList
): Value
export function useStateSyncLogState(
  from: StateSyncLogSource | readonly StateSyncLogSource[],
  // biome-ignore lint/suspicious/noExplicitAny: typed by the overloads
  select?: (...states: any[]) => unknown,
  deps?: DependencyList
): unknown {
  const sources: readonly StateSyncLogSource[] = Array.isArray(from)
    ? from
    : [from as StateSyncLogSource]
  // the documents, and `deps` to say when `select` is another one; compared here, as their
  // number may change between renders
  const key = [...sources, select === undefined, ...(deps ?? [select])]
  const memo = useRef<{ key: readonly unknown[]; get: () => unknown; subscribe: Subscribe }>(null)
  if (memo.current === null || !sameItems(memo.current.key, key)) {
    const get = computed(sources, select ?? wholeState)
    // told when the value is another one: a reaction over the sources, which reads only that
    // computed value. A `select` that throws (on a state that unmounts the component, as a
    // parent may) only makes React render again: it calls `get`, and the error is of the render
    // if still mounted. The states are read whole then, so that the reaction still follows every
    // change of them
    const subscribe: Subscribe = (onChange) =>
      reaction(
        sources,
        (...states) => {
          try {
            return get()
          } catch {
            return [...states]
          }
        },
        onChange
      )
    memo.current = { key, get, subscribe }
  }
  const { get, subscribe } = memo.current
  return useSyncExternalStore(subscribe, get, get)
}

type Subscribe = (onChange: () => void) => () => void

function sameItems(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((item, i) => Object.is(item, b[i]))
}

const wholeState = (state: unknown) => state
