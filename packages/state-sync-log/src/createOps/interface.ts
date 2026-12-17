/**
 * createOps interface types.
 * Simplified from mutative - removed patches, autoFreeze, strict mode, mark, Map/Set support.
 */

import type { StateSyncLogJSONPrimitive, StateSyncLogJSONValue } from "../contracts/json"
import type { StateSyncLogOp } from "../ops/ops"

export type { StateSyncLogOp, StateSyncLogJSONValue }

export enum DraftType {
  Object = 0,
  Array = 1,
}

/**
 * Finalities - shared state for the draft tree
 */
export interface Finalities {
  /** Finalization callbacks (for unwrapping child drafts) */
  draft: (() => void)[]
  /** Whether finalization callbacks should be recorded (false for `recordOps`). */
  trackFinalize: boolean
  /** Revoke functions for all proxies */
  revoke: (() => void)[]
  /** Set of handled objects (for cycle detection) */
  handledSet: WeakSet<object>
  /** The drafts of the tree, by their proxy */
  draftsCache: WeakMap<object, ProxyDraft>
  /** List of operations performed in this draft session (eager logging) */
  ops: StateSyncLogOp[]
  /** True once a recipe has put a draft at a second place (`draft.a = draft.b`) */
  hasAliases: boolean
  /** Root draft of the tree (set when creating the root draft) */
  rootDraft: ProxyDraft | null
  /**
   * The changes of the recipe since `keyedList` handed out an item (null before), in order: the
   * draft changed, and the property it changes or, in a list, the first position that changes
   * (undefined: the whole list, as a sort). See `noteChange`.
   */
  changes: { drafts: ProxyDraft[]; at: (string | number | undefined)[] } | null
  /**
   * How many times `keyedList` changed the way a path names an item (by another key field, or
   * by key where it was by position). A text edit is merged into the op before it only while
   * this is the same: the op has the path as it was named then.
   */
  keyBindings: number
}

/**
 * Internal proxy draft state
 */
export interface ProxyDraft<T = unknown> {
  /** Type of the draft (Object or Array) */
  type: DraftType
  /** Whether this draft has been mutated */
  operated?: boolean
  /** Whether finalization has been completed */
  finalized: boolean
  /** The original (unmodified) value */
  original: T
  /** The shallow copy (created on first mutation) */
  copy: T | null
  /** The proxy instance */
  proxy: T | null
  /** Finalities container (shared across draft tree) */
  finalities: Finalities
  /** Parent draft (for path tracking) */
  parent?: ProxyDraft | null
  /** Key in parent */
  key?: string | number
  /** Set by `keyedList`: the paths through this item give it by this property, not by position. */
  keyField?: string
  /**
   * Of an item that `keyedList` handed out: how many `changes` there were when `keyedList` or
   * `getPath` last found it the first one with its key in its parent.
   */
  firstWithKeyAt?: number
  /**
   * Set by `keyedList` when it hands out this item from a list that is not its parent (the
   * recipe moved it there): the key field the paths through that list give it by. Only the
   * search for every place of a draft reads it (`getAllPathsForDraft`), which is how an item
   * that is not where it was read from is found, and which looks through the list each time.
   * Nothing drops an entry: a list the item is no longer in is not searched for it.
   */
  keyFieldByList?: Map<ProxyDraft, string>
  /**
   * Of a list: how many drafts were made for its items. While they are few, a lookup by key
   * reads the items as they are instead of looking for the draft of each.
   */
  itemDrafts?: number
  /** Count of positions this draft exists at (for aliasing optimization) */
  aliasCount: number
}

/**
 * Result of createOps
 */
export interface StateSyncLogCreateOpsResult<T> {
  /** The new immutable state */
  nextState: T
  /** The operations that were performed */
  ops: StateSyncLogOp[]
}

// ============================================================================
// Type Utilities
// ============================================================================

/** Primitive types that don't need drafting */
type Primitive = StateSyncLogJSONPrimitive

/**
 * Draft type - makes all properties mutable for editing
 */
export type StateSyncLogDraft<T> = [StateSyncLogJSONValue] extends [T]
  ? T // any JSON: already mutable, and expanding it would never end
  : T extends Primitive
    ? T
    : T extends object
      ? { -readonly [K in keyof T]: StateSyncLogDraft<T[K]> }
      : T

/**
 * `T` with every property and array readonly, all the way down. Opt-in: a document typed
 * `StateSyncLogDoc<StateSyncLogImmutable<Board>>` (or a `Board` declared with it) turns a write
 * to its state, which is frozen and would throw, into a type error, while recipes still get a
 * draft that can be written.
 *
 * ```ts
 * type Board = StateSyncLogImmutable<{ todos: { text: string; done: boolean }[] }>
 * const doc = await StateSyncLogDoc.load<Board>({ connection })
 * doc.getState().todos[0].done = true // type error
 * update(() => {
 *   draft(doc).todos[0].done = true // fine
 * })
 * ```
 */
export type StateSyncLogImmutable<T> = [StateSyncLogJSONValue] extends [T]
  ? T // any JSON: expanding it would never end
  : T extends Primitive
    ? T
    : T extends object
      ? { readonly [K in keyof T]: StateSyncLogImmutable<T[K]> }
      : T
