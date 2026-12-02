/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: コードモード（code mode: LLM が書いた JavaScript を exec ツール経由で
// サンドボックス実行する仕組み）の出力文字列を上限文字数に収める小さなユーティリティ。
// 利用元: packages/core/src/code-mode/host.ts（ゲスト出力・エラー文の切り詰め）、
// packages/core/src/tools/exec.ts（EXEC_MAX_OUTPUT_CHARS をモデルへ返す結果の上限として使用）。

// 【補足】exec ツールの結果としてモデルに返す出力の最大文字数（コンテキストウィンドウ節約のため）。
export const EXEC_MAX_OUTPUT_CHARS = 32_000;

// 【補足】text が maxChars を超える場合、先頭と末尾を残して中央を省略マーカーで置き換える。
// 例: maxChars=100 なら「先頭 約半分 + マーカー + 末尾 残り」で合計ちょうど 100 文字になる。
// エラーのスタックトレースなど、先頭（原因）と末尾（最新の出力）の両方が重要な情報を残すための工夫。
// maxChars がマーカーより短い極端なケースでは単純に先頭だけを切り出す。
export function boundCodeModeOutput(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const marker = '\n… code mode output truncated …\n';
  if (maxChars <= marker.length) return text.slice(0, maxChars);
  const head = Math.ceil((maxChars - marker.length) / 2);
  const tail = maxChars - marker.length - head;
  return text.slice(0, head) + marker + (tail > 0 ? text.slice(-tail) : '');
}
