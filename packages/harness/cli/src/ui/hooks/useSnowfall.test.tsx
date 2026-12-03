/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: useSnowfall フック（useSnowfall.ts）の単体テスト。
// 季節限定の演出で、12 月・1 月に Holiday テーマを使っていて、まだ会話が始まっていない場合だけ、
// ヘッダーのロゴ（components/Header.tsx が渡すタイトル文字列）にクリスマスツリーと雪のアニメーションを付ける。
// 15 秒経つとアニメーションを止め、元のロゴに戻す。条件を 1 つずつ外して「演出が出ない」ことも確認する。
// debugState.debugNumAnimatedComponents は、現在アニメーション中のコンポーネント数を数えるデバッグ用カウンター。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useSnowfall } from './useSnowfall.js';
import { themeManager } from '../themes/theme-manager.js';
import { renderHookWithProviders } from '../../test-utils/render.js';
import { act } from 'react';
import { debugState } from '../debug.js';
import type { Theme } from '../themes/theme.js';
import type { UIState } from '../contexts/UIStateContext.js';

// 【補足】現在のテーマを自由に切り替えられるよう themeManager をモックにする。
vi.mock('../themes/theme-manager.js', () => ({
  themeManager: {
    getActiveTheme: vi.fn(),
    setTerminalBackground: vi.fn(),
    getAllThemes: vi.fn(() => []),
    setActiveTheme: vi.fn(),
  },
  DEFAULT_THEME: { name: 'Default' },
}));

vi.mock('../themes/builtin/dark/holiday-dark.js', () => ({
  Holiday: { name: 'Holiday' },
}));

// 【補足】端末サイズを 120x20 に固定し、実行環境の端末幅で結果が変わらないようにする。
vi.mock('./useTerminalSize.js', () => ({
  useTerminalSize: vi.fn(() => ({ columns: 120, rows: 20 })),
}));

describe('useSnowfall', () => {
  const mockArt = 'LOGO';

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.mocked(themeManager.getActiveTheme).mockReturnValue({
      name: 'Holiday',
    } as Theme);
    // 【補足】既定では「12/25・Holiday テーマ」という演出が出る条件にしておき、各テストで条件を 1 つずつ崩す。
    vi.setSystemTime(new Date('2025-12-25'));
    debugState.debugNumAnimatedComponents = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】条件がすべて揃うと、ロゴにツリー（'|_|' は幹の部分）が足され、アニメーションが始まることを確認する。
  it('initially enables animation during holiday season with Holiday theme', async () => {
    const { result } = await renderHookWithProviders(
      () => useSnowfall(mockArt),
      {
        uiState: { history: [], conversationKey: 0 } as Partial<UIState>,
      },
    );

    // Should contain holiday trees
    // クリスマスツリーが含まれているはずです。
    expect(result.current).toContain('|_|');
    // Should have started animation
    // アニメーションが始まっているはずです。
    expect(debugState.debugNumAnimatedComponents).toBeGreaterThan(0);
  });

  // 【補足】15 秒（＋1ms）経つとアニメーションが止まり、元のロゴに戻ることを確認する。
  // 端末で動き続けると CPU を使い続け、出力のちらつきも起きるため、短時間で止める仕様。
  it('stops animation after 15 seconds', async () => {
    const { result } = await renderHookWithProviders(
      () => useSnowfall(mockArt),
      {
        uiState: { history: [], conversationKey: 0 } as Partial<UIState>,
      },
    );

    expect(debugState.debugNumAnimatedComponents).toBeGreaterThan(0);

    act(() => {
      vi.advanceTimersByTime(15001);
    });

    // Animation should be stopped
    // アニメーションが止まっているはずです。
    expect(debugState.debugNumAnimatedComponents).toBe(0);
    // Should no longer contain trees
    // ツリーがなくなっているはずです。
    expect(result.current).toBe(mockArt);
  });

  // 【補足】6 月（季節外）なら演出しない。
  it('does not enable animation if not holiday season', async () => {
    vi.setSystemTime(new Date('2025-06-15'));
    const { result } = await renderHookWithProviders(
      () => useSnowfall(mockArt),
      {
        uiState: { history: [], conversationKey: 0 } as Partial<UIState>,
      },
    );

    expect(result.current).toBe(mockArt);
    expect(debugState.debugNumAnimatedComponents).toBe(0);
  });

  // 【補足】Holiday 以外のテーマなら演出しない。
  it('does not enable animation if theme is not Holiday', async () => {
    vi.mocked(themeManager.getActiveTheme).mockReturnValue({
      name: 'Default',
    } as Theme);
    const { result } = await renderHookWithProviders(
      () => useSnowfall(mockArt),
      {
        uiState: { history: [], conversationKey: 0 } as Partial<UIState>,
      },
    );

    expect(result.current).toBe(mockArt);
    expect(debugState.debugNumAnimatedComponents).toBe(0);
  });

  // 【補足】履歴にメッセージがある（会話が始まっている）なら演出しない。会話中に画面が動くと邪魔になるため。
  it('does not enable animation if chat has started', async () => {
    const { result } = await renderHookWithProviders(
      () => useSnowfall(mockArt),
      {
        uiState: {
          history: [{ type: 'user', text: 'hello' }],
          conversationKey: 0,
        } as Partial<UIState>,
      },
    );

    expect(result.current).toBe(mockArt);
    expect(debugState.debugNumAnimatedComponents).toBe(0);
  });
});
