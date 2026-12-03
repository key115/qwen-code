/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import * as core from '@qwen-code/core';
import type { ModelStreamMessage } from '@qwen-code/core';
import { analyzeContext, estimateString, roughEstimate } from './analyzeContext.js';

// 【補足】このファイルの役割: analyzeContext.ts のテスト。analyzeContext() は会話履歴を
// 「ユーザー発言 / アシスタント発言 / 思考（thinking）/ ツール結果 / スキル / 画像など」の分類ごとに
// トークン数を概算し、コンテキストウィンドウの使用状況表示（/context コマンド等。
// services/contextUsage/contextUsageCollector.ts から呼ばれる）に使われる。
// トークン数の概算は core の estimateTextTokens()（ASCII は 1 文字 0.25 トークン、非 ASCII は
// 1 文字 1 トークン程度）を共通で使う。
// テスト名の一部は中国語で書かれているため、各 it の直前に日本語で意味を補足する。

// 【補足】analyzeContext() は内部で normalizeMessagesForAPI() を呼び、履歴を
// 「実際にプロバイダーへ送る形式（ModelStreamMessage）」に変換してから集計する。
// ここではその変換結果をスパイで直接差し替え、任意の ModelStreamMessage を集計させる。

afterEach(() => vi.restoreAllMocks());

function analyzeModelMessages(messages: readonly ModelStreamMessage[]) {
  vi.spyOn(core, 'normalizeMessagesForAPI').mockReturnValue([...messages]);
  return analyzeContext([]);
}

describe('context token estimation', () => {
  it('weights non-ASCII text separately from ASCII text', () => {
    // 【補足】'abcd'（ASCII 4 文字 ≒ 1）+ '中文'（非 ASCII 2 文字 ≒ 2）= 3。
    // 日本語/中国語は英語より 1 文字あたりのトークン数が多いため、別の重みで数える。
    expect(estimateString('abcd中文')).toBe(3);
  });

  it('applies non-ASCII weighting to serialized context values', () => {
    // 【補足】roughEstimate は値を JSON 化してから数える。'{"text":"中文"}' は
    // ASCII 11 文字（≒2.75）+ 非 ASCII 2 文字（≒2）≒ 4.75 → 四捨五入で 5。
    expect(roughEstimate({ text: '中文' })).toBe(5);
  });

  it('scans non-ASCII text beyond 100,000 characters', () => {
    // 【補足】先頭 10 万文字だけを見て打ち切るような最適化をしていないこと（末尾の非 ASCII も数える）を確認。
    expect(estimateString(`${'a'.repeat(100_000)}中文`)).toBe(25_002);
  });

  it('从标准 toolCalls 与独立工具结果统计重复 Read，不重复累加分类', () => {
    // 【補足】テスト名の訳:「標準の toolCalls と独立したツール結果メッセージから重複 Read を集計し、
    // 分類への加算を二重に行わない」。同じファイル /workspace/a.ts を 2 回読んだ履歴を作り、
    // read_file の結果が 2 件、重複読み取りが count=2 と記録されることを確認する。
    const messages: ModelStreamMessage[] = [];
    for (let index = 0; index < 2; index++) {
      messages.push(
        {
          role: 'assistant',
          content: '',
          toolCalls: [{
            id: `read-${index}`,
            name: core.READ_FILE_TOOL_NAME,
            arguments: JSON.stringify({ file_path: '/workspace/a.ts' }),
          }],
        },
        { role: 'tool', toolCallId: `read-${index}`, content: 'abcd' },
      );
    }
    const stats = analyzeModelMessages(messages);
    expect(stats.toolResults.get(core.READ_FILE_TOOL_NAME)).toBe(2);
    expect(stats.duplicateFileReads.get('/workspace/a.ts')).toEqual({
      count: 2,
      tokens: 1,
    });
    expect(stats.total).toBe(stats.humanMessages + stats.assistantMessages);
    expect(Number.isFinite(stats.total)).toBe(true);
  });

  it('Skill 结果归属直接读取 arguments，图片工具结果按标准内容计数', () => {
    // 【補足】テスト名の訳:「Skill の結果の帰属先は arguments（引数 JSON）から直接読む。画像を含む
    // ツール結果は標準のコンテンツブロックとして数える」。スキル名 test-skill の結果
    // （テキスト 'abcd' ≒ 1 + 画像ブロック）のトークンが、スキル別とツール別の両方に計上される。
    const stats = analyzeModelMessages([
      {
        role: 'assistant',
        content: '',
        toolCalls: [{
          id: 'skill-1',
          name: core.SKILL_TOOL_NAME,
          arguments: JSON.stringify({ skill: 'test-skill' }),
        }],
      },
      {
        role: 'tool',
        toolCallId: 'skill-1',
        content: [
          { type: 'text', text: 'abcd' },
          { type: 'image', source: { type: 'url', url: 'https://example.test/a.png' } },
        ],
      },
    ]);
    const tokens = 1 + core.estimateRequestBlockTokens({
      type: 'image',
      source: { type: 'url', url: 'https://example.test/a.png' },
    });
    expect(stats.skillTokens.get('test-skill')).toBe(tokens);
    expect(stats.toolResults.get(core.SKILL_TOOL_NAME)).toBe(tokens);
  });

  it('损坏的工具参数仍计数但不虚构文件归属，孤立结果归 unknown', () => {
    // 【補足】テスト名の訳:「壊れたツール引数でも件数は数えるが、ファイルの帰属をでっち上げない。
    // 対応する呼び出しが無い（孤立した）結果は unknown に入れる」。
    // arguments が '{' のように JSON として壊れていても例外で集計全体が止まらないこと、
    // toolCallId 'orphan' のような呼び出し元不明の結果は 'unknown' に集計されることを確認する。
    const stats = analyzeModelMessages([
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'broken', name: core.READ_FILE_TOOL_NAME, arguments: '{' }],
      },
      { role: 'tool', toolCallId: 'broken', content: 'abcd' },
      { role: 'tool', toolCallId: 'orphan', content: 'abcd' },
    ]);
    expect(stats.toolRequests.get(core.READ_FILE_TOOL_NAME)).toBeGreaterThan(0);
    expect(stats.toolResults.get('unknown')).toBe(1);
    expect(stats.duplicateFileReads.size).toBe(0);
    expect(Number.isFinite(stats.total)).toBe(true);
  });

  it('标准思考块与用户图片分类不依赖旧 reasoning 或图片字段', () => {
    // 【補足】テスト名の訳:「標準の思考（thinking）ブロックとユーザー画像の分類は、旧形式の reasoning
    // フィールドや画像フィールドに依存しない」。thinking / redacted_thinking はそれぞれ 'abcd'≒1 で
    // 合計 thinkingTokens=2、ユーザーの画像は other に分類されることを確認する。
    const image: core.ModelImageBlock = {
      type: 'image',
      source: { type: 'base64', mediaType: 'image/png', data: 'aW1hZ2U=' },
    };
    const stats = analyzeModelMessages([
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'abcd', reasoning: { id: 'reason-1' } },
          { type: 'redacted_thinking', data: 'abcd' },
          { type: 'text', text: 'abcd' },
        ],
      },
      { role: 'user', content: [image, { type: 'text', text: 'abcd' }] },
    ]);
    expect(stats.thinkingTokens).toBe(2);
    expect(stats.humanMessages).toBe(1);
    expect(stats.assistantMessages).toBe(1);
    expect(stats.other).toBe(core.estimateRequestBlockTokens(image));
    expect(stats.total).toBe(4 + stats.other);
  });
});
