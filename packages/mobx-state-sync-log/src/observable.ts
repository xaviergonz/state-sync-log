import { _isComputingDerivation, createAtom, type IAtom, observable, runInAction } from "mobx"
import type { StateSyncLogDoc, StateSyncLogResolvedOp, StateSyncLogStatus } from "state-sync-log"

export type StateSyncLogObservable<State extends object> = {
  /**
   * The state of the document (pending edits included), observable by MobX. Read-only: edits go
   * through `update` or `doc.emit`, and show up here.
   */
  readonly state: State
  /** `doc.getStatus()`, observable. */
  readonly status: StateSyncLogStatus
  /** Stops following the document. */
  dispose(): void
}

type Container = Record<string, unknown> | unknown[]

/**
 * What stands for one object or list of the state. It holds no data of its own: `value` points
 * at the immutable object of the current state. It exists only for what somebody has read.
 */
type ObjectNode = {
  readonly kind: "object"
  value: Record<string, unknown>
  readonly proxy: object
  readonly children: Map<string, Node>
  /** One per key whose value a reaction is reading. */
  readonly keyAtoms: Map<string, IAtom>
  /** One per key that a reaction is asking about with `in`. */
  readonly hasAtoms: Map<string, IAtom>
  /** Its list of keys. */
  atom: IAtom | null
}

type ListNode = {
  readonly kind: "list"
  value: unknown[]
  readonly proxy: object
  /** By position, with holes for what nobody has read. */
  readonly children: (Node | undefined)[]
  /** Its positions and length. */
  atom: IAtom | null
}

type Node = ObjectNode | ListNode

const nodeOfProxy = new WeakMap<object, Node>()
const objectNodeOfTarget = new WeakMap<object, ObjectNode>()
const listNodeOfTarget = new WeakMap<object, ListNode>()

/** Whether `value` is the `state` of a `createStateSyncLogObservable`, or a part of it. */
export function isStateSyncLogObservable(value: unknown): boolean {
  return typeof value === "object" && value !== null && nodeOfProxy.has(value)
}

/**
 * The immutable object behind a part of an observable state, as `doc.getState()` has it. It
 * costs nothing and observes nothing. Anything else is returned as it is.
 */
export function snapshotOf<T>(value: T): T {
  const node = typeof value === "object" && value !== null ? nodeOfProxy.get(value) : undefined
  return node ? (node.value as T) : value
}

/**
 * The state of a document as something MobX can observe, without a copy of it: reads go through
 * to the immutable state and are reported to MobX, and each change of the document reports what
 * changed, in one batch. An object keeps its identity while it stays in the document — across
 * shifts, `move`, `sort`, and `reverse` — and becomes a new observable when replaced by another
 * object or moved across different lists in separate operations.
 */
export function createStateSyncLogObservable<State extends object>(
  doc: StateSyncLogDoc<State>
): StateSyncLogObservable<State> {
  const root = createNode(doc.getState() as Container)
  const status = observable.box(doc.getStatus(), { deep: false })

  const stopState = doc.subscribe((state, change) => {
    const changed = new Set<IAtom>()
    const ops = change.getAppliedOps()
    // the ops say what moved and what was replaced; comparing finds the rest
    if (ops !== null) {
      /** What this change took out of a list, by the object it stood for (`applyOp`). */
      const removed = new Map<object, Node>()
      for (const op of ops) applyOp(root, op, changed, removed)
    }
    reconcile(root, state as Container, changed)
    if (changed.size === 0) return
    runInAction(() => {
      for (const atom of changed) atom.reportChanged()
    })
  })
  const stopStatus = doc.subscribeStatus((next) => runInAction(() => status.set(next)))

  return {
    state: root.proxy as State,
    get status() {
      return status.get()
    },
    dispose() {
      stopState()
      stopStatus()
    },
  }
}

// --- nodes ---------------------------------------------------------------------------------------

function createNode(value: Container): Node {
  // not the value itself: the value of a node changes, the target of a proxy cannot
  if (Array.isArray(value)) {
    const target: unknown[] = []
    const node: ListNode = {
      kind: "list",
      value,
      proxy: new Proxy(target, listHandler),
      children: [],
      atom: null,
    }
    nodeOfProxy.set(node.proxy, node)
    listNodeOfTarget.set(target, node)
    return node
  }
  const target: Record<string, unknown> = {}
  const node: ObjectNode = {
    kind: "object",
    value,
    proxy: new Proxy(target, objectHandler),
    children: new Map(),
    keyAtoms: new Map(),
    hasAtoms: new Map(),
    atom: null,
  }
  nodeOfProxy.set(node.proxy, node)
  objectNodeOfTarget.set(target, node)
  return node
}

