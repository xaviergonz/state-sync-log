import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { StateSyncLogError } from "../../src/index"
import { createNetwork, DOC_ID, failingFirstJoin, pass, sessionsInStore, valuesOf } from "./network"

// A socket may lose messages without closing (the channel may drop what it cannot carry). Each
// ping of the client says which sessions it has, so a lost join or leave is repaired at the next
// ping.

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

for (const heartbeatMs of [20_000, 0]) {
  it(`shows again a session whose join a late deletion dropped while its socket was quiet (heartbeatMs ${heartbeatMs})`, async () => {
    const network = await createNetwork()
    // a deletion of the document there was, whose notice comes after it was created again
    const storage = network.store.storage
    const deleteDoc = storage.deleteDoc.bind(storage)
    const late = Promise.withResolvers<void>()
    storage.deleteDoc = async (docId) => {
      const answer = await deleteDoc(docId)
      await late.promise
      return answer
    }
    const deleting = network.store.doc(DOC_ID).delete()
    await pass()
    await network.store.createDoc({ docId: DOC_ID, initialState: {} })

    const ana = await network.connect({ client: { heartbeatMs } })
    const luis = await network.connect()
    luis.listen("users")
    const users = ana.state<string>("users")
    users.setLocal("Ana")
    await pass()
    expect(valuesOf(luis, "users")).toEqual(["Ana"])

    const socket = ana.quiet()!
    late.resolve()
    await deleting
    await pass(5000)
    expect(valuesOf(luis, "users")).toEqual([])
    ana.wake(socket)
    await pass(60_000)
    expect(ana.doc.getStatus().connection).toBe("live")
    expect(valuesOf(luis, "users")).toEqual(["Ana"])
  })

  it(`shows again a session that a dead socket took while its live one was quiet (heartbeatMs ${heartbeatMs})`, async () => {
    const network = await createNetwork()
    const ana = await network.connect({ client: { heartbeatMs } })
    const luis = await network.connect()
    luis.listen("users")
    const users = ana.state<string>("users")
    // the first join waits at the old socket, whose server is slow to read
    ana.block()
    users.setLocal("Ana")
    await pass()
    const old = ana.quiet()!
    ana.client.notifyClose()
    ana.open()
    await pass()
    expect(valuesOf(luis, "users")).toEqual(["Ana"])

    // the new socket goes quiet, and the old one's join comes and takes the session
    const socket = ana.quiet()!
    for (const message of old.held ?? []) old.toServer(message)
    // the old socket is given up as silent, and the new one comes back
    await pass(125_000)
    ana.wake(socket)
    await pass(60_000)
    expect(valuesOf(luis, "users")).toEqual(["Ana"])
  })

  it(`shows a session whose join was lost on the way (heartbeatMs ${heartbeatMs})`, async () => {
    const network = await createNetwork()
    const ana = await network.connect({ client: { heartbeatMs } })
    const luis = await network.connect()
    luis.listen("users")
    const restore = ana.loseWhatItSends()
    ana.state<string>("users").setLocal("Ana")
    await pass()
    restore()
    await pass(60_000)
    expect(valuesOf(luis, "users")).toEqual(["Ana"])
  })

  it(`shows again a session given up while only the client's messages were lost (heartbeatMs ${heartbeatMs})`, async () => {
    const network = await createNetwork()
    const ana = await network.connect({ client: { heartbeatMs } })
    const luis = await network.connect()
    luis.listen("users")
    ana.state<string>("users").setLocal("Ana")
    await pass()
    const restore = ana.loseWhatItSends()
    await pass(125_000)
    expect(valuesOf(luis, "users")).toEqual([])
    restore()
    await pass(60_000)
    expect(valuesOf(luis, "users")).toEqual(["Ana"])
  })
}

it("refuses at once a session id the server would refuse, instead of joining it again at every beat", async () => {
  const network = await createNetwork()
  const ana = await network.connect()
  const connection = ana.client.createConnection(DOC_ID)
  for (const sessionId of ["", "s".repeat(257), "\ud800", 3 as never]) {
    expect(() => connection.joinEphemeral(sessionId, () => {})).toThrow(StateSyncLogError)
  }
  await pass(60_000)
  expect(ana.joins()).toEqual([])
  expect(
    ana.sent.filter((message) => message.type === "ping" && (message.joins?.length ?? 0) > 0)
  ).toEqual([])
})

const encoded = (text: string) => new TextEncoder().encode(JSON.stringify(text))

it("takes off the others, at the next beat, a session whose leave was lost on the way", async () => {
  const network = await createNetwork()
  const ana = await network.connect()
  const connection = ana.client.createConnection(DOC_ID)
  const ghost = connection.joinEphemeral("ghost", () => {})
  await pass()
  ghost.show("users", encoded("Ana"))
  await pass()
  expect(await sessionsInStore(network.store, DOC_ID)).toEqual(["ghost"])

  const restore = ana.loseWhatItSends()
  ghost.leave(false)
  await pass()
  restore()
  await pass(60_000)
  expect(await sessionsInStore(network.store, DOC_ID)).toEqual([])
})

