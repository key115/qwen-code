/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AuthType } from '../../utils/auth-type.js';
import { isDashScopeProvider } from '../openaiContentGenerator/provider/dashscope-detection.js';

// 【補足】このファイルの役割: OpenAI Responses API 互換エンドポイントごとの「方言（dialect）」、
// つまり送信形式の差異（音声のエンコード方式、動画対応、推論アイテムの再送可否など）を宣言的に定義する。
// baseUrl から resolveResponsesWireDialect() で方言を選び（responses-pipeline.ts のコンストラクタから呼ばれる）、
// responses-converter.ts / responses-pipeline.ts はベンダー名ではなくこの能力フラグを見て分岐する。
// 現在は 'openai'（厳格な OpenAI 仕様）と 'dashscope'（Alibaba Cloud DashScope 互換）の 2 種類。

export type ResponsesWireDialectName = 'openai' | 'dashscope';

export type ResponsesInlineAudioEncoding = 'raw_base64' | 'data_uri';

/**
 * Pure declarative wire-capability descriptor for an OpenAI Responses API
 * endpoint. Keeps `responses-converter.ts` free of vendor-name conditionals
 * and allows future Responses endpoints (e.g. vLLM, SGLang, Azure, xAI) to
 * declare their wire quirks without an OOP provider hierarchy.
 *
 * 日本語
 * OpenAI Responses API エンドポイントの、純粋に宣言的な送信能力の記述子。
 * `responses-converter.ts` にベンダー名による条件分岐を持ち込まずに済み、将来の Responses
 * エンドポイント（例: vLLM、SGLang、Azure、xAI）が、オブジェクト指向のプロバイダー継承階層なしに
 * 自分の送信形式の癖を宣言できるようにする。
 * 【補足】Chat Completions 側（openaiContentGenerator/provider/）はクラス継承で差異を表現しているが、
 * こちらはデータ（readonly フィールドのみのオブジェクト）で表現している点が設計上の違い。
 */
export interface ResponsesWireDialect {
  readonly name: ResponsesWireDialectName;
  /**
   * Wire encoding for inline `input_audio.data`:
   * - `'raw_base64'`: standard OpenAI Responses API (no `data:` URI prefix)
   * - `'data_uri'`: DashScope-compatible Responses API (`data:<mime>;base64,...`)
   *
   * 日本語
   * インライン `input_audio.data` の送信エンコーディング:
   * - `'raw_base64'`: 標準 OpenAI Responses API（`data:` URI 接頭辞なし）
   * - `'data_uri'`: DashScope 互換 Responses API（`data:<mime>;base64,...`）
   */
  readonly inlineAudioEncoding: ResponsesInlineAudioEncoding;
  /**
   * Audio format tokens accepted on `input_audio.format` (validated on inline
   * audio and, when `supportsFileAudio` is true, on `fileData` audio parts).
   *
   * 日本語
   * `input_audio.format` で受け付ける音声フォーマット名（インライン音声、および
   * `supportsFileAudio` が true の場合は `fileData` の音声パートで検証される）。
   */
  readonly inlineAudioFormats: ReadonlySet<string>;
  /**
   * Whether `fileData` audio references may be serialized as `input_audio`
   * (`audio_url` or `data:` URI).
   *
   * 日本語
   * `fileData` の音声参照を `input_audio`（`audio_url` または `data:` URI）として
   * シリアライズしてよいか。
   */
  readonly supportsFileAudio: boolean;
  /**
   * Whether inline and `fileData` video parts may be serialized as
   * `input_video`.
   *
   * 日本語
   * インラインおよび `fileData` の動画パートを `input_video` としてシリアライズしてよいか。
   */
  readonly supportsInputVideo: boolean;
  /**
   * Whether unsigned plaintext reasoning items (`{ id, plaintext: true }`) may
   * be replayed directly as `type: 'reasoning'` items instead of degrading to
   * a plain assistant message.
   *
   * 日本語
   * 署名の無い平文の推論アイテム（`{ id, plaintext: true }`）を、通常の assistant メッセージに
   * 格下げせず、`type: 'reasoning'` アイテムとしてそのまま再送してよいか。
   * 【補足】OPENAI_RESPONSES_DIALECT では false、DASHSCOPE_RESPONSES_DIALECT では true。
   * 公式 OpenAI は推論アイテムの再送に暗号化された内容（encrypted_content）を前提とするため false にしている【推測】。
   */
  readonly supportsPlaintextReasoningReplay: boolean;
  /**
   * Whether `tool_choice: 'required'` must be downgraded to `'auto'` when
   * reasoning is active for Qwen-family wire models.
   *
   * 日本語
   * Qwen 系の送信モデルで推論が有効なとき、`tool_choice: 'required'` を `'auto'` に
   * 格下げしなければならないか。
   */
  readonly downgradeRequiredToolChoiceOnReasoning: boolean;
  /**
   * Whether the endpoint supports the `x-dashscope-ossresourceresolve: enable`
   * header to resolve `oss://` media URIs.
   *
   * 日本語
   * エンドポイントが `oss://` メディア URI を解決するための
   * `x-dashscope-ossresourceresolve: enable` ヘッダーに対応しているか。
   */
  readonly supportsOssResourceResolveHeader: boolean;
}

