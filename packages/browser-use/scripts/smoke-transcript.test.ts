/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  collectAssistantReport,
  collectSuccessfulNodeReplCalls,
  moduleDirectoryRegistrationRequested,
} from './smoke-transcript.js';

// 【補足】このファイルの役割: scripts/smoke-transcript.ts の各関数（`qwen --output-format json` が出力する
// イベント配列＝トランスクリプトの解析）を、手組みのイベントで検証する。
// これらの関数は scripts/smoke-qwen-saucedemo.ts の合否判定に使われるため、
// 解析を誤るとスモークテストが「偽の合格」「偽の不合格」を出してしまう。

// 【補足】テスト用イベントのファクトリ。toolUse は assistant 側のツール呼び出し（tool_use ブロック）、
// toolResult は user 側に返るツール結果（tool_result ブロック、id で呼び出しと対応付く）を作る。
const toolUse = (id: string, name: string, input: unknown) => ({
  type: 'assistant',
  message: { content: [{ type: 'tool_use', id, name, input }] },
});
const toolResult = (id: string, content: string, isError = false) => ({
  type: 'user',
  message: {
    content: [
      { type: 'tool_result', tool_use_id: id, is_error: isError, content },
    ],
  },
});

// 【補足】collectAssistantReport()（エージェントの最終報告テキストの収集）の検証。
describe('smoke transcript report', () => {
  // 【補足】詳細な報告の後に追加のツール呼び出しと短い最終応答（'Done'）が続いても、
  // 最終応答だけでなく前の報告テキストも含めて改行連結で残ることを確認する。
  // `result` イベントの result フィールドは集計対象外（重複して 'Done' が 2 回入らない）。
  it('retains the complete report before an extra tool call and short final response', () => {
    const report = 'Order completed. Total: $36.69';
    expect(
      collectAssistantReport([
        {
          type: 'assistant',
          message: { content: [{ type: 'text', text: report }] },
        },
        {
          type: 'assistant',
          message: { content: [{ type: 'tool_use', name: 'get_goal' }] },
        },
        {
          type: 'user',
          message: {
            content: [{ type: 'tool_result', content: 'No active goal' }],
          },
        },
        {
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'Done' }] },
        },
        { type: 'result', result: 'Done' },
      ]),
    ).toBe(`${report}\nDone`);
  });

  // 【補足】思考（thinking）ブロック、tool_use 内のコード、サブエージェント（parent_tool_use_id あり）の報告、
  // user メッセージ、message の無いイベント、null や文字列などの不正なイベントをすべて除外し、
  // メインエージェントの text ブロックだけを返すことを確認する。
  it('excludes reasoning, code, nested-agent reports, tool output, and malformed events', () => {
    expect(
      collectAssistantReport([
        {
          type: 'assistant',
          message: {
            content: [
              { type: 'thinking', thinking: 'private reasoning' },
              { type: 'tool_use', input: { code: 'printed text' } },
              { type: 'text', text: 'User report' },
            ],
          },
        },
        {
          type: 'assistant',
          parent_tool_use_id: 'child',
          message: { content: [{ type: 'text', text: 'Nested report' }] },
        },
        {
          type: 'user',
          message: { content: [{ type: 'text', text: 'User prompt' }] },
        },
        { type: 'assistant' },
        null,
        'invalid event',
      ]),
    ).toBe('User report');
  });
});

// 【補足】ツール呼び出しの抽出（collectSuccessfulNodeReplCalls / moduleDirectoryRegistrationRequested）の検証。
// MCP ツールは遅延読み込み（deferred）のため、モデルは直接呼ぶ場合と `tool_call` ブリッジ経由
// （input.name に本当のツール名、input.arguments に引数）で呼ぶ場合がある。両方を扱えることが要点。
describe('smoke transcript tool uses', () => {
  // 【補足】成功した mcp__node-repl__js 呼び出しだけを (code, output) で集めることを確認する:
  //   a: 直接呼び出し → 採用 / b: ブリッジ経由 → 採用 / c: is_error=true → 除外
  //   d: 別ツール（js_reset）→ 除外 / legacy: 廃止済みの旧ツール名 node_repl → 除外
  it('collects REPL cells invoked directly and through the deferred-tool bridge', () => {
    expect(
      collectSuccessfulNodeReplCalls([
        toolUse('a', 'mcp__node-repl__js', { code: 'direct' }),
        toolUse('b', 'tool_call', {
          name: 'mcp__node-repl__js',
          arguments: { code: 'bridged' },
        }),
        toolUse('c', 'tool_call', {
          name: 'mcp__node-repl__js',
          arguments: { code: 'failed' },
        }),
        toolUse('d', 'tool_call', {
          name: 'mcp__node-repl__js_reset',
          arguments: { code: 'other tool' },
        }),
        toolResult('a', 'out-a'),
        toolResult('b', 'out-b'),
        toolResult('c', 'out-c', true),
        toolResult('d', 'out-d'),
        toolUse('legacy', 'mcp__node-repl__node_repl', { code: 'retired' }),
        toolResult('legacy', 'old-output'),
      ]),
    ).toEqual([
      { code: 'direct', output: 'out-a' },
      { code: 'bridged', output: 'out-b' },
    ]);
  });

  // 【補足】node_repl_add_node_module_dir（モジュールディレクトリ登録）の呼び出しを、直接でもブリッジ経由でも
  // 検出し、通常の REPL セルや別ツールへのブリッジ呼び出しは検出しないことを確認する。
  // 登録した実行は「事前読み込み SDK が自前で依存を解決できるか」を検証できないため、スモーク側で不合格扱いにする。
  it.each([
    [
      'a direct call',
      toolUse('t', 'mcp__node-repl__node_repl_add_node_module_dir', {
        path: '/skill/runtime/node_modules',
      }),
      true,
    ],
    [
      'a call through the deferred-tool bridge',
      toolUse('t', 'tool_call', {
        name: 'mcp__node-repl__node_repl_add_node_module_dir',
        arguments: {},
      }),
      true,
    ],
    [
      'an ordinary REPL cell',
      toolUse('t', 'mcp__node-repl__js', { code: '1' }),
      false,
    ],
    [
      'a bridged call to another tool',
      toolUse('t', 'tool_call', { name: 'mcp__node-repl__js_reset' }),
      false,
    ],
  ])(
    'reports module-directory registration for %s',
    (_label, event, expected) => {
      expect(moduleDirectoryRegistrationRequested([event])).toBe(expected);
    },
  );
});
