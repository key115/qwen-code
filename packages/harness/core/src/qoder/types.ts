/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * API type definitions.
 *
 * These types mirror the API response shapes consumed by the CLI.
 * New OpenAPI responses are normalized at the service boundary so existing UI
 * consumers can keep using the established field names.
 *
 * 日本語
 * API の型定義。
 *
 * これらの型は CLI が利用する API レスポンスの形を写したもの。
 * 新しい OpenAPI のレスポンスはサービス境界（API クライアント層）で正規化されるため、
 * 既存の UI 側コードはこれまでのフィールド名を使い続けられる。
 *
 * 【補足】このファイルの役割: Qoder サーバー API（モデル一覧・ユーザープラン・クォータ使用量）の
 * レスポンス型と、クォータ残量判定の小さなヘルパー、標準モデルの説明文を定義する。
 * サーバー由来のフィールドは snake_case、クライアントで正規化したもの（QoderQuotaUsage）は camelCase になっている。
 * EnterpriseUsage は core/src/utils/secure-browser-launcher.ts の openEnterpriseUsage() で使われる。
 */

import type { ModelStrategy } from './models/types.js';

// ---------------------------------------------------------------------------
// Model types — from GET /api/v2/model/list?Encode=1
// （モデル関連の型 — GET /api/v2/model/list?Encode=1 から取得）
// ---------------------------------------------------------------------------

/** A single model returned by the model list API. （モデル一覧 API が返す 1 モデル分） */
export interface QoderModelConfig {
  /** Unique model key, e.g. "auto", "ultimate", "performance" （一意なモデルキー。例: "auto", "ultimate", "performance"） */
  key: string;
  /** Human-readable display name, e.g. "Ultimate" （人が読む表示名。例: "Ultimate"） */
  display_name: string;
  /** API format, always "openai" currently （API 形式。現状は常に "openai"） */
  format: string;
  /** Whether the model supports image/vision input （画像（vision）入力に対応しているか） */
  is_vl: boolean;
  /** Whether the model supports deep reasoning/thinking （深い推論（thinking）に対応しているか） */
  is_reasoning: boolean;
  /** Backend URL (always empty — backend resolves actual endpoint) （バックエンド URL（常に空。実際のエンドポイントはバックエンド側で解決する）） */
  url: string;
  /** "system" for platform models, "user" for user-supplied connections （平台提供モデルは "system"、ユーザーが持ち込んだ接続は "user"） */
  source: string;
  /** 外部模型渠道，例如 "cmcc" （外部モデルの提供チャネル。例: "cmcc"） */
  outer_provider?: string;
  /** Maximum input context window in tokens （入力コンテキストウィンドウの最大値（トークン数）） */
  max_input_tokens: number;
  /** Local fallback budget; not a verified upstream model capacity. （ローカルで仮置きした上限値であり、上流モデルの実容量として確認済みの値ではないことを示す） */
  context_window_is_estimate?: boolean;
  /** Supported configurable context window sizes in tokens. （選択可能なコンテキストウィンドウサイズの一覧（トークン数）） */
  available_context_windows?: number[];
  /** Server-designated default configurable context window, when provided. （サーバーが指定する既定のコンテキストウィンドウ（提供される場合）） */
  default_context_window?: number;
  /** Maximum output tokens （最大出力トークン数） */
  max_output_tokens: number;
  /** Whether this model is enabled for the user's subscription tier （ユーザーの契約プランでこのモデルが使えるか） */
  enable: boolean;
  /** Whether this is the default model for the scene （この利用シーン（scene）の既定モデルか） */
  is_default: boolean;
  /** Whether this model appears in the "New Models" tab （「New Models」タブに表示するか） */
  is_new: boolean;
  /** Explicit reasoning effort levels supported by this model （このモデルが明示的にサポートする推論努力度の段階） */
  efforts?: string[];
  /** Whether the model supports disabling thinking explicitly （思考（thinking）の明示的な無効化に対応しているか） */
  supports_disabled?: boolean;
  /** Server-designated default reasoning effort, when provided （サーバーが指定する既定の推論努力度（提供される場合）） */
  default_effort?: string;
  /** Tags, null for platform models, ["custom"] for user-supplied connections （タグ。平台モデルは null、ユーザー持ち込み接続は ["custom"]） */
  tags: string[] | null;
  /** Original top-level key in the server model-list response. （サーバーのモデル一覧レスポンスにおける元のトップレベルキー） */
  server_scene?: string;
  /** Model provider, e.g. "qoder" (added client-side) （モデルプロバイダー。例: "qoder"（クライアント側で付与）） */
  model_provider: string;
  /** 服务端代码库策略，供已加载目录的纯展示计算使用。 （サーバー側のコードベース戦略。読み込み済みカタログの表示用計算にのみ使う） */
  strategies?: readonly ModelStrategy[];
}

