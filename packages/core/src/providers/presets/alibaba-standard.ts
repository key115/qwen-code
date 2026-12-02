/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AuthType } from '../../core/contentGenerator.js';
import type { ProviderConfig } from '../types.js';

// 【補足】このファイルの役割: Alibaba Cloud ModelStudio（百炼 / DashScope）の従量課金（Pay-as-you-go）API キー用
// プロバイダープリセット定義。DashScope の OpenAI 互換モード（/compatible-mode/v1）を使う。
// ../all-providers.ts の ALL_PROVIDERS に登録され、CLI の認証ダイアログで「Alibaba ModelStudio」グループに表示される。
// 関連: ./alibaba-coding-plan.ts（Coding Plan）、./alibaba-token-plan.ts（Token Plan）は別の API キー種別を扱う。
export const alibabaStandardProvider: ProviderConfig = {
  id: 'alibabaStandard',
  label: 'Standard API Key',
  description: 'Connect with an existing ModelStudio API key',
  protocol: AuthType.USE_OPENAI,
  baseUrl: [
    {
      id: 'cn-beijing',
      label: 'China (Beijing)',
      url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      documentationUrl:
        'https://bailian.console.aliyun.com/cn-beijing?tab=api#/api',
    },
    {
      id: 'sg-singapore',
      label: 'Singapore',
      url: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
      documentationUrl:
        'https://modelstudio.console.alibabacloud.com/ap-southeast-1?tab=api#/api/?type=model&url=2712195',
    },
    {
      id: 'us-virginia',
      label: 'US (Virginia)',
      url: 'https://dashscope-us.aliyuncs.com/compatible-mode/v1',
      documentationUrl:
        'https://modelstudio.console.alibabacloud.com/us-east-1?tab=api#/api/?type=model&url=2712195',
    },
    {
      id: 'cn-hongkong',
      label: 'China (Hong Kong)',
      url: 'https://cn-hongkong.dashscope.aliyuncs.com/compatible-mode/v1',
      documentationUrl:
        'https://modelstudio.console.alibabacloud.com/cn-hongkong?tab=api#/api/?type=model&url=2712195',
    },
  ],
  envKey: 'DASHSCOPE_API_KEY',
  // 【補足】静的モデル一覧。推論設定は 2 系統ある:
  //   - toggleOnly + disableField 'enable_thinking': 思考のオン/オフのみ（Qwen3.x / GLM / Kimi K2 系）
  //   - efforts + defaultEffort: 推論強度を段階的に選べる。disableField が 'reasoning_effort' のモデルは
  //     reasoning_effort パラメータで、'enable_thinking' のモデルは enable_thinking で無効化を表現する。
  // canDisable: false / thinkingMandatory: true は思考を無効化できないモデル（glm-5.3、kimi-k3 等）。
  models: [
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
      id: 'qwen4-max',
      contextWindowSize: 1000000,
      capabilities: {
        reasoning: {
          thinking: true,
          efforts: ['low', 'high', 'xhigh'],
          defaultEffort: 'high',
          disableField: 'reasoning_effort',
        },
      },
      modalities: { image: true, video: true },
    },
    {
      id: 'qwen3.8-max',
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
      id: 'qwen3.8-max-0902',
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
    {
      id: 'deepseek-v4-flash-0731',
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
    {
      id: 'kimi-k3',
      thinkingMandatory: true,
      contextWindowSize: 1000000,
      capabilities: {
        reasoning: {
          thinking: true,
          efforts: ['low', 'high', 'max'],
          defaultEffort: 'max',
          canDisable: false,
          disableField: 'reasoning_effort',
        },
      },
      modalities: { image: true },
    },
    {
      id: 'kimi-k2.7-code',
      thinkingMandatory: true,
      enableThinking: true,
      contextWindowSize: 262144,
      capabilities: {
        reasoning: {
          thinking: true,
          toggleOnly: true,
          canDisable: false,
          disableField: 'enable_thinking',
        },
      },
      modalities: { image: true, video: true },
    },
    {
      id: 'kimi-k2.6',
      enableThinking: true,
      contextWindowSize: 262144,
      capabilities: {
        reasoning: {
          thinking: true,
          toggleOnly: true,
          disableField: 'enable_thinking',
        },
      },
      modalities: { image: true, video: true },
    },
  ],
  modelsEditable: true,
  supportsModelDiscovery: true,
  modelNamePrefix: 'ModelStudio Standard',
  apiKeyPlaceholder: 'sk-...',
  // 【補足】`sk-` で始まり、かつ Token Plan / Coding Plan 用の `sk-sp-` ではないキーだけを受け付ける
  // （誤って別プラン用のキーを入れた場合に案内するため）。null は「問題なし」を意味する。
  validateApiKey: (key) =>
    key.startsWith('sk-') && !key.startsWith('sk-sp-')
      ? null
      : 'Invalid API key. Pay-as-you-go keys start with "sk-" or "sk-ws-". Token Plan keys ("sk-sp-") need the Token Plan entry instead.',
  // The Responses API on these endpoints serves the server-side `web_search`
  // / `web_extractor` tools with the same key, so the built-in tool needs no
  // extra configuration.
  //
  // 日本語
  // これらのエンドポイントの Responses API では、サーバー側の `web_search`
  // と `web_extractor` を同じキーで使えるため、組み込みツールに
  // 追加設定は不要です。
  webSearch: { backend: 'dashscope' },
  uiGroup: 'alibaba',
  uiLabels: { flowTitle: 'Alibaba ModelStudio', baseUrlStepTitle: 'Region' },
};
