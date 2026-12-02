/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP サーバー名の妥当性チェック。
// 呼び出し元: packages/cli/src/serve/acp-http/client-mcp-ws.ts（クライアント提供 MCP の WebSocket 接続）と
// packages/cli/src/acp-integration/acpAgent.ts。外部から受け取った名前をオブジェクトのキーとして使うため、
// 英数字・`_`・`-` のみ、長さ 1〜256 に制限する。
// RESERVED_SERVER_NAMES は `__proto__` 等のプロトタイプ汚染（prototype pollution）を防ぐための予約語。
// 戻り値型 `name is string` は型ガードで、true の後は name を string として扱える。

const VALID_SERVER_NAME = /^[A-Za-z0-9_-]+$/;
const RESERVED_SERVER_NAMES = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

export function isValidServerName(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    name.length <= 256 &&
    VALID_SERVER_NAME.test(name) &&
    !RESERVED_SERVER_NAMES.has(name)
  );
}
