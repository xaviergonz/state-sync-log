import { expect, it } from "vitest"
import {
  draft,
  StateSyncLogError,
  type StateSyncLogPush,
  StateSyncLogStore,
  update,
} from "../../src/index"
import { StateSyncLogProtocolClient } from "../../src/protocol/client"
import { StateSyncLogProtocolServer } from "../../src/protocol/server"
import { encodeMessage } from "../../src/protocol/wire"
import { loadDoc, settle } from "../utils"
import { createLink, sentMessages, type TestChannel } from "./testLink"

// A channel takes 1000 documents in use at a time. A subscription over that is refused, and the
// client is told: a document whose pushes will not come is not shown as live.

type Board = { n: number }

/** A store with the document "live", and a channel whose client may not open "denied-…" ids. */
async function setup(heartbeatMs = 0) {
  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc<Board>({ docId: "live", initialState: { n: 0 } })
  const link = createLink()
  const server = new StateSyncLogProtocolServer({
    channel: link.server,
    store,
    access: (docId) => {
      if (docId.startsWith("denied-")) throw new StateSyncLogError("unauthorized")
      return {}
    },
  })
  const client = new StateSyncLogProtocolClient({ channel: link.client, heartbeatMs })
  /** Subscriptions the server refuses to open, which count as wanted all the same. */
  const fill = (count: number) =>
    Array.from({ length: count }, (_, i) =>
      client.createConnection(`denied-${i}`).subscribe(() => {})
    )
  const writer = await loadDoc<Board>({ connection: storeDoc.createConnection() })
  const write = async (n: number) => {
    const tx = update(() => {
      draft(writer).n = n
    })!
    await tx.whenDecided()
    await settle()
  }
  const close = () => {
    client.dispose()
    server.dispose()
    store.dispose()
  }
  return { link, client, fill, write, close }
}

/** The attempt of the last subscribe the client sent for `docId`. */
function lastAttempt(channel: TestChannel, docId: string): number | undefined {
  let attempt: number | undefined
  for (const message of sentMessages(channel)) {
    if (message?.type === "subscribe" && message.docId === docId) attempt = message.attempt
  }
  return attempt
}

it("a document whose subscription is refused for the limit does not load as if it were live", async () => {
  const { client, fill, write, close } = await setup()
  try {
    const unsubscribes = fill(1000)
    await settle()
    await expect(loadDoc<Board>({ connection: client.createConnection("live") })).rejects.toEqual(
      new StateSyncLogError(
        "unavailable",
        "the client has 1000 documents in use on this channel already"
      )
    )

    // once the client is done with another one, the next attempt gets its pushes
    unsubscribes[0]()
    await settle()
    const reader = await loadDoc<Board>({ connection: client.createConnection("live") })
    expect(reader.getStatus().connection).toBe("live")
    await write(1)
    expect(reader.getState()).toStrictEqual({ n: 1 })
  } finally {
    close()
  }
})

it("with one subscription less than the limit, the document loads and gets the pushes", async () => {
  const { client, fill, write, close } = await setup()
  try {
    fill(999)
    await settle()
    const reader = await loadDoc<Board>({ connection: client.createConnection("live") })
    await write(1)
    expect(reader.getState()).toStrictEqual({ n: 1 })
  } finally {
    close()
  }
})

it("a refused subscription is told to its listeners as disconnected, and is not counted as a push", async () => {
  const { client, fill, write, close } = await setup(10)
  try {
    fill(1000)
    await settle()
    const heard: StateSyncLogPush["kind"][] = []
    client.createConnection("live").subscribe((push) => heard.push(push.kind))
    await settle()
    expect(heard).toStrictEqual(["disconnected"])
    await write(1)
    // several heartbeats: the count of pushes the server says in its pongs is the client's, so
    // nobody is told to read
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(heard).toStrictEqual(["disconnected"])
  } finally {
    close()
  }
})

it("a refusal that arrives after the client unsubscribed and subscribed again is not for the new subscription", async () => {
  const { link, client, fill, write, close } = await setup()
  try {
    const unsubscribes = fill(1000)
    await settle()
    const connection = client.createConnection("live")
    // all of it sent before anything comes back: a subscribe that is refused, its unsubscribe,
    // a place that frees, and the subscribe of the load, which is taken
    connection.subscribe(() => {})()
    unsubscribes[0]()
    const reader = await loadDoc<Board>({ connection })
    await settle()
    const refusals = sentMessages(link.server).filter((message) => message?.type === "refused")
    expect(refusals).toHaveLength(1)
    expect(refusals[0]).not.toMatchObject({ attempt: lastAttempt(link.client, "live") })

    expect(reader.getStatus().connection).toBe("live")
    await write(1)
    expect(reader.getState()).toStrictEqual({ n: 1 })
  } finally {
    close()
  }
})

it("a document refused once it is loaded stops being live, and subscribes again with its next read", async () => {
  const { link, client, write, close } = await setup()
  try {
    const reader = await loadDoc<Board>({ connection: client.createConnection("live") })
    await settle()
    expect(reader.getStatus().connection).toBe("live")
    const refused = lastAttempt(link.client, "live")!

    // what the server would send had it had no room for that subscribe
    link.client.receive(
      encodeMessage({ type: "refused", docId: "live", attempt: refused, code: "unavailable" })
    )
    await settle()
    expect(reader.getStatus().connection).not.toBe("live")

    // the document reads again after a while, and that read is a new attempt
    await expect.poll(() => reader.getStatus().connection, { timeout: 5000 }).toBe("live")
    expect(lastAttempt(link.client, "live")).not.toBe(refused)
    await write(1)
    expect(reader.getState()).toStrictEqual({ n: 1 })

    // the refusal of the attempt before changes nothing now
    link.client.receive(
      encodeMessage({ type: "refused", docId: "live", attempt: refused, code: "unavailable" })
    )
    await settle()
    expect(reader.getStatus().connection).toBe("live")
  } finally {
    close()
  }
})
