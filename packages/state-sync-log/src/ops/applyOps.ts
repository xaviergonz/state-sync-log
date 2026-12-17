import { StateSyncLogError } from "../contracts/error"
import type {
  StateSyncLogJSONObject,
  StateSyncLogJSONRecord,
  StateSyncLogJSONValue,
  StateSyncLogPath,
} from "../contracts/json"
import { copyArray } from "../utils/copyArray"
import { deepEqual, deepFreeze } from "../utils/deep"
import { spliceArray } from "../utils/splice"
import { noteCopy } from "./copyOrigin"
import { isKeyReferenceCheckOn, keyReferenceMismatch } from "./keyReferenceCheck"
import {
  comparisonOf,
  indexOfItemKey,
  isItemKey,
  itemKeyField,
  meetsCondition,
  type StateSyncLogItemKey,
  type StateSyncLogOp,
  type StateSyncLogOpPath,
  type StateSyncLogResolvedOp,
  type StateSyncLogSpliceIndex,
} from "./ops"
import { isSortKeys, sortedOrder } from "./sortOrder"
import { editedText, textGuard } from "./text"
import { isValidKey, isValidValue, roomIn, shownKey } from "./valueDomain"
import {
  forEachWidePatchValue,
  isWide,
  noteHolder,
  noteHolderCopy,
  plainOf,
  sealWide,
  WIDE_FROM,
  wideDraftOf,
  wideDraftOver,
} from "./wideObject"

/** A deterministic op failure: every client fails the same op the same way. */
export class OpError extends Error {}

function opFailure(message: string): never {
  throw new OpError(message)
}

export type AppliedOps<State> = {
  state: State
  /** What actually changed, in order. Applied to the input state they give `state`. */
  resolvedOps: StateSyncLogResolvedOp[]
  /** Applied to `state` they give the input state back. */
  inverseOps: StateSyncLogResolvedOp[]
}

/**
 * An object to write on that starts as `value`. An object of very many keys is one the engine
 * keeps as a dictionary, and copies with a spread at half the speed of a loop over its keys:
 * with `wide`, it is not copied at all (see wideObject.ts).
 */
function copyOfObject(
  value: StateSyncLogJSONRecord,
  freeze: boolean,
  wide: boolean
): StateSyncLogJSONRecord {
  const draft = wideDraftOf(value, freeze)
  if (draft !== undefined) return draft
  const keys = Object.keys(value)
  let copy: StateSyncLogJSONRecord
  if (keys.length < WIDE_FROM) {
    copy = { ...value }
  } else if (wide) {
    return wideDraftOver(value, keys, freeze)
  } else {
    copy = {}
    for (let i = 0; i < keys.length; i++) copy[keys[i]] = value[keys[i]]
  }
  noteCopy(copy, value)
  return copy
}

const taken = <T extends StateSyncLogJSONValue>(value: T): T => plainOf(value, true)

function takenAll(values: StateSyncLogJSONValue[]): StateSyncLogJSONValue[] {
  let plain: StateSyncLogJSONValue[] | undefined
  for (let i = 0; i < values.length; i++) {
    const value = taken(values[i])
    if (value !== values[i]) (plain ??= copyArray(values))[i] = value
  }
  return plain ?? values
}

function setSlot(
  container: StateSyncLogJSONObject,
  key: string | number,
  value: StateSyncLogJSONValue
): void {
  if (Array.isArray(container)) container[key as number] = value
  else container[key as string] = value
}

function readSlot(container: StateSyncLogJSONObject, key: string | number): StateSyncLogJSONValue {
  return Array.isArray(container) ? container[key as number] : container[key as string]
}

