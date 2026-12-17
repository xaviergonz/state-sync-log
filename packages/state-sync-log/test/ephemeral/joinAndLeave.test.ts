import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { computed, reaction } from "../../src/index"
import { createNetwork, DOC_ID, pass, valuesOf } from "./network"

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

it("shows a newcomer everybody, also under a key nobody read on its side", async () => {
  const network = await createNetwork()
  const ana = await network.connect()
  const luis = await network.connect()
  ana.state<string>("users").setLocal("Ana")
  ana.state<boolean>("typing").setLocal(true)
  luis.state<string>("users").setLocal("Luis")
  await pass()

  const carla = await network.connect()
  carla.listen("users")
  await pass()
  expect(valuesOf(carla, "users")).toEqual(["Ana", "Luis"])
  // "typing" is read for the first time after the list came
  carla.listen("typing")
  expect(valuesOf(carla, "typing")).toEqual([true])
  // and the others see the newcomer
  carla.state<string>("users").setLocal("Carla")
  await pass()
  ana.listen("users")
  expect(valuesOf(ana, "users")).toEqual(["Luis", "Carla"])
})

it("takes a session that leaves off every key, all before any listener is told", async () => {
  const network = await createNetwork()
  const ana = await network.connect()
  const luis = await network.connect()
  ana.listen("users", "typing")
  const users = ana.state<string>("users")
  const typing = ana.state<boolean>("typing")
  luis.state<string>("users").setLocal("Luis")
  luis.state<boolean>("typing").setLocal(true)
  await pass()

  const whoTypes = computed([users, typing], (users, typing) =>
    users.peers
      .filter(({ sessionId }) => typing.peers.some((peer) => peer.sessionId === sessionId))
      .map(({ value }) => value)
  )
  const seen: { users: number; typing: number }[] = []
  const stopUsers = users.subscribe(() =>
    seen.push({ users: users.getState().peers.length, typing: typing.getState().peers.length })
  )
  const stopTyping = typing.subscribe(() =>
    seen.push({ users: users.getState().peers.length, typing: typing.getState().peers.length })
  )
  const typers: string[][] = []
  const stopReaction = reaction(
    whoTypes,
    (names) => names,
    (names) => typers.push(names),
    {
      fireImmediately: true,
    }
  )

  luis.doc.dispose()
  await pass()
  expect(seen).toEqual([
    { users: 0, typing: 0 },
    { users: 0, typing: 0 },
  ])
  expect(typers).toEqual([["Luis"], []])
  stopUsers()
  stopTyping()
  stopReaction()
})

it("keeps the peers in the order they were first heard", async () => {
  const network = await createNetwork()
  const ana = await network.connect()
  ana.listen("users")
  const luis = await network.connect()
  const carla = await network.connect()
  carla.state<string>("users").setLocal("Carla")
  await pass()
  luis.state<string>("users").setLocal("Luis")
  await pass(100)
  carla.state<string>("users").setLocal("Carla 2")
  await pass()
  expect(valuesOf(ana, "users")).toEqual(["Carla 2", "Luis"])
})

it("keeps the peers array when only the local value changes", async () => {
  const network = await createNetwork()
  const ana = await network.connect()
  const luis = await network.connect()
  ana.listen("users")
  luis.state<string>("users").setLocal("Luis")
  await pass()
  const users = ana.state<string>("users")
  const { peers } = users.getState()
  users.setLocal("Ana")
  expect(users.getState().peers).toBe(peers)
  expect(Object.isFrozen(users.getState())).toBe(true)
})

it("takes off what a session showed when it joins again and leaves at once", async () => {
  const network = await createNetwork()
  const ana = await network.connect()
  ana.listen("users")
  const luis = await network.connect()
  const connection = luis.client.createConnection(DOC_ID)
  const first = connection.joinEphemeral("twice", () => {})
  await pass()
  first.show("users", new TextEncoder().encode('"Luis"'))
  await pass()
  expect(valuesOf(ana, "users")).toEqual(["Luis"])
  connection.joinEphemeral("twice", () => {}).leave(false)
  await pass(10_000)
  expect(valuesOf(ana, "users")).toEqual([])
})

it("keeps a session joined when the document under its id becomes another one", async () => {
  const network = await createNetwork()
  const luis = await network.connect()
  const pushes: string[] = []
  luis.client.createConnection(DOC_ID).joinEphemeral("watcher", (push) => pushes.push(push.kind))
  await pass()
  expect(pushes).toEqual(["all"])
  await network.store.doc(DOC_ID).delete()
  await network.store.createDoc({ initialState: {}, docId: DOC_ID })
  // joined again in the store at the next ping, through a connection of the new document
  await pass(20_000)
  const ana = await network.connect()
  ana.state<string>("users").setLocal("Ana")
  await pass()
  expect(pushes.slice(1)).toEqual(["all", "value"])
})
