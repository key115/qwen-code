/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ワークフロー（スクリプト）から agent() でサブエージェントを起動するとき、
// opts で指定された「ツール制約」を検証し、そのサブエージェントのツールレジストリに適用する。
//   - disallowedTools: 使わせないツール（例: 'Write', 'mcp__github', 'mcp__*'）。
//   - bashCommandClamp: Bash で実行できるコマンドを Bash(<コマンド or 接頭辞>) ルールに限定する。
//   - requiredTools: 必須ツール（スキーマモードで StructuredOutput など）。拒否されていたら起動を中止。
// 呼び出し元: workflows/workflow-runtime.ts（normalizeAgentToolConstraints で入力を正規化）、
// agents/agent-setup.ts（getAgentToolConstraintNames / applyAgentToolConstraints で適用）。
// 不正な指定は黙って無視せず TypeError で「Spawn refused（起動拒否）」とし、制約の書き間違いで
// 意図せず権限が広がることを防ぐ（セキュリティ上の安全側設計）。

import { DiscoveredMCPTool } from '../mcp/tools/mcp-tool.js';
import { normalizeMcpSegment } from '../mcp/tools/mcp-names.js';
import { MCP_CALL_TOOL_NAME } from './mcp-lazy/constants.js';
import type { ToolRegistry } from './tool-registry.js';
import type { AnyDeclarativeTool } from './tools.js';
import {
  BASH_INPUT_TOOL_NAME,
  MONITOR_TOOL_NAME,
  SHELL_TOOL_NAME,
  getToolAliases,
  resolveToolName,
} from './tool-names.js';
import { runLogger } from '../utils/runLogger.js';

/** Execution-local narrowing; never changes an agent definition or Config. （その実行に限った絞り込み。エージェント定義や Config 自体は決して変更しない） */
export interface AgentToolConstraints {
  disallowedTools?: string[];
  bashCommandClamp?: string[];
  requiredTools?: string[];
}

// 【補足】入力値（スクリプト由来なので型は unknown）を検証・正規化する。
//   1. 配列でない、空文字や前後に空白のある要素を含む → TypeError。
//   2. 重複を除いてソート（[...new Set(x)].sort()）。空配列は undefined に。
//   3. bashCommandClamp の各要素が `Bash(内容)` 形式で、内容が空でなく前後空白なしかを正規表現で検査。
// 正規表現の末尾 /s フラグは「. が改行にもマッチする」指定（複数行コマンド対応）。
export function normalizeAgentToolConstraints(input: {
  disallowedTools?: unknown;
  bashCommandClamp?: unknown;
}): Pick<AgentToolConstraints, 'disallowedTools' | 'bashCommandClamp'> {
  const normalize = (value: unknown, name: string): string[] | undefined => {
    if (value === undefined) return undefined;
    if (
      !Array.isArray(value) ||
      value.some(
        (entry) =>
          typeof entry !== 'string' || !entry || entry !== entry.trim(),
      )
    ) {
      throw new TypeError(
        `agent() opts.${name} must be an array of non-empty strings without surrounding whitespace. Spawn refused.`,
      );
    }
    return value.length ? [...new Set(value as string[])].sort() : undefined;
  };
  const disallowedTools = normalize(input.disallowedTools, 'disallowedTools');
  const bashCommandClamp = normalize(
    input.bashCommandClamp,
    'bashCommandClamp',
  );
  for (const entry of bashCommandClamp ?? []) {
    const match = /^Bash\((.+)\)$/s.exec(entry);
    if (!match || !match[1].trim() || match[1] !== match[1].trim()) {
      throw new TypeError(
        `agent() opts.bashCommandClamp entry '${entry}' must be a Bash(<command or prefix>) rule with non-empty, unpadded content. Spawn refused.`,
      );
    }
  }
  return { disallowedTools, bashCommandClamp };
}

// 【補足】'Bash(git status)' のようなルールから括弧の前のツール名 'Bash' を取り出す。括弧がなければそのまま。
function ruleToolName(rule: string): string {
  return /^(.*?)\(.*\)$/s.exec(rule)?.[1] ?? rule;
}

