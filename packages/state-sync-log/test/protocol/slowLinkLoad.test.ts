import { describe, expect, it } from "vitest"
import { StateSyncLogDoc, StateSyncLogStore } from "../../src/index"
import {
  type StateSyncLogMessageChannel,
  StateSyncLogProtocolClient,
  StateSyncLogProtocolServer,
} from "../../src/protocol"
import { headOf } from "../utils"

const MS_PER_ANSWER = 5
const CALL_TIMEOUT_MS = 300

/**
 * A link with a narrow way down: what the server sends arrives one message every 5 ms, in
 * order (a slow network, at a scale a test can wait for).
 */
function slowLink() {
  const end = () => {
    const listeners = new Set<(message: Uint8Array) => void>()
    return {
      listeners,
      onMessage(listener: (message: Uint8Array) => void) {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
      deliver(message: Uint8Array) {
        for (const listener of [...listeners]) listener(message)
      },
    }
  }
  const clientEnd = end()
  const serverEnd = end()
  let down: Promise<void> = Promise.resolve()
  const client: StateSyncLogMessageChannel = {
    onMessage: clientEnd.onMessage,
    send: (message) => queueMicrotask(() => serverEnd.deliver(message)),
  }
  const server: StateSyncLogMessageChannel = {
    onMessage: serverEnd.onMessage,
    send: (message) => {
      down = down.then(
        () =>
          new Promise<void>((resolve) =>
            setTimeout(() => {
              clientEnd.deliver(message)
              resolve()
            }, MS_PER_ANSWER)
          )
      )
    },
  }
  return { client, server }
}

describe("every chunk of a head is asked for at the same time", () => {
  it("loads a document whose chunks take longer to arrive than one call may take", async () => {
    const card = (i: number) => ({ id: `c${i}`, title: `Card number ${i}`, body: "x".repeat(400) })
    const initialState = { cards: Array.from({ length: 5_000 }, (_, i) => card(i)) }
    const store = new StateSyncLogStore()
    const storeDoc = await store.createDoc({ initialState })

    const link = slowLink()
    new StateSyncLogProtocolServer({
      channel: link.server,
      store,
    })
    const client = new StateSyncLogProtocolClient({
      channel: link.client,
      callTimeoutMs: CALL_TIMEOUT_MS,
    })
    const connection = client.createConnection(storeDoc.docId)

    // Each chunk alone arrives well within the time a call may take (one answer is 5 ms), but
    // all of them, one after another down the link, take longer than that
    const direct = storeDoc.createConnection()
    const keys: string[] = [(await headOf(direct)).root]
    let chunks = 0
    for (let next = keys.shift(); next !== undefined; next = keys.shift()) {
      chunks++
      const bytes = (await direct.getBlobs([next]))[0]
      const refs = new TextDecoder().decode(bytes!).matchAll(/\[1,"([0-9a-f]{32})"\]/g)
      for (const ref of refs) keys.push(ref[1])
    }
    expect(chunks * MS_PER_ANSWER).toBeGreaterThan(CALL_TIMEOUT_MS)

    // and the document loads over it all the same
    const doc = await StateSyncLogDoc.load<typeof initialState>({
      connection,
      autoCommit: false,
    })
    expect(doc.getSyncedState().cards.length).toBe(5_000)
    doc.dispose()
  }, 30_000)
})
