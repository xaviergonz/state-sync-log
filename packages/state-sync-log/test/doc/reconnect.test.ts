import { afterEach, expect, it, vi } from "vitest"
import {
  draft,
  type StateSyncLogConnection,
  StateSyncLogDoc,
  StateSyncLogError,
  type StateSyncLogPush,
  StateSyncLogStore,
  update,
} from "../../src/index"

type State = { a: number; b: number }

afterEach(() => {
  vi.useRealTimers()
})

const flush = async () => {
  for (let i = 0; i < 200; i++) await Promise.resolve()
}

/**
 * A connection that follows its contract, whose server can be slow to answer a read and can
 * answer one append with "unavailable" (a busy server, a storage hiccup, a call that timed out).
 */
function slowConnection(inner: StateSyncLogConnection) {
  const listeners = new Set<(push: StateSyncLogPush) => void>()
  inner.subscribe((push) => {
    for (const listener of [...listeners]) listener(push)
  })
  const control = {
    holdReads: false,
    releaseReads: [] as (() => void)[],
    failAppend: null as null | ((error?: StateSyncLogError) => void),
    holdAppend: false,
    failCommit: null as null | (() => void),
    holdCommit: false,
    push(push: StateSyncLogPush) {
      for (const listener of [...listeners]) listener(push)
    },
  }
  const connection: StateSyncLogConnection = {
    ...inner,
    sync: async (args) => {
      if (control.holdReads)
        await new Promise<void>((resolve) => control.releaseReads.push(resolve))
      return inner.sync(args)
    },
    append: (entries) => {
      if (!control.holdAppend) return inner.append(entries)
      control.holdAppend = false
      // not written, and refused later ("unavailable" unless told otherwise)
      return new Promise((_, reject) => {
        control.failAppend = (error = new StateSyncLogError("unavailable")) => reject(error)
      })
    },
    commit: (args) => {
      if (!control.holdCommit) return inner.commit(args)
      control.holdCommit = false
      // not registered, and refused later
      return new Promise((_, reject) => {
        control.failCommit = () => reject(new StateSyncLogError("unavailable"))
      })
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  return { connection, control }
}

/** A document loaded through a slow connection, with what is changed of it. */
async function setup(overrides: (inner: StateSyncLogConnection) => object = () => ({})) {
  vi.useFakeTimers()
  const store = new StateSyncLogStore()
  store.dispose()
  const storeDoc = await store.createDoc<State>({ initialState: { a: 0, b: 0 } })
  const { connection, control } = slowConnection(storeDoc.createConnection())
  const doc = await StateSyncLogDoc.load<State>({
    connection: { ...connection, ...overrides(connection) },
    autoCommit: false,
  })
  return { storeDoc, control, doc }
}

it("a document does not stay offline with a healthy connection", async () => {
  const { storeDoc, control, doc } = await setup()
  const other = await StateSyncLogDoc.load<State>({
    connection: storeDoc.createConnection(),
    autoCommit: false,
  })
  await flush()
  expect(doc.getStatus().connection).toBe("live")

  // 1. an edit whose append the server will refuse with "unavailable"
  control.holdAppend = true
  update(() => {
    draft(doc).a = 1
  })
  await flush()
  expect(control.failAppend).not.toBeNull()

  // 2. meanwhile the document catches up (a "behind" push), and the read is slow to answer
  control.holdReads = true
  control.push({ kind: "behind" })
  await flush()
  expect(control.releaseReads).toHaveLength(1)
  expect(doc.getStatus().connection).toBe("catchingUp")

  // 3. the append is refused: the document is offline, with a retry due in 500 ms
  control.failAppend!()
  await flush()
  expect(doc.getStatus().connection).toBe("offline")

  // 4. somebody else writes: the push takes the retry timer away ("the server is there")
  update(() => {
    draft(other).b = 1
  })
  await flush()

  // 5. the slow read is answered, and the catch-up ends well
  control.holdReads = false
  for (const release of control.releaseReads.splice(0)) release()
  await flush()

  // the connection works, nothing is in flight, and a minute goes by
  await vi.advanceTimersByTimeAsync(60_000)
  await flush()
  expect(doc.getStatus()).toMatchObject({ connection: "live", pendingTxs: 0 })
  expect(other.getState()).toEqual({ a: 1, b: 1 })
})

it("the failure of an append of a connection that was lost does not take offline the read of the next one", async () => {
  const { control, doc } = await setup()
  await flush()

  // 1. an append in flight through the first connection
  control.holdAppend = true
  update(() => {
    draft(doc).a = 1
  })
  await flush()
  expect(control.failAppend).not.toBeNull()

  // 2. the first connection is lost
  control.push({ kind: "disconnected" })
  await flush()
  expect(doc.getStatus().connection).toBe("offline")

  // 3. the second one opens, and the read it starts is slow to answer
  control.holdReads = true
  control.push({ kind: "behind" })
  await flush()
  expect(doc.getStatus().connection).toBe("catchingUp")

  // 4. the append of the first connection fails: it says nothing of the second one
  control.failAppend!()
  await flush()
  expect(doc.getStatus().connection).toBe("catchingUp")

  control.holdReads = false
  for (const release of control.releaseReads.splice(0)) release()
  await flush()
  expect(doc.getStatus()).toMatchObject({ connection: "live", pendingTxs: 0 })
  expect(doc.getSyncedState()).toEqual({ a: 1, b: 0 })
})

it("the failure of a commit of a connection that was lost does not take offline the read of the next one", async () => {
  const { control, doc } = await setup()
  update(() => {
    draft(doc).a = 1
  })
  await flush()

  // a commit in flight through a connection that is lost
  control.holdCommit = true
  const committed = doc.commit()
  await flush()
  expect(control.failCommit).not.toBeNull()
  control.push({ kind: "disconnected" })
  await flush()
  expect(doc.getStatus().connection).toBe("offline")

  // the next one opens, and the read it starts is slow to answer
  control.holdReads = true
  control.push({ kind: "behind" })
  await flush()
  control.failCommit!()
  await flush()
  expect(doc.getStatus().connection).toBe("catchingUp")

  // up to date again, the commit is made through it
  control.holdReads = false
  for (const release of control.releaseReads.splice(0)) release()
  await flush()
  await committed
  expect(doc.getStatus()).toMatchObject({ connection: "live", uncommittedEntries: 0 })
})

it("a commit whose upload outlived a lost connection is refused by the next one for good", async () => {
  const upload = Promise.withResolvers<void>()
  let commits = 0
  const { control, doc } = await setup((inner) => ({
    putBlobs: async (args: Parameters<StateSyncLogConnection["putBlobs"]>[0]) => {
      await upload.promise
      return inner.putBlobs(args)
    },
    commit: async () => {
      commits++
      throw new StateSyncLogError("invalidValue")
    },
  }))
  update(() => {
    draft(doc).a = 1
  })
  await flush()
  const committed = doc.commit()
  committed.catch(() => {})
  await flush()

  // the connection is lost and another one opens while the upload goes on
  control.push({ kind: "disconnected" })
  control.push({ kind: "behind" })
  await flush()
  expect(doc.getStatus().connection).toBe("live")
  upload.resolve()
  await flush()
  expect(doc.getStatus().stopped).toMatchObject({ reason: "refused" })
  expect(commits).toBe(1)
})

it("a late refusal for a version the server no longer requires does not stop the document", async () => {
  const { control, doc } = await setup()
  await flush()

  // the server required version 2 for a while (its push was lost), and refuses this append for
  // it; the answer is slow to come
  control.holdAppend = true
  update(() => {
    draft(doc).a = 1
  })
  await flush()
  expect(control.failAppend).not.toBeNull()

  // the requirement goes back to 1 before any upgrade, and the document reads and is up to date
  doc.resync()
  await flush()
  expect(doc.getStatus().connection).toBe("live")

  // the old refusal comes: the read that follows it says what the server requires now
  control.failAppend!(new StateSyncLogError("versionRequired", undefined, { requiredVersion: 2 }))
  await flush()
  expect(doc.getStatus()).toMatchObject({ connection: "live", pendingTxs: 0, stopped: null })
  expect(doc.getSyncedState()).toEqual({ a: 1, b: 0 })
})
