/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AuthType } from '../../core/contentGenerator.js';
import type { ProviderConfig } from '../types.js';

// 【補足】このファイルの役割: OpenRouter（複数社のモデルを OpenAI 互換 API で中継するゲートウェイ）のプロバイダープリセット定義。
// 【補足】このファイルは ../all-providers.ts の ALL_PROVIDERS に登録され、CLI の認証ダイアログ（AuthDialog）と
// プロバイダー設定ウィザード（packages/cli/src/ui/auth/）から参照される。各フィールドの意味は ../types.ts の ProviderConfig を参照。
// 定数 OPENROUTER_ENV_KEY / OPENROUTER_BASE_URL は ../index.ts から公開 API として再エクスポートされる。
export const OPENROUTER_ENV_KEY = 'OPENROUTER_API_KEY';
export const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';

export const openRouterProvider: ProviderConfig = {
  id: 'openrouter',
  label: 'OpenRouter',
  description:
    'Connect with an OpenRouter API key (get one from openrouter.ai/keys)',
  protocol: AuthType.USE_OPENAI,
  baseUrl: OPENROUTER_BASE_URL,
  envKey: OPENROUTER_ENV_KEY,
  models: [
    { id: 'z-ai/glm-4.5-air:free', contextWindowSize: 128000 },
    { id: 'openai/gpt-oss-120b:free', contextWindowSize: 131072 },
  ],
  modelsEditable: true,
  modelNamePrefix: 'OpenRouter',
  // 【補足】ownsModel: 既存のモデル設定がこのプロバイダーのものかを判定する。
  // 再インストール時にどのモデルを置き換えるかの判断に使う。環境変数名が一致し、
  // かつ baseUrl のホストが openrouter.ai（またはそのサブドメイン）であることを条件とする。
  // baseUrl が不正な URL の場合は `new URL()` が例外を投げるので catch して false にする。
  ownsModel: (model) => {
    if (model.envKey !== OPENROUTER_ENV_KEY) return false;
    try {
      const host = new URL(model.baseUrl ?? '').hostname;
      return host === 'openrouter.ai' || host.endsWith('.openrouter.ai');
    } catch {
      return false;
    }
  },
  // 【補足】OpenRouter が呼び出し元アプリを識別（ランキング表示など）するための帰属（attribution）ヘッダー。
  customHeaders: {
    'HTTP-Referer': 'https://github.com/QwenLM/qwen-code.git',
    'X-OpenRouter-Title': 'Qwen Code',
  },
  documentationUrl: 'https://openrouter.ai/docs',
  uiGroup: 'third-party',
};
