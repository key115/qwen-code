/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Settings data shapes only. Core retains its runtime/domain types.
// 設定データの構造だけを定義する。実行時や各領域の型は Core で管理する。
import type { MCPServerConfig } from './mcpServerConfig.js';
import type { ModelConfig } from './modelConfigTypes.js';

/**
 * OAuth configuration for an MCP server.
 */
// MCP サーバーの OAuth 設定。
export interface MCPOAuthConfig {
  enabled?: boolean; // Whether OAuth is enabled for this server （このサーバーで OAuth を有効にするかどうか。）
  clientId?: string;
  clientSecret?: string;
  authorizationUrl?: string;
  issuer?: string;
  tokenUrl?: string;
  scopes?: string[];
  audiences?: string[];
  redirectUri?: string;
  tokenParamName?: string; // For SSE connections, specifies the query parameter name for the token （SSE 接続でトークンを渡すクエリパラメーターの名前。）
  registrationUrl?: string;
  // Fixed port for OAuth callback (for servers requiring pre-registered redirect URIs).
  // OAuth コールバックの固定ポート。リダイレクト URI の事前登録が必要なサーバーで使う。
  callbackPort?: number;
  resource?: string;
}

export interface AgentRunConfig {
  maxTimeMinutes?: number;
  maxTurns?: number;
}

/**
 * Override configuration for a specific agent.
 * Generic fields (modelConfig, runConfig, enabled) are standard across all agents.
 */
// 特定のエージェントに適用する上書き設定。
// 基本フィールド（modelConfig、runConfig、enabled）はすべてのエージェントで共通。
export interface AgentOverride {
  modelConfig?: ModelConfig;
  runConfig?: AgentRunConfig;
  enabled?: boolean;
  tools?: string[];
  mcpServers?: Record<string, MCPServerConfig>;
}

export interface CustomTheme {
  type: 'custom';
  name: string;

  text?: {
    primary?: string;
    secondary?: string;
    link?: string;
    accent?: string;
    response?: string;
  };
  background?: {
    primary?: string;
    diff?: {
      added?: string;
      removed?: string;
    };
  };
  border?: {
    default?: string;
  };
  ui?: {
    comment?: string;
    symbol?: string;
    active?: string;
    focus?: string;
    gradient?: string[];
  };
  status?: {
    error?: string;
    success?: string;
    warning?: string;
  };

  // Legacy properties (all optional)
  // 以前のバージョンとの互換用のプロパティ。すべて省略できる。
  Background?: string;
  Foreground?: string;
  LightBlue?: string;
  AccentBlue?: string;
  AccentPurple?: string;
  AccentCyan?: string;
  AccentGreen?: string;
  AccentYellow?: string;
  AccentRed?: string;
  DiffAdded?: string;
  DiffRemoved?: string;
  Comment?: string;
  Gray?: string;
  DarkGray?: string;
  GradientColors?: string[];
}

/**
 * Per-model persisted user preferences. Generation fields are flattened for a
 * hand-editable settings shape; `contextWindow` lives alongside them.
 */
// モデル別に保存するユーザー設定。手で編集しやすいように生成パラメーターは
// 直下に並べ、`contextWindow` も同じ階層に置く。
export interface ModelPreferenceEntry extends LlmGenerationConfig {
  contextWindow?: number;
  /**
   * Deprecated settings compatibility only. New settings flatten generation
   * fields directly onto this preference entry.
   * @deprecated Use the flattened generation fields on ModelPreferenceEntry.
   */
  // 廃止済みの設定との互換用。新しい設定では、生成パラメーターを
  // この設定エントリーの直下に置く。
  // 非推奨：ModelPreferenceEntry の直下にある生成パラメーターを使う。
  generation?: LlmGenerationConfig;
  /** @deprecated Function switches were removed; kept so old settings stay valid. */
  // 非推奨：機能の切り替え自体は廃止済み。以前の設定を有効なまま扱うために残す。
  functionSwitchSelections?: Record<string, string>;
}

export type ReasoningEffortLevel =
  | 'none'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max';

/**
 * Unified client-side reasoning configuration. This is the single internal
 * representation; each transport projects it to its own wire field names.
 */
// クライアント側の推論設定を統一したもの。内部ではこの表現だけを使い、
// 各トランスポートが自身の通信形式のフィールド名に対応付ける。
export interface LlmReasoningConfig {
  /** Explicit provider-independent thinking mode. */
  // プロバイダーに依存せず明示的に選べる思考モード。
  thinking?: LlmThinkingConfig;
  /** Whether thinking is enabled using the model's provider-native mode. */
  // モデルのプロバイダーが提供する方式で思考を有効にするか。
  enabled?: boolean;
  effort?: ReasoningEffortLevel;
  /** @deprecated Compatibility input only. Use `thinking.budgetTokens`. */
  // 非推奨：互換入力専用。新しい指定には `thinking.budgetTokens` を使う。
  budgetTokens?: number;
  /** Preserve prior thinking across turns. */
  // 前のターンの思考を次のターンにも保持する。
  preserve?: boolean;
}

export type LlmThinkingConfig =
  | { type: 'adaptive' }
  | { type: 'enabled'; budgetTokens: number }
  | { type: 'disabled' };

/**
 * Persisted generation fields under `model.preferences[modelId]`.
 */
// `model.preferences[modelId]` 以下に保存する生成パラメーター。
export interface LlmGenerationConfig {
  temperature?: number;
  topP?: number;
  topK?: number;
  maxTokens?: number;
  reasoning?: LlmReasoningConfig;
}

export interface SessionRetentionSettings {
  /** Enable automatic session and tool output cleanup (disabled by default). Excludes diagnostic logs. */
  // セッションとツール出力の自動削除を有効にする（既定は無効）。診断ログは対象外。
  enabled?: boolean;

  /** Maximum age of sessions to keep (e.g., "30d", "7d", "24h", "1w") */
  // セッションを保持する最長期間（例："30d"、"7d"、"24h"、"1w"）。
  maxAge?: string;

  /**
   * Maximum number of count-limited cleanup targets to keep.
   * Transcript JSONL files ignore maxCount and are deleted only by maxAge.
   */
  // 件数制限の対象について保持する最大数。
  // 会話記録の JSONL ファイルは maxCount の対象外で、maxAge を過ぎた場合だけ削除する。
  maxCount?: number;

  /** Minimum retention period (safety limit, defaults to "1d") */
  // 最短の保持期間。安全のための下限で、既定は "1d"。
  minRetention?: string;
}
