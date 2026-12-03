/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: useTerminalTheme フック（useTerminalTheme.ts）の単体テスト。
// このフックは ui/AppContainer.tsx から呼ばれ、端末の背景色を監視して、ui.theme が 'auto'（または未設定）なら
// 背景が明るいときはライトテーマ、暗いときはダークテーマに自動で切り替える。
// 背景色は OSC 11 という端末への問い合わせ（応答は 'rgb:ffff/ffff/ffff' 形式）で取得し、
// 起動時の購読（subscribe）と定期ポーリング（terminalBackgroundPollingInterval 秒ごと）で変化を検知する。
// 端末との実通信（TerminalContext）、設定（SettingsContext）、テーマ管理（themeManager）はすべてモックにしている。
import { renderHook } from '../../test-utils/render.js';
import { useTerminalTheme } from './useTerminalTheme.js';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { makeFakeConfig, type Config } from '@qwen-code/core';
import os from 'node:os';
import { themeManager } from '../themes/theme-manager.js';

const mockWrite = vi.fn();
const mockSubscribe = vi.fn();
const mockUnsubscribe = vi.fn();
const mockQueryTerminalBackground = vi.fn();

vi.mock('ink', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ink')>();
  return {
    ...actual,
    useStdout: () => ({
      stdout: {
        write: mockWrite,
      },
    }),
  };
});

vi.mock('../contexts/TerminalContext.js', () => ({
  useTerminalContext: () => ({
    subscribe: mockSubscribe,
    unsubscribe: mockUnsubscribe,
    queryTerminalBackground: mockQueryTerminalBackground,
  }),
}));

// 【補足】設定のモック。各テストで theme や autoThemeSwitching を書き換えて条件を変える（beforeEach で初期値に戻す）。
const mockSettings = {
  merged: {
    ui: {
      theme: 'auto' as string | undefined,
      autoThemeSwitching: true,
      terminalBackgroundPollingInterval: 60,
      autoThemePair: {} as { dark?: string; light?: string },
    },
  },
};

vi.mock('../contexts/SettingsContext.js', () => ({
  useSettings: () => mockSettings,
}));

vi.mock('../themes/theme-manager.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../themes/theme-manager.js')>();
  return {
    ...actual,
    themeManager: {
      // Stand-in for the real resolver: 'auto'/unset follow the background,
      // anything else passes through. Hysteresis is covered in
      // theme-manager.test.ts against the real implementation.
      // 本来のリゾルバーの代わりです。
      // 'auto' または未設定は背景に合わせ、他の設定値はそのまま返します。
      // ヒステリシスは theme-manager.test.ts で実装本体を使って検証します。
      resolveThemeSetting: (
        setting: string | undefined,
        background: string | undefined,
      ) => {
        if (setting !== undefined && setting !== 'auto') return setting;
        return background === '#ffffff' ? 'default-light' : 'default';
      },
      setActiveTheme: vi.fn(),
      setTerminalBackground: vi.fn(),
    },
    DEFAULT_THEME: { name: 'default' },
  };
});

