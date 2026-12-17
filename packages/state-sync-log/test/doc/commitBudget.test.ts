import { expect, it } from "vitest"
import { draft, StateSyncLogStore, update } from "../../src/index"
import { loadDoc, settle } from "../utils"

type State = { n: number }

const options = { autoCommit: false as const }

it("a commit that waits for reads has not used up its tries when it gets to commit", async () => {
  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc<State>({ initialState: { n: 0 } })
  const inner = storeDoc.createConnection()
  let reads = 0
  let readsAtCommit = -1
  const connection = {
    ...inner,
    commit: (args: Parameters<typeof inner.commit>[0]) => {
      readsAtCommit = reads
      return inner.commit(args)
    },
  }
  const doc = await loadDoc<State>({ ...options, connection })
  update(() => {
    draft(doc).n = 1
  })
  await doc.whenSynced()

  // each time the log has been read, something has it read again: ten times
  doc.subscribeStatus((status) => {
    if (status.connection === "live" && reads < 10) {
      reads++
      doc.resync()
    }
  })
  reads++
  doc.resync()
  await doc.commit()
  // it waited for every one of them, and then committed
  expect(readsAtCommit).toBe(10)
  const head = await store.storage.getHead(storeDoc.docId)
  expect(head?.through).toBe(1)
  store.dispose()
})

it("a commit that gets in at its last try is one that was made", async () => {
  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc<State>({ initialState: { n: 0 } })
  const inner = storeDoc.createConnection()
  let commits = 0
  const connection = {
    ...inner,
    // the first seven are of a head that is no longer the one: the store says which one is
    commit: (args: Parameters<typeof inner.commit>[0]) =>
      inner.commit(
        ++commits < 8 ? { ...args, expectedHeadVersion: args.expectedHeadVersion + 100 } : args
      ),
  }
  const doc = await loadDoc<State>({ ...options, connection })
  update(() => {
    draft(doc).n = 1
  })
  await doc.whenSynced()
  await doc.commit()
  expect(commits).toBe(8)
  await settle()
  store.dispose()
})