function isContainer(value: unknown): value is Container {
  return typeof value === "object" && value !== null
}

const sameKind = (a: Container, b: Container) => Array.isArray(a) === Array.isArray(b)

function getChild(node: Node, key: string | number): Node | undefined {
  return node.kind === "list" ? node.children[key as number] : node.children.get(key as string)
}

function dropChild(node: Node, key: string | number): void {
  if (node.kind === "object") node.children.delete(key as string)
  else if ((key as number) < node.children.length) node.children[key as number] = undefined
}

/** What a read gives: the proxy of an object or list, or the value itself if it is neither. */
function read(node: Node, key: string | number, value: unknown): unknown {
  if (!isContainer(value)) return value
  let child = getChild(node, key)
  if (child === undefined) {
    child = createNode(value)
    if (node.kind === "list") node.children[key as number] = child
    else node.children.set(key as string, child)
  }
  return child.proxy
}

// --- telling MobX about reads --------------------------------------------------------------------

// Atoms exist only while a reaction or a computed is reading them.

function observeNode(node: Node): void {
  if (!_isComputingDerivation()) return
  if (node.atom === null) {
    const atom = createAtom("StateSyncLogObservable", undefined, () => {
      if (node.atom === atom) node.atom = null
    })
    node.atom = atom
  }
  node.atom.reportObserved()
}

function observeKey(atoms: Map<string, IAtom>, key: string): void {
  if (!_isComputingDerivation()) return
  let atom = atoms.get(key)
  if (atom === undefined) {
    const created = createAtom(`StateSyncLogObservable.${key}`, undefined, () => {
      if (atoms.get(key) === created) atoms.delete(key)
    })
    atoms.set(key, created)
    atom = created
  }
  atom.reportObserved()
}

// --- proxies -------------------------------------------------------------------------------------

function readOnly(): never {
  throw new TypeError("The observable state is read-only: change the document with update()")
}

const refuseWrites = {
  set: readOnly,
  deleteProperty: readOnly,
  defineProperty: readOnly,
  setPrototypeOf: readOnly,
  preventExtensions: readOnly,
}

const indexOf = (key: string): number => {
  const index = Number(key)
  return Number.isInteger(index) && index >= 0 && String(index) === key ? index : -1
}

const objectHandler: ProxyHandler<Record<string, unknown>> = {
  ...refuseWrites,
  get(target, key, receiver) {
    if (typeof key === "symbol") return Reflect.get(target, key, receiver)
    const node = objectNodeOfTarget.get(target)!
    observeKey(node.keyAtoms, key)
    const { value } = node
    // what is not a key of the state comes from Object.prototype
    if (!Object.hasOwn(value, key)) return Reflect.get(target, key, receiver)
    return read(node, key, value[key])
  },
  has(target, key) {
    if (typeof key === "symbol") return Reflect.has(target, key)
    const node = objectNodeOfTarget.get(target)!
    // as MobX: whether the key is there, apart from the value it has
    observeKey(node.hasAtoms, key)
    return key in node.value
  },
  ownKeys(target) {
    const node = objectNodeOfTarget.get(target)!
    observeNode(node)
    return Reflect.ownKeys(node.value)
  },
  getOwnPropertyDescriptor(target, key) {
    if (typeof key === "symbol") return undefined
    const node = objectNodeOfTarget.get(target)!
    observeNode(node)
    if (!Object.hasOwn(node.value, key)) return undefined
    // A getter, as the properties of a MobX object: listing the keys (Object.keys asks for each
    // descriptor) does not observe the values, and reading one through its descriptor does.
    const { proxy } = node
    return {
      get: () => Reflect.get(proxy, key),
      set: undefined,
      enumerable: true,
      configurable: true,
    }
  },
}

// As a MobX array, a list is one observable: its positions and its length together.
const listHandler: ProxyHandler<unknown[]> = {
  ...refuseWrites,
  get(target, key, receiver) {
    // the methods of a list come from Array.prototype, and read through this same proxy
    if (typeof key === "symbol") return Reflect.get(target, key, receiver)
    const node = listNodeOfTarget.get(target)!
    const { value } = node
    if (key === "length") {
      observeNode(node)
      return value.length
    }
    const index = indexOf(key)
    if (index === -1) return Reflect.get(target, key, receiver)
    observeNode(node)
    return index < value.length ? read(node, index, value[index]) : undefined
  },
  has(target, key) {
    if (typeof key === "symbol") return Reflect.has(target, key)
    const node = listNodeOfTarget.get(target)!
    observeNode(node)
    return key in node.value
  },
  ownKeys(target) {
    const node = listNodeOfTarget.get(target)!
    observeNode(node)
    return Reflect.ownKeys(node.value)
  },
  getOwnPropertyDescriptor(target, key) {
    if (typeof key === "symbol") return undefined
    const node = listNodeOfTarget.get(target)!
    observeNode(node)
    const { value } = node
    if (key === "length") {
      // as the one of the target, which a proxy cannot contradict
      return { value: value.length, writable: true, enumerable: false, configurable: false }
    }
    const index = indexOf(key)
    if (index === -1 || index >= value.length) return undefined
    return {
      value: read(node, index, value[index]),
      writable: false,
      enumerable: true,
      configurable: true,
    }
  },
}

