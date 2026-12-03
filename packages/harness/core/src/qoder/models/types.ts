/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: サーバーのモデル一覧 API（model list API）が返す JSON の形を表す型定義集。
// - 実行コードはなく型のみ。解析処理は core/src/qoder/api/model-catalog.ts、context-windows.ts、efforts.ts などにある。
// - サーバーの snake_case フィールド名（token_count, is_default など）をそのまま型にしている。

// 【補足】モデル一覧の 1 エントリ。raw は未解析の JSON そのもの。
export interface ServerModelListEntry {
  raw: unknown;
  /** 条目所在的服务端响应顶层 key。 （このエントリが入っていたサーバー応答のトップレベルキー） */
  serverScene: string;
}

/**
 * Configurable context window tier as advertised by the server, e.g. "200K".
 * Preserved verbatim so consumers can render tier labels and detect the default.
 *
 * 日本語
 * サーバーが提示する、選択可能なコンテキストウィンドウの段階（例: "200K"）。
 * 利用側が段階ラベルを表示したり既定値を判定したりできるよう、そのままの形で保持する。
 */
export interface ContextWindowConfigEntry {
  token_count: number;
  is_default?: boolean;
}

/** Server-side `context_config` map keyed by tier label (e.g. "200K", "1M"). （サーバー側の `context_config`。段階ラベル（"200K", "1M" など）をキーとするマップ） */
export type ContextConfig = Record<string, ContextWindowConfigEntry>;

/** Server-side per-effort metadata under `thinking_config.enabled.efforts.<level>`. （`thinking_config.enabled.efforts.<段階>` にある、推論努力度ごとのサーバー側メタデータ） */
export interface EffortConfigEntry {
  description?: string;
  is_default?: boolean;
}

// 【補足】思考（thinking）を無効にした場合の選択肢の説明。
export interface ThinkingConfigDisabled {
  description?: string;
}

// 【補足】思考を有効にした場合の設定。efforts は段階名 → メタデータ、is_default は「有効」が既定か。
export interface ThinkingConfigEnabled {
  description?: string;
  efforts?: Record<string, EffortConfigEntry>;
  is_default?: boolean;
}

/** Server-side `thinking_config` block — preserved verbatim. （サーバー側の `thinking_config` ブロック。そのままの形で保持する） */
export interface ThinkingConfig {
  disabled?: ThinkingConfigDisabled;
  enabled?: ThinkingConfigEnabled;
}

/** Localized text map from the model list API (e.g. { en, zh }). （モデル一覧 API が返す多言語テキストのマップ。例: { en, zh }） */
// 【補足】en/zh を明示しつつ、他の言語キーも許すために Record と交差させている。
export type LocalizedModelText = {
  en?: string;
  zh?: string;
} & Record<string, string | undefined>;

/** JSON-compatible value inside a server model entry. （サーバーのモデルエントリ内の、JSON として表現可能な値） */
// 【補足】自分自身を参照する再帰的な型エイリアス。`|` で並べたユニオン型で「JSON の値になりうるもの全部」を表す。
export type ServerModelJsonValue =
  | string
  | number
  | boolean
  | null
  | ServerModelJsonValue[]
  | { [key: string]: ServerModelJsonValue };

/** Raw model entry from the model list API, exposed for SDK hosts. （モデル一覧 API の生エントリ。SDK ホスト向けに公開する） */
export type ServerModelJson = Record<string, ServerModelJsonValue>;

/**
 * Codebase tag strategy — defines model availability under a given repo security tag.
 * Mirrors Go CLI's router.ModelStrategy.
 *
 * Dual semantics (do not conflate when adding new consumers):
 *   - `enabled: false`: gating. The model is restricted when the surrounding
 *     codebase has this `tag` in its security tags (product side:
 *     `packages/qoder/c4-repo-status/c4-filter.ts`).
 *   - `enabled: true`: positive attribute declaration. The model carries this
 *     `tag` as an attribute; product attribute resolvers read it to surface
 *     model metadata (e.g. via MCP request headers). The gating filter ignores
 *     `enabled: true` entries.
 *
 * 日本語
 * コードベースのタグ戦略。リポジトリのセキュリティタグごとにモデルの利用可否を定義する。
 * Go 版 CLI の router.ModelStrategy と同じ形。
 *
 * 二重の意味がある（新しい利用箇所を追加するときに混同しないこと）:
 *   - `enabled: false`: 利用制限（gating）。周囲のコードベースのセキュリティタグにこの `tag` が
 *     含まれる場合、モデルの利用が制限される（製品側: `packages/qoder/c4-repo-status/c4-filter.ts`）。
 *   - `enabled: true`: 肯定的な属性宣言。モデルがこの `tag` を属性として持つことを示し、製品側の
 *     属性リゾルバがそれを読んでモデルのメタデータを提示する（例: MCP リクエストヘッダー経由）。
 *     利用制限フィルターは `enabled: true` のエントリを無視する。
 */
export interface ModelStrategy {
  /** The tag identifier (e.g. `'C4'` for a codebase security level, or
   * `'enterprise-safety'` for a positive attribute declaration).
   * （タグ識別子。例: コードベースのセキュリティレベルなら `'C4'`、肯定的な属性宣言なら `'enterprise-safety'`） */
  tag: string;
  /** Whether the model is enabled when this tag is present (see dual semantics
   * above). Parsed with strict equality against `true` — any non-boolean value
   * is treated as `false`.
   * （このタグがあるときにモデルが有効か（上記の二重の意味を参照）。`true` との厳密等価で解析するため、
   * boolean 以外の値はすべて `false` として扱われる） */
  enabled: boolean;
  /** i18n key for the disabled message shown to the user. Only populated for
   * gating entries (`enabled: false`).
   * （利用不可時にユーザーへ表示するメッセージの i18n キー。利用制限エントリ（`enabled: false`）でのみ設定される） */
  disabled_message_key: string;
}
