/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 非対話（Headless）モードで SDK / stream-json に出力するツール結果テキストを、
// JSON 文字列としてのバイト数上限（64 KiB）に収まるよう切り詰める薄いラッパー。
// 主な呼び出し元: packages/cli/src/nonInteractive/io/BaseJsonOutputAdapter.ts（tool_result ブロック生成時）。
// 実際の切り詰めロジックは packages/cli/src/utils/json-string-byte-projection.ts にあり、
// 上限超過時は先頭約 20%・末尾約 80% を残して間にマーカー文字列を挿入する。
import { projectJsonStringToByteBudget } from '../../utils/json-string-byte-projection.js';

// 【補足】JSON エンコード後（引用符・エスケープ込み）のバイト数上限。65_536 は数値区切り文字付きの 64 KiB。
// 巨大なツール出力（大きなファイルの読み取り結果など）で 1 行の JSON が肥大化し、
// SDK 側のパーサーやパイプを圧迫するのを防ぐ。
export const HEADLESS_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET = 65_536;
// 【補足】切り詰めが発生した位置に差し込む目印。受け手が省略されたことを判別できるようにする。
export const HEADLESS_TOOL_RESULT_TEXT_TRUNCATION_MARKER =
  '\n[... truncated for Headless transport ...]\n';

// 【補足】ツール結果の文字列を受け取り、上限内ならそのまま、超えていれば切り詰め済みの文字列を返す。
export function projectHeadlessToolResultContent(value: string): string {
  return projectJsonStringToByteBudget(
    value,
    HEADLESS_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET,
    HEADLESS_TOOL_RESULT_TEXT_TRUNCATION_MARKER,
  );
}
