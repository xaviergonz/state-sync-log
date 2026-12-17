import { expect, it } from "vitest"
import {
  draft,
  type StateSyncLogConnection,
  type StateSyncLogDoc,
  StateSyncLogStore,
  update,
} from "../../src/index"
import {
  appendArgs,
  backupOf,
  headOf,
  loadDoc,
  recordHeard,
  restoreBackup,
  settle,
  writerOf,
} from "../utils"

type State = { items: string[] }

const options = { autoCommit: false as const }

async function setup() {
  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc<State>({ initialState: { items: [] } })
  const backup = backupOf(store)
  const add = (doc: StateSyncLogDoc<State>, item: string) =>
    update(() => {
      draft(doc).items.push(item)
    })
  return { store, storeDoc, backup, add }
}

/** A connection that is told nothing when the store is restored under it. */
function deafToBehind(inner: StateSyncLogConnection): StateSyncLogConnection {
  return {
    ...inner,
    subscribe: (listener) =>
      inner.subscribe((push) => {
        if (push.kind !== "behind") {
          listener(push)
        }
      }),
  }
}

it("a client whose connection outlives a restore reads, and stops", async () => {
  const { store, storeDoc, backup, add } = await setup()
  const x = await loadDoc<State>({ ...options, connection: storeDoc.createConnection() })
  const faults: string[] = []
  recordHeard(x, faults)
  add(x, "old")
  await x.whenSynced()

  // restored, and the connection of X goes on as if nothing had happened
  await restoreBackup(store, backup)
  await settle()
  expect(faults).toEqual(["historyReplaced"])
  expect(x.getStatus().stopped?.reason).toBe("historyReplaced")
  expect(x.getSyncedState()).toEqual({ items: ["old"] })

  // loaded again, it ends up as the others
  const z = await loadDoc<State>({ ...options, connection: storeDoc.createConnection() })
  add(z, "new")
  await z.whenSynced()
  x.dispose()
  const again = await loadDoc<State>({ ...options, connection: storeDoc.createConnection() })
  add(again, "x")
  await again.whenSynced()
  await settle()
  expect(again.getSyncedState()).toEqual({ items: ["new", "x"] })
  expect(z.getSyncedState()).toEqual({ items: ["new", "x"] })
})

it("a write for the store there was before a restore is not taken", async () => {
  const { store, storeDoc, backup, add } = await setup()
  const x = await loadDoc<State>({
    ...options,
    connection: deafToBehind(storeDoc.createConnection()),
  })
  const faults: string[] = []
  recordHeard(x, faults)
  add(x, "old")
  await x.whenSynced()

  await restoreBackup(store, backup)
  const z = await loadDoc<State>({ ...options, connection: storeDoc.createConnection() })
  add(z, "new")
  await z.whenSynced()
  await settle()
  // X has heard nothing of the restore: it has the entry at the index Z wrote its own at
  expect(faults).toEqual([])
  expect(x.getSyncedState()).toEqual({ items: ["old"] })

  // what it writes is for the store it knew: refused, and the read that follows tells it
  const tx = add(x, "x")
  await expect.poll(() => faults, { timeout: 5000 }).toEqual(["historyReplaced"])
  await settle()
  expect((await storeDoc.readCommittedState()).lastIndex).toBe(1)
  expect(x.getStatus().stopped?.reason).toBe("historyReplaced")
  expect(tx?.decision).toEqual({ kind: "rejected", reason: "discarded" })
  expect(z.getSyncedState()).toEqual({ items: ["new"] })
})

it("the store refuses an append and a commit that are for another generation", async () => {
  const { store, storeDoc } = await setup()
  const connection = storeDoc.createConnection()
  const before = await writerOf(store)
  await connection.append(await appendArgs(store, [new Uint8Array([1])]))
  await store.resetGeneration()

  const entries = [new Uint8Array([2])]
  const stale = { ...(await appendArgs(store, entries)), ...before }
  await expect(connection.append(stale)).rejects.toMatchObject({
    code: "historyMismatch",
  })
  const head = (await storeDoc.readCommittedState()).headVersion
  const commit = {
    expectedHeadVersion: head,
    root: (await headOf(connection)).root,
    through: 1,
    keep: [],
    drop: [],
  }
  await expect(connection.commit({ ...before, ...commit })).rejects.toMatchObject({
    code: "historyMismatch",
  })
  expect(await storeDoc.readCommittedState()).toMatchObject({ lastIndex: 1, headVersion: head })

  // and takes the ones for the generation it is of
  expect(await connection.append(await appendArgs(store, entries))).toMatchObject({
    kind: "ok",
    receipt: { seq: 1, index: 2 },
  })
})
