import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { StateSyncLogProtocolClient } from "../../src/protocol/client"
import { encodeMessage } from "../../src/protocol/wire"
import { codeOf } from "../utils"
import { createLink, sentMessages } from "./testLink"

const TIMEOUT_MS = 1000

/** A client whose calls the test answers by hand, by the order they were made in (from 0). */
function clientAnsweredByHand() {
  const link = createLink()
  const client = new StateSyncLogProtocolClient({
    channel: link.client,
    callTimeoutMs: TIMEOUT_MS,
    heartbeatMs: 0,
  })
  const connection = client.createConnection("doc")
  const states: string[] = []
  return {
    client,
    states,
    ask() {
      const call = states.push("waiting") - 1
      void codeOf(connection.getBlobs([`key-${call}`])).then((code) => {
        states[call] = code === "no error" ? "answered" : code
      })
    },
    answer(call: number, failed = false) {
      const requests = sentMessages(link.client).filter((message) => message?.type === "request")
      const { id } = requests[call] as { id: number }
      link.client.receive(
        encodeMessage(
          failed
            ? { type: "error", id, code: "unavailable", message: "busy" }
            : { type: "result", id, value: [null] }
        )
      )
    },
  }
}

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

it.each([
  ["in the order of the calls", [0, 1, 2, 3]],
  ["in another order", [2, 0, 3, 1]],
])("calls answered one after the other over a slow link do not expire, %s", async (_, order) => {
  const { client, states, ask, answer } = clientAnsweredByHand()
  for (let i = 0; i < 4; i++) ask()
  for (const i of order) {
    // each answer in less than the time of a call, and all of them in more than three times it
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS * 0.8)
    answer(i)
    await vi.advanceTimersByTimeAsync(0)
  }
  expect(states).toEqual(["answered", "answered", "answered", "answered"])
  client.dispose()
})

it("an answer that is a failure gives time to the calls after it too", async () => {
  const { client, states, ask, answer } = clientAnsweredByHand()
  ask()
  ask()
  await vi.advanceTimersByTimeAsync(TIMEOUT_MS * 0.8)
  answer(0, true)
  await vi.advanceTimersByTimeAsync(TIMEOUT_MS * 0.8)
  expect(states).toEqual(["unavailable", "waiting"])
  // and no more than the time of a call
  await vi.advanceTimersByTimeAsync(TIMEOUT_MS * 0.2)
  expect(states).toEqual(["unavailable", "unavailable"])
  client.dispose()
})

it("a call whose answer is lost expires, however many others are made and answered", async () => {
  const { client, states, ask, answer } = clientAnsweredByHand()
  ask() // its answer never comes
  // the ones made in its first `TIMEOUT_MS` give it time, the last of them answered at the end
  // of it. The ones made later do not
  for (let i = 1; i <= 19; i++) {
    ask()
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS / 10)
    answer(i)
  }
  await vi.advanceTimersByTimeAsync(TIMEOUT_MS / 10 - 1)
  expect(states[0]).toBe("waiting")
  await vi.advanceTimersByTimeAsync(1)
  expect(states[0]).toBe("unavailable")
  expect(states.slice(1).every((state) => state === "answered")).toBe(true)
  client.dispose()
})

it("a late answer to a call that expired gives no time to the others", async () => {
  const { client, states, ask, answer } = clientAnsweredByHand()
  ask()
  await vi.advanceTimersByTimeAsync(TIMEOUT_MS / 2)
  ask()
  await vi.advanceTimersByTimeAsync(TIMEOUT_MS / 2)
  expect(states).toEqual(["unavailable", "waiting"])
  answer(0)
  await vi.advanceTimersByTimeAsync(TIMEOUT_MS / 2)
  expect(states).toEqual(["unavailable", "unavailable"])
  client.dispose()
})
