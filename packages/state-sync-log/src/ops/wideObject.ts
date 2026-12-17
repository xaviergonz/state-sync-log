import type {
  StateSyncLogJSONObject,
  StateSyncLogJSONRecord,
  StateSyncLogJSONValue,
} from "../contracts/json"
import { copyArray } from "../utils/copyArray"
import { isObject } from "../utils/object"
import { noteCopy } from "./copyOrigin"

// An object of very many keys (a flat map of ten thousand cards) costs as much to copy as it
// has keys, and copy-on-write copies it for every tx that changes one of them. While a batch of
// txs is replayed such an object is kept as a wide object instead: the plain object it started
// as, and what was written over it since. Each tx still leaves a version of its own that never
// changes, so the one before stays what it was, and a tx that is rejected is dropped by letting
// go of its version.
//
// A wide object is a proxy that reads as the plain object it stands for: whatever is given one
// (the op engine, a validator, `applyTx`) reads the right data without knowing. Nothing of the
// document that outlives the batch holds one: `plainOf` gives the plain object, made once per
// version.

/** From this many keys on an object is copied key by key, and replayed as a wide object. */
export const WIDE_FROM = 1024

/**
 * With this much written over the plain object, the next version starts from a plain object of
 * its own: a version copies what was written over, not the object.
 */
const REBASE_AT = 128

/** Sentinel distinguishing a missing key from a stored value. */
const MISSING = Symbol("missing")

/** The keys of plain objects that wide objects were made from, which are not listed twice. */
const knownKeys = new WeakMap<object, readonly string[]>()

const wides = new WeakMap<object, WideObject>()

/** Plain containers with a wide object somewhere inside, written while this module was on. */
const holders = new WeakSet<object>()
/** Of a holder that will not change any more: the plain value it stands for. */
const plains = new WeakMap<object, StateSyncLogJSONObject>()
/** Of a plain value made here: the wide object or holder it was made from. */
const origins = new WeakMap<object, object>()

function readOnly(): never {
  throw new TypeError("the state cannot be changed")
}

class WideObject implements ProxyHandler<object> {
  readonly proxy: StateSyncLogJSONRecord
  /** The call that made it is still writing it. */
  open = true
  /** The plain object this version is, once it was asked for. Then it is read from it. */
  private plain: StateSyncLogJSONRecord | undefined
  private ownsDropped = false

  constructor(
    private base: StateSyncLogJSONRecord,
    /**
     * What was written over `base`, in the order an object would list it: a key that is
     * written again keeps its place, and one that was deleted and comes back goes last.
     * Cleared once `plain` is built.
     */
    private patch: Map<string, StateSyncLogJSONValue> | null,
    /** The keys of `base` that were deleted, including the ones that came back. */
    private dropped: Set<string> | null,
    /** Whether the keys are still the ones of `base`, in its order. */
    private sameKeys: boolean,
    private readonly freeze: boolean
  ) {
    this.proxy = new Proxy({}, this) as StateSyncLogJSONRecord
    wides.set(this.proxy, this)
  }

  // --- reading ---

  private lookup(key: string): StateSyncLogJSONValue | typeof MISSING {
    if (this.plain !== undefined) {
      return Object.hasOwn(this.plain, key) ? this.plain[key] : MISSING
    }
    const patch = this.patch
    if (patch?.has(key)) return patch.get(key) as StateSyncLogJSONValue
    return Object.hasOwn(this.base, key) && this.dropped?.has(key) !== true
      ? this.base[key]
      : MISSING
  }

  /** Visits values written into `patch` (only those can be newly owned in the current tx). */
  forEachPatched(visit: (value: StateSyncLogJSONValue) => void): void {
    if (this.patch !== null) {
      for (const value of this.patch.values()) visit(value)
    }
  }

  /** The plain object, if it was asked for already. */
  get settled(): StateSyncLogJSONRecord | undefined {
    return this.plain
  }

  /** This version as a plain object. Made once, unless it is still being written. */
  toPlain(): StateSyncLogJSONRecord {
    if (this.plain !== undefined) return this.plain
    const plain = this.build()
    if (this.open) return plain
    this.plain = plain
    origins.set(plain, this.proxy)
    // whoever keeps this version keeps one object, not the one it was made from too
    this.base = plain
    this.patch = null
    this.dropped = null
    return plain
  }

  private build(): StateSyncLogJSONRecord {
    const { base, patch, dropped } = this
    let keys = knownKeys.get(base)
    if (keys === undefined) {
      keys = Object.keys(base)
      knownKeys.set(base, keys)
    }
    const plain: StateSyncLogJSONRecord = {}
    if (dropped === null) {
      for (let i = 0; i < keys.length; i++) plain[keys[i]] = base[keys[i]]
    } else {
      for (let i = 0; i < keys.length; i++) {
        if (!dropped.has(keys[i])) plain[keys[i]] = base[keys[i]]
      }
    }
    if (patch !== null) {
      for (const [key, value] of patch) plain[key] = plainOf(value, this.open)
    }
    noteCopy(plain, base)
    if (this.freeze) Object.freeze(plain)
    if (this.sameKeys) knownKeys.set(plain, keys)
    return plain
  }

  // --- writing: only by the call that made this version, until it seals it ---

  /** A version to write on, that starts as this one. */
  draft(freeze: boolean): WideObject {
    const patch = this.patch
    if (
      this.plain !== undefined ||
      patch === null ||
      patch.size + (this.dropped?.size ?? 0) >= REBASE_AT
    ) {
      return new WideObject(this.toPlain(), new Map(), null, true, freeze)
    }
    return new WideObject(this.base, new Map(patch), this.dropped, this.sameKeys, freeze)
  }

  // --- the proxy ---

