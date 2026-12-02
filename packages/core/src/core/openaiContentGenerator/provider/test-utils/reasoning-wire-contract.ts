/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 推論テキスト（reasoning / reasoning_content）を受け付けない
// 厳格な OpenAI 互換エンドポイント向けプロバイダーのテストで共有するヘルパー群（本番コードではない）。
// - createCliConfig / createReasoningRequest: テスト用の最小 Config と 3 メッセージのリクエストを作る
// - expectOutboundRequest: determineProvider() が選んだプロバイダーの buildRequest() の出力を検証する
// - expectReasoningReplay: ローカル HTTP サーバーを立て、OpenAIContentGenerator 経由で 2 ターン送る統合寄り検証
// 利用元: provider/cerebras.test.ts, provider/mistral.test.ts, provider/fireworks.test.ts。
// 検証対象の除去ロジックは provider/utils.ts の stripReasoningContent() 等。
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, vi } from 'vitest';
import type OpenAI from 'openai';
import type { Config } from '../../../../config/config.js';
import type { ContentGeneratorConfig } from '../../../contentGenerator.js';
import { content, userText } from '../../../../test-utils/model-fixtures.js';
import { determineProvider } from '../../index.js';
import { OpenAIContentGenerator } from '../../openaiContentGenerator.js';
import type { OpenAICompatibleProvider } from '../types.js';

// 【補足】OpenAI SDK の assistant メッセージ型に、非標準の推論フィールド 2 種を任意で足した交差型（&）。
// reasoning_content は DeepSeek/Qwen 系、reasoning は OpenRouter/Fireworks 系の名前。
type Assistant = OpenAI.Chat.ChatCompletionAssistantMessageParam & {
  reasoning_content?: string;
  reasoning?: string;
};

// 【補足】プロバイダーが参照する getCliVersion / getProxy だけを持つ Config のスタブ。
// `as unknown as Config` は「一度 unknown を経由して型を強制変換する」TypeScript の慣用句
// （Java の無検査キャストに近い）で、テスト用の部分オブジェクトを完全な型として扱うために使う。
export function createCliConfig(): Config {
  return {
    getCliVersion: vi.fn().mockReturnValue('1.0.0'),
    getProxy: vi.fn().mockReturnValue(undefined),
  } as unknown as Config;
}

// 【補足】user → assistant（既定では reasoning_content 付き）→ user の 3 メッセージから成る
// Chat Completions リクエストを作る。各引数には既定値があり、呼び出し側は必要な部分だけ差し替える。
export function createReasoningRequest(
  model: string,
  assistant: Assistant = {
    role: 'assistant',
    content: 'Hey! How can I help?',
    reasoning_content: 'The user said test.',
  },
  user = 'test',
  followUp = 'follow-up question',
): OpenAI.Chat.ChatCompletionCreateParams {
  return {
    model,
    messages: [
      { role: 'user', content: user },
      { ...assistant },
      { role: 'user', content: followUp },
    ],
    max_tokens: 1000,
  };
}

// 【補足】config から determineProvider()（openaiContentGenerator/index.ts）で選ばれた
// プロバイダーに buildRequest() させ、次の 2 点を検証する:
// 1. 送信メッセージの assistant が expectedAssistant（推論が除去済み or 保持）になり、前後の user は不変
// 2. 入力 request 自体は書き換えられない（structuredClone で取ったディープコピーと比較）
//    ＝共有の会話履歴を破壊しないこと
export function expectOutboundRequest(
  config: ContentGeneratorConfig,
  request: OpenAI.Chat.ChatCompletionCreateParams,
  expectedAssistant: Assistant,
  cliConfig = createCliConfig(),
  userPromptId = 'prompt-123',
) {
  const original = structuredClone(request);
  const result = determineProvider(config, cliConfig).buildRequest(
    request,
    userPromptId,
  );
  expect(result.messages).toEqual([
    original.messages[0],
    expectedAssistant,
    original.messages[2],
  ]);
  expect(request).toEqual(original);
}

