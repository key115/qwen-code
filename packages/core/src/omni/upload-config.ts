/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: omni メディアを DashScope にアップロードするための
// 接続情報（baseUrl / apiKey / model）を解決する。
// - 専用アップロードチャネル（settings の omni.delivery.upload.*）が設定されていればそれを使う。
//   normalizeDedicatedOmniUploadConfig() は packages/core/src/config/config.ts から呼ばれ、
//   設定の誤りを起動時に例外（OmniUploadConfigError）として検出する。
// - 未設定なら、推論用の DashScope 設定（API キー方式）をそのままアップロードにも流用する（従来動作）。
// 利用元: omni/index.ts、reactive-degrade.ts（require〜）、delivery-gate.ts（get〜 で有効判定）。

import type { Config } from '../config/config.js';
import type { ContentGeneratorConfig } from '../core/contentGenerator.js';
import { AuthType } from '../core/contentGenerator.js';
import { DashScopeOpenAICompatibleProvider } from '../core/openaiContentGenerator/provider/dashscope.js';

// 【補足】Qwen OAuth 認証時に apiKey 欄へ入るダミー値。実際の API キーではないのでアップロードには使えない。
const QWEN_OAUTH_PLACEHOLDER_API_KEY = 'QWEN_OAUTH_DYNAMIC_TOKEN';
const ENV_VAR_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

// 【補足】解決済みのアップロード設定（apiKey は環境変数から読み出した実際の値）。
export interface OmniUploadConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
}

// 【補足】settings に書かれた生の値。apiKeyEnv は API キーを保持する「環境変数名」。
export interface RawOmniUploadConfig {
  baseUrl?: string;
  apiKeyEnv?: string;
  model?: string;
}

export class OmniUploadConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OmniUploadConfigError';
  }
}

/**
 * Resolve an explicitly separated upload channel. All-or-nothing validation
 * prevents a typo from silently falling back to inference credentials.
 *
 * 日本語
 * 明示的に分離されたアップロードチャネルを解決する。全部あるか全部無いかの検証
 * （all-or-nothing）により、設定の書き間違いが黙って推論用の認証情報へフォールバック
 * してしまうのを防ぐ。
 * 【補足】戻り値: 何も設定されていなければ undefined（専用チャネルなし）。一部だけ設定、
 * 環境変数名が不正、DashScope 以外の baseUrl、環境変数が未設定/空 のいずれかなら例外。
 * `env` 引数はテストで任意の環境変数を注入するためのもの。
 */
export function normalizeDedicatedOmniUploadConfig(
  raw: RawOmniUploadConfig,
  env: NodeJS.ProcessEnv = process.env,
): OmniUploadConfig | undefined {
  const configured =
    raw.baseUrl !== undefined ||
    raw.apiKeyEnv !== undefined ||
    raw.model !== undefined;
  if (!configured) return undefined;

  const baseUrl = raw.baseUrl?.trim();
  const apiKeyEnv = raw.apiKeyEnv?.trim();
  const model = raw.model?.trim();
  if (!baseUrl || !apiKeyEnv || !model) {
    throw new OmniUploadConfigError(
      'omni.delivery.upload.baseUrl, apiKeyEnv, and model must all be set when a dedicated upload channel is configured.',
    );
  }
  if (!ENV_VAR_NAME_PATTERN.test(apiKeyEnv)) {
    throw new OmniUploadConfigError(
      'omni.delivery.upload.apiKeyEnv must be a valid environment variable name.',
    );
  }
  if (
    !DashScopeOpenAICompatibleProvider.isDashScopeProvider({
      authType: AuthType.USE_OPENAI,
      baseUrl,
    } as ContentGeneratorConfig)
  ) {
    throw new OmniUploadConfigError(
      'omni.delivery.upload.baseUrl must be a DashScope-compatible endpoint.',
    );
  }
  const apiKey = env[apiKeyEnv]?.trim();
  if (!apiKey) {
    throw new OmniUploadConfigError(
      `omni.delivery.upload.apiKeyEnv names ${apiKeyEnv}, but that environment variable is not set or is empty.`,
    );
  }
  return { baseUrl, apiKey, model };
}

// 【補足】従来動作: 推論用の ContentGeneratorConfig が「静的な API キーを持つ DashScope 設定」
// であれば、それをアップロードにも使う。Qwen OAuth（動的トークン）や DashScope 以外では undefined。
function resolveLegacyOmniUploadConfig(
  contentGeneratorConfig: ContentGeneratorConfig | undefined,
  model: string | undefined,
): OmniUploadConfig | undefined {
  if (
    !contentGeneratorConfig ||
    contentGeneratorConfig.authType === AuthType.QWEN_OAUTH ||
    !contentGeneratorConfig.apiKey ||
    contentGeneratorConfig.apiKey === QWEN_OAUTH_PLACEHOLDER_API_KEY ||
    !contentGeneratorConfig.baseUrl ||
    !model ||
    !DashScopeOpenAICompatibleProvider.isDashScopeProvider(
      contentGeneratorConfig,
    )
  ) {
    return undefined;
  }
  return {
    baseUrl: contentGeneratorConfig.baseUrl,
    apiKey: contentGeneratorConfig.apiKey,
    model,
  };
}

/** Dedicated upload settings take precedence; otherwise preserve the original
 * DashScope-inference-as-upload behavior.
 * （専用のアップロード設定を優先する。無ければ、DashScope の推論設定をアップロードにも
 * 使うという元の動作を維持する。） */
export function getEffectiveOmniUploadConfig(
  config: Config,
): OmniUploadConfig | undefined {
  const dedicated = config.getOmniUploadConfig?.();
  if (dedicated) return dedicated;
  return resolveLegacyOmniUploadConfig(
    config.getContentGeneratorConfig?.(),
    config.getModel?.(),
  );
}

// 【補足】アップロード設定が必須の箇所用。解決できなければ OmniUploadConfigError を投げる。
export function requireEffectiveOmniUploadConfig(
  config: Config,
): OmniUploadConfig {
  const upload = getEffectiveOmniUploadConfig(config);
  if (!upload) {
    throw new OmniUploadConfigError(
      'Omni upload is not configured. Set all of omni.delivery.upload.baseUrl, apiKeyEnv, and model, or use a static DashScope inference configuration.',
    );
  }
  return upload;
}
