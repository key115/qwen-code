/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { SettingsService } from '@qwen-code/resource';
import { parseCustomProviderSettings } from './parser.js';
import { checkCustomProviderConnection } from './check.js';

// 【補足】このファイルの役割: check.ts の checkCustomProviderConnection() のテスト。
// この関数は、ユーザーがカスタムプロバイダー（独自の baseUrl / apiKey で接続する LLM）を保存する前に
// 「本当に推論できるか」を 1 回だけ小さなリクエスト（出力上限 16 トークン、"Reply with OK."）で確かめる接続チェック。
// customProviderManager.ts から呼ばれる。
// テストでは 127.0.0.1 にローカル HTTP サーバーを立て、各プロトコルの SSE（Server-Sent Events）応答を
// 手組みのフレームで返し、送信されたリクエストボディ（requests）を記録して検証する。
// 3 つのプロトコル（OpenAI Chat Completions / OpenAI Responses / Anthropic Messages）すべてで同じ観点を確認する。

// 【補足】ユニオン型（union type）: この 3 つの文字列のどれかしか取れない型。Java の enum に近い使い方。
type Protocol = 'openai' | 'openai-responses' | 'anthropic';
// 【補足】テスト中に起動したサーバーを溜め、afterEach で全て閉じる（ポートやソケットのリーク防止）。
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    }),
  );
});

// 【補足】describe.each / it.each は JUnit の @ParameterizedTest に相当。'%s' に各パラメータが埋め込まれる。
describe.each<Protocol>(['openai', 'openai-responses', 'anthropic'])(
  '%s check thinking and output budget',
  (protocol) => {
    // 【補足】検証内容: モデルが思考（thinking）能力を宣言していてもいなくても、
    // 接続チェックは思考関連パラメータ（reasoning_effort / thinking 等）を一切送らず、
    // 出力上限は固定の 16（Responses API では max_output_tokens、それ以外は max_tokens）であること。
    // 思考を「オフ」にするパラメータを受け付けるかは上流（upstream）ごとに不明なので、送らないのが安全という設計。
    it.each(['declared thinking', 'no thinking'] as const)(
      'sends no thinking parameters and a fixed output budget: %s',
      async (capability) => {
        const h = await harness(protocol);
        if (capability === 'declared thinking') {
          // 配置无法表达上游是否接受关闭思考，声明了思考能力也不能发关闭参数。
          // （訳）設定では「上流が思考オフを受け付けるか」を表現できないため、思考能力を宣言していてもオフ指定のパラメータは送れない。
          h.runtime.models.get('check-model')!.capabilities.thinking = {
            modes: ['enabled', 'adaptive'],
            preferredMode: 'adaptive',
            supportedEffortLevels: ['low', 'medium', 'high'],
            requiredBetasForEffort: [],
          };
        }
        await expect(
          checkCustomProviderConnection(h.runtime, new SettingsService()),
        ).resolves.toBeUndefined();
        expect(h.requests).toHaveLength(1);
        const body = h.requests[0];
        expect(
          body[
            protocol === 'openai-responses' ? 'max_output_tokens' : 'max_tokens'
          ],
        ).toBe(16);
        for (const field of [
          'reasoning_effort',
          'enable_thinking',
          'reasoning',
          'thinking',
          'output_config',
        ]) {
          expect(body).not.toHaveProperty(field);
        }
      },
    );

    // 【補足】検証内容: 16 トークンの上限に達して回答テキストが無いまま終わった（budget exhausted）応答でも、
    // ストリームがプロトコル上正しく完結していれば「接続成功」とみなすこと。
    // 思考モデルは思考だけで上限を使い切ることがあるため、回答本文の有無では判定しない。
    it.each([true, false])(
      'accepts a complete budget-exhausted response without answer text (visible thinking=%s)',
      async (thinking) => {
        const h = await harness(protocol, { thinking });
        await expect(
          checkCustomProviderConnection(h.runtime, new SettingsService()),
        ).resolves.toBeUndefined();
        expect(h.requests).toHaveLength(1);
      },
    );

    // 【補足】最後のフレーム（終了イベント）を削った途中切れのストリームは失敗扱いになること。
    // 途中で切れた接続を成功と誤判定しないための確認。
    it('rejects reasoning output without complete protocol termination', async () => {
      const h = await harness(protocol, { truncate: true });
      await expect(
        checkCustomProviderConnection(h.runtime, new SettingsService()),
      ).rejects.toThrow('Model stream ended before completion');
    });

    // 【補足】上流が「出力上限が小さすぎる（最低 32）」と 400 を返した場合、成功とせず
    // status と code を保ったエラーで reject すること。リトライせずリクエストは 1 回だけであることも確認する。
    it('does not treat an upstream minimum-budget rejection as success', async () => {
      const h = await harness(protocol, { status: 400 });
      await expect(
        checkCustomProviderConnection(h.runtime, new SettingsService()),
      ).rejects.toMatchObject({ status: 400, code: 'invalid_output_budget' });
      expect(h.requests).toHaveLength(1);
    });
  },
);

