/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { LlmGenerationConfig } from '../../config/generation-config.js';
import {
  REASONING_EFFORT_LEVELS,
  type ReasoningEffortLevel,
} from '../../config/model-values.js';
import { QODER_PROVIDER_ID } from '../modelProvider.js';
import { QWEN_SUBSCRIPTION_PROVIDER_ID } from '../../qwen/subscription/oauth-config.js';

// 【補足】このファイルの役割: カスタムプロバイダー（ユーザーが settings に書く第三者 LLM 接続設定）関連の
// 型・定数・小さなヘルパー関数をまとめる。主な型の関係:
// - CustomProviderRuntime: parser.ts が設定を解析して作る「実行時の完全な設定」。API キーを含む秘密情報
// - CustomProviderModelRuntime: プロバイダー内の 1 モデルの設定（コンテキスト長・能力など）
// - CustomProviderModelDescriptor / PublicDescriptor: UI やモデル一覧に出してよい、秘密を含まない公開情報
// - CustomProvidersState: カスタムプロバイダー機能全体の状態（未設定・無効・設定不正・有効）
// registry.ts（保持）・customProviderManager.ts（ライフサイクル管理）・provider/impl 配下の
// アダプター（実際の通信）がこれらの型を使う。

// 【補足】モデルの出所（source）が「カスタムプロバイダー」であることを示す識別文字列。
export const CUSTOM_PROVIDER_SOURCE = 'custom';

/** Account providers share provider machinery but are never custom providers. （アカウント型プロバイダーはプロバイダーの仕組みを共有するが、カスタムプロバイダーではない） */
// 【補足】Qoder や Qwen サブスクリプションのような「ログインしたアカウントで使う」プロバイダー ID かどうかを判定する。
// parser.ts はこれらの ID をカスタムプロバイダー名として使うことを拒否し（衝突防止）、
// customProviderManager.ts / impl/customModelSelector.ts はカスタム専用の操作の対象外として扱う。
export function isAccountProviderId(providerId: string): boolean {
  return (
    providerId === QODER_PROVIDER_ID ||
    providerId === QWEN_SUBSCRIPTION_PROVIDER_ID
  );
}

/** Provider id that implicitly selects the Alibaba Cloud Model Studio type. （この ID のプロバイダーは自動的に Alibaba Cloud Model Studio 種別として扱われる） */
export const ALIBABA_PROVIDER = 'alibaba';
/** Input-only compatibility alias; runtime descriptors always use `alibaba`. （入力時だけ受け付ける互換用の別名。実行時の記述子では常に `alibaba` を使う） */
export const ALIYUN_BAILIAN_PROVIDER_ALIAS = 'aliyun-bailian';

/** Declared as an array so parsing and the type share one source of truth. （配列として宣言し、解析時の値チェックと型定義が同じ情報源を共有するようにする） */
// 【補足】`as const` の配列から `(typeof X)[number]` で要素のユニオン型 'openai-compatible' | 'alibaba' を作る。
// 実行時には配列で includes() チェックができ、コンパイル時には型として使える（値と型の二重管理を避ける定番手法）。
export const CUSTOM_PROVIDER_TYPES = ['openai-compatible', 'alibaba'] as const;
export type CustomProviderType = (typeof CUSTOM_PROVIDER_TYPES)[number];

/** Wire adapter selected independently from provider-specific built-in behavior. （プロバイダー固有の組み込み動作とは独立に選ばれる、通信形式のアダプター） */
// 【補足】どの API 形式で話すか: OpenAI Chat Completions 互換 / OpenAI Responses / Anthropic Messages 互換 / Gemini。
// 認証方式（AuthType）は Bearer トークン、x-api-key ヘッダー、Google API キーの 3 種類。
export type CustomProviderAdapterKind =
  | CustomProviderType
  | 'openai-responses'
  | 'anthropic-compatible'
  | 'gemini';

export type CustomProviderAuthType =
  | 'bearer'
  | 'api-key'
  | 'google-api-key';

