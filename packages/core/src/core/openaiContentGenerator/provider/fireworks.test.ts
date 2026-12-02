/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it } from 'vitest';
import { FireworksOpenAICompatibleProvider } from './fireworks.js';
import {
  createReasoningRequest,
  expectOutboundRequest,
  expectReasoningReplay,
} from './test-utils/reasoning-wire-contract.js';

// 【補足】このファイルの役割: ./fireworks.ts（FireworksOpenAICompatibleProvider）のテスト。
// 既定プロバイダー（./default.ts）は qwen3 系モデル向けに思考テキスト `reasoning_content` を
// `reasoning` フィールドにも複製（ミラー）するが、Fireworks の API は未知フィールド
// `reasoning` を "extra_forbidden" で拒否する（issue #11657）。そのため Fireworks 宛てでは
// ミラーされた `reasoning` だけを取り除き、`reasoning_content` は残すことを検証する。
// 共通ヘルパーは ./test-utils/reasoning-wire-contract.ts。

// 【補足】期待値の 2 形:
// - preserved: reasoning_content のみ（Fireworks 向けの期待値）
// - mirrored: reasoning_content と同じ値の reasoning も付く（既定プロバイダーの挙動）
const config = {
  apiKey: 'test-api-key',
  baseUrl: 'https://api.fireworks.ai/inference/v1',
  model: 'accounts/fireworks/models/qwen3p8-max',
};
const preserved = {
  role: 'assistant' as const,
  content: 'Hey! How can I help?',
  reasoning_content: 'The user said test.',
};
const mirrored = { ...preserved, reasoning: 'The user said test.' };

// 【補足】ホスト名ごとのプロバイダー選択と送信メッセージの形をケース表で検証する。
// 1. api.fireworks.ai → ミラー除去（元の履歴は変更しない）
// 2. Fireworks のサブドメイン → ミラー除去
// 3. api.fireworks.ai.evil.example → 既定プロバイダー扱いでミラーのまま（なりすまし防止）
// 4. Fireworks 以外の qwen3 系エンドポイント → 従来どおりミラーする（既存挙動の回帰防止）
describe('Fireworks provider reasoning-mirror suppression (issue #11657)', () => {
  it.each([
    [
      'drops the mirrored reasoning field for api.fireworks.ai while preserving reasoning_content, without mutating the source history',
      'https://api.fireworks.ai/inference/v1',
      'accounts/fireworks/models/qwen3p8-max',
      preserved,
    ],
    [
      'drops the mirrored reasoning field for Fireworks subdomains',
      'https://inference.api.fireworks.ai/v1',
      'accounts/fireworks/models/qwen3p8-max',
      preserved,
    ],
    [
      'does not treat hostile hostnames containing api.fireworks.ai as Fireworks',
      'https://api.fireworks.ai.evil.example/v1',
      'accounts/fireworks/models/qwen3p8-max',
      mirrored,
    ],
    [
      'leaves non-Fireworks qwen3 endpoints mirroring as before',
      'https://api.openai.com/v1',
      'accounts/other-vendor/models/qwen3-something',
      mirrored,
    ],
  ] as const)('%s', (_title, baseUrl, model, expectedAssistant) => {
    expectOutboundRequest(
      { ...config, baseUrl, model },
      createReasoningRequest(config.model),
      expectedAssistant,
    );
  });

  // 【補足】除去するのは「reasoning_content と同じ値の複製」だけ。値が異なる reasoning は
  // 呼び出し側が意図して付けた正規のフィールドとみなし、そのまま送ることを検証する。
  it('keeps an explicit reasoning field that differs from reasoning_content', () => {
    const assistant = { ...preserved, reasoning: 'Canonical reasoning field' };
    expectOutboundRequest(
      config,
      createReasoningRequest(config.model, assistant),
      { ...preserved, reasoning: 'Canonical reasoning field' },
    );
  });
});

// 【補足】ローカル HTTP サーバー（アシスタントメッセージに reasoning があると 400 を返す
// Fireworks 風エンドポイント）に対し、OpenAIContentGenerator で 2 ターンの会話を送り、
// 2 ターン目でも reasoning が送られず成功することを確認する統合寄りのテスト。
describe('tool-call continuation against a Fireworks-like strict endpoint (issue #11657)', () => {
  it('continues a qwen3 tool-call conversation without shipping the mirrored reasoning field', async () => {
    await expectReasoningReplay(
      FireworksOpenAICompatibleProvider,
      config,
      'reasoning',
      preserved,
    );
  });
});
