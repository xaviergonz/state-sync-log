import {
  draft,
  StateSyncLogDoc,
  StateSyncLogMemoryStoreStorage,
  StateSyncLogStore,
  update,
} from "state-sync-log"
import { ephemeralState } from "state-sync-log/ephemeral"
import {
  StateSyncLogWebSocketClient,
  type StateSyncLogWebSocketEvent,
  type StateSyncLogWebSocketLike,
  StateSyncLogWebSocketServer,
} from "state-sync-log/websocket"
import { expect, it, vi } from "vitest"

// In jsdom, a TextEncoder and a socket give bytes of another realm: not `instanceof` the
// Uint8Array and the ArrayBuffer there are here.
const OtherUint8Array = new TextEncoder().encode("").constructor as Uint8ArrayConstructor

type State = { title: string }

async function storeWithDoc() {
  const store = new StateSyncLogStore({ storage: new StateSyncLogMemoryStoreStorage() })
  await store.createDoc<State>({ docId: "d", initialState: { title: "one" } })
  return store
}

type Listener = (event: StateSyncLogWebSocketEvent) => void

/** One end of a socket that delivers what is sent as an ArrayBuffer of the other realm. */
class End implements StateSyncLogWebSocketLike {
  binaryType = ""
  readyState = 0
  bufferedAmount = 0
  other: End | null = null
  private readonly listeners = new Map<string, Set<Listener>>()

  send(message: Uint8Array) {
    const { buffer } = OtherUint8Array.from(message)
    queueMicrotask(() => this.other?.tell({ type: "message", data: buffer }))
  }
  close() {}
  addEventListener(type: string, listener: Listener) {
    const listeners = this.listeners.get(type) ?? new Set()
    this.listeners.set(type, listeners.add(listener))
  }
  removeEventListener(type: string, listener: Listener) {
    this.listeners.get(type)?.delete(listener)
  }
  tell(event: StateSyncLogWebSocketEvent) {
    for (const listener of this.listeners.get(event.type) ?? []) listener(event)
  }
}

it("is tested with bytes of two realms", () => {
  expect(OtherUint8Array).not.toBe(Uint8Array)
})

it("commits a document", async () => {
  const store = await storeWithDoc()
  const doc = await StateSyncLogDoc.load<State>({ connection: store.doc("d").createConnection() })
  update(() => {
    draft(doc).title = "two"
  })
  await doc.commit()
  expect(doc.getState()).toEqual({ title: "two" })
})

it("loads and edits a document over a socket, and shows its ephemeral state", async () => {
  const store = await storeWithDoc()
  const clients: StateSyncLogWebSocketClient[] = []
  const connect = async () => {
    class Socket extends End {
      constructor() {
        super()
        const there = new End()
        this.other = there
        there.other = this
        there.readyState = 1
        new StateSyncLogWebSocketServer({ socket: there, store })
        queueMicrotask(() => {
          this.readyState = 1
          this.tell({ type: "open" })
        })
      }
    }
    const client = new StateSyncLogWebSocketClient({ url: "ws://here", WebSocket: Socket })
    clients.push(client)
    return StateSyncLogDoc.load<State>({ connection: client.createConnection("d") })
  }
  const ana = await connect()
  const luis = await connect()
  const seen = ephemeralState<string>(luis, "users")
  seen.subscribe(() => {})
  update(() => {
    draft(ana).title = "two"
  })
  ephemeralState<string>(ana, "users").setLocal("Ana")
  await vi.waitFor(() => {
    expect(luis.getState()).toEqual({ title: "two" })
    expect(seen.getState().peers.map(({ value }) => value)).toEqual(["Ana"])
  })
  for (const client of clients) client.close()
})
