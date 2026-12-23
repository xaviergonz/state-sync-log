import { expect, it, vi } from "vitest"
import {
  draft,
  type StateSyncLogConnection,
  type StateSyncLogDoc,
  StateSyncLogError,
  update,
} from "../../src/index"
import { createTestStore, loadDoc, MemoryLocalPersistence, settle } from "../utils"

// A client that reads the log while others write to it gets to the tip: what is pushed during a
// read is taken after its answer, and the log is not asked for once more because of it.

type State = { theirs: number; mine: number }

const initialState: State = { theirs: 0, mine: 0 }

const open = (connection: StateSyncLogConnection) =>
  loadDoc<State>({ connection, autoCommit: false })

async function write(doc: StateSyncLogDoc<State>, value: number): Promise<void> {
  update(() => {
    draft(doc).theirs = value
  })
  await doc.whenSynced()
}

/** Runs `run` after the store has answered each `sync` and before the client hears the answer. */
function beforeEachAnswer(
  connection: StateSyncLogConnection,
  run: (read: number) => Promise<void>
): { reads: number } {
  const count = { reads: 0 }
  const { sync } = connection
  connection.sync = async (args) => {
    const answer = await sync(args)
    await run(++count.reads)
    return answer
  }
  return count
}

it("an edit is sent although somebody writes during every read", async () => {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc<State>({ initialState })
  const connection = storeDoc.createConnection()
  const other = await open(storeDoc.createConnection())
  const doc = await open(connection)
  const count = beforeEachAnswer(connection, async (read) => {
    if (read === 1) {
      update(() => {
        draft(doc).mine = 1
      })
    }
    if (read <= 100) {
      await write(other, read + 1)
    }
  })
  let readsBeforeSending = -1
  const { append } = connection
  connection.append = (args) => {
    readsBeforeSending = count.reads
    return append(args)
  }

  // a commit of somebody else makes the client read
  await write(other, 1)
  await other.commit()
  await doc.whenSynced()

  expect(readsBeforeSending).toBeGreaterThan(0)
  expect(readsBeforeSending).toBeLessThan(5)
  await settle()
  expect(doc.getState()).toEqual(other.getState())
  expect(doc.getState().mine).toBe(1)
  doc.dispose()
  other.dispose()
})

it("a load ends although somebody writes during every read", async () => {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc<State>({ initialState })
  const connection = storeDoc.createConnection()
  const other = await open(storeDoc.createConnection())
  const count = beforeEachAnswer(connection, async (read) => {
    if (read <= 100) {
      await write(other, read)
    }
  })

  const doc = await open(connection)

  expect(count.reads).toBeLessThan(5)
  await settle()
  expect(doc.getState()).toEqual(other.getState())
  doc.dispose()
  other.dispose()
})

it("one read is enough for what is pushed while it runs and its answer has", async () => {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc<State>({ initialState })
  const connection = storeDoc.createConnection()
  const other = await open(storeDoc.createConnection())
  const doc = await open(connection)
  const gate = Promise.withResolvers<void>()
  let reads = 0
  const { sync } = connection
  connection.sync = async (args) => {
    reads++
    await gate.promise
    return sync(args)
  }

  await write(other, 1)
  await other.commit()
  await settle()
  for (let value = 2; value < 6; value++) {
    await write(other, value)
  }
  gate.resolve()
  await settle()

  expect(doc.getStatus().connection).toBe("live")
  expect(doc.getState().theirs).toBe(5)
  expect(reads).toBe(1)
  doc.dispose()
  other.dispose()
})

it("what is pushed during a read is shown in one change, however many pushes it came in", async () => {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc<State>({ initialState })
  const connection = storeDoc.createConnection()
  const other = await open(storeDoc.createConnection())
  const doc = await open(connection)
  beforeEachAnswer(connection, async () => {
    for (let value = 1; value <= 20; value++) {
      await write(other, value)
    }
  })
  const shown: number[] = []
  doc.subscribe((state) => {
    shown.push(state.theirs)
  })

  doc.resync()
  await settle()

  expect(doc.getStatus().connection).toBe("live")
  expect(shown).toEqual([20])
  doc.dispose()
  other.dispose()
})

