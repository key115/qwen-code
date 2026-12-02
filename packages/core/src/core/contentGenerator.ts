/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  EmbedContentParameters,
  EmbedContentResponse,
  GenerateContentParameters,
  GenerateContentResponse,
} from '@google/genai';
import type { Config } from '../config/config.js';
import type {
  ConfigSource,
  ConfigSourceKind,
  ConfigSources,
} from '../utils/configResolver.js';
import {
  getDefaultApiKeyEnvVar,
  getDefaultModelEnvVar,
  MissingAnthropicBaseUrlEnvError,
  MissingApiKeyError,
  MissingBaseUrlError,
  MissingModelError,
  StrictMissingCredentialsError,
  StrictMissingModelIdError,
} from '../models/modelConfigErrors.js';
import { PROVIDER_SOURCED_FIELDS } from '../models/constants.js';
import { preloadRuntimeFetchModule } from '../utils/runtimeFetchOptions.js';
import {
  getModuleNotFoundError,
  wrapLazyModuleLoadError,
} from '../utils/errors.js';
import type { ReasoningEffort } from './reasoning-effort.js';

// 【補足】このファイルの役割: LLM プロバイダー（OpenAI 互換 / OpenAI Responses / Anthropic /
// Gemini・Vertex / Qwen OAuth / Qwen サブスクリプション）を共通に扱うための抽象化層。
// - ContentGenerator インターフェース: すべてのプロバイダー実装が満たす「LLM 呼び出し口」。
// - ContentGeneratorConfig 型: モデル名・API キー・タイムアウト・キャッシュ・推論強度などの接続設定。
// - validateModelConfig(): 設定の必須項目チェック（Core 全体で唯一の検証入口）。
// - createContentGenerator(): authType に応じて実装を「遅延（lazy）読み込み」で生成するファクトリ。
// 主な呼び出し元: packages/core/src/config/config.ts（認証・モデル切替時に生成）、
// packages/core/src/models/content-generator-config.ts、packages/core/src/core/baseLlmClient.ts。
// 内部の会話データ形式は Gemini SDK（@google/genai）の型で統一されており、
// 各プロバイダー実装が自分の API 形式との相互変換を担う。

/**
 * Interface abstracting the core content generation functionality.
 * （コンテンツ生成のコア機能を抽象化したインターフェース。）
 *
 * 【補足】Java のインターフェースと同様の役割。userPromptId はユーザーの 1 回の入力（プロンプト）を
 * 識別する ID で、ログ・テレメトリ・キャッシュキー等の紐づけに使われる。
 * generateContentStream() は Promise<AsyncGenerator> を返す: まず接続確立を await し、
 * その後 `for await (const chunk of stream)` でストリーミングの断片（チャンク）を順に受け取る。
 */
export interface ContentGenerator {
  generateContent(
    request: GenerateContentParameters,
    userPromptId: string,
  ): Promise<GenerateContentResponse>;

  generateContentStream(
    request: GenerateContentParameters,
    userPromptId: string,
  ): Promise<AsyncGenerator<GenerateContentResponse>>;

  embedContent(request: EmbedContentParameters): Promise<EmbedContentResponse>;
}

// 【補足】AuthType（認証方式の列挙: USE_OPENAI / USE_ANTHROPIC / QWEN_OAUTH 等）を
// 後方互換のためこのモジュールからも再エクスポートしている【推測】。
import { AuthType } from '../utils/auth-type.js';
export { AuthType };

// 【補足】`A & { ... }` は交差型（intersection type）。GenerateContentParameters の全プロパティに
// 下記の追加フィールドを足した型になる（Java でいえばサブクラスで項目を追加するイメージ）。
export type PromptCacheSharingParameters = GenerateContentParameters & {
  /**
   * Marks reusable history before a non-reusable trailing directive. The
   * final message is deliberately excluded from cache breakpoints.
   *
   * 日本語
   * 再利用されない末尾の指示文の手前までを、再利用可能な履歴としてマークする。
   * 最後のメッセージは意図的にキャッシュのブレークポイント（cache breakpoint）から除外される。
   */
  promptCacheSharing?: boolean;
  /**
   * Local control signal, never sent on the wire: true when a streaming send
   * is a transport-continuation attempt resuming an answer whose prefix was
   * already delivered (LlmChat's transportContinuationPrefix). The OpenAI
   * pipeline seeds its per-stream delivered-content flag from it, because
   * with a continuation in flight the turn's replay gate is already shut by
   * the accumulated prefix — so a parked tool-call finish must be released
   * rather than withheld for a replay that can no longer happen.
   *
   * 日本語
   * ローカルの制御用シグナルで、通信路（wire）には決して送られない。ストリーミング送信が、
   * 既に先頭部分を配信済みの回答を再開する「トランスポート継続（transport-continuation）」の試行
   * である場合に true（LlmChat の transportContinuationPrefix に対応）。OpenAI パイプラインは
   * ストリームごとの「コンテンツ配信済み」フラグの初期値をこれで決める。継続中は、蓄積済みの
   * 先頭部分によってそのターンのリプレイ（再送）ゲートが既に閉じているため、保留していた
   * ツール呼び出しの終了通知は、もう起こり得ないリプレイのために留め置かず解放しなければならない。
   */
  continuationInFlight?: boolean;
};

