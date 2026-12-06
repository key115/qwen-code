/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BEGIN_SYNCHRONIZED_UPDATE,
  END_SYNCHRONIZED_UPDATE,
  getSynchronizedOutputStatsSnapshot,
  installSynchronizedOutput,
  resetSynchronizedOutputStats,
  terminalSupportsSynchronizedOutput,
} from './synchronizedOutput.js';
import { installTerminalRedrawOptimizer } from './terminalRedrawOptimizer.js';

// 【補足】このファイルの役割: ./synchronizedOutput.ts のテスト。
// 「同期出力（Synchronized Output, DEC mode 2026）」は、端末に BSU（Begin Synchronized Update）と
// ESU（End Synchronized Update）のエスケープシーケンスで 1 フレーム分の書き込みを囲んで送ることで、
// 描画途中の状態が見えてちらつく（flicker）のを防ぐ仕組み。
// installSynchronizedOutput() は stdout.write を差し替え（モンキーパッチ）、同一の同期実行中に行われた
// 連続 write を 1 フレームとして BSU/ESU で囲み、マイクロタスク（Promise.resolve()）で閉じる。
// 本体は packages/cli/src/ui/startInteractiveUI.tsx から process.stdout に対して呼ばれる。
// ここでは実端末を使わず、write を vi.fn() のモックにして書き込まれた文字列を配列に記録して検証する。

const ESC = '\u001B[';
const ERASE_LINE = `${ESC}2K`;
const CURSOR_UP_ONE = `${ESC}1A`;
const CURSOR_DOWN_ONE = `${ESC}1B`;
const CURSOR_LEFT = `${ESC}G`;
// 【補足】上は ANSI エスケープシーケンス（CSI = ESC + '['）。2K=行消去、1A/1B=カーソル上下移動、G=行頭へ。

// 【補足】isTTY と write だけを持つ最小の偽 stdout を作る。`as NodeJS.WriteStream` は型アサーションで、
// 実際には足りないプロパティがあってもコンパイラに WriteStream として扱わせる（テスト用の手抜き）。
function createStdout(write: NodeJS.WriteStream['write']): NodeJS.WriteStream {
  return {
    isTTY: true,
    write,
  } as NodeJS.WriteStream;
}

// 【補足】環境変数から端末が同期出力に対応しているかを判定するテスト。
// - 対応が分かっている端末（WezTerm, Warp, ghostty, iTerm, kitty）は true、Apple Terminal 等は false。
// - tmux や SSH 経由では、途中の多重化/転送層がシーケンスを正しく扱える保証がないので false。
// - QWEN_CODE_SYNCHRONIZED_OUTPUT=0 / QWEN_CODE_DISABLE_SYNCHRONIZED_OUTPUT=1 で無効化でき、
//   DISABLE は FORCE より優先される。FORCE だけなら非対応端末でも強制的に有効化される。
// it.each はテーブル駆動テスト（JUnit の @ParameterizedTest に相当）。%j は引数を JSON で表示する。
describe('terminalSupportsSynchronizedOutput', () => {
  it.each([
    [{ TERM_PROGRAM: 'WezTerm' }, true],
    [{ TERM_PROGRAM: 'WarpTerminal' }, true],
    [{ TERM_PROGRAM: 'ghostty' }, true],
    [{ TERM_PROGRAM: 'iTerm.app' }, true],
    [{ TERM: 'xterm-kitty' }, true],
    [{ KITTY_WINDOW_ID: '1' }, true],
    [{ TERM_PROGRAM: 'Apple_Terminal' }, false],
    [{ TERM_PROGRAM: 'JetBrains-JediTerm' }, false],
    [{ TERM_PROGRAM: 'WezTerm', TMUX: '/tmp/tmux' }, false],
    [{ TERM_PROGRAM: 'WezTerm', SSH_TTY: '/dev/pts/1' }, false],
    [{ TERM_PROGRAM: 'WezTerm', SSH_CLIENT: '127.0.0.1 1 2' }, false],
    [{ TERM_PROGRAM: 'WezTerm', QWEN_CODE_SYNCHRONIZED_OUTPUT: '0' }, false],
    [
      {
        TERM_PROGRAM: 'WezTerm',
        QWEN_CODE_DISABLE_SYNCHRONIZED_OUTPUT: '1',
        QWEN_CODE_FORCE_SYNCHRONIZED_OUTPUT: '1',
      },
      false,
    ],
    [
      {
        TERM_PROGRAM: 'Apple_Terminal',
        QWEN_CODE_FORCE_SYNCHRONIZED_OUTPUT: '1',
      },
      true,
    ],
  ])('detects support for %j', (env, expected) => {
    expect(terminalSupportsSynchronizedOutput(env)).toBe(expected);
  });
});

