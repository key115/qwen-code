/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Process-level record of servers whose last connect requires authorization.
// It is deliberately separate from connection status: a server parks in
// AUTH_REQUIRED on its McpClient, while CLI commands that probe configs before
// any client exists still need to know the server asked for credentials.
//
// 日本語
// 直近の接続で認可（authorization）が必要になったサーバーを、プロセス単位で記録するもの。
// 接続状態とは意図的に分けている。サーバーは自分の McpClient 上で AUTH_REQUIRED 状態に留まるが、
// クライアントがまだ存在しない段階で設定を調べる CLI コマンドも、そのサーバーが認証情報を
// 求めたことを知る必要があるため。
//
// 【補足】このファイルの役割: OAuth が必要なサーバーを覚えておくグローバルな Map を 2 つ提供する。
// 書き込みは connector/httpAuthentication.ts（401 応答時）や client/mcpClient.ts、
// 読み取りは harness/cli の UI（ui/components/mcpAuthSession.ts など）や nonInteractiveOutput.ts。

// 【補足】キーはサーバー名（表示用）。同名サーバーが複数の設定元にあると区別できないので、
// 接続の判断には使わず、UI 表示などに使う。
export const mcpServerRequiresOAuth: Map<string, boolean> = new Map();

/**
 * The same record scoped by `McpServerKey`, for connection decisions. Names are
 * not unique across config sources, so the display map above must not decide
 * whether a particular pooled client parks.
 *
 * 日本語
 * 同じ記録を `McpServerKey`（server-key.ts 参照。設定元＋サーバー名）単位で持つもの。接続の判断に使う。
 * サーバー名は設定元をまたぐと一意ではないため、上の表示用 Map で「特定のプール済みクライアントを
 * 待機（park）させるか」を決めてはならない。
 */
export const mcpClientRequiresOAuth: Map<string, boolean> = new Map();
