/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: HTTP ヘッダーのレコードを扱う小さなユーティリティ。
// 呼び出し元: request/customRequestBuilder.ts の json()（Content-Type が未設定のときだけ付与）。

/** 仅在不存在大小写等价的 HTTP 标头时写入。 （大文字小文字を無視して同名のヘッダーが存在しない場合にのみ書き込む。） */
export function setHeaderIfMissing(
  headers: Record<string, string>,
  name: string,
  value: string,
): void {
  const lowerName = name.toLowerCase();
  if (!Object.keys(headers).some((key) => key.toLowerCase() === lowerName)) {
    headers[name] = value;
  }
}
