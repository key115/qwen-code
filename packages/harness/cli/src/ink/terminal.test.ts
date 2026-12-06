/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

import { Writable } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Diff } from './frame.js';
import { optimize } from './optimizer.js';
import type { Terminal } from './terminal.js';
import {
  CURSOR_HOME,
  cursorDown,
  cursorUp,
  ERASE_LINE,
} from './termio/csi.js';
import { LINK_END } from './termio/osc.js';
import { PhysicalTerminalModel } from './testing/physical-terminal-model.js';

// 【補足】このファイルの役割: terminal.ts の writeDiffToTerminal()（パッチの配列 Diff を 1 つの文字列にして
// stdout へ 1 回で書き込む、描画パイプラインの最終段）のテスト。
//   - 各フレームの前後に SGR リセット（ESC[0m）を付け、前の装飾が漏れないこと
//   - 同期出力（synchronized output、DEC 2026: BSU = ESC[?2026h 〜 ESU = ESC[?2026l で囲むと端末が
//     まとめて描画し、ちらつきを防ぐ）の対応端末では BSU/ESU で囲むこと
//   - eraseViewport（見える範囲のみ消去）と clearTerminal（画面と履歴を消去）の出力の違い
// 同期出力の対応可否は terminal.ts の読み込み時に TERM_PROGRAM などから決まるため、
// 各テストは環境変数を差し替えてから動的 import でモジュールを読み直す。

// 【補足】SGR リセットと、同期出力の開始（BSU）・終了（ESU）のシーケンス。
const SGR_RESET = '\x1b[0m';
const BSU = '\x1b[?2026h';
const ESU = '\x1b[?2026l';

// 【補足】typeof import('...').関数名 で、静的 import せずに関数の型だけを取り出す（動的 import と組み合わせるため）。
type WriteDiffToTerminal =
  typeof import('./terminal.js').writeDiffToTerminal;

// 【補足】stdout.write を vi.fn() にした Terminal。書き込み回数と内容を検査する用途。
function createTerminal() {
  const write = vi.fn();
  return {
    write,
    terminal: {
      stdout: { write } as unknown as Writable,
      stderr: { write: vi.fn() } as unknown as Writable,
    },
  };
}

// 【補足】stdout への出力だけを文字列として集める Terminal で Diff を書き出し、その文字列を返す。
// 第 3 引数 true（skipSyncMarkers）で BSU/ESU を付けず、消去などの本体だけを検査しやすくする。
function serialize(
  writeDiffToTerminal: WriteDiffToTerminal,
  diff: Diff,
): string {
  let output = '';
  const createSink = (capture: boolean) =>
    new Writable({
      write(chunk, _encoding, callback) {
        if (capture) output += chunk.toString();
        callback();
      },
    });
  const terminal: Terminal = {
    stdout: createSink(true),
    stderr: createSink(false),
  };

  writeDiffToTerminal(terminal, diff, true);
  return output;
}

