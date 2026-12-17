import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { ephemeralState } from "../../src/ephemeral"
import { codeOfCall, jsonCopy } from "../utils"
import { createNetwork, pass, valuesOf } from "./network"

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

type Cursor = { user: { id: string; name: string }; x: number; y: number }

it("keeps the objects of the parts of a value that did not change", async () => {
  const network = await createNetwork()
  const ana = await network.connect()
  const luis = await network.connect()
  const anaCursors = ana.state<Cursor>("cursors")
  const luisCursors = luis.state<Cursor>("cursors")
  luisCursors.subscribe(() => {})

  anaCursors.setLocal({ user: { id: "ana", name: "Ana" }, x: 1, y: 1 })
  await pass()
  const [first] = luisCursors.getState().peers
  expect(first.value).toEqual({ user: { id: "ana", name: "Ana" }, x: 1, y: 1 })
  expect(Object.isFrozen(first.value)).toBe(true)
  expect(Object.isFrozen(first.value.user)).toBe(true)

  await pass(50)
  anaCursors.setLocal({ user: { id: "ana", name: "Ana" }, x: 2, y: 1 })
  await pass()
  const [second] = luisCursors.getState().peers
  expect(second.value).toEqual({ user: { id: "ana", name: "Ana" }, x: 2, y: 1 })
  expect(second.value.user).toBe(first.value.user)
  // and so does the local value
  const local = anaCursors.getState().local
  anaCursors.setLocal({ user: { id: "ana", name: "Ana" }, x: 3, y: 1 })
  expect(anaCursors.getState().local?.user).toBe(local?.user)
})

it("sends nothing and tells no listener when the value is equal to the one shown", async () => {
  const network = await createNetwork()
  const ana = await network.connect()
  const cursors = ana.state<Cursor>("cursors")
  let told = 0
  cursors.subscribe(() => told++)
  const cursor = { user: { id: "ana", name: "Ana" }, x: 1, y: 1 }
  cursors.setLocal(cursor)
  await pass(100)
  const shown = ana.shows().length
  const state = cursors.getState()
  expect(told).toBe(1)

  cursors.setLocal(jsonCopy(cursor))
  cursors.setLocal({ y: 1, x: 1, user: { name: "Ana", id: "ana" } })
  await pass(100)
  expect(ana.shows()).toHaveLength(shown)
  expect(told).toBe(1)
  expect(cursors.getState()).toBe(state)
})

it("does not take a client off the lists for a null and a value given in the same task", async () => {
  const network = await createNetwork()
  const ana = await network.connect()
  const luis = await network.connect()
  ana.state<number>("claps").setLocal(1)
  await pass(100)
  const luisClaps = luis.state<number>("claps")
  const seen: unknown[] = []
  luisClaps.subscribe(() => seen.push(valuesOf(luis, "claps")))
  const from = ana.shows().length

  ana.state<number>("claps").setLocal(null)
  ana.state<number>("claps").setLocal(2)
  await pass(100)
  // only the value went out
  expect(ana.shows(from)).toEqual([expect.objectContaining({ type: "show", key: "claps" })])
  expect(seen).toEqual([[2]])
})

it("takes a client off the list of one key only", async () => {
  const network = await createNetwork()
  const ana = await network.connect()
  const luis = await network.connect()
  luis.listen("users", "typing")
  ana.state<string>("users").setLocal("Ana")
  ana.state<boolean>("typing").setLocal(true)
  await pass()
  expect(valuesOf(luis, "typing")).toEqual([true])
  ana.state<boolean>("typing").setLocal(null)
  await pass()
  expect(valuesOf(luis, "users")).toEqual(["Ana"])
  expect(valuesOf(luis, "typing")).toEqual([])
  expect(ana.state("typing").getState()).toEqual({ local: null, peers: [] })
  expect(ana.state("users").getState().local).toBe("Ana")
})

