/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 任意の例外値からメッセージ文字列を取り出す小さなヘルパー。
// Error インスタンスなら message、それ以外（文字列や任意値が throw された場合）は String() で文字列化する。
// client/index.ts から再エクスポートされる公開 API（harness 内の本番コードでの直接利用は見当たらない）。
export function getRequestErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
