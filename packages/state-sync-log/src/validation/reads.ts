import { settledOf } from "../ops/wideObject"
import { isObject } from "../utils/object"

/**
 * What a function read of a JSON value, as a tree that follows the paths it went through. An
 * object it took without reading inside has a node with nothing in it.
 */
export type Reads = {
  /** The keys read. The node of the value if it was an object, `null` if it was not. */
  props: Map<string, Reads | null>
  /** Keys asked about with `in`, `Object.hasOwn` or `hasOwnProperty`. */
  has: Set<string> | null
  /** The list of keys was read (`Object.keys`, a `for in`, a spread). */
  keys: boolean
  /**
   * The calls to memoized functions that were given this object, as pairs: which call of the
   * run, and which of its arguments. What those read is theirs, not of this tree.
   */
  calls: number[] | null
  /** The object was reached from more than one place, which may stop holding the same one. */
  aliased: boolean
  /**
   * The object was taken out of its proxy (`plainStateOf`): what was read of it since is not
   * known, so anything in it counts as read.
   */
  whole: boolean
}

const newReads = (): Reads => ({
  props: new Map(),
  has: null,
  keys: false,
  calls: null,
  aliased: false,
  whole: false,
})

/** Asking a tracking proxy for this gives the object behind it and where its reads are noted. */
const TRACKING = Symbol("tracking")

/**
 * The proxies of one run, by the object behind each. An object gives the same proxy wherever it
 * is reached from, so `===` between tracked values says what it says between the real ones.
 */
export type TrackingScope = Map<object, { proxy: object; reads: Reads }>

type Tracking<T> = {
  raw: T
  reads: Reads
  /** What was in the same place of the state given as the earlier one, if one was given. */
  previous: unknown
  /** The run the proxy is of. */
  scope: TrackingScope
}

/** If `value` is a tracking proxy, the object behind it and the node its reads go to. */
export function trackingOf<T extends object>(value: T): Tracking<T> | undefined {
  return (value as { [TRACKING]?: Tracking<T> })[TRACKING]
}

function readOnly(): never {
  throw new TypeError("a validation rule cannot change the state")
}

/**
 * The proxy stands on an empty object, not on the value: the state is frozen, and a proxy may not
 * give for a frozen property anything but what it holds (here, another proxy).
 */
class Tracker implements ProxyHandler<object> {
  proxy!: object
  /**
   * Where `raw` is read from: itself, or the plain object of a wide one once its keys were
   * listed (that makes it), which is read without going through another proxy.
   */
  private from: object

  constructor(
    private readonly raw: object,
    private readonly reads: Reads,
    private readonly previous: unknown,
    private readonly scope: TrackingScope
  ) {
    this.from = raw
  }

  get(_target: object, key: string | symbol): unknown {
    const { reads } = this
    const previous = this.previous
    if (key === TRACKING) return { raw: this.raw, reads, previous, scope: this.scope }
    const raw = this.from
    const child = (raw as Record<string | symbol, unknown>)[key]
    // symbols are not data
    if (typeof key === "symbol") return child
    if (!Object.hasOwn(raw, key)) {
      // the methods of arrays are not data either. Anything else that is inherited is a key
      // that is not there, and one that may be written later (`toString`, `constructor`)
      if (!(Array.isArray(raw) && typeof child === "function")) reads.props.set(key, null)
      return child
    }
    if (typeof child !== "object" || child === null) {
      reads.props.set(key, null)
      return child
    }
    let childReads = reads.props.get(key)
    const seen = this.scope.get(child)
    if (seen) {
      // reached before, maybe from somewhere else: what is read through its proxy goes to one
      // node, which is then the node of this place too
      if (childReads !== seen.reads) {
        seen.reads.aliased = true
        reads.props.set(key, seen.reads)
      }
      return seen.proxy
    }
    if (!childReads) {
      childReads = newReads()
      reads.props.set(key, childReads)
    }
    return track(
      child,
      childReads,
      isObject(previous) ? (previous as Record<string, unknown>)[key] : undefined,
      this.scope
    )
  }

  has(_target: object, key: string | symbol): boolean {
    if (typeof key === "string") {
      this.reads.has ??= new Set()
      this.reads.has.add(key)
    }
    return key in this.from
  }

  ownKeys(): (string | symbol)[] {
    this.reads.keys = true
    const keys = Reflect.ownKeys(this.from)
    this.from = settledOf(this.raw)
    return keys
  }

  getOwnPropertyDescriptor(_target: object, key: string | symbol): PropertyDescriptor | undefined {
    const { from: raw, proxy, reads } = this
    const isLength = key === "length" && Array.isArray(raw)
    // `Object.hasOwn` and `hasOwnProperty` come through here, and so does listing the keys, which
    // has already noted more than this
    if (typeof key === "string" && !isLength && !reads.keys) {
      reads.has ??= new Set()
      reads.has.add(key)
    }
    if (!Object.hasOwn(raw, key)) return undefined
    if (isLength) {
      // read as `list.length` is
      reads.props.set(key, null)
      // as the one of the stand-in, which a proxy cannot contradict
      return { value: raw.length, writable: true, enumerable: false, configurable: false }
    }
    // a getter: listing the keys reads none of them, and reading one through here is noted
    return {
      get: () => Reflect.get(proxy, key),
      set: undefined,
      enumerable: true,
      configurable: true,
    }
  }

  set = readOnly
  deleteProperty = readOnly
  defineProperty = readOnly
  setPrototypeOf = readOnly
  // it stands on an empty object: one that takes no more keys could not list the ones of the value
  preventExtensions = readOnly
}

function track<T extends object>(
  value: T,
  reads: Reads,
  previous: unknown,
  scope: TrackingScope
): T {
  const tracker = new Tracker(value, reads, previous, scope)
  tracker.proxy = new Proxy(Array.isArray(value) ? [] : {}, tracker)
  scope.set(value, { proxy: tracker.proxy, reads })
  return tracker.proxy as T
}

/**
 * A read-only view of `value`, and what is read through it (filled in as it is read).
 * `previous` is an earlier version of `value`: each object reached through the view knows what
 * was in its place there (`trackingOf(...).previous`). Views made with the same `scope` share
 * their proxies.
 */
export function trackReads<T extends object>(
  value: T,
  previous?: unknown,
  scope: TrackingScope = new Map()
): { view: T; reads: Reads } {
  const seen = scope.get(value)
  if (seen) {
    seen.reads.aliased = true
    return { view: seen.proxy as T, reads: seen.reads }
  }
  const reads = newReads()
  return { view: track(value, reads, previous, scope), reads }
}

/** A source of the tracked function that runs now, and what is read of it (null: not an object). */
export type ActiveSource = { readonly source: object; readonly reads: Reads | null }

/** The sources of the tracked function that runs now (`computed` sets them around its runs). */
let activeSources: readonly ActiveSource[] | undefined

/** Makes `sources` the ones of the tracked function that runs now, and gives the ones before. */
export function setActiveSources(
  sources: readonly ActiveSource[] | undefined
): readonly ActiveSource[] | undefined {
  const outer = activeSources
  activeSources = sources
  return outer
}

/**
 * Inside a function that is tracked and has `source` among its documents, makes it depend on
 * all of the state of `source`.
 */
export function noteWholeRead(source: object): void {
  if (activeSources === undefined) return
  for (const { source: of, reads } of activeSources) {
    if (of === source && reads !== null) reads.whole = true
  }
}
