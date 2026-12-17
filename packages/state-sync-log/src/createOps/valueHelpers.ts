import { StateSyncLogError } from "../contracts/error"
import type { StateSyncLogJSONValue } from "../contracts/json"
import { meetsCondition, type StateSyncLogSetIfCondition } from "../ops/ops"
import { isValidNumber } from "../ops/valueDomain"
import { deepClone } from "./clone"
import { setDraftProperty } from "./draft"
import { draftPropertyOf } from "./property"
import { pathsOf, pushOp } from "./pushOp"

/** A plain copy of what a property holds, to put in an op. */
const plain = (value: unknown): StateSyncLogJSONValue => deepClone(value) as StateSyncLogJSONValue

/**
 * Ties the transaction to what the recipe is seeing: it is rejected unless, when the log orders
 * it, the property still has the value it has right now. Generates an `expect` operation, and
 * changes nothing.
 *
 * The property is given as a function that returns it, as in the other helpers.
 *
 * @example
 * ```ts
 * update(() => {
 *   const root = draft(doc)
 *   expectUnchanged(() => root.tasks[2].id) // still the task I am looking at
 *   root.tasks.splice(2, 1)
 * })
 * ```
 */
export function expectUnchanged(property: () => unknown): void {
  const { owner, key, value } = draftPropertyOf(property, "expectUnchanged")
  if (value === undefined) {
    throw new TypeError(`expectUnchanged(): there is nothing at "${String(key)}"`)
  }
  const expected = plain(value)
  for (const path of pathsOf(owner)) {
    owner.finalities.ops.push({
      kind: "expect",
      path: [...path, key],
      value: expected,
    })
  }
}

/**
 * Ties the transaction to a property not being there: it is rejected if, when the log orders it,
 * the object has the property. Generates an `expectMissing` operation, and changes nothing.
 *
 * The property is given as a function that returns it, as in the other helpers; it has to be a
 * property of an object (an item of a list is named by its key: `keyedList(...).expectMissing`).
 * If the object has it now, the edit is already lost: it throws a `StateSyncLogError` with the
 * code "opError", which `check` gives as its answer.
 *
 * @example
 * ```ts
 * update(() => {
 *   const root = draft(doc)
 *   expectMissing(() => root.usernames[name]) // nobody took the name meanwhile
 *   root.usernames[name] = userId
 * })
 * ```
 */
export function expectMissing(property: () => unknown): void {
  expectPresence(property, false)
}

/**
 * Ties the transaction to a property being there, whatever it holds: it is rejected unless, when
 * the log orders it, the object still has the property. Generates an `expectPresent` operation,
 * and changes nothing.
 *
 * The property is given as a function that returns it, as in the other helpers; it has to be a
 * property of an object (an item of a list is named by its key: `keyedList(...).expectPresent`).
 * If the object does not have it now, the edit is already lost: it throws a `StateSyncLogError`
 * with the code "opError", which `check` gives as its answer.
 *
 * @example
 * ```ts
 * update(() => {
 *   const root = draft(doc)
 *   expectPresent(() => root.projects[projectId]) // the project was not deleted meanwhile
 *   root.tasks[taskId] = { projectId, title }
 * })
 * ```
 */
export function expectPresent(property: () => unknown): void {
  expectPresence(property, true)
}

function expectPresence(property: () => unknown, present: boolean): void {
  const helper = present ? "expectPresent" : "expectMissing"
  const { owner, key, value } = draftPropertyOf(property, helper)
  if (typeof key !== "string") {
    throw new TypeError(
      `${helper}() takes a property of an object; for an item of a list use keyedList().${helper}`
    )
  }
  if ((value !== undefined) !== present) {
    throw new StateSyncLogError(
      "opError",
      `${helper}(): there is ${present ? "nothing" : "something"} at "${key}"`
    )
  }
  for (const path of pathsOf(owner)) {
    owner.finalities.ops.push({ kind: helper, path, key })
  }
}

