/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { TerminalRenderer } from './terminalRenderer.js';

// 【補足】このファイルの役割: TerminalRenderer の単体テスト。
// TerminalRenderer はヘッドレス（画面表示なし）の xterm（@xterm/headless）に生の端末出力
// （ANSI エスケープシーケンスを含む）を流し込み、「今、端末画面に見えている文字列」をスナップショットとして取り出す。
// 生ログをそのまま LLM に渡すと画面クリアやカーソル移動の制御文字が混ざって読めないため、描画後の画面に変換する。
// snapshot(maxLines) は「現在の画面」の前後の空行を削ってから末尾 maxLines 行に絞る、という仕様を各 it で確認する。
// 各テストの最後で dispose() して xterm インスタンスを解放している。

describe('TerminalRenderer', () => {
  it('renders basic terminal output', async () => {
    const renderer = new TerminalRenderer(20, 5);

    // 【補足】端末では改行は \r\n（行頭復帰 + 改行）。スナップショットでは \n に正規化され、
    // カーソル位置は 'world' の直後（x=5, y=1、0 始まり）になる。
    renderer.write('hello\r\nworld');
    const snapshot = await renderer.snapshot(5);
    renderer.dispose();

    expect(snapshot.screen).toBe('hello\nworld');
    expect(snapshot.cursor).toEqual({ x: 5, y: 1 });
  });

  it('renders clear-screen output as the final screen state', async () => {
    const renderer = new TerminalRenderer(20, 5);

    renderer.write('before');
    // 【補足】ESC[2J は画面全消去、ESC[H はカーソルを左上へ移動する ANSI シーケンス。
    // 生ログには 'before' も残るが、描画後の画面には 'after' だけが見えることを確認する。
    renderer.write('\u001b[2J\u001b[Hafter');
    const snapshot = await renderer.snapshot(5);
    renderer.dispose();

    expect(snapshot.screen).toBe('after');
  });

  it('limits rendered output after trimming surrounding empty screen rows', async () => {
    const renderer = new TerminalRenderer(20, 12);

    // 【補足】12 行の画面に 8 行書き、下の空行を削った後で末尾 3 行（F,G,H）だけに制限されることを確認する。
    renderer.write('A\r\nB\r\nC\r\nD\r\nE\r\nF\r\nG\r\nH');
    const snapshot = await renderer.snapshot(3);
    renderer.dispose();

    expect(snapshot.screen).toBe('F\nG\nH');
  });

  it('preserves blank lines inside the rendered output', async () => {
    const renderer = new TerminalRenderer(20, 8);

    // 【補足】前後の空行は削るが、内容の途中にある空行は残すことを確認する。
    renderer.write('A\r\nB\r\n\r\nC');
    const snapshot = await renderer.snapshot(3);
    renderer.dispose();

    expect(snapshot.screen).toBe('B\n\nC');
  });

  it('does not include scrollback lines when rendering the current screen', async () => {
    const renderer = new TerminalRenderer(20, 5);

    // 【補足】5 行の画面に 8 行出力すると 1〜4 はスクロールバック（画面外の履歴）に押し出される。
    // スナップショットは現在の画面（5〜8 と末尾の空行）だけを対象にし、履歴は含めない。
    renderer.write('1\r\n2\r\n3\r\n4\r\n5\r\n6\r\n7\r\n8\r\n');
    const snapshot = await renderer.snapshot(5);
    renderer.dispose();

    expect(snapshot.screen).toBe('5\n6\n7\n8');
  });

  it('preserves leading blank lines in the current screen', async () => {
    const renderer = new TerminalRenderer(20, 5);

    // 【補足】画面の先頭にある空行は（画面レイアウトの一部なので）削らずに残す。削るのは末尾側の空行のみ。
    renderer.write('\r\n\r\ncentered');
    const snapshot = await renderer.snapshot(5);
    renderer.dispose();

    expect(snapshot.screen).toBe('\n\ncentered');
  });
});
