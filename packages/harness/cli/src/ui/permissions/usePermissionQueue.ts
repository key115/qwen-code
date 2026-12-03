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
// 【補足】このファイルの役割: React の外にある普通のオブジェクト（PermissionQueueStore）の状態を、
// React コンポーネントから「変わったら再描画される値」として読むためのフック群。
// useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot) は React 18 以降の標準 API で、
// 1. subscribe でストアに変更通知のリスナーを登録し、
// 2. 通知を受けるたびに getSnapshot() を呼び、前回と参照が違えば（=== で比較）再描画する。
// そのため、ストア側（permissionQueueStore.ts の notify()）は変更時に必ず新しい配列を作る必要がある。
// 「tear-free（ちぎれない）」とは、1 回の描画の途中で値が変わって画面の一部だけ古い値になることを防ぐ、という意味。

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
// 【注意: 実装との差異】コメントでは要素型を PermissionRequestItem としているが、実際の戻り値の型は
// QueuedPermissionPrompt の読み取り専用配列（PermissionRequestItem という型はこのファイルでは使われていない）。
// 【補足】store.subscribe / store.getSnapshot をメソッド参照のまま渡しているが、ストアの実装は this を使わない
// クロージャーなので、Java のメソッド参照のように切り離して渡しても問題なく動く。
export function usePermissionQueue(
  store: PermissionQueueStore,
): readonly QueuedPermissionPrompt[] {
  // 【補足】第 3 引数はサーバー側描画（SSR）用のスナップショットを返す関数。CLI では呼ばれないが、空配列を返すようにしている。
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
// 【補足】React のフックには「条件分岐の中で呼んではいけない（毎回同じ順で呼ぶ）」という規則がある。
// `if (store) usePermissionQueue(store)` とは書けないため、store がないときは空の購読関数・空配列を渡して
// 必ず useSyncExternalStore を 1 回呼ぶ形にしている。主な利用先: ui/AppContainer.tsx。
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
// 【補足】主な利用先: ui/components/MainControls.tsx、PendingToolConfirmationQueue.tsx、ui/hooks/useComposerStatus.ts。
// 確認待ちがあるときに入力欄を隠してダイアログを出す、などの判断に使われる。
export function usePermissionQueueItems(): readonly QueuedPermissionPrompt[] {
  const store = useOptionalPermissionQueueStore();
  return useOptionalPermissionQueue(store);
}
