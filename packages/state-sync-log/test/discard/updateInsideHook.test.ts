import { expect, it } from "vitest"
import type { StateSyncLogConnection, StateSyncLogPush } from "../../src/contracts/connection"
import { parseLocalKey } from "../../src/doc/localRecords"
import {
  draft,
  StateSyncLogDoc,
  StateSyncLogError,
  StateSyncLogStore,
  update,
} from "../../src/index"
import {
  appendArgs,
  createTestStore,
  flakyConnection,
  forgetIdleWriters,
  handTx,
  MemoryLocalPersistence,
  settle,
} from "../utils"

it("an edit made again from beforeDiscardLocalChanges is not lost", async () => {
  let now = 1000
  const store = new StateSyncLogStore({ now: () => now, offlineWindowMs: 100 })
  const storeDoc = await store.createDoc<{ title: string; status: string }>({
    initialState: { title: "init", status: "todo" },
  })
  const raw = storeDoc.createConnection()
  let online = true
  const listeners = new Set<(p: StateSyncLogPush) => void>()
  const guard =
    <A extends unknown[], R>(fn: (...a: A) => Promise<R>) =>
    (...a: A) =>
      online ? fn(...a) : Promise.reject(new StateSyncLogError("unavailable"))
  const conn: StateSyncLogConnection = {
    docId: raw.docId,
    sync: guard(raw.sync),
    append: guard(raw.append),
    commit: guard(raw.commit),
    putBlobs: guard(raw.putBlobs),
    touchBlobs: guard(raw.touchBlobs),
    getBlobs: guard(raw.getBlobs),
    joinEphemeral: raw.joinEphemeral,
    subscribe: (l) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
  }
  let doc!: StateSyncLogDoc<{ title: string; status: string }>
  let reappliedResult: unknown = "unset"

  doc = await StateSyncLogDoc.load({
    connection: conn,
    autoCommit: false,
    beforeDiscardLocalChanges: (info) => {
      reappliedResult = update(() => {
        draft(doc).title = info.optimisticState!.title
      })
    },
  })
  try {
    online = false
    for (const l of listeners) l({ kind: "disconnected" })
    update(() => {
      draft(doc).title = "my-offline-title"
    })
    await storeDoc.createConnection().append(
      await appendArgs(store, [
        handTx({
          client: "other",
          seq: 1,
          ops: [{ kind: "set", path: [], key: "status", value: "done" }],
          ver: 1,
        }),
      ])
    )
    now += 200
    await forgetIdleWriters(storeDoc)
    online = true
    for (const l of listeners) l({ kind: "behind" })
    await doc.whenSynced()

    expect(reappliedResult).not.toBeNull()
    await doc.whenSynced()
    expect(doc.getSyncedState().title).toBe("my-offline-title")
  } finally {
    doc.dispose()
    store.dispose()
  }
})

it("the stored records of discarded edits are gone whatever the hook returns", async () => {
  const { store, clock } = createTestStore(100)
  const storeDoc = await store.createDoc<{ title: string }>({
    initialState: { title: "init" },
  })
  const persistence = new MemoryLocalPersistence()
  const connection = flakyConnection(storeDoc)
  let hooks = 0
  const doc = await StateSyncLogDoc.load<{ title: string }>({
    connection,
    persistence,
    autoCommit: false,
    beforeDiscardLocalChanges: () => {
      hooks++
      // still at it when the test ends
      return new Promise<void>(() => {}) as unknown as void
    },
  })
  const outbox = () =>
    persistence.keys(storeDoc.docId).filter((key) => parseLocalKey(key)?.kind === "outbox")
  connection.setOnline(false)
  const tx = update(() => {
    draft(doc).title = "offline"
  })
  await doc.whenPersisted()
  const stored = outbox()
  expect(stored.length).toBeGreaterThan(0)

  await storeDoc.createConnection().append(
    await appendArgs(store, [
      handTx({
        client: "other",
        seq: 1,
        ops: [{ kind: "set", path: [], key: "title", value: "theirs" }],
        ver: 1,
      }),
    ])
  )
  clock.now += 200
  await forgetIdleWriters(storeDoc)
  connection.setOnline(true)
  await settle()
  // out of the document, decided, and off the disk: the application has what it was given
  expect(hooks).toBe(1)
  expect(doc.getState().title).toBe("theirs")
  expect(tx?.decision).toEqual({ kind: "rejected", reason: "discarded" })
  await doc.whenPersisted()
  expect(outbox()).toEqual([])
  doc.dispose()
  store.dispose()
})