/**
 * Supported input modalities for a model.
 * Omitted or false fields mean the model does not support that input type.
 *
 * 日本語
 * モデルが対応する入力モダリティ（画像・PDF・音声・動画）。
 * 省略または false のフィールドは、モデルがその入力形式に対応していないことを意味する。
 */
export type InputModalities = {
  image?: boolean;
  pdf?: boolean;
  audio?: boolean;
  video?: boolean;
};

// 【補足】プロバイダー接続設定。settings.json の modelProviders / 環境変数 / CLI 引数などから
// ModelConfigResolver（packages/core/src/models/）が解決した結果がここに入る。
// `?:` は省略可能プロパティ（値は undefined になり得る）。Java の Optional ではなく、
// 型上で null/undefined チェックをコンパイラが強制する（strictNullChecks）。
// authType によってどの ContentGenerator 実装が使われるかが決まる（createContentGenerator() 参照）。
export type ContentGeneratorConfig = {
  model: string;
  apiKey?: string;
  apiKeyEnvKey?: string;
  baseUrl?: string;
  vertexai?: boolean;
  authType?: AuthType | undefined;
  /** Separate model route that must use its own provider configuration. （独自のプロバイダー設定を使わなければならない、別系統のモデル経路であることを示す。） */
  isolatedRoute?: boolean;
  enableOpenAILogging?: boolean;
  openAILoggingDir?: string;
  timeout?: number; // Timeout configuration in milliseconds （タイムアウト設定。単位はミリ秒）
  // Inactivity timeout for streaming responses: if no chunk arrives for this
  // many ms, the request is aborted and surfaced as a retryable ETIMEDOUT.
  // The SDK `timeout` only covers connect + first response, so a stream that
  // returns 200 then goes silent is otherwise unbounded. `<= 0` disables it.
  //
  // 日本語
  // ストリーミング応答の無通信タイムアウト: この ms の間チャンクが届かなければリクエストを中断し、
  // 再試行可能な ETIMEDOUT として上位に伝える。SDK の `timeout` は接続と最初の応答までしか
  // カバーしないため、200 を返した後に沈黙したストリームは、これがないと無期限に待ち続けてしまう。
  // `<= 0` で無効化。
  streamIdleTimeoutMs?: number;
  // Total-lifetime cap for one streaming response, NOT refreshed by chunk
  // arrival: a drip-fed stream resets the idle watchdog forever while never
  // completing the message (issue #8597), so that shape needs a bound the
  // chunks cannot reset. `<= 0` disables it. Honored by the OpenAI-compatible
  // pipeline, the Anthropic generator, and the Gemini/Vertex generator via
  // shared `withStreamGuards`.
  //
  // 日本語
  // 1 つのストリーミング応答の総寿命の上限で、チャンク到着ではリセット「されない」。
  // 少しずつ垂れ流されるストリームは無通信ウォッチドッグを延々とリセットし続けながら
  // メッセージを完了させないことがある（issue #8597）ため、チャンクでリセットできない上限が必要。
  // `<= 0` で無効化。OpenAI 互換パイプライン、Anthropic ジェネレーター、Gemini/Vertex ジェネレーターが
  // 共通の `withStreamGuards` 経由でこれを尊重する。
  streamMaxLifetimeMs?: number;
  maxRetries?: number; // Maximum retries for rate-limit errors （レート制限エラー時の最大再試行回数）
  retryInitialDelayMs?: number; // Initial delay for stream rate-limit retries （ストリームのレート制限再試行の初回待ち時間）
  retryMaxDelayMs?: number; // Maximum delay for stream rate-limit retries （ストリームのレート制限再試行の最大待ち時間）
  retryErrorCodes?: number[]; // Additional error codes that trigger rate-limit retry （レート制限扱いで再試行させる追加のエラーコード）
  enableCacheControl?: boolean; // Enable provider prompt-cache controls （プロバイダーのプロンプトキャッシュ制御を有効化）
  /**
   * Whether to send DashScope's request-body `metadata` object (sessionId /
   * promptId / channel). Undefined means auto: sent for qwen-family wire models
   * only, because DashScope's endpoint is an aggregating gateway and a
   * third-party vendor backend types `metadata` as a string and rejects the
   * object with a flat 400 (issue #11590). Set `true` to send it regardless,
   * for a non-qwen model that DashScope serves first-party and whose tracing
   * you still want; `false` to never send it.
   *
   * 日本語
   * DashScope のリクエストボディの `metadata` オブジェクト（sessionId / promptId / channel）を
   * 送るかどうか。undefined は自動: qwen 系の通信モデルにだけ送る。DashScope のエンドポイントは
   * 集約ゲートウェイであり、サードパーティ製のバックエンドは `metadata` を文字列型として扱うため、
   * オブジェクトを送ると単純な 400 で拒否される（issue #11590）。`true` にすると常に送る
   * （DashScope がファーストパーティで提供する非 qwen モデルでもトレースが欲しい場合）。
   * `false` なら決して送らない。
   */
  enableRequestMetadata?: boolean;
  // Opt in to `scope: 'global'` on Anthropic cache_control entries. Off by
  // default for every base URL, `api.anthropic.com` included: the API only
  // accepts a global breakpoint when every preceding block is globally scoped
  // too, which a real tool list cannot satisfy within the four-breakpoint cap
  // (issue #15039). Kept for backends whose validation differs and that
  // forward `cache_control` plus the `prompt-caching-scope-2026-01-05` beta.
  // See issue #6642.
  //
  // 日本語
  // Anthropic の cache_control エントリで `scope: 'global'` を使うことをオプトインする。
  // `api.anthropic.com` を含むすべての base URL で既定はオフ。API は、先行するすべてのブロックも
  // global スコープの場合にしか global ブレークポイントを受け付けず、実際のツール一覧では
  // ブレークポイント 4 個の上限内でそれを満たせないため（issue #15039）。
  // 検証方法が異なり、`cache_control` と `prompt-caching-scope-2026-01-05` ベータを転送する
  // バックエンド向けに残している。issue #6642 も参照。
  forceGlobalCacheScope?: boolean;
  /**
   * Default `cache_control` retention for every cache anchor. On Anthropic
   * (system text, last tool, trailing user message) it is overridden
   * per-anchor by {@link cacheRetentionByBlock}; on DashScope it stamps the
   * qwen4 cache breakpoints. `'ephemeral'` (default) omits `ttl` on the wire
   * (spec default is 5m); `'1h'` requests the extended cache tier
   * (`ttl: '1h'`).
   *
   * 日本語
   * すべてのキャッシュアンカーに対する `cache_control` の既定保持期間。Anthropic
   * （system テキスト、最後のツール、末尾のユーザーメッセージ）ではアンカーごとに
   * {@link cacheRetentionByBlock} で上書きされる。DashScope では qwen4 のキャッシュ
   * ブレークポイントに付与される。`'ephemeral'`（既定）は通信上 `ttl` を省略する
   * （仕様上の既定は 5 分）。`'1h'` は延長キャッシュ枠（`ttl: '1h'`）を要求する。
   */
  cacheRetention?: 'ephemeral' | '1h';
  /**
   * Per-anchor override of {@link cacheRetention}. Keys are the three
   * cache anchors the Anthropic converter places `cache_control` on;
   * missing keys inherit the top-level `cacheRetention`.
   *
   * 日本語
   * {@link cacheRetention} のアンカー別上書き。キーは Anthropic コンバーターが `cache_control` を
   * 付ける 3 つのキャッシュアンカー。存在しないキーはトップレベルの `cacheRetention` を引き継ぐ。
   * 【補足】`Partial<Record<K, V>>` は「キー K のうち任意のものだけを持つマップ型」（全キー省略可）。
   */
  cacheRetentionByBlock?: Partial<
    Record<'system' | 'tool' | 'user.last', 'ephemeral' | '1h'>
  >;
  samplingParams?: {
    top_p?: number;
    top_k?: number;
    repetition_penalty?: number;
    presence_penalty?: number;
    frequency_penalty?: number;
    temperature?: number;
    max_tokens?: number;
    // Additional provider-specific keys pass through verbatim
    // (e.g. `max_completion_tokens` for GPT-5 / o-series, `reasoning_effort`).
    // その他のプロバイダー固有キーはそのまま素通しされる
    // （例: GPT-5 / o シリーズの `max_completion_tokens`、`reasoning_effort`）。
    // 【補足】`[key: string]: unknown` はインデックスシグネチャで、任意の追加キーを許す。
    [key: string]: unknown;
  };
  // 【補足】`import('...').Type` は型だけをインラインで参照する構文（実行時の import は発生しない）。
  reasoningSnapshot?: import('./reasoning-overrides.js').ReasoningSnapshot;
  reasoningRouteBaseUrl?: string | null;
  reasoning?:
    | false
    | {
        // Unified reasoning-effort ladder (see core/reasoning-effort.ts).
        // Providers accept different subsets and use different wire fields;
        // each provider adapter maps + clamps this tier onto the active model:
        //   - 'xhigh'/'max' are extra-strong tiers (DeepSeek `reasoning_effort`,
        //     Anthropic `output_config.effort` on Opus 4.7+, OpenAI `xhigh`).
        //   - Generic OpenAI-compatible endpoints cap at 'xhigh' ('max' is a
        //     vendor extension, not part of the generic ladder); DashScope
        //     qwen3.8 models accept the tiers their preset declares (up to
        //     'max'); Gemini caps at 'high'.
        //   - Real Anthropic clamps each tier to the active model's supported
        //     set (Opus 4.7+/5.x accept 'xhigh'/'max'; Opus/Sonnet 4.6 accept
        //     'max'; older models cap at 'high'), logged once per generator via
        //     debugLogger.warn, when the baseURL doesn't look like a
        //     DeepSeek-compatible endpoint, so configs targeting DeepSeek don't
        //     400 when the same auth profile is reused against api.anthropic.com.
        //
        // 日本語
        // 統一された推論強度（reasoning effort）の段階（core/reasoning-effort.ts 参照）。
        // プロバイダーごとに受け付ける段階の範囲も通信上のフィールド名も異なるため、
        // 各プロバイダーアダプターがこの段階を現在のモデルに対応付け、範囲内に丸める（clamp）:
        //   - 'xhigh'/'max' は追加の強い段階（DeepSeek の `reasoning_effort`、
        //     Opus 4.7+ での Anthropic `output_config.effort`、OpenAI の `xhigh`）。
        //   - 汎用 OpenAI 互換エンドポイントは 'xhigh' が上限（'max' はベンダー拡張で、汎用の段階には
        //     含まれない）。DashScope の qwen3.8 モデルはプリセットが宣言する段階（最大 'max'）を受け付ける。
        //     Gemini は 'high' が上限。
        //   - 本物の Anthropic では各段階を現在のモデルの対応集合に丸める（Opus 4.7+/5.x は
        //     'xhigh'/'max'、Opus/Sonnet 4.6 は 'max' まで、古いモデルは 'high' が上限）。丸めたことは
        //     ジェネレーターごとに 1 回 debugLogger.warn で記録する。これは baseURL が DeepSeek 互換
        //     エンドポイントに見えない場合に行うもので、DeepSeek 向けの設定を同じ認証プロファイルのまま
        //     api.anthropic.com に使っても 400 にならないようにするため。
        // 【補足】reasoning は `false`（推論無効）か、effort/budget_tokens を持つオブジェクトのユニオン型。
        effort?: ReasoningEffort;
        budget_tokens?: number;
      };
  proxy?: string | undefined;
  userAgent?: string;
  // Schema compliance mode for tool definitions
  // ツール定義のスキーマ準拠モード（'openapi_30' は OpenAPI 3.0 互換の JSON Schema に変換する）
  schemaCompliance?: 'auto' | 'openapi_30';
  // Context window size override. If set to a positive number, it will override
  // the automatic detection. Leave undefined to use automatic detection.
  // コンテキストウィンドウサイズの上書き。正の数を設定すると自動検出より優先される。
  // 自動検出を使うなら undefined のままにする。
  contextWindowSize?: number;
  // Custom HTTP headers to be sent with requests
  // リクエストに付与する独自 HTTP ヘッダー
  customHeaders?: Record<string, string>;
  // Extra body parameters to be merged into the request body
  // リクエストボディにマージされる追加パラメータ
  extra_body?: Record<string, unknown>;
  // When true, the model rejects enable_thinking=false with a 400 error
  // (e.g. qwen3.8-max-preview), so thinking must never be disabled on the wire.
  // true の場合、モデルは enable_thinking=false を 400 エラーで拒否する
  // （例: qwen3.8-max-preview）ため、通信上で思考（thinking）を無効化してはならない。
  thinkingMandatory?: boolean;
  // Supported input modalities. Unsupported media types are replaced with text
  // placeholders. Leave undefined to use automatic detection from model name.
  // 対応する入力モダリティ。非対応のメディアはテキストのプレースホルダーに置き換えられる。
  // モデル名からの自動検出を使うなら undefined のままにする。
  modalities?: InputModalities;
  // Image understanding detail sent on each `image_url` part. Undefined leaves
  // the decision to the server (qwen4-max defaults to 'high', ~16K image
  // tokens); 'low' trades resolution for tokens (~2.5K on qwen4-max). Only
  // applies to providers that read the OpenAI `detail` field.
  // 各 `image_url` パートに付ける画像理解の詳細度。undefined ならサーバーに任せる
  // （qwen4-max の既定は 'high' で画像 1 枚約 16K トークン）。'low' は解像度と引き換えに
  // トークンを節約する（qwen4-max で約 2.5K）。OpenAI の `detail` フィールドを読むプロバイダーにのみ有効。
  imageDetail?: 'low' | 'high' | 'auto';
  // When true, media parts in tool responses (including the built-in read_file
  // and MCP tools) are split into a follow-up `role: "user"` message instead of
  // being embedded inside the `role: "tool"` message. The OpenAI Chat
  // Completions spec only permits string / text-part content on tool messages;
  // strict OpenAI-compatible servers (e.g. doubao / new-api / LM Studio) drop or
  // reject anything else (HTTP 400 "Invalid 'messages' in payload"), so an image
  // read via read_file never reaches the model. Default: true (spec-compliant
  // and safe for permissive providers); set false to restore the legacy
  // embed-in-tool-message behavior. See QwenLM/qwen-code#4876, #3616.
  //
  // 日本語
  // true の場合、ツール応答内のメディアパート（組み込みの read_file や MCP ツールのものを含む）を
  // `role: "tool"` メッセージに埋め込まず、後続の `role: "user"` メッセージに分離する。
  // OpenAI Chat Completions の仕様では tool メッセージに許されるのは文字列かテキストパートのみで、
  // 厳格な OpenAI 互換サーバー（doubao / new-api / LM Studio など）はそれ以外を捨てるか拒否する
  // （HTTP 400 "Invalid 'messages' in payload"）。その結果 read_file で読んだ画像がモデルに届かない。
  // 既定は true（仕様準拠で、寛容なプロバイダーにも安全）。false で従来のツールメッセージ埋め込みに戻る。
  // QwenLM/qwen-code#4876, #3616 参照。
  splitToolMedia?: boolean;
  // OpenAI Chat Completions accepts tool result content as either a plain
  // string or an array of text content parts. Some older OpenAI-compatible
  // tool templates only read the string form, so this opt-in serializes
  // text-only tool results as strings while leaving the default spec-compliant
  // content-part shape unchanged.
  //
  // 日本語
  // OpenAI Chat Completions はツール結果の content として、プレーン文字列とテキストパート配列の
  // どちらも受け付ける。古い OpenAI 互換のツールテンプレートには文字列形式しか読まないものがあるため、
  // このオプトインでテキストのみのツール結果を文字列にシリアライズする。既定の仕様準拠な
  // パート配列形式は変わらない。
  toolResultContentFormat?: 'parts' | 'string';
};