/** Validates an array index or object string key for a container mutation. */
function checkTargetKey(
  container: StateSyncLogJSONObject,
  key: unknown,
  opName: string,
  allowAppend: boolean
): { key: string | number; exists: boolean } {
  if (Array.isArray(container)) {
    const limit = allowAppend ? container.length : container.length - 1
    if (!isIndex(key) || key > limit) opFailure(`${opName} index ${String(key)} out of bounds`)
    return { key, exists: key < container.length }
  }
  if (typeof key !== "string") opFailure(`${opName} on an object requires a string key`)
  if (!isValidKey(key)) opFailure(`"${shownKey(key)}" is not a valid key`)
  return { key, exists: Object.hasOwn(container, key) }
}

/** Copy-on-write execution state for one transaction's op list. */
class ApplySession<State extends object> {
  private root: StateSyncLogJSONObject
  private readonly owned = new Set<object>()
  private readonly resolvedOps: StateSyncLogResolvedOp[] = []
  // collected in application order, reversed at the end
  private readonly inverseOps: StateSyncLogResolvedOp[] = []
  /**
   * The positions of the items found by key so far: list, then key field, then key value. A
   * position stays right while the list is not written, which happens only to a list made here
   * (one that comes from elsewhere is copied first, and the copy is another list), and only in
   * `writable`, which forgets what it could change.
   */
  private readonly found = new Map<
    StateSyncLogJSONValue[],
    Map<string, Map<string | number, number>>
  >()

  constructor(
    private readonly base: State,
    private readonly freeze: boolean,
    private readonly wide: boolean
  ) {
    this.root = base as unknown as StateSyncLogJSONObject
  }

  run(ops: readonly StateSyncLogOp[]): AppliedOps<State> {
    for (const op of ops) this.applyOne(op)
    if (this.resolvedOps.length === 0) {
      return { state: this.base, resolvedOps: this.resolvedOps, inverseOps: this.inverseOps }
    }
    // only what this call made: the rest of the state is frozen already
    for (const copy of this.owned) {
      if (!sealWide(copy) && this.freeze) Object.freeze(copy)
    }
    if (this.freeze) {
      for (const op of this.resolvedOps) {
        if (op.kind === "set") deepFreeze(op.value)
        else if (op.kind === "splice") deepFreeze(op.inserts)
      }
    }
    return {
      state: this.root as unknown as State,
      resolvedOps: this.resolvedOps,
      inverseOps: this.inverseOps.reverse(),
    }
  }

  private own<T extends StateSyncLogJSONObject>(value: T): T {
    if (this.owned.has(value)) return value
    let clone: T
    if (Array.isArray(value)) {
      clone = copyArray(value) as T
      // hashed from the leaf groups of the one it copies (an object is noted where it is copied)
      noteCopy(clone, value)
    } else {
      clone = copyOfObject(value, this.freeze, this.wide) as T
    }
    noteHolderCopy(clone, value)
    this.owned.add(clone)
    return clone
  }

  /**
   * For a value of the state that goes into the ops as it is now: an op after this one that
   * writes on it copies it first, although it is a copy made here.
   */
  private release(value: StateSyncLogJSONValue): void {
    if (value === null || typeof value !== "object") return
    // a wide object goes into the ops as a plain one, but what it holds goes as it is
    if (isWide(value)) {
      if (!this.owned.has(value)) return
      forEachWidePatchValue(value, (child) => this.release(child))
      return
    }
    if (!this.owned.delete(value)) return
    for (const child of Array.isArray(value) ? value : Object.values(value)) this.release(child)
  }

  /**
   * The container at `path`, cloned along the way so it can be mutated.
   *
   * @param key The key that will be written, when the container is an object.
   */
  private writable(path: StateSyncLogPath, key?: unknown): StateSyncLogJSONObject {
    this.root = this.own(this.root)
    let current = this.root
    let parent: StateSyncLogJSONObject | null = null
    /** How far down the path the deepest wide object is. */
    let deepest = -1
    for (let i = 0; i < path.length; i++) {
      const segment = path[i]
      const child = childOf(current, segment)
      if (child === null || typeof child !== "object") {
        opFailure(`cannot traverse a primitive at path segment ${String(segment)}`)
      }
      const ownedChild = this.own(child)
      setSlot(current, segment, ownedChild)
      if (isWide(ownedChild)) deepest = i
      parent = current
      current = ownedChild
    }
    this.forgetFound(current, parent, key)
    // the containers above a wide object are told that they hold one
    let holder = this.root
    for (let i = 0; i <= deepest; i++) {
      noteHolder(holder)
      holder = readSlot(holder, path[i]) as StateSyncLogJSONObject
    }
    return current
  }

