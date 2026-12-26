import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { type StateSyncLogConnection, StateSyncLogError } from "../../src/index"
import type { StateSyncLogDocAccess } from "../../src/protocol/server"
import { codeOf, headOf, wrappedStore } from "../utils"
import {
  createNetwork,
  DOC_ID,
  failingJoins,
  pass,
  storeValues,
  type TestClient,
  valuesOf,
} from "./network"

// `recheckAccess` on the protocol server of a client that stays connected: what happens to its
// document, to its calls in course and to what it shows in the ephemeral state.

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

type Access = () => StateSyncLogDocAccess | Promise<StateSyncLogDocAccess>

const unauthorized: Access = () => {
  throw new StateSyncLogError("unauthorized")
}
const failing: Access = () => {
  throw new Error("the database is down")
}

/** Ana and Luis on one document, each showing a value. `rights.of` is what `access` answers. */
async function twoClients(
  wrap: (connection: StateSyncLogConnection) => StateSyncLogConnection = (connection) => connection
) {
  const rights: { of: Access; asked: string[] } = { of: () => ({}), asked: [] }
  const network = await createNetwork(
    {},
    {
      access: (docId) => {
        rights.asked.push(docId)
        return rights.of()
      },
      serverStore: (store) => wrappedStore(store, wrap),
    }
  )
  const ana = await network.connect()
  const luis = await network.connect()
  for (const client of [ana, luis]) client.listen("cursor")
  ana.state<string>("cursor").setLocal("ana 1")
  luis.state<string>("cursor").setLocal("luis 1")
  await pass(1000)
  expect(valuesOf(luis, "cursor")).toEqual(["ana 1"])
  rights.asked.length = 0
  /** Changes what `access` answers, and tells the server of Ana. */
  const changeRights = (access: Access, docId = DOC_ID) => {
    rights.of = access
    ana.server!.recheckAccess(docId)
  }
  return { network, rights, changeRights, ana, luis }
}

/** Every different list of values `client` sees while `ms` pass. */
async function seenDuring(client: TestClient, ms: number) {
  const seen: string[] = []
  for (let passed = 0; passed <= ms; passed += 100) {
    const now = JSON.stringify(valuesOf(client, "cursor"))
    if (seen.at(-1) !== now) seen.push(now)
    await pass(100)
  }
  return seen
}

/** Joins the ephemeral state of a document with nothing else of it open, and shows a value. */
function showing(client: TestClient, docId: string) {
  const membership = client.client.createConnection(docId).joinEphemeral("session", (push) => {
    if (push.kind === "all") membership.show("cursor", new Uint8Array([49]))
  })
}

const set = (client: TestClient, key: string) =>
  client.doc.emit([{ kind: "set", path: [], key, value: 1 }])

describe("the document", () => {
  it("becomes read-only, and can be edited again, on the same socket", async () => {
    const { changeRights, ana, luis } = await twoClients()
    changeRights(() => ({ readOnly: true }))
    await pass(100)
    expect(ana.doc.getStatus()).toMatchObject({ connection: "live", readOnly: true })
    expect(luis.doc.getStatus().readOnly).toBe(false)

    changeRights(() => ({}))
    await pass(100)
    expect(ana.doc.getStatus()).toMatchObject({ connection: "live", readOnly: false })
    set(ana, "a")
    await pass(100)
    expect(luis.doc.getState()).toEqual({ a: 1 })
  })

  it("stops when it is refused, and gets nothing more", async () => {
    const { changeRights, ana, luis } = await twoClients()
    changeRights(unauthorized)
    await pass(100)
    expect(ana.doc.getStatus().stopped).not.toBeNull()
    set(luis, "a")
    await pass(100)
    expect(ana.doc.getState()).toEqual({})
  })

  it("asks once, for the id given or for all, and only for those in use", async () => {
    const { network, rights, ana } = await twoClients()
    await network.store.createDoc({ docId: "other", initialState: {} })
    ana.client.createConnection("other").subscribe(() => {})
    await pass(100)
    rights.asked.length = 0

    ana.server!.recheckAccess("not in use")
    await pass(100)
    expect(rights.asked).toEqual([])

    ana.server!.recheckAccess(DOC_ID)
    await pass(100)
    expect(rights.asked).toEqual([DOC_ID])

    rights.asked.length = 0
    ana.server!.recheckAccess()
    await pass(100)
    expect(rights.asked.sort()).toEqual([DOC_ID, "other"])
  })

  it("does not say it is live while access does not answer", async () => {
    const { changeRights, ana } = await twoClients()
    changeRights(() => new Promise(() => {}))
    await pass(100)
    expect(ana.doc.getStatus().connection).toBe("catchingUp")
  })
})

