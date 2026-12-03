/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ContextConfig,
  ModelStrategy,
  ServerModelJson,
  ThinkingConfig,
} from '@qwen-code/core';

// 【補足】このファイルの役割: セッションで選択可能なモデル 1 件の公開用情報
// （SessionModelInfo）の型と、通信で受け取った値をその型へ検証・変換する parseSessionModels() を定義する。
// SessionModelInfo を作る側: buildSessionModelList.ts（ModelProviderManager から変換）。
// 使う側: ui/session/useSession.ts、ui/commands/modelOptionsCommandUtils.ts（モデル選択 UI）、
// worker/availableModelsSnapshot.ts など。parseSessionModels は packages/harness/cli/framework.ts
// から外部へ公開されている。

// 【補足】モデルの出所。'system'=サービス標準、'user'=ユーザーの直接接続（BYOK 等）、
// 'organization'=組織カタログ、'custom'=カスタムカタログ。
export type SessionModelSource = 'system' | 'user' | 'organization' | 'custom';

export interface SessionModelInfo {
  /** SDK-compatible model id alias. Kept alongside modelId for existing UI code. */
  // SDK 互換のモデル ID の別名。既存の UI コード向けに modelId と併記する。
  value?: string;
  modelId: string;
  displayName: string;
  source: SessionModelSource;
  /** 外部模型渠道，例如 "cmcc"。 （外部モデルのチャネル（提供経路）。例: "cmcc"。） */
  outerProvider?: string;
  description?: string;
  /** 服务端提供的英文模型描述。 （サーバーが提供する英語のモデル説明。） */
  descriptionEn?: string;
  isDefault?: boolean;
  isEnabled?: boolean;
  isNew?: boolean;
  /** Whether the model supports reasoning / chain-of-thought. */
  // モデルが推論や段階的な思考に対応するかどうか。
  isReasoning?: boolean;
  /** Whether the model accepts multimodal/vision input. */
  // モデルがマルチモーダル入力や画像入力を受け付けるかどうか。
  isVl?: boolean;
  /** Maximum input token count. */
  // 入力トークン数の上限。
  maxInputTokens?: number;
  /** Maximum output token count. */
  // 出力トークン数の上限。
  maxOutputTokens?: number;
  /** Explicit reasoning effort levels supported by this model. */
  // このモデルで明示的に指定できる推論の強度。
  efforts?: string[];
  /** Server-designated default reasoning effort, when provided. */
  // 指定がある場合に使う、サーバー側で定めた既定の推論の強度。
  defaultEffort?: string;
  /** Whether the model supports disabling thinking explicitly. */
  // モデルの思考を明示的に無効化できるかどうか。
  supportsDisabled?: boolean;
  /** Supported configurable context window sizes in tokens. */
  // 設定可能なコンテキストウィンドウのサイズ（トークン数）。
  availableContextWindows?: number[];
  /** Server-designated default tier (one of `availableContextWindows`). */
  // サーバーが指定する既定の段階（`availableContextWindows` のいずれか）。
  defaultContextWindow?: number;
  /** Free-form tags (e.g. 'limited_time_free', 'DogFooding'). */
  // 自由形式のタグ（例 'limited_time_free'、'DogFooding'）。
  tags?: string[];
  /**
   * Codebase security-tag strategies. Determines whether the model is available
   * when the workspace repo carries a given tag (e.g. 'C4'). Absent → no restriction.
   * Shape mirrors core `ModelStrategy` ({ tag, enabled, disabled_message_key }).
   */
  // コードベースのセキュリティタグに応じた規則。ワークスペースのリポジトリに特定のタグ（例
  // 'C4'）が付いている場合に、そのモデルを利用できるかを決める。指定がなければ制限しない。
  // 形式はコアの `ModelStrategy`（{ tag, enabled, disabled_message_key }）に合わせる。
  strategies?: ModelStrategy[];
  /** Output format, e.g. 'openai', 'dashscope'. */
  // 出力形式。例は 'openai'、'dashscope'。
  format?: string;
  /** Usage scene the entry belongs to, e.g. 'chat', 'assistant'. */
  // この項目の用途。例は 'chat'、'assistant'。
  scene?: string;
  /**
   * Original top-level key in the server model-list response before client-side
   * merging, e.g. 'assistant' or 'byok_enterprise'.
   */
  // クライアント側で統合する前の、サーバーのモデル一覧レスポンスの最上位キー。
  // 例は 'assistant'、'byok_enterprise'。
  serverScene?: string;
  /**
   * Optional icon for the model — server-provided string (URL, emoji, or
   * provider identifier). Forwarded verbatim from the catalog response.
   */
  // モデルのアイコン（任意）。サーバーが URL、絵文字、プロバイダーの
  // 識別子などを文字列で指定し、カタログのレスポンスからそのまま引き継ぐ。
  icon?: string;
  /** BYOK: custom endpoint URL. */
  // BYOK 用のカスタムエンドポイント URL。
  url?: string;
  /** BYOK: bare model identifier within the provider, e.g. 'gpt-4o'. */
  // BYOK 用の、プロバイダー内でのモデル識別子。例は 'gpt-4o'。
  model?: string;
  /** BYOK: provider key, e.g. 'openai', 'deepseek'. */
  // BYOK 用のプロバイダーのキー。例は 'openai'、'deepseek'。
  provider?: string;
  /**
   * Raw `context_config` block from the server, preserved structure-for-structure
   * (tier labels → { token_count, is_default }).
   */
  // サーバーから受け取った `context_config` の構造をそのまま保持する（段階名 → {
  // token_count, is_default }）。
  context_config?: ContextConfig;
  /**
   * Raw `thinking_config` block from the server, preserved structure-for-structure.
   */
  // サーバーから受け取った `thinking_config` の構造をそのまま保持する。
  thinking_config?: ThinkingConfig;
  /**
   * Raw model entry from the model list API. SDK hosts can read newly-added
   * server fields here without waiting for CLI DTO changes.
   */
  // モデル一覧 API が返した元のモデル項目。サーバーで追加されたフィールドは、
  // CLI の DTO の更新を待たず SDK ホストから参照できる。
  serverModel?: ServerModelJson;
}

