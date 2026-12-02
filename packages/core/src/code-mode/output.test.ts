/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: コードモードの出力の「上限処理」と「失敗時の途中出力の回収」を検証する。
// 対象は ./output.ts の boundCodeModeOutput()（先頭と末尾を残して中央を省略）、
// ./host-client.ts の executeCodeMode() が失敗時に投げる CodeModeExecutionError（途中までの出力を保持）、
// packages/core/src/tools/exec.ts の ExecTool がモデルへ返す llmContent / returnDisplay / error。
import { describe, expect, it } from 'vitest';
import { boundCodeModeOutput, EXEC_MAX_OUTPUT_CHARS } from './output.js';
import { executeCodeMode, CodeModeExecutionError } from './host-client.js';
import { ExecTool } from '../tools/exec.js';
import { runWithToolCallRuntime } from './tool-call-runtime.js';
import { ToolRegistry } from '../tools/tool-registry.js';
import { makeFakeConfig } from '../test-utils/config.js';

// 【補足】ツールを束縛しない空の計画と、入れ子呼び出しが来たら必ず失敗する dispatch。
const plan = { bindings: [], collisions: [] };
const runtime = {
  parentCallId: 'exec-test',
  dispatch: async () => {
    throw new Error('nested failure');
  },
};

// 【補足】ExecTool を通常のツールと同じ手順（build → execute）で実行するヘルパー。
// runWithToolCallRuntime()（./tool-call-runtime.ts）は AsyncLocalStorage（async/await をまたいで値を引き継ぐ
// スレッドローカル的な仕組み）に「現在のツール呼び出しランタイム」を設定した状態で関数を実行する。
// ここでは入れ子呼び出しが必ず失敗する runtime を設定している。
async function exec(source: string) {
  const config = makeFakeConfig();
  const registry = new ToolRegistry(config);
  config.getToolRegistry = () => registry;
  return runWithToolCallRuntime(runtime, () =>
    new ExecTool(config)
      .build({ source })
      .execute(new AbortController().signal),
  );
}

describe('CodeMode output recovery', () => {
  // 【補足】スクリプトが throw しても、それまでの text 出力と画像が CodeModeExecutionError.result に残ること。
  // 例外が出ない場合に備えて 'expected rejection' を投げ、catch 側の検証で必ず失敗させる書き方になっている。
  it('keeps prior text and media with a script failure', async () => {
    try {
      await executeCodeMode(
        "text('COMPLETED'); image('data:image/png;base64,QUJD'); throw new Error('LATER');",
        plan,
        runtime,
        new AbortController().signal,
      );
      throw new Error('expected rejection');
    } catch (error) {
      expect(error).toBeInstanceOf(CodeModeExecutionError);
      const failure = error as CodeModeExecutionError;
      expect(failure.result.output).toBe('COMPLETED');
      expect(failure.result.content).toEqual([
        { type: 'image', mimeType: 'image/png', data: 'QUJD' },
      ]);
      expect(failure.message).toContain('LATER');
    }
  });

  // 【補足】入れ子ツールの失敗が未処理のまま exec を失敗させた場合も、直前の text 出力が保持され、
  // エラーメッセージに入れ子の失敗理由が含まれること。
  it('keeps prior text when a nested tool rejects', async () => {
    await expect(
      executeCodeMode(
        "text('DONE'); await tools.fail({});",
        {
          bindings: [
            {
              name: 'fail',
              jsName: 'fail',
              description: '',
              parametersJsonSchema: {},
              deferred: false,
            },
          ],
          collisions: [],
        },
        runtime,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({
      result: { output: 'DONE' },
      message: expect.stringContaining('nested failure'),
    });
  });

  // 【補足】11 万文字の出力は EXEC_MAX_OUTPUT_CHARS（32,000）以内に切り詰められ、先頭（BEGIN）と末尾（END）、
  // 省略マーカーが残ること。ファイルへの退避（persistedOutputFiles）は行わず、すべてインラインで返す。
  // 失敗時は error.message がモデルへのテキストと同一で、'Script error:' と元のエラーを含む。
  it.each([false, true])(
    'bounds complete model output inline (failure %s)',
    async (failed) => {
      const result = await exec(
        `text('BEGIN' + 'x'.repeat(110000) + 'END'); ${failed ? "throw new Error('LATER_ERROR');" : ''}`,
      );
      expect(result.persistedOutputFiles).toEqual([]);
      const text = (result.llmContent as Array<{ text: string }>)[0].text;
      expect(text.length).toBeLessThanOrEqual(EXEC_MAX_OUTPUT_CHARS);
      expect(text).toContain('BEGIN');
      expect(text).toContain('END');
      expect(text).toContain('code mode output truncated');
      if (failed) {
        expect(result.error?.message).toBe(text);
        expect(text).toContain('Script error:');
        expect(text).toContain('LATER_ERROR');
      } else expect(result.error).toBeUndefined();
      expect(text).not.toMatch(/persisted|saved to|\.output/);
    },
  );

  // 【補足】巨大なエラーメッセージも同じ上限に収まり、前の出力（BEFORE）とエラーの末尾（LAST）が残る。
  // 巨大な return 値はモデルに返されず、text() の出力だけが表示される。
  it('bounds large error and return values with the same output budget', async () => {
    const error = await exec(
      "text('BEFORE'); throw new Error('FIRST' + 'e'.repeat(100000) + 'LAST');",
    );
    expect(error.error?.message.length).toBeLessThanOrEqual(
      EXEC_MAX_OUTPUT_CHARS,
    );
    expect(error.error?.message).toContain('BEFORE');
    expect(error.error?.message).toContain('LAST');
    const value = await exec("text('BEFORE'); return 'v'.repeat(100000);");
    expect(value.returnDisplay).toBe('BEFORE');
    expect((value.llmContent as Array<{ text: string }>)[0].text).toBe(
      'BEFORE',
    );
  });

  // 【補足】最後の式の値（暗黙の戻り値）や「成功しました」のような定型文は出力されず、空文字になる。
  // モデルに出力を見せたい場合は text() を明示的に呼ぶ必要がある、という exec の仕様の確認。
  it('does not expose implicit return values or success text', async () => {
    const result = await exec("'hidden return value'");
    expect(result.returnDisplay).toBe('');
    expect((result.llmContent as Array<{ text: string }>)[0].text).toBe('');
    expect(result.error).toBeUndefined();
  });

  // 【補足】上限が省略マーカーの長さ前後の小さな値（1〜39）でも、結果が上限を超えないこと（境界値テスト）。
  it('respects small budgets at the marker boundary', () => {
    for (let size = 1; size < 40; size++)
      expect(
        boundCodeModeOutput('x'.repeat(100), size).length,
      ).toBeLessThanOrEqual(size);
  });
});
