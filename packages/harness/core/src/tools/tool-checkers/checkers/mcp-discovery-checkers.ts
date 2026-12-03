/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Permission checks for the lazy MCP discovery helpers, `mcp_list` and
 * `mcp_get`.
 *
 * They only describe what is connected. They stay rule-governed — a user can
 * deny one — but need no prompt of their own; refusing them would make lazy
 * MCP unusable before the first dispatch could even be asked about.
 *
 * 日本語
 * 遅延 MCP の探索用ヘルパー `mcp_list` と `mcp_get` の権限チェック。
 *
 * これらは接続中のものを説明するだけ。ルールの対象ではあり続ける（ユーザーは deny できる）が、
 * 独自のプロンプトは不要。これらを拒否すると、最初の呼び出し（dispatch）について確認する以前に
 * 遅延 MCP が使えなくなってしまう。
 *
 * 【補足】このファイルの役割: 2 つのツール用に alwaysAllowChecker() を作る。checker-registry.ts で登録。
 */

import { alwaysAllowChecker, type HostToolChecker } from '../rule-precedence.js';

export function createMcpListToolChecker(toolName: string): HostToolChecker {
  return alwaysAllowChecker(toolName, 'mcp.list.allow');
}

export function createMcpGetToolChecker(toolName: string): HostToolChecker {
  return alwaysAllowChecker(toolName, 'mcp.get.allow');
}
