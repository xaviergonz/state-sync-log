import type { StateSyncLogJSONValue } from "../contracts/json"
import { applyOpsCopyOnWrite, tryApplyOps } from "../ops/applyOps"
import {
  hasItemKey,
  indexOfItemKey,
  isGuardOp,
  isItemKey,
  itemKeyField,
  type StateSyncLogItemKey,
  type StateSyncLogOp,
  type StateSyncLogOpPath,
  type StateSyncLogResolvedOp,
  type StateSyncLogSpliceIndex,
} from "../ops/ops"
import { textDiff, textGuard } from "../ops/text"
import { deepEqual } from "../utils/deep"

// What undoes a tx is worked out from facts, not kept as ops: the state the tx was applied on
// and its ops, which give every value it found and left, the keys of the items it touched and
// of their neighbours. The facts change while the tx is pending (it is placed on a new base each
// time the log moves) and for the last time when the log decides it. Then they are reduced to
// a plan (`planUndo`) that keeps only what the undo needs, not the states.

/** A tx as it was applied: on `before` (plain JSON), with `ops`. */
export type TxFacts = { readonly before: object; readonly ops: readonly StateSyncLogOp[] }

/**
 * What undoes a tx, for one mode (see `undoOpsOf`): what undoes each of its ops, in order, or
 * null if its ops do not apply on its facts (it undoes nothing).
 */
export type UndoPlan = readonly Undo[] | null

/**
 * What undoes one op: its ops, or null if it can never be undone (a conflict), or what the
 * state the undo is for decides (where items go back by key, whether a moved item is still
 * where it was moved).
 */
type Undo = StateSyncLogOp[] | null | KeyedSpliceUndo | KeyedMoveUndo | KeyChangeUndo | AddUndo

/**
 * Whether a plan undoes something: the tx applied where it was placed and one of its ops changed
 * something there (a set of the value that was there already, or a `setIf` that did not hold,
 * plans nothing).
 */
export function planHasEffect(plan: UndoPlan): boolean {
  return plan?.some((undo) => !Array.isArray(undo) || undo.length > 0) ?? false
}

/**
 * What undoes `tx` in one mode. `strict` for a tx that is still pending, whose undo may be sent
 * after another session's edit that the facts do not know of yet: it expects values also where
 * an op would merge (`add`, a keyed `move`). Otherwise for one the log has decided, whose undo
 * is worked out for the state it is for (`undoOpsOf` with `now`).
 */
export function planUndo(tx: TxFacts, strict: boolean): UndoPlan {
  const steps = stepsOf(tx)
  return steps === null ? null : steps.map((step) => planOne(step, strict))
}

/**
 * The ops that undo the txs of `plans` (applied in that order), in one tx: for each op, from
 * the last one back, `expect` guards that what it left is still there and the ops that put back
 * what it found.
 *
 * `now` is the state the undo is for, given with plans that are not strict: what a guard cannot
 * say as an op is checked on it (that an item moved by key is still where the move left it),
 * and an item goes back next to whichever of its old neighbours it still has. Each check is made
 * on `now` as the ops before it in the undo leave it. Null if such a check fails, or an op can
 * never be undone.
 */
export function undoOpsOf(plans: readonly UndoPlan[], now?: object): StateSyncLogOp[] | null {
  const out: StateSyncLogOp[] = []
  // `now` as the ops of `out` up to `applied` leave it: brought up to date only when a check needs it
  let state = now
  let applied = 0
  for (let t = plans.length - 1; t >= 0; t--) {
    const plan = plans[t]
    if (plan === null) continue
    for (let i = plan.length - 1; i >= 0; i--) {
      const undo = plan[i]
      if (state !== undefined && !Array.isArray(undo) && undo !== null && applied < out.length) {
        const left = tryApplyOps(state, out.slice(applied))
        // what undoes the later ops does not apply now
        if (left === null) return null
        state = left
        applied = out.length
      }
      const ops = opsOf(undo, state)
      if (ops === null) return null
      out.push(...ops)
    }
  }
  return withoutRedundantGuards(out)
}

/**
 * Drops each `expect` that an earlier one already proves: the value the earlier one expects,
 * with the ops between them applied, has at the later one's path what it expects. What is not
 * certain (an op on a container of the earlier path, or at another position or item key of a
 * list on it) forgets the proof, and the next `expect` is kept.
 */
