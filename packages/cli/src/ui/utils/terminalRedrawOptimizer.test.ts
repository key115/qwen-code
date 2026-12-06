/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getTerminalRedrawStatsSnapshot,
  installTerminalRedrawOptimizer,
  optimizeMultilineEraseLines,
  resetTerminalRedrawStats,
} from './terminalRedrawOptimizer.js';

// 【補足】このファイルの役割: ./terminalRedrawOptimizer.ts のテスト。
// UI ライブラリ Ink は再描画のたびに前フレームを「行消去 + カーソル 1 行上」の繰り返しで消すため、
// 高頻度のストリーミング描画でスクロールバックが揺れることがある。最適化器は
// 「まとめて N 行上へ → 行消去 + 1 行下 を繰り返す → 再び N 行上へ → 行頭へ」に書き換える。
// installTerminalRedrawOptimizer() は stdout.write を差し替えてこの変換を全出力に適用し、
// packages/cli/src/ui/startInteractiveUI.tsx から起動時に呼ばれる。
// WSL では互換性問題（#7634）のため既定で無効化され、環境変数 QWEN_CODE_LEGACY_ERASE_LINES で
// 強制オン/オフできる。テストでは env を引数で注入し、ホスト環境に結果が左右されないようにしている。

const ESC = '\u001B[';
const ERASE_LINE = `${ESC}2K`;
const CURSOR_UP_ONE = `${ESC}1A`;
const CURSOR_DOWN_ONE = `${ESC}1B`;
const CURSOR_LEFT = `${ESC}G`;
// 【補足】ANSI エスケープ: 2K=行消去、1A=1 行上、1B=1 行下、G=行頭、`${ESC}2A`=2 行上。

describe('optimizeMultilineEraseLines', () => {
  // 【補足】3 行分の消去（上移動 2 回）が「2 行上 → 消去/下 ×2 → 消去 → 2 行上 → 行頭」に変換されること。
  // 後続のテキスト（next frame）はそのまま残る。
  it('collapses repeated cursor-up movement without erasing below', () => {
    const input = `${ERASE_LINE}${CURSOR_UP_ONE}${ERASE_LINE}${CURSOR_UP_ONE}${ERASE_LINE}${CURSOR_LEFT}next frame`;

    expect(optimizeMultilineEraseLines(input)).toBe(
      `${ESC}2A${ERASE_LINE}${CURSOR_DOWN_ONE}${ERASE_LINE}${CURSOR_DOWN_ONE}${ERASE_LINE}${ESC}2A${CURSOR_LEFT}next frame`,
    );
  });

  // 【補足】上移動が 1 回以下（2 行・1 行の消去）は書き換えても得がないので変更しない。
  it('leaves two-line erase sequences unchanged', () => {
    const input = `${ERASE_LINE}${CURSOR_UP_ONE}${ERASE_LINE}${CURSOR_LEFT}next frame`;

    expect(optimizeMultilineEraseLines(input)).toBe(input);
  });

  it('leaves single-line erase sequences unchanged', () => {
    const input = `${ERASE_LINE}${CURSOR_LEFT}next frame`;

    expect(optimizeMultilineEraseLines(input)).toBe(input);
  });

  // 【補足】1 回の write に複数の消去シーケンスが含まれる場合、それぞれ独立に判定・変換されること。
  it('optimizes each multiline erase sequence in a chunk', () => {
    const first = `${ERASE_LINE}${CURSOR_UP_ONE}${ERASE_LINE}${CURSOR_LEFT}`;
    const second = `${ERASE_LINE}${CURSOR_UP_ONE}${ERASE_LINE}${CURSOR_UP_ONE}${ERASE_LINE}${CURSOR_LEFT}`;

    expect(optimizeMultilineEraseLines(`${first}a${second}b`)).toBe(
      `${first}a${ESC}2A${ERASE_LINE}${CURSOR_DOWN_ONE}${ERASE_LINE}${CURSOR_DOWN_ONE}${ERASE_LINE}${ESC}2A${CURSOR_LEFT}b`,
    );
  });

  // 【補足】「カーソル以下を全消去（ESC[J）」は使わない。古いフレームの行以外（下にある別出力）まで消すのを防ぐため。
  it('does not emit erase-down sequences', () => {
    const input = `${ERASE_LINE}${CURSOR_UP_ONE}${ERASE_LINE}${CURSOR_UP_ONE}${ERASE_LINE}${CURSOR_LEFT}`;

    expect(optimizeMultilineEraseLines(input)).not.toContain(`${ESC}J`);
  });
});