// Keep the public ContentGeneratorConfigSources API, but reuse the generic
// source-tracking types from utils/configResolver to avoid duplication.
// 公開 API としての ContentGeneratorConfigSources 系の型名は残しつつ、重複を避けるため
// utils/configResolver の汎用的な「出所追跡（source-tracking）」型を再利用する。
// 【補足】sources は「どの設定値がどこ（settings / 環境変数 / CLI 引数 / 計算値 等）から来たか」を
// フィールドパスごとに記録するマップ。/model や /about 等で設定の出所を表示するのに使われる【推測】。
export type ContentGeneratorConfigSourceKind = ConfigSourceKind;
export type ContentGeneratorConfigSource = ConfigSource;
export type ContentGeneratorConfigSources = ConfigSources;

// 【補足】解決済み設定（config）と、その各フィールドの出所（sources）の組。
export type ResolvedContentGeneratorConfig = {
  config: ContentGeneratorConfig;
  sources: ContentGeneratorConfigSources;
};

function setSource(
  sources: ContentGeneratorConfigSources,
  path: string,
  source: ContentGeneratorConfigSource,
): void {
  sources[path] = source;
}

function getSeedSource(
  seed: ContentGeneratorConfigSources | undefined,
  path: string,
): ContentGeneratorConfigSource | undefined {
  return seed?.[path];
}

