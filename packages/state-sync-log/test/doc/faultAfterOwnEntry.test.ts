import { expect, it } from "vitest"
import {
  draft,
  StateSyncLogError,
  type StateSyncLogStop,
  StateSyncLogStore,
  update,
} from "../../src/index"
import { flakyConnection, loadDoc, recordStops, settle } from "../utils"

type State = { a?: boolean; b?: boolean }

// An own entry and, after it, one that breaks the validator are read in one batch: what was
// decided before the fault is said to its author.

it("settles the handle of an edit the log applied before a later entry broke the validator", async () => {
  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc<State>({ initialState: {} })
  const connA = flakyConnection(storeDoc)
  const stops: StateSyncLogStop[] = []
  const a = await loadDoc<State>({
    validate: (state) => {
      if (state.a && state.b) throw new Error("a bug in the validator")
    },
    connection: connA,
    autoCommit: false,
  })
  recordStops(a, stops)
  const b = await loadDoc<State>({
    connection: storeDoc.createConnection(),
    autoCommit: false,
  })
  await a.whenSynced()
  await b.whenSynced()

  // the append of A lands, its answer and its push are lost, and A is offline from then on
  const { append } = connA
  connA.loseNextAppendAnswer()
  connA.append = async (args) => {
    try {
      return await append(args)
    } catch (error) {
      connA.setOnline(false)
      throw error
    }
  }
  const handle = update(() => {
    draft(a).a = true
  })!
  const decided = handle.whenDecided().then(
    (decision) => ({ decision }),
    (error) => ({ error })
  )
  await settle()
  expect(b.getState()).toEqual({ a: true })
  expect(handle.decision).toBeNull()
  update(() => {
    draft(b).b = true
  })
  await b.whenSynced()

  // A reads both entries in one answer
  const { sync } = connA
  const batches: number[] = []
  connA.sync = async (args) => {
    const answer = await sync(args)
    if (answer.kind === "ok") batches.push(answer.entries.length)
    return answer
  }
  connA.setOnline(true)
  await expect.poll(() => a.getStatus().stopped).not.toBe(null)
  await settle()
  expect(batches).toContain(2)
  expect(a.getStatus().stopped?.reason).toBe("validatorFault")
  expect(stops.map((stop) => stop.reason)).toEqual(["validatorFault"])

  // the edit of A is in the document for everyone else
  expect(b.getState()).toEqual({ a: true, b: true })
  const outcome = await decided
  expect(outcome).toEqual({ decision: { kind: "accepted" } })
  expect(handle.decision).toEqual({ kind: "accepted" })
  expect(a.getStatus().pendingTxs).toBe(0)
  a.dispose()
  b.dispose()
})

it("leaves pending an edit of its own whose entry broke the validator", async () => {
  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc<State>({ initialState: {} })
  const connA = flakyConnection(storeDoc)
  let broken = false
  const a = await loadDoc<State>({
    validate: (state) => {
      if (broken && state.a && state.b) throw new Error("a bug in the validator")
    },
    connection: connA,
    autoCommit: false,
  })
  const b = await loadDoc<State>({
    connection: storeDoc.createConnection(),
    autoCommit: false,
  })
  await a.whenSynced()
  await b.whenSynced()

  // A goes offline, B writes, and then the append of A lands without A hearing of either
  const raw = storeDoc.createConnection()
  connA.append = async (args) => {
    connA.setOnline(false)
    update(() => {
      draft(b).b = true
    })
    await b.whenSynced()
    await raw.append(args)
    broken = true
    throw new StateSyncLogError("unavailable")
  }
  const handle = update(() => {
    draft(a).a = true
  })!
  const decided = handle.whenDecided().then(
    (decision) => ({ decision }),
    (error) => ({ error })
  )
  await expect.poll(() => b.getState()).toEqual({ a: true, b: true })

  // A reads the entry of B and then its own, which breaks its validator
  connA.setOnline(true)
  await expect.poll(() => a.getStatus().stopped?.reason).toBe("validatorFault")
  await settle()

  // not decided for A: it did not get to say what became of it
  const outcome = await decided
  expect(outcome).toMatchObject({ error: { code: "stopped" } })
  expect(handle.decision).toBeNull()
  expect(a.getStatus().pendingTxs).toBe(1)
  a.dispose()
  b.dispose()
})
