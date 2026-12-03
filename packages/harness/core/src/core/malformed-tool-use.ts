/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: モデルが「壊れたツール呼び出し（malformed tool use）」
// ＝ JSON として解釈できない引数などを返したときに使う定数・エラー型をまとめている。
// 1. 1 回目の失敗では MALFORMED_TOOL_USE_RETRY_PROMPT をモデルに送り、再試行させる。
// 2. 再試行も失敗したら MalformedToolUseExhaustedError で打ち切る。
// 環境変数（<ブランド接頭辞>DISABLE_MALFORMED_TOOL_USE_RETRY）で 1 の自動再試行を無効化できる。
import { BRAND_FIXED_ENV_PREFIX } from '../config/brand.js';

import { parseBoolean } from '../config-service/features/gateParseUtils.js';

export const MALFORMED_TOOL_USE_CODE = 'MALFORMED_TOOL_USE';
export const MALFORMED_TOOL_USE_EXHAUSTED_CODE = 'MALFORMED_TOOL_USE_EXHAUSTED';
export const MALFORMED_TOOL_USE_RETRY_PROMPT =
  'Your tool call was malformed and could not be parsed. Please retry.';
export const MALFORMED_TOOL_USE_RETRY_DISABLE_ENV = `${BRAND_FIXED_ENV_PREFIX}DISABLE_MALFORMED_TOOL_USE_RETRY`;

// 【補足】code と error_code に同じ値を持たせているのは、呼び出し側（イベント変換や SDK 出力）が
// どちらのキー名で参照しても判定できるようにするため。retryable = false は
// 「上位の汎用リトライ機構では再試行しない」という意味（専用の再試行は別途 1 回だけ行う）。
// `readonly code = ...` はクラスフィールド宣言で、Java の final フィールド初期化に相当する。
export class MalformedToolUseError extends Error {
  readonly code = MALFORMED_TOOL_USE_CODE;
  readonly error_code = MALFORMED_TOOL_USE_CODE;
  readonly retryable = false;

  constructor() {
    super("The model's tool call could not be parsed.");
    this.name = 'MalformedToolUseError';
  }
}

export class MalformedToolUseExhaustedError extends Error {
  readonly code = MALFORMED_TOOL_USE_EXHAUSTED_CODE;
  readonly error_code = MALFORMED_TOOL_USE_EXHAUSTED_CODE;
  readonly retryable = false;

  constructor() {
    super("The model's tool call could not be parsed (retry also failed).");
    this.name = 'MalformedToolUseExhaustedError';
  }
}

// 【補足】環境変数が未設定・解釈不能なら parseBoolean は undefined を返し、`?? false` で
// 「無効化しない（＝再試行する）」がデフォルトになる。`??` は null/undefined のときだけ右辺を使う演算子。
export function isMalformedToolUseRetryDisabled(): boolean {
  return (
    parseBoolean(process.env[MALFORMED_TOOL_USE_RETRY_DISABLE_ENV]) ?? false
  );
}