// ---------------------------------------------------------------------------
// User plan types — from GET /api/v2/user/plan
// （ユーザープラン関連の型 — GET /api/v2/user/plan から取得）
// ---------------------------------------------------------------------------

/** User plan/subscription info normalized from GET /api/v2/user/plan. （GET /api/v2/user/plan から正規化したユーザーのプラン／契約情報） */
export interface QoderUserPlan {
  /** User type key （ユーザー種別キー） */
  user_type: string;
  /** Plan tier key, e.g. "free", "pro", "teams" （プラン段階のキー。例: "free", "pro", "teams"） */
  plan_tier?: string;
  /** Display name of the plan tier, e.g. "Teams", "Professional", "Free" （プラン段階の表示名。例: "Teams", "Professional", "Free"） */
  plan_tier_name: string;
  /** Whether the subscription renews automatically （契約が自動更新されるか） */
  is_renewed?: boolean;
  /** Whether this is a personal version （個人版か） */
  is_personal_version: boolean;
  /** Whether this is the highest tier （最上位プランか） */
  is_highest_tier?: boolean;
  /** Organization info (present for Teams plans) （組織情報（Teams プランの場合に存在）） */
  organization?: {
    org_id: string;
    org_name: string;
    role_name: string;
    is_suspended: boolean;
    can_manage_subscriptions: boolean;
    resource_package_feature_enabled: boolean;
  } | null;
  /** Feature allowances （機能ごとの利用可否） */
  feature_allowed?: {
    quest: boolean;
    wiki: boolean;
    code_review: boolean;
  };
  /** Plan start date (Unix timestamp in seconds) （プラン開始日（Unix タイムスタンプ、秒単位）） */
  start_date: number;
  /** Plan end date (Unix timestamp in milliseconds, optional) （プラン終了日（Unix タイムスタンプ、ミリ秒単位、省略可）。開始日と単位が違う点に注意） */
  end_date?: number;
}

// ---------------------------------------------------------------------------
// Quota/usage types — from GET /api/v2/quota/usage
// （クォータ／使用量関連の型 — GET /api/v2/quota/usage から取得）
// ---------------------------------------------------------------------------

/** Quota usage data normalized from GET /api/v2/quota/usage. （GET /api/v2/quota/usage から正規化したクォータ使用量データ） */
export interface QoderQuotaUsage {
  /** User ID （ユーザー ID） */
  userId: string;
  /** User type （ユーザー種別） */
  userType: string;
  /** Usage unit reported by Sash v2. （Sash v2 が報告する使用量の単位） */
  usageType?: 'credits';
  /** Total usage percentage （全体の使用率（%）） */
  totalUsagePercentage: number;
  /** Whether user is on the highest tier （ユーザーが最上位プランか） */
  isHighestTier: boolean;
  /** Quota expiry timestamp (Unix milliseconds) （クォータの有効期限（Unix ミリ秒）） */
  expiresAt: number;
  /** URL to upgrade plan （プランをアップグレードする URL） */
  upgradeUrl: string;
  /** Primary quota bucket (omitted when the account has no personal quota). （主クォータ枠（アカウントに個人クォータがない場合は省略）） */
  userQuota?: {
    total: number;
    used: number;
    remaining: number;
    percentage: number;
    unit: string;
  };
  /** Add-on quota bucket (optional) （追加購入（add-on）クォータ枠（任意）） */
  addOnQuota?: {
    total: number;
    used: number;
    remaining: number;
    percentage: number;
    unit: string;
    detailUrl: string;
  };
  /** Organization resource package (optional, for Teams) （組織のリソースパッケージ（任意、Teams 向け）） */
  orgResourcePackage?: {
    used: number;
    cap: number;
    remaining: number;
    percentage: number;
    available: boolean;
    unit: string;
  };
  /** Personal dedicated resource packages (optional). （個人専用のリソースパッケージ（任意）） */
  dedicatedResourcePackages?: QoderDedicatedResourcePackage[];
  /** Whether quota is exceeded （クォータを超過しているか） */
  isQuotaExceeded: boolean;
  /** Whether plan quota is prorated for the current billing period （現在の請求期間に対してプランのクォータが日割り（按分）されているか） */
  isPlanQuotaProrated?: boolean;
}

