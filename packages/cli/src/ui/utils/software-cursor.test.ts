/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./software-cursor.ts の単体テスト。
// ソフトウェアカーソル（文字に背景色や下線を付けて描く擬似カーソル）について、
// (1) ターミナル背景の明暗に応じたカーソル背景色の選択、
// (2) IME の変換中表示（composition）と衝突する環境（Windows / tmux）での下線スタイルへの切替、
// (3) 前景色をリセットしないこと、などを検証する。
// 実際の利用元は ui/components/BaseTextInput.tsx や InputPrompt.tsx の入力欄描画。
// テスト中の '\u001b[48;2;...' は 24bit 背景色、'\u001b[7m' は反転表示、
// '\u001b[4m'/'\u001b[24m' は下線の開始/終了を表す ANSI エスケープシーケンス。
import chalk from 'chalk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  compositionOverlaysSoftwareCursor,
  getSoftwareCursorBackground,
  renderSoftwareCursor,
} from './software-cursor.js';
import { themeManager } from '../themes/theme-manager.js';

describe('renderSoftwareCursor', () => {
  // 【補足】chalk.level = 3 は「TrueColor（24bit 色）対応ターミナル」とみなす設定。
  // テスト環境（TTY でない）では色が無効化されるため、強制的に有効化して ANSI 出力を検証できるようにする。
  // afterEach で元に戻し、process.platform のモックや環境変数のスタブ（vi.stubEnv）も解除する。
  const originalChalkLevel = chalk.level;

  beforeEach(() => {
    chalk.level = 3;
  });

  afterEach(() => {
    chalk.level = originalChalkLevel;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('uses a dark cursor background on light themes', () => {
    // 【補足】明るい背景色を渡すと暗いカーソル背景（#3A3A3A）になる＝コントラスト確保。
    expect(getSoftwareCursorBackground('#FAFAFA')).toBe('#3A3A3A');
  });

  it('uses a light cursor background on dark themes', () => {
    expect(getSoftwareCursorBackground('#002b36')).toBe('#D4D4D4');
  });

  it('handles named ANSI theme background colors', () => {
    // 【補足】16 進でなく 'white' 'black' のような色名でも明暗判定できることを確認する。
    expect(getSoftwareCursorBackground('white')).toBe('#3A3A3A');
    expect(getSoftwareCursorBackground('black')).toBe('#D4D4D4');
  });

  it('falls back to a light cursor background when the theme background is unknown', () => {
    // 【補足】背景色が不明（空文字）の場合は、多くのターミナルが暗い背景である前提で明るいカーソルを使う。
    expect(getSoftwareCursorBackground('')).toBe('#D4D4D4');
  });

  it('uses an explicit background instead of reverse-video styling', () => {
    // 【補足】反転表示（reverse video）ではなく明示的な背景色でカーソルを描くことを検証する。
    // process.platform を 'linux' に、TMUX 環境変数を未設定にして「通常のブロックカーソル」経路を通す。
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    vi.stubEnv('TMUX', undefined);
    const rendered = renderSoftwareCursor('x');

    expect(rendered).toContain('x');
    expect(rendered).toContain('\u001b[48;2;');
    expect(rendered).not.toContain('\u001b[7m');
  });

  it('keeps the Windows IME composition cell free of a fixed background', () => {
    // 【補足】Windows ではターミナル側が IME 変換中の文字をカーソル位置に重ねて描くため、
    // 固定背景色を付けると変換中文字が読めなくなる。そこで下線のみで描くことを検証する。
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const rendered = renderSoftwareCursor('x');

    expect(rendered).toBe('\u001b[4mx\u001b[24m');
    expect(rendered).not.toContain('\u001b[48;');
    expect(rendered).not.toContain('\u001b[7m');
  });

  it('keeps the tmux IME composition cell free of a fixed background (#8177)', () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    vi.stubEnv('TMUX', '/tmp/tmux-1000/default,4242,0');
    const rendered = renderSoftwareCursor('x');

    // tmux cannot apply frames atomically (no DECSET 2026 support in
    // tmux <= 3.6), so the preedit string is repainted on the cursor cell
    // mid-composition; a fixed background there corrupts the composition
    // overlay. Underline leaves the cell's background untouched.
    // 日本語
    // tmux はフレームを原子的に（atomic に）適用できない（tmux 3.6 以下は DECSET 2026 =
    // 同期出力（synchronized output）に未対応）。そのため変換中の文字列（preedit）が変換の途中で
    // カーソルのセルに再描画され、そこに固定背景があると変換表示が崩れる。
    // 下線ならセルの背景には手を付けない。
    expect(rendered).toBe('\u001b[4mx\u001b[24m');
    expect(rendered).not.toContain('\u001b[48;');
    expect(rendered).not.toContain('\u001b[7m');
  });

  it('restores the block cursor under tmux when synchronized output is forced on', () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    vi.stubEnv('TMUX', '/tmp/tmux-1000/default,4242,0');
    vi.stubEnv('QWEN_CODE_SYNCHRONIZED_OUTPUT', '1');
    const rendered = renderSoftwareCursor('x');

    // Atomic frames protect the preedit cell, so the high-contrast block
    // cursor is safe again (future tmux releases with 2026 support).
    // 日本語
    // 原子的なフレーム描画が preedit のセルを守るので、高コントラストなブロックカーソルを
    // 再び安全に使える（2026 対応の将来の tmux を想定）。
    // 【補足】QWEN_CODE_SYNCHRONIZED_OUTPUT=1 で同期出力を強制有効にした場合の挙動を確認している。
    expect(rendered).toContain('\u001b[48;2;');
    expect(rendered).not.toContain('\u001b[4m');
  });

  it('renders an empty tmux cursor cell as an underlined space', () => {
    // 【補足】行末などカーソル位置に文字が無い場合は、空白に下線を付けて位置を示す。
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    vi.stubEnv('TMUX', '/tmp/tmux-1000/default,4242,0');
    expect(renderSoftwareCursor('')).toBe('\u001b[4m \u001b[24m');
  });

  it('does not reset the surrounding foreground color', () => {
    // 【補足】'\u001b[39m'（前景色をデフォルトに戻す）を出すと、カーソル以降の文字の色まで
    // 消えてしまうため、出力に含まれないことを確認する。
    const rendered = renderSoftwareCursor('x');

    expect(rendered).not.toContain('\u001b[39m');
  });

  it('renders an empty cursor cell as a space', () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    expect(renderSoftwareCursor('')).toBe('\u001b[4m \u001b[24m');
  });
});

