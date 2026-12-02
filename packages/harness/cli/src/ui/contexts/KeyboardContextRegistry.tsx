/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * KeyboardContextRegistry — named-context system for keyboard dispatch.
 *
 * Components declare which keyboard context they belong to via
 * `useRegisterKeyboardContext`. The registry tracks which contexts are
 * currently active and notifies subscribers when the active set changes.
 */
// KeyboardContextRegistry は、キー入力の振り分けに名前付きコンテキストを使う。
// 各コンポーネントは useRegisterKeyboardContext で所属を宣言する。
// レジストリーは現在有効なコンテキストを記録し、その集合が変わると購読者へ通知する。

import type React from 'react';
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';

// ---------------------------------------------------------------------------
// Context name enum
// ---------------------------------------------------------------------------
// コンテキスト名の列挙型。

/**
 * All keyboard contexts, ordered by conceptual layer.
 *
 * Layer 1: Always active
 * Layer 2: Main view
 * Layer 3: Overlay modes (stack on top of main views)
 * Layer 4: Modal overlays
 * Layer 5: Shared primitives (nested inside other contexts)
 */
// キーボードコンテキストを概念上の階層順に並べる。
// 第1層は常時有効なもの、第2層はメインビュー、第3層はその上に重なる表示モード、第4層はモーダル表示、第5層はほかのコンテキストの内側で使う共通部品。
export const KEYBOARD_CONTEXTS = [
  // Layer 1: Always active (handled separately — penetrating + non-penetrating)
  // 第1層は常時有効。
  // ほかのコンテキストに優先する割り当てと、通常の割り当てを分けて扱う。
  'Global',

  // Layer 2: Main view
  // 第2層はメインビュー。
  'Chat',

  // Layer 3: Overlay modes (mutually exclusive with main view keys via isActive)
  // 第3層はオーバーレイのモード。
  // isActive により、メインビューのキーと同時に有効になるのを防ぐ。
  'Autocomplete',
  'AgentRail',
  'HistorySearch',
  'CommandSearch',
  'VimNormal',

  // Layer 4: Modal overlays
  // 第4層はモーダルのオーバーレイ。
  'Dialog',
  'Fullscreen',

  // Layer 5: Shared primitives (embedded inside modals → later = wins)
  // 第5層はモーダルに組み込む共通部品。
  // 後に宣言することで、内側の部品が優先される。
  'Select',
  'Tabs',
  'Confirmation',
] as const;

export type KeyboardContextName = (typeof KEYBOARD_CONTEXTS)[number];

/**
 * Context declaration order — determines conflict resolution via
 * "last-one-wins" semantics (following the established registry approach).
 *
 * When multiple active contexts bind the same key, the context that
 * appears LATER in KEYBOARD_CONTEXTS wins. No numeric priority — just
 * structural declaration order.
 *
 * The order is already correct:
 *   Global (always, handled separately) → Chat (main view)
 *   → Autocomplete/HistorySearch/... (overlay modes)
 *   → Dialog/Fullscreen (modal overlays)
 *   → Select/Tabs/Confirmation (shared primitives, inside overlays)
 *
 * Shared primitives (Select, Tabs) appear AFTER modals (Dialog, Fullscreen)
 * because they are embedded inside modals — the inner component should win.
 */
// 有効な複数のコンテキストが同じキーを使う場合は、レジストリーの既存の方式に従い、KEYBOARD_CONTEXTS で後に宣言したものを優先する。
// 数値の優先度は使わない。
// 順番は常時有効で別扱いの Global、メインビューの Chat、Autocomplete や HistorySearch などの表示モード、Dialog や Fullscreen などのモーダル、Select、Tabs、Confirmation などの共通部品。
// 内側の部品が優先されるよう、Select や Tabs を、それらを組み込むモーダルより後に置く。

/**
 * Derived declaration-order index for each context.
 * Used by the resolver to sort active contexts: higher index = checked first.
 *
 * This replaces the old `CONTEXT_LAYER_PRIORITY` numeric map.
 * The values are auto-generated from `KEYBOARD_CONTEXTS` array position,
 * so re-ordering the array is the ONLY way to change conflict resolution.
 */
// KEYBOARD_CONTEXTS の配列から各コンテキストの宣言位置を求める。
// リゾルバーは有効なコンテキストをこの位置の降順で調べる。
// 以前の数値表 CONTEXT_LAYER_PRIORITY に代わるもので、優先順を変えるには配列の並びを変える。
export const CONTEXT_DECLARATION_ORDER: Record<KeyboardContextName, number> =
  Object.fromEntries(
    KEYBOARD_CONTEXTS.map((name, index) => [name, index]),
  ) as Record<KeyboardContextName, number>;

// ---------------------------------------------------------------------------
// Registry class (imperative, framework-agnostic)
// ---------------------------------------------------------------------------
// フレームワークに依存せず、メソッドで操作できるレジストリー。

type ChangeListener = () => void;

/**
 * Tracks which keyboard contexts are currently active.
 * Components register/unregister contexts; the resolver queries active set.
 */
// 現在有効なキーボードコンテキストを記録する。
// 各コンポーネントが登録と解除を行い、リゾルバーが有効な集合を参照する。
export class KeyboardContextRegistry {
  /**
   * Reference-counted context registrations.
   * Multiple components can register the same context — only when the last
   * registration is removed does the context become inactive.
   */
  // コンテキストの登録数を数える。
  // 同じコンテキストを複数のコンポーネントが登録でき、最後の登録が解除された時点で無効になる。
  private readonly _refCounts = new Map<KeyboardContextName, number>();
  private readonly _listeners = new Set<ChangeListener>();