describe('installSynchronizedOutput', () => {
  afterEach(() => {
    resetSynchronizedOutputStats();
  });

  // 【補足】TTY でない出力（パイプやファイル）には差し替えを行わず、write が元のままであることを確認。
  it('does not install for non-TTY stdout', () => {
    const write = vi.fn(() => true) as NodeJS.WriteStream['write'];
    const stdout = {
      isTTY: false,
      write,
    } as NodeJS.WriteStream;

    const restore = installSynchronizedOutput(stdout, {
      TERM_PROGRAM: 'WezTerm',
    });

    expect(stdout.write).toBe(write);
    restore();
  });

  // 【補足】同期的に続いた 2 回の write（文字列と Buffer）が 1 フレームにまとめられ、
  // BSU → 本文 → ESU の順に出力されること、統計カウンタが 1 ずつ増えること、
  // restore() で元の write に戻ることを確認。`await Promise.resolve()` でマイクロタスクを 1 つ進め、
  // フレームを閉じる処理（ESU の送出）を走らせている。
  it('wraps one synchronous write burst in balanced BSU and ESU markers', async () => {
    const writes: string[] = [];
    const write = vi.fn((chunk: string | Uint8Array) => {
      writes.push(typeof chunk === 'string' ? chunk : chunk.toString());
      return true;
    }) as NodeJS.WriteStream['write'];
    const stdout = createStdout(write);

    const restore = installSynchronizedOutput(stdout, {
      TERM_PROGRAM: 'WezTerm',
    });

    stdout.write('frame-a');
    stdout.write(Buffer.from('frame-b'));
    await Promise.resolve();

    expect(writes).toEqual([
      BEGIN_SYNCHRONIZED_UPDATE,
      'frame-a',
      'frame-b',
      END_SYNCHRONIZED_UPDATE,
    ]);
    expect(getSynchronizedOutputStatsSnapshot()).toEqual({
      synchronizedOutputFrameCount: 1,
      synchronizedOutputBeginCount: 1,
      synchronizedOutputEndCount: 1,
    });

    restore();
    expect(stdout.write).toBe(write);
  });

  // 【補足】ラップ後も元の write の戻り値（false = バッファが一杯、backpressure の合図）と
  // 完了コールバックがそのまま呼び出し元に伝わることを確認。これが壊れると呼び出し側のフロー制御が狂う。
  it('preserves write return values and callbacks', async () => {
    const callback = vi.fn();
    const write = vi.fn(
      (
        _chunk: string | Uint8Array,
        encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
      ) => {
        if (typeof encodingOrCallback === 'function') {
          encodingOrCallback();
        }
        return false;
      },
    ) as NodeJS.WriteStream['write'];
    const stdout = createStdout(write);

    const restore = installSynchronizedOutput(stdout, {
      TERM_PROGRAM: 'iTerm.app',
    });

    const result = stdout.write('payload', callback);
    await Promise.resolve();

    expect(result).toBe(false);
    expect(callback).toHaveBeenCalledTimes(1);
    restore();
  });

  // 【補足】再描画最適化（terminalRedrawOptimizer：行消去とカーソル上移動の繰り返しを短いシーケンスに
  // 書き換える）と同期出力を重ねて install しても、最適化後の文字列が BSU/ESU に囲まれて出力されること、
  // 逆順に restore すれば元の write に戻ることを確認。
  it('composes after terminal redraw optimization without losing erase optimization', async () => {
    const writes: string[] = [];
    const write = vi.fn((chunk: string | Uint8Array) => {
      writes.push(typeof chunk === 'string' ? chunk : chunk.toString());
      return true;
    }) as NodeJS.WriteStream['write'];
    const stdout = createStdout(write);
    // Pass an empty env so WSL detection does not skip the optimizer when
    // the test itself runs on WSL (#7897).
    // テスト自体が WSL 上で実行されたときに WSL 検出で最適化がスキップされないよう、空の env を渡す（#7897）。
    const restoreRedrawOptimizer = installTerminalRedrawOptimizer(stdout, {});
    const restoreSynchronizedOutput = installSynchronizedOutput(stdout, {
      TERM_PROGRAM: 'WezTerm',
    });

    stdout.write(
      `${ERASE_LINE}${CURSOR_UP_ONE}${ERASE_LINE}${CURSOR_UP_ONE}${ERASE_LINE}${CURSOR_LEFT}`,
    );
    await Promise.resolve();

    expect(writes).toEqual([
      BEGIN_SYNCHRONIZED_UPDATE,
      `${ESC}2A${ERASE_LINE}${CURSOR_DOWN_ONE}${ERASE_LINE}${CURSOR_DOWN_ONE}${ERASE_LINE}${ESC}2A${CURSOR_LEFT}`,
      END_SYNCHRONIZED_UPDATE,
    ]);

    restoreSynchronizedOutput();
    restoreRedrawOptimizer();
    expect(stdout.write).toBe(write);
  });

  // 【補足】マイクロタスクが回る前に restore() しても、開いたままのフレームに ESU を送って閉じることを確認。
  // 閉じ忘れると端末が描画を保留したままになり画面が更新されなくなる恐れがある。
  it('closes an open frame before restore', () => {
    const writes: string[] = [];
    const write = vi.fn((chunk: string | Uint8Array) => {
      writes.push(typeof chunk === 'string' ? chunk : chunk.toString());
      return true;
    }) as NodeJS.WriteStream['write'];
    const stdout = createStdout(write);
    const restore = installSynchronizedOutput(stdout, {
      TERM_PROGRAM: 'WezTerm',
    });

    stdout.write('payload');
    restore();

    expect(writes).toEqual([
      BEGIN_SYNCHRONIZED_UPDATE,
      'payload',
      END_SYNCHRONIZED_UPDATE,
    ]);
    expect(stdout.write).toBe(write);
  });
});
