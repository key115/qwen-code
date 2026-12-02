/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: OTel GenAI セマンティック規約の属性値を決めるヘルパー群。
// - resolveGenAiProviderName(): gen_ai.provider.name（'openai' / 'anthropic' / 'dashscope' 等）を
//   認証種別・ベース URL のホスト名・API キーの環境変数名から推定する。
// - resolveGenAiOperationName(): gen_ai.operation.name（'chat' / 'generate_content'）。
// - resolveGenAiOutputType(): gen_ai.output.type（Gemini 系でのみ判定）。
// 主な呼び出し元: core/loggingContentGenerator/loggingContentGenerator.ts のコンストラクタと
// llm_request スパン作成処理。
import { QWENCLOUD_MAAS_HOSTS } from '../core/dashscope-source-config.js';

// 【補足】文字列リテラルのユニオン型。Java の enum に近いが、実行時は単なる文字列として扱われる。
export type GenAiOperationName = 'chat' | 'generate_content';
export type GenAiOutputType = 'text' | 'json' | 'image' | 'speech';
// 【補足】このモジュールが知っている認証種別（utils/auth-type.ts の AuthType の値と対応する文字列）。
export type GenAiAuthType =
  | 'openai'
  | 'openai-responses'
  | 'qwen-oauth'
  | 'qwen-subscription'
  | 'gemini'
  | 'vertex-ai'
  | 'anthropic';

// 【補足】プロバイダー判定に使う入力。ContentGeneratorConfig の一部フィールドと構造的に互換
// （TypeScript は構造的型付けなので、同名・同型のフィールドを持つオブジェクトならそのまま渡せる）。
interface ProviderConfig {
  authType?: GenAiAuthType;
  baseUrl?: string;
  apiKeyEnvKey?: string;
}

// 【補足】API キーの環境変数名 → プロバイダー名の対応表。ホスト名から判定できない
// （独自プロキシ経由など）場合の手がかりとして使う。値は OTel 規約の gen_ai.provider.name に合わせた名前。
const PROVIDER_BY_ENV_KEY: Readonly<Record<string, string>> = {
  ANTHROPIC_API_KEY: 'anthropic',
  BAILIAN_CODING_PLAN_API_KEY: 'dashscope',
  BAILIAN_TOKEN_PLAN_API_KEY: 'dashscope',
  DASHSCOPE_API_KEY: 'dashscope',
  DEEPSEEK_API_KEY: 'deepseek',
  IDEALAB_API_KEY: 'dashscope',
  MINIMAX_API_KEY: 'minimax',
  MIMO_API_KEY: 'mimo',
  MISTRAL_API_KEY: 'mistral_ai',
  MODELSCOPE_API_KEY: 'modelscope',
  MOONSHOT_API_KEY: 'moonshot',
  OPENAI_API_KEY: 'openai',
  OPENROUTER_API_KEY: 'openrouter',
  QWENCLOUD_API_KEY: 'dashscope',
  QWENCLOUD_TOKEN_PLAN_API_KEY: 'dashscope',
  REQUESTY_API_KEY: 'requesty',
  XAI_API_KEY: 'x_ai',
  XIAOMI_MIMO_API_KEY: 'mimo',
  ZAI_API_KEY: 'z_ai',
};

