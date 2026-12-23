import { describe, expect, it } from "vitest"
import { applyOps, failValidation, memoValidation, type StateSyncLogOp } from "../../src/index"
import { trackedValidatorOf } from "../../src/validation/trackedValidator"

// A validator made of memoized functions decides what the same rules decide written as one
// plain function: on every tx of long random runs, with the same message.

type Element = { id: string; x: number; note?: string }
type Slide = { id: string; title: string; width: number; elements: Element[] }
type Settings = { maxTitle: number; maxX: number; maxEven: number; theme: string }
type Deck = { settings: Settings; slides: Slide[] }

const even = (element: Element) => element.x % 2 === 0

/** The rules as one function: the message of the first one that does not hold, or null. */
function plain(deck: Deck): string | null {
  if (deck.slides.length > 8) return "too many slides"
  for (const slide of deck.slides) {
    if (slide.title.length > deck.settings.maxTitle) return `title of ${slide.id}`
    for (const element of slide.elements) {
      if (element.x > slide.width) return `${element.id} is outside ${slide.id}`
      if (element.x > deck.settings.maxX) return `${element.id} is too far`
    }
    if (slide.elements.filter(even).length > deck.settings.maxEven)
      return `too many even in ${slide.id}`
  }
  const ids = new Set(deck.slides.map((slide) => slide.id))
  if (ids.size !== deck.slides.length) return "two slides with one id"
  let elements = 0
  for (const slide of deck.slides) elements += slide.elements.length
  if (elements > 30) return "too many elements"
  return null
}

/** The same rules, in the same order, as memoized functions inside memoized functions. */
function memoized() {
  const slideCount = memoValidation((deck: Deck) => {
    if (deck.slides.length > 8) failValidation("too many slides")
  })
  // an object of the state, another one, and a primitive read from a third
  const validElement = memoValidation((element: Element, slide: Slide, maxX: number) => {
    if (element.x > slide.width) failValidation(`${element.id} is outside ${slide.id}`)
    if (element.x > maxX) failValidation(`${element.id} is too far`)
  })
  // a primitive first, a list that the caller makes, and an object of the state
  const fewEven = memoValidation((id: string, elements: Element[], settings: Settings) => {
    if (elements.length > settings.maxEven) failValidation(`too many even in ${id}`)
  })
  const validSlide = memoValidation((slide: Slide, settings: Settings) => {
    if (slide.title.length > settings.maxTitle) failValidation(`title of ${slide.id}`)
    for (const element of slide.elements) validElement(element, slide, settings.maxX)
    fewEven(slide.id, slide.elements.filter(even), settings)
  })
  const uniqueIds = memoValidation((slides: Slide[]) => {
    const ids = new Set(slides.map((slide) => slide.id))
    if (ids.size !== slides.length) failValidation("two slides with one id")
  })
  const elementCount = memoValidation((deck: Deck) => {
    let elements = 0
    for (const slide of deck.slides) elements += slide.elements.length
    if (elements > 30) failValidation("too many elements")
  })
  return (deck: Deck) => {
    slideCount(deck)
    for (const slide of deck.slides) validSlide(slide, deck.settings)
    uniqueIds(deck.slides)
    elementCount(deck)
  }
}

// FUZZ_SEEDS=500 pnpm vitest run test/validation/fuzz.test.ts, for a longer look
const SEEDS = Array.from({ length: Number(process.env.FUZZ_SEEDS ?? 20) }, (_, i) => i + 1)

