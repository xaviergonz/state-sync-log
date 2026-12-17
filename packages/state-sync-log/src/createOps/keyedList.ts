import { StateSyncLogError } from "../contracts/error"
import type { StateSyncLogItemKey } from "../ops/ops"
import { moveDraftItem, spliceDraftList } from "./draft"
import { pathsOf } from "./pushOp"
import { getProxyDraft, indexOfKeyIn, latest } from "./utils"

/**
 * Where an item goes in a list: at the start, at the end, or next to another item given by its
 * key, as the list is when the op is applied.
 */
export type StateSyncLogListPosition<Key> =
  | "start"
  | "end"
  | { readonly before: Key }
  | { readonly after: Key }

/** A list of objects handled by the value of one of their properties instead of by position. */
export type StateSyncLogKeyedList<T, Key extends string | number> = {
  /** The first item with that key: a draft, whose edits reach that item wherever it is by then. */
  get(key: Key): T | undefined
  has(key: Key): boolean
  /** Removes the first item with that key. Returns whether there was one. */
  remove(key: Key): boolean
  /**
   * Adds the items at the end of the list as it is when the op is applied: other clients'
   * inserts do not make it fail. Undoing it takes them out by their keys.
   */
  push(...items: T[]): void
  /** Adds the items at the start of the list, as `push` adds them at the end. */
  unshift(...items: T[]): void
  /** Throws an "opError" if there is no item with the key `before`. */
  insertBefore(before: Key, ...items: T[]): void
  /** Throws an "opError" if there is no item with the key `after`. */
  insertAfter(after: Key, ...items: T[]): void
  /**
   * Takes the item to another place: an end of the list or next to another item, as the list is
   * when the op is applied. What others changed in the item meanwhile goes with it. Throws an
   * "opError" if the item, or the one it goes next to, is not there.
   */
  move(key: Key, position: StateSyncLogListPosition<Key>): void
  /**
   * Ties the transaction to the list having no item with that key: it is rejected if, when the
   * log orders it, one is there. Changes nothing. Throws an "opError" if there is one now.
   */
  expectMissing(key: Key): void
  /**
   * Ties the transaction to the list still having an item with that key: it is rejected unless,
   * when the log orders it, one is there. Changes nothing. Throws an "opError" if there is none
   * now.
   */
  expectPresent(key: Key): void
}

/**
 * Inside a recipe: handles the items of a list by key (`keyedList(draft.tasks, "id")`), so that
 * the operations say "the task t7" and not "the third task". Applied later, on a list that
 * others have changed, they still reach that task, and fail only if it is gone.
 *
 * Keys are expected to be unique in the list: with duplicates, the first one is the item.
 *
 * An op names an item by its key, which reaches the first item with it. So an item that `get`
 * handed out is named by its key only while it is the first one with that key in its list: if
 * the recipe puts another item with its key before it, gives it the key of an item before it,
 * or puts it in the list twice, an edit of it, or of anything in it, throws a `TypeError`,
 * and changes nothing. To move an item use `move`, or take it out before it goes back in; to
 * replace one, write the new content into it (`replace`) or remove it before the new one goes
 * in. Either way, edit it while it is the first one with its key.
 *
 * An item is named by its key in the list that handed it out. If the recipe moves it to another
 * list and edits it there without getting it again, it is named by its position in that list:
 * get it again from the list it is in.
 *
 * An item that is not there depends on what others did, not on the recipe: it is a
 * `StateSyncLogError` with the code "opError", which `check` gives as its answer.
 *
 * @example
 * ```ts
 * update(() => {
 *   const tasks = keyedList(draft(doc).tasks, "id")
 *   const task = tasks.get("t7")
 *   if (task) {
 *     task.title = "New title"
 *   }
 *   tasks.remove("t3")
 *   tasks.insertAfter("t7", newTask)
 *   tasks.push(lastTask)
 * })
 * ```
 */
