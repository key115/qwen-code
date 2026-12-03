/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CustomProviderAdapterKind } from '../provider/custom/types.js';
import type {
  ContextConfig,
  ThinkingConfig,
  ModelStrategy,
  ServerModelJson,
} from '../qoder/models/types.js';

// 【補足】このファイルの役割: サーバーのモデル一覧 API が返していた旧形式（snake_case のキー名）の
// モデルエントリーを表すテスト用の型定義。listed-model.ts の entryToListedModel() が、これを現在の
// Model 型（camelCase）に変換する。古いテストのフィクスチャを書き直さずに使い続けるための互換レイヤー。

/** Legacy snake_case model shape retained only for test fixtures. （テストのフィクスチャ用にだけ残している、旧 snake_case 形式のモデル定義） */
export interface ListedModelEntryFixture {
  /** Unique model key, e.g. 'qwen-max', 'deepseek-v3'. （一意なモデルキー。例: 'qwen-max'、'deepseek-v3'） */
  key: string;
  /** Human-readable name for UI display. （UI 表示用の人が読める名前） */
  display_name: string;
  /** Whether this is the server-designated default model. （サーバーが既定に指定したモデルか） */
  is_default: boolean;
  /** Whether this model is currently enabled. （現在有効なモデルか） */
  enable: boolean;
  /** Whether this model supports reasoning / chain-of-thought. （推論 / 思考の連鎖（chain-of-thought）に対応しているか） */
  is_reasoning: boolean;
  /** Whether this model supports multimodal/vision input. （マルチモーダル / 画像入力に対応しているか） */
  is_vl: boolean;
  /** Whether this is a newly-launched model. （新しく公開されたモデルか） */
  is_new: boolean;
  /** Whether this model is currently free to use. （現在無料で使えるか） */
  is_free?: boolean;
  /** Explicit reasoning effort levels supported by this model. （このモデルが明示的に対応する推論の強度（reasoning effort）レベル） */
  efforts?: string[];
  /** Whether the model supports disabling thinking explicitly. （思考（thinking）を明示的に無効化できるか） */
  supports_disabled?: boolean;
  /** Server-designated default reasoning effort, when provided. （サーバー指定の既定の推論強度。指定がある場合のみ） */
  default_effort?: string;
  /** Maximum input token count. （最大入力トークン数） */
  max_input_tokens: number;
  /** Local fallback budget; not a verified upstream model capacity. （ローカルでの代替値であり、上流モデルの確認済みの容量ではないことを示す） */
  context_window_is_estimate?: boolean;
  /** Supported configurable context window sizes in tokens. （設定可能なコンテキストウィンドウのサイズ一覧（トークン数）） */
  available_context_windows?: number[];
  /** Server-designated default configurable context window, when provided. （サーバー指定の既定のコンテキストウィンドウ。指定がある場合のみ） */
  default_context_window?: number;
  /**
   * Raw `context_config` block from the server, preserved structure-for-structure.
   * Keys are tier labels ("200K" / "1M" / "400K"); values carry token_count + is_default.
   *
   * 日本語
   * サーバーから受け取った `context_config` ブロックを構造そのままで保持したもの。
   * キーは段階のラベル（"200K" / "1M" / "400K"）で、値は token_count と is_default を持つ。
   */
  context_config?: ContextConfig;
  /**
   * Raw `thinking_config` block from the server, preserved structure-for-structure.
   * Carries the rich shape including effort descriptions and `is_default` markers.
   *
   * 日本語
   * サーバーから受け取った `thinking_config` ブロックを構造そのままで保持したもの。
   * 推論強度ごとの説明や `is_default` の印を含む詳細な形をそのまま持つ。
   */
  thinking_config?: ThinkingConfig;
  /** Maximum output token count. （最大出力トークン数） */
  max_output_tokens: number;
  /** Price factor relative to base model (1.0 = standard). （基準モデルに対する価格係数。1.0 が標準） */
  price_factor?: number;
  /** Original price factor before discounts. （割引前の元の価格係数） */
  original_price_factor?: number;
  /** Model provider source, e.g. 'system', 'user' (user-supplied connection). （モデルの出所。例: 'system'、'user'（ユーザーが用意した接続）） */
  source: string;
  /** 外部模型渠道，例如 "cmcc"；普通模型与直连模型不设置。 */
  // （上の中国語の訳）外部モデルのチャネル。例: "cmcc"。通常のモデルと直結モデルでは設定しない。
  outer_provider?: string;
  /** Output format, e.g. 'openai', 'dashscope'. （出力形式（API の形式）。例: 'openai'、'dashscope'） */
  format: string;
  /** Local Custom Provider adapter retained for transport/error attribution. （通信方式やエラーの原因特定のために保持するローカルのカスタムプロバイダー用アダプター種別） */
  custom_provider_adapter?: CustomProviderAdapterKind;
  /**
   * Optional icon for the model — server-provided string (URL, emoji, or
   * provider identifier). Forwarded verbatim; consumers decide how to render.
   *
   * 日本語
   * モデルの任意のアイコン。サーバーが提供する文字列（URL、絵文字、またはプロバイダー識別子）。
   * 加工せずにそのまま渡し、どう描画するかは利用側が決める。
   */
  icon?: string;
  /** Optional custom model URL. （任意のカスタムモデル URL） */
  url?: string;
  /** For direct-connection models: the bare model identifier within the provider, e.g. "gpt-4o". （直結モデル用: プロバイダー内での素のモデル識別子。例: "gpt-4o"） */
  model?: string;
  /** For direct-connection models: the provider key, e.g. "openai", "deepseek". （直結モデル用: プロバイダーのキー。例: "openai"、"deepseek"） */
  provider?: string;
  /** For direct-connection models: provider model type key from the provider catalog. （直結モデル用: プロバイダーカタログ上のモデル種別キー） */
  type?: string;
  /** Tags, e.g. ['limited_time_free']. （タグ。例: ['limited_time_free']（期間限定無料）） */
  tags: string[];
  /** Usage scene / purpose description. （利用シーン / 用途の説明） */
  scene?: string;
  /** Original top-level key in the server model-list response. （サーバーのモデル一覧レスポンスでの元のトップレベルキー） */
  server_scene?: string;
  /**
   * Codebase security tag strategies.
   * Defines whether this model is available when the workspace repo carries
   * a given security tag (e.g. 'C4').  Absent → no restriction.
   *
   * 日本語
   * コードベースのセキュリティタグに応じた利用方針。
   * ワークスペースのリポジトリに特定のセキュリティタグ（例: 'C4'）が付いているとき、このモデルを使えるかを定める。
   * 未指定なら制限なし。
   */
  strategies?: ModelStrategy[];
  /** Promotion / discount info from the model list API, cached for the UI. （モデル一覧 API から得たキャンペーン / 割引情報。UI 用にキャッシュする） */
  promotion?: Record<string, unknown>;
  /** Raw server entry from the model list API for SDK host extensions. （SDK のホスト拡張向けに保持する、モデル一覧 API の生のエントリー） */
  server_model?: ServerModelJson;
}
