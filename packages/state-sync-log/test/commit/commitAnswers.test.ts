import { expect, it } from "vitest"
import { draft, StateSyncLogDoc, StateSyncLogError, update } from "../../src/index"
import {
  backupOf,
  createTestStore,
  flakyConnection,
  headOf,
  MemoryLocalPersistence,
  restoreBackup,
  settle,
} from "../utils"

// What becomes of the answer of a commit that comes when the document is no longer where it
// was when it asked.

type State = { n: number }

async function setup() {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc<State>({ initialState: { n: 0 } })
  const connection = flakyConnection(storeDoc)
  /** Answers of `commit` wait here once `hold` is set. */
  let release = () => {}
  let hold = false
  let commits = 0
  const { commit } = connection
  connection.commit = async (args) => {
    commits++
    const result = await commit(args).then(
      (value) => ({ value }),
      (error: unknown) => ({ error })
    )
    if (hold) {
      await new Promise<void>((resolve) => {
        release = resolve
      })
    }
    if ("error" in result) throw result.error
    return result.value
  }
  return {
    store,
    storeDoc,
    connection,
    holdCommits: () => {
      hold = true
    },
    release: () => {
      hold = false
      release()
    },
    commits: () => commits,
  }
}

it("says a commit was made when it got in, also if the connection was lost meanwhile", async () => {
  const { connection, holdCommits, release } = await setup()
  const doc = await StateSyncLogDoc.load<State>({
    connection,
    autoCommit: false,
  })
  update(() => {
    draft(doc).n = 1
  })
  await doc.whenSynced()
  holdCommits()
  const committed = doc.commit().then(
    () => "committed",
    (error) => (error as StateSyncLogError).code
  )
  await settle()
  // the store has the head: only its answer is on its way
  connection.setOnline(false)
  release()
  expect(await committed).toBe("committed")
  expect(doc.getStatus().uncommittedEntries).toBe(0)
  doc.dispose()
})

it("tries a commit whose chunks went missing as many times after a local reopen", async () => {
  for (const reopened of [false, true]) {
    const { connection } = await setup()
    const persistence = new MemoryLocalPersistence()
    const open = () =>
      StateSyncLogDoc.load<State>({
        connection,
        autoCommit: false,
        persistence,
      })
    let doc = await open()
    update(() => {
      draft(doc).n = 1
    })
    await doc.whenSynced()
    await doc.whenPersisted()
    if (reopened) {
      doc.dispose()
      doc = await open()
    }
    // the store refuses twice for a chunk it no longer has
    const { commit } = connection
    let refusals = 2
    connection.commit = (args) => {
      if (refusals-- > 0) return Promise.reject(new StateSyncLogError("missingBlob"))
      return commit(args)
    }
    await doc.commit()
    expect([reopened, doc.getStatus().uncommittedEntries]).toEqual([reopened, 0])
    doc.dispose()
  }
})

it("does not take the answer of a commit made to a store that was restored since", async () => {
  const { store, connection, holdCommits, release, commits } = await setup()
  const doc = await StateSyncLogDoc.load<State>({
    connection,
    autoCommit: false,
  })
  update(() => {
    draft(doc).n = 1
  })
  await doc.whenSynced()
  const backup = backupOf(store)
  holdCommits()
  const committed = doc.commit().catch(() => {})
  await settle()

  // the commit got in, and then the data of the store went back to before it
  connection.setOnline(false)
  await restoreBackup(store, backup)
  connection.setOnline(true)
  await expect.poll(() => doc.getStatus().stopped?.reason).toBe("historyReplaced")
  release()
  await committed
  await settle()
  // the head it registered is not in this store, and a document of the old one commits no more
  expect(commits()).toBe(1)
  expect((await headOf(connection))?.through).toBe(0)
  doc.dispose()
  // loaded again, the commit is one of this store
  const again = await StateSyncLogDoc.load<State>({
    connection,
    autoCommit: false,
  })
  expect(again.getStatus().uncommittedEntries).toBe(1)
  await again.commit()
  expect(commits()).toBe(2)
  expect((await headOf(connection))?.through).toBe(1)
  again.dispose()
})
