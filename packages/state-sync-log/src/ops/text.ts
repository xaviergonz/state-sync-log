import { hash128 } from "../utils/hash"
import { isCount } from "../utils/isCount"
import type { StateSyncLogTextEdit } from "./ops"

const isHighSurrogate = (unit: number) => unit >= 0xd800 && unit <= 0xdbff
const isLowSurrogate = (unit: number) => unit >= 0xdc00 && unit <= 0xdfff

/** Whether a cut of `text` at `at` falls between the two halves of a surrogate pair. */
export const splitsPair = (text: string, at: number): boolean =>
  at > 0 &&
  at < text.length &&
  isHighSurrogate(text.charCodeAt(at - 1)) &&
  isLowSurrogate(text.charCodeAt(at))

/**
 * The string the edits make of `text`, applied in order, each to what the ones before it left.
 * An edit that is not one, that reaches past the end, or that cuts a surrogate pair calls `fail`.
 */
export function editedText(
  text: string,
  edits: readonly unknown[],
  fail: (message: string) => never
): string {
  let result = text
  for (const edit of edits) {
    if (typeof edit !== "object" || edit === null) fail("invalid text edit")
    const { at, del, insert } = edit as Partial<StateSyncLogTextEdit>
    if (!isCount(at) || !isCount(del) || typeof insert !== "string") fail("invalid text edit")
    const end = at + del
    if (end > result.length) fail(`text edit at ${at} of ${del} is past the end`)
    if (splitsPair(result, at) || splitsPair(result, end)) {
      fail(`text edit at ${at} of ${del} cuts a surrogate pair`)
    }
    if (del === 0 && insert === "") continue
    result = result.slice(0, at) + insert + result.slice(end)
  }
  return result
}

/**
 * The guard of a `text` op: the 128-bit hash of the whole string its edits were made on, over
 * its UTF-16 code units (`hash128`). It is part of what the op means, so it is pinned by the
 * entry format, not by the codec of the document. Not cryptographic: it tells a
 * changed string, not one made to collide; a collision would apply the edit to another string,
 * the same way in every client.
 */
export const textGuard = (text: string): string => hash128(text)

/**
 * The one edit that turns `from` into `to`: what lies between their common start and their
 * common end, which covers typing, deleting and pasting at one place. It never cuts a surrogate
 * pair. Null if they are equal.
 */
export function textDiff(from: string, to: string): StateSyncLogTextEdit | null {
  if (from === to) return null
  const shortest = Math.min(from.length, to.length)
  let start = 0
  while (start < shortest && from.charCodeAt(start) === to.charCodeAt(start)) start++
  if (splitsPair(from, start) || splitsPair(to, start)) start--
  let end = 0
  while (
    end < shortest - start &&
    from.charCodeAt(from.length - 1 - end) === to.charCodeAt(to.length - 1 - end)
  ) {
    end++
  }
  if (splitsPair(from, from.length - end) || splitsPair(to, to.length - end)) end--
  return {
    at: start,
    del: from.length - end - start,
    insert: to.slice(start, to.length - end),
  }
}
