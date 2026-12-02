/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AuthType } from '../../core/contentGenerator.js';
import type { ProviderConfig } from '../types.js';

// 【補足】このファイルの役割: Kimi（Moonshot AI、OpenAI 互換 API）のプロバイダープリセット定義。
// 【補足】このファイルは ../all-providers.ts の ALL_PROVIDERS に登録され、CLI の認証ダイアログ（AuthDialog）と
// プロバイダー設定ウィザード（packages/cli/src/ui/auth/）から参照される。各フィールドの意味は ../types.ts の ProviderConfig を参照。
// baseUrl は International / China の 2 つから選択する。
// reasoning の書き方は 2 通り: efforts（推論強度の段階を選べる）と toggleOnly: true（オン/オフのみ）。
// canDisable: false と thinkingMandatory: true は「思考を無効化できないモデル」であることを表し、
// 無効化用のフィールドをリクエストに付けないようにする。
export const moonshotProvider: ProviderConfig = {
  id: 'moonshot',
  label: 'Kimi (Moonshot AI) API Key',
  description: 'Quick setup for Kimi models',
  protocol: AuthType.USE_OPENAI,
  baseUrl: [
    {
      id: 'international',
      label: 'International',
      url: 'https://api.moonshot.ai/v1',
      documentationUrl: 'https://platform.kimi.ai/docs',
    },
    {
      id: 'china',
      label: 'China',
      url: 'https://api.moonshot.cn/v1',
      documentationUrl: 'https://platform.moonshot.cn/docs',
    },
  ],
  envKey: 'MOONSHOT_API_KEY',
  models: [
    {
      id: 'kimi-k3',
      capabilities: {
        reasoning: {
          thinking: true,
          efforts: ['low', 'high', 'max'],
          defaultEffort: 'max',
          canDisable: false,
          disableField: 'reasoning_effort',
        },
      },
      contextWindowSize: 1000000,
      // K3 always thinks: the API exposes `reasoning_effort` but no way to
      // turn thinking off, so never emit a disable shape on the wire.
      //
      // 日本語
      // K3 は常に思考を行います。API は `reasoning_effort` を公開しますが、無効にする方法はありません。
      // そのため、無効化を表す形式はリクエストに含めません。
      thinkingMandatory: true,
      modalities: { image: true, video: true },
    },
    {
      id: 'kimi-k2.7-code',
      capabilities: {
        reasoning: {
          thinking: true,
          toggleOnly: true,
          canDisable: false,
          disableField: 'thinking',
        },
      },
      contextWindowSize: 262144,
      modalities: { image: true, video: true },
      thinkingMandatory: true,
    },
    {
      id: 'kimi-k2.7-code-highspeed',
      capabilities: {
        reasoning: {
          thinking: true,
          toggleOnly: true,
          canDisable: false,
          disableField: 'thinking',
        },
      },
      contextWindowSize: 262144,
      modalities: { image: true, video: true },
      thinkingMandatory: true,
    },
    {
      id: 'kimi-k2.6',
      capabilities: {
        reasoning: {
          thinking: true,
          toggleOnly: true,
          disableField: 'thinking',
        },
      },
      contextWindowSize: 262144,
      modalities: { image: true, video: true },
    },
  ],
  modelsEditable: true,
  modelNamePrefix: 'Kimi',
  uiGroup: 'third-party',
};
