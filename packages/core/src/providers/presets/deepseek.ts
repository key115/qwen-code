/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AuthType } from '../../core/contentGenerator.js';
import type { ProviderConfig } from '../types.js';

// 【補足】このファイルの役割: DeepSeek（OpenAI 互換 API）のプロバイダープリセット定義。
// ユーザーが API キーを入力するだけで、baseUrl・環境変数名・モデル一覧が自動設定される。
// 【補足】このファイルは ../all-providers.ts の ALL_PROVIDERS に登録され、CLI の認証ダイアログ（AuthDialog）と
// プロバイダー設定ウィザード（packages/cli/src/ui/auth/）から参照される。各フィールドの意味は ../types.ts の ProviderConfig を参照。
// `: ProviderConfig` の型注釈により、オブジェクトリテラルのフィールドがコンパイル時に検証される。
export const deepseekProvider: ProviderConfig = {
  id: 'deepseek',
  label: 'DeepSeek API Key',
  description: 'Quick setup for DeepSeek (deepseek-flash, deepseek-v4-pro)',
  protocol: AuthType.USE_OPENAI,
  baseUrl: 'https://api.deepseek.com',
  envKey: 'DEEPSEEK_API_KEY',
  // 【補足】reasoning は推論（thinking）機能の宣言。profile 'deepseek-openai' は
  // DeepSeek 用の推論パラメータ変換（packages/core/src/core/deepseek-reasoning.ts、
  // packages/core/src/core/openaiContentGenerator/provider/deepseek.ts など）を選ぶ識別子。
  // efforts は選択可能な推論強度、defaultEffort は既定値、disableField は推論を無効化する際に
  // 送る API フィールド名（ここでは `thinking`）を表す。
  models: [
    {
      id: 'deepseek-v4-pro',
      contextWindowSize: 1000000,
      capabilities: {
        reasoning: {
          profile: 'deepseek-openai',
          thinking: true,
          efforts: ['low', 'high', 'max'],
          defaultEffort: 'high',
          disableField: 'thinking',
        },
      },
    },
    {
      id: 'deepseek-flash',
      capabilities: {
        reasoning: {
          profile: 'deepseek-openai',
          thinking: true,
          efforts: ['low', 'high', 'max'],
          defaultEffort: 'high',
          disableField: 'thinking',
        },
      },
      contextWindowSize: 1000000,
    },
  ],
  modelsEditable: true,
  modelNamePrefix: 'DeepSeek',
  documentationUrl: 'https://api-docs.deepseek.com/zh-cn/',
  uiGroup: 'third-party',
};