describe('installTerminalRedrawOptimizer', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    resetTerminalRedrawStats();
  });

  // 【補足】install 後の文字列 write が変換されて元の write に渡り、restore() で元の関数に戻ることを確認。
  it('optimizes string writes and restores the original writer', () => {
    const write = vi.fn(() => true);
    const stdout = { write } as unknown as NodeJS.WriteStream;
    // Explicit empty env: pins "no WSL markers / no flag -> installed" without
    // depending on the host environment. #7634
    // 明示的に空の env を渡す: ホスト環境に依存せず「WSL の目印なし・フラグなし → 有効化される」ことを固定する。#7634
    const restore = installTerminalRedrawOptimizer(stdout, {});
    const input = `${ERASE_LINE}${CURSOR_UP_ONE}${ERASE_LINE}${CURSOR_UP_ONE}${ERASE_LINE}${CURSOR_LEFT}`;

    stdout.write(input);

    expect(write).toHaveBeenCalledWith(
      `${ESC}2A${ERASE_LINE}${CURSOR_DOWN_ONE}${ERASE_LINE}${CURSOR_DOWN_ONE}${ERASE_LINE}${ESC}2A${CURSOR_LEFT}`,
      undefined,
      undefined,
    );

    restore();
    expect(stdout.write).toBe(write);
  });

  // 【補足】Buffer など文字列以外は変換対象外でそのまま渡ることを確認。
  it('passes non-string writes through unchanged', () => {
    const write = vi.fn(() => true);
    const stdout = { write } as unknown as NodeJS.WriteStream;
    installTerminalRedrawOptimizer(stdout, {});
    const input = Buffer.from('hello');

    stdout.write(input);

    expect(write).toHaveBeenCalledWith(input, undefined, undefined);
  });

  // 【補足】診断用の統計カウンタ（write 回数、送出バイト数、画面クリア回数、消去最適化回数）を検証。
  // バイト数は変換「後」の長さで数えられる。'\u001B[2J\u001B[3J\u001B[H' は画面全消去＋スクロールバック消去＋ホーム移動。
  it('tracks write, byte, clear, and erase optimization counters', () => {
    const write = vi.fn(() => true);
    const stdout = { write } as unknown as NodeJS.WriteStream;
    installTerminalRedrawOptimizer(stdout, {});

    stdout.write(
      `${ERASE_LINE}${CURSOR_UP_ONE}${ERASE_LINE}${CURSOR_UP_ONE}${ERASE_LINE}${CURSOR_LEFT}`,
    );
    stdout.write(Buffer.from('ok'));
    stdout.write('\u001B[2J\u001B[3J\u001B[H');

    expect(getTerminalRedrawStatsSnapshot()).toEqual({
      stdoutWriteCount: 3,
      stdoutBytes:
        Buffer.byteLength(
          `${ESC}2A${ERASE_LINE}${CURSOR_DOWN_ONE}${ERASE_LINE}${CURSOR_DOWN_ONE}${ERASE_LINE}${ESC}2A${CURSOR_LEFT}`,
        ) +
        Buffer.byteLength('ok') +
        Buffer.byteLength('\u001B[2J\u001B[3J\u001B[H'),
      clearTerminalCount: 1,
      eraseLinesOptimizedCount: 1,
    });
  });

  // 【補足】QWEN_CODE_LEGACY_ERASE_LINES=1 なら差し替え自体を行わない（端末互換のための逃げ道）。
  it('can be disabled for terminal compatibility fallback', () => {
    const env = { QWEN_CODE_LEGACY_ERASE_LINES: '1' };
    const write = vi.fn(() => true);
    const stdout = { write } as unknown as NodeJS.WriteStream;
    const restore = installTerminalRedrawOptimizer(stdout, env);

    expect(stdout.write).toBe(write);
    restore();
    expect(stdout.write).toBe(write);
  });

  it.each([
    ['WSL_DISTRO_NAME', 'Ubuntu'],
    ['WSL_INTEROP', '/run/WSL/123_interop'],
  ])('is skipped when %s is set (#7634)', (name, value) => {
    // 【補足】WSL の目印となる環境変数があれば既定で無効化されることを確認。
    const env = { [name]: value };
    const write = vi.fn(() => true);
    const stdout = { write } as unknown as NodeJS.WriteStream;
    const restore = installTerminalRedrawOptimizer(stdout, env);

    expect(stdout.write).toBe(write);
    restore();
    expect(stdout.write).toBe(write);
  });

  it('is NOT skipped for WT_SESSION alone (#7634)', () => {
    // WT_SESSION is set on the Windows side and is not propagated into WSL
    // shells without WSLENV, so it must not trigger the skip. Pins the
    // deliberate exclusion from the skip condition (per maintainer review).
    // WT_SESSION は Windows 側（Windows Terminal）で設定され、WSLENV がなければ WSL のシェルには
    // 引き継がれないので、これだけでスキップしてはならない。メンテナーのレビューに基づき、
    // スキップ条件から意図的に外していることを固定する。
    const env = { WT_SESSION: 'console-12345' };
    const write = vi.fn(() => true);
    const stdout = { write } as unknown as NodeJS.WriteStream;
    const restore = installTerminalRedrawOptimizer(stdout, env);

    expect(stdout.write).not.toBe(write);
    restore();
    expect(stdout.write).toBe(write);
  });

  it('reads process.env at call time by default (#7634)', () => {
    // Pins the production default-parameter seam: the sole caller omits the
    // env argument and the optimizer must honor the WSL marker from
    // process.env, not a hardcoded empty set. The flag is also stubbed so the
    // assertion depends only on the WSL marker, not on a host-set escape hatch.
    // The stubs are cleaned up in the describe-level afterEach.
    // 本番のデフォルト引数の継ぎ目（seam）を固定する: 唯一の呼び出し元は env 引数を省略するので、
    // 最適化器はハードコードされた空集合ではなく process.env の WSL の目印に従わなければならない。
    // フラグもスタブしておき、ホスト側で設定された逃げ道ではなく WSL の目印だけで結果が決まるようにする。
    // スタブは describe 単位の afterEach（vi.unstubAllEnvs）で後片付けされる。
    vi.stubEnv('WSL_DISTRO_NAME', 'Ubuntu');
    vi.stubEnv('QWEN_CODE_LEGACY_ERASE_LINES', '');
    const write = vi.fn(() => true);
    const stdout = { write } as unknown as NodeJS.WriteStream;
    const restore = installTerminalRedrawOptimizer(stdout);

    expect(stdout.write).toBe(write);
    restore();
  });

  it('treats a non-standard flag value as unset (platform default)', () => {
    // The tri-state flag: only '1' (force-off) and '0' (force-on) are
    // recognized; anything else falls through to the platform default, so with
    // a WSL marker present the optimizer is still skipped.
    // 3 状態のフラグ: '1'（強制オフ）と '0'（強制オン）だけを認識し、それ以外はプラットフォーム既定に
    // フォールバックする。そのため WSL の目印があれば最適化器は依然としてスキップされる。
    const env = {
      WSL_DISTRO_NAME: 'Ubuntu',
      QWEN_CODE_LEGACY_ERASE_LINES: 'garbage',
    };
    const write = vi.fn(() => true);
    const stdout = { write } as unknown as NodeJS.WriteStream;
    const restore = installTerminalRedrawOptimizer(stdout, env);

    expect(stdout.write).toBe(write);
    restore();
    expect(stdout.write).toBe(write);
  });

  // 【補足】WSL 上でも QWEN_CODE_LEGACY_ERASE_LINES=0 なら強制的に有効化されることを確認。
  it('can be force-enabled on WSL via QWEN_CODE_LEGACY_ERASE_LINES=0 (#7634)', () => {
    const env = {
      WSL_DISTRO_NAME: 'Ubuntu',
      QWEN_CODE_LEGACY_ERASE_LINES: '0',
    };
    const write = vi.fn(() => true);
    const stdout = { write } as unknown as NodeJS.WriteStream;
    const restore = installTerminalRedrawOptimizer(stdout, env);

    // Three-line erase-up sequence triggers the optimizer's batching.
    // 3 行分の上方向消去シーケンスで最適化器のまとめ処理が発動する。
    const input = `${ERASE_LINE}${CURSOR_UP_ONE}${ERASE_LINE}${CURSOR_UP_ONE}${ERASE_LINE}${CURSOR_LEFT}`;
    stdout.write(input);
    expect(write).toHaveBeenCalledWith(
      `${ESC}2A${ERASE_LINE}${CURSOR_DOWN_ONE}${ERASE_LINE}${CURSOR_DOWN_ONE}${ERASE_LINE}${ESC}2A${CURSOR_LEFT}`,
      undefined,
      undefined,
    );
    restore();
  });
});