describe('compositionOverlaysSoftwareCursor', () => {
  // 【補足】「IME の変換表示がソフトウェアカーソルのセルに重なるか」を判定する関数のテスト。
  // true のとき renderSoftwareCursor は背景色ではなく下線スタイルを使う。
  // 引数で環境変数オブジェクトとプラットフォームを渡せるため、process をモックせずに検証できる。
  it('is always true on Windows (terminal composition highlight)', () => {
    expect(compositionOverlaysSoftwareCursor({}, 'win32')).toBe(true);
  });

  it('is false outside tmux on macOS/Linux', () => {
    expect(compositionOverlaysSoftwareCursor({}, 'darwin')).toBe(false);
    expect(compositionOverlaysSoftwareCursor({}, 'linux')).toBe(false);
  });

  it('is true inside tmux sessions', () => {
    expect(
      compositionOverlaysSoftwareCursor(
        { TMUX: '/tmp/tmux-1000/default,4242,0' },
        'darwin',
      ),
    ).toBe(true);
    expect(
      compositionOverlaysSoftwareCursor(
        { TMUX: '/tmp/tmux-1000/default,4242,0' },
        'linux',
      ),
    ).toBe(true);
  });

  it('is false inside tmux when synchronized output is forced on', () => {
    // 【補足】同期出力を有効にする 2 つの環境変数のどちらでも false（ブロックカーソルに戻す）になる。
    expect(
      compositionOverlaysSoftwareCursor(
        {
          TMUX: '/tmp/tmux-1000/default,4242,0',
          QWEN_CODE_SYNCHRONIZED_OUTPUT: '1',
        },
        'darwin',
      ),
    ).toBe(false);
    expect(
      compositionOverlaysSoftwareCursor(
        {
          TMUX: '/tmp/tmux-1000/default,4242,0',
          QWEN_CODE_FORCE_SYNCHRONIZED_OUTPUT: '1',
        },
        'darwin',
      ),
    ).toBe(false);
  });
});

describe('getSoftwareCursorBackground terminal-derived default', () => {
  // 【補足】引数なしで呼んだ場合、テーマではなく「検出されたターミナル背景の明暗」から
  // カーソル色を決めることを検証する。themeManager の private なキャッシュフィールドを
  // `as unknown as {...}` で型を無理やり変換して書き換え、検出結果を差し替えている
  // （Java でいえばリフレクションで private フィールドを書き換えるのに近い）。
  // beforeEach でキャッシュをクリアし、テスト間で状態が漏れないようにする。
  function setDetectedTerminal(value: 'dark' | 'light') {
    (
      themeManager as unknown as { cachedAutoDetection: 'dark' | 'light' }
    ).cachedAutoDetection = value;
  }

  beforeEach(() => {
    (
      themeManager as unknown as {
        cachedAutoDetection: unknown;
        terminalBackground: unknown;
      }
    ).cachedAutoDetection = undefined;
    (
      themeManager as unknown as { terminalBackground: unknown }
    ).terminalBackground = undefined;
  });

  it('uses a light cursor on a dark terminal', () => {
    setDetectedTerminal('dark');
    expect(getSoftwareCursorBackground()).toBe('#D4D4D4');
  });

  it('uses a dark cursor on a light terminal', () => {
    setDetectedTerminal('light');
    expect(getSoftwareCursorBackground()).toBe('#3A3A3A');
  });

  it('derives contrast from the terminal, not the active theme', () => {
    // The TUI never paints the theme background, so a light theme forced onto a
    // dark terminal must still yield a light cursor that stays visible on the
    // dark terminal.
    // 日本語
    // TUI はテーマの背景色を塗らない（ターミナルの背景がそのまま見える）ので、暗いターミナルで
    // 明るいテーマを強制していても、暗い背景上で見える明るいカーソルにしなければならない。
    themeManager.setActiveTheme('Qwen Light');
    setDetectedTerminal('dark');
    expect(getSoftwareCursorBackground()).toBe('#D4D4D4');
  });
});