it("repairs a lost leave and a lost join together", async () => {
  const network = await createNetwork()
  const ana = await network.connect()
  const connection = ana.client.createConnection(DOC_ID)
  const first = connection.joinEphemeral("first", () => {})
  await pass()
  first.show("users", encoded("Ana"))
  await pass()

  // the server still has one session of the client, and the client has one: another one
  const restore = ana.loseWhatItSends()
  first.leave(false)
  const second = connection.joinEphemeral("second", () => {})
  await pass()
  restore()
  await pass(60_000)
  second.show("users", encoded("Ana"))
  await pass()
  expect(await sessionsInStore(network.store, DOC_ID)).toEqual(["second"])
})

it("does not join every session again for an answer to an older ping", async () => {
  const network = await createNetwork()
  // the life signal (every 30 s) and the beat (every 45 s) both ping
  const ana = await network.connect({ client: { heartbeatMs: 45_000 } })
  const connection = ana.client.createConnection(DOC_ID)
  for (const sessionId of ["s1", "s2", "s3"]) connection.joinEphemeral(sessionId, () => {})
  await pass()
  const joinsBefore = ana.joins().length

  // the server reads nothing for a while: two pings wait, with a join between them
  ana.block()
  await pass(30_000)
  connection.joinEphemeral("s4", () => {})
  await pass(15_000)
  ana.unblock()
  await pass()
  expect(ana.joins().length - joinsBefore).toBe(1)
})

it("joins again, at the next beat, a session the store failed to join, and shows its value", async () => {
  const network = await createNetwork({}, { serverStore: failingFirstJoin })
  const errors = vi.spyOn(console, "error").mockImplementation(() => {})
  // the first join, the one that fails, is Ana's
  const ana = await network.connect()
  ana.state<string>("users").setLocal("Ana")
  await pass()
  const luis = await network.connect()
  luis.listen("users")
  await pass()
  expect(valuesOf(luis, "users")).toEqual([])
  await pass(60_000)
  expect(valuesOf(luis, "users")).toEqual(["Ana"])
  expect(errors).toHaveBeenCalledTimes(1)
  errors.mockRestore()
})

it("does not show a session in the document that takes the place of its own, which stops", async () => {
  const network = await createNetwork()
  const ana = await network.connect()
  ana.state<string>("users").setLocal("Ana")
  await pass()
  // what a session that stays in the document sees
  const seen: string[] = []
  network.store
    .doc(DOC_ID)
    .createConnection()
    .joinEphemeral("watcher", (push) => {
      if (push.kind === "value") seen.push(push.sessionId)
    })
  await pass()

  // the data of the document is taken back from a backup: Ana's document stops
  await network.store.doc(DOC_ID).resetIncarnation()
  await pass(1000)
  expect(ana.doc.getStatus().connection).not.toBe("live")
  await pass(60_000)
  expect(seen).toEqual([])
})

it("lets two clients that join with the same session id take it from each other once per beat, not without end", async () => {
  const network = await createNetwork()
  const ana = await network.connect()
  const bea = await network.connect()
  ana.client.createConnection(DOC_ID).joinEphemeral("same", () => {})
  bea.client.createConnection(DOC_ID).joinEphemeral("same", () => {})
  for (let i = 0; i < 200; i++) await Promise.resolve()
  expect(ana.joins().length).toBeLessThanOrEqual(2)
  expect(bea.joins().length).toBeLessThanOrEqual(2)
})

it("takes off the others, within one life signal, the last session of a client whose leave was lost", async () => {
  const network = await createNetwork()
  const ana = await network.connect({ client: { heartbeatMs: 0 } })
  const last = ana.client.createConnection(DOC_ID).joinEphemeral("last", () => {})
  await pass()
  last.show("users", encoded("Ana"))
  await pass()
  const restore = ana.loseWhatItSends()
  last.leave(false)
  await pass()
  restore()
  await pass(31_000)
  expect(await sessionsInStore(network.store, DOC_ID)).toEqual([])
})

it("takes off the others, at the next beat, the last session of a client that follows no document and whose leave was lost", async () => {
  const network = await createNetwork()
  const ana = await network.connect({ client: { heartbeatMs: 20_000 } })
  const last = ana.client.createConnection(DOC_ID).joinEphemeral("last", () => {})
  await pass()
  last.show("users", encoded("Ana"))
  await ana.doc.dispose()
  await pass()
  const restore = ana.loseWhatItSends()
  last.leave(false)
  await pass()
  restore()
  await pass(21_000)
  expect(await sessionsInStore(network.store, DOC_ID)).toEqual([])

  // and then the beat stops: there is nothing left to tell
  const sent = ana.sent.length
  await pass(120_000)
  expect(ana.sent.length).toBe(sent)
})
