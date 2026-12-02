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

import type React from 'react';
import { createContext, useContext } from 'react';
import type { PermissionQueueStore } from './permissionQueueStore.js';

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
export function useOptionalPermissionQueueStore(): PermissionQueueStore | null {
  return useContext(PermissionQueueContext);
}
