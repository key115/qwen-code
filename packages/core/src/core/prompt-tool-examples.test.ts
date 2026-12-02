/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { EditTool, type EditToolParams } from '../tools/edit.js';
import { GlobTool, type GlobToolParams } from '../tools/glob.js';
import { ReadFileTool, type ReadFileToolParams } from '../tools/read-file.js';
import { ToolNames } from '../tools/tool-names.js';
import {
  WriteFileTool,
  type WriteFileToolParams,
} from '../tools/write-file.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { getCoreSystemPrompt } from './prompts.js';

// 【補足】このファイルの役割: ./prompts.ts の getCoreSystemPrompt() が生成するシステムプロンプト中の
// 「# Examples (Illustrating Tone ...)」節に含まれるツール呼び出し例が、現在の各ツールのパラメーター
// スキーマに対して妥当であることを検証する。ツールの引数名などを変えたのにプロンプト内の例を
// 更新し忘れると、モデルが誤った呼び出しを真似てしまうため、その退行を検出するのが目的。
// ツール呼び出しの書式は 2 種類（qwen-coder の XML 風 / qwen-vl の JSON）あり、
// 環境変数 QWEN_CODE_TOOL_CALL_STYLE で切り替える。

// 【補足】プロンプトから抽出した 1 件のツール呼び出し例（ツール名と引数）。
interface ExampleToolCall {
  name: string;
  arguments: Record<string, unknown>;
}

// 【補足】指定書式でシステムプロンプトを生成し、最後の Examples 節以降だけを切り出して返す。
// vi.stubEnv で設定した環境変数は afterEach の vi.unstubAllEnvs() で元に戻す。
function examplesFor(style: 'qwen-coder' | 'qwen-vl'): string {
  vi.stubEnv('QWEN_CODE_TOOL_CALL_STYLE', style);
  const prompt = getCoreSystemPrompt();
  return prompt.slice(prompt.lastIndexOf('# Examples (Illustrating Tone'));
}

// 【補足】qwen-coder 書式ではパラメーター値が文字列で埋め込まれるので、true/false/整数を元の型に戻す。
function parseValue(value: string): string | number | boolean {
  const trimmed = value.trim();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  return trimmed;
}

// 【補足】qwen-coder 書式（`<tool_call><function=名前><parameter=引数>値</parameter></function></tool_call>`）
// を正規表現で解析する。matchAll はグローバル正規表現の全マッチを列挙するイテレータを返し、
// `match[2]!` の `!` は「undefined ではない」と型チェッカーに伝える非 null アサーション。
function parseCoderCalls(prompt: string): ExampleToolCall[] {
  return Array.from(
    prompt.matchAll(
      /<tool_call>\s*<function=([^>]+)>\s*([\s\S]*?)<\/function>\s*<\/tool_call>/g,
    ),
    (match) => {
      const args: Record<string, unknown> = {};
      for (const param of match[2]!.matchAll(
        /<parameter=([^>]+)>\s*([\s\S]*?)\s*<\/parameter>/g,
      )) {
        args[param[1]!] = parseValue(param[2]!);
      }
      return { name: match[1]!, arguments: args };
    },
  );
}

// 【補足】qwen-vl 書式（`<tool_call>{"name": ..., "arguments": {...}}</tool_call>`）を JSON として解析する。
function parseVlCalls(prompt: string): ExampleToolCall[] {
  return Array.from(
    prompt.matchAll(/<tool_call>\s*(\{[\s\S]*?\})\s*<\/tool_call>/g),
    (match) => JSON.parse(match[1]!) as ExampleToolCall,
  );
}

describe('prompt tool call examples', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // 【補足】手順: (1) 書式ごとに例を抽出、(2) 検証対象の 4 ツール（glob / read_file / edit / write_file）
  // の呼び出しだけを残す、(3) 4 ツールすべての例が存在することを確認、(4) 各例の引数を本物のツールの
  // validateToolParams() に通し、エラー（文字列）ではなく null（妥当）が返ることを確認する。
  // expect の第 2 引数は失敗時に表示される補足メッセージ。
  it.each([
    ['qwen-coder', parseCoderCalls],
    ['qwen-vl', parseVlCalls],
  ] as const)(
    'keeps %s examples valid against current tool schemas',
    (style, parse) => {
      const config = makeFakeConfig();
      const validators: Record<
        string,
        (args: Record<string, unknown>) => string | null
      > = {
        [ToolNames.GLOB]: (args) =>
          new GlobTool(config).validateToolParams(
            args as unknown as GlobToolParams,
          ),
        [ToolNames.READ_FILE]: (args) =>
          new ReadFileTool(config).validateToolParams(
            args as unknown as ReadFileToolParams,
          ),
        [ToolNames.EDIT]: (args) =>
          new EditTool(config).validateToolParams(
            args as unknown as EditToolParams,
          ),
        [ToolNames.WRITE_FILE]: (args) =>
          new WriteFileTool(config).validateToolParams(
            args as unknown as WriteFileToolParams,
          ),
      };
      const calls = parse(examplesFor(style)).filter(
        (call) => validators[call.name],
      );

      expect(new Set(calls.map((call) => call.name))).toEqual(
        new Set(Object.keys(validators)),
      );
      for (const call of calls) {
        expect(
          validators[call.name]!(call.arguments),
          `${call.name} example arguments: ${JSON.stringify(call.arguments)}`,
        ).toBeNull();
      }
    },
  );
});
