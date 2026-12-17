import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { seededRandom } from "../utils"
import { createNetwork, DOC_ID, type Network, pass, storeValues, type TestClient } from "./network"

// Clients that show and take back values while their sockets are cut, come back, are replaced
// by new ones while the old ones still hang on, and lag. Once everything is quiet, each one shows
// what the store has: of the others as peers, and of itself as local.

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

const KEYS = ["users", "cursors", "typing"]

/** What the store has, by session and key, through a join of its own. */
async function storeValuesBySession(network: Network) {
  const values = new Map<string, Record<string, unknown>>()
  for (const { sessionId, key, bytes } of await storeValues(network.store, DOC_ID)) {
    const of = values.get(sessionId) ?? {}
    of[key] = JSON.parse(new TextDecoder().decode(bytes))
    values.set(sessionId, of)
  }
  return values
}

async function race(seed: number) {
  const below = seededRandom(seed)
  const random = () => below(1_000_000) / 1_000_000
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]
  const network = await createNetwork()
  const clients: TestClient[] = []
  const old: NonNullable<ReturnType<TestClient["quiet"]>>[] = []
  for (let i = 0; i < 4; i++) {
    const client = await network.connect()
    client.listen(...KEYS)
    clients.push(client)
  }
  let next = 0
  for (let step = 0; step < 60; step++) {
    const client = pick(clients)
    const roll = random()
    if (roll < 0.5) {
      client.state<number>(pick(KEYS)).setLocal(random() < 0.3 ? null : next++)
    } else if (roll < 0.6) {
      client.cut()
    } else if (roll < 0.7) {
      // a new socket, which may replace one that went quiet and still hangs on
      if (client.server === null) {
        client.client.notifyClose()
        client.open()
      }
    } else if (roll < 0.78) {
      // nobody is told: the old socket closes or talks later
      const quieted = client.quiet()
      if (quieted !== null) old.push(quieted)
    } else if (roll < 0.84 && old.length > 0) {
      const late = old.splice(Math.floor(random() * old.length), 1)[0]
      if (random() < 0.5) late.server.dispose()
      else late.toServer(new Uint8Array([0]))
    } else if (roll < 0.92) {
      client.setUnsentBytes(random() < 0.5 ? Number.MAX_SAFE_INTEGER : 0)
    }
    await pass(Math.floor(random() * 3000))
  }

  for (const client of clients) {
    client.setUnsentBytes(0)
    if (client.server === null) {
      client.client.notifyClose()
      client.open()
    }
  }
  await pass(20_000)
  const values = await storeValuesBySession(network)
  for (const client of clients) {
    const own = client.sessionId()
    for (const key of KEYS) {
      const state = client.state(key).getState()
      expect(state.local, `seed ${seed}`).toEqual(values.get(own)?.[key] ?? null)
      const expected: Record<string, unknown> = {}
      for (const [sessionId, of] of values) {
        if (sessionId !== own && key in of) expected[sessionId] = of[key]
      }
      const peers = Object.fromEntries(
        state.peers.map(({ sessionId, value }) => [sessionId, value])
      )
      expect(peers, `seed ${seed}, key ${key}`).toEqual(expected)
    }
  }
  for (const late of old) late.server.dispose()
}

it("leaves every client with what the store has, whatever the cuts, returns and lags", async () => {
  for (let seed = 1; seed <= 40; seed++) await race(seed)
}, 60_000)