function withoutRedundantGuards(ops: StateSyncLogOp[]): StateSyncLogOp[] {
  const out: StateSyncLogOp[] = []
  let known: Known | null = null
  for (const op of ops) {
    if (op.kind === "expect") {
      if (known !== null && proves(known, op)) continue
      out.push(op)
      known = { path: op.path, value: op.value, ops: [] }
      continue
    }
    out.push(op)
    if (known !== null && !isGuardOp(op)) known = follow(known, op)
  }
  return out
}

/**
 * What the last kept `expect` expects at its path, and the ops after it that change it there
 * (at paths from it), applied only when an `expect` under it needs them.
 */
type Known = { path: Path; value: Value; ops: StateSyncLogOp[] }

/** What is known after `op`, or null if it is not certain. */
function follow(known: Known, op: StateSyncLogOp): Known | null {
  const { path } = known
  const common = Math.min(path.length, op.path.length)
  for (let i = 0; i < common; i++) {
    const a = path[i]
    const b = op.path[i]
    if (sameSegment(a, b)) continue
    // another property of the same object: what is known is not touched
    return typeof a === "string" && typeof b === "string" ? known : null
  }
  // an op on a container of the known path (or on a property of one) is not followed, nor one
  // that changes the key its item is named by: the path names another item then
  if (op.path.length < path.length) return null
  if (op.path.length === path.length && "key" in op && typeof op.key !== "object") {
    if (namesItem(path, op.key)) return null
  }
  const { value } = known
  if (value === null || typeof value !== "object") return null
  known.ops.push({ ...op, path: op.path.slice(path.length) } as StateSyncLogOp)
  return known
}

/** Whether what is known has at the path of `expect` what it expects. */
function proves(known: Known, expect: Extract<StateSyncLogOp, { kind: "expect" }>): boolean {
  if (!startsWith(expect.path, known.path)) return false
  if (known.ops.length > 0) {
    const value = tryApplyOps(known.value as object, known.ops)
    if (value === null) return false
    // kept applied: the next proof starts from here
    known.value = value as Value
    known.ops = []
  }
  const at = valueAt(known.value as object, expect.path.slice(known.path.length))
  return at !== MISSING && deepEqual(at, expect.value)
}

function sameSegment(a: Path[number], b: Path[number]): boolean {
  if (a === b) return true
  if (!isItemKey(a) || !isItemKey(b)) return false
  const field = itemKeyField(a)
  return itemKeyField(b) === field && a[field] === b[field]
}

function startsWith(path: Path, prefix: Path): boolean {
  if (path.length < prefix.length) return false
  for (let i = 0; i < prefix.length; i++) if (!sameSegment(path[i], prefix[i])) return false
  return true
}

/**
 * What a tx made itself depend on: its `expect`, `expectMissing` and `expectPresent` ops before
 * its first op that writes, in order. Those after it may expect what it wrote.
 */
export function ownExpectsOf(ops: readonly StateSyncLogOp[]): StateSyncLogOp[] {
  const out: StateSyncLogOp[] = []
  for (const op of ops) {
    if (!isGuardOp(op)) break
    out.push(op)
  }
  return out
}

function opsOf(undo: Undo, now: object | undefined): StateSyncLogOp[] | null {
  if (undo === null || Array.isArray(undo)) return undo
  switch (undo.kind) {
    case "keyedSplice":
      return keyedSpliceOps(undo, now)
    case "keyedMove":
      return keyedMoveOps(undo, now)
    case "keyChange":
      return keyChangeOps(undo, now)
    case "add":
      return addOps(undo, now)
  }
}

/** One op of a tx, with the state it was applied on and the one it left. */
type Step = {
  op: StateSyncLogOp
  before: object
  after: object
  resolvedOps: readonly StateSyncLogResolvedOp[]
  inverseOps: readonly StateSyncLogResolvedOp[]
}

function stepsOf({ before, ops }: TxFacts): Step[] | null {
  const steps: Step[] = []
  let state = before
  try {
    for (const op of ops) {
      const applied = applyOpsCopyOnWrite(state, [op])
      steps.push({ op, before: state, after: applied.state, ...applied })
      state = applied.state
    }
  } catch {
    return null
  }
  return steps
}

