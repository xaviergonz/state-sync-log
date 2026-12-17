import { DraftType, type ProxyDraft } from "./interface"
import { has, latest } from "./utils"

/** A property of a draft, as a recipe named it: `() => draft.post.votes`. */
export type DraftProperty = {
  /** The draft that has the property. */
  owner: ProxyDraft
  key: string | number
  /** What is there now: undefined if the owner does not have the property. */
  value: unknown
}

let reading: { helper: string; last: DraftProperty | null } | null = null

/** What stands for a property that is missing while a function is read: see `missingProperty`. */
const missing = new WeakSet<object>()

/**
 * What a draft gives, while a helper reads a function, for a property it does not have. It is
 * not undefined, so that `draft.a?.b` goes on to `b` instead of ending at `a` in silence, and
 * whatever is done with it throws: only returning it is allowed, which names the property.
 */
function missingProperty(key: string | number, helper: string): object {
  const fail = (): never => {
    throw new TypeError(
      `${helper}(): there is nothing at "${key}", so nothing can be read from it. Make it first.`
    )
  }
  const stand = new Proxy(
    {},
    {
      get: fail,
      set: fail,
      has: fail,
      deleteProperty: fail,
      ownKeys: fail,
      getOwnPropertyDescriptor: fail,
      defineProperty: fail,
    }
  )
  missing.add(stand)
  return stand
}

/** Whether a helper is working out which property a function reads. */
export const isNotingDraftReads = (): boolean => reading !== null

/**
 * Called by the drafts with each property that is read from them while a helper reads a
 * function. Returns what the read gives: the value, or what stands for a missing one.
 */
export function noteDraftRead(owner: ProxyDraft, key: string | number, value: unknown): unknown {
  if (reading === null) return value
  const noted = value === undefined ? missingProperty(key, reading.helper) : value
  reading.last = { owner, key, value: noted }
  return noted
}

/**
 * The property of the draft that `read` returns: the last one it reads. It has to be the very
 * thing it returns (`() => draft.post.votes`, not `() => draft.post.votes + 1`).
 */
export function draftPropertyOf(read: () => unknown, helper: string): DraftProperty {
  if (typeof read !== "function") {
    throw new TypeError(`${helper}() takes a function that returns a property of the draft`)
  }
  const outer = reading
  const mine: { helper: string; last: DraftProperty | null } = { helper, last: null }
  reading = mine
  let result: unknown
  try {
    result = read()
  } finally {
    reading = outer
  }
  const { last } = mine
  if (
    last === null ||
    !Object.is(last.value, result) ||
    // of a list, only an item: its `length` is not a property an op can name
    (last.owner.type === DraftType.Array && typeof last.key !== "number")
  ) {
    throw new TypeError(
      `${helper}() takes a function that returns a property of the draft, as in () => draft.post.votes`
    )
  }
  const isMissing =
    (typeof last.value === "object" && last.value !== null && missing.has(last.value)) ||
    // what a key named as something inherited gives (`byKey["toString"]`) is not in the
    // document. Only for the property itself: on the way to it, a method may be called
    !has(latest(last.owner) as object, last.key)
  return { owner: last.owner, key: last.key, value: isMissing ? undefined : last.value }
}