  /** Register a context as active (reference-counted). */
  // コンテキストを有効として登録し、参照数を増やす。
  registerContext(name: KeyboardContextName): void {
    const prev = this._refCounts.get(name) ?? 0;
    this._refCounts.set(name, prev + 1);
    if (prev === 0) {
      // Context just became active
      // ここでコンテキストが有効になった。
      this._notify();
    }
  }

  /** Unregister a context (reference-counted — only deactivates at zero). */
  // コンテキストの登録を解除する。
  // 参照数がゼロになったときだけ無効にする。
  unregisterContext(name: KeyboardContextName): void {
    const prev = this._refCounts.get(name) ?? 0;
    if (prev <= 1) {
      this._refCounts.delete(name);
      if (prev === 1) {
        // Context just became inactive
        // ここでコンテキストが無効になった。
        this._notify();
      }
    } else {
      this._refCounts.set(name, prev - 1);
    }
  }

  /** Get the current set of active contexts (read-only snapshot). */
  // 現時点で有効なコンテキストの集合を、読み取り専用のスナップショットとして取得する。
  getActiveContexts(): ReadonlySet<KeyboardContextName> {
    return new Set(this._refCounts.keys());
  }

  /** Check if a specific context is active. */
  // 指定したコンテキストが有効か調べる。
  isActive(name: KeyboardContextName): boolean {
    return (this._refCounts.get(name) ?? 0) > 0;
  }

  /** Subscribe to changes in the active context set. Returns unsubscribe fn. */
  // 有効なコンテキストの集合が変化したときに通知を受ける。
  // 購読解除用の関数を返す。
  subscribe(listener: ChangeListener): () => void {
    this._listeners.add(listener);
    return () => {
      this._listeners.delete(listener);
    };
  }

  private _notify(): void {
    for (const listener of this._listeners) {
      listener();
    }
  }
}

// ---------------------------------------------------------------------------
// React context
// ---------------------------------------------------------------------------
// React コンテキスト。

const KeyboardContextRegistryContext =
  createContext<KeyboardContextRegistry | null>(null);

interface KeyboardContextProviderProps {
  children: React.ReactNode;
  /** Optional registry instance (useful for tests). */
  // テストなどに使うレジストリーを任意で渡せる。
  registry?: KeyboardContextRegistry;
}

/**
 * Provides a KeyboardContextRegistry to the component tree.
 * Must wrap all components that use `useRegisterKeyboardContext`.
 */
// コンポーネントツリーに KeyboardContextRegistry を提供する。
// useRegisterKeyboardContext を使うコンポーネントはすべてこの Provider で囲む。
export const KeyboardContextProvider: React.FC<
  KeyboardContextProviderProps
> = ({ children, registry: registryProp }) => {
  // Create a stable registry instance if none provided
  // レジストリーが渡されなければ、引き続き同じインスタンスを使えるよう、ここで作成する。
  const registryRef = useRef<KeyboardContextRegistry>(
    registryProp ?? new KeyboardContextRegistry(),
  );

  // If a prop registry is provided, use it (for tests)
  // テストなどで props にレジストリーを指定した場合はそちらを使う。
  const registry = registryProp ?? registryRef.current;

  return (
    <KeyboardContextRegistryContext.Provider value={registry}>
      {children}
    </KeyboardContextRegistryContext.Provider>
  );
};

// ---------------------------------------------------------------------------
// Hooks
// ---------------------------------------------------------------------------
// フック

/**
 * Access the raw KeyboardContextRegistry instance.
 * Returns null if no KeyboardContextProvider is mounted (graceful degradation).
 */
// KeyboardContextRegistry のインスタンスを直接取得する。
// KeyboardContextProvider がマウントされていなければ null を返す。
export function useKeyboardContextRegistry(): KeyboardContextRegistry | null {
  return useContext(KeyboardContextRegistryContext);
}

/**
 * Register a keyboard context for the calling component.
 *
 * When `isActive` is true, the context is added to the active set.
 * When `isActive` is false (or on unmount), the context is removed.
 *
 * If no KeyboardContextProvider is mounted, this hook is a no-op.
 * This allows Phase 1 context registrations to coexist safely before
 * the Provider is added to the tree.
 *
 * Usage:
 * ```ts
 * useRegisterKeyboardContext('Chat', isChatActive);
 * ```
 */
// 使い方
export function useRegisterKeyboardContext(
  name: KeyboardContextName,
  isActive: boolean,
): void {
  const registry = useKeyboardContextRegistry();

  useLayoutEffect(() => {
    if (!registry) return undefined;

    if (isActive) {
      registry.registerContext(name);
      return () => {
        registry.unregisterContext(name);
      };
    }
    // If not active, ensure it's unregistered (idempotent)
    // 無効なら登録を解除する。
    // すでに解除済みでも繰り返し実行できる。
    registry.unregisterContext(name);
    return undefined;
  }, [registry, name, isActive]);
}

/**
 * Subscribe to the active contexts and return them as React state.
 * Useful for debug panels or components that need to react to context changes.
 *
 * Returns an empty set if no KeyboardContextProvider is mounted.
 */
// 有効なコンテキストを購読し、React の状態として返す。
// デバッグパネルやコンテキストの変化に反応するコンポーネントで使える。
// KeyboardContextProvider がマウントされていなければ空の集合を返す。
export function useActiveKeyboardContexts(): ReadonlySet<KeyboardContextName> {
  const registry = useKeyboardContextRegistry();
  const [, setTick] = useState(0);
  const emptySet = useRef<ReadonlySet<KeyboardContextName>>(new Set());

  useEffect(() => {
    if (!registry) return undefined;
    return registry.subscribe(() => {
      setTick((t) => t + 1);
    });
  }, [registry]);

  return registry ? registry.getActiveContexts() : emptySet.current;
}