describe("the calls in course", () => {
  it("do not use what access answered from before the change", async () => {
    const { network, rights, ana } = await twoClients()
    await network.store.createDoc({ docId: "other", initialState: {} })
    const answers: PromiseWithResolvers<StateSyncLogDocAccess>[] = []
    rights.of = () => {
      const answer = Promise.withResolvers<StateSyncLogDocAccess>()
      answers.push(answer)
      return answer.promise
    }
    const syncing = headOf(ana.client.createConnection("other"))
    await pass()
    ana.server!.recheckAccess("other")
    answers[0].reject(new StateSyncLogError("unauthorized"))
    await pass()
    expect(answers).toHaveLength(2)
    answers[1].resolve({ readOnly: true })
    await pass()
    expect(await syncing).toMatchObject({ readOnly: true })
  })

  it.each([
    ["sync", "answers"],
    ["sync", "fails"],
    ["getBlobs", "answers"],
    ["getBlobs", "fails"],
  ])("a %s that %s after a refusal does not say it", async (method, ending) => {
    let reading: Promise<void> | undefined
    const held = async <Value>(answer: Promise<Value>) => {
      const value = await answer
      if (reading === undefined) return value
      await reading
      if (ending === "fails") throw new StateSyncLogError("versionRequired")
      return value
    }
    const { changeRights, ana } = await twoClients((connection) => ({
      ...connection,
      sync: (args) => held(connection.sync(args)),
      getBlobs: (args) => held(connection.getBlobs(args)),
    }))
    const read = Promise.withResolvers<void>()
    reading = read.promise
    const connection = ana.client.createConnection(DOC_ID)
    const answer = codeOf(method === "sync" ? headOf(connection) : connection.getBlobs([]))
    await pass(10)
    changeRights(unauthorized)
    await pass(10)
    read.resolve()
    await pass(10)
    expect(await answer).toBe("unauthorized")
  })

  it("do not wait for what access was asked before the change", async () => {
    const { rights, changeRights, ana } = await twoClients()
    rights.of = () => new Promise(() => {})
    const syncing = codeOf(headOf(ana.client.createConnection("other")))
    await pass(10)
    changeRights(unauthorized, "other")
    await pass(10)
    expect(await Promise.race([syncing, pass(100).then(() => "waiting")])).toBe("unauthorized")
  })

  it("an edit sent while access hangs arrives once a new change is answered", async () => {
    const { changeRights, ana, luis } = await twoClients()
    set(ana, "a")
    changeRights(() => new Promise(() => {}))
    await pass(100)
    changeRights(() => ({}))
    await pass(1000)
    expect(ana.doc.getStatus()).toMatchObject({ connection: "live", pendingTxs: 0 })
    expect(luis.doc.getState()).toEqual({ a: 1 })
  })

  it.each([
    ["deleted", "a push"],
    ["restored", "a call"],
  ])("a sync of a document %s before the change, as %s said, does not give what it read", async (ending) => {
    let reading: Promise<void> | undefined
    const { network, changeRights, ana } = await twoClients((connection) => ({
      ...connection,
      sync: async (args) => {
        const value = await connection.sync(args)
        await reading
        return value
      },
    }))
    const read = Promise.withResolvers<void>()
    reading = read.promise
    const connection = ana.client.createConnection(DOC_ID)
    const answer = codeOf(headOf(connection))
    await pass(10)
    const storeDoc = network.store.doc(DOC_ID)
    if (ending === "deleted") {
      await storeDoc.delete()
    } else {
      await storeDoc.resetIncarnation()
      await codeOf(connection.getBlobs(["key"]))
    }
    await pass(10)
    changeRights(unauthorized)
    await pass(10)
    read.resolve()
    await pass(10)
    expect(await answer).toBe("unauthorized")
  })

  it("a getBlobs of a document replaced meanwhile is not answered from the new one", async () => {
    let reading: Promise<void> | undefined
    const { network, changeRights, ana } = await twoClients((connection) => ({
      ...connection,
      getBlobs: async (keys) => {
        await reading
        return connection.getBlobs(keys)
      },
    }))
    await network.store.createDoc({ docId: "other", initialState: {} })
    const read = Promise.withResolvers<void>()
    reading = read.promise
    const answer = codeOf(ana.client.createConnection("other").getBlobs(["key"]))
    await pass(10)
    await network.store.doc("other").delete()
    await network.store.createDoc({ docId: "other", initialState: {} })
    changeRights(() => ({}), "other")
    await pass(10)
    read.resolve()
    await pass(10)
    expect(await answer).toBe("historyMismatch")
  })

  it("an edit that reached the store finishes, and a later one is discarded", async () => {
    let slow = false
    const { changeRights, ana, luis } = await twoClients((connection) => ({
      ...connection,
      append: async (args) => {
        if (slow) await sleep(200)
        return connection.append(args)
      },
    }))
    slow = true
    set(ana, "first")
    await pass(50)
    changeRights(() => ({ readOnly: true }))
    set(ana, "second")
    await pass(5000)
    expect(ana.doc.getStatus()).toMatchObject({ readOnly: true, pendingTxs: 0 })
    expect(ana.doc.getState()).toEqual({ first: 1 })
    expect(luis.doc.getState()).toEqual({ first: 1 })
  })
})

