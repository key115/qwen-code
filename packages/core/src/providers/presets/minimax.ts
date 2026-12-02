/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AuthType } from '../../core/contentGenerator.js';
import type { ProviderConfig } from '../types.js';

// 【補足】このファイルの役割: MiniMax（OpenAI 互換 API）のプロバイダープリセット定義。
// 【補足】このファイルは ../all-providers.ts の ALL_PROVIDERS に登録され、CLI の認証ダイアログ（AuthDialog）と
// プロバイダー設定ウィザード（packages/cli/src/ui/auth/）から参照される。各フィールドの意味は ../types.ts の ProviderConfig を参照。
// baseUrl が配列（BaseUrlOption[]）なので、設定ウィザードで「International / China」の接続先を選ばせる。
// imageOnly: true のモデル（image-01 等）は画像生成専用で、通常のチャット用モデルとしては使われない。
export const minimaxProvider: ProviderConfig = {
  id: 'minimax',
  label: 'MiniMax API Key',
  description: 'Quick setup for MiniMax models',
  protocol: AuthType.USE_OPENAI,
  baseUrl: [
    {
      id: 'international',
      label: 'International',
      url: 'https://api.minimax.io/v1',
      documentationUrl: 'https://www.minimax.io/platform',
    },
    {
      id: 'china',
      label: 'China',
      url: 'https://api.minimaxi.com/v1',
      documentationUrl: 'https://platform.minimaxi.com',
    },
  ],
  envKey: 'MINIMAX_API_KEY',
  models: [
    {
      id: 'MiniMax-M3',
      contextWindowSize: 1000000,
      modalities: { image: true, video: true },
    },
    { id: 'MiniMax-M2.7', contextWindowSize: 204800 },
    { id: 'MiniMax-M2.7-highspeed', contextWindowSize: 204800 },
    { id: 'MiniMax-M2.5', contextWindowSize: 196608 },
    { id: 'MiniMax-M2.5-highspeed', contextWindowSize: 196608 },
    { id: 'image-01', imageOnly: true },
    { id: 'image-01-live', imageOnly: true },
  ],
  modelsEditable: true,
  modelNamePrefix: 'MiniMax',
  uiGroup: 'third-party',
};