type Path = StateSyncLogOpPath
type Value = StateSyncLogJSONValue

const MISSING = Symbol("missing")

/** The value at `path`, with item keys looked for: MISSING if there is none. */
function valueAt(state: object, path: Path): Value | typeof MISSING {
  let current: Value = state as Value
  for (const segment of path) {
    if (Array.isArray(current)) {
      const index = typeof segment === "number" ? segment : -1
      const at = isItemKey(segment) ? indexOfItemKey(current, segment) : index
      if (at < 0 || at >= current.length) return MISSING
      current = current[at]
    } else if (current !== null && typeof current === "object" && typeof segment === "string") {
      if (!Object.hasOwn(current, segment)) return MISSING
      current = current[segment]
    } else {
      return MISSING
    }
  }
  return current
}

function expectAt(state: object, path: Path): StateSyncLogOp[] {
  const value = valueAt(state, path)
  return value === MISSING ? [] : [{ kind: "expect", path, value }]
}

/**
 * An op whose path goes through a position: the item that is there must still be the one it
 * left, or the undo would land on another one.
 */
function positionGuard(path: Path, after: object): StateSyncLogOp[] {
  const at = path.findIndex((segment) => typeof segment === "number")
  return at === -1 ? [] : expectAt(after, path.slice(0, at + 1))
}

/** The key of an item by `field`, if it has one. */
function keyOf(item: Value | undefined, field: string): string | number | undefined {
  if (item === undefined) return undefined
  if (field === "") return typeof item === "string" || typeof item === "number" ? item : undefined
  if (item === null || typeof item !== "object" || Array.isArray(item)) return undefined
  const key = item[field]
  return (typeof key === "string" || typeof key === "number") && hasItemKey(item, field, key)
    ? key
    : undefined
}

function itemKey(field: string, key: string | number): StateSyncLogItemKey {
  return { [field]: key }
}

/** The field of the item keys of a splice: the one it says, or that of its index. */
function keyFieldOf(op: Extract<StateSyncLogOp, { kind: "splice" }>): string | undefined {
  if (typeof op.keyField === "string") return op.keyField
  const { index } = op
  if (isItemKey(index)) return itemKeyField(index)
  if (typeof index === "object" && isItemKey(index.after)) return itemKeyField(index.after)
  return undefined
}

/** Whether `key` of the object at `path` is the field its item is named by in its list. */
function namesItem(path: Path, key: string | number): boolean {
  const last = path.at(-1)
  return last !== undefined && isItemKey(last) && itemKeyField(last) === key
}

/**
 * What puts back the value at `key`, as long as the position (if any) and the value are still
 * the ones it left.
 */
function restoreAt(
  before: object,
  after: object,
  path: Path,
  key: string | number
): StateSyncLogOp[] {
  const slot = [...path, key]
  return [...positionGuard(slot, after), ...expectAt(after, slot), ...setBack(before, path, key)]
}

/** The path of the value at `key`, and that value before the op and after it. */
function slotOf(
  step: Step,
  path: Path,
  key: string | number
): { slot: Path; was: Value | typeof MISSING; is: Value | typeof MISSING } {
  const slot = [...path, key]
  return { slot, was: valueAt(step.before, slot), is: valueAt(step.after, slot) }
}