// 【補足】hostname が domain そのものかそのサブドメインかを判定する。
// `.${domain}` で比較するのは、"evilopenai.com" が "openai.com" に誤って一致しないようにするため。
function isHostOrSubdomain(hostname: string, domain: string): boolean {
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

// 【補足】ベース URL のホスト名から既知のプロバイダーを判定する。判定できなければ undefined。
function providerFromHostname(hostname: string): string | undefined {
  if (
    isHostOrSubdomain(hostname, 'dashscope.aliyuncs.com') ||
    isHostOrSubdomain(hostname, 'dashscope-intl.aliyuncs.com') ||
    isHostOrSubdomain(hostname, 'dashscope-us.aliyuncs.com') ||
    (hostname.startsWith('token-plan.') &&
      isHostOrSubdomain(hostname, 'maas.aliyuncs.com')) ||
    // QwenCloud MaaS hosts; the subdomain match also covers their
    // `token-plan.` subscription endpoints. Imported from the attribution leaf
    // rather than repeated here: that leaf has no imports of its own, so it
    // cannot close a cycle back through the provider layer (#15107).
    // QwenCloud の MaaS ホスト。サブドメイン一致によって、それらの `token-plan.` サブスクリプション
    // エンドポイントもカバーされる。ここに重複して書かず、帰属情報（attribution）の末端モジュールから
    // import している。その末端モジュール自体は何も import しないので、プロバイダー層を経由した
    // 循環 import を作ることがない（#15107）。
    QWENCLOUD_MAAS_HOSTS.some((domain) =>
      isHostOrSubdomain(hostname, domain),
    ) ||
    hostname.endsWith('.alibaba-inc.com') ||
    hostname.endsWith('.aliyun-inc.com')
  ) {
    return 'dashscope';
  }
  if (
    isHostOrSubdomain(hostname, 'openai.azure.com') ||
    isHostOrSubdomain(hostname, 'services.ai.azure.com')
  ) {
    return 'azure.ai.openai';
  }
  if (isHostOrSubdomain(hostname, 'deepseek.com')) return 'deepseek';
  if (isHostOrSubdomain(hostname, 'x.ai')) return 'x_ai';
  if (isHostOrSubdomain(hostname, 'mistral.ai')) return 'mistral_ai';
  if (
    isHostOrSubdomain(hostname, 'moonshot.ai') ||
    isHostOrSubdomain(hostname, 'moonshot.cn')
  ) {
    return 'moonshot';
  }
  if (
    isHostOrSubdomain(hostname, 'minimax.io') ||
    isHostOrSubdomain(hostname, 'minimaxi.com')
  ) {
    return 'minimax';
  }
  if (
    isHostOrSubdomain(hostname, 'z.ai') ||
    isHostOrSubdomain(hostname, 'bigmodel.cn')
  ) {
    return 'z_ai';
  }
  if (isHostOrSubdomain(hostname, 'modelscope.cn')) return 'modelscope';
  if (isHostOrSubdomain(hostname, 'xiaomimimo.com')) return 'mimo';
  if (isHostOrSubdomain(hostname, 'openrouter.ai')) return 'openrouter';
  if (isHostOrSubdomain(hostname, 'requesty.ai')) return 'requesty';
  if (isHostOrSubdomain(hostname, 'anthropic.com')) return 'anthropic';
  if (isHostOrSubdomain(hostname, 'openai.com')) return 'openai';
  return undefined;
}

function parsedUrl(value: string | undefined): URL | undefined {
  if (!value) return undefined;
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

// 【補足】URL を比較用に正規化する（末尾スラッシュを除去。ユーザー情報やハッシュは含めない）。
// 例: "https://proxy.example.com/v1/" → "https://proxy.example.com/v1"
function normalizedEndpoint(value: string | undefined): string | undefined {
  const url = parsedUrl(value);
  if (!url) return undefined;
  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  return `${url.protocol}//${url.host}${pathname}${url.search}`;
}

// 【補足】gen_ai.provider.name を決める。判定の優先順位:
//   1. qwen-oauth 認証なら 'dashscope'
//   2. ベース URL が DASHSCOPE_PROXY_BASE_URL（環境変数。呼び出し側が渡す）と一致すれば 'dashscope'
//   3. ベース URL のホスト名から判定
//   4. API キーの環境変数名から判定（大文字に正規化して表を引く）
//   5. 認証種別ごとの既定値（不明なら OpenAI 互換とみなして 'openai'）
export function resolveGenAiProviderName(
  config: ProviderConfig,
  dashscopeProxyBaseUrl?: string,
): string {
  if (config.authType === 'qwen-oauth') return 'dashscope';

  const baseUrl = normalizedEndpoint(config.baseUrl);
  const proxyUrl = normalizedEndpoint(dashscopeProxyBaseUrl);
  if (baseUrl && proxyUrl && baseUrl === proxyUrl) return 'dashscope';

  const hostname = parsedUrl(config.baseUrl)?.hostname.toLowerCase();
  if (hostname) {
    const provider = providerFromHostname(hostname);
    if (provider) return provider;
  }

  const envProvider = config.apiKeyEnvKey
    ? PROVIDER_BY_ENV_KEY[config.apiKeyEnvKey.toUpperCase()]
    : undefined;
  if (envProvider) return envProvider;

  switch (config.authType) {
    case 'anthropic':
      return 'anthropic';
    case 'gemini':
      return 'gcp.gemini';
    case 'vertex-ai':
      return 'gcp.vertex_ai';
    default:
      return 'openai';
  }
}

// 【補足】Gemini / Vertex AI は generateContent API なので 'generate_content'、それ以外は 'chat'。
export function resolveGenAiOperationName(
  authType: GenAiAuthType | undefined,
): GenAiOperationName {
  return authType === 'gemini' || authType === 'vertex-ai'
    ? 'generate_content'
    : 'chat';
}

// 【補足】gen_ai.output.type を Gemini 系のリクエスト設定から推定する（他のプロバイダーは undefined）。
// まず responseMimeType（"; charset=..." 等のパラメータは除く）で判定し、
// 無いか既知の分類に当てはまらなければ、responseModalities がちょうど 1 種類のときだけそれを採用する。
export function resolveGenAiOutputType(
  authType: GenAiAuthType | undefined,
  config:
    | {
        responseMimeType?: string;
        responseModalities?: readonly unknown[];
      }
    | undefined,
): GenAiOutputType | undefined {
  if (authType !== 'gemini' && authType !== 'vertex-ai') return undefined;

  const mimeType = config?.responseMimeType
    ?.split(';', 1)[0]
    ?.trim()
    .toLowerCase();
  if (mimeType) {
    if (mimeType === 'application/json' || mimeType.endsWith('+json')) {
      return 'json';
    }
    if (mimeType.startsWith('text/')) return 'text';
    if (mimeType.startsWith('image/')) return 'image';
    if (mimeType.startsWith('audio/')) return 'speech';
  }

  const modalities = config?.responseModalities;
  if (modalities?.length !== 1) return undefined;
  switch (String(modalities[0]).toUpperCase()) {
    case 'TEXT':
      return 'text';
    case 'IMAGE':
      return 'image';
    case 'AUDIO':
      return 'speech';
    default:
      return undefined;
  }
}