// --- following the document ----------------------------------------------------------------------

const mark = (atom: IAtom | null | undefined, changed: Set<IAtom>) => {
  if (atom) changed.add(atom)
}

/**
 * Moves and drops the nodes that an op moves or replaces. The values are set afterwards, by
 * `reconcile`: here only the shape of what has been read matters.
 */
function applyOp(
  root: Node,
  op: StateSyncLogResolvedOp,
  changed: Set<IAtom>,
  removed: Map<object, Node>
): void {
  let node = root
  for (const key of op.path) {
    const child = getChild(node, key)
    if (child === undefined) return // nobody has read down there
    node = child
  }
  if (op.kind === "splice") {
    if (node.kind !== "list") return
    const items = node.children
    if (op.index < items.length) {
      // without passing the inserts as arguments: a call takes only so many
      const tail = items.splice(op.index)
      tail.splice(0, op.deleteCount).forEach((gone, i) => {
        const value = op.removed[i]
        if (gone && isContainer(value)) removed.set(value, gone)
      })
      items.length += op.inserts.length
      for (const child of tail) items.push(child)
    }
    if (removed.size > 0) {
      op.inserts.forEach((value, i) => {
        const reused = isContainer(value) ? removed.get(value) : undefined
        if (reused === undefined) return
        removed.delete(value as object)
        items[op.index + i] = reused
      })
    }
    mark(node.atom, changed)
    return
  }
  // a new value under a key is another object, even if it looks the same
  dropChild(node, op.key)
  mark(node.kind === "object" ? node.keyAtoms.get(op.key as string) : node.atom, changed)
}

/**
 * Points `node` and what hangs from it at the new immutable value, and collects the atoms of
 * what is different. Subtrees that are the same object are not visited.
 */
function reconcile(node: Node, next: Container, changed: Set<IAtom>): void {
  if (node.value === next) return

  if (node.kind === "list") {
    const before = node.value
    const after = next as unknown[]
    node.value = after
    const items = node.children
    if (items.length > after.length) items.length = after.length
    let different = before.length !== after.length
    for (let i = 0; i < after.length; i++) {
      if (reconcileChild(node, i, before[i], after[i], changed)) different = true
    }
    if (different) mark(node.atom, changed)
    return
  }

  const before = node.value
  const after = next as Record<string, unknown>
  node.value = after
  const atoms = node.keyAtoms
  const beforeKeys = Object.keys(before)
  const afterKeys = Object.keys(after)
  let sameKeys = beforeKeys.length === afterKeys.length
  for (let i = 0; i < afterKeys.length; i++) {
    const key = afterKeys[i]
    if (key !== beforeKeys[i]) sameKeys = false
    if (reconcileChild(node, key, before[key], after[key], changed)) mark(atoms.get(key), changed)
  }
  if (sameKeys) return
  mark(node.atom, changed)
  const { hasAtoms } = node
  for (const key of afterKeys) {
    if (!Object.hasOwn(before, key)) mark(hasAtoms.get(key), changed)
  }
  for (const key of beforeKeys) {
    if (Object.hasOwn(after, key)) continue
    dropChild(node, key)
    mark(atoms.get(key), changed)
    mark(hasAtoms.get(key), changed)
  }
}

/** Whether whoever read that key or position has to read it again. */
function reconcileChild(
  node: Node,
  key: string | number,
  before: unknown,
  after: unknown,
  changed: Set<IAtom>
): boolean {
  const child = getChild(node, key)
  if (child !== undefined) {
    if (isContainer(after) && sameKind(child.value, after)) {
      // the same object with other contents: those who read inside it are told there
      reconcile(child, after, changed)
      return false
    }
    dropChild(node, key)
    return true
  }
  if (before === after) return false
  // an object that nobody read turning into another: nobody to tell
  return !(isContainer(before) && isContainer(after) && sameKind(before, after))
}