describe("the ephemeral state", () => {
  it.each<[string, Access]>([
    ["at once", () => ({})],
    ["at once, as a reader", () => ({ readOnly: true })],
    ["after a second", () => sleep(1000).then(() => ({}))],
  ])("is seen by the others with no gap when access answers %s", async (_, access) => {
    const { changeRights, ana, luis } = await twoClients()
    changeRights(access)
    expect(await seenDuring(luis, 25_000)).toEqual(['["ana 1"]'])
    ana.state<string>("cursor").setLocal("ana 2")
    luis.state<string>("cursor").setLocal("luis 2")
    await pass(1000)
    expect(valuesOf(luis, "cursor")).toEqual(["ana 2"])
    expect(valuesOf(ana, "cursor")).toEqual(["luis 2"])
  })

  it("is seen with no gap when access fails for some seconds", async () => {
    const { rights, changeRights, ana, luis } = await twoClients()
    changeRights(failing)
    setTimeout(() => {
      rights.of = () => ({})
    }, 10_000)
    expect(await seenDuring(luis, 25_000)).toEqual(['["ana 1"]'])
    expect(ana.doc.getStatus().connection).toBe("live")
  })

  it("carries nothing while access is asked, and then what changed meanwhile", async () => {
    const { changeRights, ana, luis } = await twoClients()
    changeRights(() => sleep(2000).then(() => ({})))
    ana.state<string>("cursor").setLocal("ana 2")
    luis.state<string>("cursor").setLocal("luis 2")
    await pass(1000)
    expect(valuesOf(luis, "cursor")).toEqual(["ana 1"])
    expect(valuesOf(ana, "cursor")).toEqual(["luis 1"])
    await pass(2000)
    expect(valuesOf(luis, "cursor")).toEqual(["ana 2"])
    expect(valuesOf(ana, "cursor")).toEqual(["luis 2"])
  })

  it("goes at once when access refuses", async () => {
    const { changeRights, luis } = await twoClients()
    changeRights(unauthorized)
    await pass(100)
    expect(valuesOf(luis, "cursor")).toEqual([])
  })

  it("goes at once when access refuses after it failed", async () => {
    const { rights, changeRights, ana, luis } = await twoClients()
    changeRights(failing)
    await pass(10)
    rights.of = unauthorized
    await vi.waitFor(() => expect(ana.doc.getStatus().stopped).not.toBeNull())
    await pass(10)
    expect(valuesOf(luis, "cursor")).toEqual([])
  })

  it("comes back at a ping if the client unsubscribes before it reads again", async () => {
    const { network, rights, changeRights, ana } = await twoClients()
    await network.store.createDoc({ docId: "other", initialState: {} })
    const connection = ana.client.createConnection("other")
    const unsubscribe = connection.subscribe(() => {})
    let shown = 49
    const membership = connection.joinEphemeral("session", (push) => {
      if (push.kind === "all") membership.show("cursor", new Uint8Array([shown]))
    })
    await pass(1000)
    changeRights(failing, "other")
    await pass(10)
    unsubscribe()
    rights.of = () => ({})
    shown = 50
    await pass(65_000)
    expect(await storeValues(network.store, "other")).toMatchObject([
      { bytes: new Uint8Array([50]) },
    ])
  })

  it("goes and comes back with the rights for a session with no document", async () => {
    const { network, changeRights, ana } = await twoClients()
    await network.store.createDoc({ docId: "other", initialState: {} })
    const membership = ana.client.createConnection("other").joinEphemeral("session", (push) => {
      if (push.kind === "all") membership.show("cursor", new Uint8Array([49]))
    })
    await pass(1000)
    expect(await storeValues(network.store, "other")).toHaveLength(1)
    changeRights(unauthorized, "other")
    await pass(100)
    expect(await storeValues(network.store, "other")).toEqual([])
    changeRights(() => ({}), "other")
    await pass(100)
    expect(await storeValues(network.store, "other")).toHaveLength(1)
  })

  it.each([
    ["still subscribed", false],
    ["with only a call in course", true],
  ])("of a session that leaves while access is asked, %s, goes from the socket that died too", async (_, unsubscribes) => {
    const { network, rights, changeRights, ana } = await twoClients()
    await network.store.createDoc({ docId: "other", initialState: {} })
    const connection = ana.client.createConnection("other")
    const unsubscribe = connection.subscribe(() => {})
    const membership = connection.joinEphemeral("session", (push) => {
      if (push.kind === "all") membership.show("cursor", new Uint8Array([49]))
    })
    await pass(1000)
    ana.quiet()
    ana.client.notifyClose()
    rights.of = () => new Promise(() => {})
    ana.open()
    await pass(100)
    const syncing = codeOf(headOf(connection))
    membership.leave(false)
    if (unsubscribes) unsubscribe()
    await pass(100)
    expect(await storeValues(network.store, "other")).toHaveLength(1)
    changeRights(() => ({}), "other")
    await pass(100)
    expect(await syncing).toBe("no error")
    expect(await storeValues(network.store, "other")).toEqual([])
  })

  it.each([
    ["while access is asked", false],
    ["after access failed", true],
  ])("does not pass to another document created under the id %s", async (_, failed) => {
    let slow = false
    const { network, changeRights, ana, luis } = await twoClients((connection) => ({
      ...connection,
      // the client takes a while to know that the document is another one
      sync: async (args) => {
        if (slow) await sleep(200)
        return connection.sync(args)
      },
    }))
    luis.cut()
    changeRights(failed ? failing : () => new Promise(() => {}))
    await pass(100)
    await network.store.doc(DOC_ID).delete()
    await network.store.createDoc({ docId: DOC_ID, initialState: {} })
    expect(await storeValues(network.store, DOC_ID)).toEqual([])
    slow = true
    changeRights(() => ({}))
    for (let passed = 0; passed < 5000; passed += 50) {
      await pass(50)
      expect(await storeValues(network.store, DOC_ID)).toEqual([])
    }
    expect(ana.doc.getStatus().stopped).toMatchObject({ reason: "historyReplaced" })
  })

  it("does not pass to another document created while access was about to answer", async () => {
    const { network, changeRights, ana, luis } = await twoClients()
    luis.cut()
    const answer = Promise.withResolvers<StateSyncLogDocAccess>()
    changeRights(() => answer.promise)
    await pass(100)
    await network.store.doc(DOC_ID).delete()
    await network.store.createDoc({ docId: DOC_ID, initialState: {} })
    const seen: string[] = []
    network.store
      .doc(DOC_ID)
      .createConnection()
      .joinEphemeral("watcher", (push) => seen.push(push.kind))
    await pass()
    answer.resolve({})
    await pass(5000)
    expect(seen).toEqual(["all"])
    expect(ana.doc.getStatus().stopped).toMatchObject({ reason: "historyReplaced" })
  })

  it("asks access once more, whatever the sessions, if the document ends meanwhile", async () => {
    const { network, rights, changeRights, ana } = await twoClients()
    const other = await network.store.createDoc({ docId: "other", initialState: {} })
    const connection = ana.client.createConnection("other")
    for (let i = 0; i < 5; i++) connection.joinEphemeral(`session ${i}`, () => {})
    await pass(1000)
    rights.asked.length = 0
    changeRights(() => new Promise(() => {}), "other")
    connection.subscribe(() => {})
    await pass(10)
    await network.store.doc(other.docId).delete()
    await pass(10)
    expect(rights.asked).toEqual(["other", "other"])
  })

  it("does not pass to another document at a ping that comes before the client reads", async () => {
    const { network, rights, changeRights, ana, luis } = await twoClients()
    luis.cut()
    changeRights(failing)
    // long enough for the client to wait more than a ping before it tries again
    await pass(16_500)
    await network.store.doc(DOC_ID).delete()
    await network.store.createDoc({ docId: DOC_ID, initialState: {} })
    rights.of = () => ({})
    for (let passed = 0; passed < 30_000; passed += 100) {
      await pass(100)
      expect(await storeValues(network.store, DOC_ID)).toEqual([])
    }
    expect(ana.doc.getStatus().stopped).toMatchObject({ reason: "historyReplaced" })
  })

  it.each([
    ["with its document open", DOC_ID],
    ["with no document open", "other"],
  ])("leaves at once when the document is restored while access is asked, %s", async (_, docId) => {
    const { network, changeRights, ana, luis } = await twoClients()
    luis.cut()
    if (docId === "other") {
      await network.store.createDoc({ docId, initialState: {} })
      showing(ana, docId)
      await pass(1000)
    }
    expect(await storeValues(network.store, docId)).toHaveLength(1)
    changeRights(() => new Promise(() => {}), docId)
    await pass(10)
    await network.store.doc(docId).resetIncarnation()
    expect(await storeValues(network.store, docId)).toEqual([])
    await pass(65_000)
    expect(await storeValues(network.store, docId)).toEqual([])
  })

  it.each([
    ["while access is asked", () => sleep(500).then(() => ({}))],
    ["after access failed", failing],
  ])("is not said to leave a document it was never in, by a client gone %s", async (_, access) => {
    const { network, changeRights, ana, luis } = await twoClients()
    luis.cut()
    changeRights(access)
    await pass(10)
    await network.store.doc(DOC_ID).delete()
    await network.store.createDoc({ docId: DOC_ID, initialState: {} })
    const seen: string[] = []
    network.store
      .doc(DOC_ID)
      .createConnection()
      .joinEphemeral("watcher", (push) => seen.push(push.kind))
    await pass(10)
    ana.doc.dispose()
    await pass(3000)
    expect(seen).toEqual(["all"])
  })

  it("is repaired by a ping when the store fails as the session joins again", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {})
    let failures = 0
    const { changeRights, ana, luis } = await twoClients(failingJoins(() => failures-- > 0))
    failures = 1
    changeRights(() => ({}))
    ana.state<string>("cursor").setLocal("ana 2")
    luis.state<string>("cursor").setLocal("luis 2")
    await pass(65_000)
    expect(logged).toHaveBeenCalledOnce()
    expect(valuesOf(luis, "cursor")).toEqual(["ana 2"])
    expect(valuesOf(ana, "cursor")).toEqual(["luis 2"])
  })
})

