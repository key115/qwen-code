/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Verifies the OpenTUI auto-theme adaptation keeps the ink parity chain in
 * order — COLORFGBG → OSC 10/11 (renderer probe) → macOS appearance → dark
 * — plus Qwen Light/Dark pair selection and live `theme_mode` subscription.
 *
 * 日本語
 * OpenTUI の自動テーマ判定が、ink と同じ優先順位チェーン
 * COLORFGBG 環境変数 → OSC 10/11（レンダラーによる端末への問い合わせ）→ macOS の外観設定 → dark
 * を保っていることを検証する。あわせて Qwen Light/Dark の組からの選択と、
 * 実行中の `theme_mode` イベント購読（ライブ切り替え）も検証する。
 */

// 【補足】このファイルの役割: theme-auto.ts（端末の背景が明るいか暗いかを判定し、テーマ 'auto' のときに
// QwenLight / QwenDark を選ぶ処理）の単体テスト。OSC 10/11 は端末に前景色・背景色を問い合わせる
// エスケープシーケンスで、応答しない端末もあるためタイムアウトとフォールバックが重要になる。
// レンダラーは OpenTuiThemeModeHost / Emitter という最小インターフェースの偽物で差し替えている。

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ThemeMode } from '@opentui/core';
import {
  detectInitialThemeMode,
  resolveAutoTheme,
  resolveThemeMode,
  subscribeThemeMode,
  THEME_MODE_WAIT_MS,
  type OpenTuiThemeModeEmitter,
  type OpenTuiThemeModeHost,
} from './theme-auto.js';
import { QwenDark } from '../themes/qwen-dark.js';
import { QwenLight } from '../themes/qwen-light.js';
import { OSC11_TIMEOUT_MS } from '../themes/detect-terminal-theme.js';

describe('resolveThemeMode', () => {
  // 【補足】'light' 以外（null/undefined 含む）はすべて 'dark' 扱いになること。
  it('keeps light, defaults everything else to dark', () => {
    expect(resolveThemeMode('light')).toBe('light');
    expect(resolveThemeMode('dark')).toBe('dark');
    expect(resolveThemeMode(null)).toBe('dark');
    expect(resolveThemeMode(undefined)).toBe('dark');
  });
});

describe('resolveAutoTheme (ink ThemeManager auto parity)', () => {
  // 【補足】判定結果に応じて QwenLight / QwenDark のテーマオブジェクトそのものが返ること（未判定は dark）。
  it('selects the Qwen pair by detected brightness', () => {
    expect(resolveAutoTheme('light')).toBe(QwenLight);
    expect(resolveAutoTheme('dark')).toBe(QwenDark);
    expect(resolveAutoTheme(null)).toBe(QwenDark);
  });
});

