import { expect, it } from "vitest"
import {
  draft,
  failValidation,
  isStateSyncLogError,
  StateSyncLogDoc,
  type StateSyncLogSchema,
  type StateSyncLogStoreDoc,
  update,
} from "../../src/index"
import { createTestStore, MemoryLocalPersistence, settle } from "../utils"

// An application that ships the rules of two versions and opens a document with the ones a flag
// says: when somebody opens it with the later ones, the others close it and open it again with
// those, with no new code to load.

type State = { values: number[] }

const schemas: Record<number, StateSyncLogSchema<State>> = {
  1: { version: 1 },
  2: {
    version: 2,
    validate: (state) => {
      if (state.values.length > 3) failValidation("at most 3 values")
    },
  },
}

const add = (doc: StateSyncLogDoc<State>, value: number) =>
  update(() => {
    draft(doc).values.push(value)
  })

/** Opens the document with the rules of `flag`, and with later ones when it requires them. */
async function openApp(storeDoc: StateSyncLogStoreDoc, flag: number) {
  const persistence = new MemoryLocalPersistence()
  const versions: number[] = []
  const open = async (version: number) => {
    versions.push(version)
    const connection = storeDoc.createConnection()
    const doc = await StateSyncLogDoc.load<State>({
      connection,
      persistence,
      autoCommit: false,
      ...schemas[version],
    })
    return { doc, connection }
  }
  const opened = await open(flag).catch((error: unknown) => {
    if (!isStateSyncLogError(error, "versionRequired")) throw error
    return open(error.requiredVersion!)
  })
  const app = { ...opened, versions, switchToRequired }
  async function switchToRequired() {
    const { stopped } = app.doc.getStatus()
    if (stopped?.reason !== "versionRequired") throw new Error("it was not stopped")
    await app.doc.whenPersisted()
    app.doc.dispose()
    Object.assign(app, await open(stopped.requiredVersion!))
  }
  return app
}

it("a client that holds the later rules too goes on with them, and keeps what it had not sent", async () => {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc<State>({ initialState: { values: [] } })
  const ana = await openApp(storeDoc, 1)
  add(ana.doc, 1)
  await ana.doc.whenSynced()
  // an edit that never gets to the server
  ana.connection.append = () => new Promise(() => {})
  add(ana.doc, 2)

  const bob = await openApp(storeDoc, 2)
  await settle()
  await ana.switchToRequired()
  await ana.doc.whenSynced()
  await bob.doc.whenSynced()
  expect(ana.versions).toEqual([1, 2])
  expect(ana.doc.getSyncedState().values).toEqual([1, 2])
  expect(bob.doc.getSyncedState().values).toEqual([1, 2])

  // the later rules are the ones in force for it
  add(ana.doc, 3)
  expect(() => add(ana.doc, 4)).toThrow("at most 3 values")
  await ana.doc.whenSynced()

  // one that opens it with the earlier rules is told which ones it takes
  const late = await openApp(storeDoc, 1)
  expect(late.versions).toEqual([1, 2])
  expect(late.doc.getState().values).toEqual([1, 2, 3])
})
