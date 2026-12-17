import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { ephemeralState, type StateSyncLogEphemeralPeer } from "../../src/ephemeral"
import { computed, reaction, type StateSyncLogDoc } from "../../src/index"
import { createNetwork, pass } from "./network"

// The examples of docs/13-ephemeral-state.md, as they are written there, run between clients.

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

type Board = object
type User = { id: string; name: string; color: string }
type Cursor = { user: User; x: number; y: number }
type BoardDoc = StateSyncLogDoc<Board>

const usersOf = (doc: BoardDoc) => ephemeralState<User>(doc, "users")
const cursorsOf = (doc: BoardDoc) => ephemeralState<Cursor>(doc, "cursors")
const typingOf = (doc: BoardDoc) => ephemeralState<boolean>(doc, "typing")
const clapsOf = (doc: BoardDoc) => ephemeralState<number>(doc, "claps")

const users: User[] = [
  { id: "ana", name: "Ana", color: "red" },
  { id: "luis", name: "Luis", color: "blue" },
]

/** What a page of the board has: its elements, and what it draws. */
function page(doc: BoardDoc, me: User) {
  const board = {
    onpointermove: null as ((event: { clientX: number; clientY: number }) => void) | null,
    onpointerleave: null as (() => void) | null,
  }
  const input = { oninput: null as (() => void) | null }
  const clapButton = { onclick: null as (() => void) | null }
  const drawn: (readonly StateSyncLogEphemeralPeer<Cursor>[])[] = []
  const drawCursors = (peers: readonly StateSyncLogEphemeralPeer<Cursor>[]) => drawn.push(peers)
  const clapped: number[] = []
  const animateClaps = (count: number) => clapped.push(count)
  const toBoard = (event: { clientX: number; clientY: number }) => ({
    x: event.clientX,
    y: event.clientY,
  })

  // live cursors
  const cursors = cursorsOf(doc)
  board.onpointermove = (event) => cursors.setLocal({ user: me, ...toBoard(event) })
  board.onpointerleave = () => cursors.setLocal(null) // still in the avatars

  // not called for its own moves
  reaction(cursors, ({ peers }) => peers, drawCursors, { fireImmediately: true })

  // "is typing"
  const typing = typingOf(doc)
  let idle: ReturnType<typeof setTimeout>
  input.oninput = () => {
    typing.setLocal(true)
    clearTimeout(idle)
    idle = setTimeout(() => typing.setLocal(null), 3000)
  }

  // who is typing: two keys crossed by session
  const whoTypes = computed([usersOf(doc), typing], (users, typing) =>
    users.peers
      .filter(({ sessionId }) => typing.peers.some((peer) => peer.sessionId === sessionId))
      .map(({ value }) => value.name)
  )

  // something that happens once (a clap): a counter
  const claps = clapsOf(doc)
  // on joining: without it, the others could not tell the first clap from an old one
  claps.setLocal(0)
  clapButton.onclick = () => claps.setLocal((claps.getState().local ?? 0) + 1)

  reaction(
    claps,
    ({ peers }) => peers,
    (peers, previous = []) => {
      for (const { sessionId, value } of peers) {
        const before = previous.find((peer) => peer.sessionId === sessionId)
        if (before && value > before.value) {
          animateClaps(value - before.value)
        }
      }
    }
  )

  usersOf(doc).setLocal(me)
  return { board, input, clapButton, drawn, clapped, whoTypes }
}

it("runs the examples of the page between two clients", async () => {
  const network = await createNetwork()
  const anaClient = await network.connect()
  const luisClient = await network.connect()
  const ana = page(anaClient.doc, users[0])
  const luis = page(luisClient.doc, users[1])
  await pass()

  // cursors: Ana's own moves do not draw on her page
  const drawnByAna = ana.drawn.length
  ana.board.onpointermove?.({ clientX: 10, clientY: 20 })
  await pass(100)
  expect(ana.drawn).toHaveLength(drawnByAna)
  expect(luis.drawn.at(-1)?.map(({ value }) => value)).toEqual([{ user: users[0], x: 10, y: 20 }])
  ana.board.onpointerleave?.()
  await pass()
  expect(luis.drawn.at(-1)).toEqual([])
  // still in the avatars
  expect(
    usersOf(luisClient.doc)
      .getState()
      .peers.map(({ value }) => value)
  ).toEqual([users[0]])

  // typing
  luis.input.oninput?.()
  await pass()
  expect(ana.whoTypes()).toEqual(["Luis"])
  await pass(3000)
  expect(ana.whoTypes()).toEqual([])

  // claps: two in a row count two
  ana.clapButton.onclick?.()
  ana.clapButton.onclick?.()
  await pass(100)
  expect(luis.clapped.reduce((sum, count) => sum + count, 0)).toBe(2)
  expect(ana.clapped).toEqual([])
  // and a newcomer does not see the old ones
  const carlaClient = await network.connect()
  const carla = page(carlaClient.doc, { id: "carla", name: "Carla", color: "green" })
  await pass(100)
  expect(carla.clapped).toEqual([])
})