function planOne(step: Step, strict: boolean): Undo {
  const { op, before, after, resolvedOps } = step
  if (resolvedOps.length === 0) return []
  switch (op.kind) {
    case "set":
    case "setIf": {
      // first, as the path no longer names its item once its key changed; null: a key change
      // that can never be undone, not a set to undo as any other
      const keyed = undoKeyChange(step, op.path, op.key, op.value, strict)
      if (keyed !== undefined) return keyed
      // what was there is there again: it changed nothing
      const { was, is } = slotOf(step, op.path, op.key)
      if (was !== MISSING && is !== MISSING && deepEqual(was, is)) return []
      return undoSet(step, op.path, op.key)
    }
    case "delete":
      // the key of an item: another item may have it by the time it is put back
      if (namesItem(op.path, op.key)) return null
      return [
        ...positionGuard(op.path, after),
        { kind: "expectMissing", path: op.path, key: op.key },
        ...setBack(before, op.path, op.key),
      ]
    case "add":
      if (namesItem(op.path, op.key)) return null
      if (strict || Array.isArray(valueAt(before, op.path))) {
        return restoreAt(before, after, op.path, op.key)
      }
      return planAdd(step, op.path, op.key, op.by)
    case "text": {
      if (namesItem(op.path, op.key)) return null
      const { slot, was, is } = slotOf(step, op.path, op.key)
      if (typeof was !== "string" || typeof is !== "string") return []
      const edit = textDiff(is, was)
      if (edit === null) return []
      // a string key adds no position to the path
      return [
        ...positionGuard(slot, after),
        { kind: "text", path: op.path, key: op.key, edits: [edit], guard: textGuard(is) },
      ]
    }
    case "addToSet":
      // a string or a number is its own item key: the undo applies only while it is still there
      return [
        ...positionGuard(op.path, after),
        ...memberGuard("expectPresent", op.path, op.value),
        { kind: "deleteFromSet", path: op.path, value: op.value },
      ]
    case "deleteFromSet":
      return [
        ...positionGuard(op.path, after),
        ...memberGuard("expectMissing", op.path, op.value),
        { kind: "addToSet", path: op.path, value: op.value },
      ]
    case "splice":
      return planKeyedSplice(step, op) ?? undoInPlace(step, op.path)
    case "move": {
      const keyed = planKeyedMove(step, op.path, op.from, strict)
      return keyed === undefined ? undoInPlace(step, op.path) : keyed
    }
    case "sort":
    case "reverse":
      return undoInPlace(step, op.path)
    case "expect":
    case "expectMissing":
    case "expectPresent":
      return []
  }
}

/** That a set has, or has not, a string or number member. Nothing for other values. */
function memberGuard(
  kind: "expectPresent" | "expectMissing",
  path: Path,
  value: Value
): StateSyncLogOp[] {
  if (typeof value !== "string" && typeof value !== "number") return []
  return [{ kind, path, key: itemKey("", value) }]
}

/**
 * An `add` the log decided whose `add -by` would not give back the value before (the numbers
 * are not exact, see `planAdd`): while the value is still the one it left, it is set back.
 */
type AddUndo = {
  readonly kind: "add"
  readonly path: Path
  readonly key: string | number
  readonly by: number
  /** The guard of the path. */
  readonly guard: StateSyncLogOp[]
  /** The value before, and the one it left. */
  readonly was: number
  readonly is: number
}

/** `add -by`, which others' adds commute with; or an `AddUndo` where it would not be exact. */
function planAdd(step: Step, path: Path, key: string | number, by: number): Undo {
  const { was, is } = slotOf(step, path, key)
  const guard = positionGuard(path, step.after)
  if (typeof was !== "number" || typeof is !== "number" || is - by === was) {
    return [...guard, { kind: "add", path, key, by: -by }]
  }
  return { kind: "add", path, key, by, guard, was, is }
}

function addOps(undo: AddUndo, now: object | undefined): StateSyncLogOp[] {
  const { path, key, by, guard, was, is } = undo
  const slot = [...path, key]
  if (now !== undefined && valueAt(now, slot) === is) {
    return [
      ...guard,
      { kind: "expect", path: slot, value: is },
      { kind: "set", path, key, value: was },
    ]
  }
  return [...guard, { kind: "add", path, key, by: -by }]
}

/** Puts back the value `before` has at the key, or takes the key out if it had none. */
function setBack(before: object, path: Path, key: string | number): StateSyncLogOp[] {
  const was = valueAt(before, [...path, key])
  if (was === MISSING) {
    return typeof key === "string" ? [{ kind: "delete", path, key }] : []
  }
  return [{ kind: "set", path, key, value: was }]
}

/** A set of the key an item is named by, decided (see `undoKeyChange`). */
type KeyChangeUndo = {
  readonly kind: "keyChange"
  /** The list and the field: only one item may have the new key `value` now. */
  readonly list: Path
  readonly field: string
  readonly value: string | number
  /** The item by its new key, its guards but the one of the item itself, and the set back. */
  readonly renamed: Path
  readonly guards: StateSyncLogOp[]
  readonly set: StateSyncLogOp
}

