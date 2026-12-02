/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ホスト型セッションで持ち運び可能な（portable）権限ルール（allow / ask / deny）の
// 形式検証。ルールは `ToolName`、`mcp__server__tool`、`Bash(コマンド)`、`WebFetch(domain:example.com)` の形をとる。
// 主な利用箇所: packages/cli/src/serve/hosted-approval-selection.ts、http-managed-session-store.ts、
// packages/web-shell/client/components/managed/ManagedPermissionRulesDialog.tsx（UI での入力検証）。
export interface ManagedPermissionRules {
  readonly allow: readonly string[];
  readonly ask: readonly string[];
  readonly deny: readonly string[];
}

// 【補足】SHELL: 括弧付き指定子（コマンド）を許すシェル系ツール名。WEB: domain: 指定子を許す Web 取得ツール名。
// TOOL / MCP / DOMAIN: ツール名・MCP ツール名（末尾 * でワイルドカード）・ドメイン指定の正規表現（u フラグで Unicode モード）。
const RULE_KINDS = ['allow', 'ask', 'deny'] as const;
const SHELL = new Set([
  'Bash',
  'Shell',
  'ShellTool',
  'run_shell_command',
  'monitor',
  'Monitor',
  'MonitorTool',
]);
const WEB = new Set(['WebFetch', 'WebFetchTool', 'web_fetch']);
const TOOL = /^[A-Za-z_][A-Za-z0-9_.:-]*$/u;
const MCP = /^mcp__[A-Za-z0-9_.:-]+(?:__[A-Za-z0-9_.:-]+)?\*?$/u;
const DOMAIN = /^domain:(?:\*\.)?[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/u;
const encoder = new TextEncoder();

// 【補足】ルール 1 件の妥当性: 前後空白なし・制御文字なし・512 バイト以下。括弧なしならツール名か MCP 名、
// 括弧付きならシェル系ツール（任意の指定子）か Web 取得ツール（domain: 形式のみ）に限る。
function validRule(rule: string): boolean {
  if (
    !rule ||
    rule !== rule.trim() ||
    /\p{Cc}/u.test(rule) ||
    encoder.encode(rule).length > 512
  )
    return false;
  const open = rule.indexOf('(');
  if (open < 0)
    return rule.startsWith('mcp__') ? MCP.test(rule) : TOOL.test(rule);
  if (!rule.endsWith(')')) return false;
  const tool = rule.slice(0, open);
  const specifier = rule.slice(open + 1, -1);
  return (
    !!specifier &&
    specifier === specifier.trim() &&
    (SHELL.has(tool) || (WEB.has(tool) && DOMAIN.test(specifier)))
  );
}

// 【補足】ルール集合の検証。キーはちょうど allow/ask/deny の 3 つ、各 32 件以下・重複なし、
// 合計 64 件以下、JSON で 8 KiB 以下。不正なら Error を投げる。戻り値は配列のコピー。
export function parseManagedPermissionRules(
  value: unknown,
): ManagedPermissionRules {
  const invalid = () => new Error('Invalid portable permission rules.');
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw invalid();
  const fields = value as Record<string, unknown>;
  if (
    Object.keys(fields).length !== 3 ||
    RULE_KINDS.some((kind) => !Object.hasOwn(fields, kind))
  )
    throw invalid();
  let total = 0;
  const result = {} as Record<(typeof RULE_KINDS)[number], string[]>;
  for (const kind of RULE_KINDS) {
    const rules = fields[kind];
    if (
      !Array.isArray(rules) ||
      rules.length > 32 ||
      rules.some((rule) => typeof rule !== 'string' || !validRule(rule)) ||
      new Set(rules).size !== rules.length
    )
      throw invalid();
    total += rules.length;
    result[kind] = [...rules] as string[];
  }
  if (total > 64 || encoder.encode(JSON.stringify(result)).length > 8192)
    throw invalid();
  return result;
}

// 【補足】すべて空なら undefined に正規化する（「ルール指定なし」と同じ扱いにするため）。
export function nonEmptyManagedPermissionRules(
  rules: ManagedPermissionRules | undefined,
): ManagedPermissionRules | undefined {
  return rules && RULE_KINDS.some((kind) => rules[kind].length > 0)
    ? rules
    : undefined;
}
