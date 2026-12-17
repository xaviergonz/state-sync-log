import { expect, it } from "vitest"
import type {
  StateSyncLogConnection,
  StateSyncLogPush,
  StateSyncLogSyncArgs,
  StateSyncLogSyncResult,
} from "../../src/index"
import { createTestStore, loadDoc, settle, writeHistoryOf } from "../utils"

/** A connection whose sync answers and pushes the test hands over itself. */
function manual(inner: StateSyncLogConnection) {
  const listeners = new Set<(push: StateSyncLogPush) => void>()
  const log: string[] = []
  const asked: StateSyncLogSyncArgs[] = []
  let syncs = 0
  let hold: ((n: number) => PromiseWithResolvers<StateSyncLogSyncResult> | null) | null = null
  const connection: StateSyncLogConnection = {
    ...inner,
    docId: inner.docId,
    sync(args: StateSyncLogSyncArgs) {
      const n = ++syncs
      asked.push(args)
      log.push(`sync#${n}`)
      const held = hold?.(n) ?? null
      return held ? held.promise : inner.sync(args)
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  return {
    connection,
    log,
    asked,
    push: (push: StateSyncLogPush) => {
      for (const l of [...listeners]) l(push)
    },
    holdSync: (f: typeof hold) => {
      hold = f
    },
  }
}

it("a cold load that fails for a lost connection asks nothing more of the connection", async () => {
  const { store } = createTestStore()
  const sd = await store.createDoc({ initialState: { n: 0 } })
  const inner = sd.createConnection()
  const m = manual(inner)
  const first = Promise.withResolvers<StateSyncLogSyncResult>()
  const second = Promise.withResolvers<StateSyncLogSyncResult>()
  m.holdSync((n) => (n === 1 ? first : n === 2 ? second : null))
  const loading = loadDoc({ connection: m.connection, autoCommit: false })
  let outcome = "pending"
  loading.then(
    () => (outcome = "resolved"),
    (e) => (outcome = `rejected:${e.code}`)
  )
  await settle()
  expect(m.log).toEqual(["sync#1"])
  // a push while the first answer is on its way: the read asks once more after it
  m.push({ kind: "head", headVersion: 1, incarnation: (await writeHistoryOf(sd)).incarnation })
  first.resolve(
    await inner.sync({ version: 1, write: false, at: "head", clients: [], limit: 1000 })
  )
  await settle()
  // the head is in (there is a state), the load has not resolved: the second sync is in flight
  expect(m.log).toEqual(["sync#1", "sync#2"])
  expect(outcome).toBe("pending")
  const answer = await inner.sync({
    version: 1,
    write: false,
    at: "head",
    clients: [],
    limit: 1000,
  })
  // one step: the answer lands and the transport says it is gone
  second.resolve(answer)
  m.push({ kind: "disconnected" })
  m.log.push("load rejected (failLoad ran inside the push)")
  await settle()
  expect(outcome).toBe("rejected:unavailable")
  expect(m.log.at(-1)).toBe("load rejected (failLoad ran inside the push)")
})