function randomRun(seed: number, steps: number) {
  let state = seed
  const random = () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 2 ** 32
  }
  const upTo = (n: number) => Math.floor(random() * n)
  let nextId = 0
  const element = (): Element => ({ id: `e${nextId++}`, x: upTo(11) })
  const slide = (id = `s${nextId++}`): Slide => ({
    id,
    title: "t".repeat(upTo(9)),
    width: 6 + upTo(6),
    elements: Array.from({ length: upTo(4) }, element),
  })

  /** A tx for this deck: one or more ops. */
  const tx = (deck: Deck): StateSyncLogOp[] => {
    const { slides } = deck
    const s = upTo(slides.length)
    const at = slides[s] as Slide | undefined
    const e = at ? upTo(at.elements.length) : 0
    const inElement = at?.elements[e]
    // the path to a slide, or to an element, by position or by its id
    const toSlide = (): StateSyncLogOp["path"] => [
      "slides",
      random() < 0.5 || !at ? s : { id: at.id },
    ]
    const toElement = (): StateSyncLogOp["path"] => [
      ...toSlide(),
      "elements",
      random() < 0.5 || !inElement ? e : { id: inElement.id },
    ]
    const roll = random()
    if (!at || roll < 0.08) {
      // now and then, with the id of another slide
      const id = at && random() < 0.1 ? at.id : undefined
      return [
        {
          kind: "splice",
          path: ["slides"],
          index: upTo(slides.length + 1),
          deleteCount: 0,
          inserts: [slide(id)],
        },
      ]
    }
    if (roll < 0.14)
      return [{ kind: "splice", path: ["slides"], index: s, deleteCount: 1, inserts: [] }]
    if (roll < 0.2) {
      // a slide to another place, as it is
      return [
        { kind: "splice", path: ["slides"], index: s, deleteCount: 1, inserts: [] },
        {
          kind: "splice",
          path: ["slides"],
          index: upTo(slides.length),
          deleteCount: 0,
          inserts: [at],
        },
      ]
    }
    if (roll < 0.23) {
      const reversed = [...slides].reverse()
      return [
        {
          kind: "splice",
          path: ["slides"],
          index: 0,
          deleteCount: slides.length,
          inserts: reversed,
        },
      ]
    }
    if (roll < 0.27) return [{ kind: "set", path: ["slides"], key: s, value: slide() }]
    if (roll < 0.37)
      return [{ kind: "set", path: toSlide(), key: "title", value: "t".repeat(upTo(12)) }]
    if (roll < 0.45) return [{ kind: "set", path: toSlide(), key: "width", value: 4 + upTo(8) }]
    if (roll < 0.53) {
      const key = (["maxTitle", "maxX", "maxEven", "theme"] as const)[upTo(4)]
      const value =
        key === "theme" ? `theme ${upTo(9)}` : key === "maxEven" ? 2 + upTo(4) : 7 + upTo(5)
      return [{ kind: "set", path: ["settings"], key, value }]
    }
    if (roll < 0.6) {
      return [
        {
          kind: "splice",
          path: [...toSlide(), "elements"],
          index: upTo(at.elements.length + 1),
          deleteCount: 0,
          inserts: [element()],
        },
      ]
    }
    if (!inElement) return [{ kind: "set", path: toSlide(), key: "title", value: "" }]
    if (roll < 0.66) {
      return [
        { kind: "splice", path: [...toSlide(), "elements"], index: e, deleteCount: 1, inserts: [] },
      ]
    }
    if (roll < 0.72) {
      // an element to another slide, as it is
      const to = upTo(slides.length)
      return [
        { kind: "splice", path: ["slides", s, "elements"], index: e, deleteCount: 1, inserts: [] },
        {
          kind: "splice",
          path: ["slides", to, "elements"],
          index: 0,
          deleteCount: 0,
          inserts: [inElement],
        },
      ]
    }
    if (roll < 0.76) {
      const shuffled = [...at.elements].sort(() => random() - 0.5)
      return [{ kind: "set", path: toSlide(), key: "elements", value: shuffled }]
    }
    if (roll < 0.8 && at.elements.length > 1) {
      // the first element goes, and then one named by its id, which is now at another place
      const other = at.elements[1 + upTo(at.elements.length - 1)]
      return [
        { kind: "splice", path: [...toSlide(), "elements"], index: 0, deleteCount: 1, inserts: [] },
        {
          kind: "set",
          path: [...toSlide(), "elements", { id: other.id }],
          key: "x",
          value: upTo(13),
        },
      ]
    }
    if (roll < 0.9) return [{ kind: "set", path: toElement(), key: "x", value: upTo(13) }]
    if (roll < 0.95)
      return [{ kind: "set", path: toElement(), key: "note", value: `note ${upTo(9)}` }]
    // two things at once, the second one where the first one was
    return [
      { kind: "set", path: toElement(), key: "x", value: upTo(13) },
      { kind: "set", path: ["slides", s], key: "width", value: 4 + upTo(8) },
      { kind: "set", path: ["slides", s, "elements", e], key: "note", value: "both" },
    ]
  }

  const deck = (): Deck => ({
    settings: { maxTitle: 9, maxX: 10, maxEven: 4, theme: "light" },
    slides: [slide(), slide(), slide()],
  })
  // a run starts from a state that is valid
  let start = deck()
  while (plain(start) !== null) start = deck()
  const validator = trackedValidatorOf<Deck>(memoized())
  // two lines of states, as the one the log gives and the one this client sees
  const lines = [start, start]
  validator(start, start, undefined)
  let rejected = 0
  let accepted = 0
  for (let step = 0; step < steps; step++) {
    const line = upTo(2)
    const previous = lines[line]
    let ops = tx(previous)
    let candidate = applyOps(previous, ops)
    // now and then two txs are seen as one change, of which the ops are not known
    let known: StateSyncLogOp[] | undefined = ops
    if (random() < 0.1 && plain(candidate) === null) {
      ops = tx(candidate)
      candidate = applyOps(candidate, ops)
      known = undefined
    }
    const expected = plain(candidate)
    const rejection = validator(candidate, previous, known)
    if ((rejection?.message ?? null) !== expected) {
      throw new Error(
        `seed ${seed}, step ${step}: expected ${expected}, got ${rejection?.message ?? null}, for ${JSON.stringify(ops)}`
      )
    }
    if (expected === null) {
      lines[line] = candidate
      accepted++
    } else {
      rejected++
    }
    // now and then one line takes what the other has, as when the log confirms it
    if (random() < 0.05) lines[1 - line] = lines[line]
  }
  return { accepted, rejected }
}

describe("memoized validation, against the same rules as one function", () => {
  it.each(SEEDS)("decides the same on every tx of a random run (seed %i)", (seed) => {
    const { accepted, rejected } = randomRun(seed, 4000)
    expect(accepted).toBeGreaterThan(300)
    expect(rejected).toBeGreaterThan(300)
  })
})
