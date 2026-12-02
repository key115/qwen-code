/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * React hook for the permission queue store.
 *
 * Uses `useSyncExternalStore` for tear-free reads from the
 * PermissionQueueStore. The store's snapshot is replaced (new array
 * reference) on each mutation, so React detects changes correctly.
 */
// 権限キュー用の React フック。
// useSyncExternalStore で PermissionQueueStore から一貫した状態を読む。
// 変更のたびにスナップショットを新しい配列参照に置き換えるため、React が更新を検出できる。

import { useSyncExternalStore } from 'react';
import type {
  PermissionQueueStore,
  QueuedPermissionPrompt,
} from './permissionQueueStore.js';
import { useOptionalPermissionQueueStore } from './PermissionQueueContext.js';

/** Empty snapshot for server-side rendering (not used in CLI, but required by React). */
// サーバー側の描画に使う空のスナップショット。
// CLI は使わないが React が要求する。
const EMPTY_SNAPSHOT: readonly QueuedPermissionPrompt[] = [];

/** No-op subscribe — never fires, returns no-op unsubscribe. */
// 何も通知せず、解除しても何もしない購読関数。
const NOOP_SUBSCRIBE =
  (_listener: () => void): (() => void) =>
  () => {};

/** Always returns the empty snapshot. */
// 常に空のスナップショットを返す。
const GET_EMPTY = (): readonly QueuedPermissionPrompt[] => EMPTY_SNAPSHOT;

/**
 * Subscribes to a PermissionQueueStore and returns the current queue snapshot.
 *
 * @param store The permission queue store to subscribe to
 * @returns Current queue snapshot (readonly array of PermissionRequestItem)
 */
// store に渡された PermissionQueueStore を購読し、現在のキューを PermissionRequestItem の読み取り専用配列として返す。
export function usePermissionQueue(
  store: PermissionQueueStore,
): readonly QueuedPermissionPrompt[] {
  return useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    () => EMPTY_SNAPSHOT,
  );
}

/**
 * Like usePermissionQueue, but accepts a nullable store.
 * Returns an empty array when no store is provided.
 * Safe to call unconditionally (no rules-of-hooks violation).
 */
// usePermissionQueue と同様だが、ストアに null も指定できる。
// ストアがなければ空の配列を返す。
// 無条件に呼んでもフックの規則に違反しない。
export function useOptionalPermissionQueue(
  store: PermissionQueueStore | null | undefined,
): readonly QueuedPermissionPrompt[] {
  return useSyncExternalStore(
    store ? store.subscribe : NOOP_SUBSCRIBE,
    store ? store.getSnapshot : GET_EMPTY,
    GET_EMPTY,
  );
}

/**
 * Convenience hook: resolves the optional store from context and
 * returns the current queue snapshot. Always safe to call unconditionally.
 */
// 任意のストアをコンテキストから取得し、現在のキューのスナップショットを返す補助フック。
// 常に無条件で呼べる。
export function usePermissionQueueItems(): readonly QueuedPermissionPrompt[] {
  const store = useOptionalPermissionQueueStore();
  return useOptionalPermissionQueue(store);
}
