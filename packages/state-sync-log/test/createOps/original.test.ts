/**
 * original() tests adapted from mutative's original.test.ts
 * Removed tests using Map/Set features (not supported)
 */

import { createOps } from "../../src/createOps/createOps"
import type { StateSyncLogDraft } from "../../src/createOps/interface"
import { original } from "../../src/createOps/original"
import { isDraft } from "../../src/createOps/utils"

// Helper to adapt mutative's `create` API to our `createOps` API
function create<T extends object>(data: T, fn: (draft: StateSyncLogDraft<T>) => void): T {
  const { nextState } = createOps(data, fn)
  return nextState
}

describe("original", () => {
  test("should return the original value for objects and arrays", () => {
    interface Item {
      foo: string
      bar?: { foobar: string }
    }
    create(
      {
        arr: [{ foo: "bar" } as Item],
        obj: { foo: "bar" } as Item,
      },
      (draft) => {
        // Array item
        draft.arr[0].foo = "baz"
        expect(isDraft(draft.arr[0])).toBe(true)
        expect(original(draft.arr[0])).toEqual({ foo: "bar" })
        expect(() => original(draft.arr[0].bar!)).toThrow()

        // New props are drafts too: their original is what was assigned
        draft.arr[0].bar = { foobar: "str" }
        draft.arr[0].bar.foobar = "baz"
        expect(isDraft(draft.arr[0].bar)).toBe(true)
        expect(original(draft.arr[0].bar)).toEqual({ foobar: "str" })

        // Object
        draft.obj.foo = "baz"
        expect(isDraft(draft.obj)).toBe(true)
        expect(original(draft.obj)).toEqual({ foo: "bar" })

        draft.obj.bar = { foobar: "str" }
        draft.obj.bar!.foobar = "baz"
        expect(isDraft(draft.obj.bar)).toBe(true)
        expect(original(draft.obj.bar)).toEqual({ foobar: "str" })
      }
    )
  })

  test("should throw for an object that is not proxied", () => {
    expect(() => original({})).toThrow(
      `original() is only used for a draft, parameter: [object Object]`
    )
    expect(() => original(3)).toThrow(`original() is only used for a draft, parameter: 3`)
  })
})
