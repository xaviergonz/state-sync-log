import {
  draft,
  type StateSyncLogApplyTx,
  StateSyncLogDoc,
  type StateSyncLogLocalWriteRequest,
  type StateSyncLogSchema,
  update,
} from "../../src/index"
import {
  changePlan,
  createTestStore,
  flakyConnection,
  MemoryLocalPersistence,
  settle,
} from "../utils"

export type State = { items: string[] }

/** A persistence that can lose the deletion of outbox records: a tab closed before it. */
class Persistence extends MemoryLocalPersistence {
  keepOutbox = false

  override write(docId: string, request: StateSyncLogLocalWriteRequest): Promise<void> {
    return super.write(
      docId,
      changePlan(request, (writes) =>
        writes.filter(
          (write) => !(this.keepOutbox && write.kind === "delete" && write.key.startsWith("o/"))
        )
      )
    )
  }
}

/** A document that tabs of one device open over the same local copy, and other devices too. */
export async function setupTabs() {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc<State>({ initialState: { items: [] } })
  const persistence = new Persistence()
  /** A tab of the device, or, if it is not `stored`, a session of another device. */
  const open = async (online = true, stored = true, applyTx?: StateSyncLogApplyTx<State>) => {
    const connection = flakyConnection(storeDoc)
    connection.setOnline(online)
    const rules: StateSyncLogSchema<State> = applyTx ? { applyTx } : {}
    const doc = await StateSyncLogDoc.load<State>({
      connection,
      autoCommit: false,
      ...(stored ? { persistence } : null),
      ...rules,
    })
    return { doc, connection }
  }
  const add = (doc: StateSyncLogDoc<State>, item: string) => {
    update(() => {
      draft(doc).items.push(item)
    })
  }
  const elsewhere = async (item: string | undefined, commit: boolean) => {
    const { doc } = await open(true, false)
    if (item !== undefined) {
      add(doc, item)
    }
    await doc.whenSynced()
    if (commit) {
      await doc.commit({ force: true })
    }
    doc.dispose()
  }
  /** Another device adds an item, and commits nothing. */
  const addElsewhere = (item: string) => elsewhere(item, false)
  /** Another device adds an item, if one is given, and commits a head through the tip. */
  const commitElsewhere = (item?: string) => elsewhere(item, true)
  /** Disposes of it once what it knows is on disk. */
  const close = async (doc: StateSyncLogDoc<State>) => {
    await settle()
    await doc.whenPersisted()
    doc.dispose()
  }
  /** Another tab sends an item and is closed before its record leaves the disk. */
  const sendAndLeaveInOutbox = async (item: string) => {
    const { doc, connection } = await open(false)
    add(doc, item)
    await doc.whenPersisted()
    persistence.keepOutbox = true
    connection.setOnline(true)
    await doc.whenSynced()
    await close(doc)
    persistence.keepOutbox = false
  }
  return {
    storeDoc,
    persistence,
    open,
    add,
    addElsewhere,
    commitElsewhere,
    close,
    sendAndLeaveInOutbox,
  }
}
