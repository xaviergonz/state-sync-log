import { newerCodeRequired, StateSyncLogError } from "../contracts/error"
import { assembleChunksSync, chunkFromBytes } from "../encoding/chunkAssembly"
import { CODEC_ID } from "../encoding/chunkTree"
import { decodeDocSnapshot } from "../encoding/docSnapshot"
import { Canon } from "./canon"
import { Rules, ValidatorFault } from "./rules"
import type { StateSyncLogSchema } from "./types"

/**
 * The state a snapshot of a document holds (`StateSyncLogDoc.readState`): the canonical side
 * alone, started from the head of the snapshot and taken through its entries. There is no
 * session, so no tx is anybody's, and nothing to go and read: what is not in the snapshot is
 * not there.
 */
export function readSnapshotState<State extends object>(
  options: StateSyncLogSchema<State> & { snapshot: Uint8Array; freezeState?: boolean }
): State {
  const { head: info, blobs, entries } = decodeDocSnapshot(options.snapshot)
  const rules = new Rules<State>(options, options.freezeState)
  const canon = new Canon<State>(rules)
  const byKey = new Map(blobs.map((blob) => [blob.key, blob.bytes]))
  const getChunk = (key: string) => chunkFromBytes(byKey.get(key) ?? null)
  try {
    const readable = info.codecId === CODEC_ID
    const required = Math.max(info.requiredVersion, info.version)
    if (!readable || required > rules.version) {
      throw newerCodeRequired(required > rules.version ? required : null)
    }
    canon.startFrom(info, assembleChunksSync(info.root, getChunk))
    rules.reset(canon.state)
    /** The version an entry requires, or null for a format this code cannot read. */
    let requires: number | null | undefined
    rules.batch(() => {
      for (const entry of entries) {
        if (entry.index <= canon.cursor) continue
        if (entry.index !== canon.cursor + 1) break
        const read = canon.read(entry)
        if ("requires" in read) {
          requires = read.requires
          break
        }
        if (read.tx !== null) canon.apply(read.tx.ops)
        canon.advance(entry, read.tx?.client ?? null)
      }
    })
    canon.settle()
    if (requires !== undefined) throw newerCodeRequired(requires)
    const last = entries.at(-1)?.index ?? info.through
    if (canon.cursor !== last || last < info.lastIndex) {
      throw new StateSyncLogError("invalidValue", "a snapshot with entries missing")
    }
    return canon.state
  } catch (error) {
    throw error instanceof ValidatorFault ? error.error : error
  }
}
