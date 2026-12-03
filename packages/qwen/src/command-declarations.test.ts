/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Command } from '@commander-js/extra-typings';
import { createCommandDeclarations } from './command-declarations.js';

// 【補足】このファイルの役割: command-declarations.ts の createCommandDeclarations() のテスト。
// 新 CLI（packages/qwen）は、旧 0.28 にあったが未対応のサブコマンド（serve / channel）を
// 「未対応です、旧版を入れてください」と案内する代替コマンドとして登録する。スクリプトから
// これらを呼んだときに「不明なコマンド」で失敗するのではなく、理由と回避策が分かることを確認する。

// 【補足】各宣言の getTerminalCommands()（省略可能なメソッドなので ?.() で呼ぶ）が返す
// commander の Command を 1 つの配列に平坦化して返す。
function terminalCommands() {
  return createCommandDeclarations().flatMap(
    (declaration) => declaration.getTerminalCommands?.() ?? [],
  ) as Command[];
}

describe('createCommandDeclarations', () => {
  // 【補足】テスト中にコマンドが設定した process.exitCode と stderr のスパイを毎回元に戻す。
  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  // 【補足】代替コマンドは serve と channel の 2 つだけ（それ以外を誤って上書きしない）。
  it('declares only the serve and channel placeholders', () => {
    expect(terminalCommands().map((command) => command.name())).toEqual([
      'serve',
      'channel',
    ]);
  });

  // 【補足】オプションや余分な引数、--help を付けても、未対応である旨と旧版のインストール方法を
  // stderr に出して終了コード 1 になること。
  // exitOverride() は commander がエラー時に process.exit() せず例外を投げるようにする設定で、
  // テストランナーごと終了するのを防ぐ。{ from: 'user' } は argv の先頭（node・スクリプト名）を含まない指定。
  it.each([
    ['serve', ['--port', '8080', 'extra']],
    ['channel', ['start', 'telegram']],
    ['serve', ['--help']],
  ])(
    '`qwen %s %s` explains it is unsupported and exits 1',
    async (name, args) => {
      const stderr = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      const program = new Command('qwen').exitOverride();
      for (const command of terminalCommands()) program.addCommand(command);

      await program.parseAsync([name, ...args], { from: 'user' });

      expect(process.exitCode).toBe(1);
      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining(`\`qwen ${name}\` is not supported`),
      );
      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining('npm i -g @qwen-code/qwen-code@latest'),
      );
    },
  );
});