// 【補足】テスト用の環境（ハーネス）を作る関数。
// 1. ローカル HTTP サーバーを起動し、届いたリクエストボディを JSON として requests に記録する
// 2. options.status があればそのステータスでエラー JSON を返す
// 3. そうでなければ budgetFrames() の SSE フレームを 'data: ...\n\n' 形式で一括返却する（truncate なら最後の 1 枚を削る）
// 4. そのサーバーを baseUrl とするカスタムプロバイダー設定を parseCustomProviderSettings() でパースし、
//    実行時オブジェクト（runtime）を返す
async function harness(
  protocol: Protocol,
  options: { thinking?: boolean; truncate?: boolean; status?: number } = {},
) {
  const requests: Array<Record<string, unknown>> = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    requests.push(JSON.parse(raw));
    if (options.status) {
      res.writeHead(options.status, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            code: 'invalid_output_budget',
            message: 'Output budget must be at least 32',
          },
        }),
      );
      return;
    }
    const frames = budgetFrames(protocol, options.thinking !== false);
    if (options.truncate) frames.pop();
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(
      frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(''),
    );
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const parsed = parseCustomProviderSettings({
    gateway: {
      baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
      apiKey: 'test-key',
      protocol,
      model: 'check-model',
      models: [{ model: 'check-model', maxOutputTokens: 8192 }],
    },
  });
  expect(parsed.issues).toEqual([]);
  return { runtime: parsed.providers[0], requests };
}

// 【補足】「出力上限に達して終了した」ストリームを、各プロトコルの実際の SSE イベント形式で組み立てる。
// thinking=true なら思考テキストのイベントを 1 つ含める。終了理由はそれぞれ
// openai: finish_reason 'length' / responses: response.incomplete(max_output_tokens) / anthropic: stop_reason 'max_tokens'。
function budgetFrames(protocol: Protocol, thinking: boolean): unknown[] {
  switch (protocol) {
    case 'openai':
      return [
        {
          id: 'reply',
          choices: [
            {
              index: 0,
              delta: thinking
                ? { reasoning_content: 'Thinking' }
                : { role: 'assistant' },
              finish_reason: null,
            },
          ],
        },
        {
          id: 'reply',
          choices: [{ index: 0, delta: {}, finish_reason: 'length' }],
          usage: { completion_tokens: 16 },
        },
      ];
    case 'openai-responses':
      return [
        {
          type: 'response.created',
          response: { id: 'reply', model: 'check-model' },
        },
        ...(thinking
          ? [
              {
                type: 'response.reasoning_summary_text.delta',
                output_index: 0,
                item_id: 'reasoning-1',
                delta: 'Thinking',
              },
            ]
          : []),
        {
          type: 'response.incomplete',
          response: {
            id: 'reply',
            status: 'incomplete',
            incomplete_details: { reason: 'max_output_tokens' },
            usage: { output_tokens: 16 },
          },
        },
      ];
    case 'anthropic':
      return [
        {
          type: 'message_start',
          message: {
            id: 'reply',
            model: 'check-model',
            role: 'assistant',
            content: [],
            usage: { input_tokens: 1, output_tokens: 0 },
          },
        },
        ...(thinking
          ? [
              {
                type: 'content_block_start',
                index: 0,
                content_block: { type: 'thinking', thinking: '' },
              },
              {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'thinking_delta', thinking: 'Thinking' },
              },
              { type: 'content_block_stop', index: 0 },
            ]
          : []),
        {
          type: 'message_delta',
          delta: { stop_reason: 'max_tokens' },
          usage: { output_tokens: 16 },
        },
        { type: 'message_stop' },
      ];
    default:
      throw new Error(`Unsupported fixture protocol: ${protocol}`);
  }
}
