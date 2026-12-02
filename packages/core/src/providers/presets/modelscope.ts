/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AuthType } from '../../core/contentGenerator.js';
import type { ProviderConfig } from '../types.js';

// 【補足】このファイルの役割: ModelScope（魔搭）の API 推論サービス（OpenAI 互換）のプロバイダープリセット定義。
// 【補足】このファイルは ../all-providers.ts の ALL_PROVIDERS に登録され、CLI の認証ダイアログ（AuthDialog）と
// プロバイダー設定ウィザード（packages/cli/src/ui/auth/）から参照される。各フィールドの意味は ../types.ts の ProviderConfig を参照。
// モデル ID は ModelScope 上の「組織名/モデル名」形式。modelsEditable: true なのでユーザーがモデルを追加・削除できる。
export const modelscopeProvider: ProviderConfig = {
  id: 'modelscope',
  label: 'ModelScope API Key',
  description: 'Quick setup for ModelScope API Inference',
  protocol: AuthType.USE_OPENAI,
  baseUrl: 'https://api-inference.modelscope.cn/v1',
  envKey: 'MODELSCOPE_API_KEY',
  models: [
    {
      id: 'deepseek-ai/DeepSeek-V4-Flash',
      contextWindowSize: 1000000,
      enableThinking: true,
    },
    {
      id: 'Qwen/Qwen3.5-397B-A17B',
      contextWindowSize: 1000000,
      enableThinking: true,
    },
    {
      id: 'ZhipuAI/GLM-5.1',
      contextWindowSize: 1000000,
      enableThinking: true,
    },
  ],
  modelsEditable: true,
  modelNamePrefix: 'ModelScope',
  documentationUrl:
    'https://modelscope.cn/docs/model-service/API-Inference/intro',
  uiGroup: 'third-party',
};
