import type {
  StateSyncLogBlob,
  StateSyncLogEntry,
  StateSyncLogHeadInfo,
} from "../contracts/connection"
import { StateSyncLogError } from "../contracts/error"
import { isBytes } from "../utils/bytes"
import { isCount } from "../utils/isCount"
import { decodeFrame, encodeFrame, isEntry } from "./frame"

/** What a document is made of at one moment: its head, the chunks of it, and the log after it. */
export type DocSnapshot = {
  docId: string
  head: StateSyncLogHeadInfo
  /** A list, not an object by key: a client chooses its keys, and the frame reserves some. */
  blobs: StateSyncLogBlob[]
  entries: StateSyncLogEntry[]
}

/** The version of the shape of a snapshot, which its frame carries. */
const SNAPSHOT_VERSION = 2

export const encodeDocSnapshot = (snapshot: DocSnapshot): Uint8Array =>
  encodeFrame(snapshot, SNAPSHOT_VERSION)

export function decodeDocSnapshot(bytes: Uint8Array): DocSnapshot {
  let snapshot: Partial<DocSnapshot> | null
  try {
    snapshot = decodeFrame(bytes) as Partial<DocSnapshot> | null
  } catch {
    snapshot = null
  }
  const head = snapshot?.head
  if (
    snapshot === null ||
    typeof snapshot !== "object" ||
    typeof snapshot.docId !== "string" ||
    head === null ||
    typeof head !== "object" ||
    typeof head.root !== "string" ||
    typeof head.codecId !== "string" ||
    ![head.headVersion, head.version, head.through, head.lastIndex, head.requiredVersion].every(
      (value) => isCount(value)
    ) ||
    !Array.isArray(snapshot.blobs) ||
    !snapshot.blobs.every(
      (blob) =>
        blob !== null &&
        typeof blob === "object" &&
        typeof blob.key === "string" &&
        isBytes(blob.bytes)
    ) ||
    !Array.isArray(snapshot.entries) ||
    !snapshot.entries.every(isEntry)
  ) {
    throw new StateSyncLogError("invalidValue", "not a snapshot of a document")
  }
  return snapshot as DocSnapshot
}
