import { failure } from "../contracts/error"
import type { StateSyncLogJSONValue } from "../contracts/json"
import { computeReconcileOps } from "../ops/reconcile"
import { current } from "./current"
import { spliceDraftList } from "./draft"
import { getProxyDraft } from "./utils"

/**
 * Inside a recipe: makes what a draft holds equal to `target` with the smallest set of
 * operations, instead of replacing it whole. What is equal in both is not touched, so it keeps
 * its identity in the next state and does not overwrite what others change there meanwhile.
 * Returns whether anything changed.
 *
 * `target` is not modified and may share parts with the state.
 *
 * @example
 * ```ts
 * update(() => {
 *   reconcile(draft(doc).settings, formValues) // only the settings the form changed
 * })
 * ```
 */
export function reconcile<T extends object>(draft: T, target: T): boolean {
  if (!getProxyDraft(draft)) {
    throw new TypeError("reconcile() can only be used on draft objects and arrays")
  }
  if (Array.isArray(draft) !== Array.isArray(target) || target === null) {
    throw new TypeError("reconcile(): an object cannot become a list, nor a list an object")
  }
  const ops = computeReconcileOps(
    current(draft as never) as StateSyncLogJSONValue,
    target as StateSyncLogJSONValue
  )
  for (const op of ops) {
    // through the draft, which records each change with the path the draft has in the state
    let node = draft as Record<string | number, unknown>
    for (const segment of op.path) {
      node = node[segment as string | number] as Record<string | number, unknown>
    }
    if (op.kind === "set") node[op.key] = op.value
    else if (op.kind === "delete") delete node[op.key]
    else if (op.kind === "splice")
      spliceDraftList(node as unknown as unknown[], op.index as number, op.deleteCount, op.inserts)
    else failure(`reconcile(): unexpected operation ${op.kind}`)
  }
  return ops.length > 0
}