describe("a session that only shows a value, when its document is replaced by another one", () => {
  it.each<[string, Access, number]>([
    ["is out if access refuses the new one", unauthorized, 0],
    ["comes back at a ping if access allows it", () => ({}), 1],
  ])("%s", async (_, access, there) => {
    const { network, rights, ana } = await twoClients()
    await network.store.createDoc({ docId: "other", initialState: {} })
    showing(ana, "other")
    await pass(1000)
    rights.of = access
    rights.asked.length = 0
    await network.store.doc("other").delete()
    await network.store.createDoc({ docId: "other", initialState: {} })
    expect(await storeValues(network.store, "other")).toEqual([])
    await pass(65_000)
    expect(rights.asked).toContain("other")
    expect(await storeValues(network.store, "other")).toHaveLength(there)
  })

  it("does not join the new one with what access answered for the old one", async () => {
    const { network, rights, ana } = await twoClients()
    await network.store.createDoc({ docId: "other", initialState: {} })
    const answer = Promise.withResolvers<StateSyncLogDocAccess>()
    rights.of = () => answer.promise
    showing(ana, "other")
    await pass(100)
    await network.store.doc("other").delete()
    await network.store.createDoc({ docId: "other", initialState: {} })
    rights.of = unauthorized
    answer.resolve({})
    await pass(100)
    expect(await storeValues(network.store, "other")).toEqual([])
    await pass(65_000)
    expect(await storeValues(network.store, "other")).toEqual([])
  })
})

it("opens no more documents than a channel may have", async () => {
  const { rights, ana } = await twoClients()
  rights.of = unauthorized
  ana.client.createConnection("refused").joinEphemeral("session", () => {})
  await pass(10)
  rights.of = () => ({})
  for (let i = 0; i < 999; i++) ana.client.createConnection(`doc ${i}`).subscribe(() => {})
  await pass(10)
  rights.asked.length = 0
  ana.server!.recheckAccess("refused")
  await pass(10)
  expect(rights.asked).toEqual([])
})
