import {
  type AnyModel,
  type ModelClass,
  applyDelete,
  applyMethodCall,
  applySet,
  applySnapshot,
  type DeepChange,
  DeepChangeType,
  detach,
  fromSnapshot,
  getChildrenObjects,
  getModelIdPropertyName,
  getParent,
  getRoot,
  getSnapshot,
  getSnapshotModelTypeAndId,
  isModel,
  isTreeNode,
  resolvePath,
} from "mobx-keystone"
import type {
  StateSyncLogItemKey,
  StateSyncLogJSONRecord,
  StateSyncLogJSONValue,
  StateSyncLogOp,
  StateSyncLogOpPath,
  StateSyncLogResolvedOp,
  StateSyncLogSpliceIndex,
} from "state-sync-log"

/**
 * Models taken out of the tree while a batch is applied. A tx of this client that is undone
 * and applied again in the same batch gets its models back as the same instances.
 */
export class InstancePool {
  private readonly models = new Map<string, AnyModel>()

  park(value: unknown): void {
    if (!isTreeNode(value)) return
    if (isModel(value)) this.add(value)
    for (const child of getChildrenObjects(value, { deep: true })) {
      if (isModel(child)) this.add(child)
    }
  }

  private add(model: AnyModel): void {
    if (model.$modelId !== undefined) {
      this.models.set(keyOf(model.$modelType, model.$modelId), model)
    }
  }

  get isEmpty(): boolean {
    return this.models.size === 0
  }

  /** The parked instance for that snapshot, detached, or undefined if it is still in use. */
  take(snapshot: unknown, liveRoot: object): AnyModel | undefined {
    const identity = getSnapshotModelTypeAndId(snapshot)
    if (identity?.modelId === undefined) return undefined
    const key = keyOf(identity.modelType, identity.modelId)
    const model = this.models.get(key)
    if (model === undefined || getRoot(model) === liveRoot) return undefined
    this.models.delete(key)
    if (getParent(model) !== undefined) detach(model)
    return model
  }
}

const keyOf = (modelType: string, modelId: string) => `${modelType}\n${modelId}`

export type ApplyContext = {
  root: object
  pool: InstancePool | null
  /**
   * Runs a change that the binding makes to the tree. With a key, it is one change at that
   * place; without, any number of them.
   */
  change<T>(path: readonly (string | number)[], key: string | number | undefined, run: () => T): T
  /** Called with each model created from a snapshot and that snapshot. */
  onModelCreated(model: AnyModel, snapshot: StateSyncLogJSONValue): void
}

/** Applies resolved ops to the tree. Throws if one does not fit; the tree may be left halfway. */
export function applyOpsToTree(
  ops: readonly StateSyncLogResolvedOp[],
  context: ApplyContext
): void {
  const { root, pool } = context
  for (const op of ops) {
    const resolved = resolvePath(root, op.path)
    if (!resolved.resolved || !isTreeNode(resolved.value)) throw new Error("path not found")
    const target = resolved.value as Record<PropertyKey, unknown>

    if (op.kind === "splice") {
      // the inserts as one array: as arguments, a call takes only so many
      const splice = (deleteCount: number, inserts: unknown[]) =>
        context.change(op.path, op.index, () =>
          applyMethodCall(
            target as unknown as { spliceWithArray: (...args: unknown[]) => unknown[] },
            "spliceWithArray",
            op.index,
            deleteCount,
            inserts
          )
        )
      if (pool && op.deleteCount > 0 && op.inserts.length > 0) {
        // what it takes out first: it may be what it puts back (a sort, a reverse), and a
        // model is taken from the pool only once it is out of the tree
        for (const value of splice(op.deleteCount, [])) pool.park(value)
        splice(
          0,
          op.inserts.map((value) => toNode(value, context))
        )
      } else {
        const removed = splice(
          op.deleteCount,
          op.inserts.map((value) => toNode(value, context))
        )
        for (const value of removed) pool?.park(value)
      }
    } else if (op.kind === "set") {
      const old = target[op.key]
      if (isModel(old) && sameModel(old, op.value)) {
        // changed in place: it stays the same instance
        context.change(op.path, undefined, () => applySnapshot(old, op.value as never))
      } else {
        const node = toNode(op.value, context)
        context.change(op.path, op.key, () => applySet(target, op.key as never, node as never))
        pool?.park(old)
      }
    } else {
      const old = target[op.key]
      context.change(op.path, op.key, () => {
        if (isModel(target)) applySet(target as Record<string, unknown>, op.key, undefined)
        else applyDelete(target, op.key)
      })
      pool?.park(old)
    }
  }
}

