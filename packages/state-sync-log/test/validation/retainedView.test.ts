import { expect, it } from "vitest"
import { trackedValidatorOf } from "../../src/validation/trackedValidator"

it("a state a validator kept cannot be made to stop listing its keys", () => {
  type State = { cards: Record<string, { title: string }> }
  let kept: State["cards"] | undefined
  const validate = trackedValidatorOf<State>((state) => {
    kept = state.cards
  })
  const state: State = Object.freeze({ cards: Object.freeze({ a: Object.freeze({ title: "a" }) }) })
  expect(validate(state, state, undefined)).toBeNull()

  const cards = kept as State["cards"]
  // it is not written, so it is told like any other write
  expect(() => Object.preventExtensions(cards)).toThrow(TypeError)
  expect(() => Object.freeze(cards)).toThrow(TypeError)
  expect(Object.keys(cards)).toEqual(["a"])
})