export function keyedList<T extends object, Field extends keyof T & string>(
  draft: T[],
  keyField: T[Field] extends string | number ? Field : never
): StateSyncLogKeyedList<T, T[Field] & (string | number)> {
  type Key = T[Field] & (string | number)
  const proxyDraft = getProxyDraft(draft)
  if (!proxyDraft || !Array.isArray(draft)) {
    throw new TypeError("keyedList() can only be used on draft arrays")
  }
  const field: string = keyField
  const itemKey = (key: Key): StateSyncLogItemKey => ({ [field]: key })
  const indexOf = (key: Key): number =>
    indexOfKeyIn(proxyDraft, itemKey(key), (latest(proxyDraft) as unknown[]).length)
  const missingItem = (key: Key) =>
    new StateSyncLogError("opError", `keyedList: there is no item with ${field} ${String(key)}`)

  return {
    get(key) {
      const index = indexOf(key)
      if (index === -1) return undefined
      const item = draft[index]
      const itemDraft = getProxyDraft(item)
      if (itemDraft) {
        const { finalities } = itemDraft
        if (itemDraft.parent === proxyDraft) {
          if (itemDraft.keyField !== field) {
            itemDraft.keyField = field
            finalities.keyBindings++
          }
          // it was just found the first one with its key in its parent: its next op need not
          // look again
          finalities.changes ??= { drafts: [], at: [] }
          itemDraft.firstWithKeyAt = finalities.changes.drafts.length
        } else {
          // An item moved in from somewhere else. It is named by this key only in this list:
          // back where it was read from, or anywhere else, it is named as it would be without
          // this. Its ops look for its places, and for the items before it, each time
          const bound = (itemDraft.keyFieldByList ??= new Map())
          if (bound.get(proxyDraft) !== field) {
            bound.set(proxyDraft, field)
            finalities.keyBindings++
          }
        }
      }
      return item
    },
    has: (key) => indexOf(key) !== -1,
    remove(key) {
      const index = indexOf(key)
      if (index === -1) return false
      spliceDraftList(draft, index, 1, [], itemKey(key))
      return true
    },
    push(...items) {
      spliceDraftList(draft, (latest(proxyDraft) as unknown[]).length, 0, items, "end", field)
    },
    unshift(...items) {
      spliceDraftList(draft, 0, 0, items, 0, field)
    },
    insertBefore(before, ...items) {
      const index = indexOf(before)
      if (index === -1) throw missingItem(before)
      spliceDraftList(draft, index, 0, items, itemKey(before))
    },
    insertAfter(after, ...items) {
      const index = indexOf(after)
      if (index === -1) throw missingItem(after)
      spliceDraftList(draft, index + 1, 0, items, { after: itemKey(after) })
    },
    move(key, position) {
      const index = indexOf(key)
      if (index === -1) throw missingItem(key)
      const length = (latest(proxyDraft) as unknown[]).length
      if (position === "start") {
        moveDraftItem(proxyDraft, index, 0, itemKey(key), 0)
        return
      }
      if (position === "end") {
        moveDraftItem(proxyDraft, index, length - 1, itemKey(key), "end")
        return
      }
      const anchor = "before" in position ? position.before : position.after
      if (anchor === key) return
      const anchorIndex = indexOf(anchor)
      if (anchorIndex === -1) throw missingItem(anchor)
      const shiftedAnchor = anchorIndex > index ? anchorIndex - 1 : anchorIndex
      moveDraftItem(
        proxyDraft,
        index,
        shiftedAnchor + ("before" in position ? 0 : 1),
        itemKey(key),
        "before" in position ? itemKey(anchor) : { after: itemKey(anchor) }
      )
    },
    expectMissing(key) {
      if (indexOf(key) !== -1) {
        throw new StateSyncLogError(
          "opError",
          `keyedList.expectMissing(): there is an item with ${field} ${String(key)}`
        )
      }
      for (const path of pathsOf(proxyDraft)) {
        proxyDraft.finalities.ops.push({ kind: "expectMissing", path, key: itemKey(key) })
      }
    },
    expectPresent(key) {
      if (indexOf(key) === -1) throw missingItem(key)
      for (const path of pathsOf(proxyDraft)) {
        proxyDraft.finalities.ops.push({ kind: "expectPresent", path, key: itemKey(key) })
      }
    },
  }
}