// 【補足】Anthropic の thinking.type として送れる値（enabled=予算付きで有効、adaptive=モデルが自動で調整）。
// CustomProviderReasoningEffortLevel は共通の effort レベルから 'none' を除いたもの（`Exclude<T, U>` は
// ユニオン型 T から U を取り除くユーティリティ型）。
export const CUSTOM_PROVIDER_THINKING_WIRE_MODES = [
  'enabled',
  'adaptive',
] as const;
export type CustomProviderThinkingWireMode =
  (typeof CUSTOM_PROVIDER_THINKING_WIRE_MODES)[number];
export type CustomProviderReasoningEffortLevel = Exclude<
  ReasoningEffortLevel,
  'none'
>;
/** Derived from the canonical level list so ordering is defined in one place. （正規のレベル一覧から導出し、並び順の定義を 1 か所にまとめる） */
// 【補足】`(level): level is X => ...` は型述語（type predicate）。filter の結果の型を X[] に絞り込むために使う。
export const CUSTOM_PROVIDER_REASONING_EFFORT_LEVELS: readonly CustomProviderReasoningEffortLevel[] =
  REASONING_EFFORT_LEVELS.filter(
    (level): level is CustomProviderReasoningEffortLevel => level !== 'none',
  );

/**
 * Anthropic reasoning features are not implied by a single capability bit.
 * `modes` declares the provider-native wire shapes while the remaining fields
 * declare which optional controls that model accepts.
 *
 * 日本語
 * Anthropic の推論（reasoning）機能は、単一の能力フラグでは表しきれない。
 * `modes` はプロバイダー固有のワイヤー上の形を宣言し、残りのフィールドはそのモデルが受け付ける任意の制御項目を宣言する。
 */
export interface CustomProviderThinkingCapabilities {
  /** All accepted wire modes; permits models that support enabled and adaptive. （受け付けるすべてのワイヤーモード。enabled と adaptive の両方に対応するモデルも表せる） */
  // 【補足】空配列なら思考非対応（下の supportsCustomProviderModelThinking が false を返す）。preferredMode は両方対応時の優先モード。
  modes: readonly CustomProviderThinkingWireMode[];
  preferredMode?: CustomProviderThinkingWireMode;
  /**
   * Whether `thinking.type=enabled` requires a fixed `budget_tokens` value.
   * Settings inherit a built-in model's policy when omitted; models without a
   * built-in fallback preserve the legacy Anthropic behavior (`true`).
   *
   * 日本語
   * `thinking.type=enabled` のときに固定の `budget_tokens` 値が必須かどうか。
   * 設定で省略された場合は組み込みモデルの方針を引き継ぐ。組み込みの代替が無いモデルは従来の Anthropic の動作（`true`）を保つ。
   */
  requiresBudgetForEnabled?: boolean;
  /**
   * Accepted effort values, resolved at parse time. Empty means the model
   * rejects `reasoning.effort` entirely; the settings-level `supportsEffort`
   * shorthand is expanded to the full level list by the parser.
   *
   * 日本語
   * 受け付ける effort 値（解析時に確定）。空なら、そのモデルは `reasoning.effort` を一切受け付けない。
   * 設定レベルの省略記法 `supportsEffort` は、パーサーが全レベルの一覧に展開する。
   */
  supportedEffortLevels: readonly CustomProviderReasoningEffortLevel[];
  /** Provider/model-specific beta headers required only when effort is used. （effort を使うときにだけ必要な、プロバイダー/モデル固有の beta ヘッダー） */
  requiredBetasForEffort: readonly string[];
}

// 【補足】Anthropic のプロンプトキャッシュ設定。mode=auto ならリクエストに cache_control を自動で付け、
// ttl はキャッシュの保持時間（5 分 / 1 時間）。
export type CustomProviderAnthropicCacheTtl = '5m' | '1h';

export interface CustomProviderAnthropicCacheConfig {
  mode: 'off' | 'auto';
  ttl: CustomProviderAnthropicCacheTtl;
}