  /** The same container, as it is: for an op that may turn out to change nothing. */
  private containerAt(path: StateSyncLogPath): StateSyncLogJSONObject {
    let current = this.root
    for (const segment of path) {
      const child = childOf(current, segment)
      if (child === null || typeof child !== "object") {
        opFailure(`cannot traverse a primitive at path segment ${String(segment)}`)
      }
      current = child
    }
    return current
  }

  private readable(path: StateSyncLogPath): StateSyncLogJSONValue {
    let current: StateSyncLogJSONValue = this.root
    for (const segment of path) current = childOf(current, segment)
    return current
  }

  /**
   * Forgets the positions that writing `key` of `target` (or anything of it, for a list) may
   * change: those in `target` if it is a list, since what it holds or where may change; and
   * those in `holder`, the list `target` is an item of, found by that key field (by any field
   * if `target` is itself a list, as its `"0"` or `"length"` may change). Below an item nothing
   * a key compares with can change: the item's own properties stay objects there.
   */
  private forgetFound(
    target: StateSyncLogJSONObject,
    holder: StateSyncLogJSONObject | null,
    key: unknown
  ): void {
    const found = this.found
    if (found.size === 0) return
    if (Array.isArray(target)) found.delete(target)
    if (!Array.isArray(holder)) return
    if (Array.isArray(target) || typeof key !== "string") found.delete(holder)
    else found.get(holder)?.delete(key)
  }

  /** The position of an item given by key, in the list as the ops before this one left it. */
  private indexOf(container: StateSyncLogJSONValue, itemKey: StateSyncLogItemKey): number {
    if (!Array.isArray(container)) opFailure("an item key requires an array container")
    const field = itemKeyField(itemKey)
    const key = itemKey[field]
    const byField = this.found.get(container)
    let index = byField?.get(field)?.get(key)
    if (index !== undefined) {
      // for the tests: what is remembered has to be what looking for it gives
      if (isKeyReferenceCheckOn() && indexOfItemKey(container, itemKey) !== index) {
        keyReferenceMismatch(`${JSON.stringify(itemKey)} was remembered at ${index}`)
      }
      return index
    }
    index = indexOfItemKey(container, itemKey)
    if (index === -1) opFailure(`there is no item with ${JSON.stringify(itemKey)}`)
    const fields = byField ?? new Map<string, Map<string | number, number>>()
    if (byField === undefined) this.found.set(container, fields)
    let byKey = fields.get(field)
    if (byKey === undefined) {
      byKey = new Map()
      fields.set(field, byKey)
    }
    byKey.set(key, index)
    return index
  }

  /** The same path with positions only. */
  private resolve(path: StateSyncLogOpPath): StateSyncLogPath {
    if (!path.some(isItemKey)) return path as StateSyncLogPath
    const resolved: (string | number)[] = []
    let current: StateSyncLogJSONValue = this.root
    for (const segment of path) {
      const key = typeof segment === "object" ? this.indexOf(current, segment) : segment
      resolved.push(key)
      current = childOf(current, key)
    }
    return resolved
  }

  private spliceStart(container: StateSyncLogJSONValue[], index: StateSyncLogSpliceIndex): number {
    if (index === "end") return container.length
    if (typeof index === "number") return Math.min(index, container.length)
    return isItemKey(index)
      ? this.indexOf(container, index)
      : this.indexOf(container, index.after) + 1
  }

