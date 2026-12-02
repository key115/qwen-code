/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AuthType } from '../../core/contentGenerator.js';
import type { ProviderConfig } from '../types.js';

// 【補足】このファイルの役割: xAI Grok（OpenAI 互換 API）のプロバイダープリセット定義。
// 【補足】このファイルは ../all-providers.ts の ALL_PROVIDERS に登録され、CLI の認証ダイアログ（AuthDialog）と
// プロバイダー設定ウィザード（packages/cli/src/ui/auth/）から参照される。各フィールドの意味は ../types.ts の ProviderConfig を参照。
// GROK_ENV_KEY / GROK_BASE_URL は ../index.ts から個別に再エクスポートされ、他モジュールから参照できる定数。
export const GROK_ENV_KEY = 'XAI_API_KEY';
export const GROK_BASE_URL = 'https://api.x.ai/v1';

export const grokProvider: ProviderConfig = {
  id: 'grok',
  label: 'Grok (xAI) API Key',
  description: 'Quick setup for xAI Grok chat & code models',
  protocol: AuthType.USE_OPENAI,
  baseUrl: GROK_BASE_URL,
  envKey: GROK_ENV_KEY,
  // xAI's API follows the standard OpenAI format. Grok models reason by
  // default (grok-4.5 exposes an optional reasoning_effort knob, default
  // high) and have no Qwen-style enable_thinking toggle, so the preset
  // carries only each model's context window.
  //
  // 日本語
  // xAI の API は標準の OpenAI 形式に従います。Grok のモデルは
  // 既定で推論を行います。grok-4.5 では任意の reasoning_effort があり、既定は high です。
  // Qwen のような enable_thinking の切り替えはないため、
  // プリセットに含めるのは各モデルのコンテキストウィンドウだけです。
  models: [
    { id: 'grok-4.5', contextWindowSize: 500000 },
    { id: 'grok-4.3', contextWindowSize: 1000000 },
    { id: 'grok-4.20-0309-reasoning', contextWindowSize: 1000000 },
    { id: 'grok-4.20-0309-non-reasoning', contextWindowSize: 1000000 },
    { id: 'grok-4.20-multi-agent-0309', contextWindowSize: 1000000 },
    { id: 'grok-build-0.1', contextWindowSize: 262144 },
  ],
  modelsEditable: true,
  modelNamePrefix: 'Grok',
  documentationUrl: 'https://docs.x.ai/docs',
  uiGroup: 'third-party',
};
