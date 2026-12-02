/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AuthType } from '../../core/contentGenerator.js';
import type { ProviderConfig, ModelSpec } from '../types.js';

// 【補足】このファイルの役割: Alibaba Cloud ModelStudio（百炼 / DashScope）の「Coding Plan」
// （個人開発者向けの週次クォータ付き定額プラン）のプロバイダープリセット定義。
// ../all-providers.ts の ALL_PROVIDERS に登録され、CLI の認証ダイアログ（uiGroup: 'alibaba'）に表示される。
// Coding Plan 専用の API キー（`sk-sp-` で始まる）と専用エンドポイント（coding*.dashscope.aliyuncs.com）を使う点が
// 通常の従量課金 API（./alibaba-standard.ts）との違い。

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
//
// 日本語
// 定数の定義

// 【補足】API キーを保存・参照する環境変数名と、中国（北京）/ 国際（シンガポール）の 2 リージョンのエンドポイント。
export const CODING_PLAN_ENV_KEY = 'BAILIAN_CODING_PLAN_API_KEY';
export const CODING_PLAN_CHINA_BASE_URL =
  'https://coding.dashscope.aliyuncs.com/v1';
export const CODING_PLAN_GLOBAL_BASE_URL =
  'https://coding-intl.dashscope.aliyuncs.com/v1';

// 【補足】Coding Plan で利用できるモデルの静的一覧。supportsModelDiscovery: true なので、
// 設定時に `/models` から取得できればその結果が優先され（../model-discovery.ts）、失敗時にこの一覧が使われる。
// toggleOnly: true + disableField: 'enable_thinking' は Qwen 系の「enable_thinking で思考をオン/オフするだけ」の推論方式を表す。
const MODELSTUDIO_MODELS: ModelSpec[] = [
  {
    id: 'qwen3.5-plus',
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
    description: 'Currently available to Pro subscribers only.',
    contextWindowSize: 1000000,
    enableThinking: true,
    modalities: { image: true, video: true },
  },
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
  },
  { id: 'glm-5', contextWindowSize: 202752, enableThinking: true },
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
  { id: 'MiniMax-M2.5', contextWindowSize: 196608, enableThinking: true },
  { id: 'qwen3-coder-plus', contextWindowSize: 1000000 },
  { id: 'qwen3-coder-next', contextWindowSize: 262144 },
  {
    id: 'qwen3-max-2026-01-23',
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
  { id: 'glm-4.7', contextWindowSize: 202752, enableThinking: true },
];

// ---------------------------------------------------------------------------
// Provider config
// ---------------------------------------------------------------------------
//
// 日本語
// プロバイダー設定

export const codingPlanProvider: ProviderConfig = {
  id: 'coding-plan',
  label: 'Coding Plan',
  description: 'For individual developers · Weekly quota included',
  protocol: AuthType.USE_OPENAI,
  baseUrl: [
    {
      id: 'aliyun',
      label: 'China (Beijing)',
      url: CODING_PLAN_CHINA_BASE_URL,
      documentationUrl: 'https://help.aliyun.com/zh/model-studio/coding-plan',
    },
    {
      id: 'alibabacloud',
      label: 'Singapore (International)',
      url: CODING_PLAN_GLOBAL_BASE_URL,
      documentationUrl:
        'https://www.alibabacloud.com/help/en/model-studio/coding-plan',
    },
  ],
  envKey: CODING_PLAN_ENV_KEY,
  models: MODELSTUDIO_MODELS,
  modelsEditable: true,
  supportsModelDiscovery: true,
  // 【補足】表示名の接頭辞を選択したリージョン（baseUrl）で切り替える関数。
  modelNamePrefix: (baseUrl) =>
    baseUrl === CODING_PLAN_GLOBAL_BASE_URL
      ? 'ModelStudio Coding Plan for Global/Intl'
      : 'ModelStudio Coding Plan',
  apiKeyPlaceholder: 'sk-sp-...',
  // 【補足】送信前の簡易検証。`sk-sp-` で始まらなければエラーメッセージを返し、正しければ null（＝問題なし）。
  validateApiKey: (key) =>
    !key.startsWith('sk-sp-')
      ? 'Invalid API key. Coding Plan API keys start with "sk-sp-". Please check.'
      : null,
  // 【補足】環境変数名と baseUrl（2 リージョンのいずれか）が一致するモデル設定を、このプロバイダー所有とみなす。
  ownsModel: (model) =>
    model.envKey === CODING_PLAN_ENV_KEY &&
    typeof model.baseUrl === 'string' &&
    (model.baseUrl === CODING_PLAN_CHINA_BASE_URL ||
      model.baseUrl === CODING_PLAN_GLOBAL_BASE_URL),
  uiGroup: 'alibaba',
  uiLabels: { flowTitle: 'Alibaba ModelStudio', baseUrlStepTitle: 'Region' },
};
