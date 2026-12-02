/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AuthType } from '../../core/contentGenerator.js';
import type { ProviderConfig, ModelSpec } from '../types.js';

// 【補足】このファイルの役割: Alibaba Cloud ModelStudio の「Token Plan」（月次クレジット枠付きサブスクリプション、
// 個人版・チーム版あり、専用エンドポイント）のプロバイダープリセット定義。
// ../all-providers.ts の ALL_PROVIDERS に登録され、CLI の認証ダイアログ（uiGroup: 'alibaba'）に表示される。
// 関連: ./alibaba-standard.ts（従量課金）、./alibaba-coding-plan.ts（Coding Plan）。

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
//
// 日本語
// 定数の定義

export const TOKEN_PLAN_ENV_KEY = 'BAILIAN_TOKEN_PLAN_API_KEY';
export const TOKEN_PLAN_CHINA_BASE_URL =
  'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1';
export const TOKEN_PLAN_GLOBAL_BASE_URL =
  'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1';
// 【補足】TOKEN_PLAN_BASE_URL は中国リージョンの別名。../index.ts から公開されており、
// 【推測】リージョン選択が導入される前の単一 URL 定数との互換のために残されている。
export const TOKEN_PLAN_BASE_URL = TOKEN_PLAN_CHINA_BASE_URL;

// 【補足】Token Plan で利用できるモデルの静的一覧（supportsModelDiscovery: true のため、
// `/models` から取得できればそちらが優先される。../model-discovery.ts 参照）。
// 推論設定の読み方は ./alibaba-standard.ts と同じ（toggleOnly 系 / efforts 系、canDisable: false は思考必須）。
const TOKEN_PLAN_MODELS: ModelSpec[] = [
  {
    id: 'qwen3.7-plus',
    capabilities: {
      reasoning: {
        thinking: true,
        toggleOnly: true,
        disableField: 'enable_thinking',
      },
    },
    contextWindowSize: 1000000,
    enableThinking: true,
    modalities: { image: true, video: true },
  },
  {
    id: 'qwen3.6-plus',
    capabilities: {
      reasoning: {
        thinking: true,
        toggleOnly: true,
        disableField: 'enable_thinking',
      },
    },
    contextWindowSize: 1000000,
    enableThinking: true,
    modalities: { image: true, video: true },
  },
  {
    id: 'qwen3.7-max',
    capabilities: {
      reasoning: {
        thinking: true,
        toggleOnly: true,
        disableField: 'enable_thinking',
      },
    },
    contextWindowSize: 1000000,
    enableThinking: true,
  },
  {
    id: 'qwen4-max',
    capabilities: {
      reasoning: {
        thinking: true,
        efforts: ['low', 'high', 'xhigh'],
        defaultEffort: 'high',
        disableField: 'reasoning_effort',
      },
    },
    contextWindowSize: 1000000,
    modalities: { image: true, video: true },
  },
  {
    id: 'qwen3.8-max',
    capabilities: {
      reasoning: {
        thinking: true,
        efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        defaultEffort: 'xhigh',
        disableField: 'reasoning_effort',
      },
    },
    contextWindowSize: 1000000,
    modalities: { image: true, video: true },
  },
  {
    id: 'qwen3.6-flash',
    capabilities: {
      reasoning: {
        thinking: true,
        toggleOnly: true,
        disableField: 'enable_thinking',
      },
    },
    contextWindowSize: 1000000,
    enableThinking: true,
  },
  {
    id: 'deepseek-v4-pro',
    capabilities: {
      reasoning: {
        thinking: true,
        efforts: ['high', 'max'],
        defaultEffort: 'high',
        disableField: 'enable_thinking',
      },
    },
    contextWindowSize: 1000000,
  },
  {
    id: 'deepseek-v4-flash-0731',
    capabilities: {
      reasoning: {
        thinking: true,
        efforts: ['low', 'high', 'max'],
        defaultEffort: 'high',
        disableField: 'enable_thinking',
      },
    },
    contextWindowSize: 1000000,
  },
  {
    id: 'deepseek-v4.1-flash',
    capabilities: {
      reasoning: {
        thinking: true,
        efforts: ['low', 'high', 'max'],
        defaultEffort: 'high',
        disableField: 'enable_thinking',
      },
    },
    contextWindowSize: 1000000,
    modalities: { image: true },
  },
  {
    id: 'deepseek-v4.1-flash-1017',
    capabilities: {
      reasoning: {
        thinking: true,
        efforts: ['low', 'high', 'max'],
        defaultEffort: 'high',
        disableField: 'enable_thinking',
      },
    },
    contextWindowSize: 1000000,
    modalities: { image: true },
  },
  {
    id: 'kimi-k2.7-code',
    capabilities: {
      reasoning: {
        thinking: true,
        toggleOnly: true,
        canDisable: false,
        disableField: 'enable_thinking',
      },
    },
    contextWindowSize: 262144,
    enableThinking: true,
    modalities: { image: true, video: true },
    thinkingMandatory: true,
  },
  {
    id: 'kimi-k2.6',
    capabilities: {
      reasoning: {
        thinking: true,
        toggleOnly: true,
        disableField: 'enable_thinking',
      },
    },
    contextWindowSize: 262144,
    enableThinking: true,
  },
  {
    id: 'kimi-k2.5',
    capabilities: {
      reasoning: {
        thinking: true,
        toggleOnly: true,
        disableField: 'enable_thinking',
      },
    },
    contextWindowSize: 262144,
    enableThinking: true,
    modalities: { image: true, video: true },
  },
  {
    id: 'glm-5.3',
    capabilities: {
      reasoning: {
        thinking: true,
        toggleOnly: true,
        canDisable: false,
        disableField: 'enable_thinking',
      },
    },
    contextWindowSize: 1000000,
    enableThinking: true,
    thinkingMandatory: true,
  },
  {
    id: 'glm-5.2',
    capabilities: {
      reasoning: {
        thinking: true,
        toggleOnly: true,
        disableField: 'enable_thinking',
      },
    },
    contextWindowSize: 1000000,
    enableThinking: true,
  },
  {
    id: 'glm-5.1',
    capabilities: {
      reasoning: {
        thinking: true,
        toggleOnly: true,
        disableField: 'enable_thinking',
      },
    },
    contextWindowSize: 202752,
    enableThinking: true,
  },
  {
    id: 'glm-5',
    capabilities: {
      reasoning: {
        thinking: true,
        toggleOnly: true,
        disableField: 'enable_thinking',
      },
    },
    contextWindowSize: 202752,
    enableThinking: true,
  },
  {
    id: 'MiniMax-M2.5',
    capabilities: {
      reasoning: {
        thinking: true,
        toggleOnly: true,
        canDisable: false,
        disableField: 'enable_thinking',
      },
    },
    contextWindowSize: 196608,
    enableThinking: true,
    thinkingMandatory: true,
  },
  {
    id: 'qwen3.8-flash',
    contextWindowSize: 1000000,
    capabilities: {
      reasoning: {
        thinking: true,
        efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        defaultEffort: 'xhigh',
        disableField: 'reasoning_effort',
      },
    },
    modalities: { image: true, video: true },
  },
  {
    id: 'deepseek-v4-pro-0813',
    contextWindowSize: 1000000,
    capabilities: {
      reasoning: {
        thinking: true,
        efforts: ['low', 'high', 'max'],
        defaultEffort: 'high',
        disableField: 'enable_thinking',
      },
    },
  },
];

