/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// Files for 'qwen mcp approve' / 'qwen mcp reject' commands (issue #4615).
// qwen mcp approve と qwen mcp reject のコマンド定義（#4615）。
//
// 【補足】このファイルの役割: 「承認が必要な（gated）」MCP サーバーに対する承認・拒否を
// CLI から記録するサブコマンドを提供する。
// - gated なサーバー = プロジェクトの .mcp.json やワークスペースの .qwen/settings.json 由来のもの。
//   リポジトリを clone しただけで任意コマンドが起動されるのを防ぐため、ユーザーの明示的な承認を要求する。
// - 判断は packages/cli/src/config/mcpApprovals.ts の LoadedMcpApprovals.setState() で
//   ~/.qwen/mcpApprovals.json に保存される（設定ハッシュに結び付く）。
// - packages/cli/src/commands/mcp.ts で approveCommand / rejectCommand として登録される。
// - 対話セッション側の承認 UI と同じ保存先を使うので、どちらで判断しても結果は共有される【推測】。
import type { CommandModule } from 'yargs';
import type { MCPServerConfig } from '@qwen-code/qwen-code-core';
import { isGatedMcpScope } from '@qwen-code/qwen-code-core';
import { writeStdoutLine } from '../../utils/stdioHelpers.js';
import { loadSettings } from '../../config/settings.js';
import { assembleMcpServers } from '../../config/mcpServers.js';
import {
  loadMcpApprovals,
  type McpApprovalStatus,
} from '../../config/mcpApprovals.js';

/**
 * All gated (approval-requiring) servers visible from `cwd` — project
 * `.mcp.json` plus workspace `.qwen/settings.json` (#4615). Non-gated sources
 * (user/system/extension) never need approval and are excluded.
 */
// cwd から見える承認対象のサーバーを集める。
// 対象はプロジェクトの .mcp.json とワークスペースの .qwen/settings.json。
// ユーザー、システム、拡張機能由来のサーバーは承認不要なので除く（#4615）。
// 【補足】assembleMcpServers()（packages/cli/src/config/mcpServers.ts）が settings と .mcp.json を
// 優先順位付きで統合し、各設定に scope を付ける。その scope を core の isGatedMcpScope() で判定する。
// Record<string, MCPServerConfig> は Java の Map<String, MCPServerConfig> に相当するプレーンオブジェクト。
function loadGatedServers(cwd: string): Record<string, MCPServerConfig> {
  const settings = loadSettings(cwd);
  const all = assembleMcpServers(settings.merged.mcpServers, cwd);
  const gated: Record<string, MCPServerConfig> = {};
  for (const [serverName, config] of Object.entries(all)) {
    if (isGatedMcpScope(config.scope)) {
      gated[serverName] = config;
    }
  }
  return gated;
}

// 【補足】approve / reject 両コマンドの共通処理。
// 引数: name = 対象サーバー名（省略可）、status = 記録する判断、all = true ならすべての gated サーバーが対象。
// 手順:
//   1. カレントディレクトリから gated サーバーを集める（0 件なら案内して終了）
//   2. 対象サーバー名の一覧を決める（--all なら全件、名前指定なら 1 件、どちらも無ければ案内して終了）
//   3. 各対象について設定ハッシュ付きで判断を保存し、結果を標準出力に書く
// 存在しないサーバー名はエラー終了せず、利用可能な名前を表示して次へ進む（continue）。
async function setProjectServerStatus(
  name: string | undefined,
  status: McpApprovalStatus,
  all: boolean,
): Promise<void> {
  const cwd = process.cwd();
  const servers = loadGatedServers(cwd);

  const names = Object.keys(servers);
  if (names.length === 0) {
    writeStdoutLine(
      'No approval-requiring MCP servers found (looked in .mcp.json and .qwen/settings.json).',
    );
    return;
  }

  const verb = status === 'approved' ? 'Approved' : 'Rejected';
  const approvals = loadMcpApprovals();

  // 【補足】ネストした三項演算子。--all 優先、次に name、どちらも無ければ空配列。
  const targets = all ? names : name ? [name] : [];
  if (targets.length === 0) {
    writeStdoutLine('Specify a server name or pass --all.');
    return;
  }

  for (const target of targets) {
    const config = servers[target];
    if (!config) {
      writeStdoutLine(
        `Server "${target}" not found. Available: ${names.join(', ')}`,
      );
      continue;
    }
    // The decision binds to this exact config's hash: editing the server in
    // its source file later returns it to pending (issue #4615).
    // 承認・拒否の判断はこの設定のハッシュとひも付く。
    // 後から元のファイルでサーバー設定を変更すると再び承認待ちになる（#4615）。
    await approvals.setState(cwd, target, config, status);
    writeStdoutLine(
      `${verb} MCP server "${target}" (bound to its current config).`,
    );
  }

  // 【補足】すでに起動中の対話セッションには反映されず、次回起動時の MCP 接続で承認状態が参照される。
  if (status === 'approved') {
    writeStdoutLine(
      'Approved servers connect in your next interactive session.',
    );
  }
}

// 【補足】yargs の CommandModule。command の `[name]` は省略可能な位置引数を表す。
// builder でオプションを定義し、handler で実処理を呼ぶ（Java の picocli の @Command に近い役割）。
// argv は型が緩い（unknown 相当）ため `as string | undefined` で型アサーションしている。
export const approveCommand: CommandModule = {
  command: 'approve [name]',
  describe:
    'Approve a gated MCP server (.mcp.json or workspace .qwen/settings.json)',
  builder: (yargs) =>
    yargs
      .usage('Usage: qwen mcp approve [options] [name]')
      .positional('name', {
        describe: 'Name of the gated server to approve',
        type: 'string',
      })
      .option('all', {
        describe: 'Approve all gated servers in this workspace',
        type: 'boolean',
        default: false,
      }),
  handler: async (argv) => {
    await setProjectServerStatus(
      argv['name'] as string | undefined,
      'approved',
      argv['all'] as boolean,
    );
  },
};

// 【補足】reject は approve と同じ処理で、記録する status が 'rejected' になる点だけが異なる。
// 拒否したサーバーは設定が変更されるまで接続されない（変更されるとハッシュ不一致で pending に戻る）。
export const rejectCommand: CommandModule = {
  command: 'reject [name]',
  describe:
    'Reject a gated MCP server (.mcp.json or workspace .qwen/settings.json)',
  builder: (yargs) =>
    yargs
      .usage('Usage: qwen mcp reject [options] [name]')
      .positional('name', {
        describe: 'Name of the gated server to reject',
        type: 'string',
      })
      .option('all', {
        describe: 'Reject all gated servers in this workspace',
        type: 'boolean',
        default: false,
      }),
  handler: async (argv) => {
    await setProjectServerStatus(
      argv['name'] as string | undefined,
      'rejected',
      argv['all'] as boolean,
    );
  },
};
