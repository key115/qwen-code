/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: SyntheticOutputTool（syntheticOutput.ts）の単体テスト。
// このツールは `--json-schema` 指定時などに「構造化出力（structured output）」を受け取るための
// 合成ツール（モデルが最後に呼ぶ終端ツール）。利用者が渡した JSON Schema をそのままツールの
// パラメータスキーマにし、モデルにその形の引数で呼ばせることで、JSON 形式の最終結果を得る。
// ここでは、ツール名・スキーマの公開・引数バリデーション・execute の応答・常時ロードされることを検証する。

import { describe, it, expect } from 'vitest';
import { SyntheticOutputTool } from './syntheticOutput.js';
import { ToolNames } from './tool-names.js';

function makeTool(schema: Record<string, unknown>): SyntheticOutputTool {
  return new SyntheticOutputTool(schema);
}

describe('SyntheticOutputTool', () => {
  const objectSchema = {
    type: 'object',
    properties: {
      summary: { type: 'string' },
      score: { type: 'number' },
    },
    required: ['summary'],
    additionalProperties: false,
  };

  it('registers under the structured_output name', () => {
    expect(SyntheticOutputTool.Name).toBe(ToolNames.STRUCTURED_OUTPUT);
    expect(ToolNames.STRUCTURED_OUTPUT).toBe('structured_output');
  });

  it('surfaces the user schema as the tool parameter schema', () => {
    const tool = makeTool(objectSchema);
    expect(tool.schema.parametersJsonSchema).toBe(objectSchema);
  });

  it('accepts args that match the user schema', () => {
    const tool = makeTool(objectSchema);
    expect(tool.validateToolParams({ summary: 'ok', score: 1 })).toBeNull();
  });

  it('rejects args missing required fields', () => {
    const tool = makeTool(objectSchema);
    const result = tool.validateToolParams({ score: 1 });
    expect(result).not.toBeNull();
    expect(result).toMatch(/summary/);
  });

  it('rejects args with extra fields when additionalProperties is false', () => {
    const tool = makeTool(objectSchema);
    const result = tool.validateToolParams({
      summary: 'ok',
      unexpected: true,
    });
    expect(result).not.toBeNull();
  });

  // 【補足】コンストラクタ第 2 引数で独自バリデーターを渡すと、共通バリデーターの代わりにそれが使われ、
  // その戻り値（エラー文字列）で build() が例外を投げることを確認する。
  // スキーマ { type: 42 } は不正（共通側ならコンパイルできず素通り）なので、独自側が使われた証拠になる。
  it('validates with the given validator instead of the shared one', () => {
    const seen: unknown[] = [];
    const tool = new SyntheticOutputTool({ type: 42 }, (params) => {
      seen.push(params);
      return 'rejected by the call validator';
    });
    expect(() => tool.build({ anything: true })).toThrow(
      'rejected by the call validator',
    );
    expect(seen).toEqual([{ anything: true }]);
  });

  it('keeps the shared validation when no validator is given', () => {
    // The shared validator skips a schema it cannot compile; ordinary
    // --json-schema and MCP callers rely on that, so it is unchanged.
    //
    // 日本語
    // 共通バリデーターはコンパイルできないスキーマを検証せずに通す。通常の --json-schema 利用や
    // MCP 経由の呼び出し元はこの挙動に依存しているので、変えていないことを確認する。
    expect(() =>
      makeTool({ type: 42 }).build({ anything: true }),
    ).not.toThrow();
    expect(() => makeTool(objectSchema).build({ score: 1 })).toThrow(/summary/);
  });

  // 【補足】execute() はエラーなしで「受け付けた（accepted）・終了せよ（end）」とモデルに伝える文面を返す。
  // これによりモデルが構造化出力を返した後に余計な会話を続けないようにする。
  it('execute() returns success llmContent that tells the model to stop', async () => {
    const tool = makeTool(objectSchema);
    const invocation = tool.build({ summary: 'hello' });
    const result = await invocation.execute(new AbortController().signal);
    expect(result.error).toBeUndefined();
    expect(String(result.llmContent)).toMatch(/accepted/i);
    expect(String(result.llmContent)).toMatch(/end/i);
  });

  it('is always loaded (never hidden behind the deferred-tool bridge)', () => {
    // The synthetic terminal tool MUST be visible to the model from the
    // very first turn. If deferred-tool loading ever hid it,
    // the structured-output contract would silently break (the model
    // wouldn't know the tool exists, would emit plain text, and the run
    // would exit via the "Model produced plain text..." failure path).
    //
    // 日本語
    // この合成の終端ツールは、最初のターンからモデルに見えていなければならない（MUST）。
    // もし遅延ロード（deferred-tool: 必要時まで一覧に載せない仕組み）で隠されると、
    // 構造化出力の約束が黙って壊れる（モデルはツールの存在を知らずに普通のテキストを返し、
    // 実行は "Model produced plain text..." という失敗経路で終了してしまう）。
    const tool = makeTool(objectSchema);
    expect(tool.alwaysLoad).toBe(true);
    expect(tool.shouldDefer).toBe(false);
  });
});
