/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The session's opening rule set, assembled from everything that can grant or
 * refuse before the user has said anything: CLI flags, settings files, and the
 * MCP servers' own allowlists.
 *
 * Four inputs, and the interesting one is `coreTools`. It reads as a positive
 * list — "these are the tools I want" — but the module has no such concept: a rule
 * set says what is allowed and what is refused, and a tool with no rule is simply
 * judged on its merits. So a core list has to be turned inside out into a deny for
 * every built-in it leaves out. That inversion is why an empty `coreTools` refuses
 * every built-in tool rather than restricting nothing, and why it has to happen
 * here rather than being checked at call time against a list.
 *
 * 日本語
 * セッション開始時のルール集合。ユーザーが何も言う前に許可/拒否を与えうるものすべて —
 * CLI フラグ、設定ファイル、MCP サーバー自身の許可リスト — から組み立てる。
 *
 * 入力は 4 つで、注目すべきは `coreTools`。これは「使いたいツールはこれ」という肯定的なリストに
 * 見えるが、権限モジュールにはそのような概念がない。ルール集合は「何を許可し、何を拒否するか」を
 * 表すだけで、ルールのないツールは個別に判断される。そのため core リストは裏返して、リストに
 * 含まれない組み込みツールすべてへの deny に変換しなければならない。この反転があるからこそ、
 * 空の `coreTools` は「何も制限しない」ではなく「すべての組み込みツールを拒否する」ことになり、
 * また呼び出し時にリストと照合するのではなく、ここで変換しておく必要がある。
 */

// 【補足】このファイルの役割: 起動時の権限ルール（PermissionRules）を組み立てる。
// 呼び出し元: packages/harness/core/src/config/config.ts（rulesFromSettings に rule-sources.ts の
// loadPermissionRulesFromLoadedSettings() の結果を渡している）。
// 例: coreTools=['Read','Grep'] → Read と Grep 以外の全組み込みツールが deny.cliArg に入る。

import {
  permissionRuleValueFromString,
  permissionRuleValueToString,
  type PermissionRule,
  type PermissionRules,
} from '../manager/decision/index.js';
import {
  ALL_BUILTIN_TOOL_NAMES,
  CODE_MODE_TOOL_NAME,
  CODE_MODE_WAIT_TOOL_NAME,
  TOOL_PRESETS,
} from '../../tools/tool-names.js';
import { parseToolListFromCLI } from '../../utils/frontmatterParsers.js';
import { isMcpToolName, normalizeMcpRuleName } from '../../mcp/tools/mcp-names.js';
import { buildMcpToolName } from '../../mcp/tools/mcp-tool.js';
import {
  normalizePermissionRuleValue,
  rulesToPermissionRules,
} from './permissionsLoader.js';

export interface StartupRulesOptions {
  /** `--allowed-tools`. Allowed outright, attributed to the flag that said so. （`--allowed-tools`。無条件で許可され、出所はそのフラグ（cliArg）とする） */
  allowedTools?: string[];
  /** `--disallowed-tools`. （`--disallowed-tools`。拒否するツール） */
  disallowedTools?: string[];
  /**
   * `--tools` / `settings.tools.core`. Only `undefined` means unset — an empty
   * list is a real answer and refuses every built-in tool.
   *
   * 日本語
   * `--tools` / `settings.tools.core`。`undefined` だけが「未設定」を意味する —
   * 空リストは正当な指定であり、すべての組み込みツールを拒否する。
   */
  coreTools?: string[];
  /** Per-server `alwaysAllow` lists from the MCP server configs. （MCP サーバー設定にある、サーバーごとの `alwaysAllow` リスト） */
  mcpServerAlwaysAllow?: Record<string, string[]>;
  /** Rules already read from the settings files, with their own sources. （設定ファイルから読み込み済みのルール。各自の出所付き） */
  rulesFromSettings?: PermissionRule[];
}

