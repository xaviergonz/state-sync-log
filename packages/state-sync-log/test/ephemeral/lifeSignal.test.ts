import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { docInternals } from "../../src/doc/txObserver"
import { encodeMessage } from "../../src/protocol/wire"
import { createNetwork, DOC_ID, pass, valuesOf } from "./network"

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

it("takes off a client that went silent, and gives it back what it showed when it talks again", async () => {
  const network = await createNetwork()
  const ana = await network.connect()
  const luis = await network.connect()
  luis.listen("users")
  ana.listen("users")
  ana.state<string>("users").setLocal("Ana")
  luis.state<string>("users").setLocal("Luis")
  await pass()

  const socket = ana.quiet()
  // three checks in a row hear nothing, one every 30 s (the first heard what came before the
  // silence); then 5 s for the others
  await pass(120_000)
  expect(valuesOf(luis, "users")).toEqual(["Ana"])
  await pass(5000)
  expect(valuesOf(luis, "users")).toEqual([])

  if (socket !== null) ana.wake(socket)
  await pass(30_000)
  expect(valuesOf(luis, "users")).toEqual(["Ana"])
  expect(valuesOf(ana, "users")).toEqual(["Luis"])
})

it("takes off whoever left while it was silent, whatever characters its session and key have", async () => {
  const network = await createNetwork()
  const ana = await network.connect()
  const luis = await network.connect()
  ana.listen("a", "a\0b")
  // sessions with chosen ids: "b\0c" under "a", and "c" under "a\0b"
  const connection = docInternals<object>(luis.doc).ephemeral.connection
  const leaving = connection.joinEphemeral("b\0c", () => {})
  const staying = connection.joinEphemeral("c", () => {})
  await pass()
  leaving.show("a", new TextEncoder().encode('"leaving"'))
  staying.show("a\0b", new TextEncoder().encode('"staying"'))
  await pass()
  expect(valuesOf(ana, "a")).toEqual(["leaving"])
  expect(valuesOf(ana, "a\0b")).toEqual(["staying"])

  // its server gives it up, and gives it the list when it talks again
  const socket = ana.quiet()
  leaving.leave(false)
  await pass(125_000)
  if (socket !== null) ana.wake(socket)
  await pass(30_000)
  expect(valuesOf(ana, "a")).toEqual([])
  expect(valuesOf(ana, "a\0b")).toEqual(["staying"])
})

it("sends no message more than the heartbeat of 20 s", async () => {
  const network = await createNetwork()
  const ana = await network.connect()
  ana.state<string>("users").setLocal("Ana")
  await pass()
  const from = ana.sent.length
  await pass(60_000)
  expect(ana.sent.slice(from).map(({ type }) => type)).toEqual(["ping", "ping", "ping"])
})

it("takes nobody off with the heartbeat off, and pings every 30 s", async () => {
  const network = await createNetwork()
  const ana = await network.connect({ client: { heartbeatMs: 0 } })
  const luis = await network.connect({ client: { heartbeatMs: 0 } })
  luis.listen("users")
  ana.state<string>("users").setLocal("Ana")
  await pass()
  const from = ana.sent.length
  await pass(600_000)
  expect(valuesOf(luis, "users")).toEqual(["Ana"])
  expect(ana.sent.slice(from).filter(({ type }) => type === "ping")).toHaveLength(20)
  // and nothing while nobody is joined
  ana.doc.dispose()
  luis.doc.dispose()
  const after = ana.sent.length
  await pass(600_000)
  expect(ana.sent.slice(after + 1)).toEqual([])
})

it("takes nobody off for a server that was blocked a while", async () => {
  const network = await createNetwork()
  const ana = await network.connect()
  const luis = await network.connect()
  luis.listen("users")
  ana.state<string>("users").setLocal("Ana")
  await pass()
  const pushes: string[] = []
  luis.client.createConnection(DOC_ID).joinEphemeral("watcher", (push) => pushes.push(push.kind))
  await pass()

  // the process stops for 100 s: when it goes on, its timers run before it reads what came
  ana.block()
  vi.setSystemTime(Date.now() + 100_000)
  await pass(30_000)
  ana.unblock()
  await pass(120_000)
  expect(valuesOf(luis, "users")).toEqual(["Ana"])
  // Ana was never given up
  expect(pushes).toEqual(["all"])
})

it("does not give a session back to a late message of an old socket", async () => {
  const network = await createNetwork()
  const ana = await network.connect()
  const luis = await network.connect()
  luis.listen("users")
  const users = ana.state<string>("users")
  users.setLocal("Ana")
  await pass()

  // a laptop sleeps: its old server gives it up
  const old = ana.quiet()
  await pass(125_000)
  expect(valuesOf(luis, "users")).toEqual([])
  // it wakes up, and comes back through a new socket
  ana.client.notifyClose()
  ana.open()
  await pass()
  expect(valuesOf(luis, "users")).toEqual(["Ana"])
  // and the old one gets a last message through before it closes
  old?.toServer(encodeMessage({ type: "ping" }))
  await pass()
  users.setLocal("Ana 2")
  await pass(100)
  expect(valuesOf(luis, "users")).toEqual(["Ana 2"])
  old?.server.dispose()
  await pass(10_000)
  expect(valuesOf(luis, "users")).toEqual(["Ana 2"])
})
