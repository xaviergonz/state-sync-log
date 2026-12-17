import { observable, runInAction } from "mobx"
import {
  type AnyModel,
  addActionMiddleware,
  applySnapshot,
  type DeepChange,
  fromSnapshot,
  type ModelClass,
  onDeepChange,
  onSnapshot,
  runUnprotected,
} from "mobx-keystone"
import {
  draft,
  failValidation,
  plainStateOf,
  reconcile,
  type StateSyncLogApplyTx,
  type StateSyncLogChange,
  StateSyncLogDoc,
  type StateSyncLogDocBaseOptions,
  type StateSyncLogDocLoader,
  StateSyncLogError,
  type StateSyncLogJSONRecord,
  type StateSyncLogOp,
  type StateSyncLogResolvedOp,
  type StateSyncLogStatus,
  type StateSyncLogValidate,
  type StateSyncLogVersioning,
  update,
} from "state-sync-log"
import { withoutUndo } from "state-sync-log/undo"
import {
  type ApplyContext,
  applyOpsToTree,
  changeToOps,
  InstancePool,
  jsonEqual,
  toJson,
} from "./treeOps"

export type StateSyncLogMobxKeystoneOptions<Root extends AnyModel> =
  StateSyncLogDocBaseOptions<StateSyncLogJSONRecord> &
    StateSyncLogVersioning & {
      /** The model class of the root. The document's JSON is its snapshot. */
      rootType: ModelClass<Root>
      /**
       * A change made to the tree that the document did not accept (a rule, a read-only
       * document, a full outbox). The tree is already back in the state of the document.
       */
      onLocalChangeRejected?: (error: unknown) => void
    } & (
      | {
          /** Rules on the JSON. The tree only follows the document. */
          validateSnapshot?: StateSyncLogValidate<StateSyncLogJSONRecord>
          validateTree?: never
        }
      | {
          /**
           * Rules on the tree. The tree is then what accepts or vetoes each tx, and the types of
           * the models are checked too. They must read only props and values computed from
           * props: every client has to decide the same. Like any validator, it returns when the
           * tree is valid and rejects by throwing (`failValidation`).
           */
          validateTree: (root: Root) => void | undefined
          validateSnapshot?: never
        }
    )

export type StateSyncLogMobxKeystoneBinding<Root extends AnyModel> = {
  doc: StateSyncLogDoc<StateSyncLogJSONRecord>
  /** One root action is one tx. */
  root: Root
  /** `doc.getStatus()`, observable. */
  readonly status: StateSyncLogStatus
  /** Stops following and disposes of the document. */
  dispose(): void
}

/**
 * What loads a document bound to a tree, as `StateSyncLogDoc.loader` does for a document: what
 * is subscribed here also hears what happens while it loads.
 */
export type StateSyncLogMobxKeystoneLoader<Root extends AnyModel> = Pick<
  StateSyncLogDocLoader<StateSyncLogJSONRecord>,
  "subscribe" | "subscribeStatus" | "subscribeTxRejected" | "subscribeFault" | "getStatus"
> & {
  /** `getStatus()`, observable: also while it loads. */
  readonly status: StateSyncLogStatus
  /**
   * Starts the load, and gives the document and its tree once it has a state to show. Called
   * again, it gives the same promise.
   */
  load(): Promise<StateSyncLogMobxKeystoneBinding<Root>>
  /**
   * Ends the load (`load()` rejects with "stopped"), or, once it has loaded, stops following and
   * disposes of the document.
   */
  dispose(): void
}

type ExpectedChange = { path: readonly (string | number)[]; key: string | number } | "any" | null

/**
 * Coordinates two-way synchronization between a `StateSyncLogDoc` and a `mobx-keystone` model
 * tree, supporting both `validateTree` (mirror-driven) and `validateSnapshot` modes.
 */
class KeystoneSync<Root extends AnyModel> {
  private root: Root | undefined
  private doc: StateSyncLogDoc<StateSyncLogJSONRecord> | null = null
  private applyingFromDoc = false
  // The tx the tree is emitting. Its apply (validateTree) is the first local one of the emit,
  // and its change the first local one told during the emit; when emitted inside a listener its
  // change arrives later and is matched by id.
  private treeApplyOwed = false
  private treeChangeOwed = false
  private readonly treeTxIds = new Set<string>()
  /** True when the tree may hold default values that the JSON does not. */
  private mayDiffer = false
  private pool: InstancePool | null = null
  private localOps: StateSyncLogOp[] = []
  /** True when a listener mutated the tree re-entrantly mid-change. */
  private localReentrant = false
  /** True when the tree could not apply a document state and must reset on the next update. */
  private treeIsStale = false
  /** Expected deep change triggered by the binding; any other change comes from user code. */
  private expected: ExpectedChange = null