/**
 * Resolve ContentGeneratorConfig while tracking the source of each effective field.
 *
 * This function now primarily validates and finalizes the configuration that has
 * already been resolved by ModelConfigResolver. The env fallback logic has been
 * moved to the unified resolver to eliminate duplication.
 *
 * Note: The generationConfig passed here should already be fully resolved with
 * proper source tracking from the caller (CLI/SDK layer).
 *
 * 日本語
 * 実効的な各フィールドの出所を追跡しながら ContentGeneratorConfig を解決する。
 *
 * この関数は現在、主に ModelConfigResolver で解決済みの設定を検証し、仕上げる役割を担う。
 * 環境変数へのフォールバック処理は、重複をなくすため統一リゾルバーへ移された。
 *
 * 注意: ここに渡す generationConfig は、呼び出し側（CLI/SDK 層）で出所追跡込みで
 * 完全に解決済みである必要がある。
 *
 * 【補足】呼び出し元: packages/core/src/config/config.ts（認証更新・モデル切替時）。
 * 手順: 1) generationConfig をコピーし authType / reasoningSnapshot / proxy 等の計算フィールドを足す
 * 2) 計算フィールドの出所を 'computed' として記録 3) PROVIDER_SOURCED_FIELDS の出所を seed から引き継ぐ
 * 4) validateModelConfig() で検証し、不正ならエラーメッセージを連結して例外を投げる。
 * strictModelProvider が true の場合は、modelProviders で明示定義されたモデル向けの厳格なエラー型を使う。
 */
