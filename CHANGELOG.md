# Changelog

## Unreleased

- **Breaking:** The library is written again on a synchronization algorithm of its own, and no longer uses Yjs. The API, the wire format and the storage layout are all new, and nothing of what an earlier version stored or sent can be read. Start from the [tutorial](https://github.com/xaviergonz/state-sync-log/blob/master/docs/README.md).
  - `createStateSyncLog` over a `Y.Doc` is replaced by `StateSyncLogDoc` on the client and `StateSyncLogStore` on the server. The server gives the transactions their order and never reads the data.
  - `validate` rejects by throwing (`failValidation`), and no longer returns a boolean.
  - Checkpoints, `compact()` and `retentionWindowMs` are gone: clients commit by themselves (`autoCommit`), or when asked (`doc.commit()`).
- Added edits with `update` and `draft`, and helpers for lists by key, sets, sorting, counters and long texts.
- Added offline work that survives a reload, with local persistence in IndexedDB (`state-sync-log/indexeddb`) and SQLite (`state-sync-log/sqlite`).
- Added a WebSocket transport that reconnects and waits for slow connections (`state-sync-log/websocket`), and its protocol for any other channel (`state-sync-log/protocol`).
- Added `recheckAccess(docId?)` to the server of a socket or channel: asks `access` again when the rights of a user change, without closing the socket.
- Added versions and migrations of the state (`version`, `migrations`).
- Added undo and redo (`state-sync-log/undo`), and ephemeral state such as cursors (`state-sync-log/ephemeral`).
- Added the packages `mobx-state-sync-log`, `mobx-keystone-state-sync-log` and `react-state-sync-log`.

## 0.10.0

- Lots of fixes, changes and improvements
- Added `createOps` API to be able to generate operations from a state mutation.

## 0.9.0

- Initial release
