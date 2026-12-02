/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 音声などのメディア MIME タイプを正規化するユーティリティ。
// 非標準の MIME 別名を標準名へ寄せ、各 LLM API が要求する音声フォーマット名（wav/mp3 等）に変換する。
// 主な利用元: packages/core/src/core/openaiContentGenerator/converter.ts、
// packages/core/src/core/openaiResponsesContentGenerator/responses-converter.ts、
// packages/core/src/core/llm-content-generator/llm-content-generator.ts。

/**
 * Canonical MIME aliases for common non-standard audio MIME types produced by
 * OS file detectors or browsers (e.g. `audio/x-wav`, `audio/x-flac`). Shared
 * across Gemini, OpenAI Chat Completions, and OpenAI Responses converters so
 * alias tables stay in lockstep.
 *
 * 日本語
 * OS のファイル判定やブラウザが生成する、よくある非標準の音声 MIME タイプ
 * （例: `audio/x-wav`, `audio/x-flac`）から正規名への別名表。Gemini・OpenAI Chat Completions・
 * OpenAI Responses の各コンバーターで共有し、別名表がずれないようにしている。
 */
export const AUDIO_MIME_ALIASES: Readonly<Record<string, string>> = {
  'audio/x-wav': 'audio/wav',
  'audio/wave': 'audio/wav',
  'audio/vnd.wave': 'audio/wav',
  'audio/x-mp3': 'audio/mpeg',
  'audio/x-mpeg': 'audio/mpeg',
  'audio/mpeg3': 'audio/mpeg',
  'audio/x-ogg': 'audio/ogg',
  'audio/x-flac': 'audio/flac',
  'audio/x-aac': 'audio/aac',
  'audio/x-m4a': 'audio/m4a',
};

// 【補足】API に送る音声フォーマットのトークン。文字列リテラルのユニオン型で、
// Java の enum に近いが実体はただの文字列。
export type AudioWireFormat =
  | 'wav'
  | 'mp3'
  | 'aac'
  | 'flac'
  | 'ogg'
  | 'm4a'
  | 'webm';

// 【補足】正規化済み MIME → フォーマットトークンの対応表。ここに無い MIME は非対応として扱う。
const CANONICAL_AUDIO_MIME_TO_FORMAT: Readonly<
  Record<string, AudioWireFormat>
> = {
  'audio/wav': 'wav',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/aac': 'aac',
  'audio/flac': 'flac',
  'audio/ogg': 'ogg',
  'audio/mp4': 'm4a',
  'audio/m4a': 'm4a',
  'audio/webm': 'webm',
};

/**
 * Strip optional MIME parameters (`;codecs=...`, `;charset=...`), trim,
 * lowercase, and canonicalize known audio MIME aliases. Non-string runtime
 * inputs (e.g. `null` from persisted history) return `undefined`.
 *
 * 日本語
 * 任意の MIME パラメータ（`;codecs=...`, `;charset=...`）を除去し、前後空白を削り、小文字化し、
 * 既知の音声 MIME 別名を正規名に置き換える。文字列以外の実行時入力
 * （例: 永続化された履歴に入っていた `null`）には `undefined` を返す。
 * 【補足】型上は string | undefined だが、JSON から復元したデータは型どおりとは限らないため
 * typeof で実行時チェックしている。
 */
export function normalizeMediaMimeType(
  mimeType: string | undefined,
): string | undefined {
  if (typeof mimeType !== 'string') {
    return undefined;
  }
  const semicolonIndex = mimeType.indexOf(';');
  const baseType =
    semicolonIndex >= 0 ? mimeType.slice(0, semicolonIndex) : mimeType;
  const normalized = baseType.trim().toLowerCase();
  // 【補足】`in` や通常のプロパティ参照だと 'constructor' 等のプロトタイプ上のキーにも反応するため、
  // 自身のプロパティかどうかだけを見る Object.hasOwn を使う。
  return Object.hasOwn(AUDIO_MIME_ALIASES, normalized)
    ? AUDIO_MIME_ALIASES[normalized]
    : normalized;
}

/**
 * Resolve a raw audio MIME type (including parameters and aliases such as
 * `audio/x-wav; codecs=1`) into its canonical MIME type and wire format token.
 * Uses `Object.hasOwn` to avoid prototype-chain lookups.
 *
 * 日本語
 * 生の音声 MIME タイプ（`audio/x-wav; codecs=1` のようにパラメータや別名を含むもの）を、
 * 正規 MIME タイプと送信用フォーマットトークンに解決する。
 * プロトタイプチェーンの参照を避けるため `Object.hasOwn` を使う。
 * 【補足】非対応の MIME なら undefined を返すので、呼び出し側は音声として送らない等の判断をする。
 */
export function resolveAudioMimeAndFormat(
  mimeType: string | undefined,
): { mimeType: string; format: AudioWireFormat } | undefined {
  const canonical = normalizeMediaMimeType(mimeType);
  if (!canonical || !Object.hasOwn(CANONICAL_AUDIO_MIME_TO_FORMAT, canonical)) {
    return undefined;
  }
  return {
    mimeType: canonical,
    format: CANONICAL_AUDIO_MIME_TO_FORMAT[canonical],
  };
}

/**
 * Strip a leading `data:<mime>[;params];base64,` (or RFC 2397 empty-MIME
 * `data:;base64,`) prefix if present, returning raw base64 payload bytes.
 *
 * 日本語
 * 先頭に `data:<mime>[;params];base64,`（または RFC 2397 の MIME 省略形 `data:;base64,`）の
 * 接頭辞があれば取り除き、生の base64 ペイロードを返す。接頭辞が無ければそのまま返す。
 */
export function stripBase64DataUriPrefix(data: string): string {
  return data.replace(/^data:[^,]*;base64,/i, '');
}