export function resolveContentGeneratorConfigWithSources(
  config: Config,
  authType: AuthType | undefined,
  generationConfig?: Partial<ContentGeneratorConfig>,
  seedSources?: ContentGeneratorConfigSources,
  options?: { strictModelProvider?: boolean },
): ResolvedContentGeneratorConfig {
  const sources: ContentGeneratorConfigSources = { ...(seedSources || {}) };
  const strictModelProvider = options?.strictModelProvider === true;

  // Build config with computed fields
  // 計算フィールドを加えて設定を組み立てる
  // 【補足】`'reasoningRouteBaseUrl' in generationConfig` はキーの「存在」を判定する。値が null でも
  // 明示指定として尊重し、キー自体がない場合だけ Config 側のレジストリ baseUrl を使う。
  const newContentGeneratorConfig: Partial<ContentGeneratorConfig> = {
    ...(generationConfig || {}),
    authType,
    reasoningSnapshot:
      generationConfig?.reasoningSnapshot ?? config?.getReasoningSnapshot?.(),
    reasoningRouteBaseUrl:
      generationConfig && 'reasoningRouteBaseUrl' in generationConfig
        ? generationConfig.reasoningRouteBaseUrl
        : config?.getCurrentModelRegistryBaseUrl?.(),
    proxy: config?.getProxy(),
  };

  // Set sources for computed fields
  // 計算フィールドの出所を記録する
  setSource(sources, 'authType', {
    kind: 'computed',
    detail: 'provided by caller',
  });
  if (config?.getProxy()) {
    setSource(sources, 'proxy', {
      kind: 'computed',
      detail: 'Config.getProxy()',
    });
  }

  // Preserve seed sources for fields that were passed in
  // 渡されたフィールドについては、seed（呼び出し側が事前に記録した出所）を保持する
  const seedOrUnknown = (path: string): ContentGeneratorConfigSource =>
    getSeedSource(seedSources, path) ?? { kind: 'unknown' };

  for (const field of PROVIDER_SOURCED_FIELDS) {
    if (generationConfig && field in generationConfig && !sources[field]) {
      setSource(sources, field, seedOrUnknown(field));
    }
  }

  // Validate required fields based on authType. This does not perform any
  // fallback resolution (resolution is handled by ModelConfigResolver).
  // authType に応じて必須フィールドを検証する。ここではフォールバックによる値の補完は
  // 一切行わない（解決は ModelConfigResolver の担当）。
  const validation = validateModelConfig(
    newContentGeneratorConfig as ContentGeneratorConfig,
    strictModelProvider,
  );
  if (!validation.valid) {
    throw new Error(validation.errors.map((e) => e.message).join('\n'));
  }

  return {
    config: newContentGeneratorConfig as ContentGeneratorConfig,
    sources,
  };
}

