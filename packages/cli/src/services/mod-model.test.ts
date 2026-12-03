/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { BaseLlmClient } from '@qwen-code/qwen-code-core/core/baseLlmClient.js';
import type { ContentGenerator } from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import { ModelRegistry } from '@qwen-code/qwen-code-core/models/modelRegistry.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { completeModModel, resolveModModel } from './mod-model.js';

// 【補足】このファイルの役割: ./mod-model.ts の単体テスト。Mod（ユーザーが入れた拡張）が `$.model.complete` で
// LLM を 1 回だけ呼ぶ機能を検証する。
//   - resolveModModel: Mod が指定したモデル名（Claude Code 互換の別名 haiku/sonnet/opus や、
//     'openai:モデルID'、'openai:モデルID\0ベースURL' のようなエンドポイント固定のセレクタ）を、
//     設定済みモデルのどれか 1 つに解決する。設定に無いモデルは拒否する。
//   - completeModModel: ツールも会話履歴も使わない単発のテキスト生成を行い、結果と使用トークン数を
//     Anthropic API 風の形式で返す。API エラーやタイムアウトも例外ではなく「回答できなかった」結果として返す。
// 呼び出し元は Mod の実行ホスト（packages/cli/src/services/mod-session.ts 周辺）。

// 【補足】プロバイダーが返すトークン使用量（Gemini 形式の usage メタデータ）のダミー。
// promptTokenCount 10 のうち 4 がキャッシュ済み、出力 5。

const usage = {
  promptTokenCount: 10,
  cachedContentTokenCount: 4,
  candidatesTokenCount: 5,
  totalTokenCount: 15,
};

// 【補足】Config の偽物を作るヘルパー。設定済みモデルの一覧（getAllConfiguredModels）、セッションのモデル
// （qwen-max）、高速モデル（fastModel。別名 haiku の解決先）と、LLM 呼び出し（generateText）のモックを用意する。
// generateText は既定で 'answer' を返す。'inherit' や 'constructor' という ID は、JavaScript の
// オブジェクトの組み込みプロパティ名と衝突しやすい名前で、別名や特殊キーとして誤解釈されないかを試すためのもの【推測】。
function fakeConfig(
  options: {
    fastModel?: string;
    generateText?: (request: Record<string, unknown>) => Promise<unknown>;
  } = {},
) {
  const generateText = vi.fn(
    options.generateText ?? (async () => ({ text: 'answer', usage })),
  );
  const models = [
    { id: 'qwen-max', authType: 'openai' },
    {
      id: 'qwen-flash',
      authType: 'openai',
      baseUrl: 'https://workspace.example/v1',
    },
    { id: 'deepseek-chat', authType: 'openai' },
    { id: 'claude-x', authType: 'anthropic' },
    { id: 'inherit', authType: 'openai' },
    { id: 'constructor', authType: 'openai' },
  ];
  const config = {
    getModel: () => 'qwen-max',
    getContentGeneratorConfig: () => ({ authType: 'openai' }),
    getFastModel: () => options.fastModel,
    getAllConfiguredModels: (authTypes?: string[]) =>
      models.filter(
        (model) => !authTypes || authTypes.includes(model.authType),
      ),
    getBaseLlmClient: () => ({ generateText }),
  } as unknown as Config;
  return { config, generateText };
}

// 【補足】API 呼び出しが失敗・中断して使用量が分からない場合に返される、すべて 0 の使用量。
const zero = {
  input_tokens: 0,
  output_tokens: 0,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
};