// 【補足】処理手順:
//   1. 設定ファイル由来のルールを索引形（PermissionRules）に変換
//   2. --allowed-tools / --disallowed-tools を正規化
//   3. coreTools がプリセット以外なら、含まれない組み込みツールを deny に追加
//   4. フラグ由来の allow/deny を cliArg ソースとして追加
//   5. MCP サーバーの alwaysAllow を「mcp__<server>__<tool>」形式にして localSettings の allow に追加
export function permissionRulesFromStartup(
  options: StartupRulesOptions,
): PermissionRules {
  const rules = rulesToPermissionRules(options.rulesFromSettings ?? []);

  const allow = normalize(options.allowedTools);
  const deny = normalize(options.disallowedTools);

  if (options.coreTools !== undefined) {
    const core = normalize(options.coreTools);
    const isPreset = core.some((tool) =>
      (TOOL_PRESETS as readonly string[]).includes(tool.toLowerCase()),
    );
    // A preset names the whole built-in set, so it restricts nothing.
    // プリセットは組み込みツール一式を指すので、何も制限しない。
    if (!isPreset) {
      const kept = new Set(core);
      // CodeMode's asynchronous results require its companion. Expand only
      // the implicit allowlist; explicit disallowedTools still take precedence.
      // CodeMode の非同期結果を受け取るには相棒のツール（wait 用）が必要。暗黙の許可リストだけを
      // 拡張し、明示された disallowedTools はこれまでどおり優先される。
      if (kept.has(CODE_MODE_TOOL_NAME)) {
        kept.add(CODE_MODE_WAIT_TOOL_NAME);
      }
      deny.push(
        ...ALL_BUILTIN_TOOL_NAMES.filter((tool) => !kept.has(tool)),
      );
    }
  }

  if (allow.length > 0) {
    rules.allow.cliArg = [...(rules.allow.cliArg ?? []), ...allow];
  }
  if (deny.length > 0) {
    rules.deny.cliArg = [...(rules.deny.cliArg ?? []), ...deny];
  }

  // A server's own allowlist is written into its config, so it is attributed to
  // local settings rather than to a flag.
  // サーバー自身の許可リストはその設定に書かれているので、出所はフラグではなくローカル設定とする。
  const mcpAllow = qualifiedMcpNames(options.mcpServerAlwaysAllow);
  if (mcpAllow.length > 0) {
    rules.allow.localSettings = [
      ...(rules.allow.localSettings ?? []),
      ...mcpAllow,
    ];
  }

  return rules;
}

/**
 * Round-trip each entry through the rule parser so a flag and a settings file
 * that mean the same thing are stored identically. Without it `Bash(ls:*)` from a
 * flag and the same rule from disk would not compare equal, and the dialog would
 * offer to add a rule that is already there.
 *
 * 日本語
 * 各エントリをルールパーサーで往復（パース→シリアライズ）させ、同じ意味のフラグと設定ファイルが
 * 同一の形で保存されるようにする。これがないと、フラグ由来の `Bash(ls:*)` とディスク由来の
 * 同じルールが等しいと判定されず、ダイアログがすでに存在するルールの追加を提案してしまう。
 * 【補足】parseToolListFromCLI() は CLI 入力をカンマ・空白で個々のルール文字列に分割する（括弧内の区切りは分割しない）。
 */
function normalize(tools: string[] | undefined): string[] {
  if (!tools || tools.length === 0) return [];
  return parseToolListFromCLI(tools).map((rule) =>
    permissionRuleValueToString(
      normalizePermissionRuleValue(permissionRuleValueFromString(rule)),
    ),
  );
}

// 【補足】MCP サーバーの alwaysAllow に書かれたツール名を、権限ルールで使う完全修飾名に変換する。
// すでに mcp__ 形式ならそのまま正規化、素のツール名なら buildMcpToolName(server, tool) で組み立てる。
function qualifiedMcpNames(
  alwaysAllow: Record<string, string[]> | undefined,
): string[] {
  if (!alwaysAllow) return [];
  const names: string[] = [];
  for (const [serverName, toolNames] of Object.entries(alwaysAllow)) {
    for (const toolName of toolNames) {
      names.push(
        isMcpToolName(toolName)
          ? normalizeMcpRuleName(toolName)
          : buildMcpToolName(serverName, toolName),
      );
    }
  }
  return names;
}
