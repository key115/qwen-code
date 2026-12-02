/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, vi } from 'vitest';
import type { ContentGeneratorConfig } from '../../contentGenerator.js';
import {
  createCliConfig,
  createReasoningRequest,
  expectOutboundRequest,
} from './test-utils/reasoning-wire-contract.js';

// 【補足】このファイルの役割: ./mistral.ts（MistralOpenAICompatibleProvider）のテスト。
// Mistral の API は入力メッセージ中の非標準フィールド `reasoning_content` を受け付けないため、
// 送信直前に除去することを検証する。Mistral はホスト名（api.mistral.ai）に加え、
// モデル名マーカー（mistral / mixtral / codestral 等）でも判定される点が Cerebras と異なる。
// 共通ヘルパーは ./test-utils/reasoning-wire-contract.ts。

// 【補足】stripped は除去後、preserved は保持時の期待アシスタントメッセージ。
// createRequest は「Say OK」→ アシスタント応答（思考付き）→「Say OK again」の 3 メッセージを作る。
const config = {
  apiKey: 'test-api-key',
  baseUrl: 'https://api.mistral.ai/v1',
  model: 'mistral-large-latest',
};
const stripped = { role: 'assistant' as const, content: 'OK' };
const preserved = {
  ...stripped,
  reasoning_content: 'User asked for a short response.',
};
const createRequest = () =>
  createReasoningRequest(config.model, preserved, 'Say OK', 'Say OK again');

// 【補足】ケース表:
// 1. api.mistral.ai → モデル名に関係なく除去
// 2. 独自 baseUrl でもモデル名が Mistral 系（大文字小文字は無視）→ 除去
// 3. OpenAI 公式 + gpt-4o → 保持
// 4. api.mistral.ai.evil.example → 保持（ホスト名のなりすましを Mistral 扱いしない）
describe('Mistral provider outbound compatibility filtering', () => {
  it.each([
    [
      'strips reasoning_content from outgoing requests for api.mistral.ai without mutating the source history',
      'https://api.mistral.ai/v1',
      'strict-chat-alias',
      stripped,
    ],
    [
      'also strips reasoning_content when a Mistral model is served behind a custom base URL',
      'https://strict-proxy.example.com/v1',
      'Mistral-Large-Latest',
      stripped,
    ],
    [
      'preserves reasoning_content for non-Mistral OpenAI-compatible providers',
      'https://api.openai.com/v1',
      'gpt-4o',
      preserved,
    ],
    [
      'does not treat hostile hostnames containing api.mistral.ai as Mistral',
      'https://api.mistral.ai.evil.example/v1',
      'gpt-4o',
      preserved,
    ],
  ] as const)('%s', (_title, baseUrl, model, expectedAssistant) => {
    expectOutboundRequest(
      { ...config, baseUrl, model },
      createRequest(),
      expectedAssistant,
    );
  });

  // 【補足】例外ケース: モデル名が Mistral 系でも、公式ホストではないゲートウェイで、かつ
  // 解決済みモデル設定（getResolvedModelConfig）が推論プロファイル 'deepseek-openai' を
  // 宣言している場合は、reasoning_content を除去しない。DeepSeek 形式は思考履歴の再送を
  // 必要とするため、名前だけで Mistral 扱いして消すと会話が壊れるのを防ぐ。
  // vi.fn().mockReturnValue(...) で Config のメソッドを差し替え、宣言済み capabilities を注入している。
  it('preserves declared DeepSeek history on a Mistral-named gateway alias', () => {
    const cliConfig = createCliConfig();
    cliConfig.getResolvedModelConfig = vi.fn().mockReturnValue({
      capabilities: {
        reasoning: {
          profile: 'deepseek-openai',
          efforts: ['high', 'max'],
          defaultEffort: 'high',
        },
      },
    });
    expectOutboundRequest(
      {
        ...config,
        baseUrl: 'https://gateway.example/v1',
        authType: 'openai' as ContentGeneratorConfig['authType'],
      },
      createRequest(),
      preserved,
      cliConfig,
      'prompt',
    );
  });
});
