import { describe, expect, it } from "vitest"
import { encodeTx } from "../../src/encoding/codec"
import { StateSyncLogStore } from "../../src/index"
import { appendArgs, readLog } from "../utils"

describe("a short page", () => {
  const makeStore = () => new StateSyncLogStore({ now: () => 1000 })
  const edit = (n: number) =>
    encodeTx({
      ver: 1,
      ops: [{ kind: "set", path: [], key: "n", value: n }],
    })

  // the answer says where the log ends: a client knows from it whether it has reached the end
  it("an answer with fewer entries than asked says where the log ends", async () => {
    const store = makeStore()
    const c = (await store.createDoc({ initialState: {} })).createConnection()
    await c.append(await appendArgs(store, Array(1000).fill(edit(1))))
    await c.append(await appendArgs(store, [edit(2)]))
    const page = await readLog(c, 0, 2000)
    const last = page.entries[page.entries.length - 1].index
    expect(page.lastIndex).toBe(1001)
    // it is cut to what one answer carries, and the client sees it has not reached the end
    expect(last).toBeLessThan(page.lastIndex)
    const rest = await readLog(c, last, 2000)
    expect([...page.entries, ...rest.entries].map((entry) => entry.index).at(-1)).toBe(1001)
    store.dispose()
  })
})

describe("a page cut at the end of the log", () => {
  const edit = (n: number) =>
    encodeTx({
      ver: 1,
      ops: [{ kind: "set", path: [], key: "n", value: n }],
    })

  it("an answer cut to 1000 entries ends where the log does when the log ends there", async () => {
    const store = new StateSyncLogStore({ now: () => 1000 })
    const c = (await store.createDoc({ initialState: {} })).createConnection()
    await c.append(await appendArgs(store, Array(1000).fill(edit(1))))
    const page = await readLog(c, 0, 2000)
    expect(page.entries.length).toBe(1000)
    expect(page.lastIndex).toBe(1000)
    // and it says there is more when there is one more
    await c.append(await appendArgs(store, [edit(2)]))
    const cut = await readLog(c, 0, 2000)
    expect(cut.entries.length).toBe(1000)
    expect(cut.lastIndex).toBe(1001)
    store.dispose()
  })
})