/**
 * A set of the field that the path names its item by: the undo names the item by the key it has
 * now, expects the item as it is (another one with that key that the log orders first is not
 * it), and that no item has the key it goes back to. A pending one expects the item as it left
 * it; a decided one, as the state the undo is for has it, where only that item may have the key.
 * The old key may be another item's when the undo is planned: the undo applies once it is free.
 * Empty if the key is set to the one it had; null if it can never be undone (either value is no
 * key, or another item had the new one); undefined if it is not such a set.
 */
function undoKeyChange(
  step: Step,
  path: Path,
  key: string | number,
  value: Value,
  strict: boolean
): StateSyncLogOp[] | KeyChangeUndo | null | undefined {
  if (!namesItem(path, key)) return undefined
  const field = key as string
  const was = valueAt(step.before, [...path, key])
  if (was === value) return []
  if (typeof value !== "string" && typeof value !== "number") return null
  if (typeof was !== "string" && typeof was !== "number") return null
  const list = path.slice(0, -1)
  const renamed = [...list, itemKey(field, value)]
  const left = valueAt(step.after, list)
  if (!Array.isArray(left)) return null
  if (countKey(left, field, value) !== 1) return null
  const guards: StateSyncLogOp[] = [
    ...positionGuard(renamed, step.after),
    { kind: "expectMissing", path: list, key: itemKey(field, was) },
  ]
  const set: StateSyncLogOp = { kind: "set", path: renamed, key, value: was }
  if (strict) return [...guards, ...expectAt(step.after, renamed), set]
  return { kind: "keyChange", list, field, value, renamed, guards, set }
}

function keyChangeOps(undo: KeyChangeUndo, now: object | undefined): StateSyncLogOp[] | null {
  if (now === undefined) return null
  const list = listAt(now, undo.list)
  if (list === undefined || countKey(list, undo.field, undo.value) !== 1) return null
  return [...undo.guards, ...expectAt(now, undo.renamed), undo.set]
}

function undoSet(step: Step, path: Path, key: string | number): StateSyncLogOp[] {
  const { before, after } = step
  const container = valueAt(before, path)
  if (Array.isArray(container)) {
    // a set at the end of a list adds an item: it changes the list
    if (key === container.length) return undoInPlace(step, path)
    return restoreAt(before, after, path, key)
  }
  const { was, is } = slotOf(step, path, key)
  if (was === MISSING && is !== null && typeof is === "object") {
    // a new object or list: others may have edited inside it since, and taking it out takes
    // their edits with it, as taking out an item by its key does; but only while it is there,
    // so that a step is undone whole or not at all
    return [
      ...positionGuard(path, after),
      { kind: "expectPresent", path, key: key as string },
      { kind: "delete", path, key: key as string },
    ]
  }
  // the key of an object is a string: it adds no position to the path
  return restoreAt(before, after, path, key)
}

/**
 * The undo of a structural change of a list by position: the list must be the one it left, as
 * a whole, and the change is undone by position.
 */
function undoInPlace(step: Step, path: Path): StateSyncLogOp[] {
  const { after, inverseOps } = step
  const out: StateSyncLogOp[] = [...positionGuard(path, after), ...expectAt(after, path)]
  for (const inverse of inverseOps) {
    // every op of one op is at its own container: the path, resolved
    switch (inverse.kind) {
      case "splice":
        out.push({
          kind: "splice",
          path,
          index: inverse.index,
          deleteCount: inverse.deleteCount,
          inserts: inverse.inserts,
        })
        break
      case "set":
        out.push({ kind: "set", path, key: inverse.key, value: inverse.value })
        break
      case "delete":
        out.push({ kind: "delete", path, key: inverse.key })
        break
    }
  }
  return out
}

/** A splice by item key: its ops but where the items it took out go back (see `planKeyedSplice`). */
type KeyedSpliceUndo = {
  readonly kind: "keyedSplice"
  readonly path: Path
  /** The guard of the path, and the removal of what it put in, by key. */
  readonly head: StateSyncLogOp[]
  readonly reinserts: readonly {
    /** That no item has the key of one that goes back. */
    readonly expects: StateSyncLogOp[]
    readonly inserts: Value[]
    readonly around: Around
  }[]
}

