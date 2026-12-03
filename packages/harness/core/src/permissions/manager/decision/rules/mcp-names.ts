/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// MCP 工具名的拼装与命名空间匹配。
// MCP ツール名の組み立てと、名前空間によるマッチング。
// 【補足】このファイルの役割: MCP（Model Context Protocol、外部ツールサーバー）のツールを権限ルールで
// 指定するための名前規約を扱う。config-checker-deps.ts の createEagerMcpToolChecker や
// matching.ts の toolNameMatchesRule から使われる。


// 全限定名格式：mcp__服务名__工具名（注册表与规则同形）。
// 完全修飾名の形式: mcp__サーバー名__ツール名（ツールレジストリとルールで同じ形）。
const MCP_RULE_PREFIX = 'mcp__';
const MCP_RULE_SEPARATOR = '__';

// 匹配所有 MCP 工具的全局通配。
// すべての MCP ツールに一致するグローバルワイルドカード（'mcp__*'）。
export const MCP_GLOBAL_WILDCARD = `${MCP_RULE_PREFIX}*`;


// 段归一：非法字符转下划线、连续压一个、去首尾。
// 名前の各段（セグメント）を正規化する: 使えない文字はアンダースコアに、連続したものは 1 つに、先頭末尾は削除。
// 【補足】例: 'my server.v2' → 'my_server_v2'。サーバー名やツール名に空白やドットがあっても
// 区切り文字 '__' と衝突しにくい安定した名前にするため。
export function normalizeMcpSegment(segment: string): string {
  return segment
    .replace(/[^a-zA-Z0-9_-]/g, '_') // 非法字符 → 下划线 （使えない文字 → アンダースコア）
    .replace(/_+/g, '_') // 连续下划线压成一个 （連続するアンダースコアを 1 つにまとめる）
    .replace(/^_|_$/g, ''); // 去掉首尾下划线 （先頭と末尾のアンダースコアを取り除く）
}


// composeMcpRuleName('myserver', 'search') => 'mcp__myserver__search'
// （使用例: サーバー名とツール名から完全修飾のルール名を作る）
export function composeMcpRuleName(
  serverName: string,
  toolName: string,
): string {
  return `${MCP_RULE_PREFIX}${normalizeMcpSegment(serverName)}${MCP_RULE_SEPARATOR}${normalizeMcpSegment(toolName)}`;
}

// composeMcpServerWildcard('myserver') => 'mcp__myserver__*'
// （使用例: あるサーバーの全ツールに一致するワイルドカードを作る）
export function composeMcpServerWildcard(serverName: string): string {
  return `${MCP_RULE_PREFIX}${normalizeMcpSegment(serverName)}${MCP_RULE_SEPARATOR}*`;
}



export function isMcpName(name: string): boolean {
  return name.startsWith(MCP_RULE_PREFIX);
}

// 四种命中形态：精确、服务通配 mcp__server__*、裸服务名 mcp__server、全局 mcp__*。
// 一致する 4 つの形: 完全一致、サーバーワイルドカード mcp__server__*、素のサーバー名 mcp__server、グローバル mcp__*。
export function mcpToolNameMatchesRule(
  qualifiedName: string,
  ruleToolName: string,
): boolean {
  // 精确匹配（双下划线形式），最高优先级，先拦下。
  // 完全一致（二重アンダースコア形式）。最優先なので最初に判定する。
  if (qualifiedName === ruleToolName) return true;

  // 只有带 mcp__ 前缀的名字，才可能命中 MCP 通配规则。
  // mcp__ 接頭辞を持つ名前だけが、MCP のワイルドカードルールに一致しうる。
  if (!qualifiedName.startsWith(MCP_RULE_PREFIX)) return false;

  // 全局通配："mcp__*" 匹配任何 MCP 工具。
  // グローバルワイルドカード: "mcp__*" はどの MCP ツールにも一致する。
  if (ruleToolName === MCP_GLOBAL_WILDCARD) return true;

  // 下面按服务名段比对。规则必须以 mcp__ 开头才有可比性。
  // 以下はサーバー名の段で比較する。比較できるのはルールが mcp__ で始まる場合だけ。
  if (ruleToolName.startsWith(MCP_RULE_PREFIX)) {
    const ruleRest = ruleToolName.slice(MCP_RULE_PREFIX.length);
    const ruleSepIdx = ruleRest.indexOf(MCP_RULE_SEPARATOR);

    const nameRest = qualifiedName.slice(MCP_RULE_PREFIX.length);
    const nameSepIdx = nameRest.indexOf(MCP_RULE_SEPARATOR);
    const nameServer =
      nameSepIdx >= 0 ? nameRest.slice(0, nameSepIdx) : nameRest;

    if (ruleSepIdx >= 0) {
      // 规则带工具段："mcp__server__*" 或 "mcp__server__tool"。
      // ルールがツール段を持つ: "mcp__server__*" または "mcp__server__tool"。
      const ruleServer = ruleRest.slice(0, ruleSepIdx);
      const ruleTool = ruleRest.slice(ruleSepIdx + MCP_RULE_SEPARATOR.length);
      if (ruleTool === '*') {
        // 服务通配：服务名相同即命中。
        // サーバーワイルドカード: サーバー名が同じなら一致。
        return nameServer === ruleServer;
      }
      // 带具体工具名但不是通配的情况，已在最上面的精确匹配里处理；这里不再命中。
      // 具体的なツール名でワイルドカードでない場合は、先頭の完全一致で処理済み。ここでは一致としない。
    } else {
      // 裸服务名："mcp__server"（没有工具段）匹配该服务下的所有工具。
      // 素のサーバー名: "mcp__server"（ツール段なし）はそのサーバーの全ツールに一致する。
      const ruleServer = ruleRest;
      return nameServer === ruleServer;
    }
  }

  return false;
}
