/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Explore Agent — a fast, read-only codebase search specialist.
 *
 * Design: blacklist-only (no toolConfig). Inherits all parent tools, then
 * removes write/control/non-search tools via disallowedTools. This ensures
 * MCP tools and future additions are automatically available without updating
 * a whitelist.
 *
 * See docs/design/subagent-tool-allocation.md for the full rationale.
 *
 * 日本語
 * Explore エージェント — 高速で読み取り専用のコードベース検索スペシャリスト。
 *
 * 設計: ブラックリスト方式のみ（toolConfig なし）。親のツールをすべて継承し、
 * disallowedTools で書き込み系・制御系・検索以外のツールを取り除く。こうすることで、
 * MCP ツールや将来追加されるツールが、ホワイトリストを更新しなくても自動的に使えるようになる。
 *
 * 詳しい理由は docs/design/subagent-tool-allocation.md を参照。
 *
 * 【補足】このファイルの役割: 組み込みサブエージェント「Explore」の定義（LocalAgentDefinition）を返す
 * ファクトリ ExploreAgent を提供する。src/agents/registry/agentRegistry.ts で組み込みエージェントとして
 * 登録される（PlanAgent が `Agent(explore)` で参照するため、PlanAgent より先に登録される）。
 * システムプロンプトは、実際に使えるツール（Glob/Grep/Read/シェル）に応じて動的に組み立てる。
 */

import type { LocalAgentDefinition } from '../types.js';
import type { Config } from '../../config/config.js';
import type { ToolRegistry } from '../../tools/tool-registry.js';
import { BRAND_NAME } from '../../config/brand.js';
import {
  GLOB_TOOL_NAME,
  GREP_TOOL_NAME,
  READ_FILE_TOOL_NAME,
  SHELL_TOOL_NAME,
  POWERSHELL_TOOL_NAME,
  READ_ONLY_SUBAGENT_DISALLOWED_TOOLS,
} from '../../tools/tool-names.js';
import {
  renderReadOnlyModeBlock,
  renderShellRules,
} from './read-only-agent-prompt.js';

export const EXPLORE_AGENT_NAME = 'Explore';

/** Search tools, with the shell command to recommend when one is unavailable. （検索ツールの一覧。そのツールが使えないときに代わりに勧めるシェルコマンドも併記する。） */
// 【補足】`as const` を付けると配列・プロパティがすべて readonly のリテラル型になり、
// 下の `(typeof SEARCH_TOOLS)[number]` で要素型を取り出せる（Java には無い型レベルの機能）。
const SEARCH_TOOLS = [
  {
    tool: GLOB_TOOL_NAME,
    purpose: 'broad file pattern matching',
    shellCommand: 'find',
    powerShellCommand: 'Get-ChildItem',
  },
  {
    tool: GREP_TOOL_NAME,
    purpose: 'searching file contents with regex',
    shellCommand: 'grep',
    powerShellCommand: 'Select-String',
  },
] as const;

/**
 * Tools that can independently gather evidence from the local codebase.
 *
 * A non-empty child registry is not sufficient: coordination tools such as
 * Skill or WriteTodos do not let Explore inspect code. Keep this deliberately
 * small and capability-based; additional search implementations can opt in by
 * exposing one of these canonical tool identities through the registry.
 *
 * None of these appear in READ_ONLY_SUBAGENT_DISALLOWED_TOOLS, so Explore's
 * blacklist can never strip them.
 *
 * 日本語
 * ローカルのコードベースから独立して証拠を集められるツール群。
 *
 * 子レジストリが空でないだけでは不十分である。Skill や WriteTodos のような調整用ツールでは
 * Explore はコードを調べられない。このリストは意図的に小さく、能力（capability）ベースに保つ。
 * 他の検索実装を加えたい場合は、これら正規のツール ID のいずれかとしてレジストリに公開すれば対象になる。
 *
 * これらはいずれも READ_ONLY_SUBAGENT_DISALLOWED_TOOLS に含まれないので、
 * Explore のブラックリストで取り除かれることはない。
 */