/** Resolved provider-level options for the Anthropic Messages adapter. （Anthropic Messages アダプター用に解決済みのプロバイダー単位オプション） */
export interface CustomProviderAnthropicConfig {
  /** `false` omits the header for gateways that reject it. （`false` にすると、このヘッダーを拒否するゲートウェイ向けに anthropic-version ヘッダーを省く） */
  version: string | false;
  betas: readonly string[];
  queryParams: Readonly<Record<string, string>>;
  cache: CustomProviderAnthropicCacheConfig;
}

/**
 * Builds the authentication header for a custom provider request. An empty key
 * represents an unauthenticated endpoint and therefore adds no auth header.
 * `authType` is already resolved to a concrete value upstream (see parser.ts),
 * so every transport shares the same mapping instead of hand-writing the
 * ternary.
 *
 * 日本語
 * カスタムプロバイダーへのリクエスト用の認証ヘッダーを作る。キーが空文字列なら認証不要のエンドポイントを表すので、
 * 認証ヘッダーは付けない。`authType` は上流（parser.ts 参照）で具体的な値に解決済みなので、
 * 各トランスポートが三項演算子を手書きする代わりに、全員がこの同じ対応付けを共有する。
 *
 * 【補足】例: authType='api-key' → `{ 'x-api-key': key }`、それ以外（bearer / google-api-key）→
 * `{ Authorization: 'Bearer key' }`。
 */
export function customProviderAuthHeaders(
  authType: CustomProviderAuthType,
  apiKey: string,
): Record<string, string> {
  if (apiKey === '') return {};
  return authType === 'api-key'
    ? { 'x-api-key': apiKey }
    : { Authorization: `Bearer ${apiKey}` };
}

/** Semantic request purposes that may opt into a provider-specific model. （プロバイダー固有のモデルを個別に指定できる、意味上のリクエスト用途） */
// 【補足】設定の routing で「タイトル生成はこのモデル、要約はこのモデル」のように用途別に別モデルを割り当てられる。
export type CustomProviderRoutingPurpose =
  | 'utility'
  | 'session_title'
  | 'summary'
  | 'compact'
  | 'subagent';

export interface CustomProviderModelCapabilities {
  tools: boolean;
  vision: boolean;
  /** Whether this model accepts Anthropic-style content-block `cache_control` markers. （このモデルが Anthropic 形式のコンテンツブロック `cache_control` マーカーを受け付けるか） */
  cacheControl?: boolean;
  thinking: CustomProviderThinkingCapabilities;
}

export function supportsCustomProviderModelThinking(
  capabilities: CustomProviderModelCapabilities,
): boolean {
  return capabilities.thinking.modes.length > 0;
}

// 【補足】タイムアウト設定。firstPayloadTimeoutMs は最初のデータ到着までの上限、streamIdleTimeoutMs は
// ストリーム途中でデータが途切れたときの上限（省略時は無制限）。request.ts の customProviderRequest に渡る。
export interface CustomProviderTimeoutConfig {
  firstPayloadTimeoutMs: number;
  streamIdleTimeoutMs?: number;
}

export interface CustomProviderModelRuntime {
  modelId: string;
  displayName: string;
  contextWindow: number;
  /** True when capacity is a fallback budget rather than declared model metadata. （容量が宣言済みのメタデータではなく、代替の見積もり値である場合に true） */
  contextWindowEstimated?: true;
  /** Default output token count, not the model's hard capacity. （既定の出力トークン数。モデルの絶対的な上限ではない） */
  maxOutputTokens: number;
  /** True when capabilities were synthesized because no model metadata was declared. （モデルのメタデータが宣言されておらず、能力を推定で合成した場合に true） */
  // 【補足】`?: true` は「true か省略（undefined）のどちらか」という型。false を持たせないことで、
  // JSON に出すときに不要な false が並ばないようにしている。
  implicit?: true;
  capabilities: CustomProviderModelCapabilities;
  /** Internal adapter defaults for built-in models only. User configuration
   * lives in `model.preferences[provider/model]`.
   * （組み込みモデル専用の、アダプター内部の既定生成設定。ユーザーの設定は `model.preferences[provider/model]` にある） */
  generationDefaults?: LlmGenerationConfig;
  maxTokensField: 'max_tokens' | 'max_completion_tokens';
}