  get(target: object, key: string | symbol): unknown {
    if (typeof key === "string") {
      const value = this.lookup(key)
      if (value !== MISSING) return value
    }
    // what every object has (`toString`), which is not data
    return Reflect.get(target, key)
  }

  has(target: object, key: string | symbol): boolean {
    return (typeof key === "string" && this.lookup(key) !== MISSING) || key in target
  }

  ownKeys(): string[] {
    // listing the keys of the object and what was written over it costs what the plain object
    // does, which lists them the way an object does
    return Object.keys(this.toPlain())
  }

  getOwnPropertyDescriptor(_target: object, key: string | symbol): PropertyDescriptor | undefined {
    if (typeof key !== "string") return undefined
    const value = this.lookup(key)
    if (value === MISSING) return undefined
    // configurable: a proxy cannot say otherwise of what its target does not have
    return { value, writable: this.open, enumerable: true, configurable: true }
  }

  set(_target: object, key: string | symbol, value: StateSyncLogJSONValue): boolean {
    if (!this.open || this.patch === null || typeof key !== "string") readOnly()
    if (this.sameKeys && this.lookup(key) === MISSING) this.sameKeys = false
    this.patch.set(key, value)
    return true
  }

  deleteProperty(_target: object, key: string | symbol): boolean {
    if (!this.open || this.patch === null || typeof key !== "string") readOnly()
    if (this.lookup(key) === MISSING) return true
    this.sameKeys = false
    this.patch.delete(key)
    if (Object.hasOwn(this.base, key) && this.dropped?.has(key) !== true) {
      let dropped = this.dropped
      if (!this.ownsDropped || dropped === null) {
        dropped = new Set(dropped)
        this.dropped = dropped
        this.ownsDropped = true
      }
      dropped.add(key)
    }
    return true
  }

  defineProperty = readOnly
  setPrototypeOf = readOnly
  preventExtensions = readOnly
}

export function isWide(value: object): boolean {
  return wides.has(value)
}

/** Visits values in `value`'s patch if `value` is a wide object. Returns whether it was wide. */
export function forEachWidePatchValue(
  value: object,
  visit: (child: StateSyncLogJSONValue) => void
): boolean {
  const wide = wides.get(value)
  if (wide === undefined) return false
  wide.forEachPatched(visit)
  return true
}

/** A wide object to write on that starts as `value`, if `value` is a wide object. */
export function wideDraftOf(
  value: StateSyncLogJSONRecord,
  freeze: boolean
): StateSyncLogJSONRecord | undefined {
  return wides.get(value)?.draft(freeze).proxy
}

/** A wide object to write on that starts as a plain object, whose keys are `keys`. */
export function wideDraftOver(
  value: StateSyncLogJSONRecord,
  keys: readonly string[],
  freeze: boolean
): StateSyncLogJSONRecord {
  // Materialize any nested wide children once so `build()` can copy `base` entries directly
  // without ever leaking a wide proxy out of `plainOf`.
  const base = holders.has(value) ? plainOf(value) : value
  if (!knownKeys.has(base)) knownKeys.set(base, keys)
  return new WideObject(base, new Map(), null, true, freeze).proxy
}

/** The call that made a wide object is done writing it. Whether `value` is a wide object. */
export function sealWide(value: object): boolean {
  const wide = wides.get(value)
  if (wide === undefined) return false
  wide.open = false
  return true
}

/** A container was given a wide object, or something that holds one. */
export function noteHolder(container: object): void {
  holders.add(container)
}

/** A plain container was copied to be written. */
export function noteHolderCopy(copy: object, original: object): void {
  if (holders.has(original)) holders.add(copy)
}

/**
 * The same value with no wide object in it: plain JSON all the way down, as the state of a
 * document is given. What has no wide object inside is returned as it is, and the rest keeps
 * the objects it had. The same plain value each time for the same version of a value.
 *
 * @param open The value may still be written by the call that is making it: what is made of
 * it now is not kept.
 */
export function plainOf<T>(value: T, open = false): T {
  if (!isObject(value)) return value
  const wide = wides.get(value)
  if (wide !== undefined) return wide.toPlain() as T
  if (!holders.has(value)) return value
  const known = plains.get(value)
  if (known !== undefined) return known as T
  let plain: StateSyncLogJSONObject | undefined
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const item = plainOf(value[i] as StateSyncLogJSONValue, open)
      if (item === value[i]) continue
      if (plain === undefined) {
        plain = copyArray(value)
        // this copy, and not `value`, is the one hashed: it comes from the one hashed before
        noteCopy(plain, value)
      }
      ;(plain as StateSyncLogJSONValue[])[i] = item
    }
  } else {
    const record = value as StateSyncLogJSONRecord
    for (const key of Object.keys(record)) {
      const item = plainOf(record[key], open)
      if (item === record[key]) continue
      if (plain === undefined) {
        plain = { ...record }
        noteCopy(plain, record)
      }
      ;(plain as StateSyncLogJSONRecord)[key] = item
    }
  }
  if (plain === undefined) plain = value as StateSyncLogJSONObject
  else if (Object.isFrozen(value)) Object.freeze(plain)
  if (!open) {
    plains.set(value, plain)
    if (plain !== value) origins.set(plain, value)
  }
  return plain as T
}

/**
 * What a plain value was made from, if `plainOf` made it: the two hold the same data, and
 * what was worked out for one holds for the other.
 */
export function originOf<T extends object>(value: T): T {
  return (origins.get(value) as T | undefined) ?? value
}

/** The plain object of a wide object that was asked for it already, or the value as it is. */
export function settledOf<T extends object>(value: T): T {
  return (wides.get(value)?.settled as T | undefined) ?? value
}
