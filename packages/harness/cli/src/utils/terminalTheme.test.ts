/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: terminalTheme.ts の setupTerminalAndTheme()（起動時の端末能力検出と
// 配色テーマ決定）のユニットテスト。端末の背景色（明るい/暗い）を検出し、ui.theme が 'auto' または未設定なら
// 背景に合うテーマを選び、ユーザーがテーマを固定（pin）している場合は明らかな不一致の時だけ警告する。
// 端末への実際の問い合わせはスパイで差し替え、背景色を任意の値に固定して結果を確認する。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { coreEvents, makeFakeConfig, type Config } from '@qwen-code/core';
import os from 'node:os';
import { setupTerminalAndTheme } from './terminalTheme.js';
import { themeManager, DEFAULT_THEME } from '../ui/themes/theme-manager.js';
import { createMockSettings } from '../test-utils/settings.js';
import { terminalCapabilityManager } from '../ui/utils/terminalCapabilityManager.js';

/**
 * These cover the startup half of "follow the terminal background": the theme
 * must be right on the first frame, and the mismatch warning must only fire
 * when the user pinned a theme AND the background is unambiguously the other
 * type.
 */
// 端末の背景色に追従する機能のうち、起動時の動作を扱う。
// 最初のフレームからテーマが合い、不一致の警告はユーザーがテーマを固定し、かつ背景が明らかに反対の明暗の場合だけに出す。
describe('setupTerminalAndTheme', () => {
  let config: Config;
  let feedback: ReturnType<typeof vi.fn>;
  let originalIsTTY: boolean | undefined;

  // 【補足】端末から検出される背景色を color に固定するヘルパー。detectCapabilities も何もしない
  // スタブにして、テスト中に端末へ問い合わせ用エスケープシーケンスが書き込まれないようにする。
  const withBackground = (color: string | undefined) => {
    vi.spyOn(
      terminalCapabilityManager,
      'getTerminalBackgroundColor',
    ).mockReturnValue(color);
    vi.spyOn(terminalCapabilityManager, 'detectCapabilities').mockResolvedValue(
      undefined,
    );
  };

  beforeEach(() => {
    config = makeFakeConfig({ targetDir: os.tmpdir() });
    // The background is only read on the interactive TTY path, so both have to
    // be true; detectCapabilities is stubbed so no real probe is written.
    // 背景色を読み取るのは対話モードかつ TTY の場合だけなので、両条件を有効にする。
    // 実際の照会を書き込まないよう detectCapabilities をスタブにする。
    vi.spyOn(config, 'isInteractive').mockReturnValue(true);
    originalIsTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, 'isTTY', {
      value: true,
      configurable: true,
      writable: true,
    });
    // 【補足】警告は coreEvents.emitFeedback で UI に送られるため、これを差し替えて呼び出しを記録する。
    // themeManager はシングルトンなので、前のテストの状態が残らないよう既定テーマに戻す。
    feedback = vi.fn();
    vi.spyOn(coreEvents, 'emitFeedback').mockImplementation(
      feedback as unknown as typeof coreEvents.emitFeedback,
    );
    themeManager.setActiveTheme(DEFAULT_THEME.name);
    themeManager.setTerminalBackground(undefined);
  });

  afterEach(() => {
    Object.defineProperty(process.stdin, 'isTTY', {
      value: originalIsTTY,
      configurable: true,
      writable: true,
    });
    vi.restoreAllMocks();
  });

  // 【補足】背景色を固定したうえで、指定した設定オブジェクトで本体を実行する共通手順。
  const setup = async (settingsObj: object, background?: string) => {
    withBackground(background);
    await setupTerminalAndTheme(config, createMockSettings(settingsObj));
  };

  // 【補足】auto + 白背景 → ライトテーマ（Default Light）が選ばれ、警告は出ない。
  it('renders a light theme on a light background when ui.theme is auto', async () => {
    await setup({ ui: { theme: 'auto' } }, '#ffffff');

    expect(themeManager.getThemeName()).toBe('Default Light');
    expect(feedback).not.toHaveBeenCalled();
  });

  // 【補足】auto + 黒背景 → 既定のダークテーマのまま、警告なし。
  it('renders a dark theme on a dark background when ui.theme is auto', async () => {
    await setup({ ui: { theme: 'auto' } }, '#000000');

    expect(themeManager.getThemeName()).toBe(DEFAULT_THEME.name);
    expect(feedback).not.toHaveBeenCalled();
  });

  // 【補足】ui.autoThemePair で明暗それぞれのテーマを指定していれば、背景に応じてそちらが使われる。
  it('honours ui.autoThemePair', async () => {
    await setup(
      {
        ui: {
          theme: 'auto',
          autoThemePair: { dark: 'Dracula', light: 'GitHub Light' },
        },
      },
      '#ffffff',
    );

    expect(themeManager.getThemeName()).toBe('GitHub Light');
  });

  it('never warns in auto mode', async () => {
    // A background that would be "wrong" for whatever we happened to pick is
    // impossible in auto mode, but assert it explicitly: auto must be silent.
    // 自動モードでは選んだテーマに合わない背景はあり得ないが、明示的に、警告を出さないことを検証する。
    await setup({ ui: { theme: 'auto' } }, '#c0c0c0');
    expect(feedback).not.toHaveBeenCalled();
  });

  // 【補足】ユーザーが固定したテーマ（GitHub＝ダーク系）は勝手に変えず、白背景との明白な不一致には
  // 'might look incorrect' を含む警告を出す。
  it('keeps a pinned theme and warns on an unambiguous mismatch', async () => {
    await setup({ ui: { theme: 'GitHub' } }, '#ffffff');

    expect(themeManager.getThemeName()).toBe('GitHub');
    expect(feedback).toHaveBeenCalledWith(
      'warning',
      expect.stringContaining('might look incorrect'),
    );
  });

  it('does not warn for a pinned theme inside the ambiguous band', async () => {
    // #c0c0c0 is luminance 134.4. The old code called this "light" and warned
    // forever while auto-switching never acted on it.
    // #c0c0c0 の輝度は 134.4。
    // 以前のコードはこれを「明るい」と判定し、自動切り替えの対象にはならないのに警告を出し続けていた。
    await setup({ ui: { theme: 'Default' } }, '#c0c0c0');

    expect(themeManager.getThemeName()).toBe('Default');
    expect(feedback).not.toHaveBeenCalled();
  });

  // 【補足】固定テーマと背景の明暗が一致していれば警告しない。
  it('does not warn when a pinned theme matches the background', async () => {
    await setup({ ui: { theme: 'Default' } }, '#000000');
    expect(feedback).not.toHaveBeenCalled();
  });

  // 【補足】ui.theme 未設定は従来どおり背景から自動決定する（auto と同じ扱い）。
  it('resolves an unset theme from the background, as before', async () => {
    await setup({ ui: {} }, '#ffffff');

    expect(themeManager.getThemeName()).toBe('Default Light');
    expect(feedback).not.toHaveBeenCalled();
  });

  // 【補足】背景色を検出できない端末では、既定のダークテーマにフォールバックし警告も出さない。
  it('falls back to the dark default when no background was detected', async () => {
    await setup({ ui: { theme: 'auto' } }, undefined);

    expect(themeManager.getThemeName()).toBe(DEFAULT_THEME.name);
    expect(feedback).not.toHaveBeenCalled();
  });
});