export interface ModelConfigValidationResult {
  valid: boolean;
  errors: Error[];
}

// 【補足】Vertex AI のプロジェクト ID を指定する環境変数名。
export const VERTEX_PROJECT_ENV_VAR = 'GOOGLE_CLOUD_PROJECT';

/**
 * Single definition of "a Vertex project is configured", shared by every gate
 * that decides whether Application Default Credentials are usable. Callers that
 * read from somewhere other than the process environment pass their own lookup
 * so all gates agree on whitespace handling.
 *
 * 日本語
 * 「Vertex のプロジェクトが設定されている」ことの唯一の定義で、アプリケーションデフォルト認証情報
 * （ADC: Application Default Credentials）が使えるかを判断するすべての判定箇所で共有する。
 * プロセスの環境変数以外から値を読む呼び出し側は独自の lookup を渡すことで、
 * 空白の扱いについてすべての判定箇所の結果を一致させる。
 * 【補足】lookup の既定値はアロー関数 `(key) => process.env[key]`（引数の既定値は Java にない機能）。
 */
export function hasVertexProjectConfigured(
  lookup: (key: string) => string | undefined = (key) => process.env[key],
): boolean {
  return !!lookup(VERTEX_PROJECT_ENV_VAR)?.trim();
}

/**
 * Vertex AI accepts Application Default Credentials in place of an API key:
 * with a project configured and no key passed, the @google/genai client
 * resolves ADC itself. Passing any key value instead switches the client to
 * Vertex Express mode and disables ADC, so the key must stay absent.
 *
 * An entry that declares its own key variable is excluded: falling back to ADC
 * there would authenticate as a different principal than the one configured,
 * silently, whenever that variable failed to be injected.
 *
 * 日本語
 * Vertex AI は API キーの代わりに ADC を受け付ける: プロジェクトが設定済みでキーを渡さなければ、
 * @google/genai クライアントが自分で ADC を解決する。何らかのキー値を渡すとクライアントは
 * Vertex Express モードに切り替わり ADC が無効になるため、キーは未指定のままにしておく必要がある。
 *
 * 独自のキー用環境変数を宣言しているエントリは対象外とする: そこで ADC にフォールバックすると、
 * その変数の注入に失敗したときに、設定したものとは別の主体（principal）として黙って認証されてしまうため。
 */
function usesVertexApplicationDefaultCredentials(
  config: ContentGeneratorConfig,
): boolean {
  return (
    config.authType === AuthType.USE_VERTEX_AI &&
    !config.apiKeyEnvKey &&
    hasVertexProjectConfigured()
  );
}

/**
 * Validate a resolved model configuration.
 * This is the single validation entry point used across Core.
 *
 * 日本語
 * 解決済みのモデル設定を検証する。
 * Core 全体で使われる唯一の検証入口。
 *
 * 【補足】例外は投げず、エラーを配列に集めて { valid, errors } で返す（呼び出し側が throw するか決める）。
 * isStrictModelProvider が true の場合は、modelProviders に明示登録されたモデル向けのエラー型
 * （Strict*Error）を使い、modelProviders.<authType>[].envKey 等の設定修正を案内するメッセージにする。
 */
export function validateModelConfig(
  config: ContentGeneratorConfig,
  isStrictModelProvider: boolean = false,
): ModelConfigValidationResult {
  const errors: Error[] = [];

  // Qwen OAuth doesn't need validation - it uses dynamic tokens
  // Qwen OAuth は検証不要（動的に取得するトークンを使うため）
  if (
    config.authType === AuthType.QWEN_OAUTH ||
    config.authType === AuthType.QWEN_SUBSCRIPTION
  ) {
    return { valid: true, errors: [] };
  }

  // API key is required for all other auth types
  // それ以外の認証方式では API キーが必須（Vertex の ADC 利用時を除く）
  if (!config.apiKey && !usesVertexApplicationDefaultCredentials(config)) {
    if (isStrictModelProvider) {
      errors.push(
        new StrictMissingCredentialsError(
          config.authType,
          config.model,
          config.apiKeyEnvKey,
        ),
      );
    } else {
      const envKey =
        config.apiKeyEnvKey || getDefaultApiKeyEnvVar(config.authType);
      errors.push(
        new MissingApiKeyError({
          authType: config.authType,
          model: config.model,
          baseUrl: config.baseUrl,
          envKey,
          explicitEnvKey: config.apiKeyEnvKey,
        }),
      );
    }
  }

  // Model is required
  // モデル名は必須
  if (!config.model) {
    if (isStrictModelProvider) {
      errors.push(new StrictMissingModelIdError(config.authType));
    } else {
      const envKey = getDefaultModelEnvVar(config.authType);
      errors.push(new MissingModelError({ authType: config.authType, envKey }));
    }
  }

  // Explicit baseUrl is required for Anthropic; Migrated from existing code.
  // Anthropic では baseUrl の明示指定が必須（既存コードから移植したもの）。
  // 【補足】内側の `else if (config.authType === AuthType.USE_ANTHROPIC)` は外側の条件で既に真であり、
  // 実質的に単なる else と同じ（冗長だが動作に影響はない）。
  if (config.authType === AuthType.USE_ANTHROPIC && !config.baseUrl) {
    if (isStrictModelProvider) {
      errors.push(
        new MissingBaseUrlError({
          authType: config.authType,
          model: config.model,
        }),
      );
    } else if (config.authType === AuthType.USE_ANTHROPIC) {
      errors.push(new MissingAnthropicBaseUrlEnvError());
    }
  }

  return { valid: errors.length === 0, errors };
}

