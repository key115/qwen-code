/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it } from 'vitest';
import { CerebrasOpenAICompatibleProvider } from './cerebras.js';
import {
  createReasoningRequest,
  expectOutboundRequest,
  expectReasoningReplay,
} from './test-utils/reasoning-wire-contract.js';

// 【補足】このファイルの役割: ./cerebras.ts（CerebrasOpenAICompatibleProvider）のテスト。
// Cerebras の API は入力メッセージ中の非標準フィールド `reasoning_content`（思考テキスト）を
// HTTP 400 で拒否するため、送信直前にそれを取り除くことを検証する（issue #11045）。
// 共通の検証ロジックは ./test-utils/reasoning-wire-contract.ts にあり、
// Mistral / Fireworks のテストも同じヘルパーを使う。

// 【補足】基準となるプロバイダー設定と、期待されるアシスタントメッセージの 2 形:
// - stripped: reasoning_content を除去済み（Cerebras 向けの期待値）
// - preserved: reasoning_content を保持（Cerebras 以外向けの期待値）
// `'assistant' as const` はリテラル型に固定する指定（string に広がらず 'assistant' 型になる）。
const config = {
  apiKey: 'test-api-key',
  baseUrl: 'https://api.cerebras.ai/v1',
  model: 'qwen-3.8-27b',
};
const stripped = {
  role: 'assistant' as const,
  content: 'Hey! How can I help?',
};
const preserved = { ...stripped, reasoning_content: 'The user said test.' };

// 【補足】determineProvider() がホスト名からどのプロバイダーを選び、送信メッセージを
// どう整形するかをケース表で検証する。expectOutboundRequest は
// 「アシスタントメッセージが期待形になる」「元のリクエストを変更しない」の 2 点を確認する。
// ケース:
// 1. api.cerebras.ai → 除去  2. サブドメイン → 除去（モデル名に依存しない）
// 3. api.cerebras.ai.evil.example → 保持（ホスト名の完全一致/サフィックス一致でなりすましを防ぐ）
// 4. OpenAI 公式 → 保持
describe('Cerebras provider outbound compatibility filtering', () => {
  // 【補足】`] as const)` で配列をタプル型に固定し、各要素の型をコールバック引数に正しく伝えている。
  it.each([
    [
      'strips reasoning_content from outgoing requests for api.cerebras.ai without mutating the source history',
      'https://api.cerebras.ai/v1',
      'qwen-3.8-27b',
      stripped,
    ],
    [
      'strips reasoning_content for Cerebras subdomains',
      'https://proxy.api.cerebras.ai/v1',
      'gpt-oss-120b',
      stripped,
    ],
    [
      'does not treat hostile hostnames containing api.cerebras.ai as Cerebras',
      'https://api.cerebras.ai.evil.example/v1',
      'gpt-4o',
      preserved,
    ],
    [
      'preserves reasoning_content for non-Cerebras OpenAI-compatible providers',
      'https://api.openai.com/v1',
      'gpt-4o',
      preserved,
    ],
  ] as const)('%s', (_title, baseUrl, model, expectedAssistant) => {
    expectOutboundRequest(
      { ...config, baseUrl, model },
      createReasoningRequest(config.model),
      expectedAssistant,
    );
  });
});

// 【補足】ローカルに立てた HTTP サーバー（reasoning_content を含むと 400 を返す厳格な
// Cerebras 風エンドポイント）に対し、OpenAIContentGenerator 経由で 2 ターンの会話を実際に送る
// 統合寄りのテスト。履歴 → 変換器 → プロバイダー → 送信（wire）の全経路で
// 思考テキストが送られないこと、2 ターン目も成功することを確認する。
describe('multi-turn against a Cerebras-like strict endpoint (issue #11045)', () => {
  it('replays reasoning history on follow-up turns without shipping reasoning_content', async () => {
    await expectReasoningReplay(
      CerebrasOpenAICompatibleProvider,
      config,
      'reasoning_content',
      stripped,
    );
  });
});