function sameModel(model: AnyModel, snapshot: unknown): boolean {
  const identity = getSnapshotModelTypeAndId(snapshot)
  return (
    identity?.modelId !== undefined &&
    identity.modelType === model.$modelType &&
    identity.modelId === model.$modelId
  )
}

/** A value of the document as what the tree stores: primitives as they are, the rest as nodes. */
function toNode(value: StateSyncLogJSONValue, context: ApplyContext): unknown {
  if (value === null || typeof value !== "object") return value
  if (Array.isArray(value)) return value.map((item) => toNode(item, context))
  if (typeof value.$modelType !== "string") return fromSnapshot(value as never)

  const parked = context.pool?.take(value, context.root)
  if (parked !== undefined) {
    context.change([], undefined, () => applySnapshot(parked, value as never))
    return parked
  }
  const model = fromSnapshot<AnyModel>(value as never)
  context.onModelCreated(model, value)
  if (context.pool?.isEmpty === false) adoptParked(model, value, context)
  return model
}

/**
 * Puts the parked instances back inside a model that had to be created: the models `snapshot`
 * names that were in the tree before this batch.
 */
function adoptParked(node: object, snapshot: StateSyncLogJSONValue, context: ApplyContext): void {
  if (snapshot === null || typeof snapshot !== "object") return
  const data = (isModel(node) ? node.$ : node) as Record<PropertyKey, unknown>
  const record = snapshot as Record<string, StateSyncLogJSONValue>
  for (const key of Object.keys(record)) {
    const childSnapshot = record[key]
    const child = data[key]
    if (!isTreeNode(child)) continue
    const parked = isModel(child) ? context.pool!.take(childSnapshot, context.root) : undefined
    if (parked === undefined) {
      adoptParked(child, childSnapshot, context)
    } else {
      context.change([], undefined, () => {
        applySnapshot(parked, childSnapshot as never)
        applySet(data, (Array.isArray(data) ? Number(key) : key) as never, parked as never)
      })
    }
  }
}

/**
 * A change made to the tree as the ops that make it in the document, worked out as it is made
 * (the tree is as the change left it). A model with an id is reached by its id, not by its
 * position: `{ id: "..." }` in the path, by the name of its id prop. So is a model a splice takes
 * out, and the place it puts models in, when the models next to it have ids. An edit made while
 * another client inserts or moves in the same list then lands on the same model, and so does its
 * undo.
 */
export function changeToOps(change: DeepChange, root: object): StateSyncLogOp[] {
  const { path: keyed, node } = keyedPath(root, change.path)
  let path = keyed
  if (
    change.type === DeepChangeType.ObjectUpdate &&
    typeof change.path.at(-1) === "number" &&
    itemKeyOf(node) !== undefined &&
    getModelIdPropertyName((node as AnyModel).constructor as ModelClass<AnyModel>) === change.key
  ) {
    // a change of the id of an item of a list: the document has it by the id it had
    path = [...keyed.slice(0, -1), { [change.key]: change.oldValue as string }]
  }
  switch (change.type) {
    case DeepChangeType.ObjectAdd:
    case DeepChangeType.ObjectUpdate:
      return [
        change.newValue === undefined
          ? { kind: "delete", path, key: change.key }
          : { kind: "set", path, key: change.key, value: toJson(change.newValue) },
      ]
    case DeepChangeType.ObjectRemove:
      return [{ kind: "delete", path, key: change.key }]
    case DeepChangeType.ArrayUpdate:
      return [{ kind: "set", path, key: change.index, value: toJson(change.newValue) }]
    case DeepChangeType.ArraySplice: {
      const inserts = change.addedValues.map(toJson)
      const keyed = keyedSplice(node, change, path, inserts)
      if (keyed !== null) return keyed
      return [
        {
          kind: "splice",
          path,
          index: change.index,
          deleteCount: change.removedValues.length,
          inserts,
        },
      ]
    }
  }
}