// 【補足】出所情報（sources）が不要な呼び出し向けの簡易版。設定本体だけを返す。
export function createContentGeneratorConfig(
  config: Config,
  authType: AuthType | undefined,
  generationConfig?: Partial<ContentGeneratorConfig>,
): ContentGeneratorConfig {
  return resolveContentGeneratorConfigWithSources(
    config,
    authType,
    generationConfig,
  ).config;
}

// 【補足】プロバイダー実装モジュールの動的 import 失敗（同梱漏れ等）を、どのプロバイダーの
// 読み込みで失敗したか分かるエラーに包み直す。
function wrapProviderLoadError(error: unknown, authType: AuthType): unknown {
  return wrapLazyModuleLoadError(error, `the '${authType}' provider`);
}

// 【補足】遅延初期化（lazy initialization）用のプロキシ実装。
// 実際のプロバイダー実装（と LoggingContentGenerator）は、最初の generateContent 等の呼び出し、
// または preload() が呼ばれた時点で初めて loader() により動的 import・生成される。
// 起動時に重い SDK（openai / @anthropic-ai/sdk 等）を読み込まずに済ませ、CLI の起動を速くするため。
// - generatorPromise: 生成中/生成済みの Promise を 1 つだけ保持し、同時呼び出しでも loader は 1 回
//   （`??=` は「undefined/null のときだけ代入」する Null 合体代入演算子）。
// - preloadedOnly: 「先読み（preload）されただけで、まだ実際には使われていない」状態のフラグ。
//   resetPreload() はこの状態のときだけキャッシュを捨てる（認証クリア時に未使用の先読みを破棄する）。
// 【補足】`constructor(private readonly loader: ...)` はパラメータプロパティ構文で、
// 引数宣言と同時に private readonly フィールドを定義・代入する（Java のコンストラクタ代入の省略形）。
class LazyContentGenerator implements ContentGenerator {
  private generatorPromise?: Promise<ContentGenerator>;
  private preloadedOnly = false;

  constructor(private readonly loader: () => Promise<ContentGenerator>) {}

  private getGenerator(): Promise<ContentGenerator> {
    this.generatorPromise ??= this.loader();
    return this.generatorPromise;
  }

  private getGeneratorForUse(): Promise<ContentGenerator> {
    this.preloadedOnly = false;
    return this.getGenerator();
  }

  preload(): Promise<ContentGenerator> {
    if (!this.generatorPromise) {
      this.preloadedOnly = true;
    }
    return this.getGenerator();
  }

  resetPreload(): void {
    if (!this.preloadedOnly) return;
    this.preloadedOnly = false;
    this.generatorPromise = undefined;
  }

  async generateContent(
    request: GenerateContentParameters,
    userPromptId: string,
  ): Promise<GenerateContentResponse> {
    return (await this.getGeneratorForUse()).generateContent(
      request,
      userPromptId,
    );
  }

  async generateContentStream(
    request: GenerateContentParameters,
    userPromptId: string,
  ): Promise<AsyncGenerator<GenerateContentResponse>> {
    return (await this.getGeneratorForUse()).generateContentStream(
      request,
      userPromptId,
    );
  }

  async embedContent(
    request: EmbedContentParameters,
  ): Promise<EmbedContentResponse> {
    return (await this.getGeneratorForUse()).embedContent(request);
  }
}

// 【補足】ACP（packages/cli/src/acp-integration/acpAgent.ts）から呼ばれ、最初のリクエスト前に
// バックグラウンドでプロバイダー実装を読み込んでおく（初回応答の待ち時間を減らす）。
// Lazy でない ContentGenerator（テスト用モック等）なら何もしない。
/** @internal */
export async function preloadContentGenerator(
  generator: ContentGenerator,
): Promise<void> {
  if (generator instanceof LazyContentGenerator) {
    await generator.preload();
  }
}

// 【補足】packages/core/src/config/config.ts の clearAuth() やモデル/認証切替時に呼ばれ、
// 先読みされただけで未使用のジェネレーターを破棄する。
/** @internal */
export function resetPreloadedContentGenerator(
  generator: ContentGenerator | undefined,
): void {
  if (generator instanceof LazyContentGenerator) {
    generator.resetPreload();
  }
}

