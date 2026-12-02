/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AuthType } from '../../core/contentGenerator.js';
import type { ProviderConfig } from '../types.js';

// 【補足】このファイルの役割: Z.AI（GLM シリーズ、OpenAI 互換 API）のプロバイダープリセット定義。
// 【補足】このファイルは ../all-providers.ts の ALL_PROVIDERS に登録され、CLI の認証ダイアログ（AuthDialog）と
// プロバイダー設定ウィザード（packages/cli/src/ui/auth/）から参照される。各フィールドの意味は ../types.ts の ProviderConfig を参照。
// baseUrl は通常の API キー用エンドポイントと Coding Plan（コーディング向け定額プラン）用エンドポイントから選ぶ。
export const zaiProvider: ProviderConfig = {
  id: 'zai',
  label: 'Z.AI API Key',
  description: 'Quick setup for Z.AI models',
  protocol: AuthType.USE_OPENAI,
  baseUrl: [
    {
      id: 'standard-api-key',
      label: 'Standard API Key',
      url: 'https://api.z.ai/api/paas/v4',
      documentationUrl: 'https://docs.z.ai/',
    },
    {
      id: 'coding-plan',
      label: 'Coding Plan',
      url: 'https://api.z.ai/api/coding/paas/v4',
      documentationUrl: 'https://docs.z.ai/',
    },
  ],
  envKey: 'ZAI_API_KEY',
  models: [
    { id: 'GLM-5.2', contextWindowSize: 1000000, enableThinking: true },
    { id: 'GLM-5.1', contextWindowSize: 204800, enableThinking: true },
    { id: 'GLM-5', contextWindowSize: 204800 },
    { id: 'GLM-5-Turbo', contextWindowSize: 204800 },
  ],
  modelsEditable: true,
  modelNamePrefix: 'Z.AI',
  uiGroup: 'third-party',
};
