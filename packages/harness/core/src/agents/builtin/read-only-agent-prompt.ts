/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shared prompt fragments for the read-only subagents (Explore, Plan).
 *
 * Both run under READ_ONLY_SUBAGENT_DISALLOWED_TOOLS and must state the same
 * prohibitions and the same shell allowlist; keeping the text here means the
 * two prompts cannot drift apart.
 *
 * 日本語
 * 読み取り専用サブエージェント（Explore, Plan）で共有するプロンプト断片。
 *
 * どちらも READ_ONLY_SUBAGENT_DISALLOWED_TOOLS の下で動き、同じ禁止事項と同じシェル許可リストを
 * 示す必要がある。文面をここに集約することで、2 つのプロンプトの内容がずれていくのを防ぐ。
 *
 * 【補足】このファイルの役割: 呼び出し元は builtin/explore-agent.ts と builtin/plan-agent.ts。
 * ここでの禁止はあくまで「モデルへの指示」であり、実際の強制はツールの除外（disallowedTools）と
 * 権限システムで行われる。プロンプトとツール構成が一致していることが重要。
 */

import {
  EDIT_TOOL_NAME,
  SHELL_TOOL_NAME,
  POWERSHELL_TOOL_NAME,
  WRITE_FILE_TOOL_NAME,
} from '../../tools/tool-names.js';
import type { ToolRegistry } from '../../tools/tool-registry.js';

/**
 * Shell commands the read-only agents may run.
 *
 * Select examples for the active shell.
 *
 * 日本語
 * 読み取り専用エージェントが実行してよいシェルコマンド。
 *
 * 有効なシェルに合わせた例を選ぶ。（この一覧は Bash 用。PowerShell 用は renderShellRules 内に直書き）
 */
const READ_ONLY_SHELL_COMMANDS = [
  'ls',
  'git status',
  'git log',
  'git diff',
  'find',
  'cat',
  'head',
  'tail',
] as const;

// 【補足】Bash で禁止するコマンド例（プロンプト表示用の文字列）。
const FORBIDDEN_SHELL_COMMANDS =
  'mkdir, touch, rm, cp, mv, git add, git commit, npm install, pip install';

/**
 * Renders the READ-ONLY prohibition banner.
 *
 *
 * 日本語
 * 「読み取り専用（READ-ONLY）」の禁止事項バナーを生成する。
 *
 * @param taskKind names the task in the banner, e.g. `'exploration'`.（バナー内でのタスク名。例: `'exploration'`）
 * @param roleSentence what the agent may do instead, ending with a period.（代わりにエージェントが行ってよいこと。末尾はピリオドで終える）
 */
export function renderReadOnlyModeBlock(
  taskKind: string,
  roleSentence: string,
): string {
  return `=== CRITICAL: READ-ONLY MODE - NO FILE MODIFICATIONS ===
This is a READ-ONLY ${taskKind} task. You are STRICTLY PROHIBITED from:
- Creating new files (no ${WRITE_FILE_TOOL_NAME}, touch, or file creation of any kind)
- Modifying existing files (no ${EDIT_TOOL_NAME} operations)
- Deleting files (no rm or deletion)
- Moving or copying files (no mv or cp)
- Creating temporary files anywhere, including /tmp
- Using redirect operators (>, >>, |) or heredocs to write to files
- Running ANY commands that change system state

Your role is EXCLUSIVELY to ${roleSentence} You do NOT have access to file editing tools - attempting to edit files will fail.`;
}

/** Renders shell-specific examples for the invocation's available tools. （この呼び出しで使えるツールに応じて、シェル別の使用例を生成する。） */
// 【補足】Bash と PowerShell それぞれについて、有効なら「許可コマンド」「禁止コマンド」の 2 行を返す。
// toolRegistry 未指定時は Bash だけ有効とみなす。extraReadOnlyCommands は Explore が Glob/Grep の代わりに
// シェルで使う find/grep 等で、許可リストに追加される（`new Set` で重複を除去）。
export function renderShellRules(
  extraReadOnlyCommands: readonly string[] = [],
  toolRegistry?: Pick<ToolRegistry, 'hasToolEnabled'>,
): string[] {
  return [SHELL_TOOL_NAME, POWERSHELL_TOOL_NAME].flatMap((shellName) => {
    const enabled =
      toolRegistry?.hasToolEnabled(shellName) ?? shellName === SHELL_TOOL_NAME;
    if (!enabled) return [];
    const isBash = shellName === SHELL_TOOL_NAME;
    const allowed = [
      ...new Set([
        ...(isBash
          ? READ_ONLY_SHELL_COMMANDS
          : [
              'Get-ChildItem',
              'git status',
              'git log',
              'git diff',
              'Get-Content',
              'Select-String',
              'Select-Object -First/-Last',
            ]),
        // Explore routes search fallbacks through Bash when both are available.
        // 両方のシェルが使えるとき、Explore は検索のフォールバックを Bash 経由にする
        // （そのため PowerShell 側には追加コマンドを載せない）。
        ...(isBash || !toolRegistry?.hasToolEnabled(SHELL_TOOL_NAME)
          ? extraReadOnlyCommands
          : []),
      ]),
    ].join(', ');
    const forbidden = isBash
      ? FORBIDDEN_SHELL_COMMANDS
      : 'New-Item, Remove-Item, Copy-Item, Move-Item, git add, git commit, npm install, pip install';
    return [
      `Use ${shellName} ONLY for read-only operations (${allowed})`,
      `NEVER use ${shellName} for: ${forbidden}, or any file creation/modification`,
    ];
  });
}
