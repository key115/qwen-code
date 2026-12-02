/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * AppFocusContext — React bindings for the AppFocusStateMachine.
 *
 * Provides:
 * - `<AppFocusProvider>`: wraps the component tree, owns the state machine instance.
 * - `useAppFocus()`: read the current focus snapshot (triggers re-render on change).
 * - `useAppFocusActions()`: get the state machine instance for sending events.
 * - `useAppFocusEffect()`: bridge that syncs state machine → KeyboardContextRegistry.
 */
// AppFocusStateMachine を React から使うためのコンテキスト。
// AppFocusProvider はコンポーネントツリーを囲んで状態機械を保持する。
// useAppFocus() は現在の状態を読み、変化時に再描画する。
// useAppFocusActions() からイベント送信用のインスタンスを取得し、useAppFocusEffect() で状態を KeyboardContextRegistry に同期する。

import type React from 'react';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useSyncExternalStore,
} from 'react';

import type { KeyboardContextName } from '../contexts/KeyboardContextRegistry.js';
import { useKeyboardContextRegistry } from '../contexts/KeyboardContextRegistry.js';
import type { AppFocusSnapshot, BaseFocus } from './AppFocusStateMachine.js';
import { AppFocusStateMachine } from './AppFocusStateMachine.js';

// ---------------------------------------------------------------------------
// React contexts
// ---------------------------------------------------------------------------
// React コンテキスト。

const AppFocusMachineContext = createContext<AppFocusStateMachine | null>(null);

interface AppFocusProviderProps {
  children: React.ReactNode;
  /** Optional initial base focus (default: 'Chat'). */
  // 任意の初期フォーカス。
  // 既定は Chat。
  initialBase?: BaseFocus;
  /** Optional pre-created instance (useful for tests). */
  // 作成済みの任意のインスタンス。
  // テストで利用できる。
  machine?: AppFocusStateMachine;
}

/**
 * Provides the AppFocusStateMachine to the component tree.
 *
 * Usage:
 * ```tsx
 * <AppFocusProvider>
 *   <KeyboardContextProvider>
 *     <App />
 *   </KeyboardContextProvider>
 * </AppFocusProvider>
 * ```
 */
// 使い方
export const AppFocusProvider: React.FC<AppFocusProviderProps> = ({
  children,
  initialBase = 'Chat',
  machine: machineProp,
}) => {
  const machineRef = useRef<AppFocusStateMachine>(
    machineProp ?? new AppFocusStateMachine(initialBase),
  );
  const machine = machineProp ?? machineRef.current;

  return (
    <AppFocusMachineContext.Provider value={machine}>
      {children}
    </AppFocusMachineContext.Provider>
  );
};

// ---------------------------------------------------------------------------
// Hooks
// ---------------------------------------------------------------------------
// フック

/**
 * Access the raw AppFocusStateMachine instance.
 * Use this to send events (transitions).
 *
 * Returns null if no provider is mounted (graceful degradation during migration).
 */
// イベントを送って状態遷移を起こすため、AppFocusStateMachine 本体を取得する。
// プロバイダーがマウントされていなければ null を返し、移行途中でも動作を続けられるようにする。
export function useAppFocusMachine(): AppFocusStateMachine | null {
  return useContext(AppFocusMachineContext);
}

/**
 * Read the current focus snapshot.
 * Re-renders the component when focus state changes.
 *
 * Uses `useSyncExternalStore` for tear-free reads.
 */
// 現在のフォーカス状態を読み、変わったらコンポーネントを再描画する。
// useSyncExternalStore により、状態の一部だけが新しく見えることを防ぐ。
export function useAppFocus(): AppFocusSnapshot {
  const machine = useContext(AppFocusMachineContext);

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!machine) return () => {};
      return machine.subscribe(onStoreChange);
    },
    [machine],
  );

  const getSnapshot = useCallback(() => {
    if (!machine) {
      return DEFAULT_SNAPSHOT;
    }
    return machine.getSnapshot();
  }, [machine]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

const DEFAULT_SNAPSHOT: AppFocusSnapshot = {
  baseFocus: 'Chat',
  overlayStack: [],
  effectiveFocus: 'Chat',
};

/**
 * Bridge: syncs AppFocusStateMachine → KeyboardContextRegistry.
 *
 * When the state machine's active contexts change, this hook updates
 * the KeyboardContextRegistry to match — a single centralized sync point.
 *
 * **Managed contexts**: Global, Chat, Fullscreen, Dialog
 * **NOT managed**: Autocomplete, HistorySearch, CommandSearch, VimNormal, Select, Tabs,
 *   Confirmation — this has its own activation logic driven by
 *   component-local state (e.g. suggestions visible, search active).
 */
// AppFocusStateMachine の有効なコンテキストが変わったら KeyboardContextRegistry に反映する共通の同期箇所。
// Global、Chat、Fullscreen、Dialog を管理する。
// Autocomplete、HistorySearch、CommandSearch、VimNormal、Select、Tabs、Confirmation は、候補や検索の表示など各コンポーネントの状態で有効化されるため、ここでは管理しない。
const MANAGED_CONTEXTS: KeyboardContextName[] = [
  'Global',
  'Chat',
  'Fullscreen',
  'Dialog',
];

export function useAppFocusContextSync(): void {
  const machine = useAppFocusMachine();
  const registry = useKeyboardContextRegistry();

  useEffect(() => {
    if (!machine || !registry) return undefined;

    // Initial sync
    // 初期状態を同期する。
    syncContexts(machine, registry);

    // Subscribe to changes
    // 変更を購読する。
    return machine.subscribe(() => {
      syncContexts(machine, registry);
    });
  }, [machine, registry]);
}

function syncContexts(
  machine: AppFocusStateMachine,
  registry: {
    registerContext: (name: KeyboardContextName) => void;
    unregisterContext: (name: KeyboardContextName) => void;
  },
): void {
  const active = machine.getActiveContexts();

  for (const ctx of MANAGED_CONTEXTS) {
    if (active.has(ctx)) {
      registry.registerContext(ctx);
    } else {
      registry.unregisterContext(ctx);
    }
  }
}
