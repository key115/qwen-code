/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AuthType } from '../../core/contentGenerator.js';
import type { ProviderConfig } from '../types.js';

// 【補足】このファイルの役割: Idealab（Alibaba 社内向け LLM サービス、OpenAI 互換 API）のプロバイダープリセット定義。
// 【補足】このファイルは ../all-providers.ts の ALL_PROVIDERS に登録され、CLI の認証ダイアログ（AuthDialog）と
// プロバイダー設定ウィザード（packages/cli/src/ui/auth/）から参照される。各フィールドの意味は ../types.ts の ProviderConfig を参照。
// enableThinking はモデルの思考（推論）モードを既定で有効にする指定、modalities は画像・動画入力への対応を表す。
// `bailian/...` の ID は Idealab 経由で百炼（Bailian）上のモデルを呼ぶ際の名前。
export const idealabProvider: ProviderConfig = {
  id: 'idealab',
  label: 'Idealab API Key',
  description:
    'Alibaba internal LLM service (Qwen3.6-Plus-DogFooding, DeepSeek V4, Kimi K2.6)',
  protocol: AuthType.USE_OPENAI,
  baseUrl: 'https://idealab.alibaba-inc.com/api/openai/v1',
  envKey: 'IDEALAB_API_KEY',
  models: [
    {
      id: 'Qwen3.6-Plus-DogFooding',
      contextWindowSize: 1000000,
      enableThinking: true,
      modalities: { image: true, video: true },
    },
    {
      id: 'bailian/deepseek-v4-pro',
      contextWindowSize: 1000000,
      enableThinking: true,
    },
    {
      id: 'bailian/deepseek-v4-flash',
      contextWindowSize: 1000000,
      enableThinking: true,
    },
    {
      id: 'bailian/kimi-k2.6',
      contextWindowSize: 262144,
      enableThinking: true,
    },
  ],
  modelsEditable: true,
  modelNamePrefix: 'Idealab',
  uiGroup: 'third-party',
};
