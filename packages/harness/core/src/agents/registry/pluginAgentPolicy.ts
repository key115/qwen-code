/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AgentDefinition } from '../types.js';

/**
 * Drops frontmatter fields that a plugin author must not be allowed to set on a
 * shipped agent: lifecycle hooks, MCP servers, permission mode, and any
 * isolation mode other than `worktree`. Silent on purpose — plugin authors
 * learn the rule from the changelog rather than warnings the model would
 * reflect back to users.
 *
 * 日本語
 * プラグインに同梱されたエージェントについて、プラグイン作者に設定を許してはならない
 * frontmatter（定義ファイル先頭の YAML メタデータ）項目を取り除く: ライフサイクルフック、
 * MCP サーバー、権限モード、そして `worktree` 以外の分離（isolation）モード。
 * あえて警告を出さない。プラグイン作者には警告ではなく変更履歴（changelog）でルールを
 * 知ってもらう。警告を出すとモデルがそれをユーザーにそのまま伝えてしまうため。
 *
 * 【補足】このファイルの役割: サードパーティ製プラグインのエージェントが、フック実行や
 * MCP サーバー起動、権限モード昇格（例: 確認なし実行）を通じてユーザー環境で任意の処理を
 * 行えないようにするセキュリティ上の制限。引数オブジェクトを直接書き換える（破壊的変更）。
 * 呼び出し元: src/agents/registry/agentRegistry.ts（プラグイン由来の定義を登録する箇所）。
 */
export function stripUnsafePluginFields(agent: AgentDefinition): void {
  agent.hooks = undefined;
  agent.mcpServers = undefined;
  agent.permissionMode = undefined;
  agent.isolation = agent.isolation === 'worktree' ? 'worktree' : undefined;
}
