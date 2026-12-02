/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import React, {
  createContext,
  useContext,
  useCallback,
  useRef,
  useSyncExternalStore,
} from 'react';
import type { ShortcutHint } from '../hooks/useContainerKeyboard.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
// 型

interface HintRegistryAPI {
  /**
   * Register hints from a child component. Returns an unregister function.
   * The `id` should be stable (e.g. component name or unique key).
   */
  // 子コンポーネントからヒントを登録し、登録を解除する関数を返す。
  // id にはコンポーネント名や一意のキーなど、変化しない値を使う。
  register: (id: string, hints: ShortcutHint[]) => () => void;
  /** Subscribe to hint changes (for useSyncExternalStore) */
  // useSyncExternalStore 用にヒントの変更を購読する。
  subscribe: (listener: () => void) => () => void;
  /** Get current snapshot of all registered hints */
  // 登録されている全ヒントの現在のスナップショットを取得する。
  getSnapshot: () => ShortcutHint[];
}

// ---------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------
// ヒント登録用のコンテキスト。

const HintRegistryContext = createContext<HintRegistryAPI | null>(null);

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------
// コンテキストのプロバイダー。

/**
 * Provides a HintRegistry to child components. Parent containers (e.g. BTD)
 * wrap their children with this provider and read registered hints via
 * `useRegisteredHints()`.
 */
// HintRegistry を子に提供する。
// BTD などの親コンテナは子をこのプロバイダーで囲み、useRegisteredHints() で登録済みのヒントを読む。
export function HintRegistryProvider({
  children,
}: {
  children: React.ReactNode;
}): React.JSX.Element {
  const registryRef = useRef<Map<string, ShortcutHint[]>>(new Map());
  const listenersRef = useRef<Set<() => void>>(new Set());
  const snapshotRef = useRef<ShortcutHint[]>([]);

  const notify = useCallback(() => {
    // Rebuild snapshot
    // スナップショットを作り直す。
    const all: ShortcutHint[] = [];
    for (const hints of registryRef.current.values()) {
      all.push(...hints);
    }
    snapshotRef.current = all.sort((a, b) => a.order - b.order);
    // Notify subscribers
    // 購読者に通知する。
    for (const listener of listenersRef.current) {
      listener();
    }
  }, []);

  const register = useCallback(
    (id: string, hints: ShortcutHint[]) => {
      registryRef.current.set(id, hints);
      notify();
      return () => {
        registryRef.current.delete(id);
        notify();
      };
    },
    [notify],
  );

  const subscribe = useCallback((listener: () => void) => {
    listenersRef.current.add(listener);
    return () => {
      listenersRef.current.delete(listener);
    };
  }, []);

  const getSnapshot = useCallback(() => snapshotRef.current, []);

  const api = useRef<HintRegistryAPI>({ register, subscribe, getSnapshot });

  return (
    <HintRegistryContext.Provider value={api.current}>
      {children}
    </HintRegistryContext.Provider>
  );
}

// ---------------------------------------------------------------------------
// Consumer hooks
// ---------------------------------------------------------------------------
// コンテキストを利用する側のフック。

/**
 * Register hints from a child component into the nearest HintRegistry.
 * Call this in child content components (e.g. SettingsListPanel inside BaseTabDialog)
 * so that their hints bubble up to the parent container's footer.
 *
 * @param id - Stable identifier for dedup (e.g. "SettingsListPanel")
 * @param hints - The hints to register
 */
// 子コンポーネントのヒントを最も近い HintRegistry に登録する。
// たとえば BaseTabDialog 内の SettingsListPanel から呼ぶと、親コンテナのフッターにそのヒントを載せられる。
// id は重複排除用の変化しない識別子で、hints に登録内容を渡す。
export function useRegisterHints(id: string, hints: ShortcutHint[]): void {
  const registry = useContext(HintRegistryContext);
  // Serialize hints for dependency comparison
  // 依存値を比較するため、ヒントを直列化する。
  const hintsKey = JSON.stringify(hints);

  React.useEffect(() => {
    if (!registry) return;
    const unregister = registry.register(id, hints);
    return unregister;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- hintsKey is the stable comparison
  }, [registry, id, hintsKey]);
}

/**
 * Read all registered child hints from the nearest HintRegistry.
 * Used by parent containers (e.g. BTD) to include child hints
 * in their footer.
 */
// 最も近い HintRegistry から子が登録したヒントをすべて読む。
// BTD などの親コンテナが自分のフッターに子のヒントも載せるために使う。
export function useRegisteredHints(): ShortcutHint[] {
  const registry = useContext(HintRegistryContext);
  return useSyncExternalStore(
    registry?.subscribe ?? (() => () => {}),
    registry?.getSnapshot ?? (() => []),
  );
}
