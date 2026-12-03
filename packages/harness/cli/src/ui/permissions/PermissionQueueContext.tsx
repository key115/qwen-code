/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * React context for the permission queue store.
 *
 * Provides the PermissionQueueStore to the component tree so any
 * component can subscribe to queue changes via usePermissionQueue.
 */
// 権限要求キューのストアを扱う React コンテキスト。
// コンポーネントツリーに PermissionQueueStore を渡し、どのコンポーネントでも usePermissionQueue でキューの変更を購読できるようにする。
// 【補足】このファイルの役割: React の Context（コンポーネントツリーの下層へ値を配る仕組み。DI コンテナーで
// シングルトンを注入するのに近い）で PermissionQueueStore を配る。
// ストア本体は interactiveCli.tsx で作られ、PermissionQueueProvider で包んだ配下のコンポーネントが
// usePermissionQueueStore()/useOptionalPermissionQueueStore() で取り出す。

import type React from 'react';
import { createContext, useContext } from 'react';
import type { PermissionQueueStore } from './permissionQueueStore.js';

// 【補足】既定値 null は「Provider で包まれていない」ことを表す。下の 2 つのフックはこの null の扱いだけが違う。
const PermissionQueueContext = createContext<PermissionQueueStore | null>(null);

export interface PermissionQueueProviderProps {
  store: PermissionQueueStore;
  children: React.ReactNode;
}

/**
 * Provides the PermissionQueueStore to the React tree.
 */
// React のツリーに PermissionQueueStore を提供する。
export const PermissionQueueProvider: React.FC<
  PermissionQueueProviderProps
> = ({ store, children }) => (
  <PermissionQueueContext.Provider value={store}>
    {children}
  </PermissionQueueContext.Provider>
);

/**
 * Returns the PermissionQueueStore from context.
 * Throws if used outside a PermissionQueueProvider.
 */
// コンテキストから PermissionQueueStore を返す。
// PermissionQueueProvider の外で呼ぶと例外を送出する。
export function usePermissionQueueStore(): PermissionQueueStore {
  const store = useContext(PermissionQueueContext);
  if (!store) {
    throw new Error(
      'usePermissionQueueStore must be used within a PermissionQueueProvider',
    );
  }
  return store;
}

/**
 * Returns the PermissionQueueStore from context, or null if no provider
 * is present. Safe to call outside a PermissionQueueProvider.
 */
// コンテキストから PermissionQueueStore を返す。
// プロバイダーがなければ null を返すため、PermissionQueueProvider の外からも呼べる。
// 【補足】Provider がない環境（例: 単体テストや非対話モードで部品を描画する場合）でも落ちないようにするための版。
// 主な利用先: ./usePermissionQueue.ts の usePermissionQueueItems()。
export function useOptionalPermissionQueueStore(): PermissionQueueStore | null {
  return useContext(PermissionQueueContext);
}
