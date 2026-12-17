import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { createNetwork, DOC_ID, pass, peersOf } from "./network"

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

it("leaves a client that lagged with what the store has, without reading the log", async () => {
  const network = await createNetwork()
  const ana = await network.connect()
  const luis = await network.connect()
  const carla = await network.connect()
  const dani = await network.connect()
  ana.listen("users", "cursors")
  luis.state<string>("users").setLocal("Luis")
  carla.state<string>("users").setLocal("Carla")
  dani.state<string>("users").setLocal("Dani")
  dani.state<number>("cursors").setLocal(0)
  await pass()
  const sentBefore = ana.sent.length
  let received = 0
  ana.client.createConnection("board").joinEphemeral("watcher", () => received++)
  await pass()
  received = 0

  ana.setUnsentBytes(Number.MAX_SAFE_INTEGER)
  for (let i = 1; i <= 20; i++) {
    luis.state<number>("cursors").setLocal(i)
    await pass(50)
  }
  // one leaves, one goes and comes back taking back what it showed under a key
  carla.doc.dispose()
  dani.cut()
  dani.state<number>("cursors").setLocal(null)
  await pass(1000)
  dani.open()
  dani.state<string>("users").setLocal("Dani 2")
  await pass(1000)
  // nothing came while it lagged
  expect(received).toBe(0)
  expect(peersOf(ana, "users")).toEqual({
    [luis.sessionId()]: "Luis",
    [carla.sessionId()]: "Carla",
    [dani.sessionId()]: "Dani",
  })

  ana.setUnsentBytes(0)
  await pass(250)
  // the latest of each thing, and only that: Carla and Dani left, Dani's name, Luis's cursor
  expect(received).toBe(4)
  await pass(5000)
  const eva = await network.connect()
  eva.listen("users", "cursors")
  await pass()
  expect(peersOf(ana, "users")).toEqual(peersOf(eva, "users"))
  expect(peersOf(ana, "users")).toEqual({
    [luis.sessionId()]: "Luis",
    [dani.sessionId()]: "Dani 2",
  })
  expect(peersOf(ana, "cursors")).toEqual({ [luis.sessionId()]: 20 })
  expect(peersOf(eva, "cursors")).toEqual({ [luis.sessionId()]: 20 })
  // what it sent since: the join of the watcher, and nothing to read the log
  expect(ana.sent.slice(sentBefore).map(({ type }) => type)).toEqual(["join"])
})

it("gives who joined while it lagged the list first, then what changed since", async () => {
  const network = await createNetwork()
  const ana = await network.connect()
  const luis = await network.connect()
  const carla = await network.connect()
  luis.state<string>("users").setLocal("Luis")
  carla.state<string>("users").setLocal("Carla")
  await pass(100)

  ana.setUnsentBytes(Number.MAX_SAFE_INTEGER)
  const pushes: string[] = []
  ana.client.createConnection(DOC_ID).joinEphemeral("watcher", (push) => {
    pushes.push(push.kind === "all" ? `all ${push.values.length}` : push.kind)
  })
  await pass()
  luis.state<string>("users").setLocal("Luis 2")
  carla.doc.dispose()
  await pass()
  expect(pushes).toEqual([])
  ana.setUnsentBytes(0)
  await pass(250)
  expect(pushes).toEqual(["all 2", "left", "value"])
})