it("sends the first of a run of values at once, then one every 50 ms at most, and the last always", async () => {
  const network = await createNetwork()
  const ana = await network.connect()
  const luis = await network.connect()
  const luisClaps = luis.state<number>("claps")
  const seen: number[] = []
  luisClaps.subscribe(() => seen.push(luisClaps.getState().peers[0]?.value))
  const claps = ana.state<number>("claps")

  claps.setLocal(1)
  await pass()
  expect(seen).toEqual([1])
  for (let i = 2; i <= 10; i++) {
    await pass(10)
    claps.setLocal(i)
  }
  // 90 ms: what went out at 50 ms, and the last one at 100 ms
  await pass(9)
  expect(seen).toEqual([1, 5])
  await pass(1)
  expect(seen).toEqual([1, 5, 10])
  await pass(200)
  expect(seen).toEqual([1, 5, 10])
  // each key on its own
  ana.state<string>("users").setLocal("Ana")
  await pass()
  expect(valuesOf(luis, "users")).toEqual(["Ana"])
})

it("is the same object while the key is in use, and nothing is sent before it is used", async () => {
  const network = await createNetwork()
  const ana = await network.connect()
  const users = ephemeralState<string>(ana.doc, "users")
  // not in use: another object, which shows and changes the same
  expect(ephemeralState<string>(ana.doc, "users")).not.toBe(users)
  expect(users.getState()).toBe(ephemeralState(ana.doc, "typing").getState())
  await pass(100)
  expect(ana.shows()).toEqual([])

  users.setLocal("Ana")
  expect(ana.shows().map(({ type }) => type)).toEqual(["join", "show"])
  expect(ephemeralState<string>(ana.doc, "users")).toBe(users)
  users.setLocal(null)
  await pass()
  const unsubscribe = ephemeralState<string>(ana.doc, "users").subscribe(() => {})
  expect(ephemeralState<string>(ana.doc, "users")).not.toBe(users)
  const inUse = ephemeralState<string>(ana.doc, "users")
  expect(ephemeralState<string>(ana.doc, "users")).toBe(inUse)
  unsubscribe()
  // its methods work detached
  const { getState, setLocal } = ephemeralState<string>(ana.doc, "users")
  setLocal("Ana")
  expect(getState().local).toBe("Ana")
})

it("refuses a key that is empty, too long or not well formed", async () => {
  const network = await createNetwork()
  const ana = await network.connect()
  expect(() => ephemeralState(ana.doc, "")).toThrow(TypeError)
  expect(() => ephemeralState(ana.doc, "k".repeat(257))).toThrow(TypeError)
  expect(() => ephemeralState(ana.doc, "\uD800")).toThrow(TypeError)
  expect(() => ephemeralState(ana.doc, "k".repeat(256))).not.toThrow()
})

it("refuses a value that is not JSON, or too large, changing nothing", async () => {
  const network = await createNetwork({ maxEphemeralStateBytes: 10, maxEphemeralStateKeys: 2 })
  const ana = await network.connect()
  const notes = ana.state<object>("notes")
  notes.setLocal({ a: 1 })
  const state = notes.getState()
  await pass()
  const shown = ana.shows().length

  expect(codeOfCall(() => notes.setLocal({ a: Number.NaN }))).toBe("invalidValue")
  expect(codeOfCall(() => notes.setLocal({ a: () => {} }))).toBe("invalidValue")
  // 11 bytes
  expect(codeOfCall(() => notes.setLocal({ a: 12345 }))).toBe("tooLarge")
  ana.state<number>("claps").setLocal(1)
  expect(codeOfCall(() => ana.state<number>("x").setLocal(1))).toBe("tooLarge")
  expect(notes.getState()).toBe(state)
  expect(ana.state("x").getState().local).toBe(null)
  expect(ana.shows()).toHaveLength(shown + 1)
  // a key taken back makes room for another at once
  ana.state<number>("claps").setLocal(null)
  ana.state<number>("x").setLocal(1)
  await pass()
  const luis = await network.connect()
  luis.listen("x", "claps")
  await pass()
  expect(valuesOf(luis, "x")).toEqual([1])
  expect(valuesOf(luis, "claps")).toEqual([])
})

it("works on a document that is read only", async () => {
  const network = await createNetwork()
  const ana = await network.connect({ doc: { readOnly: true } })
  const luis = await network.connect()
  luis.listen("users")
  ana.state<string>("users").setLocal("Ana")
  await pass()
  expect(valuesOf(luis, "users")).toEqual(["Ana"])
})