  /**
   * @param moved The item of a `move`, as it goes into the ops: it is taken once, so that the
   * splice that takes it out and the one that puts it back hold the same value. (Taken twice,
   * an item that holds a wide object would be two plain copies.)
   */
  private splice(
    path: StateSyncLogPath,
    container: StateSyncLogJSONValue[],
    index: number,
    deleteCount: number,
    inserts: StateSyncLogJSONValue[],
    moved?: StateSyncLogJSONValue[]
  ): void {
    const removed = spliceArray(container, index, deleteCount, inserts)
    if (removed.length === 0 && inserts.length === 0) return
    const out = moved && removed.length > 0 ? moved : takenAll(removed)
    const put = moved && inserts.length > 0 ? moved : takenAll(inserts)
    this.resolvedOps.push({
      kind: "splice",
      path,
      index,
      deleteCount: removed.length,
      inserts: put,
      removed: out,
    })
    this.inverseOps.push({
      kind: "splice",
      path,
      index,
      deleteCount: inserts.length,
      inserts: out,
      removed: put,
    })
  }

  /**
   * Puts the items of the list at `path` in `order` (`order[i]` is where the one that goes at
   * `i` is now), as one splice of the whole list.
   */
  private reorder(
    path: StateSyncLogPath,
    found: readonly StateSyncLogJSONValue[],
    order: readonly number[]
  ): void {
    if (order.every((from, i) => found[from] === found[i])) return
    const container = this.writable(path) as StateSyncLogJSONValue[]
    const items = copyArray(container)
    for (const item of items) this.release(item)
    const before = items.map(taken)
    const after = order.map((from) => before[from])
    for (let i = 0; i < order.length; i++) container[i] = items[order[i]]
    const count = order.length
    this.resolvedOps.push({
      kind: "splice",
      path,
      index: 0,
      deleteCount: count,
      inserts: after,
      removed: before,
    })
    this.inverseOps.push({
      kind: "splice",
      path,
      index: 0,
      deleteCount: count,
      inserts: before,
      removed: after,
    })
  }

  private applyOne(op: StateSyncLogOp): void {
    if (!isPath(op?.path)) opFailure("invalid path")
    const path = this.resolve(op.path)

    switch (op.kind) {
      case "set":
        this.applySet(path, op.key, op.value)
        break
      case "delete":
        this.applyDelete(path, op.key)
        break
      case "splice":
        this.applySplice(path, op.index, op.deleteCount, op.inserts)
        break
      case "addToSet":
        this.applyAddToSet(path, op.value)
        break
      case "deleteFromSet":
        this.applyDeleteFromSet(path, op.value)
        break
      case "expect":
        if (!isValidValue(op.value, roomIn(path) + 1)) opFailure("expect requires a value")
        if (!deepEqual(this.readable(path), op.value)) opFailure("expect failed")
        break
      case "expectMissing":
        this.applyExpectKey(path, op.key, false)
        break
      case "expectPresent":
        this.applyExpectKey(path, op.key, true)
        break
      case "move":
        this.applyMove(path, op.from, op.to)
        break
      case "setIf":
        this.applySetIf(path, op.key, op.if, op.value)
        break
      case "add":
        this.applyAdd(path, op.key, op.by)
        break
      case "sort":
        this.applySort(path, op.by)
        break
      case "reverse":
        this.applyReverse(path)
        break
      case "text":
        this.applyText(path, op.key, op.edits, op.guard)
        break
      default:
        opFailure(`unknown operation kind: ${String((op as { kind: unknown }).kind)}`)
    }
  }

  private applySet(path: StateSyncLogPath, rawKey: unknown, value: StateSyncLogJSONValue): void {
    if (!isValidValue(value, roomIn(path))) opFailure("set requires a value")
    const container = this.writable(path, rawKey)
    const { key, exists } = checkTargetKey(container, rawKey, "set", true)
    if (Array.isArray(container) && key === container.length) {
      this.splice(path, container, key, 0, [value])
      return
    }
    const previous = readSlot(container, key)
    setSlot(container, key, value)
    this.resolvedOps.push({ kind: "set", path, key, value })
    this.inverseOps.push(
      exists
        ? { kind: "set", path, key, value: taken(previous) }
        : { kind: "delete", path, key: key as string }
    )
  }