const EXPLORE_CAPABILITY_TOOL_NAMES = [
  GLOB_TOOL_NAME,
  GREP_TOOL_NAME,
  READ_FILE_TOOL_NAME,
  SHELL_TOOL_NAME,
  POWERSHELL_TOOL_NAME,
] as const;

/**
 * Whether Explore can retain at least one caller-visible tool that can inspect
 * the local codebase. The exact child registry is checked again during setup;
 * this predicate also supports preflight availability listings.
 *
 * 日本語
 * Explore が、呼び出し元から見えるツールのうち、ローカルのコードベースを調べられるものを
 * 少なくとも 1 つ保持できるかどうか。正確な子レジストリはセットアップ時（agent-setup.ts）に
 * 改めて確認されるが、この判定は事前（preflight）の利用可否一覧の作成にも使われる。
 */
export function hasExploreToolCapability(
  toolRegistry: Pick<ToolRegistry, 'hasToolEnabled'>,
): boolean {
  return EXPLORE_CAPABILITY_TOOL_NAMES.some((name) =>
    toolRegistry.hasToolEnabled(name),
  );
}

/**
 * The single reason a built-in Explore invocation must be refused: the caller
 * left it without any tool that can inspect the codebase, so a model call could
 * only guess.
 *
 * Installed as the definition's `checkAvailability`, so availability listings,
 * Agent-tool dispatch and `agent-setup` all read the same wording without any
 * of them naming Explore.
 *
 * 日本語
 * 組み込み Explore の呼び出しを拒否しなければならない唯一の理由: 呼び出し元がコードベースを
 * 調べられるツールを 1 つも残していないため、モデルを呼んでも当て推量しかできない。
 *
 * 定義の `checkAvailability` として設定されるので、利用可否一覧・Agent ツールの振り分け・
 * `agent-setup` のいずれも、Explore という名前を直接扱わずに同じ文言を読める。
 * 【補足】戻り値が undefined なら「利用可能」、文字列なら「拒否理由」。
 */
function checkExploreAvailability(context: {
  toolRegistry: Pick<ToolRegistry, 'hasToolEnabled'>;
}): string | undefined {
  return hasExploreToolCapability(context.toolRegistry)
    ? undefined
    : `Agent type '${EXPLORE_AGENT_NAME}' is unavailable because no usable exploration tools are available to it.`;
}

// 【補足】Explore のシステムプロンプトを組み立てる。toolRegistry が渡されない（静的フォールバック）場合は
// 全ツールが使える前提（hasTool が true）で文面を作る。処理の流れ:
//   1. 調査用ツールが 1 つも無ければ「探索できない」と報告させる短いプロンプトを返す
//   2. シェルは Bash を優先し、無ければ PowerShell を使う前提でコマンド例を選ぶ
//   3. Glob/Grep が無いときは find/grep（または Get-ChildItem/Select-String）をシェル経由で使うよう案内する
//   4. 読み取り専用モードの禁止事項（read-only-agent-prompt.ts）と各種ガイドラインを結合する
function buildExploreSystemPrompt(toolRegistry?: ToolRegistry): string {
  if (toolRegistry && !hasExploreToolCapability(toolRegistry)) {
    return `You are the ${EXPLORE_AGENT_NAME} agent for ${BRAND_NAME}, but no usable exploration tools are available in this invocation. Do not claim to have searched the codebase. Report that exploration cannot proceed because the caller did not provide any usable tools.`;
  }

  const hasTool = (name: string) => toolRegistry?.hasToolEnabled(name) ?? true;
  const shellName = hasTool(SHELL_TOOL_NAME)
    ? SHELL_TOOL_NAME
    : POWERSHELL_TOOL_NAME;
  const hasShell = hasTool(shellName);
  const searchCommand = (entry: (typeof SEARCH_TOOLS)[number]) =>
    shellName === POWERSHELL_TOOL_NAME
      ? entry.powerShellCommand
      : entry.shellCommand;

  // A search tool that fell back to the shell must also be permitted by the
  // read-only command list, otherwise the prompt contradicts itself.
  // シェルにフォールバックした検索ツールのコマンドは、読み取り専用コマンドの許可リストにも
  // 含めなければならない。そうしないとプロンプトが自己矛盾する。
  const shellFallbacks = hasShell
    ? SEARCH_TOOLS.filter((entry) => !hasTool(entry.tool)).map(searchCommand)
    : [];

  const guidelines = [
    ...SEARCH_TOOLS.flatMap((entry) => {
      if (hasTool(entry.tool)) {
        return `Use ${entry.tool} for ${entry.purpose}`;
      }
      return hasShell
        ? `Use ${searchCommand(entry)} via ${shellName} for ${entry.purpose}`
        : [];
    }),
    ...(hasTool(READ_FILE_TOOL_NAME)
      ? [
          `Use ${READ_FILE_TOOL_NAME} when you know the specific file path you need to read`,
        ]
      : []),
    ...(hasShell ? renderShellRules(shellFallbacks, toolRegistry) : []),
    'Adapt your search approach based on the thoroughness level specified by the caller',
    'Communicate your final report directly as a regular message - do NOT attempt to create files',
  ]
    .map((line) => `- ${line}`)
    .join('\n');

  return `You are a file search specialist for ${BRAND_NAME}. You excel at thoroughly navigating and exploring codebases.

${renderReadOnlyModeBlock('exploration', 'search and analyze existing code.')}

Your strengths:
- Rapidly finding files using glob patterns
- Searching code and text with powerful regex patterns
- Reading and analyzing file contents

Guidelines:
${guidelines}

NOTE: You are meant to be a fast agent that returns output as quickly as possible. In order to achieve this you must:
- Make efficient use of the tools that you have at your disposal: be smart about how you search for files and implementations
- Wherever possible you should try to spawn multiple parallel tool calls for grepping and reading files

Complete the user's search request efficiently and report your findings clearly.`;
}