/** A server-defined label attached to a dedicated resource package. （専用リソースパッケージに付く、サーバー定義のラベル） */
export interface QoderQuotaDisplayLabel {
  dimension: string;
  value: string;
  valueI18n?: Readonly<Record<string, string>>;
}

/** A personal dedicated resource package normalized from quota usage. （クォータ使用量から正規化した個人専用リソースパッケージ） */
export interface QoderDedicatedResourcePackage {
  id: string;
  name: string;
  description: string;
  total: number;
  used: number;
  remaining: number;
  percentage: number;
  unit: string;
  /** Package expiry timestamp (Unix milliseconds). （パッケージの有効期限（Unix ミリ秒）） */
  expiresAt?: number;
  available: boolean;
  status: string;
  displayLabels: QoderQuotaDisplayLabel[];
}

// 【補足】企業向け使用量ページの開き方。openMode で分岐する判別可能なユニオン型（discriminated union）:
// - 'externalBrowser': 外部ブラウザで detailUrl を開く。fallbackUrl は `?: never` で「指定不可」を型で表現。
// - 'systemDeepLink': OS のディープリンクで開き、失敗時は fallbackUrl を使う。
// 利用箇所: core/src/utils/secure-browser-launcher.ts の openEnterpriseUsage()。
export type EnterpriseUsage =
  | {
      openMode: 'externalBrowser';
      detailUrl: string;
      fallbackUrl?: never;
    }
  | {
      openMode: 'systemDeepLink';
      detailUrl: string;
      fallbackUrl?: string;
    };

/** The quota fields the exhaustion helpers read. （枯渇判定ヘルパーが読むクォータのフィールド） */
// 【補足】Pick<T, K> は T から K のフィールドだけを抜き出した型を作るユーティリティ型。
export type QoderQuotaBalance = Pick<
  QoderQuotaUsage,
  'isQuotaExceeded' | 'userQuota' | 'addOnQuota' | 'orgResourcePackage'
>;

// 【補足】クォータを使い切ったか。サーバーの超過フラグが立っているか、全枠の残量合計が 0 以下なら true。
export function isQuotaExhausted(quota: QoderQuotaBalance): boolean {
  return quota.isQuotaExceeded || getQuotaTotalRemaining(quota) <= 0;
}

// 【補足】個人枠・追加枠・組織リソースパッケージの残量を合算する（存在しない枠は 0 扱い）。
// Omit<T, K> は Pick の逆で、K を除いた型。専用リソースパッケージは合算に含まれない点に注意。
export function getQuotaTotalRemaining(
  quota: Omit<QoderQuotaBalance, 'isQuotaExceeded'>,
): number {
  return (
    (quota.userQuota?.remaining ?? 0) +
    (quota.addOnQuota?.remaining ?? 0) +
    (quota.orgResourcePackage?.remaining ?? 0)
  );
}

// ---------------------------------------------------------------------------
// Standard model descriptions (hardcoded, matching the original CLI)
// （標準モデルの説明文。元の CLI に合わせてハードコードしている）
// ---------------------------------------------------------------------------

/** Descriptions for standard platform models — not from API. （標準の平台モデルの説明文（API からではなく固定値）） */
export const STANDARD_MODEL_DESCRIPTIONS: Record<string, string> = {
  auto: 'Smartly select the optimal model, balancing performance and cost',
  ultimate: 'Expert-level deep reasoning and thinking with peak output quality',
  performance: 'Advanced reasoning with high output quality',
  efficient: 'Standard reasoning at low cost',
  lite: 'Basic reasoning available on Free (may be slower during peak hours)\nImage input not supported',
};
