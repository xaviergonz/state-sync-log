import { expect, it } from "vitest"
import {
  type StateSyncLogEphemeralPush,
  StateSyncLogError,
  StateSyncLogStore,
} from "../../src/index"

const bytes = (...values: number[]) => new Uint8Array(values)

async function storeWith(options: ConstructorParameters<typeof StateSyncLogStore>[0] = {}) {
  const store = new StateSyncLogStore(options)
  const storeDoc = await store.createDoc({ initialState: {}, docId: "d" })
  return { store, storeDoc }
}

/** Joins as `sessionId`, and keeps what it is pushed. */
function joined(
  connection: ReturnType<Awaited<ReturnType<typeof storeWith>>["storeDoc"]["createConnection"]>,
  sessionId: string
) {
  const pushes: StateSyncLogEphemeralPush[] = []
  const membership = connection.joinEphemeral(sessionId, (push) => pushes.push(push))
  return { pushes, ...membership }
}

it("gives a session that joins all there is, after the join returns, and the others what it shows", async () => {
  const { store, storeDoc } = await storeWith()
  const ana = joined(storeDoc.createConnection(), "ana")
  expect(ana.pushes).toEqual([])
  await Promise.resolve()
  expect(ana.pushes).toEqual([{ kind: "all", values: [] }])
  ana.show("cursor", bytes(1))

  const luis = joined(storeDoc.createConnection({ readOnly: true }), "luis")
  // shown in the same step: after the list, never lost between the two
  ana.show("cursor", bytes(2))
  expect(luis.pushes).toEqual([])
  await Promise.resolve()
  expect(luis.pushes).toEqual([
    { kind: "all", values: [{ sessionId: "ana", key: "cursor", bytes: bytes(1) }] },
    { kind: "value", sessionId: "ana", key: "cursor", bytes: bytes(2) },
  ])
  // a session is never pushed what it shows itself
  expect(ana.pushes).toEqual([{ kind: "all", values: [] }])

  luis.show("cursor", bytes(3))
  luis.show("cursor", null)
  expect(ana.pushes.slice(1)).toEqual([
    { kind: "value", sessionId: "luis", key: "cursor", bytes: bytes(3) },
    { kind: "value", sessionId: "luis", key: "cursor", bytes: null },
  ])
  // taking back what is not shown changes nothing, and tells nobody
  luis.show("cursor", null)
  expect(ana.pushes).toHaveLength(3)

  luis.leave(true)
  luis.leave(false)
  expect(ana.pushes.slice(3)).toEqual([{ kind: "left", sessionId: "luis", lost: true }])
  store.dispose()
})

it("ignores what goes over the limits it announces in sync", async () => {
  const { store, storeDoc } = await storeWith({
    maxEphemeralStateBytes: 2,
    maxEphemeralStateKeys: 2,
  })
  const connection = storeDoc.createConnection()
  const answer = await connection.sync({
    version: 1,
    write: false,
    at: "head",
    limit: 1,
    clients: [],
  })
  expect(answer).toMatchObject({ maxEphemeralStateBytes: 2, maxEphemeralStateKeys: 2 })

  const ana = joined(connection, "ana")
  const luis = joined(storeDoc.createConnection(), "luis")
  ana.show("a", bytes(1, 2, 3))
  ana.show("a", bytes(1, 2))
  ana.show("b", bytes(1))
  ana.show("c", bytes(1))
  // a key over 256 characters, or empty
  ana.show("k".repeat(257), bytes(1))
  ana.show("", bytes(1))
  // another key after taking one back always fits
  ana.show("b", null)
  ana.show("c", bytes(1))
  await Promise.resolve()
  expect(luis.pushes).toEqual([
    { kind: "all", values: [] },
    { kind: "value", sessionId: "ana", key: "a", bytes: bytes(1, 2) },
    { kind: "value", sessionId: "ana", key: "b", bytes: bytes(1) },
    { kind: "value", sessionId: "ana", key: "b", bytes: null },
    { kind: "value", sessionId: "ana", key: "c", bytes: bytes(1) },
  ])
  store.dispose()
})

it("leaves out the limits that are the defaults from the answer of sync", async () => {
  const { store, storeDoc } = await storeWith()
  const answer = await storeDoc
    .createConnection()
    .sync({ version: 1, write: false, at: "head", limit: 1, clients: [] })
  expect(answer).not.toHaveProperty("maxEphemeralStateBytes")
  expect(answer).not.toHaveProperty("maxEphemeralStateKeys")
  store.dispose()
})

it("lets a join with the same session replace the earlier one, keeping its values", async () => {
  const { store, storeDoc } = await storeWith()
  const watcher = joined(storeDoc.createConnection(), "watcher")
  const old = joined(storeDoc.createConnection(), "ana")
  old.show("users", bytes(1))
  const again = joined(storeDoc.createConnection(), "ana")
  await Promise.resolve()
  expect(again.pushes).toEqual([
    { kind: "all", values: [{ sessionId: "ana", key: "users", bytes: bytes(1) }] },
  ])
  // the earlier join is told, and ignored from then on
  old.show("users", bytes(9))
  old.leave(true)
  watcher.show("users", bytes(2))
  expect(old.pushes).toEqual([{ kind: "replaced" }])
  expect(watcher.pushes).toEqual([
    { kind: "all", values: [] },
    { kind: "value", sessionId: "ana", key: "users", bytes: bytes(1) },
  ])
  again.leave(false)
  expect(watcher.pushes.at(-1)).toEqual({ kind: "left", sessionId: "ana", lost: false })
  store.dispose()
})

it("refuses a session id that is empty or longer than 256 characters", async () => {
  const { store, storeDoc } = await storeWith()
  const connection = storeDoc.createConnection()
  for (const sessionId of ["", "s".repeat(257), 3 as never]) {
    expect(() => connection.joinEphemeral(sessionId, () => {})).toThrow(StateSyncLogError)
  }
  expect(() => connection.joinEphemeral("s".repeat(256), () => {})).not.toThrow()
  store.dispose()
})

it("refuses limits that are not positive integers", () => {
  expect(() => new StateSyncLogStore({ maxEphemeralStateKeys: 0 })).toThrow(TypeError)
  expect(() => new StateSyncLogStore({ maxEphemeralStateBytes: 1.5 })).toThrow(TypeError)
})