// 【補足】統合寄りの検証。手順:
// 1. 127.0.0.1 の空きポート（listen(0)）でモック HTTP サーバーを起動する。サーバーは
//    rejectedField が送信ボディに含まれていれば、実プロバイダーを模したエラー形式で 400 を返し、
//    含まれていなければ正常な chat.completion を返す。
// 2. baseUrl のホスト部分だけをモックサーバーに差し替えた設定で OpenAIContentGenerator を作る。
// 3. 1 ターン目（user のみ）と 2 ターン目（思考 part 付きの model 応答を含む履歴）を generateContent で送る。
// 4. 両ターンとも成功し、サーバーが受け取ったメッセージが期待どおりかを検証する。
// 引数 Provider は `new (...) => OpenAICompatibleProvider` という「コンストラクタ型」で、
// クラスそのもの（Java でいう Class<T> + コンストラクタ参照に近い）を受け取る。
export async function expectReasoningReplay(
  Provider: new (
    config: ContentGeneratorConfig,
    cliConfig: Config,
  ) => OpenAICompatibleProvider,
  config: ContentGeneratorConfig,
  rejectedField: 'reasoning' | 'reasoning_content',
  expectedAssistant: Assistant,
) {
  // The generator constructs fetch options synchronously; production preloads undici.
  // ジェネレーターは fetch オプションを同期的に組み立てる。本番では undici を事前読み込みしている。
  // 【補足】そのためテストでも先に preloadRuntimeFetchModule() を await しておかないと、
  // 同期アクセス時に「未読み込み」で失敗する（utils/runtimeFetchOptions.ts 参照）。
  const { preloadRuntimeFetchModule } = await import(
    '../../../../utils/runtimeFetchOptions.js'
  );
  await preloadRuntimeFetchModule();
  const receivedBodies: Array<Record<string, unknown>> = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      const body = JSON.parse(raw) as Record<string, unknown>;
      receivedBodies.push(body);
      // 【補足】reasoning_content はボディ文字列のどこかに現れたら拒否、reasoning は
      // assistant メッセージのキーとして存在する場合のみ拒否する（Cerebras / Fireworks の挙動を模倣）。
      const rejected =
        rejectedField === 'reasoning_content'
          ? raw.includes(rejectedField)
          : (
              body['messages'] as Array<Record<string, unknown>> | undefined
            )?.some(
              (message) =>
                message['role'] === 'assistant' && rejectedField in message,
            );
      const rejection =
        rejectedField === 'reasoning_content'
          ? {
              message:
                "messages.1.assistant.reasoning_content: property 'messages.1.assistant.reasoning_content' is unsupported",
              type: 'invalid_request_error',
              param: 'validation_error',
              code: 'wrong_api_format',
            }
          : {
              detail: [
                {
                  type: 'extra_forbidden',
                  loc: ['body', 'messages', 2, 'reasoning'],
                  msg: 'Extra inputs are not permitted',
                  input: 'The user said test.',
                },
              ],
            };
      res.writeHead(rejected ? 400 : 200, {
        'Content-Type': 'application/json',
      });
      res.end(
        JSON.stringify(
          rejected
            ? rejection
            : {
                id: 'chatcmpl-test',
                object: 'chat.completion',
                created: 1757000000,
                model: body['model'],
                choices: [
                  {
                    index: 0,
                    message: { role: 'assistant', content: 'Sure, go ahead.' },
                    finish_reason: 'stop',
                  },
                ],
                usage: {
                  prompt_tokens: 10,
                  completion_tokens: 4,
                  total_tokens: 14,
                },
              },
        ),
      );
    });
  });
  // 【補足】コールバック式の server.listen を Promise で包み、待ち受け開始まで await する。
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const providerConfig = {
      ...config,
      baseUrl: `http://127.0.0.1:${port}${new URL(config.baseUrl!).pathname}`,
    };
    const cliConfig = createCliConfig();
    // Hostname routing is checked locally; exercise history -> converter -> provider -> wire.
    // ホスト名によるプロバイダー振り分けは別のローカルテストで確認済み。ここでは
    // 履歴 → 変換器 → プロバイダー → 送信（wire）の経路全体を動かす。
    // 【補足】baseUrl が 127.0.0.1 なので determineProvider では判定できない。そのため
    // Provider インスタンスを第 3 引数で直接注入している。
    const generator = new OpenAIContentGenerator(
      providerConfig,
      cliConfig,
      new Provider(providerConfig, cliConfig),
    );
    const turns = [
      [userText('test')],
      [
        userText('test'),
        content(
          'model',
          { text: 'The user said test.', thought: true },
          { text: 'Hey! How can I help?' },
        ),
        userText('follow-up question'),
      ],
    ];
    for (const [index, contents] of turns.entries()) {
      const response = await generator.generateContent(
        { model: config.model!, contents },
        `prompt-${index + 1}`,
      );
      expect(response.candidates?.[0]?.content?.parts?.[0]).toMatchObject({
        text: 'Sure, go ahead.',
      });
    }
    const firstUser = {
      role: 'user',
      content: [{ type: 'text', text: 'test' }],
    };
    expect(receivedBodies.map((body) => body['messages'])).toEqual([
      [firstUser],
      [
        firstUser,
        expectedAssistant,
        {
          role: 'user',
          content: [{ type: 'text', text: 'follow-up question' }],
        },
      ],
    ]);
  } finally {
    // 【補足】検証が失敗しても必ずサーバーを閉じ、ポートやハンドルをリークさせない。
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}