import {
  normalizeContextWindows,
  parseReasoningEffortLevel,
} from '@qwen-code/core';

// 【補足】以下の as* 関数は、unknown の値を期待する型に安全に絞り込む小さな検証関数群。
// 型が合わなければ undefined を返し、呼び出し側でそのフィールドを省く。
// asString は typeof ではなく constructor === String で判定しているため、プリミティブの
// 文字列に加えて new String(...) のラッパーオブジェクトも文字列として受け付ける。
function asString(value: unknown): string | undefined {
  return value != null &&
    (value as { constructor?: unknown }).constructor === String
    ? (value as string)
    : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function asSessionModelSource(value: string | undefined): SessionModelSource {
  if (value === 'user' || value === 'organization' || value === 'custom') {
    return value;
  }
  return 'system';
}

// 【補足】推論強度の配列を正規化する。不明な値・重複を除き、空になったら undefined。
function asEffortArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const effort = parseReasoningEffortLevel(item);
    if (!effort || seen.has(effort)) continue;
    seen.add(effort);
    out.push(effort);
  }
  return out.length > 0 ? out : undefined;
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    const str = asString(item);
    if (str) out.push(str);
  }
  return out.length > 0 ? out : undefined;
}

// 【補足】strategies の各要素を { tag, enabled, disabled_message_key } に整える。
// tag がないものは捨て、disabled_message_key は snake_case と camelCase の両方を受け付ける。
function asStrategyArray(value: unknown): ModelStrategy[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: ModelStrategy[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const tag = asString(rec['tag']);
    if (!tag) continue;
    const enabled = asBoolean(rec['enabled']);
    const disabledMessageKey =
      asString(rec['disabled_message_key']) ??
      asString(rec['disabledMessageKey']);
    out.push({
      tag,
      enabled: enabled ?? false,
      disabled_message_key: disabledMessageKey ?? '',
    });
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Parse an over-the-wire array of `SessionModelInfo`-shaped records.
 * Drops malformed entries and ignores unknown fields.
 */
// 通信で受け取った `SessionModelInfo` 形式のレコード配列を解析する。
// 不正な形式の項目を除き、未知のフィールドを無視する。
export function parseSessionModels(
  value: unknown,
): SessionModelInfo[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: SessionModelInfo[] = [];
  // 【補足】modelId（なければ value）と displayName が必須。それ以外は 1 フィールドずつ検証して、
  // 妥当なものだけを info に追加する。いくつかのフィールドは camelCase と snake_case の
  // 両方の名前を受け付ける（送信元によって命名規則が異なるため【推測】）。
  // context_config / thinking_config / serverModel はオブジェクトであることだけ確認し、中身はそのまま保持する。
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const modelId = asString(rec['modelId']) ?? asString(rec['value']);
    const displayName = asString(rec['displayName']);
    const sourceRaw = asString(rec['source']);
    if (!modelId || !displayName) continue;
    const info: SessionModelInfo = {
      value: asString(rec['value']) ?? modelId,
      modelId,
      displayName,
      source: asSessionModelSource(sourceRaw),
    };
    const outerProvider = asString(rec['outerProvider']);
    if (outerProvider) info.outerProvider = outerProvider;
    const description = asString(rec['description']);
    if (description !== undefined) info.description = description;
    const descriptionEn = asString(rec['descriptionEn']);
    if (descriptionEn !== undefined) info.descriptionEn = descriptionEn;
    if (rec['isDefault'] === true) info.isDefault = true;
    const isEnabled = asBoolean(rec['isEnabled']);
    if (isEnabled !== undefined) info.isEnabled = isEnabled;
    const isNew = asBoolean(rec['isNew']);
    if (isNew !== undefined) info.isNew = isNew;
    const efforts = asEffortArray(rec['efforts']);
    if (efforts) info.efforts = efforts;
    const supportsDisabled =
      asBoolean(rec['supportsDisabled']) ?? asBoolean(rec['supports_disabled']);
    if (supportsDisabled === true) info.supportsDisabled = true;
    const availableContextWindows = normalizeContextWindows(
      rec['availableContextWindows'] ?? rec['available_context_windows'],
    );
    if (availableContextWindows) {
      info.availableContextWindows = availableContextWindows;
    }
    const defaultContextWindowRaw =
      rec['defaultContextWindow'] ?? rec['default_context_window'];
    if (
      typeof defaultContextWindowRaw === 'number' &&
      Number.isInteger(defaultContextWindowRaw) &&
      defaultContextWindowRaw > 0
    ) {
      info.defaultContextWindow = defaultContextWindowRaw;
    }
    const isReasoning = asBoolean(rec['isReasoning']);
    if (isReasoning !== undefined) info.isReasoning = isReasoning;
    const isVl = asBoolean(rec['isVl']);
    if (isVl !== undefined) info.isVl = isVl;
    const maxInputTokens = asNumber(rec['maxInputTokens']);
    if (maxInputTokens !== undefined) info.maxInputTokens = maxInputTokens;
    const maxOutputTokens = asNumber(rec['maxOutputTokens']);
    if (maxOutputTokens !== undefined) info.maxOutputTokens = maxOutputTokens;
    const defaultEffort = asString(rec['defaultEffort']);
    if (defaultEffort) info.defaultEffort = defaultEffort;
    const tags = asStringArray(rec['tags']);
    if (tags) info.tags = tags;
    const strategies = asStrategyArray(rec['strategies']);
    if (strategies) info.strategies = strategies;
    const format = asString(rec['format']);
    if (format) info.format = format;
    const scene = asString(rec['scene']);
    if (scene) info.scene = scene;
    const serverScene =
      asString(rec['serverScene']) ?? asString(rec['server_scene']);
    if (serverScene) info.serverScene = serverScene;
    const icon = asString(rec['icon']);
    if (icon) info.icon = icon;
    const url = asString(rec['url']);
    if (url) info.url = url;
    const model = asString(rec['model']);
    if (model) info.model = model;
    const provider = asString(rec['provider']);
    if (provider) info.provider = provider;
    const contextConfig = rec['context_config'];
    if (contextConfig && typeof contextConfig === 'object') {
      info.context_config = contextConfig as SessionModelInfo['context_config'];
    }
    const thinkingConfig = rec['thinking_config'];
    if (thinkingConfig && typeof thinkingConfig === 'object') {
      info.thinking_config =
        thinkingConfig as SessionModelInfo['thinking_config'];
    }
    const serverModel = rec['serverModel'];
    if (
      serverModel &&
      typeof serverModel === 'object' &&
      !Array.isArray(serverModel)
    ) {
      info.serverModel = serverModel as SessionModelInfo['serverModel'];
    }
    out.push(info);
  }
  return out;
}
