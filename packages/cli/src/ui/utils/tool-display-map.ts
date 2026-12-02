/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ToolDisplayNames,
  ToolNames,
} from '@qwen-code/qwen-code-core/tools/tool-names.js';

/**
 * Internal-tool-name → user-facing display-name lookup
 * (`run_shell_command` → `Shell`, `glob` → `Glob`, …). Shared by every
 * surface that renders subagent tool activity (LiveAgentPanel,
 * BackgroundTasksDialog, InlineParallelAgentsDisplay, ToolMessage's
 * approval context) so the vocabulary can't drift between them.
 *
 * 日本語
 * 内部ツール名 → ユーザー向け表示名の対応表（`run_shell_command` → `Shell`、`glob` → `Glob` など）。
 * サブエージェントのツール実行状況を描画するすべての画面（LiveAgentPanel、BackgroundTasksDialog、
 * InlineParallelAgentsDisplay、ToolMessage の承認コンテキスト）で共有し、表記が画面ごとにずれないようにする。
 *
 * 【補足】このファイルの役割: core の tools/tool-names.ts にある ToolNames（キー → 内部名）と
 * ToolDisplayNames（キー → 表示名）を同じキーで突き合わせ、「内部名 → 表示名」のマップを起動時に 1 回だけ作る。
 * `Object.keys(...) as Array<keyof typeof ToolNames>` は、Object.keys が string[] を返すため
 * キーの型を ToolNames のキー集合に絞るための型アサーション（Java のキャストに近いが実行時チェックはない）。
 * 利用側は `TOOL_DISPLAY_BY_NAME[name] ?? name` のように、未登録（MCP ツールなど）の場合は内部名をそのまま表示する。
 * ui/opentui/messages.tsx からも参照される。
 */
export const TOOL_DISPLAY_BY_NAME: Record<string, string> = Object.fromEntries(
  (Object.keys(ToolNames) as Array<keyof typeof ToolNames>).map((key) => [
    ToolNames[key],
    ToolDisplayNames[key],
  ]),
);
