import { afterEach, beforeEach, expect, it, vi } from "vitest"
import {
  StateSyncLogError,
  StateSyncLogMemoryStoreStorage,
  StateSyncLogStore,
} from "../../src/index"
import {
  StateSyncLogProtocolServer,
  type StateSyncLogProtocolServerStore,
} from "../../src/protocol/server"
import { type ClientWireMessage, encodeMessage } from "../../src/protocol/wire"
import { createLink, sentMessages } from "../protocol/testLink"
import { failingFirstJoin, pass, sessionsInStore, storeValues } from "./network"

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

const DOC = "doc"

/** A server on a raw channel: what it sends is kept, and messages are sent to it by hand. */
function serve(
  store: StateSyncLogProtocolServerStore,
  access?: (docId: string) => Promise<object>
) {
  const channel = createLink().server
  const server = new StateSyncLogProtocolServer({ store, access, channel })
  return {
    server,
    lists: () => sentMessages(channel).filter((m) => m?.type === "ephemeral").length,
    unjoined: () => sentMessages(channel).filter((m) => m?.type === "unjoined"),
    send(message: ClientWireMessage) {
      channel.receive(encodeMessage(message))
    },
  }
}

/** The other one keeps talking while `silent` is given up as lost. */
async function giveUp(talking: { send(message: ClientWireMessage): void }) {
  for (let i = 0; i < 5; i++) {
    talking.send({ type: "ping" })
    await pass(30_000)
  }
}

it("lets go of the document of a lost join that another connection took", async () => {
  const store = new StateSyncLogStore({ storage: new StateSyncLogMemoryStoreStorage() })
  const a = serve(store)
  const b = serve(store)
  const docsOfA = (a.server as unknown as { docs: Map<string, unknown> }).docs

  // A subscribes and joins, then unsubscribes: the document is kept while the session is joined
  a.send({ type: "subscribe", docId: DOC, attempt: 1 })
  a.send({ type: "join", docId: DOC, sessionId: "s1" })
  await pass()
  a.send({ type: "unsubscribe", docId: DOC })
  await pass()
  expect(docsOfA.has(DOC)).toBe(true)

  // A is given up as lost (its join is dropped), and the session joins through B
  await giveUp(b)
  b.send({ type: "join", docId: DOC, sessionId: "s1" })
  await pass()
  expect(a.lists()).toBe(1)
  expect(docsOfA.has(DOC)).toBe(false)
})

/** What the store keeps of `DOC`'s ephemeral state, as seen by a fresh connection. */
async function shown(store: StateSyncLogStore) {
  return (await storeValues(store, DOC)).map((v) => [v.sessionId, [...v.bytes]])
}

it("joins again at its next ping a client given up before its document opened", async () => {
  const store = new StateSyncLogStore({ storage: new StateSyncLogMemoryStoreStorage() })
  let open: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    open = resolve
  })
  const a = serve(store, async () => {
    await gate
    return {}
  })
  const b = serve(store)

  // A joins, but its document is still opening when A is given up
  a.send({ type: "join", docId: DOC, sessionId: "s1" })
  await giveUp(b)
  open()
  await pass()
  expect(a.lists()).toBe(0)

  // the server does not join it again by itself: the ping of its client does
  expect(a.unjoined()).toEqual([])
  a.send({ type: "ping" })
  await pass()
  expect(a.lists()).toBe(0)
  a.send({ type: "ping", joins: [DOC, "s1"] })
  await pass()
  expect(a.lists()).toBe(1)
})

it("does not take back from another connection a session whose document it opens again", async () => {
  const store = new StateSyncLogStore({ storage: new StateSyncLogMemoryStoreStorage() })
  let gate: Promise<void> | null = null
  const a = serve(store, async () => {
    if (gate !== null) await gate
    return {}
  })
  const b = serve(store)

  a.send({ type: "join", docId: DOC, sessionId: "s1" })
  await pass()
  expect(a.lists()).toBe(1)

  // A's entry is let go of (a sync of an id with no document), and opening it again waits
  let open: () => void = () => {}
  gate = new Promise((resolve) => {
    open = resolve
  })
  a.send({
    type: "request",
    id: 1,
    docId: DOC,
    method: "sync",
    args: [{ version: 1, write: false, at: "head", limit: 10, clients: [] }],
  })
  await pass()
  // meanwhile the client comes back through B, then A's entry opens: B keeps the session
  b.send({ type: "join", docId: DOC, sessionId: "s1" })
  await pass()
  open()
  await pass()
  expect(a.lists()).toBe(1)
  b.send({ type: "show", docId: DOC, sessionId: "s1", key: "k", bytes: new Uint8Array([2]) })
  expect(await shown(store)).toEqual([["s1", [2]]])
})

it("tells a client that another connection took its session, and only that session", async () => {
  const store = new StateSyncLogStore({ storage: new StateSyncLogMemoryStoreStorage() })
  let open: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    open = resolve
  })
  // a store object for each channel, as with a wrapper made for each client
  const wrapped = () => ({
    incarnationOf: (docId: string) => store.incarnationOf(docId),
    doc: (docId: string) => store.doc(docId),
  })
  const old = serve(wrapped(), async () => {
    await gate
    return {}
  })
  const now = serve(wrapped())

  // the document of the old socket is still opening when the client moves to another one
  old.send({ type: "join", docId: DOC, sessionId: "s1" })
  now.send({ type: "join", docId: DOC, sessionId: "s1" })
  now.send({ type: "join", docId: DOC, sessionId: "s2" })
  await pass()
  now.send({ type: "show", docId: DOC, sessionId: "s1", key: "k", bytes: new Uint8Array([1]) })
  open()
  await pass()
  // the old one took the session: the client is told at the one it is at
  expect(now.unjoined()).toEqual([{ type: "unjoined", docId: DOC, sessionId: "s1" }])
  now.send({ type: "join", docId: DOC, sessionId: "s1" })
  await pass()
  now.send({ type: "show", docId: DOC, sessionId: "s1", key: "k", bytes: new Uint8Array([2]) })
  expect(now.unjoined()).toHaveLength(1)
  expect(old.unjoined()).toHaveLength(1)
  expect(await shown(store)).toEqual([["s1", [2]]])
})

