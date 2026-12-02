/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP サーバー再起動（再探索）のタイムアウト値を、デーモン側と
// SDK 側で共有するための定数定義。
// - デーモン側: packages/cli/src/serve/workspace-service/index.ts が `timeoutMs` として使う。
// - SDK 側: packages/sdk-typescript/src/daemon/DaemonClient.ts が両定数を足して、クライアントの
//   タイムアウト（300 秒 + 30 秒）にする。
// 【補足】`300_000` の `_` は数値リテラルの桁区切り（Java の 300_000 と同じ）。

// Upper bound on a single MCP server (re)discovery. The MCP manager's
// per-server discovery can take up to 5 minutes
// (McpClientManager.MAX_DISCOVERY_TIMEOUT_MS). Both the bridge
// (server-side race deadline) and the SDK (client-side default) must
// agree on this value
//
// 日本語
// 1 つの MCP サーバーの（再）探索にかける時間の上限。MCP マネージャーのサーバーごとの探索は
// 最大 5 分かかりうる（McpClientManager.MAX_DISCOVERY_TIMEOUT_MS）。ブリッジ（サーバー側の
// race の期限）と SDK（クライアント側の既定値）の両方がこの値で合意していなければならない。
export const MCP_RESTART_SERVER_DEADLINE_MS = 300_000;

// Extra headroom so the client AbortSignal never fires before the
// daemon finishes serializing its success/error response.
// 日本語訳: デーモンが成功/エラー応答のシリアライズを終える前に、クライアント側の AbortSignal が
// 発火してしまわないようにするための追加の余裕時間。
export const MCP_RESTART_CLIENT_HEADROOM_MS = 30_000;
