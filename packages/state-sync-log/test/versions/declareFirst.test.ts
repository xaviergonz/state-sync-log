import { expect, it } from "vitest"
import {
  draft,
  type StateSyncLogConnection,
  type StateSyncLogDiscardInfo,
  type StateSyncLogPush,
  StateSyncLogStore,
  update,
} from "../../src/index"
import {
  backupOf,
  flakyConnection,
  loadDoc,
  recordHeard,
  restoreBackup,
  settle,
  writeHistoryOf,
} from "../utils"

type State = { items: string[] }

it("a push of a store this client has not declared itself to is not acted on", async () => {
  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc<State>({ initialState: { items: [] } })
  const flaky = flakyConnection(storeDoc)
  const listeners = new Set<(push: StateSyncLogPush) => void>()
  flaky.subscribe((push) => {
    for (const listener of [...listeners]) {
      listener(push)
    }
  })
  let gate: Promise<void> | null = null
  const connection: StateSyncLogConnection = {
    ...flaky,
    sync: async (args) => {
      await gate
      return flaky.sync(args)
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
  const discards: StateSyncLogDiscardInfo<State>[] = []
  const faults: string[] = []
  const doc = await loadDoc<State>({
    connection,
    autoCommit: false,
    beforeDiscardLocalChanges: (info) => {
      discards.push(info)
    },
    whileLoading: (doc) => recordHeard(doc, faults),
  })
  const backup = backupOf(store)
  flaky.setOnline(false)
  update(() => {
    draft(doc).items.push("unsent")
  })

  // the store comes back from a backup, and newer code gets to it first
  await restoreBackup(store, backup)
  const newer = await loadDoc<State>({
    connection: storeDoc.createConnection(),
    autoCommit: false,
    version: 2,
  })
  let release = () => {}
  gate = new Promise<void>((resolve) => {
    release = resolve
  })
  flaky.setOnline(true)
  await settle()
  const { incarnation } = await writeHistoryOf(storeDoc)
  // what the new store requires arrives before it has answered the declaration
  for (const listener of [...listeners]) {
    listener({ kind: "versionRequired", requiredVersion: 2, incarnation })
  }
  await settle()
  expect(doc.getStatus().stopped).toBeNull()
  release()
  await settle()

  // it stops for the history that was replaced, having handed over what it had not sent: what
  // the new one requires is for the load that comes next
  expect(doc.getStatus().stopped?.reason).toBe("historyReplaced")
  expect(faults).toEqual(["historyReplaced"])
  expect(discards.map((info) => [info.reason, info.transactions.length])).toEqual([
    ["historyReplaced", 1],
  ])
  doc.dispose()
  newer.dispose()
})
