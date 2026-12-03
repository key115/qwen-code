/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import type React from 'react';
import { renderHook } from '@testing-library/react';
import { describe, it, expect } from 'vitest';
import { SettingsContext } from '../contexts/SettingsContext.js';
import type { LoadedSettings } from '../../config/settings.js';
import { useMouseTrackingEnabled } from './use-mouse-tracking-enabled.js';

// 【補足】このファイルの役割: useMouseTrackingEnabled（use-mouse-tracking-enabled.ts）の単体テスト。
// 設定 `ui.mouseTracking` の値に応じて、端末内マウス操作を有効にするか（true/false）を正しく返すかを確認する。
// このフックは useMouseEvents.ts や InputPrompt.tsx などから呼ばれ、結果がずれるとマウス操作の
// 有効/無効が画面要素ごとに食い違うため、既定値（未設定時 true）の扱いを特に検証している。
// renderHook は React コンポーネントの外でフックを実行するための testing-library のヘルパー。

// 【補足】テスト用のラッパーコンポーネントを作るヘルパー。
// SettingsContext.Provider に `{ merged: { ui } }` だけを持つ最小の設定オブジェクトを渡す。
// 本物の LoadedSettings は多数のフィールドを持つが、フックは merged.ui しか読まないため、
// `as unknown as LoadedSettings` で型を強制的に合わせている（Java のダウンキャストに近い、型検査の回避）。
const wrapperWith = (ui: Record<string, unknown>) => {
  const Wrapper = ({ children }: { children: React.ReactNode }) => (
    <SettingsContext.Provider
      value={{ merged: { ui } } as unknown as LoadedSettings}
    >
      {children}
    </SettingsContext.Provider>
  );
  return Wrapper;
};

describe('useMouseTrackingEnabled', () => {
  // 【補足】Provider が無い（コンテキスト値が undefined）場合でも例外にならず true を返すことを確認。
  // フックが例外を投げる useSettings ではなく useContext を直接使っている設計の検証。
  it('defaults to true with no SettingsProvider', () => {
    const { result } = renderHook(() => useMouseTrackingEnabled());
    expect(result.current).toBe(true);
  });

  // 【補足】ui に別の設定だけがあり mouseTracking が未設定（undefined）なら既定の true になることを確認。
  it('defaults to true when ui.mouseTracking is unset', () => {
    const { result } = renderHook(() => useMouseTrackingEnabled(), {
      wrapper: wrapperWith({ useTerminalBuffer: true }),
    });
    expect(result.current).toBe(true);
  });

  // 【補足】明示的に false を設定したときだけ無効になることを確認（実装は `!== false` 判定）。
  it('returns false when ui.mouseTracking is false', () => {
    const { result } = renderHook(() => useMouseTrackingEnabled(), {
      wrapper: wrapperWith({ mouseTracking: false }),
    });
    expect(result.current).toBe(false);
  });

  it('returns true when ui.mouseTracking is true', () => {
    const { result } = renderHook(() => useMouseTrackingEnabled(), {
      wrapper: wrapperWith({ mouseTracking: true }),
    });
    expect(result.current).toBe(true);
  });
});
