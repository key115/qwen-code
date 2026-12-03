/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./agent-process.ts の純粋寄りなユーティリティの単体テスト。
// - readJsonLines: 子プロセス（claude / codex CLI）の stdout を改行区切り JSON として 1 行ずつ取り出す処理。
// - scrubAgentEnv: 子プロセスへ渡す環境変数から、親の Claude Code セッション由来のマーカー等を取り除く処理。
// 本物のプロセスは起動せず、PassThrough（書いたものがそのまま読める Node のストリーム）で stdout を模擬する。

import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  LineTooLongError,
  readJsonLines,
  scrubAgentEnv,
} from './agent-process.js';

// 【補足】readJsonLines のテスト群。チャンク境界と行境界がずれても正しく行に組み立てられるか、
// 行長上限を超えたときに失敗しつつ子プロセスの書き込みを詰まらせないか、を確認する。
describe('readJsonLines', () => {
  // 【補足】1 行がチャンクをまたぐ（'{"b"' + ':2}'）ケース、空行・空白だけの行が捨てられるケース、
  // 末尾に改行の無い最終行（'{"c":3}'）が end 時に拾われるケース、をまとめて検証する。
  // readJsonLines は Promise を返し、ストリーム終端で resolve するので `await done` で完了を待つ。
  it('splits chunks into lines, including a final unterminated one', async () => {
    const stream = new PassThrough();
    const lines: string[] = [];
    const done = readJsonLines(stream, (line) => lines.push(line));
    stream.write('{"a":1}\n{"b"');
    stream.write(':2}\n\n  \n');
    stream.end('{"c":3}');
    await done;
    expect(lines).toEqual(['{"a":1}', '{"b":2}', '{"c":3}']);
  });

  // 【補足】第 3 引数で上限を 10 バイトにし、改行の無い 50 バイトを書いて上限超過を起こす。
  // 期待: Promise が LineTooLongError で reject され、超過前の 'short' 行だけが渡されている。
  // さらに上限超過後も stream.write が true（バッファに余裕あり＝書き込み側がブロックされない）を返すことで、
  // 実装が読み捨て（resume）を続けていることを確認する。これが無いと子プロセスがパイプ満杯で固まる。
  it('rejects a line over the cap and keeps draining', async () => {
    const stream = new PassThrough();
    const lines: string[] = [];
    const done = readJsonLines(stream, (line) => lines.push(line), 10);
    stream.write('short\n');
    stream.write('x'.repeat(50));
    await expect(done).rejects.toBeInstanceOf(LineTooLongError);
    expect(lines).toEqual(['short']);
    // The writer is not blocked once the reader gave up.
    // 読み取り側が諦めた後も、書き込み側はブロックされない。
    expect(stream.write('more\n')).toBe(true);
  });
});

// 【補足】scrubAgentEnv のテスト。デーモンが Claude Code 内から起動された場合でも、子の claude が
// 「親セッションの中にいる」と誤認しないよう、実行時マーカーだけを除去することを確認する。
describe('scrubAgentEnv', () => {
  // 【補足】除去されるもの: CLAUDECODE、CLAUDECODE_* 接頭辞、CLAUDE_CODE_ENTRYPOINT / CLAUDE_CODE_SESSION_ID
  // などの実行時マーカー、ラン単位の QWEN_SESSION_SEND_TOKEN。
  // 残るもの: PATH などの通常変数と、ユーザー設定用の CLAUDE_CODE_GIT_BASH_PATH（CLAUDE_CODE_* 全体を消すわけではない）。
  // 第 2 引数 extra（EXTRA）は結果に追加される。
  it('drops Claude Code runtime markers and inherited send tokens only', () => {
    expect(
      scrubAgentEnv(
        {
          PATH: '/bin',
          CLAUDECODE: '1',
          CLAUDECODE_FOO: '1',
          CLAUDE_CODE_ENTRYPOINT: 'cli',
          CLAUDE_CODE_SESSION_ID: 's',
          CLAUDE_CODE_GIT_BASH_PATH: 'C:\\bash.exe',
          QWEN_SESSION_SEND_TOKEN: 'old',
        },
        { EXTRA: 'x' },
      ),
    ).toEqual({
      PATH: '/bin',
      CLAUDE_CODE_GIT_BASH_PATH: 'C:\\bash.exe',
      EXTRA: 'x',
    });
  });
});
