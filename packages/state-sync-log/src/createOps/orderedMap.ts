import { StateSyncLogError } from "../contracts/error"
import { indexOfItemKey, type StateSyncLogItemKey } from "../ops/ops"
import { moveDraftItem, spliceDraftList } from "./draft"
import type { StateSyncLogListPosition } from "./keyedList"
import { pathsOf } from "./pushOp"
import { setList } from "./setHelpers"
import { getProxyDraft, latest } from "./utils"

/** An object of items by id and the list of ids that gives their order, handled together. */
export type StateSyncLogOrderedMap<T> = {
  has(id: string): boolean
  /** The item: a draft, the same one as `items[id]`. */
  get(id: string): T | undefined
  /** The items in order, as drafts. */
  values(): T[]
  /**
   * Adds an item, at the end unless told otherwise. Throws an "opError" if the id is taken, or
   * if the item it goes next to is not there.
   */
  add(id: string, item: T, to?: StateSyncLogListPosition<string>): void
  /** Removes the item and its place in the order. Returns whether it was there. */
  remove(id: string): boolean
  /**
   * Changes the place of an item in the order. The item itself is not touched. Throws an
   * "opError" if it, or the item it goes next to, is not there.
   */
  move(id: string, to: StateSyncLogListPosition<string>): void
}

/** The id itself as the item of the list of ids. */
const byValue = (id: string): StateSyncLogItemKey => ({ "": id })

/**
 * Inside a recipe: handles a collection kept as an object of items by id plus a list of ids
 * that gives their order (`orderedMap(draft.tasks, draft.taskOrder)`), keeping both in step.
 *
 * Items are edited as any property (`draft.tasks[id].title = "x"`): the path names the item by
 * its id, at any depth, with nothing to wrap. The order is edited by id as well: "after t3" is
 * after wherever t3 is when the operation is applied, and fails only if t3 is gone.
 *
 * @example
 * ```ts
 * update(() => {
 *   const board = draft(doc)
 *   const tasks = orderedMap(board.tasks, board.taskOrder)
 *   tasks.add("t9", { title: "Deploy" })
 *   tasks.move("t9", { after: "t3" })
 *   tasks.remove("t1")
 * })
 * ```
 */
export function orderedMap<T>(
  items: Record<string, T>,
  order: string[]
): StateSyncLogOrderedMap<T> {
  const itemsDraft = getProxyDraft(items)
  const orderDraft = getProxyDraft(order)
  if (!itemsDraft || Array.isArray(items) || !orderDraft || !Array.isArray(order)) {
    throw new TypeError("orderedMap() takes a draft object and a draft array")
  }
  const ids = () => latest(orderDraft) as string[]
  const has = (id: string) => Object.hasOwn(latest(itemsDraft) as object, id)

  /**
   * The insertion of `id` at `to`, to make later. What can throw is checked here: the item it
   * goes next to, and whether an op on the list of ids can be recorded.
   */
  const insertion = (id: string, to: StateSyncLogListPosition<string>): (() => void) => {
    pathsOf(orderDraft)
    if (to === "end") return () => order.push(id)
    if (to === "start") return () => order.unshift(id)
    const anchor = "before" in to ? to.before : to.after
    const index = indexOfItemKey(ids(), byValue(anchor))
    if (index === -1) {
      throw new StateSyncLogError("opError", `orderedMap: there is no item with id ${anchor}`)
    }
    if ("before" in to) return () => spliceDraftList(order, index, 0, [id], byValue(anchor))
    return () => spliceDraftList(order, index + 1, 0, [id], { after: byValue(anchor) })
  }

  return {
    has,
    get: (id) => (has(id) ? items[id] : undefined),
    values: () => ids().map((id) => items[id]),
    add(id, item, to = "end") {
      if (has(id) || ids().includes(id)) {
        throw new StateSyncLogError("opError", `orderedMap: there is already an item with id ${id}`)
      }
      if (item === undefined) throw new TypeError("orderedMap.add() requires an item")
      // two edits, and the second cannot throw once the first is made: an add that throws
      // changes nothing
      const insert = insertion(id, to)
      items[id] = item
      insert()
    },
    remove(id) {
      const there = has(id)
      if (there) delete items[id]
      // by value, and fine if somebody else took it out first
      return setList(order).remove(id) || there
    },
    move(id, to) {
      const currentIds = ids()
      const index = indexOfItemKey(currentIds, byValue(id))
      if (index === -1)
        throw new StateSyncLogError("opError", `orderedMap: there is no item with id ${id}`)
      if (typeof to === "object" && ("before" in to ? to.before : to.after) === id) return
      let toIndex: number
      let opTo: 0 | "end" | StateSyncLogItemKey | { after: StateSyncLogItemKey }
      if (to === "start") {
        toIndex = 0
        opTo = 0
      } else if (to === "end") {
        toIndex = currentIds.length - 1
        opTo = "end"
      } else {
        const anchor = "before" in to ? to.before : to.after
        const anchorIndex = indexOfItemKey(currentIds, byValue(anchor))
        if (anchorIndex === -1)
          throw new StateSyncLogError("opError", `orderedMap: there is no item with id ${anchor}`)
        const shiftedAnchor = anchorIndex > index ? anchorIndex - 1 : anchorIndex
        toIndex = shiftedAnchor + ("before" in to ? 0 : 1)
        opTo = "before" in to ? byValue(to.before) : { after: byValue(to.after) }
      }
      // one `move`, which fails if the item, or the one it goes next to, is gone when the
      // operation is applied
      moveDraftItem(orderDraft, index, toIndex, byValue(id), opTo)
    },
  }
}
