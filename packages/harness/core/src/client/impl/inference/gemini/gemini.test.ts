/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Pipeline } from '../../../pipeline/pipeline.js';
import type { CustomRequest } from '../../../request/customRequest.js';
import { CustomInferenceGeminiApiImpl } from './gemini.js';
import { CustomProviderConfig } from '../../../../provider/impl/customProviderConfig.js';
import { GOOGLE_GEMINI } from '../../../../provider/transport/modelProtocol.js';
import { INFERENCE } from '../../../endpoint/endpoint.js';

// 【補足】このファイルの役割: Gemini プロトコル（Google の REST API）向けのカスタムプロバイダー実装のテスト。
// 1. gemini.ts の CustomInferenceGeminiApiImpl: SDK 形式の引数を REST の URL / JSON ボディへ変換し、SSE 応答を読むか
// 2. provider/impl/customProviderConfig.ts: baseUrl へのバージョン段（/v1beta）の補完と、API キー用ヘッダー名
// 本番では provider/transport/impl/geminiTransport.ts から client/impl/inference/inference.ts 経由で使われる。

describe('CustomInferenceGeminiApiImpl', () => {
  // 【補足】HTTP 送信層（Pipeline）は execute() だけを持つモックに差し替え、渡されたリクエストを captured に保存する。
  // 応答は SSE（Server-Sent Events: `data: <JSON>\n\n` 形式のストリーム）1 フレームを返す。
  // 検証内容:
  // 1. 応答フレームが JSON として 1 つずつ取り出される
  // 2. URL は `/models/<モデル名>:streamGenerateContent?alt=sse`（入力の 'models/' 接頭辞は二重にならない）
  // 3. ボディでは systemInstruction / tools は最上位、temperature・thinkingConfig は generationConfig の下へ移る
  // 4. httpOptions（SDK ローカルの設定）は送信されない
  it('streams generateContent with alt=sse and strips the models/ prefix', async () => {
    let captured: CustomRequest | undefined;
    const execute = vi.fn(async (request: CustomRequest) => {
      captured = request;
      return {
        raw: new Response(
          `data: ${JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'hi' }] } }],
          })}\n\n`,
          { status: 200 },
        ),
      };
    });
    const api = new CustomInferenceGeminiApiImpl({ execute } as unknown as Pipeline);

    const frames: unknown[] = [];
    for await (const frame of api.stream({
      model: 'models/gemini-2.5-pro',
      contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
      config: {
        temperature: 0.2,
        thinkingConfig: { thinkingBudget: 0, includeThoughts: false },
        systemInstruction: { role: 'user', parts: [{ text: 'sys' }] },
        tools: [{ functionDeclarations: [] }],
        httpOptions: { timeout: 1 },
      },
    })) {
      frames.push(frame);
    }

    expect(frames).toEqual([
      { candidates: [{ content: { parts: [{ text: 'hi' }] } }] },
    ]);
    expect(captured?.url).toBe(
      '/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
    );
    expect(JSON.parse(String(captured?.body))).toEqual({
      contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
      systemInstruction: { role: 'user', parts: [{ text: 'sys' }] },
      tools: [{ functionDeclarations: [] }],
      generationConfig: {
        temperature: 0.2,
        thinkingConfig: { thinkingBudget: 0, includeThoughts: false },
      },
    });
  });
});

// 【補足】ユーザーが設定した baseUrl の正規化。バージョン段（v1 / v1beta 等）が無ければ `/v1beta` を補い、
// 既にあればそのまま使う。末尾スラッシュの有無や、プロキシ経由のパス付き URL でも正しく付くことを確認する。
// [入力, 期待値] の組を it.each で回し、resolve(INFERENCE) で得た接続先 origin を比較する。
describe('Gemini base URL normalization', () => {
  it.each([
    [
      'https://generativelanguage.googleapis.com',
      'https://generativelanguage.googleapis.com/v1beta',
    ],
    [
      'https://generativelanguage.googleapis.com/',
      'https://generativelanguage.googleapis.com/v1beta',
    ],
    [
      'https://generativelanguage.googleapis.com/v1beta',
      'https://generativelanguage.googleapis.com/v1beta',
    ],
    [
      'https://generativelanguage.googleapis.com/v1',
      'https://generativelanguage.googleapis.com/v1',
    ],
    [
      'https://proxy.example.com/gemini',
      'https://proxy.example.com/gemini/v1beta',
    ],
  ])('normalizes %s', async (baseUrl, expected) => {
    const provider = new CustomProviderConfig({
      providerId: 'gemini',
      baseUrl,
      apiKey: 'key-1',
      authType: 'google-api-key',
      models: [],
      protocol: GOOGLE_GEMINI,
    });
    const resolved = await provider.resolve(INFERENCE);
    expect(resolved?.origin).toBe(expected);
  });
});

// 【補足】Gemini の API キーは Anthropic 系の x-api-key ではなく x-goog-api-key ヘッダーで送る。
// Bearer トークン（Authorization ヘッダー）は使わないので getBearer() は undefined になる。
describe('Gemini API key auth', () => {
  it('uses x-goog-api-key for google-api-key providers', () => {
    const provider = new CustomProviderConfig({
      providerId: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'key-1',
      authType: 'google-api-key',
      models: [],
      protocol: GOOGLE_GEMINI,
    });
    expect(provider.getApiKey()).toBe('key-1');
    expect(provider.getApiKeyHeader()).toBe('x-goog-api-key');
    expect(provider.getBearer()).toBeUndefined();
  });
});