it("joins again at the next ping a session the store failed to join", async () => {
  const store = new StateSyncLogStore({ storage: new StateSyncLogMemoryStoreStorage() })
  const a = serve(failingFirstJoin(store))
  const errors = vi.spyOn(console, "error").mockImplementation(() => {})
  a.send({ type: "join", docId: DOC, sessionId: "s1" })
  await pass()
  a.send({ type: "show", docId: DOC, sessionId: "s1", key: "k", bytes: new Uint8Array([1]) })
  await pass()
  expect(await storeValues(store, DOC)).toEqual([])

  // the server forgot it: the ping, which says the client has it, joins it again
  a.send({ type: "ping", joins: [DOC, "s1"] })
  await pass()
  a.send({ type: "show", docId: DOC, sessionId: "s1", key: "k", bytes: new Uint8Array([1]) })
  await pass()
  expect(await sessionsInStore(store, DOC)).toEqual(["s1"])
  expect(errors).toHaveBeenCalledTimes(1)
  errors.mockRestore()
})

it("joins again at the next ping a session whose document failed to open", async () => {
  const store = new StateSyncLogStore({ storage: new StateSyncLogMemoryStoreStorage() })
  let fails = 1
  const a = serve(store, async () => {
    if (fails-- > 0) {
      throw new Error("the access service is down")
    }
    return {}
  })
  const show = () => {
    a.send({ type: "show", docId: DOC, sessionId: "s1", key: "k", bytes: new Uint8Array([1]) })
  }
  a.send({ type: "join", docId: DOC, sessionId: "s1" })
  await pass()
  show()
  await pass()
  expect(await sessionsInStore(store, DOC)).toEqual([])

  a.send({ type: "ping", joins: [DOC, "s1"] })
  await pass()
  show()
  await pass()
  expect(await sessionsInStore(store, DOC)).toEqual(["s1"])
})

it("takes a session off the others when it leaves through a connection whose document is still opening", async () => {
  const store = new StateSyncLogStore({ storage: new StateSyncLogMemoryStoreStorage() })
  const a = serve(store)
  let open: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    open = resolve
  })
  const b = serve(store, async () => {
    await gate
    return {}
  })

  // the session shows through A, whose socket then dies without closing
  a.send({ type: "join", docId: DOC, sessionId: "s1" })
  await pass()
  a.send({ type: "show", docId: DOC, sessionId: "s1", key: "k", bytes: new Uint8Array([1]) })
  expect(await shown(store)).toEqual([["s1", [1]]])

  // its client comes back through B and leaves before B's document has opened
  b.send({ type: "join", docId: DOC, sessionId: "s1" })
  b.send({ type: "leave", docId: DOC, sessionId: "s1", lost: false })
  open()
  await pass()
  expect(await shown(store)).toEqual([])
})

it("frees the place of a session whose leave was lost before it joins those it lacks, at the same ping", async () => {
  const store = new StateSyncLogStore({ storage: new StateSyncLogMemoryStoreStorage() })
  const a = serve(store)
  // as many sessions as a channel may have
  const ids = Array.from({ length: 1000 }, (_, i) => `s${i}`)
  for (const sessionId of ids) a.send({ type: "join", docId: DOC, sessionId })
  await pass()
  // s0's leave was lost, and so was the join of another one
  const joins = [...ids.slice(1), "new"].flatMap((sessionId) => [DOC, sessionId])
  a.send({ type: "ping", joins })
  await pass()
  a.send({ type: "show", docId: DOC, sessionId: "new", key: "k", bytes: new Uint8Array([1]) })
  expect(await shown(store)).toEqual([["new", [1]]])
})

it("does not ask `access` again at each ping for a session whose document was refused", async () => {
  const store = new StateSyncLogStore({ storage: new StateSyncLogMemoryStoreStorage() })
  let asked = 0
  const a = serve(store, async () => {
    asked++
    throw new StateSyncLogError("unauthorized")
  })
  a.send({ type: "join", docId: DOC, sessionId: "s1" })
  await pass()
  for (let i = 0; i < 3; i++) {
    a.send({ type: "ping", joins: [DOC, "s1"] })
    await pass()
  }
  expect(asked).toBe(1)
})

it("does not open a document over the limit for a refused session that is joined again", async () => {
  const store = new StateSyncLogStore({ storage: new StateSyncLogMemoryStoreStorage() })
  let asked = 0
  const a = serve(store, async (docId) => {
    if (docId !== DOC) return {}
    asked++
    throw new StateSyncLogError("unauthorized")
  })
  a.send({ type: "join", docId: DOC, sessionId: "s1" })
  await pass()
  expect(asked).toBe(1)
  // as many documents as a channel may have
  for (let i = 0; i < 1000; i++) {
    a.send({ type: "subscribe", docId: `d${i}`, attempt: 1 })
  }
  await pass()
  a.send({ type: "join", docId: DOC, sessionId: "s1" })
  await pass()
  expect(asked).toBe(1)
})
