import type { StateSyncLogJSONPrimitive } from "../contracts/json"
import type { StateSyncLogSortKey } from "../ops/ops"
import { isSortKeys, sortedOrder } from "../ops/sortOrder"
import { isValidKey } from "../ops/valueDomain"
import { pushOp } from "./pushOp"
import { ensureShallowCopy, getProxyDraft, getValue, markChanged } from "./utils"

declare const sortListPath: unique symbol

/**
 * An item as the `by` of a key of `sortList` sees it: something to read a path from, and
 * nothing else. What may be missing has to be read with `?.`, as in `(task) => task.meta?.due`;
 * a length, a call or a value put in its place (`task.due ?? 0`) do not type. On items typed
 * `any`, anything types.
 */
type SortListPath<T> = 0 extends 1 & T
  ? // what is read from an item typed `any`
    // biome-ignore lint/suspicious/noExplicitAny: an item typed `any` gives `any`
    any
  : { readonly [sortListPath]: true } & (T extends readonly (infer E)[]
      ? { readonly [position: number]: SortListStep<E> }
      : T extends object
        ? { readonly [K in keyof T]: SortListStep<T[K]> }
        : unknown)

/** What reading a property gives: `undefined` too, when there may be nothing there. */
type SortListStep<V> = [V] extends [NonNullable<V>]
  ? SortListPath<V>
  : SortListPath<NonNullable<V>> | undefined

/** A key of `sortList`. */
export type StateSyncLogSortListKey<T> = ([T] extends [StateSyncLogJSONPrimitive]
  ? {
      /** What the items are compared by, as a function that reads it. Left out: the item. */
      readonly by?: (item: SortListPath<T>) => SortListPath<unknown> | undefined
    }
  : {
      /**
       * What the items are compared by, as a function that reads it from an item:
       * `(task) => task.meta?.due`, `(row) => row.dates[0]`.
       */
      readonly by: (item: SortListPath<T>) => SortListPath<unknown> | undefined
    }) & {
  /** `"asc"` if left out. */
  readonly order?: "asc" | "desc"
  /**
   * Strings compare with the letters `A` to `Z` taken as `a` to `z`, and no other: the case of
   * other letters depends on the version of Unicode of each engine, and clients would sort
   * differently.
   */
  readonly caseInsensitive?: boolean
}

/**
 * Inside a recipe: sorts a list by the first key, the items that tie by the next one, and so
 * on; those that tie on every key keep their order. What is written down is the sort, not the
 * order it gives: applied later, on a list that others have changed, it sorts that list, with
 * what they added or edited. It sorts once: what is added later is not sorted.
 *
 * What compares below what: `null`, `false`, `true`, numbers, strings (by UTF-16 code unit),
 * lists and objects, which tie among them. An item that has nothing at a key goes last, in
 * either order.
 *
 * `by` is not called on the items: what it reads from an item it is given is the path that is
 * written down, and that every client reads from the items it has.
 *
 * @example
 * ```ts
 * update(() => {
 *   const board = draft(doc)
 *   sortList(board.tasks, { by: (task) => task.meta?.due }, { by: (task) => task.title, caseInsensitive: true })
 *   sortList(board.tags) // a list of strings: by the item, A to Z
 *   sortList(board.tags, { order: "desc" }) // or Z to A
 * })
 * ```
 */
export function sortList<T>(
  draft: T[],
  ...keys: [T] extends [StateSyncLogJSONPrimitive]
    ? StateSyncLogSortListKey<T>[]
    : [StateSyncLogSortListKey<T>, ...StateSyncLogSortListKey<T>[]]
): void
export function sortList(draft: unknown[], ...keys: unknown[]): void {
  const proxyDraft = getProxyDraft(draft)
  if (!proxyDraft || !Array.isArray(draft)) {
    throw new TypeError("sortList() can only be used on draft arrays")
  }
  const by = (keys.length === 0 ? [{}] : keys).map(sortKeyOf)
  if (!isSortKeys(by)) throw new TypeError("sortList: invalid keys")
  // also when the list is sorted already: what others do to it meanwhile may unsort it
  pushOp(proxyDraft, { kind: "sort", by })
  ensureShallowCopy(proxyDraft)
  markChanged(proxyDraft)
  // the items themselves change place, so that a draft of one the recipe holds stays in the list
  const items = proxyDraft.copy as unknown[]
  const order = sortedOrder(items, by, getValue)
  if (order !== null) {
    const before = items.slice()
    for (let i = 0; i < order.length; i++) items[i] = before[order[i]]
  }
}

/** The key as the op has it; what is left out is what is taken when nothing is said. */
function sortKeyOf(key: unknown): StateSyncLogSortKey {
  if (typeof key !== "object" || key === null) return key as never
  const { by, order, caseInsensitive } = key as Record<string, unknown>
  return {
    path: by === undefined ? [] : pathOf(by),
    ...(order !== undefined && order !== "asc" && { order: order as never }),
    ...(caseInsensitive !== undefined &&
      caseInsensitive !== false && { caseInsensitive: caseInsensitive as never }),
  } as StateSyncLogSortKey
}

const NOT_A_PATH =
  "sortList(): `by` has to return what it reads from the item, as in (task) => task.meta?.due"

const fail = (): never => {
  throw new TypeError(NOT_A_PATH)
}

/**
 * The path that `by` reads. It is run on a stand-in for the item that writes down each key read
 * from the last thing read, and throws on anything else done with it: a call, `in`, a key read
 * twice, a conversion to a number or a string.
 */
function pathOf(by: unknown): string[] {
  if (typeof by !== "function") fail()
  const read = by as (item: unknown) => unknown
  const path: string[] = []
  let last: object | null = null
  const stand = (): object => {
    // an arrow: it has no `prototype`, which a stand-in would have to report as its own
    const proxy: object = new Proxy(() => {}, {
      get(_, key) {
        if (proxy !== last || typeof key !== "string" || !isValidKey(key)) fail()
        path.push(key as string)
        return stand()
      },
      set: fail,
      has: fail,
      deleteProperty: fail,
      ownKeys: fail,
      getOwnPropertyDescriptor: fail,
      defineProperty: fail,
      getPrototypeOf: fail,
      setPrototypeOf: fail,
      isExtensible: fail,
      preventExtensions: fail,
      apply: fail,
      construct: fail,
    })
    last = proxy
    return proxy
  }
  if (read(stand()) !== last) fail()
  // what reads a value in place of one that is missing or false (`task.due ?? 0`,
  // `task.a || task.b`) gives something else than that value, on an item made for it
  for (const leaf of [undefined, false]) {
    let item: unknown = leaf
    for (let i = path.length - 1; i >= 0; i--) {
      const parent = Object.create(null) as Record<string, unknown>
      parent[path[i]] = item
      item = parent
    }
    let result: unknown
    try {
      result = read(item)
    } catch {
      fail()
    }
    if (!Object.is(result, leaf)) fail()
  }
  return path
}
