import { expect, it } from "vitest"
import {
  draft,
  type StateSyncLogDiscardInfo,
  StateSyncLogDoc,
  StateSyncLogError,
  update,
} from "../../src/index"
import { createTestStore, flakyConnection, MemoryLocalPersistence } from "../utils"

type State = { items: string[]; tick: number }

it("an edit another tab handed over as expired is unknown to its author once a later one of it got in", async () => {
  const { store, clock } = createTestStore(10)
  const storeDoc = await store.createDoc<State>({ initialState: { items: [], tick: 0 } })
  const persistence = new MemoryLocalPersistence()
  const told: string[] = []
  const open = (connection = storeDoc.createConnection(), stored = true) =>
    StateSyncLogDoc.load<State>({
      connection,
      autoCommit: false,
      ...(stored ? { persistence } : null),
      beforeDiscardLocalChanges: ({ reason, transactions }: StateSyncLogDiscardInfo<State>) => {
        told.push(...transactions.map(({ id }) => `${id} ${reason}`))
      },
    })
  const elsewhere = await open(undefined, false)

  // a tab edits offline, and is cut again once it has read what others did, before it sends
  const connection = flakyConnection(storeDoc)
  const tab = await open(connection)
  connection.setOnline(false)
  const first = update(() => {
    draft(tab).items.push("first")
  })!
  await tab.whenPersisted()
  update(() => {
    draft(elsewhere).tick++
  })
  await elsewhere.whenSynced()
  const { append } = connection
  connection.append = () => {
    connection.setOnline(false)
    return Promise.reject(new StateSyncLogError("unavailable"))
  }
  connection.setOnline(true)
  await expect.poll(() => tab.getStatus().connection).toBe("offline")
  connection.append = append
  expect(tab.getSyncedState().tick).toBe(1)

  // the window passes, and the edit expires in another tab
  clock.now += 20
  await elsewhere.commit({ force: true })
  const second = await open()
  await second.whenSynced()
  expect(told).toEqual([`${first.id} expired`])
  second.dispose()

  // what the first tab does after it, on what it had read, gets in from a third one
  const later = update(() => {
    draft(tab).items.push("later")
  })!
  await tab.whenPersisted()
  const third = await open()
  await third.whenSynced()
  expect(third.getSyncedState().items).toEqual(["later"])

  connection.setOnline(true)
  await tab.whenSynced()
  expect(first.decision).toEqual({ kind: "unknown" })
  expect(later.decision).toEqual({ kind: "accepted" })
  expect(tab.getState().items).toEqual(["later"])
  expect(told).toEqual([`${first.id} expired`])
  for (const doc of [elsewhere, tab, third]) doc.dispose()
})
