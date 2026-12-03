/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { captureManagedContext } from './managed-context-snapshot.js';
import type { LlmPreparedRequest } from '../core/llm-chat.js';

// 【補足】このファイルの役割: managed-context-snapshot.ts の captureManagedContext() の単体テスト。
// LLM へ送る直前のリクエストから「どのカテゴリがコンテキストウィンドウを何トークン使ったか」の
// 内訳スナップショットを作る処理について、次を検証する:
// - 不正なコンテキスト長は「不明（null）」として記録されること
// - カテゴリ別の内訳が正しく振り分けられ、本文（秘密情報になりうるテキストや画像）を保持しないこと
// 本番では packages/cli/src/serve/hosted-harness-model.ts から診断目的で呼ばれる。

describe('committed prepared context snapshot', () => {
  // 【補足】it.each はパラメータ化テスト（JUnit の @ParameterizedTest 相当）。%s に各値が埋め込まれる。
  // 未指定・0・負数・小数・安全な整数の範囲外・NaN・Infinity のいずれでも、
  // コンテキスト長と自動圧縮の閾値（thresholds）が null になる（誤った閾値計算をしない）ことを確認する。
  it.each([undefined, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity])(
    'records an invalid context window as unknown (%s)',
    (contextWindowSize) => {
      const context = captureManagedContext({
        prepared: {
          request: { model: 'main', contents: [], config: {} },
          history: [],
          completedToolCallIds: [],
          routeSelector: 'main',
          providerPin: 'a'.repeat(64),
          promptTokensForClamp: 0,
        },
        turnId: 'turn',
        contextWindowSize,
        mcpToolNames: new Set(),
        origins: [],
      });
      expect(context.contextWindowSize).toBeNull();
      expect(context.thresholds).toBeNull();
    },
  );

  // 【補足】実際のリクエスト内容に基づいてカテゴリ別に帰属させることの検証:
  // - systemInstruction 内に実在する origins（QWEN.md・メモリ・スキル）だけが内訳に入り、
  //   リクエストに存在しない 'not-in-request' は details に現れない
  // - ツール宣言は mcpToolNames に含まれるものが mcpTools、それ以外が builtinTools に振り分けられる
  // - 結果の JSON に本文（'private' や画像の base64）が含まれず、8KB 未満に収まる（漏洩・肥大化の防止）
  // - 入力の prepared を書き換えない（parts 配列が同一参照のまま）
  it('attributes actual request declarations and trusted injected origins without retaining content', () => {
    const prepared: LlmPreparedRequest = {
      request: {
        model: 'model-1',
        config: {
          systemInstruction:
            'Base instructions\nprivate workspace\nprivate memory\nprivate skill catalog',
          tools: [
            {
              functionDeclarations: [
                { name: 'read_file' },
                { name: 'mcp_remote' },
                { name: 'skill' },
              ],
            },
          ],
        },
        contents: [
          {
            role: 'user',
            parts: [
              { text: 'hello' },
              {
                inlineData: {
                  mimeType: 'image/png',
                  data: 'secret-base64'.repeat(100_000),
                },
              },
            ],
          },
        ],
      },
      history: [],
      completedToolCallIds: [],
      routeSelector: 'main',
      providerPin: 'a'.repeat(64),
      promptTokensForClamp: 0,
    };
    // 【補足】captureManagedContext が入力を破壊的に変更しないことを、後で参照の同一性（toBe）で確認するため控えておく。
    const before = prepared.request.contents[0].parts;
    const context = captureManagedContext({
      prepared,
      turnId: 'turn-1',
      contextWindowSize: 100_000,
      mcpToolNames: new Set(['mcp_remote']),
      origins: [
        {
          category: 'instructionFiles',
          name: 'QWEN.md',
          text: 'private workspace',
        },
        { category: 'memoryFiles', name: 'Memory', text: 'private memory' },
        { category: 'skills', name: 'Skills', text: 'private skill catalog' },
        {
          category: 'instructionFiles',
          name: 'not-in-request',
          text: 'missing origin',
        },
      ],
    });
    expect(
      Object.values(context.breakdown).every(
        (count) => Number.isSafeInteger(count) && count >= 0,
      ),
    ).toBe(true);
    for (const key of [
      'systemPrompt',
      'builtinTools',
      'mcpTools',
      'instructionFiles',
      'memoryFiles',
      'skills',
      'messages',
    ] as const)
      expect(context.breakdown[key]).toBeGreaterThan(0);
    expect(context.details.map((detail) => detail.name)).not.toContain(
      'not-in-request',
    );
    // 【補足】inputTokens は実際の API 応答の使用量で後から埋まる想定【推測】のため、スナップショット時点では null。
    expect(context.inputTokens).toBeNull();
    expect(context.contextWindowSize).toBe(100_000);
    expect(context.thresholds!.hard).toBeLessThanOrEqual(1);
    expect(JSON.stringify(context)).not.toContain('private');
    expect(JSON.stringify(context)).not.toContain('secret-base64');
    expect(prepared.request.contents[0].parts).toBe(before);
    expect(Buffer.byteLength(JSON.stringify(context))).toBeLessThan(8192);
  });
});
