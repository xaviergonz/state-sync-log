import { afterEach, expect, it } from "vitest"
import { StateSyncLogStore } from "../../src/index"
import { Scheduler } from "../scheduler"
import { loadDoc } from "../utils"

type State = { n: number }

// An answer of the store that was made before what a later push or retry says is void: the
// document reads again instead of taking it.

let scheduler: Scheduler

afterEach(() => {
  scheduler.uninstall()
})

async function fixture() {
  scheduler = new Scheduler()
  scheduler.install()
  const store = new StateSyncLogStore()
  store.dispose()
  const storeDoc = await store.createDoc<State>({ initialState: { n: 0 } })
  const connection = scheduler.connection("a", storeDoc.createConnection())
  const loading = loadDoc<State>({ connection, autoCommit: false })
  await scheduler.run()
  const doc = await loading
  return { storeDoc, doc }
}

it("does not stop for a version the store required only until a retry", async () => {
  const { storeDoc, doc } = await fixture()
  await storeDoc.setRequiredVersion(2)
  await scheduler.open("a push versionRequired")
  // the read the push asks for is answered with the raise, and the answer is slow to come
  await scheduler.open("a call sync")
  await storeDoc.setRequiredVersion(1)
  doc.resync()
  await scheduler.open("a reply sync")
  await scheduler.run()
  expect(doc.getStatus().stopped).toBeNull()
  expect(doc.getStatus().connection).toBe("live")
  doc.dispose()
})