  private applyDelete(path: StateSyncLogPath, key: unknown): void {
    // what changes nothing clones nothing: the subtree keeps its identity
    const found = this.containerAt(path)
    if (Array.isArray(found)) opFailure("delete requires an object container")
    if (typeof key !== "string") opFailure("delete requires a string key")
    if (!isValidKey(key)) opFailure(`"${shownKey(key)}" is not a valid key`)
    if (!Object.hasOwn(found, key)) return
    const container = this.writable(path, key) as StateSyncLogJSONRecord
    const previous = container[key]
    delete container[key]
    this.resolvedOps.push({ kind: "delete", path, key })
    this.inverseOps.push({ kind: "set", path, key, value: taken(previous) })
  }

  private applySplice(
    path: StateSyncLogPath,
    index: StateSyncLogSpliceIndex,
    deleteCount: number,
    inserts: StateSyncLogJSONValue[]
  ): void {
    const found = this.containerAt(path)
    if (!Array.isArray(found)) opFailure("splice requires an array container")
    if (!isSpliceIndex(index) || !isIndex(deleteCount) || !isValueArray(inserts, roomIn(path))) {
      opFailure("invalid splice")
    }
    const start = this.spliceStart(found, index)
    if (inserts.length === 0 && (deleteCount === 0 || start >= found.length)) return
    this.splice(path, this.writable(path) as StateSyncLogJSONValue[], start, deleteCount, inserts)
  }

  /** `expectMissing` (`present` false) or `expectPresent` (true). */
  private applyExpectKey(path: StateSyncLogPath, key: unknown, present: boolean): void {
    const kind = present ? "expectPresent" : "expectMissing"
    const found = this.containerAt(path)
    let has: boolean
    if (Array.isArray(found)) {
      if (!isItemKey(key)) opFailure(`${kind} on a list requires an item key`)
      has = indexOfItemKey(found, key) !== -1
    } else {
      if (typeof key !== "string") opFailure(`${kind} on an object requires a string key`)
      if (!isValidKey(key)) opFailure(`"${shownKey(key)}" is not a valid key`)
      has = Object.hasOwn(found, key)
    }
    if (has !== present) opFailure(`${kind} failed`)
  }

  private applyAddToSet(path: StateSyncLogPath, value: StateSyncLogJSONValue): void {
    if (!isValidValue(value, roomIn(path))) opFailure("addToSet requires a value")
    const found = this.containerAt(path)
    if (!Array.isArray(found)) opFailure("addToSet requires an array container")
    if (!found.some((item) => deepEqual(item, value))) {
      this.splice(path, this.writable(path) as StateSyncLogJSONValue[], found.length, 0, [value])
    }
  }

  private applyDeleteFromSet(path: StateSyncLogPath, value: StateSyncLogJSONValue): void {
    if (!isValidValue(value, roomIn(path))) opFailure("deleteFromSet requires a value")
    const found = this.containerAt(path)
    if (!Array.isArray(found)) opFailure("deleteFromSet requires an array container")
    if (!found.some((item) => deepEqual(item, value))) return
    const container = this.writable(path) as StateSyncLogJSONValue[]
    for (let i = container.length - 1; i >= 0; i--) {
      if (deepEqual(container[i], value)) this.splice(path, container, i, 1, [])
    }
  }

