/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted セッションに設定された権限ルール（allow/ask/deny）を、
// core の PermissionManager（permissions/permission-manager.ts）を使ってツール呼び出し 1 件ごとに評価する。
// 戻り値の PermissionDecision（'allow' / 'ask' / 'deny' / 'default' など）は、承認フローの要否判定に使われる。
// 主な呼び出し元: hosted-workspace-tool-turn.ts（ツール実行前の権限チェック）。
import { PermissionManager } from '@qwen-code/qwen-code-core/permissions/permission-manager.js';
import { buildPermissionCheckContext } from '@qwen-code/qwen-code-core/core/permission-helpers.js';
import type { PermissionDecision } from '@qwen-code/qwen-code-core/permissions/types.js';
import type { ManagedPermissionRules } from '@qwen-code/qwen-code-core/managed-runtime/managed-permission-rules.js';
import type { ToolCallRequestInfo } from '@qwen-code/qwen-code-core/core/turn.js';

// 【補足】MCP ツールの識別情報（サーバー名とサーバー側のツール名）。`mcp__サーバー__ツール` 形式の名前を組み立てるのに使う。
export interface HostedMcpPermissionIdentity {
  readonly serverName: string;
  readonly serverToolName: string;
}

// 【補足】ルール未設定なら 'default'（通常の承認方針に従う）。設定があれば、ルールだけを供給する最小構成の
// PermissionManager をその場で作って評価する。ツール実行は Harness ホストではなくリモートのワークスペースで
// 行われるため、プロジェクトルート・カレントディレクトリは '/' に固定し、ホストのファイルシステムを参照させない。
// 対象ツールに関係するルールが 1 つも無ければ 'default' を返す。
export async function evaluateHostedPermissionRules(
  rules: ManagedPermissionRules | undefined,
  call: ToolCallRequestInfo,
  mcpIdentity?: HostedMcpPermissionIdentity,
  mcpIdentities: readonly HostedMcpPermissionIdentity[] = [],
): Promise<PermissionDecision> {
  if (!rules) return 'default';
  const manager = new PermissionManager({
    getPermissionsAllow: () => [...rules.allow],
    getPermissionsAsk: () => [...rules.ask],
    getPermissionsDeny: () => [...rules.deny],
    // The remote Shell's unresolved segments require approval. Never inspect
    // the Harness host to classify the remote filesystem or working directory.
    // 【補足】（上の 2 行の訳）リモートシェルの未解決のセグメントは承認を必要とする。リモートのファイルシステムや
    // 作業ディレクトリを分類するために Harness ホストを調べてはならない。
    getShellExecutionSandbox: () => true,
    getProjectRoot: () => '/',
    getCwd: () => '/',
    getToolRegistry: () => ({
      getMcpToolIdentities: () => [...mcpIdentities],
    }),
  });
  manager.initialize();
  const name = mcpIdentity
    ? `mcp__${mcpIdentity.serverName}__${mcpIdentity.serverToolName}`
    : call.name;
  const context = buildPermissionCheckContext(
    name,
    call.args,
    '/',
    undefined,
    mcpIdentity,
  );
  return manager.hasRelevantRules(context)
    ? manager.evaluate(context)
    : 'default';
}
