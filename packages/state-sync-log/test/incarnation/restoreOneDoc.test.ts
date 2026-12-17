import { expect, it } from "vitest"
import {
  draft,
  type StateSyncLogDiscardInfo,
  type StateSyncLogDoc,
  StateSyncLogStore,
  update,
} from "../../src/index"
import {
  backupOf,
  codeOf,
  flakyConnection,
  loadDoc,
  MemoryLocalPersistence,
  recordHeard,
  restoreDocBackup,
  settle,
  writeHistoryOf,
} from "../utils"

// The data of one document is taken back from a backup while the servers keep running: the
// document is given a new incarnation, which stops its clients and no other.

type State = { items: string[] }

const add = (doc: StateSyncLogDoc<State>, item: string) =>
  update(() => {
    draft(doc).items.push(item)
  })

it("stops the clients of the document restored, and no other", async () => {
  const store = new StateSyncLogStore()
  const restored = await store.createDoc<State>({ initialState: { items: [] } })
  const other = await store.createDoc<State>({ initialState: { items: [] } })
  const persistence = new MemoryLocalPersistence()

  const discards: StateSyncLogDiscardInfo<State>[] = []
  const heard: string[] = []
  const offlineConnection = flakyConnection(restored)
  const offline = await loadDoc<State>({
    connection: offlineConnection,
    persistence,
    autoCommit: false,
    beforeDiscardLocalChanges: (info) => {
      discards.push(info)
    },
    whileLoading: (loading) => recordHeard(loading, heard),
  })
  const onlineHeard: string[] = []
  const online = await loadDoc<State>({
    connection: restored.createConnection(),
    autoCommit: false,
    whileLoading: (loading) => recordHeard(loading, onlineHeard),
  })
  const otherHeard: string[] = []
  const bystander = await loadDoc<State>({
    connection: other.createConnection(),
    autoCommit: false,
    whileLoading: (loading) => recordHeard(loading, otherHeard),
  })

  add(online, "in the backup")
  await online.whenSynced()
  const backup = backupOf(store)
  add(online, "after the backup")
  await online.whenSynced()
  await settle()
  offlineConnection.setOnline(false)
  add(offline, "unsent")
  await offline.whenPersisted()

  await restoreDocBackup(restored, backup)
  await settle()
  // the one that is online is told at once
  expect(onlineHeard).toEqual(["historyReplaced"])
  expect(online.getStatus().stopped?.reason).toBe("historyReplaced")
  // the one that was offline, when it is back, with its unsent edit handed over
  offlineConnection.setOnline(true)
  await expect.poll(() => offline.getStatus().stopped?.reason).toBe("historyReplaced")
  expect(heard).toEqual(["historyReplaced"])
  expect(discards.map((info) => [info.reason, info.transactions.length])).toEqual([
    ["historyReplaced", 1],
  ])
  await offline.whenPersisted()

  // the other document goes on
  add(bystander, "goes on")
  await bystander.whenSynced()
  expect(otherHeard).toEqual([])
  expect(bystander.getStatus().stopped).toBeNull()

  // and the one restored is what the backup had, which a client loaded again writes to
  online.dispose()
  offline.dispose()
  const again = await loadDoc<State>({
    connection: flakyConnection(restored),
    persistence,
    autoCommit: false,
  })
  await again.whenSynced()
  expect(again.getState().items).toEqual(["in the backup"])
  expect(again.getStatus()).toMatchObject({ stopped: null, pendingTxs: 0 })
  add(again, "after the restore")
  await again.whenSynced()
  const reader = await loadDoc<State>({
    connection: restored.createConnection(),
    autoCommit: false,
  })
  expect(reader.getState().items).toEqual(["in the backup", "after the restore"])
  for (const doc of [again, reader, bystander]) doc.dispose()
  store.dispose()
})

it("deletes the uploads made for the incarnation it had, and keeps its head", async () => {
  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc<State>({ initialState: { items: ["kept"] } })
  const connection = storeDoc.createConnection()
  const { generation, incarnation } = await writeHistoryOf(storeDoc)
  const blobs = [{ key: "uploaded", bytes: new Uint8Array([1]) }]
  await connection.putBlobs({ generation, incarnation, blobs })

  await storeDoc.resetIncarnation()
  expect(await connection.getBlobs(["uploaded"])).toEqual([null])
  const after = await storeDoc.readCommittedState()
  expect(after).toMatchObject({ state: { items: ["kept"] }, generation })
  expect(after.incarnation).not.toBe(incarnation)
  expect(await codeOf(store.doc("missing").resetIncarnation())).toBe("notFound")
  store.dispose()
})