/**
 * Inside a recipe: sets a property to `value` if what it holds meets the condition, and returns
 * what it holds afterwards. Generates a `setIf` operation, which is decided again when the log
 * orders it, on what the property holds by then: one whose condition is not met is skipped, and
 * the rest of the transaction goes on.
 *
 * The property is given as a function that returns it. What it reads on the way has to be there.
 *
 * @example
 * ```ts
 * update(() => {
 *   const root = draft(doc)
 *   // never goes back, whoever is ordered last
 *   setIf(() => root.readUpTo[userId], { "<": messageTime }, messageTime)
 *   // only if nobody has it
 *   setIf(() => root.task.assignee, { "==": null }, userId)
 * })
 * ```
 */
export function setIf<T>(
  property: () => T,
  condition: StateSyncLogSetIfCondition,
  value: Exclude<T, undefined>
): T {
  return setIfOf(property, condition, value, "setIf")
}

/**
 * Inside a recipe: the property, made with `value` if the object does not have it. A `setIf`
 * whose condition is "missing": of two clients that make the same property at once, the first
 * one makes it and the second one finds it made, where two assignments would leave only what
 * the second one put.
 *
 * It is written down even when the property is there: if somebody deletes it meanwhile, it is
 * made again instead of rejecting the edit.
 *
 * @example
 * ```ts
 * update(() => {
 *   // the first comment of a post makes its list; so may somebody else's, at the same time
 *   setIfMissing(() => draft(doc).commentsByPost[postId], []).push(comment)
 * })
 * ```
 */
export function setIfMissing<T>(property: () => T, value: T & {}): T & {} {
  return setIfOf(property, "missing", value, "setIfMissing") as T & {}
}

function setIfOf<T>(
  property: () => T,
  condition: StateSyncLogSetIfCondition,
  value: T,
  helper: string
): T {
  // an assignment of `undefined` deletes, but there is no operation that deletes on a condition
  if (value === undefined) {
    throw new TypeError(
      `${helper}() requires a value: undefined is not one. Use delete to remove it`
    )
  }
  const { owner, key, value: held } = draftPropertyOf(property, helper)
  const exists = held !== undefined
  if (!exists && typeof key === "number") {
    throw new TypeError(`${helper}(): there is nothing at index ${key}`)
  }
  let written = false
  if (meetsCondition(condition, exists, exists ? plain(held) : null)) {
    written = setDraftProperty(owner, key, value, (opKey, opValue) => ({
      kind: "setIf",
      key: opKey,
      if: condition,
      value: opValue,
    }))
  }
  if (!written) {
    // nothing to do here, but maybe where the log orders it
    pushOp(owner, { kind: "setIf", key, if: condition, value: plain(value) })
    // not `target[key]`: for a key that is not there it may be something inherited
    return held as T
  }
  return (owner.proxy as Record<string | number, unknown>)[key] as T
}

/**
 * Inside a recipe: adds `by` (1 by default) to a number, and returns the result. Generates an
 * `add` operation, which adds to the number that is there when the log orders it: two clients
 * that add at once are both counted, where `draft.post.votes += 1` writes the number each of
 * them saw plus one, and one of the two is lost.
 *
 * The property is given as a function that returns it. What it reads on the way has to be there.
 *
 * @example
 * ```ts
 * update(() => {
 *   const root = draft(doc)
 *   increment(() => root.post.votes)
 *   increment(() => root.stock[itemId], -2)
 * })
 * ```
 */
export function increment(property: () => number, by = 1): number {
  const { owner, key, value: previous } = draftPropertyOf(property, "increment")
  if (typeof previous !== "number") {
    throw new TypeError(`increment(): there is no number at "${String(key)}"`)
  }
  if (typeof by !== "number" || !isValidNumber(by)) {
    throw new TypeError("increment() requires a finite number, and a whole one that is safe")
  }
  const value = previous + by
  if (value === previous) return value

  setDraftProperty(owner, key, value, (opKey) => ({ kind: "add", key: opKey, by }))
  return value
}
