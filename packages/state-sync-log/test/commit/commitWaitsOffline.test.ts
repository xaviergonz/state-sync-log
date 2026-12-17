import { expect, it } from "vitest"
import { draft, StateSyncLogError, StateSyncLogStore, update } from "../../src/index"
import { flakyConnection, loadDoc, settle, storedHead } from "../utils"

type State = { items: string[] }

async function setup() {
  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc<State>({ initialState: { items: [] } })
  const connection = flakyConnection(storeDoc)
  const doc = await loadDoc<State>({ connection, autoCommit: false })
  update(() => {
    draft(doc).items.push("x")
  })
  await doc.whenSynced()
  // the first commit finds the connection gone
  const { commit } = connection
  let calls = 0
  connection.commit = (args) => {
    if (calls++ === 0) {
      connection.setOnline(false)
      return Promise.reject(new StateSyncLogError("unavailable"))
    }
    return commit(args)
  }
  return { storeDoc, connection, doc }
}

it("waits with commit() while the connection that failed its first try is down", async () => {
  const { storeDoc, connection, doc } = await setup()
  let outcome: string | undefined
  const committing = doc.commit().then(
    () => {
      outcome = "resolved"
    },
    (error) => {
      outcome = (error as StateSyncLogError).code
    }
  )
  await settle()
  expect(doc.getStatus().connection).toBe("offline")
  expect(outcome).toBeUndefined()

  connection.setOnline(true)
  await committing
  expect(outcome).toBe("resolved")
  expect((await storedHead(storeDoc))?.through).toBe(1)
  doc.dispose()
})

it("fails with commit({ force: true }) when the connection is down", async () => {
  const { connection, doc } = await setup()
  await expect(doc.commit({ force: true })).rejects.toMatchObject({ code: "unavailable" })
  connection.setOnline(true)
  doc.dispose()
})
