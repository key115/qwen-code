/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 環境変数の文字列を「正の整数」として解釈するユーティリティ。
// value が未設定・空・数字以外を含む（"-1", "1.5", "10ms" など）・0・安全な整数範囲
// （Number.MAX_SAFE_INTEGER）超過のいずれかなら fallback を返す。
// `value?.trim()` はオプショナルチェーン: value が undefined なら trim を呼ばず undefined になる
// （Java の null チェック付き呼び出しに相当）。
// 主な利用箇所: packages/cli/src/config/config.ts、packages/cli/src/nonInteractiveCli.ts、
// packages/cli/src/serve/fast-path.ts。
export function parsePositiveIntegerEnv(
  value: string | undefined,
  fallback: number,
): number {
  const trimmed = value?.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) {
    return fallback;
  }

  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}
