/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import type React from 'react';
import { renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import {
  useVirtualViewport,
  VirtualViewportContext,
} from './VirtualViewportContext.js';

// 【補足】このファイルの役割: VirtualViewportContext.tsx の useVirtualViewport() フックの単体テスト。
// VP（Virtual Viewport）モード有効フラグの決定順序「Context の値 → 引数 fallback → false」を検証する。
// このフックは InputPrompt.tsx / HistoryItemDisplay.tsx / BaseSelectionList.tsx から
// 設定値 ui.useTerminalBuffer を fallback として渡して呼ばれ、AppContainer.tsx が Provider で値を配る。
// renderHook（@testing-library/react）はフックを最小のテスト用コンポーネント内で実行し、
// 戻り値を result.current で取り出すユーティリティ。

// 【補足】指定した boolean を Context に流す Provider でラップするテスト用ラッパーを生成する。
// AppContainer.tsx が起動時に決めた値を配る状況を再現するためのもの。
const wrapper = (value: boolean) =>
  function VirtualViewportWrapper({ children }: { children: React.ReactNode }) {
    return (
      <VirtualViewportContext.Provider value={value}>
        {children}
      </VirtualViewportContext.Provider>
    );
  };

describe('useVirtualViewport', () => {
  // 【補足】Provider の外（Context 値が undefined）では引数 fallback が使われ、
  // fallback も無ければ false になることを確認する。Provider の無いテスト環境や部分描画でも
  // 設定値から VP モードを判定できることを保証する。
  it('uses the fallback outside the app provider', () => {
    expect(renderHook(() => useVirtualViewport()).result.current).toBe(false);
    expect(renderHook(() => useVirtualViewport(true)).result.current).toBe(
      true,
    );
  });

  // 【補足】Provider がある場合は、引数 fallback（設定ファイルの現在値）より Provider の値
  // （起動時に確定した値）が優先されることを確認する。起動後に設定が変わっても、
  // 画面の一部だけが VP モードに切り替わるような不整合を防ぐための仕様。
  it('gives the startup decision precedence over the fallback', () => {
    expect(
      renderHook(() => useVirtualViewport(true), {
        wrapper: wrapper(false),
      }).result.current,
    ).toBe(false);
    expect(
      renderHook(() => useVirtualViewport(false), {
        wrapper: wrapper(true),
      }).result.current,
    ).toBe(true);
  });
});