describe('detectInitialThemeMode', () => {
  // 【補足】COLORFGBG は実行環境の端末によって設定されている場合があるので、
  // 各テストの前後で消してテスト同士・実行環境の影響を受けないようにする。
  beforeEach(() => {
    delete process.env['COLORFGBG'];
  });
  afterEach(() => {
    delete process.env['COLORFGBG'];
  });

  // 【補足】レンダラー（ホスト）の偽物。既定は「テーマ未判定・問い合わせても null」。
  // Partial<T> は全プロパティを省略可能にした型で、上書きしたい項目だけ渡せる。
  function makeHost(
    overrides: Partial<OpenTuiThemeModeHost> = {},
  ): OpenTuiThemeModeHost {
    return {
      themeMode: null,
      waitForThemeMode: vi.fn().mockResolvedValue(null),
      ...overrides,
    };
  }

  // 【補足】COLORFGBG が最優先。レンダラーが 'dark' と知っていても COLORFGBG の 'light' が勝ち、
  // 問い合わせ待ち（waitForThemeMode）自体も呼ばれないこと。
  it('prefers COLORFGBG over the renderer probe (ink chain order)', async () => {
    process.env['COLORFGBG'] = '15;15'; // light background index （背景色番号 15＝明るい背景）
    const wait = vi.fn();
    const host = makeHost({ themeMode: 'dark', waitForThemeMode: wait });
    await expect(detectInitialThemeMode(host)).resolves.toBe('light');
    expect(wait).not.toHaveBeenCalled();
  });

  // 【補足】レンダラーが既にテーマを把握していれば、待たずにそれを使う（起動を遅らせない）。
  it('uses the renderer mode when already known (no probe wait)', async () => {
    const wait = vi.fn();
    const host = makeHost({ themeMode: 'light', waitForThemeMode: wait });
    await expect(detectInitialThemeMode(host)).resolves.toBe('light');
    expect(wait).not.toHaveBeenCalled();
  });

  // 【補足】未判定ならレンダラーの OSC 10/11 応答を待つ。待ち時間は ink 側のタイムアウト定数と一致させる。
  it('waits for the renderer OSC 10/11 probe with the ink timeout', async () => {
    const host = makeHost({
      waitForThemeMode: vi.fn().mockResolvedValue('light'),
    });
    await expect(detectInitialThemeMode(host)).resolves.toBe('light');
    expect(host.waitForThemeMode).toHaveBeenCalledWith(THEME_MODE_WAIT_MS);
    // The wait window must track ink's probe timeout by construction.
    // 待ち時間は、定義の仕方からして ink の問い合わせタイムアウトと常に一致していなければならない。
    expect(THEME_MODE_WAIT_MS).toBe(OSC11_TIMEOUT_MS);
  });

  // 【補足】問い合わせに応答がない（null）とき、COLORFGBG の値でフォールバックすること。
  it('falls back to COLORFGBG when the probe has no answer', async () => {
    process.env['COLORFGBG'] = '15;0'; // dark background index （背景色番号 0＝暗い背景）
    await expect(detectInitialThemeMode(makeHost())).resolves.toBe('dark');
  });

  // 【補足】問い合わせが例外（TTY でない等）で失敗しても、起動を落とさずフォールバックすること。
  // 結果は実行 OS に依存するので 'dark' か 'light' のどちらかであることだけを確認する。
  it('degrades to the non-OSC fallbacks when the probe rejects', async () => {
    const host = makeHost({
      waitForThemeMode: vi.fn().mockRejectedValue(new Error('no tty')),
    });
    // macOS appearance (on darwin) or the dark default — never throws.
    // macOS（darwin）なら外観設定、それ以外は既定の dark になる。決して例外は投げない。
    await expect(detectInitialThemeMode(host)).resolves.toMatch(
      /^(dark|light)$/,
    );
  });

  // 【補足】レンダラーが無い（undefined/null）場合も同期的なフォールバックで判定できること。
  it('uses the sync fallbacks without a renderer', async () => {
    process.env['COLORFGBG'] = '15;0';
    await expect(detectInitialThemeMode()).resolves.toBe('dark');
    await expect(detectInitialThemeMode(null)).resolves.toBe('dark');
  });
});

describe('subscribeThemeMode', () => {
  // 【補足】イベント発行元（emitter）の偽物。on で登録されたリスナーを保持し、emitted() で
  // テストから 'theme_mode' イベントを擬似的に発火できる。on/off はスパイで呼び出し引数を記録する。
  // 戻り値型の `A & {...}` は交差型（intersection type）で、両方のメンバーを併せ持つ型を表す。
  function makeEmitter(): OpenTuiThemeModeEmitter & {
    emitted: (mode: ThemeMode) => void;
    onSpy: ReturnType<typeof vi.fn>;
    offSpy: ReturnType<typeof vi.fn>;
  } {
    let listener: ((mode: ThemeMode) => void) | undefined;
    const onSpy = vi.fn(
      (_event: 'theme_mode', cb: (mode: ThemeMode) => void) => {
        listener = cb;
      },
    );
    const offSpy = vi.fn(() => {
      listener = undefined;
    });
    return {
      on: onSpy,
      off: offSpy,
      onSpy,
      offSpy,
      emitted: (mode: ThemeMode) => listener?.(mode),
    };
  }

  // 【補足】端末のテーマが実行中に変わったときのイベントがコールバックへ転送されること、
  // 購読解除（unsubscribe）では on に渡したのと同じ関数で off が呼ばれ、以後は転送されないことを確認する。
  // 同じ関数で off しないとリスナーが外れずメモリリークや二重反応の原因になる。
  it('forwards live theme_mode events until unsubscribed', () => {
    const emitter = makeEmitter();
    const seen: ThemeMode[] = [];
    const unsubscribe = subscribeThemeMode(emitter, (mode) => seen.push(mode));
    expect(emitter.onSpy).toHaveBeenCalledWith(
      'theme_mode',
      expect.any(Function),
    );

    emitter.emitted('light');
    emitter.emitted('dark');
    expect(seen).toEqual(['light', 'dark']);

    unsubscribe();
    expect(emitter.offSpy).toHaveBeenCalledWith(
      'theme_mode',
      emitter.onSpy.mock.calls[0]![1],
    );
    emitter.emitted('light');
    expect(seen).toEqual(['light', 'dark']);
  });
});