it("a read that fails is tried again at once if something was pushed while it ran", async () => {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc<State>({ initialState })
  const connection = storeDoc.createConnection()
  const other = await open(storeDoc.createConnection())
  const doc = await open(connection)
  beforeEachAnswer(connection, async (read) => {
    if (read === 1) {
      await write(other, 1)
      throw new StateSyncLogError("unavailable", "no answer in time")
    }
  })

  doc.resync()
  await settle()

  expect(doc.getStatus().connection).toBe("live")
  expect(doc.getState().theirs).toBe(1)
  doc.dispose()
  other.dispose()
})

it("a read that keeps failing waits longer each time, though others write all the time", async () => {
  vi.useFakeTimers()
  try {
    const { store } = createTestStore()
    const storeDoc = await store.createDoc<State>({ initialState })
    const connection = storeDoc.createConnection()
    const other = await open(storeDoc.createConnection())
    const doc = await open(connection)
    let reads = 0
    const { sync } = connection
    connection.sync = async () => {
      reads++
      await new Promise((resolve) => setTimeout(resolve, 20))
      throw new StateSyncLogError("unavailable", "too busy")
    }

    doc.resync()
    for (let value = 1; value <= 600; value++) {
      await write(other, value)
      await vi.advanceTimersByTimeAsync(10)
    }

    // in 6 s: the first, the one at once after it, and the ones after 1, 2 and 4 s at most
    expect(reads).toBeLessThanOrEqual(5)
    connection.sync = sync
    await vi.advanceTimersByTimeAsync(30_000)
    expect(doc.getStatus().connection).toBe("live")
    expect(doc.getState().theirs).toBe(600)
    doc.dispose()
    other.dispose()
  } finally {
    vi.useRealTimers()
  }
})

it("an append that keeps failing waits longer each time, though reads work and others write", async () => {
  vi.useFakeTimers()
  try {
    const { store } = createTestStore()
    const storeDoc = await store.createDoc<State>({ initialState })
    const connection = storeDoc.createConnection()
    const other = await open(storeDoc.createConnection())
    const doc = await open(connection)
    let appends = 0
    const { append } = connection
    connection.append = async () => {
      appends++
      await new Promise((resolve) => setTimeout(resolve, 20))
      throw new StateSyncLogError("unavailable", "too busy")
    }

    update(() => {
      draft(doc).mine = 1
    })
    for (let value = 1; value <= 600; value++) {
      await write(other, value)
      await vi.advanceTimersByTimeAsync(10)
    }

    // in 6 s: the first, the one at once after it, and the ones after 1, 2 and 4 s at most
    expect(appends).toBeLessThanOrEqual(5)
    connection.append = append
    await vi.advanceTimersByTimeAsync(30_000)
    expect(doc.getStatus()).toMatchObject({ connection: "live", pendingTxs: 0 })
    expect(other.getState()).toEqual({ theirs: 600, mine: 1 })
    doc.dispose()
    other.dispose()
  } finally {
    vi.useRealTimers()
  }
})

it("an edit whose entry is pushed during the read that says the client may not write is not discarded", async () => {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc<State>({ initialState })
  const connection = storeDoc.createConnection()
  const discarded: string[] = []
  const doc = await loadDoc<State>({
    connection,
    autoCommit: false,
    beforeDiscardLocalChanges: (info) => {
      discarded.push(info.reason)
    },
  })
  const { append, sync } = connection
  // the call of the append fails, and it gets to the store later: once the read was answered
  let late: (() => Promise<unknown>) | null = null
  connection.append = async (args) => {
    late = () => append(args)
    throw new StateSyncLogError("unavailable", "the connection was lost")
  }
  connection.sync = async (args) => {
    const answer = await sync(args)
    await late?.()
    late = null
    return answer.kind === "ok" ? { ...answer, readOnly: true } : answer
  }

  update(() => {
    draft(doc).mine = 1
  })
  await settle()
  doc.resync()
  await settle()

  expect(doc.getStatus()).toMatchObject({ connection: "live", readOnly: true, pendingTxs: 0 })
  expect(doc.getState().mine).toBe(1)
  expect(discarded).toEqual([])
  doc.dispose()
})

