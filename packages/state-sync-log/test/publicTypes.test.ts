import { expect, expectTypeOf, it } from "vitest"
import {
  draft,
  isStateSyncLogError,
  type StateSyncLogChange,
  StateSyncLogDoc,
  StateSyncLogError,
  type StateSyncLogErrorCode,
  type StateSyncLogResolvedOp,
  type StateSyncLogSchema,
  StateSyncLogStore,
  type StateSyncLogTxId,
  update,
} from "../src/index"

type Board = { title: string }

it("a change of this client carries its tx id and its ops, and a remote one may not", async () => {
  const store = new StateSyncLogStore()
  const storeDoc = await store.createDoc<Board>({ initialState: { title: "a" } })
  const doc = await StateSyncLogDoc.load<Board>({ connection: storeDoc.createConnection() })
  const changes: StateSyncLogChange[] = []
  doc.subscribe((_state, change) => {
    changes.push(change)
    if (change.source === "local") {
      expectTypeOf(change.txId).toEqualTypeOf<StateSyncLogTxId>()
      expectTypeOf(change.rebased).toEqualTypeOf<false>()
      expectTypeOf(change.getAppliedOps()).toEqualTypeOf<readonly StateSyncLogResolvedOp[]>()
    } else {
      expectTypeOf(change.rebased).toEqualTypeOf<boolean>()
      expectTypeOf(change.getAppliedOps()).toEqualTypeOf<readonly StateSyncLogResolvedOp[] | null>()
    }
  })
  const tx = update(() => {
    draft(doc).title = "b"
  })
  const local = changes.find((change) => change.source === "local")
  expect(local?.source === "local" && local.txId).toBe(tx?.id)
  expect(local?.rebased).toBe(false)
  expect(local?.getAppliedOps()).not.toBeNull()
  doc.dispose()
  store.dispose()
})

it("isStateSyncLogError narrows the code to the codes it is given", () => {
  const error: unknown = new StateSyncLogError("readOnly", "no edits here")
  if (isStateSyncLogError(error, "readOnly", "stopped")) {
    expectTypeOf(error.code).toEqualTypeOf<"readOnly" | "stopped">()
  } else {
    expect.unreachable()
  }
  expect(isStateSyncLogError(error, "stopped")).toBe(false)
  expect(isStateSyncLogError(error)).toBe(true)
})

it("isStateSyncLogError does not narrow the code for a list of codes that may be empty", () => {
  const error: unknown = new StateSyncLogError("readOnly", "no edits here")
  const codes: "validation"[] = []
  if (isStateSyncLogError(error, ...codes)) {
    expectTypeOf(error.code).toEqualTypeOf<StateSyncLogErrorCode>()
    expect(error.code).toBe("readOnly")
  } else {
    expect.unreachable()
  }
})

it("StateSyncLogError takes the required version and the cause in its options", () => {
  const cause = new Error("the socket closed")
  const error = new StateSyncLogError("versionRequired", undefined, {
    requiredVersion: 3,
    cause,
  })
  expect(error.message).toBe("versionRequired")
  expect(error.requiredVersion).toBe(3)
  expect(error.cause).toBe(cause)
})

it("a schema with migrations has to say its version", () => {
  const withVersion: StateSyncLogSchema<Board> = {
    version: 2,
    migrations: {
      2: (draft) => {
        draft.title = "migrated"
      },
    },
  }
  // @ts-expect-error migrations go with a version
  const withoutVersion: StateSyncLogSchema<Board> = {
    migrations: {
      2: (draft) => {
        draft.title = "migrated"
      },
    },
  }
  expect(withVersion.version).toBe(2)
  expect(withoutVersion.version).toBeUndefined()
})
