import { expect, it } from "vitest"
import type { StateSyncLogConnection } from "../../src/index"
import { draft, update } from "../../src/index"
import { createTestStore, loadDoc, settle, storedHead } from "../utils"

type State = { text: string }

it("does not register a commit made over a head that was replaced while its chunks went up", async () => {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc<State>({ initialState: { text: "" } })
  const inner = storeDoc.createConnection()
  // the chunks of this client go up slowly
  let slow = false
  const release: (() => void)[] = []
  const expectedHeadVersions: number[] = []
  const connection: StateSyncLogConnection = {
    ...inner,
    putBlobs: async (blobs) => {
      if (slow) await new Promise<void>((resolve) => release.push(resolve))
      return inner.putBlobs(blobs)
    },
    commit: (args) => {
      expectedHeadVersions.push(args.expectedHeadVersion)
      return inner.commit(args)
    },
  }
  const doc = await loadDoc<State>({ connection, autoCommit: false })
  const other = await loadDoc<State>({
    connection: storeDoc.createConnection(),
    autoCommit: false,
  })
  update(() => {
    draft(other).text = "a"
  })
  await other.whenSynced()
  await settle()

  slow = true
  const committed = doc.commit({ force: true })
  await settle()
  expect(release.length).toBeGreaterThan(0)
  // someone else registers the same head first
  await other.commit({ force: true })
  await settle()
  const head = await storedHead(storeDoc)
  expect(head?.headVersion).toBe(2)
  slow = false
  for (const go of release) go()
  await committed
  await settle()

  // the head there is covers what was asked for: nothing is sent that the store would refuse
  expect(expectedHeadVersions).toEqual([])
  expect((await storedHead(storeDoc))?.headVersion).toBe(2)
  doc.dispose()
  other.dispose()
})