  private readonly rootType: ModelClass<Root>
  private readonly validateTree: ((root: Root) => void | undefined) | undefined
  private readonly onLocalChangeRejected: ((error: unknown) => void) | undefined

  constructor(options: StateSyncLogMobxKeystoneOptions<Root>) {
    this.rootType = options.rootType
    this.validateTree = options.validateTree
    this.onLocalChangeRejected = options.onLocalChangeRejected
  }

  /** `StateSyncLogApplyTx` adapter used when `validateTree` is configured. */
  createApplyTx(): StateSyncLogApplyTx<StateSyncLogJSONRecord> {
    return {
      reset: (state) => this.setTree(state),
      batch: (run) => {
        this.pool = new InstancePool()
        try {
          this.fromDoc(run)
        } finally {
          this.pool = null
        }
      },
      apply: (ops, { previous, inverseOps, source }) => {
        // in an emit that comes from the tree, the tree already has the change
        if (source === "local" && this.treeApplyOwed) {
          this.treeApplyOwed = false
          this.validateTheTree()
          return
        }
        try {
          this.patchTree(ops)
        } catch {
          this.setTree(plainStateOf(previous))
          failValidation("the tx does not fit the models")
        }
        try {
          this.validateTheTree()
        } catch (error) {
          try {
            this.patchTree(inverseOps)
          } catch {
            this.setTree(plainStateOf(previous))
          }
          throw error
        }
      },
      revert: (inverseOps) => this.patchTree(inverseOps),
    }
  }

  /** Attaches listeners to `doc` and returns the active binding handle. */
  bind(
    doc: StateSyncLogDoc<StateSyncLogJSONRecord>
  ): Omit<StateSyncLogMobxKeystoneBinding<Root>, "status"> {
    this.doc = doc
    if (this.root === undefined) this.setTree(doc.getState())
    const tree = this.root!

    const stopDoc = doc.subscribe((state, change) => this.onDocChange(state, change))
    const stopChanges = onDeepChange(tree, (change) => this.onTreeChange(change))
    const stopActions = addActionMiddleware({
      subtreeRoot: tree,
      middleware: (context, next) => {
        if (context.parentContext !== undefined) return next()
        return runInAction(() => {
          try {
            return next()
          } finally {
            this.flush()
          }
        })
      },
    })
    const stopSnapshots = onSnapshot(tree, () => this.flush())

    this.writeBack()

    return {
      doc,
      root: tree,
      dispose() {
        stopChanges()
        stopActions()
        stopSnapshots()
        stopDoc()
        doc.dispose()
      },
    }
  }

  private fromDoc(fn: () => void): void {
    const before = this.applyingFromDoc
    this.applyingFromDoc = true
    try {
      runUnprotected(fn)
    } finally {
      this.applyingFromDoc = before
    }
  }

  private setTree(state: StateSyncLogJSONRecord): void {
    this.fromDoc(() => {
      this.expected = "any"
      try {
        if (this.root === undefined) this.root = fromSnapshot(this.rootType, state as never)
        else applySnapshot(this.root, state as never)
      } finally {
        this.expected = null
      }
      this.mayDiffer = true
    })
  }

  private applyContext(): ApplyContext {
    return {
      root: this.root!,
      pool: this.pool,
      change: (path, key, run) => {
        this.expected = key === undefined ? "any" : { path, key }
        try {
          return run()
        } finally {
          this.expected = null
        }
      },
      onModelCreated: (model, snapshot) => {
        // only then can the tree hold default values that the document lacks
        if (!this.mayDiffer) this.mayDiffer = !jsonEqual(toJson(model), snapshot)
      },
    }
  }

  private patchTree(ops: readonly StateSyncLogResolvedOp[]): void {
    this.fromDoc(() => {
      const context = this.applyContext()
      applyOpsToTree(ops, context.pool ? context : { ...context, pool: new InstancePool() })
    })
  }

  private validateTheTree(): void {
    const typeError = this.root!.typeCheck()
    if (typeError !== null) failValidation(typeError.message)
    const result: unknown = this.validateTree!(this.root!)
    if (result !== undefined) {
      throw new Error(
        `validateTree returned ${JSON.stringify(result)}: it returns nothing, and rejects by throwing (failValidation)`
      )
    }
  }

  private emitFromTree(emit: () => { id: string } | null): void {
    const doc = this.doc!
    this.treeApplyOwed = true
    this.treeChangeOwed = true
    try {
      const tx = emit()
      if (tx !== null && this.treeChangeOwed) this.treeTxIds.add(tx.id)
    } catch (error) {
      this.treeApplyOwed = false
      this.treeChangeOwed = false
      this.setTree(doc.getState())
      this.mayDiffer = false
      this.onLocalChangeRejected?.(error)
    } finally {
      this.treeApplyOwed = false
      this.treeChangeOwed = false
    }
  }