// 【補足】モデル名の解決ルールを検証する。Mod が任意のモデル/エンドポイントを指定して、
// ユーザーが設定していない宛先に認証情報付きでリクエストを送ることがないようにするのが重要。
describe('resolveModModel', () => {
  // 【補足】Claude Code 向けに書かれた Mod でも動くよう、haiku → 高速モデル、sonnet/opus → セッションのモデル
  // に読み替えること。
  it("reads Claude Code's aliases as the fast and session models", () => {
    const { config } = fakeConfig({ fastModel: 'qwen-flash' });
    expect(resolveModModel(config, 'haiku').modelId).toBe('qwen-flash');
    expect(resolveModModel(config, 'sonnet').modelId).toBe('qwen-max');
    expect(resolveModModel(config, 'opus').modelId).toBe('qwen-max');
    // Without a fast model the small alias falls back to the session's.
    // 高速モデルが未設定なら、小さいモデルの別名（haiku）はセッションのモデルにフォールバックする。
    expect(resolveModModel(fakeConfig().config, 'haiku').modelId).toBe(
      'qwen-max',
    );
  });

  // 【補足】高速モデルが「モデル ID + \0 + ベース URL」で特定のエンドポイントに固定されている場合、
  // セレクタにもその固定情報を残すこと（同じモデル ID が別エンドポイントにもあり得るため）。
  it('keeps the endpoint the fast model is pinned to', () => {
    const pinned = 'openai:qwen-flash\0https://workspace.example/v1';
    const { config } = fakeConfig({ fastModel: pinned });
    expect(resolveModModel(config, 'haiku')).toEqual({
      selector: pinned,
      modelId: 'qwen-flash',
      authType: 'openai',
    });
  });

  // 【補足】固定先のエンドポイントが設定から消えている（古い）場合、getFastModel({ requirePinnedEndpoint }) が
  // 投げる例外をそのまま伝え、黙って別エンドポイントに送らないこと。sonnet は高速モデルを使わないので影響なし。
  it('requires the fast model endpoint to remain configured', () => {
    const { config } = fakeConfig();
    config.getFastModel = vi.fn<Config['getFastModel']>(
      ({ requirePinnedEndpoint } = {}) => {
        if (requirePinnedEndpoint) throw new Error('stale fast endpoint');
        return 'qwen-flash';
      },
    );
    expect(() => resolveModModel(config, 'haiku')).toThrow(
      'stale fast endpoint',
    );
    expect(resolveModModel(config, 'sonnet').modelId).toBe('qwen-max');
  });

  // 【補足】設定済みのモデル ID（認証種別の接頭辞付きも可）は受け付け、未設定のものはエラーにする。
  it('takes configured ids and refuses any other', () => {
    const { config } = fakeConfig();
    expect(resolveModModel(config, 'deepseek-chat').modelId).toBe(
      'deepseek-chat',
    );
    expect(resolveModModel(config, 'anthropic:claude-x')).toEqual({
      selector: 'anthropic:claude-x',
      modelId: 'claude-x',
      authType: 'anthropic',
    });
    expect(() => resolveModModel(config, 'gpt-unknown')).toThrow(
      'model "gpt-unknown" is not configured',
    );
  });

  // 【補足】'inherit' や 'constructor' はモデル ID の文字どおりの値として扱うこと、また明示的なエンドポイント固定は
  // 設定済みのベース URL と一致する場合だけ受け付けることを確認する。
  it('keeps literal ids distinct from aliases and verifies explicit endpoint pins', () => {
    const { config } = fakeConfig();
    expect(resolveModModel(config, 'openai:inherit').selector).toBe(
      'openai:inherit',
    );
    expect(resolveModModel(config, 'constructor').selector).toBe(
      'openai:constructor',
    );
    const pin = 'openai:qwen-flash\0https://workspace.example/v1';
    expect(resolveModModel(config, pin).selector).toBe(pin);
    expect(() =>
      resolveModModel(config, 'openai:qwen-flash\0https://other.example/v1'),
    ).toThrow('is not configured');
  });
});