it("a client does not download the head it committed when entries follow it", async () => {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc<State>({ initialState })
  const connection = storeDoc.createConnection()
  const other = await open(storeDoc.createConnection())
  const doc = await open(connection)
  update(() => {
    draft(doc).mine = 1
  })
  await doc.whenSynced()

  const commitGate = Promise.withResolvers<void>()
  const answerGate = Promise.withResolvers<void>()
  const syncGate = Promise.withResolvers<void>()
  let downloads = 0
  const { commit, sync, getBlobs } = connection
  connection.commit = async (args) => {
    await commitGate.promise
    const answer = await commit(args)
    await answerGate.promise
    return answer
  }
  connection.sync = async (args) => {
    await syncGate.promise
    return sync(args)
  }
  connection.getBlobs = (keys) => {
    downloads++
    return getBlobs(keys)
  }

  const committing = doc.commit()
  await settle()
  await write(other, 2)
  await settle()
  commitGate.resolve()
  await settle()
  answerGate.resolve()
  await committing
  syncGate.resolve()
  await settle()

  expect(doc.getStatus()).toMatchObject({ connection: "live", uncommittedEntries: 1 })
  expect(doc.getState()).toEqual({ theirs: 2, mine: 1 })
  expect(downloads).toBe(0)
  doc.dispose()
  other.dispose()
})

it("an entry pushed while the read waits for the local storage is not lost", async () => {
  const { store } = createTestStore()
  const storeDoc = await store.createDoc<State>({ initialState })
  const persistence = new MemoryLocalPersistence()
  const openStored = () =>
    loadDoc<State>({ connection: storeDoc.createConnection(), autoCommit: false, persistence })
  const first = await openStored()
  await first.whenSynced()
  await first.whenPersisted()
  first.dispose()
  await settle()
  // a record of another history, which the next read deletes before it ends
  persistence.addHeadOfHistory(storeDoc.docId, "another/history")

  const entered = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  const persist = persistence.write.bind(persistence)
  persistence.write = async (docId, request) => {
    if (request.read === "records") {
      entered.resolve()
      await gate.promise
    }
    return persist(docId, request)
  }
  const other = await open(storeDoc.createConnection())
  const loading = openStored()
  await entered.promise
  await write(other, 1)
  gate.resolve()
  const doc = await loading
  await settle()

  expect(doc.getStatus().connection).toBe("live")
  expect(doc.getState().theirs).toBe(1)
  doc.dispose()
  other.dispose()
})

it("the log is read again when more is pushed during a read than is kept", async () => {
  type Text = { text: string; n: number }
  const { store } = createTestStore()
  const storeDoc = await store.createDoc<Text>({ initialState: { text: "", n: 0 } })
  const connection = storeDoc.createConnection()
  const other = await loadDoc<Text>({
    connection: storeDoc.createConnection(),
    autoCommit: false,
  })
  const doc = await loadDoc<Text>({ connection, autoCommit: false })
  const count = beforeEachAnswer(connection, async (read) => {
    if (read > 1) {
      return
    }
    for (let n = 1; n <= 12; n++) {
      update(() => {
        draft(other).text = String(n % 10).repeat(500_000)
        draft(other).n = n
      })
      await other.whenSynced()
    }
  })

  doc.resync()
  await settle()
  await doc.whenSynced()

  // the 6 MB come in an answer of two pages
  expect(count.reads).toBe(3)
  expect(doc.getState()).toEqual(other.getState())
  expect(doc.getState().n).toBe(12)
  doc.dispose()
  other.dispose()
})
