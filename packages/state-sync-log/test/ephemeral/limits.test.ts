import { afterEach, expect, it, vi } from "vitest"
import { ephemeralState } from "../../src/ephemeral"
import { StateSyncLogStore } from "../../src/index"
import { codeOfCall, flakyConnection, loadDoc, MemoryLocalPersistence, settle } from "../utils"
import { createNetwork, pass, valuesOf } from "./network"

afterEach(() => {
  vi.useRealTimers()
})

it("keeps to the limits the store announced, also when opened later from the local copy", async () => {
  const store = new StateSyncLogStore({ maxEphemeralStateBytes: 16, maxEphemeralStateKeys: 2 })
  const storeDoc = await store.createDoc({ initialState: {} })
  const persistence = new MemoryLocalPersistence()
  const first = await loadDoc({ connection: flakyConnection(storeDoc), persistence })
  const notes = ephemeralState<string>(first, "notes")
  // 18 bytes with its quotes
  expect(codeOfCall(() => notes.setLocal("x".repeat(16)))).toBe("tooLarge")
  notes.setLocal("x".repeat(14))
  ephemeralState<number>(first, "claps").setLocal(1)
  expect(codeOfCall(() => ephemeralState<number>(first, "third").setLocal(1))).toBe("tooLarge")
  await first.whenPersisted()
  first.dispose()

  const connection = flakyConnection(storeDoc)
  connection.setOnline(false)
  const second = await loadDoc({ connection, persistence })
  await settle()
  expect(codeOfCall(() => ephemeralState<string>(second, "notes").setLocal("x".repeat(15)))).toBe(
    "tooLarge"
  )
  second.dispose()
  store.dispose()
})

it("takes back what no longer fits when the store lowers its limits, and tells once", async () => {
  vi.useFakeTimers()
  const network = await createNetwork()
  const ana = await network.connect()
  const luis = await network.connect()
  luis.listen("a", "b", "c", "d")
  ana.state<string>("a").setLocal("x".repeat(20))
  ana.state<string>("b").setLocal("b")
  ana.state<string>("c").setLocal("c")
  ana.state<string>("d").setLocal("d")
  await pass()
  const seen: (string | null)[][] = []
  const keys = ["a", "b", "c", "d"]
  const locals = () => keys.map((key) => ana.state<string>(key).getState().local)
  for (const key of keys) ana.state(key).subscribe(() => seen.push(locals()))

  network.restart({ maxEphemeralStateBytes: 16, maxEphemeralStateKeys: 2 })
  await pass(1000)
  ana.open()
  luis.open()
  await pass(10_000)
  // the value too large goes, and of the rest the first shown stay
  expect(locals()).toEqual([null, "b", "c", null])
  expect(seen).toEqual([
    [null, "b", "c", null],
    [null, "b", "c", null],
  ])
  expect(keys.map((key) => valuesOf(luis, key))).toEqual([[], ["b"], ["c"], []])
  // and from then on it keeps to them
  expect(codeOfCall(() => ana.state<string>("d").setLocal("d"))).toBe("tooLarge")
})
