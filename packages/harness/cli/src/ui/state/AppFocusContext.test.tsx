/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ui/state/AppFocusContext.tsx が提供する React コンテキストとフックのテスト。
// - AppFocusProvider: AppFocusStateMachine（どの画面要素がキー入力を受けるかを管理する状態機械）を配下に配る。
// - useAppFocusMachine / useAppFocus: 状態機械そのもの・現在のフォーカス状態（スナップショット）を取り出す。
// - useAppFocusContextSync: フォーカス状態に合わせて KeyboardContextRegistry（キーバインドの有効/無効を管理）を同期する。
// Provider が無い環境（単体描画など）でも安全な既定値を返すことも確認している。
import { act } from 'react';
import type { PropsWithChildren } from 'react';
import { describe, expect, it } from 'vitest';

import { KeyboardContextRegistry } from '../contexts/KeyboardContextRegistry.js';
import { renderHook } from '../../test-utils/render.js';
import {
  AppFocusProvider,
  useAppFocus,
  useAppFocusContextSync,
  useAppFocusMachine,
} from './AppFocusContext.js';
import { AppFocusStateMachine } from './AppFocusStateMachine.js';

// 【補足】区切り見出し「Helpers」（補助関数）。
// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
// 補助関数

// 【補足】renderHook に渡すラッパー。テスト対象のフックを AppFocusProvider の内側で描画するために使う。
function createWrapper(machine?: AppFocusStateMachine) {
  return function Wrapper({ children }: PropsWithChildren) {
    return <AppFocusProvider machine={machine}>{children}</AppFocusProvider>;
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
// テスト

describe('AppFocusContext', () => {
  // 【補足】Provider から渡された状態機械インスタンスがそのまま取れること、Provider 外では null になることを確認する。
  describe('useAppFocusMachine', () => {
    it('returns the state machine instance', async () => {
      const machine = new AppFocusStateMachine();
      const { result } = await renderHook(() => useAppFocusMachine(), {
        wrapper: createWrapper(machine),
      });
      expect(result.current).toBe(machine);
    });

    it('returns null without provider', async () => {
      const { result } = await renderHook(() => useAppFocusMachine());
      expect(result.current).toBeNull();
    });
  });

  // 【補足】フォーカスのスナップショット（baseFocus=基底, effectiveFocus=実際に有効な最前面, overlayStack=重なっている層）を検証する。
  describe('useAppFocus', () => {
    it('returns initial snapshot for Chat', async () => {
      const machine = new AppFocusStateMachine();
      const { result } = await renderHook(() => useAppFocus(), {
        wrapper: createWrapper(machine),
      });

      expect(result.current.baseFocus).toBe('Chat');
      expect(result.current.effectiveFocus).toBe('Chat');
      expect(result.current.overlayStack).toEqual([]);
    });

    // 【補足】フックがマウントされる前に状態機械が変化していても、初回描画で最新状態を拾えること（取りこぼし防止）。
    it('returns correct snapshot when machine has overlay at mount', async () => {
      const machine = new AppFocusStateMachine();
      machine.pushFullscreen(); // set state before hook mounts（フックのマウント前に状態を設定する。）
      const { result } = await renderHook(() => useAppFocus(), {
        wrapper: createWrapper(machine),
      });

      expect(result.current.effectiveFocus).toBe('Fullscreen');
      expect(result.current.baseFocus).toBe('Chat');
      expect(result.current.overlayStack).toEqual(['Fullscreen']);
    });

    it('returns default snapshot without provider', async () => {
      const { result } = await renderHook(() => useAppFocus());
      expect(result.current.baseFocus).toBe('Chat');
      expect(result.current.effectiveFocus).toBe('Chat');
    });
  });

  // 【補足】フォーカス状態 → キーボードコンテキスト登録簿への同期を検証する。
  // これがずれると、例えばダイアログ表示中にチャット入力のキーバインドが効いてしまう。
  describe('useAppFocusContextSync', () => {
    it('syncs managed contexts to KeyboardContextRegistry', async () => {
      const machine = new AppFocusStateMachine();
      const registry = new KeyboardContextRegistry();

      // 【補足】動的 import（await import(...)）で KeyboardContextProvider を取得している。Java のリフレクションではなく、ESM モジュールを非同期に読み込む構文。
      const { KeyboardContextProvider } = await import(
        '../contexts/KeyboardContextRegistry.js'
      );

      function SyncWrapper({ children }: PropsWithChildren) {
        return (
          <AppFocusProvider machine={machine}>
            <KeyboardContextProvider registry={registry}>
              {children}
            </KeyboardContextProvider>
          </AppFocusProvider>
        );
      }

      await renderHook(() => useAppFocusContextSync(), {
        wrapper: SyncWrapper,
      });

      // Initial: Chat mode → Global + Chat active
      // 初期状態は Chat モードで、Global と Chat が有効。
      expect(registry.isActive('Global')).toBe(true);
      expect(registry.isActive('Chat')).toBe(true);
      expect(registry.isActive('Fullscreen')).toBe(false);
    });

    it('updates registry on overlay push', async () => {
      const machine = new AppFocusStateMachine();
      const registry = new KeyboardContextRegistry();

      const { KeyboardContextProvider } = await import(
        '../contexts/KeyboardContextRegistry.js'
      );

      function SyncWrapper({ children }: PropsWithChildren) {
        return (
          <AppFocusProvider machine={machine}>
            <KeyboardContextProvider registry={registry}>
              {children}
            </KeyboardContextProvider>
          </AppFocusProvider>
        );
      }

      await renderHook(() => useAppFocusContextSync(), {
        wrapper: SyncWrapper,
      });

      act(() => {
        machine.pushDialog();
      });

      // Dialog blocks base → Chat deactivated
      // Dialog が基底のコンテキストを遮るため、Chat は無効になる。
      expect(registry.isActive('Chat')).toBe(false);
      expect(registry.isActive('Dialog')).toBe(true);
      expect(registry.isActive('Global')).toBe(true);
    });

    it('restores base context on overlay pop', async () => {
      const machine = new AppFocusStateMachine();
      const registry = new KeyboardContextRegistry();

      const { KeyboardContextProvider } = await import(
        '../contexts/KeyboardContextRegistry.js'
      );

      function SyncWrapper({ children }: PropsWithChildren) {
        return (
          <AppFocusProvider machine={machine}>
            <KeyboardContextProvider registry={registry}>
              {children}
            </KeyboardContextProvider>
          </AppFocusProvider>
        );
      }

      await renderHook(() => useAppFocusContextSync(), {
        wrapper: SyncWrapper,
      });

      act(() => {
        machine.pushDialog();
      });
      expect(registry.isActive('Chat')).toBe(false);
      expect(registry.isActive('Dialog')).toBe(true);

      act(() => {
        machine.popDialog();
      });
      expect(registry.isActive('Chat')).toBe(true);
      expect(registry.isActive('Dialog')).toBe(false);
    });

    // 【補足】同期処理はフォーカス管理対象（Global/Chat/Dialog/Fullscreen 等）だけを触り、
    // Autocomplete のように他の仕組みが登録したコンテキストを勝手に無効化しないことを確認する。
    it('does not manage non-focus contexts (Autocomplete, etc.)', async () => {
      const machine = new AppFocusStateMachine();
      const registry = new KeyboardContextRegistry();

      // Pre-register Autocomplete externally
      // 外部から Autocomplete をあらかじめ登録する。
      registry.registerContext('Autocomplete');

      const { KeyboardContextProvider } = await import(
        '../contexts/KeyboardContextRegistry.js'
      );

      function SyncWrapper({ children }: PropsWithChildren) {
        return (
          <AppFocusProvider machine={machine}>
            <KeyboardContextProvider registry={registry}>
              {children}
            </KeyboardContextProvider>
          </AppFocusProvider>
        );
      }

      await renderHook(() => useAppFocusContextSync(), {
        wrapper: SyncWrapper,
      });

      // Autocomplete should still be active — not managed by sync
      // Autocomplete は同期処理の管理対象ではないため、有効なままであること。
      expect(registry.isActive('Autocomplete')).toBe(true);
    });
  });
});
