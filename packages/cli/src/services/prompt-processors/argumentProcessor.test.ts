/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { DefaultArgumentProcessor } from './argumentProcessor.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import { describe, it, expect } from 'vitest';

// 【補足】このファイルの役割: ./argumentProcessor.ts の DefaultArgumentProcessor の単体テスト。
// このプロセッサは、プロンプト本文に {{args}} が無いカスタムコマンドで使われ、
// 引数があればユーザーの入力全文（invocation.raw）をプロンプト末尾に追記して、
// 引数の解釈を LLM 側に任せる。ここでは「引数あり → 追記」「引数なし → そのまま」の 2 分岐を確認する。
// createMockCommandContext（packages/cli/src/test-utils/mockCommandContext.ts）は、
// スラッシュコマンド実行時のコンテキスト（CommandContext）を最小限の値で組み立てるテスト用ヘルパー。

describe('Argument Processors', () => {
  describe('DefaultArgumentProcessor', () => {
    const processor = new DefaultArgumentProcessor();

    // 【補足】引数付きで呼ばれたとき、空行（\n\n）を挟んでコマンド全文（引用符も含む生の入力）が
    // 最後のテキストパートに追記されることを確認する。args ではなく raw を使う点がポイント。
    it('should append the full command if args are provided', async () => {
      const prompt = [{ text: 'Parse the command.' }];
      const context = createMockCommandContext({
        invocation: {
          raw: '/mycommand arg1 "arg two"',
          name: 'mycommand',
          args: 'arg1 "arg two"',
        },
      });
      const result = await processor.process(prompt, context);
      expect(result).toEqual([
        { text: 'Parse the command.\n\n/mycommand arg1 "arg two"' },
      ]);
    });

    // 【補足】引数が空文字のときは何も追記しない。`/mycommand` だけを足しても LLM に意味のある情報が
    // 増えず、プロンプトを無駄に汚すだけなので、元のプロンプトがそのまま返ることを確認する。
    it('should NOT append the full command if no args are provided', async () => {
      const prompt = [{ text: 'Parse the command.' }];
      const context = createMockCommandContext({
        invocation: {
          raw: '/mycommand',
          name: 'mycommand',
          args: '',
        },
      });
      const result = await processor.process(prompt, context);
      expect(result).toEqual([{ text: 'Parse the command.' }]);
    });
  });
});