it("ends with the document: it says goodbye on every key, and nothing is shown from then on", async () => {
  const network = await createNetwork()
  const ana = await network.connect()
  const luis = await network.connect()
  luis.listen("users", "typing")
  ana.state<string>("users").setLocal("Ana")
  ana.state<boolean>("typing").setLocal(true)
  luis.state<string>("users").setLocal("Luis")
  const anaUsers = ana.state<string>("users")
  let told = 0
  anaUsers.subscribe(() => told++)
  await pass()
  expect(anaUsers.getState().peers).toHaveLength(1)
  expect(valuesOf(luis, "typing")).toEqual([true])
  told = 0

  ana.doc.dispose()
  expect(told).toBe(1)
  expect(anaUsers.getState()).toEqual({ local: null, peers: [] })
  await pass()
  // at once, without waiting: it left, its connection was not lost
  expect(valuesOf(luis, "users")).toEqual([])
  expect(valuesOf(luis, "typing")).toEqual([])
  anaUsers.setLocal("Ana")
  ana.state<string>("other").setLocal("Ana")
  expect(anaUsers.getState().local).toBe(null)
  expect(ana.state("other").getState().local).toBe(null)
})

it("goes on sending when the clock of the computer is set back", async () => {
  const network = await createNetwork()
  const ana = await network.connect()
  const luis = await network.connect()
  luis.listen("cursors")
  const cursors = ana.state<number>("cursors")
  cursors.setLocal(1)
  await pass()
  vi.setSystemTime(Date.now() - 3_600_000)
  cursors.setLocal(2)
  await pass(50)
  expect(valuesOf(luis, "cursors")).toEqual([2])
})

it("keeps to 50 ms between the values of a key that is hidden and shown again", async () => {
  const network = await createNetwork()
  const ana = await network.connect()
  const cursors = ana.state<number>("cursors")
  const values = () =>
    ana
      .shows(from)
      .flatMap((message) =>
        message.type === "show" && message.bytes !== null
          ? [JSON.parse(new TextDecoder().decode(message.bytes))]
          : []
      )
  const retractions = () =>
    ana.shows(from).filter((message) => message.type === "show" && message.bytes === null)
  cursors.setLocal(0)
  await pass(100)
  const from = ana.shows().length

  cursors.setLocal(1)
  await pass(10)
  cursors.setLocal(null)
  await pass(10)
  cursors.setLocal(2)
  await pass(10)
  cursors.setLocal(null)
  await pass(10)
  cursors.setLocal(3)
  // the retractions go out at once, the values once 50 ms went by since the first
  expect(retractions()).toHaveLength(2)
  expect(values()).toEqual([1])
  await pass(9)
  expect(values()).toEqual([1])
  await pass(1)
  expect(values()).toEqual([1, 3])
})

it("tells every listener of a change a listener makes and reads at once", async () => {
  const network = await createNetwork()
  const ana = await network.connect()
  // under another key
  const a = ana.state<number>("a")
  const b = ana.state<number>("b")
  let bTold = 0
  b.subscribe(() => bTold++)
  a.subscribe(() => {
    b.setLocal(1)
    b.getState()
  })
  a.setLocal(1)
  expect(bTold).toBe(1)

  // under the same key, by a listener after the one that sees it
  const seen: (number | null)[] = []
  a.subscribe(() => seen.push(a.getState().local))
  a.subscribe(() => {
    if (a.getState().local === 2) {
      a.setLocal(3)
      a.getState()
    }
  })
  a.setLocal(2)
  expect(seen).toEqual([2, 3])
})

it("does not call a listener taken off by another in the same round", async () => {
  const network = await createNetwork()
  const ana = await network.connect()
  const users = ana.state<string>("users")
  const called: string[] = []
  let unsubscribeSecond = () => {}
  users.subscribe(() => {
    called.push("first")
    unsubscribeSecond()
  })
  unsubscribeSecond = users.subscribe(() => called.push("second"))
  users.setLocal("Ana")
  expect(called).toEqual(["first"])
})

it("gives the peers to a client that only shows a value", async () => {
  const network = await createNetwork()
  const ana = await network.connect()
  const luis = await network.connect()
  ana.state<string>("users").setLocal("Ana")
  luis.state<string>("users").setLocal("Luis")
  await pass()
  expect(valuesOf(ana, "users")).toEqual(["Luis"])
  expect(valuesOf(luis, "users")).toEqual(["Ana"])
})