/**
 * Secret-bearing provider configuration. This must never be projected into
 * model catalog entries, UI state, remote worker state, or log payloads.
 *
 * 日本語
 * 秘密情報を含むプロバイダー設定。モデルカタログの項目、UI の状態、リモートワーカーの状態、ログのペイロードには
 * 決して写してはならない。
 *
 * 【補足】apiKey を含むため。外部に見せる必要がある情報は、registry.ts の toModelDescriptor() で
 * 秘密を含まない CustomProviderModelDescriptor に変換してから渡す。
 * models は「モデル ID → モデル設定」の読み取り専用 Map、routing は用途別のモデル ID 割り当て。
 */
export interface CustomProviderRuntime {
  providerId: string;
  type: CustomProviderType;
  displayName: string;
  adapter: CustomProviderAdapterKind;
  authType: CustomProviderAuthType;
  baseUrl: string;
  apiKey: string;
  defaultModel: string;
  routing: Partial<Record<CustomProviderRoutingPurpose, string>>;
  models: ReadonlyMap<string, CustomProviderModelRuntime>;
  timeouts: CustomProviderTimeoutConfig;
  anthropic?: CustomProviderAnthropicConfig;
}

/** Public, secret-free model metadata that is safe to expose through catalog. （カタログ経由で公開しても安全な、秘密を含まない公開モデルメタデータ） */
// 【補足】key は "プロバイダーID/モデルID" 形式（customProviderModelKey 参照）。format はアダプターから導いた API 形式。
export interface CustomProviderModelDescriptor {
  key: string;
  providerId: string;
  providerDisplayName: string;
  adapter: CustomProviderAdapterKind;
  format: 'openai' | 'anthropic' | 'gemini';
  modelId: string;
  displayName: string;
  contextWindow: number;
  /** True when capacity is a fallback budget rather than declared model metadata. （容量が宣言済みのメタデータではなく、代替の見積もり値である場合に true） */
  contextWindowEstimated?: true;
  maxOutputTokens: number;
  /** True when the descriptor uses conservative synthesized metadata. （この記述子が控えめに合成されたメタデータを使っている場合に true） */
  implicit?: true;
  capabilities: CustomProviderModelCapabilities;
  /** Built-in model default for the catalog thinking toggle. （カタログの思考 ON/OFF トグルに使う、組み込みモデルの既定値） */
  defaultThinkingEnabled?: boolean;
}

export interface CustomProviderPublicDescriptor {
  providerId: string;
  displayName: string;
  defaultModelKey: string;
  models: readonly CustomProviderModelDescriptor[];
}

export interface CustomProviderValidationIssue {
  providerId: string;
  field?: string;
  message: string;
}

export interface CustomProviderParseResult {
  providers: readonly CustomProviderRuntime[];
  issues: readonly CustomProviderValidationIssue[];
}

// 【補足】機能が無効（inactive）になっている理由: 未ログイン・リモートワーカー上・機能フラグで無効・サービスアカウント。
// CustomProvidersState は機能全体の状態を表す判別可能ユニオンで、status の値でどのフィールドがあるかが決まる。
export type CustomProvidersInactiveReason =
  | 'not_authenticated'
  | 'remote_worker'
  | 'feature_disabled'
  | 'service_account';

export type CustomProvidersState =
  | { status: 'not_configured' }
  | {
      status: 'inactive';
      reason: CustomProvidersInactiveReason;
    }
  | {
      status: 'invalid_configuration';
      issues: readonly CustomProviderValidationIssue[];
    }
  | {
      status: 'active';
      providerCount: number;
      modelCount: number;
      /** Non-fatal issues encountered during partial activation. （部分的に有効化した際に見つかった致命的でない問題） */
      issues?: readonly CustomProviderValidationIssue[];
    };

// 【補足】モデルを一意に識別するキー "プロバイダーID/モデルID" を作る（例: "my-llm/gpt-4o"）。
// registry.ts の getModelDescriptor はこれを最初の '/' で分割してモデル ID を取り出す。
export function customProviderModelKey(
  providerId: string,
  modelId: string,
): string {
  return `${providerId}/${modelId}`;
}
