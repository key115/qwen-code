/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ストリーミング応答のチャンクが「ユーザーに見える出力」を
// 含むかを判定する述語 hasUserVisibleContent を提供する。
// loggingContentGenerator.ts のストリームラッパーが、TTFT（最初のトークンまでの時間）を
// 記録する最初のチャンクを見つけるために使う。
import type { GenerateContentResponse } from '@google/genai';
import { getToolCallPreparations } from '../tool-call-preparation.js';

/**
 * Detects whether a streaming chunk contains user-visible model output.
 *
 * Used by the LoggingContentGenerator stream wrapper to identify the first
 * chunk that should trigger TTFT (time-to-first-token) measurement.
 *
 * A chunk is "user-visible" if it carries a tool-call preparation, or if any
 * normalized Part in candidates[0].content.parts is one of:
 *   - text with a non-empty string
 *   - functionCall (tool use — even tool-call-only responses count)
 *   - inlineData (image, binary blob)
 *   - executableCode (sandbox / code-execution responses)
 *   - thought / reasoning content (provider-dependent; o1, qwen thinking, Anthropic <thinking>)
 *
 * The OpenAI and Anthropic generators emit the functionCall part only once the
 * call's arguments are complete, but announce the call earlier as a
 * preparation, which ACP already shows as a preparing tool call. Counting the
 * preparation keeps TTFT from spanning the whole tool-call-only response.
 *
 * Chunks containing only role metadata, only usageMetadata (final summary
 * chunk), or empty parts are NOT user-visible — TTFT should not fire on these.
 *
 * Centralised here (single predicate over the normalized GenerateContentResponse
 * shape) so the four provider generators (Anthropic / OpenAI / Gemini / Qwen)
 * don't each need their own first-token logic. Each provider already normalizes
 * its native chunk shape to GenerateContentResponse before LoggingContentGenerator
 * sees it (see loggingContentGenerator.ts generateContentStream).
 *
 * 日本語
 * ストリーミングのチャンクがユーザーに見えるモデル出力を含むかどうかを判定する。
 *
 * LoggingContentGenerator のストリームラッパーが、TTFT（time-to-first-token）計測の
 * きっかけとなる最初のチャンクを特定するために使う。
 *
 * チャンクが「ユーザーに見える」とは、ツール呼び出しの準備（tool-call preparation）を
 * 含むか、candidates[0].content.parts の正規化済み Part のいずれかが次のどれかである場合:
 *   - 空でない文字列の text
 *   - functionCall（ツール使用。ツール呼び出しだけの応答も対象）
 *   - inlineData（画像、バイナリ blob）
 *   - executableCode（サンドボックス / コード実行の応答）
 *   - thought / 推論（reasoning）コンテンツ（プロバイダー依存。o1、qwen thinking、Anthropic <thinking>）
 *
 * OpenAI と Anthropic のジェネレーターは、呼び出しの引数がそろってから初めて functionCall
 * Part を出すが、それより前に「準備（preparation）」として呼び出しを予告する。ACP は
 * これを準備中のツール呼び出しとして既に表示している。準備も数えることで、ツール呼び出し
 * だけの応答で TTFT が応答全体の長さに膨らむのを防ぐ。
 *
 * role メタデータだけ、usageMetadata だけ（最後の集計チャンク）、または空 parts だけの
 * チャンクはユーザーに見えない。TTFT はこれらで発火させてはならない。
 *
 * 正規化済み GenerateContentResponse 形式に対する単一の述語としてここに集約しているので、
 * 4 つのプロバイダージェネレーター（Anthropic / OpenAI / Gemini / Qwen）がそれぞれ独自の
 * 先頭トークン判定を持つ必要がない。各プロバイダーは LoggingContentGenerator に渡す前に、
 * ネイティブなチャンク形式を GenerateContentResponse に正規化済み
 * （loggingContentGenerator.ts の generateContentStream を参照）。
 */
export function hasUserVisibleContent(chunk: GenerateContentResponse): boolean {
  if (getToolCallPreparations(chunk).length > 0) return true;
  const parts = chunk.candidates?.[0]?.content?.parts;
  if (!parts || parts.length === 0) return false;
  return parts.some(isUserVisiblePart);
}

// 【補足】Part 1 個の判定。引数を unknown で受けて型を絞り込む防御的な書き方で、
// プロバイダー由来の想定外の値（null やプリミティブ）でも例外を出さず false を返す。
function isUserVisiblePart(part: unknown): boolean {
  if (part === null || typeof part !== 'object') return false;
  const p = part as {
    text?: unknown;
    functionCall?: unknown;
    inlineData?: unknown;
    executableCode?: unknown;
    thought?: unknown;
  };
  if (typeof p.text === 'string' && p.text.length > 0) return true;
  if (p.functionCall !== undefined) return true;
  if (p.inlineData !== undefined) return true;
  if (p.executableCode !== undefined) return true;
  // `thought` is a boolean flag in this codebase — `true` means the part
  // carries reasoning content, false / absent means none (see loggingContentGenerator.ts
  // where `part.thought ? {...} : {}` is the canonical pattern). Match strict `=== true`
  // rather than checking presence — `thought: false` parts are explicitly NOT user-visible.
  // `thought` はこのコードベースでは真偽値フラグ。`true` は Part が推論コンテンツを持つこと、
  // false / 未設定は持たないことを表す（loggingContentGenerator.ts の
  // `part.thought ? {...} : {}` が典型パターン）。存在チェックではなく厳密に `=== true` で判定する。
  // `thought: false` の Part は明示的に「ユーザーに見えない」扱い。
  if (p.thought === true) return true;
  return false;
}