/**
 * A splice by item key (its index is a key, or it says the field of the keys): the items it put
 * in go out by their keys, wherever they are now, and the ones it took out go back next to the
 * item that was before them (or after them), each one only if no item has its key. What it puts
 * back says the field, so that what undoes it goes by key too. Null if any item involved has no
 * key.
 */
function planKeyedSplice(
  step: Step,
  op: Extract<StateSyncLogOp, { kind: "splice" }>
): KeyedSpliceUndo | null {
  const { path } = op
  const field = keyFieldOf(op)
  if (field === undefined) return null
  const list = valueAt(step.before, path)
  const left = valueAt(step.after, path)
  if (!Array.isArray(list) || !Array.isArray(left)) return null
  const head: StateSyncLogOp[] = [...positionGuard(path, step.after)]
  const reinserts: KeyedSpliceUndo["reinserts"][number][] = []
  let counts: Map<string | number, number> | undefined
  const inserted = new Set<string | number>()
  for (const resolved of step.resolvedOps) {
    if (resolved.kind !== "splice") return null
    for (const item of resolved.inserts) {
      const key = keyOf(item, field)
      // taken out by key, it must be the only one with its key, or another one would go
      if (key === undefined) return null
      counts ??= keyCounts(left, field)
      if ((counts.get(key) ?? 0) > 1) return null
      inserted.add(key)
      head.push({ kind: "splice", path, index: itemKey(field, key), deleteCount: 1, inserts: [] })
    }
    if (resolved.removed.length === 0) continue
    const keys = resolved.removed.map((item) => keyOf(item, field))
    if (keys.some((key) => key === undefined)) return null
    // it goes back only while no item has its key: one it did not put in (the undo takes those
    // out first) would stop it for good
    counts ??= keyCounts(left, field)
    const taken = counts
    if (
      keys.some((key) => taken.has(key as string | number) && !inserted.has(key as string | number))
    ) {
      return null
    }
    const around = aroundOf(list, resolved.index, resolved.index + resolved.removed.length, field)
    if (around === null) return null
    const expects: StateSyncLogOp[] = keys.map((key) => ({
      kind: "expectMissing",
      path,
      key: itemKey(field, key as string | number),
    }))
    reinserts.push({ expects, inserts: resolved.removed, around })
  }
  return { kind: "keyedSplice", path, head, reinserts }
}

/** How many items of a list have that key: 0, 1, or 2 for two or more. */
function countKey(list: readonly Value[], field: string, key: string | number): number {
  let count = 0
  for (const item of list) {
    if (hasItemKey(item, field, key) && ++count === 2) break
  }
  return count
}

