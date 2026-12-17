import type { AnyModel } from "mobx-keystone"
import {
  type StateSyncLogMobxKeystoneBinding,
  type StateSyncLogMobxKeystoneOptions,
  stateSyncLogMobxKeystoneLoader,
} from "../src/index"

/** Loads a document bound to a tree, for a test that does not hear what happens while it loads. */
export function openTree<Root extends AnyModel>(
  options: StateSyncLogMobxKeystoneOptions<Root>
): Promise<StateSyncLogMobxKeystoneBinding<Root>> {
  return stateSyncLogMobxKeystoneLoader(options).load()
}

/** Waits 20 turns of the event loop, so pending syncs and appends finish. */
export const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve))
}
