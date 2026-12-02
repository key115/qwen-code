/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: モデルへ送るインラインメディア（base64 埋め込みの画像・音声など）のサイズ上限を
// 管理し、上限超えのパーツをテキストのプレースホルダーに差し替える。巨大な添付でリクエストサイズや
// コンテキストウィンドウ（トークン予算）が溢れるのを防ぐのが目的。
// 主な呼び出し元: packages/cli/src/nonInteractiveCli.ts、cli/src/ui/hooks/use-llm-stream.ts、
// cli/src/acp-integration/session/Session.ts（ユーザー入力の添付）、core/src/tools/mcp-tool.ts や
// omni/tool-result-media.ts（ツール結果のメディア）。

import type { Part } from '@google/genai';
import { sanitizeMimeForPlaceholder } from '../services/compactionInputSlimming.js';

/**
 * Default ceiling for a single inline media payload (image/audio/blob) sent to
 * the model, measured in decoded bytes. Oversized payloads blow up the request
 * size and token budget, so they are replaced with a text placeholder instead.
 *
 * 日本語
 * モデルに送る単一のインラインメディア（画像・音声・バイナリ）の既定上限。デコード後のバイト数で測る。
 * 大きすぎるペイロードはリクエストサイズとトークン予算を圧迫するため、代わりにテキストのプレースホルダーへ
 * 置き換える。（10 MiB）
 */
export const DEFAULT_MAX_INLINE_MEDIA_BYTES = 10 * 1024 * 1024;

/**
 * Resolve the inline-media byte ceiling, allowing override via the
 * `QWEN_CODE_MAX_INLINE_MEDIA_BYTES` env var. Falls back to the default for
 * missing, non-numeric, non-integer, or non-positive values.
 *
 * 日本語
 * インラインメディアのバイト上限を決定する。環境変数 `QWEN_CODE_MAX_INLINE_MEDIA_BYTES` で上書き可能。
 * 未設定・数値でない・整数でない・正でない値の場合は既定値にフォールバックする。
 * 【補足】呼ばれるたびに環境変数を読むので、プロセス実行中に値を変えても次回呼び出しから反映される。
 */
export function getMaxInlineMediaBytes(): number {
  const raw = process.env['QWEN_CODE_MAX_INLINE_MEDIA_BYTES'];
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_MAX_INLINE_MEDIA_BYTES;
  }
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0
    ? parsed
    : DEFAULT_MAX_INLINE_MEDIA_BYTES;
}

/**
 * Estimate the decoded byte length of a base64 string without decoding it.
 * Tolerates an optional `data:<mime>;base64,` prefix.
 *
 * 日本語
 * base64 文字列をデコードせずに、デコード後のバイト長を見積もる。
 * 先頭に `data:<mime>;base64,` プレフィックス（data URL 形式）が付いていても許容する。
 * 【補足】base64 は 4 文字で 3 バイトを表すので「文字数 × 3 / 4 − パディング（=）数」で求まる。
 */
export function approxBase64Bytes(base64: string): number {
  // Measure by string length (no decode/copy) so multi-MB payloads stay cheap
  // on the prompt hot path. Only scan for the comma when a data: prefix is
  // actually present; raw base64 (the common case) skips the scan entirely.
  // 文字列長だけで測る（デコードもコピーもしない）ことで、数 MB のペイロードでもプロンプト送信の
  // ホットパス上で安価に済ませる。カンマの探索は data: プレフィックスが実際にある場合だけ行い、
  // 素の base64（よくあるケース）では探索自体を省く。
  let start = 0;
  if (base64.startsWith('data:')) {
    const commaIndex = base64.indexOf(',');
    if (commaIndex !== -1) {
      start = commaIndex + 1;
    }
  }
  const length = base64.length - start;
  if (length === 0) {
    return 0;
  }
  // Padding chars are always trailing, so endsWith on the full string is safe.
  // パディング文字（=）は必ず末尾にあるので、文字列全体に endsWith を使っても安全。
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  return Math.floor((length * 3) / 4) - padding;
}

function formatMb(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1);
}

// 【補足】プレースホルダー末尾に付ける「対処方法」の既定文（ユーザー添付向け）。モデルが読む文字列なので英語のまま。
const DEFAULT_REMEDY =
  'Ask the user to resize/compress it, or reference it via an @file path so it can be read from disk.';

/**
 * Remedy for media that lives only inside a tool result, where no `@file`
 * path can supply it.
 *
 * 日本語
 * ツール結果の中にしか存在せず、`@file` パスで代わりに渡すことができないメディア向けの対処文。
 * 【補足】tools/mcp-tool.ts など、ツール結果のメディアを clamp する箇所で remedy 引数として渡される。
 */
export const TOOL_RESULT_MEDIA_REMEDY =
  'Ask the user to have the tool return a smaller or lower-resolution payload.';

/**
 * Build the placeholder text substituted for an oversized inline media part.
 *
 * 日本語
 * 上限超えのインラインメディアパーツの代わりに差し込むプレースホルダー文字列を組み立てる。
 * 【補足】例: `[Media omitted: image/png is ~12.3MB, exceeding the 10.0MB inline limit. Ask the user ...]`
 * `remedy: string = DEFAULT_REMEDY` は引数の既定値（Java のオーバーロードの代わりになる構文）。
 */
export function oversizedMediaPlaceholder(
  mimeType: string,
  bytes: number,
  limitBytes: number,
  remedy: string = DEFAULT_REMEDY,
): string {
  // Sanitize: the mime can originate from an untrusted resource/MCP server,
  // and is embedded into a bracketed envelope the model reads as text.
  // サニタイズする: MIME タイプは信頼できないリソースや MCP サーバー由来の場合があり、しかもモデルが
  // テキストとして読む角括弧の囲みに埋め込まれるため（プロンプトインジェクション対策）。
  const mime = sanitizeMimeForPlaceholder(mimeType);
  return (
    `[Media omitted: ${mime} is ~${formatMb(bytes)}MB, exceeding the ` +
    `${formatMb(limitBytes)}MB inline limit. ${remedy}]`
  );
}

/**
 * Guard a single Gemini {@link Part}: if it carries inline media larger than
 * `limitBytes`, return a text placeholder part instead; otherwise return the
 * part unchanged. Non-media parts pass through untouched.
 *
 * 日本語
 * Gemini の {@link Part} 1 つをガードする: `limitBytes` より大きいインラインメディアを持つなら、
 * 代わりにテキストのプレースホルダーパーツを返す。そうでなければパーツをそのまま返す。
 * メディアでないパーツは手を加えずに素通りする。
 * 【補足】既定引数 `getMaxInlineMediaBytes()` は呼び出しのたびに評価される（Java と違い、既定値は式）。
 */
export function clampInlineMediaPart(
  part: Part,
  limitBytes: number = getMaxInlineMediaBytes(),
  remedy?: string,
): Part {
  const data = part.inlineData?.data;
  if (!data) {
    return part;
  }
  const bytes = approxBase64Bytes(data);
  if (bytes <= limitBytes) {
    return part;
  }
  const mimeType = part.inlineData?.mimeType ?? 'application/octet-stream';
  return {
    text: oversizedMediaPlaceholder(mimeType, bytes, limitBytes, remedy),
  };
}
