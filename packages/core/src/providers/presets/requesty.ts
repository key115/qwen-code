/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AuthType } from '../../core/contentGenerator.js';
import type { ProviderConfig } from '../types.js';

// 【補足】このファイルの役割: Requesty（LLM ルーター / ゲートウェイ、OpenAI 互換 API）のプロバイダープリセット定義。
// 【補足】このファイルは ../all-providers.ts の ALL_PROVIDERS に登録され、CLI の認証ダイアログ（AuthDialog）と
// プロバイダー設定ウィザード（packages/cli/src/ui/auth/）から参照される。各フィールドの意味は ../types.ts の ProviderConfig を参照。
// 構造は ./openrouter.ts とほぼ同じ（ownsModel でのホスト判定、帰属ヘッダーの付与）。
export const REQUESTY_ENV_KEY = 'REQUESTY_API_KEY';
export const REQUESTY_BASE_URL = 'https://router.requesty.ai/v1';

export const requestyProvider: ProviderConfig = {
  id: 'requesty',
  label: 'Requesty',
  description:
    'Connect with a Requesty API key (get one from app.requesty.ai/api-keys)',
  protocol: AuthType.USE_OPENAI,
  baseUrl: REQUESTY_BASE_URL,
  envKey: REQUESTY_ENV_KEY,
  models: [
    { id: 'openai/gpt-4o-mini', contextWindowSize: 128000 },
    { id: 'openai/gpt-4o', contextWindowSize: 128000 },
  ],
  modelsEditable: true,
  modelNamePrefix: 'Requesty',
  // 【補足】環境変数名と baseUrl のホスト（*.requesty.ai）で、このプロバイダー所有のモデル設定かを判定する。
  ownsModel: (model) => {
    if (model.envKey !== REQUESTY_ENV_KEY) return false;
    try {
      const host = new URL(model.baseUrl ?? '').hostname;
      return host === 'router.requesty.ai' || host.endsWith('.requesty.ai');
    } catch {
      return false;
    }
  },
  // 【補足】Requesty に呼び出し元アプリ（Qwen Code）を伝える帰属ヘッダー。
  customHeaders: {
    'HTTP-Referer': 'https://github.com/QwenLM/qwen-code.git',
    'X-Title': 'Qwen Code',
  },
  documentationUrl: 'https://docs.requesty.ai',
  uiGroup: 'third-party',
};
