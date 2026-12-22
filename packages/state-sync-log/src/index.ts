export type {
  StateSyncLogAppendArgs,
  StateSyncLogAppendResult,
  StateSyncLogBlob,
  StateSyncLogBlobKey,
  StateSyncLogCommitArgs,
  StateSyncLogCommitResult,
  StateSyncLogConnection,
  StateSyncLogEntry,
  StateSyncLogEphemeralMembership,
  StateSyncLogEphemeralPush,
  StateSyncLogEphemeralValue,
  StateSyncLogHead,
  StateSyncLogHeadInfo,
  StateSyncLogHistory,
  StateSyncLogPush,
  StateSyncLogPutBlobsArgs,
  StateSyncLogReceipt,
  StateSyncLogSyncArgs,
  StateSyncLogSyncResult,
  StateSyncLogTouchBlobsArgs,
  StateSyncLogTouchBlobsResult,
} from "./contracts/connection"
export {
  isStateSyncLogError,
  StateSyncLogError,
  type StateSyncLogErrorCode,
  type StateSyncLogStoreHistory,
} from "./contracts/error"
export type {
  StateSyncLogJSONObject,
  StateSyncLogJSONPrimitive,
  StateSyncLogJSONRecord,
  StateSyncLogJSONValue,
  StateSyncLogPath,
} from "./contracts/json"
export { createOps } from "./createOps/createOps"
export { current } from "./createOps/current"
export { editText, type StateSyncLogEditText } from "./createOps/editText"
export type {
  StateSyncLogCreateOpsResult,
  StateSyncLogDraft,
  StateSyncLogImmutable,
} from "./createOps/interface"
export {
  keyedList,
  type StateSyncLogKeyedList,
  type StateSyncLogListPosition,
} from "./createOps/keyedList"
export { orderedMap, type StateSyncLogOrderedMap } from "./createOps/orderedMap"
export { original } from "./createOps/original"
export { reconcile } from "./createOps/reconcileDraft"
export { replace } from "./createOps/replaceDraft"
export { type StateSyncLogSetList, setList } from "./createOps/setHelpers"
export { type StateSyncLogSortListKey, sortList } from "./createOps/sortList"
export { isDraft } from "./createOps/utils"
export {
  expectMissing,
  expectPresent,
  expectUnchanged,
  increment,
  setIf,
  setIfMissing,
} from "./createOps/valueHelpers"
export { StateSyncLogDoc, type StateSyncLogDocLoader } from "./doc/StateSyncLogDoc"
export type {
  StateSyncLogLocalPersistence,
  StateSyncLogLocalRecord,
  StateSyncLogLocalWrite,
  StateSyncLogLocalWriteRequest,
} from "./doc/StateSyncLogLocalPersistence"
export type {
  StateSyncLogApplyTx,
  StateSyncLogAutoCommit,
  StateSyncLogChange,
  StateSyncLogDiscardInfo,
  StateSyncLogDocBaseOptions,
  StateSyncLogDocOptions,
  StateSyncLogFault,
  StateSyncLogSchema,
  StateSyncLogStatus,
  StateSyncLogStop,
  StateSyncLogTx,
  StateSyncLogTxDecision,
  StateSyncLogTxId,
  StateSyncLogTxRejected,
  StateSyncLogVersioning,
} from "./doc/types"
export { applyOps } from "./ops/applyOps"
export type {
  StateSyncLogItemKey,
  StateSyncLogOp,
  StateSyncLogOpPath,
  StateSyncLogResolvedOp,
  StateSyncLogSetIfCondition,
  StateSyncLogSortKey,
  StateSyncLogSpliceIndex,
  StateSyncLogTextEdit,
} from "./ops/ops"
export { textGuard } from "./ops/text"
export {
  computed,
  type StateSyncLogComputed,
  type StateSyncLogComputedOptions,
  type StateSyncLogSource,
  type StateSyncLogStateSource,
  type StateSyncLogStatesOf,
} from "./state/computed"
export {
  lens,
  type StateSyncLogLens,
  type StateSyncLogLensDoc,
  type StateSyncLogLensValue,
} from "./state/lens"
export { reaction, type StateSyncLogReactionOptions } from "./state/reaction"
export {
  check,
  draft,
  type StateSyncLogDraftsOf,
  type StateSyncLogDraftTarget,
  type StateSyncLogSynchronous,
  update,
} from "./state/update"
export { StateSyncLogMemoryStoreStorage } from "./store/StateSyncLogMemoryStoreStorage"
export {
  type StateSyncLogCommittedState,
  StateSyncLogStore,
  type StateSyncLogStoreDoc,
  type StateSyncLogStoreOptions,
} from "./store/StateSyncLogStore"
export type {
  StateSyncLogStorageAppendArgs,
  StateSyncLogStorageAppendResult,
  StateSyncLogStorageCommitArgs,
  StateSyncLogStorageCreateDocArgs,
  StateSyncLogStorageHead,
  StateSyncLogStoragePutBlobsArgs,
  StateSyncLogStorageSyncArgs,
  StateSyncLogStorageSyncResult,
  StateSyncLogStorageTouchBlobsArgs,
  StateSyncLogStoreStorage,
} from "./store/StateSyncLogStoreStorage"
export { memoValidation } from "./validation/memo"
export { plainStateOf } from "./validation/plainStateOf"
export { failValidation, type StateSyncLogValidate } from "./validation/validate"