  private applyMove(
    path: StateSyncLogPath,
    rawFrom: number | StateSyncLogItemKey,
    rawTo: StateSyncLogSpliceIndex
  ): void {
    const found = this.containerAt(path)
    if (!Array.isArray(found)) opFailure("move requires an array container")
    if (!(isIndex(rawFrom) || isItemKey(rawFrom)) || !isSpliceIndex(rawTo))
      opFailure("invalid move")
    const from = typeof rawFrom === "number" ? rawFrom : this.indexOf(found, rawFrom)
    if (from >= found.length) opFailure(`move index ${from} out of bounds`)
    // `to` is a place in the list without the item: worked out here without taking it out
    const last = found.length - 1
    let to: number
    if (rawTo === "end") {
      to = last
    } else if (typeof rawTo === "number") {
      to = Math.min(rawTo, last)
    } else {
      const anchor = this.indexOf(found, isItemKey(rawTo) ? rawTo : rawTo.after)
      // next to itself: it is there already
      if (anchor === from) return
      const place = isItemKey(rawTo) ? anchor : anchor + 1
      to = place > from ? place - 1 : place
    }
    if (to === from) return
    const container = this.writable(path) as StateSyncLogJSONValue[]
    const item = container[from]
    this.release(item)
    const moved = [taken(item)]
    this.splice(path, container, from, 1, [], moved)
    this.splice(path, container, to, 0, [item], moved)
  }

  private applySetIf(
    path: StateSyncLogPath,
    rawKey: unknown,
    condition: StateSyncLogOp & { kind: "setIf" } extends { if: infer C } ? C : never,
    value: StateSyncLogJSONValue
  ): void {
    if (!isValidValue(value, roomIn(path))) opFailure("setIf requires a value")
    const comparison = comparisonOf(condition)
    if (condition !== "missing" && condition !== "present") {
      const ordered = comparison !== null && comparison.is !== "==" && comparison.is !== "!="
      if (
        comparison === null ||
        !isValidValue(comparison.than, roomIn(path)) ||
        (ordered && typeof comparison.than !== "number" && typeof comparison.than !== "string")
      ) {
        opFailure("invalid setIf condition")
      }
    }
    const found = this.containerAt(path)
    const { key, exists } = checkTargetKey(found, rawKey, "setIf", false)
    const previous = readSlot(found, key)
    if (!meetsCondition(condition, exists, previous)) return
    setSlot(this.writable(path, key), key, value)
    this.resolvedOps.push({ kind: "set", path, key, value })
    this.inverseOps.push(
      exists
        ? { kind: "set", path, key, value: taken(previous) }
        : { kind: "delete", path, key: key as string }
    )
  }

  private applyAdd(path: StateSyncLogPath, rawKey: unknown, by: unknown): void {
    if (typeof by !== "number" || !isValidValue(by, 1)) opFailure("add requires a number")
    const found = this.containerAt(path)
    const key = existingKey(found, rawKey, "add")
    const previous = readSlot(found, key)
    if (typeof previous !== "number") opFailure("add requires a number to add to")
    const value = previous + by
    if (!isValidValue(value, 1)) opFailure("add gives a number that cannot be kept")
    if (value === previous) return
    setSlot(this.writable(path, key), key, value)
    this.resolvedOps.push({ kind: "set", path, key, value })
    this.inverseOps.push({ kind: "set", path, key, value: previous })
  }

  private applyText(path: StateSyncLogPath, rawKey: unknown, edits: unknown, guard: unknown): void {
    if (!Array.isArray(edits) || typeof guard !== "string") opFailure("invalid text")
    const found = this.containerAt(path)
    const key = existingKey(found, rawKey, "text")
    const previous = readSlot(found, key)
    if (typeof previous !== "string") opFailure("text requires a string")
    // the string the edits were made on, or another one: then they would land elsewhere
    if (textGuard(previous) !== guard) opFailure("text was made on another string")
    const value = editedText(previous, edits, opFailure)
    if (value === previous) return
    setSlot(this.writable(path, key), key, value)
    this.resolvedOps.push({ kind: "set", path, key, value })
    this.inverseOps.push({ kind: "set", path, key, value: previous })
  }

  private applySort(path: StateSyncLogPath, by: unknown): void {
    const found = this.containerAt(path)
    if (!Array.isArray(found)) opFailure("sort requires an array container")
    if (!isSortKeys(by)) opFailure("invalid sort")
    const order = sortedOrder(found, by)
    if (order !== null) this.reorder(path, found, order)
  }