// 【補足】拒否ルール rule がツール名 name に該当するかを判定する。
//   1. 別名を解決した上でツール名が一致すれば該当。
//   2. MCP ツール（mcp__サーバー__ツール）の場合、'mcp__*' / 'mcp__*__*' は全 MCP ツールに該当。
//   3. 'mcp__server' や 'mcp__server__*' は、そのサーバー配下のツールすべてに該当。
// 例: rule='mcp__github' は name='mcp__github__create_issue' に該当する。
export function agentToolDenyMatches(rule: string, name: string): boolean {
  const denied = resolveToolName(ruleToolName(rule));
  if (denied === resolveToolName(name)) return true;
  if (!name.startsWith('mcp__') || !denied.startsWith('mcp__')) return false;
  if (denied === 'mcp__*' || denied === 'mcp__*__*') return true;
  const server = denied.slice(5).split('__');
  return (
    (server.length === 1 || server[1] === '*') &&
    name.startsWith(`mcp__${server[0]}__`)
  );
}

/** Validate against the discovered pool before removing anything from it. （何かを取り除く前に、発見済みツール一覧に対して拒否ルールを検証する）
 * 【補足】ルールの書式不正（括弧・空白・MCP 以外でのワイルドカード）は TypeError。どのツールにも
 * 一致しない場合、大文字小文字や MCP 名の正規化で一致する「惜しい」綴りがあればエラーで正しい綴りを示し、
 * 本当に該当がなければデバッグログを出すだけ（そのセッションに無いツールを拒否しても害はないため）。 */
function validateDeny(rule: string, names: string[]): void {
  const name = ruleToolName(rule);
  if (!name || /[\s()]/.test(name)) {
    throw new TypeError(
      `agent() opts.disallowedTools entry '${rule}' has an unparseable tool name. Spawn refused.`,
    );
  }
  let normalizedMcp: string | undefined;
  if (/^mcp__/i.test(name)) {
    const parts = name.slice(5).split('__');
    if (
      parts.length > 2 ||
      !parts[0] ||
      parts[1] === '' ||
      parts.some((part) => part.includes('*') && part !== '*')
    ) {
      throw new TypeError(
        `agent() opts.disallowedTools entry '${rule}' is not an MCP tool/server name. Use mcp__*, mcp__server, mcp__server__*, or an exact tool name. Spawn refused.`,
      );
    }
    normalizedMcp = `mcp__${parts.map((part) => (part === '*' ? part : normalizeMcpSegment(part))).join('__')}`;
  } else if (name.includes('*')) {
    throw new TypeError(
      `agent() opts.disallowedTools entry '${rule}' uses a wildcard outside an MCP server specification. Spawn refused.`,
    );
  }
  if (names.some((candidate) => agentToolDenyMatches(rule, candidate))) return;
  const corrected =
    names.find((candidate) => candidate.toLowerCase() === name.toLowerCase()) ??
    (normalizedMcp &&
    names.some((candidate) =>
      agentToolDenyMatches(
        normalizedMcp.toLowerCase(),
        candidate.toLowerCase(),
      ),
    )
      ? normalizedMcp
      : undefined);
  if (corrected) {
    throw new TypeError(
      `agent() opts.disallowedTools entry '${rule}' does not match the tool pool; check case and normalized spelling ('${corrected}'). Spawn refused.`,
    );
  }
  runLogger.debug(
    `agent() disallowedTools '${rule}' matches no tool in this session's pool; the deny is a no-op here.`,
  );
}

// 【補足】ツールが照合されうる名前の一覧。MCP ツールは内部名・完全修飾名・モデル向け公開名、
// 組み込みツールは別名（エイリアス）すべて。どの名前で拒否指定されても漏れなく一致させるため。
function toolConstraintNames(tool: AnyDeclarativeTool): string[] {
  return tool instanceof DiscoveredMCPTool
    ? [
        tool.name,
        tool.getFullyQualifiedName(),
        ...(tool.exposedName ? [tool.exposedName] : []),
      ]
    : getToolAliases(tool.name);
}

/** Snapshot the caller/discovered pool before an agent definition narrows it. （エージェント定義がツールを絞り込む前の、呼び出し元/発見済みツール名一覧のスナップショットを取る） */
export function getAgentToolConstraintNames(
  tools: readonly AnyDeclarativeTool[],
): string[] {
  return tools.flatMap(toolConstraintNames);
}