/** The path, with each position of a model that has an id as that id, and the node at its end. */
function keyedPath(
  root: object,
  path: readonly (string | number)[]
): { path: StateSyncLogOpPath; node: unknown } {
  let node: unknown = root
  let keyed: (string | number | StateSyncLogItemKey)[] | null = null
  for (let i = 0; i < path.length; i++) {
    const segment = path[i]
    node = childOf(node, segment)
    const key = typeof segment === "number" ? itemKeyOf(node) : undefined
    if (key !== undefined) {
      keyed ??= path.slice(0, i)
      keyed.push(key)
    } else {
      keyed?.push(segment)
    }
  }
  return { path: keyed ?? path, node }
}

function childOf(node: unknown, segment: string | number): unknown {
  if (node === null || typeof node !== "object") return undefined
  const data = isModel(node) ? node.$ : node
  return (data as Record<PropertyKey, unknown>)[segment]
}

/** `{ [id prop]: id }` for a model that has an id. */
function itemKeyOf(value: unknown): StateSyncLogItemKey | undefined {
  if (!isModel(value) || typeof value.$modelId !== "string") return undefined
  const prop = getModelIdPropertyName(value.constructor as ModelClass<AnyModel>)
  return prop === undefined ? undefined : { [prop]: value.$modelId }
}

/**
 * A splice of models with ids as ops by key: each model it took out by its id, and the ones it
 * put in at the start, at the end, or after the model before them, saying the id property
 * (`keyField`). Null if a model involved, or the neighbour, has no id.
 */
function keyedSplice(
  node: unknown,
  change: Extract<DeepChange, { type: DeepChangeType.ArraySplice }>,
  path: StateSyncLogOpPath,
  inserts: StateSyncLogJSONValue[]
): StateSyncLogOp[] | null {
  const removed = change.removedValues.map(itemKeyOf)
  if (removed.length + inserts.length === 0) return null
  if (removed.some((key) => key === undefined)) return null
  const added = change.addedValues.map(itemKeyOf)
  if (added.some((key) => key === undefined)) return null
  const ops: StateSyncLogOp[] = removed.map((key) => ({
    kind: "splice",
    path,
    index: key!,
    deleteCount: 1,
    inserts: [],
  }))
  if (inserts.length === 0) return ops
  if (!Array.isArray(node)) return null
  const list = node as unknown[]
  // at the start or the end of the list as it is when the op is applied, so that what others
  // insert or remove meanwhile does not make it fail; next to the model before it otherwise
  let index: StateSyncLogSpliceIndex
  if (change.index === 0) {
    index = 0
  } else if (change.index + inserts.length === list.length) {
    index = "end"
  } else {
    const before = itemKeyOf(list[change.index - 1])
    if (before === undefined) return null
    index = { after: before }
  }
  // the models it puts in have ids: what undoes it takes them out by their ids
  const keyField = Object.keys(added[0]!)[0]
  ops.push({ kind: "splice", path, index, deleteCount: 0, inserts, keyField })
  return ops
}

/** The snapshot of a node as strict JSON: keys holding undefined are left out. */
export function toJson(value: unknown): StateSyncLogJSONValue {
  const snapshot: unknown = isTreeNode(value) ? getSnapshot(value) : value
  if (Array.isArray(snapshot)) return snapshot.map(toJson)
  if (typeof snapshot !== "object" || snapshot === null) return snapshot as StateSyncLogJSONValue
  const result: StateSyncLogJSONRecord = {}
  for (const [key, child] of Object.entries(snapshot)) {
    if (child !== undefined) result[key] = toJson(child)
  }
  return result
}

/** Order-independent structural equality for strict JSON values. */
export function jsonEqual(a: StateSyncLogJSONValue, b: StateSyncLogJSONValue): boolean {
  if (Object.is(a, b)) return true
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false
  const aIsArray = Array.isArray(a)
  if (aIsArray !== Array.isArray(b)) return false
  if (aIsArray) {
    const arrA = a as StateSyncLogJSONValue[]
    const arrB = b as StateSyncLogJSONValue[]
    if (arrA.length !== arrB.length) return false
    for (let i = 0; i < arrA.length; i++) {
      if (!jsonEqual(arrA[i], arrB[i])) return false
    }
    return true
  }
  const objA = a as StateSyncLogJSONRecord
  const objB = b as StateSyncLogJSONRecord
  const keysA = Object.keys(objA)
  if (keysA.length !== Object.keys(objB).length) return false
  for (const key of keysA) {
    if (!Object.hasOwn(objB, key) || !jsonEqual(objA[key], objB[key])) return false
  }
  return true
}