// 【補足】実際の生成呼び出し。リクエストの組み立て方、出力上限、エラー/タイムアウトの扱い、
// そして「選ばれたエンドポイントに、そのエンドポイント用の認証情報だけを送る」ことを検証する。
describe('completeModModel', () => {
  // 【補足】リクエストの中身を確認する:
  // - contents はユーザーのプロンプト 1 件だけ（セッションの会話履歴は含めない）
  // - Mod 指定の system プロンプトを systemInstruction に入れる
  // - 出力上限の既定は 1024 トークン、effort 未指定なので思考（thinking）は出力しない
  // - isolatedRequest: true（セッションの状態を共有しない独立リクエスト）
  // また usage の input_tokens は「プロンプト 10 − キャッシュ読込 4 = 6」と、キャッシュ分を除いて返す。
  it('sends the prompt alone, its own system prompt and a 1024-token cap', async () => {
    const { config, generateText } = fakeConfig({ fastModel: 'qwen-flash' });
    const result = await completeModModel(
      config,
      { model: 'haiku', prompt: 'Translate', system: 'Be brief' },
      new AbortController().signal,
    );
    expect(result).toEqual({
      isAnswered: true,
      text: 'answer',
      usage: {
        input_tokens: 6,
        output_tokens: 5,
        cache_read_input_tokens: 4,
        cache_creation_input_tokens: 0,
      },
    });
    expect(generateText).toHaveBeenCalledWith(
      expect.objectContaining({
        contents: [{ role: 'user', parts: [{ text: 'Translate' }] }],
        model: 'openai:qwen-flash',
        systemInstruction: 'Be brief',
        promptId: 'side-query:mod-model-complete',
        config: {
          maxOutputTokens: 1024,
          thinkingConfig: { includeThoughts: false },
        },
        isolatedRequest: true,
      }),
    );
  });

  // 【補足】effort（推論の強さ）を指定すると思考を有効にし、maxTokens も反映する。
  // system 未指定なら systemInstruction 自体を送らない。
  it('keeps reasoning on when the Mod asks for an effort', async () => {
    const { config, generateText } = fakeConfig();
    await completeModModel(
      config,
      { model: 'qwen-max', prompt: 'p', effort: 'high', maxTokens: 50 },
      new AbortController().signal,
    );
    expect(generateText.mock.calls[0][0]).toMatchObject({
      config: {
        maxOutputTokens: 50,
        thinkingConfig: { includeThoughts: true },
      },
    });
    expect(generateText.mock.calls[0][0]).not.toHaveProperty(
      'systemInstruction',
    );
  });

  // 【補足】モデル固有の出力上限を超える maxTokens は、API を呼ぶ前に拒否する（無駄なリクエストを送らない）。
  it("refuses a cap over the model's own output limit", async () => {
    const { config, generateText } = fakeConfig();
    await expect(
      completeModModel(
        config,
        { model: 'deepseek-chat', prompt: 'p', maxTokens: 9000 },
        new AbortController().signal,
      ),
    ).rejects.toThrow("over deepseek-chat's output limit");
    expect(generateText).not.toHaveBeenCalled();
  });

  // 【補足】失敗を例外ではなく結果オブジェクト（isAnswered: false と理由）として返すことを 3 パターンで確認:
  // 1. 空の応答 → reason: 'empty-reply'
  // 2. 429 エラー（cause に status を持つ入れ子のエラー）→ 'api-error'、error: 'rate_limit'
  // 3. 永遠に終わらない Promise + timeoutMs: 20 → タイムアウトで中断され 'aborted'
  it('answers an empty reply, an API error and a timeout as results', async () => {
    const empty = fakeConfig({
      generateText: async () => ({ text: '', usage }),
    });
    expect(
      await completeModModel(
        empty.config,
        { model: 'qwen-max', prompt: 'p' },
        new AbortController().signal,
      ),
    ).toMatchObject({ isAnswered: false, reason: 'empty-reply' });

    const limited = fakeConfig({
      generateText: async () => {
        throw new Error('Failed to generate text content: 429', {
          cause: Object.assign(new Error('Too many requests'), { status: 429 }),
        });
      },
    });
    expect(
      await completeModModel(
        limited.config,
        { model: 'qwen-max', prompt: 'p' },
        new AbortController().signal,
      ),
    ).toEqual({
      isAnswered: false,
      reason: 'api-error',
      status: 429,
      error: 'rate_limit',
      usage: zero,
    });

    const slow = fakeConfig({
      generateText: () => new Promise(() => {}),
    });
    expect(
      await completeModModel(
        slow.config,
        { model: 'qwen-max', prompt: 'p', timeoutMs: 20 },
        new AbortController().signal,
      ),
    ).toEqual({ isAnswered: false, reason: 'aborted', usage: zero });
  });

  // 【補足】何重にもラップされた 429 でも、原因が「クォータ（利用枠）の使い切り」なら一時的なレート制限
  // （rate_limit）ではなく 'billing_error' に分類すること。待って再試行しても直らないため。
  it('keeps a wrapped quota exhaustion status without treating it as transient', async () => {
    const { config } = fakeConfig({
      generateText: async () => {
        const quota = Object.assign(
          new Error('Quota exhausted. The quota will reset at 09:00 UTC.'),
          { status: 429 },
        );
        throw new Error('Failed to generate text content', {
          cause: new Error(
            'Quota exhausted: please retry after the reset time',
            {
              cause: quota,
            },
          ),
        });
      },
    });
    await expect(
      completeModModel(
        config,
        { model: 'sonnet', prompt: 'p' },
        new AbortController().signal,
      ),
    ).resolves.toMatchObject({
      isAnswered: false,
      reason: 'api-error',
      status: 429,
      error: 'billing_error',
    });
  });

  // 【補足】本物の BaseLlmClient と ModelRegistry を使い、ローカルに立てた HTTP サーバーへ実際にリクエストを送る
  // 統合寄りのテスト。サーバーは常に 429（同じ認証ヘッダーの 2 回目は 418）を返し、受け取ったヘッダーを記録する。
  // 検証内容:
  // 1. 再試行しない（QWEN_CODE_UNATTENDED_RETRY=1 でも 1 回だけ。2 回目が来れば 418 で分かる）
  // 2. 'openai:other\0<URL>' は同じ ID の別エンドポイント行ではなく、URL が一致する行の envKey（target-key）を使う
  // 3. envKey の変数が未設定（missing-key）ならリクエスト自体を送らない（status: null）
  // 4. envKey の無い行は SDK 既定の OPENAI_API_KEY を使うが、それがメインモデルの API キーと同じなら
  //    別エンドポイントへの流用として拒否する（status: null）
  // 5. メインモデル専用のカスタムヘッダー（x-primary-only）は送らず、メインの生成器（primaryGenerate）も使わない
  it('sends one HTTP attempt to the selected endpoint with only its credentials', async () => {
    const headers: Array<{ authorization?: string; primary?: string }> = [];
    const server = createServer((request, response) => {
      const authorization = request.headers.authorization;
      const repeated = headers.some(
        (entry) => entry.authorization === authorization,
      );
      headers.push({
        authorization,
        primary: request.headers['x-primary-only'] as string | undefined,
      });
      request.resume();
      response.writeHead(repeated ? 418 : 429, {
        'content-type': 'application/json',
        'retry-after-ms': '1',
      });
      response.end(JSON.stringify({ error: { message: 'Too many requests' } }));
    });
    // 【補足】ポート 0 を指定すると OS が空きポートを割り当てる。once(server, 'listening') で起動完了を待つ。
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      if (!address || typeof address === 'string')
        throw new Error('No server address');
      const targetUrl = `http://127.0.0.1:${address.port}/v1`;
      vi.stubEnv('QWEN_CODE_UNATTENDED_RETRY', '1');
      vi.stubEnv('OPENAI_API_KEY', 'sdk-default-key');
      vi.stubEnv('QWEN_TEST_MOD_TARGET_KEY', 'target-key');
      vi.stubEnv('QWEN_TEST_MOD_MISSING_KEY', undefined);
      const registry = new ModelRegistry({
        openai: [
          {
            id: 'other',
            baseUrl: 'http://127.0.0.1:1/v1',
            envKey: 'QWEN_TEST_MOD_MISSING_KEY',
          },
          {
            id: 'other',
            baseUrl: targetUrl,
            envKey: 'QWEN_TEST_MOD_TARGET_KEY',
          },
          {
            id: 'missing-key',
            baseUrl: targetUrl,
            envKey: 'QWEN_TEST_MOD_MISSING_KEY',
          },
          { id: 'default-key', baseUrl: targetUrl },
          { id: 'default-primary-key', baseUrl: targetUrl },
        ],
      });
      const primary = {
        model: 'primary',
        authType: AuthType.USE_OPENAI,
        apiKey: 'primary-key',
        apiKeyEnvKey: 'QWEN_TEST_MOD_PRIMARY_KEY',
        baseUrl: 'http://127.0.0.1:2/v1',
        customHeaders: { 'x-primary-only': 'primary-secret' },
      };
      const primaryGenerate = vi.fn();
      const config = {
        getModel: () => primary.model,
        getContentGeneratorConfig: () => primary,
        getBaseLlmClient: () => client,
        getAllConfiguredModels: () =>
          registry.getModelsForAuthType(AuthType.USE_OPENAI),
        getModelsConfig: () => ({
          getResolvedModel: registry.getModel.bind(registry),
        }),
        getSessionId: () => 'mod-model-test',
        getCliVersion: () => 'test',
        getProxy: () => undefined,
        getTelemetryUserId: () => undefined,
        getTelemetryLogPromptsEnabled: () => false,
        getTelemetrySensitiveSpanAttributeMaxLength: () => undefined,
        getChatRecordingService: () => undefined,
      } as unknown as Config;
      const client = new BaseLlmClient(
        { generateContent: primaryGenerate } as unknown as ContentGenerator,
        config,
      );
      const pinned = `openai:other\0${targetUrl}`;
      // A normal side query may already have cached a non-isolated generator.
      // 通常のサイドクエリが、分離されていない（non-isolated）生成器をすでにキャッシュしている場合がある。
      // 【補足】先に resolveForModel で通常の生成器をキャッシュさせておき、Mod の呼び出しがそれを再利用せず、
      // 分離された（isolated）生成器を使うことを確かめる。
      await client.resolveForModel(pinned);
      await expect(
        completeModModel(
          config,
          { model: pinned, prompt: 'p' },
          new AbortController().signal,
        ),
      ).resolves.toMatchObject({ reason: 'api-error', status: 429 });
      await expect(
        completeModModel(
          config,
          { model: 'openai:missing-key', prompt: 'p' },
          new AbortController().signal,
        ),
      ).resolves.toMatchObject({ reason: 'api-error', status: null });
      await expect(
        completeModModel(
          config,
          { model: 'openai:default-key', prompt: 'p' },
          new AbortController().signal,
        ),
      ).resolves.toMatchObject({ reason: 'api-error', status: 429 });
      vi.stubEnv('OPENAI_API_KEY', primary.apiKey);
      await expect(
        completeModModel(
          config,
          { model: 'openai:default-primary-key', prompt: 'p' },
          new AbortController().signal,
        ),
      ).resolves.toMatchObject({ reason: 'api-error', status: null });
      expect(headers).toEqual([
        { authorization: 'Bearer target-key', primary: undefined },
        { authorization: 'Bearer sdk-default-key', primary: undefined },
      ]);
      expect(primaryGenerate).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