// 【補足】ContentGenerator を生成するファクトリ（Factory Method パターン）。
// 処理の流れ:
// 1. validateModelConfig() で設定を検証（不正なら例外）。authType 未設定も例外。
// 2. undici（HTTP クライアント）を先読みする。
// 3. authType ごとに「実装を動的 import して生成する関数」loadBaseGenerator を決める
//    （この時点ではまだ読み込まない。ただし QWEN_OAUTH だけは OAuth クライアント取得を即時に行う）。
// 4. LazyContentGenerator で包んで返す。初回使用時に実装と LoggingContentGenerator（ログ・テレメトリ用
//    デコレーター）を Promise.all で並列に読み込み、LoggingContentGenerator で実装を包む。
// isInitialAuth が true のときの Qwen OAuth は、キャッシュ済み認証情報が必須（対話的なログインを開始しない）。
// 呼び出し元: packages/core/src/config/config.ts の refreshAuth() 等、
// packages/core/src/core/baseLlmClient.ts（モデル別ジェネレーター生成）。
export async function createContentGenerator(
  generatorConfig: ContentGeneratorConfig,
  config: Config,
  isInitialAuth?: boolean,
): Promise<ContentGenerator> {
  const validation = validateModelConfig(generatorConfig, false);
  if (!validation.valid) {
    throw new Error(validation.errors.map((e) => e.message).join('\n'));
  }

  const authType = generatorConfig.authType;
  if (!authType) {
    throw new Error('ContentGeneratorConfig must have an authType');
  }

  // Provider constructors below synchronously build undici-backed fetch
  // options; load undici here so it stays out of the eager startup closure
  // (issue #7264).
  // 以下のプロバイダーのコンストラクタは undici ベースの fetch オプションを同期的に組み立てるため、
  // ここで undici を読み込んでおく。こうすることで undici を起動時に即座に読み込まれる
  // 依存の範囲（eager startup closure）から外せる（issue #7264）。
  await preloadRuntimeFetchModule();

  let loadBaseGenerator: () => Promise<ContentGenerator>;

  try {
    if (authType === AuthType.USE_OPENAI) {
      loadBaseGenerator = async () => {
        const { createOpenAIContentGenerator } = await import(
          './openaiContentGenerator/index.js'
        );
        return createOpenAIContentGenerator(generatorConfig, config);
      };
    } else if (authType === AuthType.USE_OPENAI_RESPONSES) {
      loadBaseGenerator = async () => {
        const { createOpenAIResponsesContentGenerator } = await import(
          './openaiResponsesContentGenerator/index.js'
        );
        return createOpenAIResponsesContentGenerator(generatorConfig, config);
      };
    } else if (authType === AuthType.QWEN_SUBSCRIPTION) {
      loadBaseGenerator = async () => {
        const { createSubscriptionContentGenerator } = await import(
          '../qwen/subscription-content-generator.js'
        );
        return createSubscriptionContentGenerator(generatorConfig, config);
      };
    } else if (authType === AuthType.QWEN_OAUTH) {
      const { getQwenOAuthClient: getQwenOauthClient } = await import(
        '../qwen/qwenOAuth2.js'
      );

      try {
        const qwenClient = await getQwenOauthClient(
          config,
          isInitialAuth ? { requireCachedCredentials: true } : undefined,
        );
        loadBaseGenerator = async () => {
          const { QwenContentGenerator } = await import(
            '../qwen/qwenContentGenerator.js'
          );
          return new QwenContentGenerator(qwenClient, generatorConfig, config);
        };
      } catch (error) {
        // 【補足】モジュール未検出エラーはそのまま再送出し（外側の catch で包み直される）、
        // それ以外の OAuth エラーはメッセージだけを持つ Error に変換する。
        if (getModuleNotFoundError(error)) {
          throw error;
        }
        throw new Error(error instanceof Error ? error.message : String(error));
      }
    } else if (authType === AuthType.USE_ANTHROPIC) {
      loadBaseGenerator = async () => {
        const { createAnthropicContentGenerator } = await import(
          './anthropicContentGenerator/index.js'
        );
        return createAnthropicContentGenerator(generatorConfig, config);
      };
    } else if (
      authType === AuthType.USE_GEMINI ||
      authType === AuthType.USE_VERTEX_AI
    ) {
      loadBaseGenerator = async () => {
        const { createLlmContentGenerator } = await import(
          './llm-content-generator/index.js'
        );
        return createLlmContentGenerator(generatorConfig, config);
      };
    } else {
      throw new Error(
        `Error creating contentGenerator: Unsupported authType: ${authType}`,
      );
    }
  } catch (error) {
    throw wrapProviderLoadError(error, authType);
  }

  return new LazyContentGenerator(async () => {
    try {
      const [baseGenerator, { LoggingContentGenerator }] = await Promise.all([
        loadBaseGenerator(),
        import('./loggingContentGenerator/index.js'),
      ]);
      return new LoggingContentGenerator(
        baseGenerator,
        config,
        generatorConfig,
      );
    } catch (error) {
      throw wrapProviderLoadError(error, authType);
    }
  });
}