  private applyReverse(path: StateSyncLogPath): void {
    const found = this.containerAt(path)
    if (!Array.isArray(found)) opFailure("reverse requires an array container")
    this.reorder(
      path,
      found,
      found.map((_, i) => found.length - 1 - i)
    )
  }
}

/**
 * Applies ops with copy-on-write: the input is never mutated and whatever the ops do not touch
 * keeps its identity in the result. Throws `OpError` if an op cannot be applied.
 */
export function applyOpsCopyOnWrite<State extends object>(
  base: State,
  ops: readonly StateSyncLogOp[],
  /** Freeze what is new in the result: the copies made here and the values the ops put in. */
  freeze = false,
  /**
   * An object of very many keys that is written becomes a wide object in the result, which
   * reads as the plain object and is not copied by the next call. For a caller that gives what
   * it gets to `plainOf` before it lets it out.
   */
  wide = false
): AppliedOps<State> {
  return new ApplySession(base, freeze, wide).run(ops)
}

/** What `applyOpsCopyOnWrite` leaves, or null if an op cannot be applied (an `OpError`). */
export function tryApplyOps<State extends object>(
  base: State,
  ops: readonly StateSyncLogOp[]
): State | null {
  try {
    return applyOpsCopyOnWrite(base, ops).state
  } catch (error) {
    if (error instanceof OpError) return null
    throw error
  }
}

/**
 * Applies ops to a state and returns the new state. The input is not mutated, and what the ops
 * do not touch keeps its identity.
 */
export function applyOps<State extends object>(
  state: State,
  ops: readonly StateSyncLogOp[]
): State {
  try {
    return applyOpsCopyOnWrite(state, ops).state
  } catch (error) {
    if (error instanceof OpError) throw new StateSyncLogError("opError", error.message)
    throw error
  }
}

function childOf(
  container: StateSyncLogJSONValue,
  segment: string | number
): StateSyncLogJSONValue {
  if (Array.isArray(container)) {
    if (!isIndex(segment) || segment >= container.length) {
      opFailure(`index ${String(segment)} out of bounds`)
    }
    return container[segment]
  }
  if (container === null || typeof container !== "object") {
    opFailure(`cannot traverse a primitive at path segment ${String(segment)}`)
  }
  if (typeof segment !== "string" || !Object.hasOwn(container, segment)) {
    opFailure(`property "${String(segment)}" does not exist`)
  }
  return container[segment]
}

/** The key of a property, or the index of an item, that the container has. */
function existingKey(
  container: StateSyncLogJSONObject,
  rawKey: unknown,
  opName: string
): string | number {
  if (Array.isArray(container)) {
    if (!isIndex(rawKey) || rawKey >= container.length) {
      opFailure(`${opName} index ${String(rawKey)} out of bounds`)
    }
    return rawKey
  }
  if (typeof rawKey === "string" && Object.hasOwn(container, rawKey)) return rawKey
  opFailure(`property "${String(rawKey)}" does not exist`)
}

function isIndex(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0
}

function isPath(value: unknown): value is StateSyncLogOpPath {
  return (
    Array.isArray(value) &&
    value.every((segment) =>
      typeof segment === "string" ? isValidKey(segment) : isIndex(segment) || isItemKey(segment)
    )
  )
}

function isSpliceIndex(value: unknown): value is StateSyncLogSpliceIndex {
  if (value === "end" || isIndex(value) || isItemKey(value)) return true
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const keys = Object.keys(value)
  return keys.length === 1 && keys[0] === "after" && isItemKey((value as { after: unknown }).after)
}

// Ops read from the log were written by other clients, maybe by another program, and a migration
// writes its own: an operand that is missing or out of the value domain must fail the op the
// same way everywhere, not put in the state something a head cannot hold.
function isValueArray(value: unknown, room: number): value is StateSyncLogJSONValue[] {
  return Array.isArray(value) && value.every((item) => isValidValue(item, room))
}
