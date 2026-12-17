import { checkKey } from "../ops/valueDomain"
import { isPlainObject } from "../utils/object"
import { getProxyDraft, latest } from "./utils"

/**
 * A deep copy of plain objects and arrays for recipes: what a draft is assigned and what a helper
 * is given are copied alike. Drafts are unwrapped via `latest` without allocating child proxies.
 * Not a full value-domain check (`cloneValue` validates when ops are emitted), so:
 * - non-plain objects (`Date`, class instances) are left as-is so `cloneValue` refuses them;
 * - `undefined` object properties are omitted, as JSON does;
 * - invalid keys (such as `"__proto__"`) throw `"invalidValue"` immediately, since plain
 *   assignment would drop them silently before validation.
 */
export function deepClone<T>(value: T): T {
  if (value === null || typeof value !== "object") return value
  const draft = getProxyDraft<object>(value)
  const source = draft ? latest(draft) : value
  if (Array.isArray(source)) return source.map(deepClone) as T
  if (!isPlainObject(source)) return source as T
  const clone: Record<string, unknown> = {}
  for (const key of Object.keys(source)) {
    checkKey(key)
    const item = source[key]
    if (item !== undefined) clone[key] = deepClone(item)
  }
  return clone as T
}