/** How many items of a list have each key. */
function keyCounts(list: readonly Value[], field: string): Map<string | number, number> {
  const counts = new Map<string | number, number>()
  for (const item of list) {
    const key = keyOf(item, field)
    if (key !== undefined) counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  return counts
}

function keyedSpliceOps(undo: KeyedSpliceUndo, now: object | undefined): StateSyncLogOp[] {
  const { path } = undo
  const nowList = listAt(now, path)
  const out = [...undo.head]
  for (const { expects, inserts, around } of undo.reinserts) {
    out.push(...expects, {
      kind: "splice",
      path,
      index: anchorOf(around, nowList),
      deleteCount: 0,
      inserts,
      keyField: around.field,
    })
  }
  return out
}

/** The list at `path` of `now`, if `now` is known and has one there. */
function listAt(now: object | undefined, path: Path): readonly Value[] | undefined {
  if (now === undefined) return undefined
  const list = valueAt(now, path)
  return Array.isArray(list) ? list : undefined
}

/**
 * The neighbours, by key, of the items of a list from `start` to `end`: where they go back to.
 * Null if a neighbour has no key.
 */
type Around = {
  readonly field: string
  readonly left: string | number | undefined
  readonly right: string | number | undefined
  readonly atStart: boolean
  readonly atEnd: boolean
}

function aroundOf(
  list: readonly Value[],
  start: number,
  end: number,
  field: string
): Around | null {
  const left = start > 0 ? keyOf(list[start - 1], field) : undefined
  const right = end < list.length ? keyOf(list[end], field) : undefined
  if ((start > 0 && left === undefined) || (end < list.length && right === undefined)) return null
  return { field, left, right, atStart: start === 0, atEnd: end === list.length }
}

/**
 * Where items go back to, by key: after the item that was before them, or before the one that
 * was after them, whichever `now` (the list as it is, when known) still has; at the start or at
 * the end if that is where they were. Without `now`, the item before them, if there was one.
 */
function anchorOf(around: Around, now?: readonly Value[]): StateSyncLogSpliceIndex {
  const { field, left, right } = around
  const has = (key: string | number) =>
    now === undefined || indexOfItemKey(now, itemKey(field, key)) !== -1
  if (left !== undefined && has(left)) return { after: itemKey(field, left) }
  if (right !== undefined && has(right)) return itemKey(field, right)
  if (around.atStart) return 0
  if (around.atEnd) return "end"
  // both neighbours are gone: the one before, which fails
  return { after: itemKey(field, left as string | number) }
}

/** A move by item key: its ops but where the item goes back (see `planKeyedMove`). */
type KeyedMoveUndo = {
  readonly kind: "keyedMove"
  readonly path: Path
  readonly from: StateSyncLogItemKey
  /** The guard of the path, and in strict mode the list as the move left it. */
  readonly guard: StateSyncLogOp[]
  /** The keys of the item's neighbours as the move left it. */
  readonly movedLeft: string | number | undefined
  readonly movedRight: string | number | undefined
  /** Its neighbours before the move, or null (and `inPlace`) if one has no key. */
  readonly around: Around | null
  readonly inPlace: StateSyncLogOp[] | null
}

/**
 * A move by item key goes back next to the item that was before it, or after it, whichever is
 * still there. A decided move is undone only while the item is still where it left it: after
 * its new neighbours, before them, as `now` has them; another move of it since is a conflict.
 * Undefined if it is not a move by key; null if it can never be undone.
 */
function planKeyedMove(
  step: Step,
  path: Path,
  from: number | StateSyncLogItemKey,
  strict: boolean
): KeyedMoveUndo | null | undefined {
  if (!isItemKey(from)) return undefined
  const field = itemKeyField(from)
  const list = valueAt(step.before, path)
  const moved = valueAt(step.after, path)
  if (!Array.isArray(list) || !Array.isArray(moved)) return undefined
  const at = indexOfItemKey(list, from)
  if (at === -1) return undefined
  const movedAt = indexOfItemKey(moved, from)
  // a decided move whose item is not in the list it left is never where it was moved
  if (movedAt === -1 && !strict) return null
  // its neighbours are those of the item it moved, as if it were taken out
  const around = aroundOf(list, at, at + 1, field)
  return {
    kind: "keyedMove",
    path,
    from,
    guard: [...positionGuard(path, step.after), ...(strict ? expectAt(step.after, path) : [])],
    movedLeft: movedAt > 0 ? keyOf(moved[movedAt - 1], field) : undefined,
    movedRight:
      movedAt !== -1 && movedAt < moved.length - 1 ? keyOf(moved[movedAt + 1], field) : undefined,
    around,
    inPlace: around === null ? undoInPlace(step, path) : null,
  }
}

function keyedMoveOps(undo: KeyedMoveUndo, now: object | undefined): StateSyncLogOp[] | null {
  const { path, from, around } = undo
  let nowList: readonly Value[] | undefined
  if (now !== undefined) {
    nowList = listAt(now, path)
    if (nowList === undefined || !stillWhereMoved(undo, nowList)) return null
  }
  if (around === null) return undo.inPlace
  return [...undo.guard, { kind: "move", path, from, to: anchorOf(around, nowList) }]
}

/**
 * Whether the item is, in `now`, after the item that was before it as the move left it and
 * before the one that was after it, of those that are still there: nothing moved it since.
 * Items put in between do not count.
 */
function stillWhereMoved(undo: KeyedMoveUndo, now: readonly Value[]): boolean {
  const field = itemKeyField(undo.from)
  const is = indexOfItemKey(now, undo.from)
  if (is === -1) return false
  if (undo.movedLeft !== undefined) {
    const where = indexOfItemKey(now, itemKey(field, undo.movedLeft))
    if (where !== -1 && where > is) return false
  }
  if (undo.movedRight !== undefined) {
    const where = indexOfItemKey(now, itemKey(field, undo.movedRight))
    if (where !== -1 && where < is) return false
  }
  return true
}