  private reconcileWithTree(): { id: string } | null {
    const doc = this.doc!
    const target = toJson(this.root!) as StateSyncLogJSONRecord
    return update(() => {
      reconcile(draft(doc) as StateSyncLogJSONRecord, target)
    })
  }

  private writeBack(): void {
    if (!this.mayDiffer) return
    this.mayDiffer = false
    const doc = this.doc!
    const status = doc.getStatus()
    if (status.readOnly || status.stopped !== null) return
    // what the tree adds by itself (default values) is nobody's edit: it is not undone
    this.emitFromTree(() => withoutUndo(doc, () => this.reconcileWithTree()))
  }

  private onDocChange(state: StateSyncLogJSONRecord, change: StateSyncLogChange): void {
    let own = false
    if (change.source === "local") {
      own = this.treeChangeOwed || this.treeTxIds.delete(change.txId)
      this.treeChangeOwed = false
    }
    if (!this.validateTree && !own) {
      const ops = change.getAppliedOps()
      const wasStale = this.treeIsStale
      this.treeIsStale = true
      if (ops === null || change.rebased || wasStale) {
        this.setTree(state)
      } else {
        try {
          this.patchTree(ops)
        } catch {
          this.setTree(state)
        }
      }
      this.treeIsStale = false
    }
    this.writeBack()
  }

  private onTreeChange(change: DeepChange): void {
    if (this.applyingFromDoc) {
      if (this.expected === "any" && !change.isReentrant) return
      const key = "key" in change ? change.key : change.index
      const mine =
        this.expected !== null &&
        this.expected !== "any" &&
        !change.isInit &&
        !change.isReentrant &&
        this.expected.key === key &&
        this.expected.path.length === change.path.length &&
        this.expected.path.every((step, i) => step === change.path[i])
      if (mine) this.expected = null
      else this.mayDiffer = true
      return
    }
    if (change.isInit) return
    if (change.isReentrant) this.localReentrant = true
    if (!this.localReentrant) this.localOps.push(...changeToOps(change, this.root!))
  }

  private flush(): void {
    if (this.localOps.length === 0 && !this.localReentrant) return
    const ops = this.localOps
    const reentrant = this.localReentrant
    this.localOps = []
    this.localReentrant = false
    this.emitFromTree(() => (reentrant ? this.reconcileWithTree() : this.doc!.emit(ops)))
  }
}

/**
 * What opens a document and keeps a mobx-keystone tree in step with it, both ways: what a root
 * action changes is emitted as one tx, and what the document receives is applied to the tree.
 */
export function stateSyncLogMobxKeystoneLoader<Root extends AnyModel>(
  options: StateSyncLogMobxKeystoneOptions<Root>
): StateSyncLogMobxKeystoneLoader<Root> {
  const {
    rootType: _rootType,
    validateTree,
    validateSnapshot,
    onLocalChangeRejected: _onLocalChangeRejected,
    ...docOptions
  } = options

  const sync = new KeystoneSync(options)
  const docLoader = StateSyncLogDoc.loader<StateSyncLogJSONRecord>({
    ...docOptions,
    ...(validateTree ? { applyTx: sync.createApplyTx() } : { validate: validateSnapshot }),
  })

  let binding: StateSyncLogMobxKeystoneBinding<Root> | null = null
  let disposed = false
  let loading: Promise<StateSyncLogMobxKeystoneBinding<Root>> | null = null
  // one box for the loader and the binding: the loader hears the document from its start
  const status = observable.box(docLoader.getStatus(), { deep: false })
  const stopStatus = docLoader.subscribeStatus((next) => runInAction(() => status.set(next)))

  return {
    get status() {
      return status.get()
    },
    subscribe: docLoader.subscribe,
    subscribeStatus: docLoader.subscribeStatus,
    subscribeTxRejected: docLoader.subscribeTxRejected,
    subscribeFault: docLoader.subscribeFault,
    getStatus: docLoader.getStatus,
    load() {
      loading ??= docLoader.load().then((doc) => {
        if (disposed) throw new StateSyncLogError("stopped", "disposed of while loading")
        const bound = sync.bind(doc)
        binding = {
          doc: bound.doc,
          root: bound.root,
          get status() {
            return status.get()
          },
          dispose() {
            stopStatus()
            bound.dispose()
          },
        }
        return binding
      })
      return loading
    },
    dispose() {
      disposed = true
      if (binding) {
        binding.dispose()
      } else {
        stopStatus()
        docLoader.dispose()
      }
    },
  }
}
