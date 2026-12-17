import { describe, expect, it } from "vitest"
import { createOps, recordOps } from "../../src/createOps/createOps"

type State = { list: { text: string; done: boolean }[]; child: { n: number } }

const base = (): State => ({ list: [{ text: "Learn", done: false }], child: { n: 0 } })

describe("the ops of a recipe, without the next state", () => {
  it("are the ones createOps gives", () => {
    const recipe = (draft: State) => {
      draft.list[0].done = true
      draft.list.push({ text: "Practice", done: false })
      draft.child.n++
    }
    expect(recordOps(base(), recipe)).toEqual(createOps(base(), recipe).ops)
  })

  it("let the error of a recipe that throws through, and revoke its drafts", () => {
    let leaked: State | undefined
    expect(() =>
      recordOps(base(), (draft) => {
        leaked = draft
        draft.child.n = 1
        throw new Error("from the recipe")
      })
    ).toThrow("from the recipe")
    expect(() => leaked!.child).toThrow()
  })

  it("refuse a modified child draft that is returned, and revoke the drafts", () => {
    let leaked: State | undefined
    expect(() =>
      recordOps(base(), (draft) => {
        leaked = draft
        draft.child.n = 1
        return draft.child as unknown as undefined
      })
    ).toThrow("A recipe returns nothing")
    expect(() => leaked!.child).toThrow()
  })

  it("refuse any other value a recipe returns, also from one that changed nothing", () => {
    const others = [
      () => ({ other: true }),
      () => 5,
      (draft: State) => draft.child,
      (draft: State) => draft.list.push({ text: "x", done: false }),
    ] as unknown as ((draft: State) => undefined)[]
    for (const recipe of others) {
      expect(() => recordOps(base(), recipe)).toThrow("A recipe returns nothing")
      expect(() => createOps(base(), recipe)).toThrow("A recipe returns nothing")
    }
    // the draft itself is not another value
    const same = ((draft: State) => {
      draft.child.n = 1
      return draft
    }) as unknown as (draft: State) => undefined
    expect(recordOps(base(), same)).toEqual([{ kind: "set", path: ["child"], key: "n", value: 1 }])
    expect(createOps(base(), same).nextState.child.n).toBe(1)
  })
})