// ---------------------------------------------------------------------------
// Provider config
// ---------------------------------------------------------------------------
//
// 日本語
// プロバイダー設定

export const tokenPlanProvider: ProviderConfig = {
  id: 'token-plan',
  label: 'Token Plan',
  description:
    'Subscription with a monthly Credit quota · Dedicated endpoint (Personal and Team editions)',
  protocol: AuthType.USE_OPENAI,
  baseUrl: [
    {
      id: 'cn-beijing',
      label: 'China (Beijing)',
      url: TOKEN_PLAN_CHINA_BASE_URL,
      documentationUrl:
        'https://bailian.console.aliyun.com/cn-beijing?tab=doc#/doc/?type=model&url=3028856',
    },
    {
      id: 'ap-southeast-1',
      label: 'Singapore (International)',
      url: TOKEN_PLAN_GLOBAL_BASE_URL,
      documentationUrl:
        'https://modelstudio.console.alibabacloud.com/ap-southeast-1?tab=doc#/doc/?type=model',
    },
  ],
  envKey: TOKEN_PLAN_ENV_KEY,
  models: TOKEN_PLAN_MODELS,
  modelsEditable: true,
  supportsModelDiscovery: true,
  modelNamePrefix: (baseUrl) =>
    baseUrl === TOKEN_PLAN_GLOBAL_BASE_URL
      ? 'ModelStudio Token Plan for Global/Intl'
      : 'ModelStudio Token Plan',
  // 【補足】環境変数名が一致し、かつ「baseUrl がどちらかのリージョン」または「表示名が
  // `[ModelStudio Token Plan]` で始まる」モデル設定を、このプロバイダー所有とみなす。
  // 表示名による判定は、baseUrl がユーザーにより変更された既存エントリも再インストール時に置き換えられるようにするため【推測】。
  ownsModel: (model) =>
    model.envKey === TOKEN_PLAN_ENV_KEY &&
    ((typeof model.baseUrl === 'string' &&
      (model.baseUrl === TOKEN_PLAN_CHINA_BASE_URL ||
        model.baseUrl === TOKEN_PLAN_GLOBAL_BASE_URL)) ||
      (typeof model.name === 'string' &&
        model.name.startsWith('[ModelStudio Token Plan]'))),
  // Same server-side search tools as the Standard endpoints, billed against
  // the plan's quota (probe 2026-09-08: `web_search` + `web_extractor` both
  // execute and are reported under `usage.x_tools`).
  //
  // 日本語
  // Standard エンドポイントと同じサーバー側の検索ツールで、プランの利用枠から消費されます。
  // 2026年9月8日の確認では `web_search` と `web_extractor` の両方が
  // 実行され、`usage.x_tools` に計上されました。
  webSearch: { backend: 'dashscope' },
  uiGroup: 'alibaba',
  uiLabels: { flowTitle: 'Alibaba ModelStudio', baseUrlStepTitle: 'Region' },
};
