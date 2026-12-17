import { expect, it } from "vitest"
import { StateSyncLogProtocolClient } from "../../src/protocol/client"
import { decodeMessage, encodeMessage } from "../../src/protocol/wire"

// An answer is heard by whoever made the call in a microtask, and a push by its listeners at
// once: a push that came right behind an answer, in the same turn, was heard before it.

it("gives an answer and the push that came behind it in the order they came", async () => {
  const sent: Uint8Array[] = []
  let deliver: (message: Uint8Array) => void = () => {}
  const client = new StateSyncLogProtocolClient({
    channel: {
      send: (message) => {
        sent.push(message)
      },
      onMessage(listener) {
        deliver = listener
        return () => {}
      },
    },
    heartbeatMs: 0,
  })
  const connection = client.createConnection("doc")
  const heard: string[] = []
  connection.subscribe((push) => heard.push(`push ${push.kind}`))
  const answer = connection.getBlobs(["k"]).then(() => heard.push("answer"))
  const request = sent.map((bytes) => decodeMessage(bytes)).find((m) => m?.type === "request")
  if (request?.type !== "request") throw new Error("no request was sent")

  // both in one turn, as a channel that hands over everything it has read does
  deliver(encodeMessage({ type: "result", id: request.id, value: [null] }))
  deliver(encodeMessage({ type: "push", docId: "doc", push: { kind: "behind" } }))
  deliver(
    encodeMessage({
      type: "push",
      docId: "doc",
      push: { kind: "head", headVersion: 2, incarnation: "i" },
    })
  )
  await answer
  await Promise.resolve()

  expect(heard).toEqual(["answer", "push behind", "push head"])
  client.notifyClose()
})

it("gives an error answer and the push that came behind it in the order they came", async () => {
  const sent: Uint8Array[] = []
  let deliver: (message: Uint8Array) => void = () => {}
  const client = new StateSyncLogProtocolClient({
    channel: {
      send: (message) => {
        sent.push(message)
      },
      onMessage(listener) {
        deliver = listener
        return () => {}
      },
    },
    heartbeatMs: 0,
  })
  const connection = client.createConnection("doc")
  const heard: string[] = []
  connection.subscribe((push) => heard.push(`push ${push.kind}`))
  const answer = connection.getBlobs(["k"]).catch(() => heard.push("error"))
  const request = sent.map((bytes) => decodeMessage(bytes)).find((m) => m?.type === "request")
  if (request?.type !== "request") throw new Error("no request was sent")

  deliver(encodeMessage({ type: "error", id: request.id, code: "unavailable", message: "busy" }))
  deliver(encodeMessage({ type: "push", docId: "doc", push: { kind: "behind" } }))
  await answer
  await Promise.resolve()

  expect(heard).toEqual(["error", "push behind"])
  client.notifyClose()
})

it("gives them in that order also when the channel delivers them before `send` returns", async () => {
  let deliver: (message: Uint8Array) => void = () => {}
  const client = new StateSyncLogProtocolClient({
    channel: {
      // a channel within the process: what the server says comes while the call is being sent
      send: (bytes) => {
        const message = decodeMessage(bytes)
        if (message?.type !== "request") {
          return
        }
        deliver(encodeMessage({ type: "result", id: message.id, value: [null] }))
        deliver(encodeMessage({ type: "push", docId: "doc", push: { kind: "behind" } }))
        deliver(
          encodeMessage({
            type: "push",
            docId: "doc",
            push: { kind: "head", headVersion: 2, incarnation: "i" },
          })
        )
      },
      onMessage(listener) {
        deliver = listener
        return () => {}
      },
    },
    heartbeatMs: 0,
  })
  const connection = client.createConnection("doc")
  const heard: string[] = []
  connection.subscribe((push) => heard.push(`push ${push.kind}`))
  await connection.getBlobs(["k"]).then(() => heard.push("answer"))
  await Promise.resolve()

  expect(heard).toEqual(["answer", "push behind", "push head"])
  client.notifyClose()
})

it("gives a push at once when no answer is on its way", () => {
  let deliver: (message: Uint8Array) => void = () => {}
  const client = new StateSyncLogProtocolClient({
    channel: {
      send: () => {},
      onMessage(listener) {
        deliver = listener
        return () => {}
      },
    },
    heartbeatMs: 0,
  })
  const heard: string[] = []
  client.createConnection("doc").subscribe((push) => heard.push(push.kind))
  deliver(encodeMessage({ type: "push", docId: "doc", push: { kind: "behind" } }))
  expect(heard).toEqual(["behind"])
  client.notifyClose()
})

it("gives two pushes in the order they came, whenever each of them came", async () => {
  const sent: Uint8Array[] = []
  let deliver: (message: Uint8Array) => void = () => {}
  const client = new StateSyncLogProtocolClient({
    channel: {
      send: (message) => {
        sent.push(message)
      },
      onMessage(listener) {
        deliver = listener
        return () => {}
      },
    },
    heartbeatMs: 0,
  })
  const connection = client.createConnection("doc")
  const heard: string[] = []
  connection.subscribe((push) => heard.push(`push ${push.kind}`))
  const answer = connection.getBlobs(["k"]).then(() => heard.push("answer"))
  const request = sent.map((bytes) => decodeMessage(bytes)).find((m) => m?.type === "request")
  if (request?.type !== "request") throw new Error("no request was sent")

  // an answer, a push right behind it, and another one a moment later
  deliver(encodeMessage({ type: "result", id: request.id, value: [null] }))
  queueMicrotask(() =>
    deliver(
      encodeMessage({
        type: "push",
        docId: "doc",
        push: { kind: "head", headVersion: 2, incarnation: "i" },
      })
    )
  )
  deliver(encodeMessage({ type: "push", docId: "doc", push: { kind: "behind" } }))
  await answer
  await Promise.resolve()
  await Promise.resolve()

  expect(heard).toEqual(["answer", "push behind", "push head"])
  client.notifyClose()
})

it("gives nothing of a channel that closed to the one that opens next", async () => {
  let deliver: (message: Uint8Array) => void = () => {}
  const client = new StateSyncLogProtocolClient({
    channel: {
      // what the server says comes while the call is being sent, and waits for the call to be made
      send: (bytes) => {
        if (decodeMessage(bytes)?.type === "request") {
          deliver(
            encodeMessage({
              type: "push",
              docId: "doc",
              push: { kind: "deleted", incarnation: "k" },
            })
          )
        }
      },
      onMessage(listener) {
        deliver = listener
        return () => {}
      },
    },
    heartbeatMs: 0,
  })
  const connection = client.createConnection("doc")
  const heard: string[] = []
  connection.subscribe((push) => heard.push(push.kind))
  const call = connection.getBlobs(["k"]).catch(() => {})
  // the link goes down and comes back before anything else runs
  client.notifyClose()
  client.notifyOpen()
  await call
  for (let i = 0; i < 10; i++) await Promise.resolve()

  expect(heard).toEqual(["disconnected", "behind"])
  client.notifyClose()
})