/** Returns denies for the permission boundary, including model-facing MCP aliases. （権限境界に渡す拒否ルールの一覧を返す。モデル向けの MCP 別名も含む）
 * 【補足】処理の流れ:
 *   1. 制約を正規化し、レジストリの全ツールとその照合名を集める（検証用に Skill/StructuredOutput も加える）。
 *   2. Bash が MCP ツールの別名だった場合、bashCommandClamp は掛けられないので拒否。
 *   3. 各 disallowedTools ルールを validateDeny で検証。
 *   4. 何か制約があれば REPL も拒否し、clamp がある場合は Bash の権限チェックを迂回できる
 *      MCP・PowerShell・Monitor・BashInput も拒否に加える。MCP 全拒否なら MCP 呼び出し用ツールも拒否。
 *   5. requiredTools が拒否と衝突したら起動を中止。
 *   6. 拒否に該当するツールをレジストリから登録解除し、その全別名も拒否リストへ追加。
 *   7. clamp があるのに Bash が残っていなければ中止。重複を除いた拒否リストを返す。
 * 呼び出し元: agents/agent-setup.ts。戻り値は権限チェック側でも使われ、登録解除だけでは防げない経路を塞ぐ。 */
export function applyAgentToolConstraints(
  registry: ToolRegistry,
  constraints: AgentToolConstraints,
  definitionDenies: readonly string[] = [],
  lazyMcpToolNames: readonly string[] = [],
  validationToolNames?: readonly string[],
): string[] {
  const normalized = normalizeAgentToolConstraints(constraints);
  const tools = registry.getAllKnownTools().map((tool) => ({
    tool,
    names: toolConstraintNames(tool),
  }));
  const names = [
    ...(validationToolNames ?? tools.flatMap((entry) => entry.names)),
    ...lazyMcpToolNames,
    'Skill',
    'StructuredOutput',
  ];
  if (
    normalized.bashCommandClamp?.length &&
    tools.some(
      (entry) =>
        entry.tool instanceof DiscoveredMCPTool &&
        entry.names.includes(SHELL_TOOL_NAME),
    )
  ) {
    throw new Error(
      'agent() opts.bashCommandClamp cannot bind under an MCP Bash alias. Spawn refused.',
    );
  }
  for (const rule of normalized.disallowedTools ?? [])
    validateDeny(rule, names);
  const narrowed = !!(
    normalized.disallowedTools?.length || normalized.bashCommandClamp?.length
  );
  const denies = [
    ...(normalized.disallowedTools ?? []),
    ...(narrowed ? ['REPL'] : []),
    // These host surfaces can execute outside Bash's command permission path.
    // これらのホスト側の機能は Bash のコマンド権限チェックを経由せずに実行できてしまうため、まとめて拒否する。
    ...(normalized.bashCommandClamp?.length
      ? ['mcp__*', 'PowerShell', MONITOR_TOOL_NAME, BASH_INPUT_TOOL_NAME]
      : []),
  ];
  if (
    denies.some((rule) => ['mcp__*', 'mcp__*__*'].includes(ruleToolName(rule)))
  ) {
    denies.push(MCP_CALL_TOOL_NAME);
  }
  for (const required of constraints.requiredTools ?? []) {
    if (
      [...definitionDenies, ...denies].some((rule) =>
        agentToolDenyMatches(rule, required),
      )
    ) {
      throw new Error(
        `agent() schema mode needs ${required}, but the spawn's merged disallowedTools deny it. Spawn refused.`,
      );
    }
  }
  for (const entry of tools) {
    if (
      entry.names.some((name) =>
        denies.some((rule) => agentToolDenyMatches(rule, name)),
      )
    ) {
      registry.unregisterTool(entry.tool.name);
      denies.push(...entry.names);
    }
  }
  if (
    normalized.bashCommandClamp?.length &&
    !registry.getTool(SHELL_TOOL_NAME)
  ) {
    throw new Error(
      'agent() opts.bashCommandClamp cannot bind: the resolved tool pool has no Bash. Drop the clamp or the Bash deny. Spawn refused.',
    );
  }
  return [...new Set(denies)];
}
