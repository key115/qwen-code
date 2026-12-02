/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AuthType } from '../../core/contentGenerator.js';
import type { ProviderConfig } from '../types.js';
import { QWENCLOUD_MODELS } from './qwencloud-standard.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
//
// 日本語
// 定数の定義

export const QWENCLOUD_TOKEN_PLAN_ENV_KEY = 'QWENCLOUD_TOKEN_PLAN_API_KEY';
/** 千问AI平台 (China) Token Plan — dedicated subscription endpoint. （千问AI平台（中国）の Token Plan で、サブスクリプション専用のエンドポイントです。） */
export const QWENCLOUD_TOKEN_PLAN_CHINA_BASE_URL =
  'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1';
/** QwenCloud (International) Token Plan — dedicated subscription endpoint. （国際版 QwenCloud の Token Plan で、サブスクリプション専用のエンドポイントです。） */
export const QWENCLOUD_TOKEN_PLAN_GLOBAL_BASE_URL =
  'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1';

export const QWENCLOUD_TOKEN_PLAN_CHINA_DOC_URL =
  'https://platform.qianwenai.com/docs/token-plan/overview';
export const QWENCLOUD_TOKEN_PLAN_GLOBAL_DOC_URL =
  'https://docs.qwencloud.com/token-plan/overview';

// ---------------------------------------------------------------------------
// Provider config
// ---------------------------------------------------------------------------
//
// 日本語
// プロバイダー設定

// kimi-k3 returns model_not_found on Token Plan; catalog omissions alone do not
// establish unavailability (deepseek-v4-pro-0813 remains callable).
//
// 日本語
// Token Plan では kimi-k3 が model_not_found を返します。カタログに載っていないだけでは
// 利用不可とは確定できません。deepseek-v4-pro-0813 は引き続き呼び出せます。
const QWENCLOUD_TOKEN_PLAN_MODELS = QWENCLOUD_MODELS.filter(
  (model) => model.id !== 'kimi-k3',
);

export const qwencloudTokenPlanProvider: ProviderConfig = {
  id: 'qwencloud-token-plan',
  label: 'Token Plan',
  description:
    'Subscription with a monthly Credit quota · Dedicated endpoint (Personal and Team editions)',
  protocol: AuthType.USE_OPENAI,
  baseUrl: [
    {
      id: 'cn-qianwenai',
      label: 'China — 千问AI平台',
      url: QWENCLOUD_TOKEN_PLAN_CHINA_BASE_URL,
      documentationUrl: QWENCLOUD_TOKEN_PLAN_CHINA_DOC_URL,
      apiKeyUrl: QWENCLOUD_TOKEN_PLAN_CHINA_DOC_URL,
    },
    {
      id: 'intl-qwencloud',
      label: 'International — QwenCloud',
      url: QWENCLOUD_TOKEN_PLAN_GLOBAL_BASE_URL,
      documentationUrl: QWENCLOUD_TOKEN_PLAN_GLOBAL_DOC_URL,
      apiKeyUrl: QWENCLOUD_TOKEN_PLAN_GLOBAL_DOC_URL,
    },
  ],
  envKey: QWENCLOUD_TOKEN_PLAN_ENV_KEY,
  // The plan docs do not enumerate which chat models a tier unlocks, so the
  // seeded catalog is only the offline fallback; discovery reads `/models`.
  //
  // 日本語
  // プランの文書は、各契約段階で利用できるチャットモデルを列挙していません。
  // 初期カタログはオフライン時のフォールバックに限り、通常の検出は `/models` から読み取ります。
  models: QWENCLOUD_TOKEN_PLAN_MODELS,
  modelsEditable: true,
  supportsModelDiscovery: true,
  modelNamePrefix: (baseUrl) =>
    baseUrl === QWENCLOUD_TOKEN_PLAN_GLOBAL_BASE_URL
      ? 'QwenCloud Token Plan for Global/Intl'
      : 'QwenCloud Token Plan',
  apiKeyPlaceholder: 'sk-sp-...',
  // Token Plan keys are issued with a dedicated `sk-sp-` prefix; a plain
  // pay-as-you-go key cannot draw down the subscription quota.
  //
  // 日本語
  // Token Plan のキーには専用の `sk-sp-` 接頭辞が付きます。
  // 通常の従量課金のキーではサブスクリプションの利用枠を消費できません。
  validateApiKey: (key) =>
    key.startsWith('sk-sp-')
      ? null
      : 'Invalid API key. Token Plan API keys start with "sk-sp-". Generate one from the Token Plan console, or use the Standard API Key entry for a pay-as-you-go key.',
  ownsModel: (model) =>
    model.envKey === QWENCLOUD_TOKEN_PLAN_ENV_KEY &&
    typeof model.baseUrl === 'string' &&
    (model.baseUrl === QWENCLOUD_TOKEN_PLAN_CHINA_BASE_URL ||
      model.baseUrl === QWENCLOUD_TOKEN_PLAN_GLOBAL_BASE_URL),
  // Same server-side Harness tools as the pay-as-you-go endpoints. The plan
  // docs scope them to models served over the Responses API; a Chat
  // Completions-only model will not invoke them.
  //
  // 日本語
  // 従量課金のエンドポイントと同じ、サーバー側の Harness ツールです。
  // プランの文書では Responses API 経由で提供するモデルが対象です。
  // Chat Completions 専用のモデルではこれらを呼び出しません。
  webSearch: { backend: 'dashscope' },
  uiGroup: 'qwencloud',
  uiLabels: {
    flowTitle: 'QwenCloud',
    baseUrlStepTitle: 'Platform',
  },
};
