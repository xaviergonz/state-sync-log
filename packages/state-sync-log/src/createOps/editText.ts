import { StateSyncLogError } from "../contracts/error"
import type { StateSyncLogTextEdit } from "../ops/ops"
import { editedText, textDiff, textGuard } from "../ops/text"
import { checkKey } from "../ops/valueDomain"
import { setDraftProperty } from "./draft"
import type { ProxyDraft, StateSyncLogOp } from "./interface"
import { draftPropertyOf } from "./property"

/** A string of a draft, edited in place. */
export type StateSyncLogEditText = {
  /** The string as the recipe sees it now. */
  get(): string
  /**
   * Makes the string `value`, recording only what differs from what it is now: the stretch
   * between what both have in common at the start and at the end. Nothing if it is the same.
   */
  set(value: string): void
  /**
   * Removes `del` characters at `at` and puts `insert` there. Positions and counts are UTF-16
   * code units, as `length` counts them. Throws if the edit reaches past the end, or cuts a
   * character written with two of them (an emoji, for one) in two.
   */
  splice(at: number, del: number, insert?: string): void
}

/**
 * The last edit of a draft: the edits of the `text` op it recorded (one list, shared by the op
 * of each place the draft is at) and the last of those ops. While the ops of the recipe still
 * end with it, and `keyedList` has not changed how any item is named since (`keyBindings`: the
 * path of that op may go by position through an item that is given by key from then on), the
 * next edit of that property is added to that list instead of making an op.
 */
const lastEdits = new WeakMap<
  ProxyDraft,
  {
    key: string | number
    keyBindings: number
    edits: StateSyncLogTextEdit[]
    lastOp: StateSyncLogOp
  }
>()

/**
 * Inside a recipe: edits a string of a draft in place
 * (`editText(() => draft(doc).task.description)`). The property is given as a function that
 * returns it, as in the other helpers, because a string has no draft of its own; an item of a
 * list of strings, by its position, works too. What it reads on the way has to be there.
 *
 * Records a `text` op: the edits, and the hash of the string they were made on, as the recipe
 * sees it (with this client's edits that are not decided yet). When the log orders it, it is
 * applied only to that very string. If somebody else changed the string first, the op fails and
 * its tx is rejected, instead of one of the two edits being lost without a word. So two users
 * typing in the same field at once reject each other's edits that cross: it is not a
 * collaborative text editor.
 *
 * Several edits of the same string in a row, in one recipe, go in one op.
 *
 * A property that is not there, or is null (somebody deleted it), depends on what others did,
 * not on the recipe: reading or editing it throws a `StateSyncLogError` with the code "opError", which
 * `check` gives as its answer.
 *
 * @example
 * ```ts
 * update(() => {
 *   const description = editText(() => draft(doc).task.description)
 *   description.set(textarea.value) // only what changed is sent
 *   description.splice(12, 0, "integral ") // or the exact edit
 * })
 * ```
 */
export function editText(property: () => string | null | undefined): StateSyncLogEditText {
  const { owner: proxyDraft, key } = draftPropertyOf(property, "editText")
  if (typeof key === "string") checkKey(key)
  const owner = proxyDraft.proxy as Record<string | number, unknown>

  // read through the draft: once the recipe is over it is revoked, and throws as any draft does
  const current = (): string => {
    const value = Object.hasOwn(owner, key) ? owner[key] : undefined
    if (value === undefined || value === null) {
      // somebody may have just deleted it, or made it null: it depends on what others did, not
      // on the recipe
      throw new StateSyncLogError("opError", `editText(): there is nothing at "${key}"`)
    }
    if (typeof value !== "string") throw new TypeError(`editText(): there is no string at "${key}"`)
    return value
  }

  /** Makes the string `after`, which is what `edit` makes of `before`, the string it is now. */
  const write = (before: string, edit: StateSyncLogTextEdit, after: string) => {
    const { ops } = proxyDraft.finalities
    const from = ops.length
    const last = lastEdits.get(proxyDraft)
    const { keyBindings } = proxyDraft.finalities
    if (last?.key === key && last.keyBindings === keyBindings && ops[from - 1] === last.lastOp) {
      // the string is the one the last edit left: one more edit of the same op
      setDraftProperty(proxyDraft, key, after, () => null)
      last.edits.push(edit)
      return
    }
    const edits = [edit]
    setDraftProperty(proxyDraft, key, after, (opKey) => ({
      kind: "text",
      key: opKey,
      edits,
      guard: textGuard(before),
    }))
    // a draft that is nowhere records no op: there is nothing to add the next edit to
    if (ops.length > from) {
      lastEdits.set(proxyDraft, { key, keyBindings, edits, lastOp: ops[ops.length - 1] })
    }
  }

  return {
    get: current,
    set(value) {
      if (typeof value !== "string") throw new TypeError("editText(): set() takes a string")
      const before = current()
      const edit = textDiff(before, value)
      if (edit !== null) write(before, edit, value)
    },
    splice(at, del, insert = "") {
      const before = current()
      const edit = { at, del, insert }
      const after = editedText(before, [edit], (message) => {
        throw new TypeError(`editText(): ${message}`)
      })
      if (after !== before) write(before, edit, after)
    },
  }
}
