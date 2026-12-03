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

// 【補足】このファイルの役割: ダイアログのフッターに出すショートカット案内（例:「↑↓ navigate · Enter select」）を、
// 子コンポーネントから親コンテナへ「下から上へ」集める仕組み。
// 例: BaseTabDialog（コメント中の BTD）が子を HintRegistryProvider で包み、
// 中の SettingsListPanel が useRegisterHints() で自分の案内を登録し、
// BaseTabDialog が useRegisteredHints() で集まった案内を読んでフッターに表示する。
// 通常の React のデータの流れ（親→子）とは逆向きなので、外部ストア＋購読（subscribe）方式で実装している。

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
  // 【補足】登録内容・購読者・スナップショットはすべて useRef に保持し、Provider 自体は再描画しない。
  // 変更は notify() で購読者に知らせ、購読している側（useRegisteredHints を使うコンポーネント）だけが再描画される。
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
    // 【補足】order の小さい順に並べる。毎回新しい配列を作るので、useSyncExternalStore が「変化あり」と判定できる。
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

  // 【補足】API オブジェクトを useRef で固定し、Context の value が描画のたびに変わらないようにする。
  // register / subscribe / getSnapshot は依存が安定しているので、初回の関数を使い続けても問題ない。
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
  // 【補足】hints 配列は描画のたびに新しく作られがちで、そのまま依存配列に入れると毎回登録し直してしまう。
  // そこで JSON 文字列にして「内容が変わったときだけ」登録し直す。
  // useEffect が返す unregister はクリーンアップとして、アンマウント時や再登録前に呼ばれる。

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
  // 【補足】useSyncExternalStore は React 外部のストアを購読する標準フック。subscribe で変更通知を受け、
  // getSnapshot の戻り値が変わったら再描画する。Provider が無い場合は「何も購読せず常に空配列」を使う。
  return useSyncExternalStore(
    registry?.subscribe ?? (() => () => {}),
    registry?.getSnapshot ?? (() => []),
  );
}
