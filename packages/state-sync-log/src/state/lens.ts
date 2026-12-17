import type { StateSyncLogError } from "../contracts/error"
import { isDraft } from "../createOps/utils"
import type { StateSyncLogTx } from "../doc/types"
import type { StateSyncLogOp } from "../ops/ops"
import { isObject } from "../utils/object"
import { trackingOf } from "../validation/reads"
import { computed, type StateSyncLogComputed, type StateSyncLogStateSource } from "./computed"

/** What a lens may be on: an object of the state, or nothing. */
export type StateSyncLogLensValue = object | null | undefined

declare const lensBrand: unique symbol

/**
 * A place of a document, to read and to edit: the function gives what is there now, and is a
 * computed value that others may be made from. `draft(lens)`, in an `update`, edits it.
 */
export type StateSyncLogLens<Value extends StateSyncLogLensValue> = StateSyncLogComputed<Value> & {
  readonly [lensBrand]: true
}

/** A document, for a lens: what it reads it through and what it edits it through. */
export type StateSyncLogLensDoc<State extends object> = StateSyncLogStateSource<State> & {
  emit(ops: readonly StateSyncLogOp[]): StateSyncLogTx
  check(ops: readonly StateSyncLogOp[]): StateSyncLogError | null
}

/** Where a lens is: the document, and how to get there from its state, step by step. */
export type Place = {
  // biome-ignore lint/suspicious/noExplicitAny: the steps are typed by the lenses they are of
  doc: StateSyncLogLensDoc<any>
  // biome-ignore lint/suspicious/noExplicitAny: the steps are typed by the lenses they are of
  steps: ((value: any) => StateSyncLogLensValue)[]
}

const places = new WeakMap<object, Place>()

/**
 * A lens on a place of a document: `locate` says how what is there is found in the state.
 * Whoever is given the lens reads and edits that, knowing neither the document nor the path.
 *
 * ```ts
 * const task = lens(doc, (board) => board.tasksById[id])
 *
 * task() // the task now, or undefined if it is not there any more
 * update(() => {
 *   draft(task).status = "done"
 * })
 * const title = computed(task, (task) => task?.title) // follows the title of that task
 * const owner = lens(task, (task) => task?.owner) // a lens from a lens
 * ```
 *
 * `locate` has to give an object of the state it is given, or nothing: it runs on the state to
 * read, and on the draft to edit. For a value made from the state, there is `computed`.
 */
export function lens<State extends object, Value extends StateSyncLogLensValue>(
  doc: StateSyncLogLensDoc<State>,
  locate: (state: State) => Value
): StateSyncLogLens<Value>
export function lens<From extends StateSyncLogLensValue, Value extends StateSyncLogLensValue>(
  from: StateSyncLogLens<From>,
  locate: (value: From) => Value
): StateSyncLogLens<Value>
export function lens(
  // biome-ignore lint/suspicious/noExplicitAny: typed by the overloads
  from: StateSyncLogLensDoc<any> | StateSyncLogLens<any>,
  // biome-ignore lint/suspicious/noExplicitAny: typed by the overloads
  find: (value: any) => StateSyncLogLensValue
): StateSyncLogLens<StateSyncLogLensValue> {
  /** `find`, which may only give what is in the state it was given: as it is, or as a draft. */
  const locate = (value: unknown): StateSyncLogLensValue => {
    const found = find(value)
    if (found === undefined || found === null) return found
    if (!isObject(found) || (trackingOf(found) === undefined && !isDraft(found))) {
      throw new TypeError(
        "the function of a lens has to give an object of the state, or nothing: for another value, use `computed`"
      )
    }
    return found
  }
  const place: Place =
    typeof from === "function"
      ? { doc: placeOf(from).doc, steps: [...placeOf(from).steps, locate] }
      : { doc: from, steps: [locate] }

  // biome-ignore lint/suspicious/noExplicitAny: a document or a lens, as the overloads say
  const made = computed(from as any, locate) as StateSyncLogLens<StateSyncLogLensValue>
  places.set(made, place)
  return made
}

export function placeOf(made: object): Place {
  const place = places.get(made)
  if (place === undefined) throw new TypeError("not a lens: a function that `lens` gave is needed")
  return place
}
