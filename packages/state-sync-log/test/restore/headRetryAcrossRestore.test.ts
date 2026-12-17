import { expect, it } from "vitest"
import {
  draft,
  type StateSyncLogDiscardInfo,
  type StateSyncLogDoc,
  StateSyncLogStore,
  update,
} from "../../src/index"
import { backupOf, flakyConnection, loadDoc, restoreBackup, settle } from "../utils"

type State = { items: string[] }

const options = { autoCommit: false as const }

it("a head asked for again because its chunks were gone is not taken from a store that was restored meanwhile", async () => {
  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc<State>({ initialState: { items: [] } })
  const add = (doc: StateSyncLogDoc<State>, item: string) =>
    update(() => {
      draft(doc).items.push(item)
    })
  const seed = await loadDoc<State>({ ...options, connection: storeDoc.createConnection() })
  add(seed, "a")
  await seed.whenSynced()
  const backup = backupOf(store)

  const connection = flakyConnection(storeDoc)
  // the chunks of the head X asks for next are gone, as after a commit that retired them,
  // and the store is restored before X asks for the head again
  let restoreAtNextRead = false
  const { getBlobs } = connection
  connection.getBlobs = async (keys) => {
    if (!restoreAtNextRead) return getBlobs(keys)
    restoreAtNextRead = false
    await restoreBackup(store, backup)
    return keys.map(() => null)
  }
  const discarded: StateSyncLogDiscardInfo<State>[] = []
  const x = await loadDoc<State>({
    ...options,
    connection,
    beforeDiscardLocalChanges: (info) => {
      discarded.push(info)
    },
  })
  const seen: string[] = []
  x.subscribe((state) => seen.push(`state ${state.items.join(",")}`))
  x.subscribeStatus(({ stopped }) => {
    if (stopped !== null) seen.push(`${stopped.reason} ${x.getState().items.join(",")}`)
  })

  // while X is away, the others write and commit: X has to start again from their head
  connection.setOnline(false)
  add(x, "mine")
  add(seed, "b")
  await seed.whenSynced()
  await seed.commit()
  seed.dispose()
  seen.length = 0
  restoreAtNextRead = true
  connection.setOnline(true)
  await expect.poll(() => x.getStatus().stopped?.reason).toBe("historyReplaced")
  await settle()

  // told that the history was replaced while it still shows what the user was seeing, and
  // nothing of the store there is now is shown by a document that was of the old one
  expect(seen).toEqual(["historyReplaced a,mine"])
  expect(discarded.map((info) => info.optimisticState)).toEqual([{ items: ["a", "mine"] }])
  expect(x.getState()).toEqual({ items: ["a", "mine"] })
  x.dispose()
  const again = await loadDoc<State>({ ...options, connection: storeDoc.createConnection() })
  expect(again.getSyncedState()).toEqual({ items: ["a"] })
})