const OPENAI_INLINE_AUDIO_FORMATS: ReadonlySet<string> = new Set([
  'wav',
  'mp3',
]);

const DASHSCOPE_INLINE_AUDIO_FORMATS: ReadonlySet<string> = new Set([
  'wav',
  'mp3',
  'aac',
  'flac',
  'ogg',
  'm4a',
]);

/**
 * Strict OpenAI Responses API dialect (`api.openai.com` and default for
 * unknown/generic Responses endpoints).
 *
 * 日本語
 * 厳格な OpenAI Responses API の方言（`api.openai.com`、および未知・汎用の Responses
 * エンドポイントのデフォルト）。
 * 【補足】Object.freeze で実行時にも変更不可にしている（readonly は型チェック時のみの制約のため）。
 */
export const OPENAI_RESPONSES_DIALECT: ResponsesWireDialect = Object.freeze({
  name: 'openai',
  inlineAudioEncoding: 'raw_base64',
  inlineAudioFormats: OPENAI_INLINE_AUDIO_FORMATS,
  supportsFileAudio: false,
  supportsInputVideo: false,
  supportsPlaintextReasoningReplay: false,
  downgradeRequiredToolChoiceOnReasoning: false,
  supportsOssResourceResolveHeader: false,
});

/**
 * DashScope-compatible Responses API dialect (DashScope regional hosts,
 * Model Studio / QwenCloud MaaS, and configured `DASHSCOPE_PROXY_BASE_URL`).
 *
 * 日本語
 * DashScope 互換 Responses API の方言（DashScope の各リージョンのホスト、Model Studio /
 * QwenCloud MaaS、および設定された `DASHSCOPE_PROXY_BASE_URL`）。
 */
export const DASHSCOPE_RESPONSES_DIALECT: ResponsesWireDialect = Object.freeze({
  name: 'dashscope',
  inlineAudioEncoding: 'data_uri',
  inlineAudioFormats: DASHSCOPE_INLINE_AUDIO_FORMATS,
  supportsFileAudio: true,
  supportsInputVideo: true,
  supportsPlaintextReasoningReplay: true,
  downgradeRequiredToolChoiceOnReasoning: true,
  supportsOssResourceResolveHeader: true,
});

/**
 * Resolve the immutable `ResponsesWireDialect` for a target Responses `baseUrl`
 * (honoring `DASHSCOPE_PROXY_BASE_URL` via `isDashScopeProvider()`).
 *
 * Unset/empty `baseUrl` always resolves to strict `OPENAI_RESPONSES_DIALECT`
 * (unlike Chat Completions' `isDashScopeProvider()`, which treats an omitted
 * `baseUrl` as DashScope).
 *
 * 日本語
 * 対象の Responses `baseUrl` に対する不変の `ResponsesWireDialect` を解決する
 * （`isDashScopeProvider()` を通じて `DASHSCOPE_PROXY_BASE_URL` も考慮する）。
 *
 * 未設定・空の `baseUrl` は常に厳格な `OPENAI_RESPONSES_DIALECT` に解決される
 * （省略された `baseUrl` を DashScope として扱う Chat Completions 側の `isDashScopeProvider()` とは異なる）。
 */
export function resolveResponsesWireDialect(
  baseUrl?: string,
): ResponsesWireDialect {
  if (!baseUrl) {
    return OPENAI_RESPONSES_DIALECT;
  }
  return isDashScopeProvider({
    authType: AuthType.USE_OPENAI_RESPONSES,
    baseUrl,
  })
    ? DASHSCOPE_RESPONSES_DIALECT
    : OPENAI_RESPONSES_DIALECT;
}