describe('writeDiffToTerminal', () => {
  // 【補足】モジュールキャッシュと環境変数の差し替えを毎回リセットし、SYNC_OUTPUT_SUPPORTED の判定をやり直させる。
  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllEnvs();
  });

  // 【補足】macOS 標準ターミナル（同期出力非対応）では、BSU/ESU なしで前後を SGR リセットで挟んだ 1 回の write になる。
  it('seals every frame with hard SGR resets', async () => {
    vi.stubEnv('TERM_PROGRAM', 'Apple_Terminal');
    const { writeDiffToTerminal } = await import('./terminal.js');
    const { terminal, write } = createTerminal();
    const diff: Diff = [{ type: 'stdout', content: 'plain text' }];

    writeDiffToTerminal(terminal, diff);

    expect(write).toHaveBeenCalledExactlyOnceWith(
      `${SGR_RESET}plain text${SGR_RESET}`,
    );
  });

  // 【補足】パッチが空ならリセットだけの無駄な書き込みもしない。
  it('does not write reset-only frames when there are no patches', async () => {
    const { writeDiffToTerminal } = await import('./terminal.js');
    const { terminal, write } = createTerminal();

    writeDiffToTerminal(terminal, []);

    expect(write).not.toHaveBeenCalled();
  });

  // 【補足】iTerm2（同期出力対応）では、SGR リセットを BSU と ESU の内側に置くこと。
  it('keeps the SGR reset boundary inside synchronized output', async () => {
    vi.stubEnv('TERM_PROGRAM', 'iTerm.app');
    const { writeDiffToTerminal } = await import('./terminal.js');
    const { terminal, write } = createTerminal();
    const diff: Diff = [
      { type: 'styleStr', str: '\x1b[2m' },
      { type: 'stdout', content: 'dim text' },
    ];

    writeDiffToTerminal(terminal, diff);

    expect(write).toHaveBeenCalledExactlyOnceWith(
      `${BSU}${SGR_RESET}\x1b[2mdim text${SGR_RESET}${ESU}`,
    );
  });

  // 【補足】対応端末でも skipSyncMarkers=true なら BSU/ESU は付けないが、SGR リセットは残すこと。
  it('keeps frame resets when synchronized markers are disabled', async () => {
    vi.stubEnv('TERM_PROGRAM', 'iTerm.app');
    const { writeDiffToTerminal } = await import('./terminal.js');
    const { terminal, write } = createTerminal();
    const diff: Diff = [{ type: 'stdout', content: 'plain text' }];

    writeDiffToTerminal(terminal, diff, true);

    expect(write).toHaveBeenCalledExactlyOnceWith(
      `${SGR_RESET}plain text${SGR_RESET}`,
    );
  });

  // 【補足】第 4 引数 terminalRows=8 のとき、縦方向のカーソル移動は 7 行（画面の高さ − 1）までに制限される。
  // 端末の外へ移動しようとして位置の追跡がずれるのを防ぐ。
  it('clamps vertical cursor movement to the active viewport', async () => {
    const { writeDiffToTerminal } = await import('./terminal.js');
    const { terminal, write } = createTerminal();
    const diff: Diff = [
      { type: 'cursorMove', x: 0, y: 20 },
      { type: 'cursorMove', x: 0, y: -20 },
    ];

    writeDiffToTerminal(terminal, diff, true, 8);

    expect(write).toHaveBeenCalledExactlyOnceWith(
      `${SGR_RESET}${cursorDown(7)}${cursorUp(7)}${SGR_RESET}`,
    );
  });

  // 【補足】eraseViewport（rows: 4）は、画面消去（ESC[2J）・履歴消去（ESC[3J）を使わず、4 行を行単位で消去
  // （ERASE_LINE が 4 回 → split で 5 要素）し、最後にカーソルを左上へ戻すこと。リンクと装飾も事前に閉じる。
  it('serializes eraseViewport without clearing screen or scrollback', async () => {
    const { writeDiffToTerminal } = await import('./terminal.js');
    const output = serialize(writeDiffToTerminal, [
      { type: 'eraseViewport', rows: 4, reason: 'offscreen' },
    ]);

    expect(output).toContain(LINK_END);
    expect(output).toContain(SGR_RESET);
    expect(output).not.toContain('\x1b[2J');
    expect(output).not.toContain('\x1b[3J');
    expect(output.split(ERASE_LINE)).toHaveLength(5);
    expect(output.endsWith(CURSOR_HOME + SGR_RESET)).toBe(true);

    const terminal = new PhysicalTerminalModel(20, 4);
    terminal.write(output);
    expect(terminal.cursor).toEqual({ x: 0, y: 0 });
  });

  // 【補足】clearTerminal は従来どおり画面と履歴の両方を消す。
  it('retains destructive clear behavior for clearTerminal', async () => {
    const { writeDiffToTerminal } = await import('./terminal.js');
    const output = serialize(writeDiffToTerminal, [
      { type: 'clearTerminal', reason: 'clear' },
    ]);

    expect(output).toContain('\x1b[2J');
    expect(output).toContain('\x1b[3J');
    expect(output.endsWith(CURSOR_HOME + SGR_RESET)).toBe(true);
  });

  // 【補足】optimizer.ts の optimize()（隣接パッチの結合などの最適化）が、eraseViewport をまたいで
  // パッチの順序を入れ替えたり結合したりしないこと。消去の前後で描いた内容が入れ替わると画面が壊れる。
  it('does not reorder or merge patches across a viewport reset', async () => {
    const { writeDiffToTerminal } = await import('./terminal.js');
    const diff = optimize([
      { type: 'stdout', content: 'before' },
      { type: 'eraseViewport', rows: 3, reason: 'recovery' },
      { type: 'stdout', content: 'after' },
    ]);

    expect(diff.map((patch) => patch.type)).toEqual([
      'stdout',
      'eraseViewport',
      'stdout',
    ]);
    const output = serialize(writeDiffToTerminal, diff);
    expect(output.indexOf('before')).toBeLessThan(output.indexOf(ERASE_LINE));
    expect(output.indexOf(ERASE_LINE)).toBeLessThan(output.indexOf('after'));
  });
});
