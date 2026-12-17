import type { StateSyncLogJSONValue } from "../contracts/json"
import { deepClone } from "./clone"
import { spliceDraftList } from "./draft"
import { pushOp } from "./pushOp"
import { getProxyDraft } from "./utils"

/**
 * Inside a recipe: makes what a draft holds equal to `target` by writing it whole, whatever it
 * had. The opposite of `reconcile`: what others change there meanwhile is overwritten, and
 * nothing keeps its identity.
 *
 * For anything but the root, assigning does the same (`board.settings = target`). The root
 * cannot be assigned, so this is how a whole state is replaced: every property of `target` is
 * set, and those the root has and `target` does not are deleted.
 *
 * `target` is not modified and may share parts with the state.
 *
 * @example
 * ```ts
 * update(() => {
 *   replace(draft(doc), backup)
 * })
 * ```
 */
export function replace<T extends object>(draft: T, target: T): void {
  const proxyDraft = getProxyDraft(draft)
  if (!proxyDraft) {
    throw new TypeError("replace() can only be used on draft objects and arrays")
  }
  if (Array.isArray(draft) !== Array.isArray(target) || target === null) {
    throw new TypeError("replace(): an object cannot become a list, nor a list an object")
  }
  if (Array.isArray(draft)) {
    // the list copies what it is given, and so does the op: only a draft is copied here, so
    // that it does not stay in the list as the item it was
    spliceDraftList(draft, 0, draft.length, (target as unknown[]).map(detached))
    return
  }
  const record = draft as Record<string, unknown>
  for (const key of Object.keys(record)) {
    // a key that is `undefined` in the target is one that is not there, as in an assignment
    if (!Object.hasOwn(target, key) || (target as Record<string, unknown>)[key] === undefined) {
      delete record[key]
    }
  }
  for (const [key, value] of Object.entries(target)) {
    if (value === undefined) continue
    // a primitive that is already there is written too: somebody may be changing it meanwhile.
    // An object that is already there is a draft of this recipe: it is written as any other
    if (record[key] === value && (value === null || typeof value !== "object")) {
      pushOp(proxyDraft, { kind: "set", key, value: value as StateSyncLogJSONValue })
    } else {
      record[key] = detached(value)
    }
  }
}

/** A draft as a value of its own; anything else as it is, for the draft it goes into to copy. */
const detached = (value: unknown): unknown => (getProxyDraft(value) ? deepClone(value) : value)
