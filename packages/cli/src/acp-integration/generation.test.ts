/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: generation.ts の executeGeneration() の単体テスト。
// executeGeneration は、デーモン（`qwen serve`）のリクエスト単位 SSE 生成エンドポイント向けに、
// 会話履歴を読まず・書かず、ツールも使わない「状態を持たない（stateless）単発生成」を行う。
// 翻訳・要約などの補助的な生成に、可能なら高速モデル（fast model）を使う。
// 呼び出し元: packages/cli/src/acp-integration/acpAgent.ts（生成リクエスト処理）。
// LLM 呼び出しは Config.getBaseLlmClient().resolveForModel() が返す contentGenerator をモックして検証する。
import { describe, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core';
import type { GenerateContentParameters } from '@google/genai';
import { executeGeneration } from './generation.js';

// 【補足】テスト用 Config を作る。generateContentStream は async ジェネレーター関数
// （`async function*`、`yield` で値を非同期に順次返す）で、思考（thought）チャンク → テキスト 2 断片 →
// トークン使用量（usageMetadata）の順にストリームを模擬する。
// resolveForModel はモデル名から実際の contentGenerator を解決する関数のモック。
function createConfig(fastModel: string | undefined) {
  const generateContentStream = vi.fn(async function* (
    _request: GenerateContentParameters,
    _promptId: string,
  ) {
    yield {
      candidates: [{ content: { parts: [{ thought: true }] } }],
    };
    yield {
      candidates: [{ content: { parts: [{ text: 'Hello' }] } }],
    };
    yield {
      candidates: [{ content: { parts: [{ text: ' world' }] } }],
      usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2 },
    };
  });
  const resolveForModel = vi.fn(async (model: string) => ({
    contentGenerator: { generateContentStream },
    model,
  }));
  const config = {
    getFastModel: () => fastModel,
    getModel: () => 'main-model',
    getBaseLlmClient: () => ({ resolveForModel }),
  } as unknown as Config;
  return { config, generateContentStream, resolveForModel };
}

describe('executeGeneration', () => {
  it('streams a stateless, tool-free request through the fast model', async () => {
    // 【補足】高速モデルが設定されている場合の正常系。次の点を確認する:
    // - resolveForModel が failClosed: true（解決できなければ例外にする）で高速モデルを解決する
    // - リクエストはユーザー発話 1 件のみ、tools: [] でツール無し、思考（thinking）は無効
    // - maxOutputTokens を指定しない
    // - イベントは started → thinking → delta(0) → delta(1) の順
    // - 戻り値に入出力トークン数が入る
    const { config, generateContentStream, resolveForModel } =
      createConfig('fast-model');
    const events: unknown[] = [];

    const result = await executeGeneration(
      config,
      'request-1',
      'Translate this',
      new AbortController().signal,
      async (event) => {
        events.push(event);
      },
    );

    expect(resolveForModel).toHaveBeenCalledWith('fast-model', {
      failClosed: true,
    });
    expect(generateContentStream).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'fast-model',
        contents: [{ role: 'user', parts: [{ text: 'Translate this' }] }],
        config: expect.objectContaining({
          tools: [],
          thinkingConfig: { thinkingBudget: 0, includeThoughts: false },
        }),
      }),
      'generation:request-1',
    );
    expect(generateContentStream.mock.calls[0]?.[0].config).not.toHaveProperty(
      'maxOutputTokens',
    );
    expect(events).toEqual([
      { type: 'started', model: 'fast-model', modelSource: 'fast' },
      { type: 'thinking' },
      { type: 'delta', seq: 0, text: 'Hello' },
      { type: 'delta', seq: 1, text: ' world' },
    ]);
    expect(result).toEqual({
      model: 'fast-model',
      modelSource: 'fast',
      inputTokens: 4,
      outputTokens: 2,
    });
  });

  it('uses the main model when no valid fast model is available', async () => {
    // 【補足】高速モデル未設定ならメインモデルを使い、modelSource は 'main' になる。
    const { config, resolveForModel } = createConfig(undefined);

    const result = await executeGeneration(
      config,
      'request-2',
      'Summarize this',
      new AbortController().signal,
      async () => undefined,
    );

    expect(resolveForModel).toHaveBeenCalledWith('main-model', {
      failClosed: true,
    });
    expect(result.modelSource).toBe('main');
  });

  it('falls back to the main model when the fast model cannot be resolved', async () => {
    // 【補足】高速モデルの解決に失敗（未知のモデル等）した場合、エラーにせずメインモデルで
    // 再解決するフォールバックが働くことを、resolveForModel の 1 回目・2 回目の引数で確認する。
    const { config, resolveForModel } = createConfig('invalid-fast-model');
    resolveForModel.mockRejectedValueOnce(new Error('Unknown model'));

    const result = await executeGeneration(
      config,
      'request-3',
      'Rewrite this',
      new AbortController().signal,
      async () => undefined,
    );

    expect(resolveForModel).toHaveBeenNthCalledWith(1, 'invalid-fast-model', {
      failClosed: true,
    });
    expect(resolveForModel).toHaveBeenNthCalledWith(2, 'main-model', {
      failClosed: true,
    });
    expect(result).toEqual(
      expect.objectContaining({ model: 'main-model', modelSource: 'main' }),
    );
  });
});