describe('useTerminalTheme', () => {
  let config: Config;

  beforeEach(() => {
    vi.useFakeTimers();
    config = makeFakeConfig({
      targetDir: os.tmpdir(),
    });
    config.setTerminalBackground('#000000');
    vi.spyOn(config, 'setTerminalBackground');

    mockWrite.mockClear();
    mockSubscribe.mockClear();
    mockUnsubscribe.mockClear();
    mockQueryTerminalBackground.mockClear();
    vi.mocked(themeManager.setTerminalBackground).mockClear();
    vi.mocked(themeManager.setActiveTheme).mockClear();
    mockSettings.merged.ui.autoThemeSwitching = true;
    mockSettings.merged.ui.theme = 'auto';
    mockSettings.merged.ui.autoThemePair = {};
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // 【補足】購読・購読解除・ポーリング: マウント時に背景色の通知を購読し、アンマウント時に解除し、
  // 60 秒ごとに背景色を問い合わせることを確認する。解除しないとアンマウント後も通知が届き、リークになる。
  it('should subscribe to terminal background events on mount', async () => {
    const { unmount } = await renderHook(() =>
      useTerminalTheme(config, vi.fn()),
    );
    expect(mockSubscribe).toHaveBeenCalled();
    unmount();
  });

  it('should unsubscribe on unmount', async () => {
    const { unmount } = await renderHook(() =>
      useTerminalTheme(config, vi.fn()),
    );
    unmount();
    expect(mockUnsubscribe).toHaveBeenCalled();
  });

  it('should poll for terminal background', async () => {
    const { unmount } = await renderHook(() =>
      useTerminalTheme(config, vi.fn()),
    );

    vi.advanceTimersByTime(60000);
    expect(mockQueryTerminalBackground).toHaveBeenCalled();
    unmount();
  });

  // 【補足】起動時に背景色が取れなかった端末（OSC 11 非対応）では、ポーリングしても無駄なので問い合わせない。
  it('should not poll if terminal background is undefined at startup', async () => {
    config.getTerminalBackground = vi.fn().mockReturnValue(undefined);
    const { unmount } = await renderHook(() =>
      useTerminalTheme(config, vi.fn()),
    );

    vi.advanceTimersByTime(60000);
    expect(mockQueryTerminalBackground).not.toHaveBeenCalled();
    unmount();
  });

  // 【補足】ユーザーが具体的なテーマ（'GitHub' など）を固定している場合は自動切り替え不要なのでポーリングしない。
  it('should not poll when the user pinned a concrete theme', async () => {
    mockSettings.merged.ui.theme = 'GitHub';
    const { unmount } = await renderHook(() =>
      useTerminalTheme(config, vi.fn()),
    );

    vi.advanceTimersByTime(60000);
    expect(mockQueryTerminalBackground).not.toHaveBeenCalled();
    unmount();
  });

  // 【補足】購読ハンドラーに白の応答を渡すと、背景色を '#ffffff' に正規化して config と themeManager に記録し、
  // ライトテーマを適用して再描画を要求することを確認する。「in memory」は設定ファイルには保存しないという意味。
  // mockSubscribe.mock.calls[0][0] は「1 回目の subscribe 呼び出しの第 1 引数」＝フックが登録したハンドラー。
  it('should switch to light theme in memory when the background turns light', async () => {
    const requestRender = vi.fn();
    const { unmount } = await renderHook(() =>
      useTerminalTheme(config, requestRender),
    );

    const handler = mockSubscribe.mock.calls[0][0];

    handler('rgb:ffff/ffff/ffff');

    expect(config.setTerminalBackground).toHaveBeenCalledWith('#ffffff');
    expect(themeManager.setTerminalBackground).toHaveBeenCalledWith('#ffffff');
    expect(themeManager.setActiveTheme).toHaveBeenCalledWith('default-light');
    expect(requestRender).toHaveBeenCalled();
    unmount();
  });

  // 【補足】逆に、明るい背景から黒に変わったらダークテーマ（'default'）に戻すことを確認する。
  it('should switch to dark theme when the background turns dark', async () => {
    config.setTerminalBackground('#ffffff');

    const requestRender = vi.fn();
    const { unmount } = await renderHook(() =>
      useTerminalTheme(config, requestRender),
    );

    const handler = mockSubscribe.mock.calls[0][0];

    handler('rgb:0000/0000/0000');

    expect(config.setTerminalBackground).toHaveBeenCalledWith('#000000');
    expect(themeManager.setTerminalBackground).toHaveBeenCalledWith('#000000');
    expect(themeManager.setActiveTheme).toHaveBeenCalledWith('default');
    expect(requestRender).toHaveBeenCalled();
    unmount();
  });

  // 【補足】背景色が前回と同じなら何もしない（設定更新も再描画もしない）。ポーリングのたびに無駄な再描画が起きるのを防ぐ。
  it('should not update config or request a render for repeated background reports', async () => {
    const requestRender = vi.fn();
    await renderHook(() => useTerminalTheme(config, requestRender));

    const handler = mockSubscribe.mock.calls[0][0];

    handler('rgb:0000/0000/0000');

    expect(config.setTerminalBackground).not.toHaveBeenCalled();
    expect(themeManager.setTerminalBackground).not.toHaveBeenCalled();
    expect(themeManager.setActiveTheme).not.toHaveBeenCalled();
    expect(requestRender).not.toHaveBeenCalled();
  });

  // 【補足】テーマ固定時でも、背景色の記録と再描画は行うが、テーマ自体は切り替えないことを確認する。
  it('should never touch the active theme when a concrete theme is pinned', async () => {
    mockSettings.merged.ui.theme = 'GitHub';

    const requestRender = vi.fn();
    const { unmount } = await renderHook(() =>
      useTerminalTheme(config, requestRender),
    );

    const handler = mockSubscribe.mock.calls[0][0];

    // The background flips to light; a pinned theme must survive it.
    // 背景が明るい色に切り替わっても、固定テーマが維持されることを確認します。
    handler('rgb:ffff/ffff/ffff');

    expect(config.setTerminalBackground).toHaveBeenCalledWith('#ffffff');
    expect(themeManager.setActiveTheme).not.toHaveBeenCalled();
    // Static UI still needs a repaint for the new background.
    // 静的な UI も新しい背景に合わせて再描画が必要です。
    expect(requestRender).toHaveBeenCalled();
    unmount();
  });

  // 【補足】ui.theme が未設定の場合も 'auto' と同じく背景に追従することを確認する。
  it('should follow the background when ui.theme is unset', async () => {
    mockSettings.merged.ui.theme = undefined;

    const requestRender = vi.fn();
    const { unmount } = await renderHook(() =>
      useTerminalTheme(config, requestRender),
    );

    const handler = mockSubscribe.mock.calls[0][0];
    handler('rgb:ffff/ffff/ffff');

    expect(themeManager.setActiveTheme).toHaveBeenCalledWith('default-light');
    unmount();
  });

  // 【補足】autoThemeSwitching=false なら購読もポーリングも一切しないことを確認する。
  // 最後に true に戻しているのは、共有の mockSettings を後続テストに持ち越さないため。
  it('should not switch theme if autoThemeSwitching is disabled', async () => {
    mockSettings.merged.ui.autoThemeSwitching = false;
    const { unmount } = await renderHook(() =>
      useTerminalTheme(config, vi.fn()),
    );

    vi.advanceTimersByTime(60000);
    expect(mockQueryTerminalBackground).not.toHaveBeenCalled();
    expect(mockSubscribe).not.toHaveBeenCalled();

    mockSettings.merged.ui.autoThemeSwitching = true;
    unmount();
  });
});