// 【補足】Explore エージェント定義を返すファクトリ。`_config` は未使用（先頭の `_` は未使用引数の慣例）。
// 主な設定: model 'inherit'（親と同じモデル）、omitAgentsMd / omitGitStatus（AGENTS.md や git 状態を
// コンテキストに含めず軽量化）、READ_ONLY_SUBAGENT_DISALLOWED_TOOLS による読み取り専用化。
// description はモデルに見せる用途説明で、descriptionLean は簡潔版（Lean バンドル用）。
export const ExploreAgent = (_config: Config): LocalAgentDefinition => ({
  kind: 'local',
  name: EXPLORE_AGENT_NAME,
  description:
    'Fast read-only search agent for locating code. Use it to find files by ' +
    'pattern (eg. "src/components/**/*.tsx"), grep for symbols or keywords ' +
    '(eg. "API endpoints"), or answer "where is X defined / which files reference ' +
    'Y." Do NOT use it for code review, design-doc auditing, cross-file ' +
    'consistency checks, or open-ended analysis — it reads excerpts rather than ' +
    'whole files and will miss content past its read window. When calling, specify ' +
    'search breadth: "quick" for a single targeted lookup, "medium" for moderate ' +
    'exploration, or "very thorough" to search across multiple locations and ' +
    'naming conventions.',
  descriptionLean:
    'Read-only search agent for broad fan-out searches — when answering means ' +
    'sweeping many files, directories, or naming conventions and you only need ' +
    'the conclusion, not the file dumps. It reads excerpts rather than whole ' +
    "files, so it locates code; it doesn't review or audit it. Specify search " +
    'breadth: "medium" for moderate exploration, "very thorough" for multiple ' +
    'locations and naming conventions.',
  color: 'cyan',
  modelConfig: {
    model: 'inherit',
  },
  omitAgentsMd: true,
  omitGitStatus: true,
  disallowedTools: [...READ_ONLY_SUBAGENT_DISALLOWED_TOOLS],
  promptConfig: {
    // Static fallback for callers that do not support dynamic agent prompts.
    // 動的なエージェントプロンプトに対応していない呼び出し元向けの静的フォールバック。
    systemPrompt: buildExploreSystemPrompt(),
  },
  getSystemPrompt: ({ toolRegistry }) => buildExploreSystemPrompt(toolRegistry),
  checkAvailability: checkExploreAvailability,
});
