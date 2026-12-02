/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MCP 管理ダイアログで使う表示用の小さなヘルパー関数群。
// - groupServersBySource(): サーバー一覧を出所（user/project/...）ごとにまとめる（steps/ServerListStep.tsx から利用）
// - getStatusColor()/getStatusIcon(): 接続状態を色・記号に変換（ServerListStep / ServerDetailStep）
// - formatServerCommand(): 接続方式（http/sse/stdio）付きのコマンド表示文字列を作る
// - isToolValid()/getToolInvalidReasons(): LLM から呼べるツールかの判定（MCPManagementDialog.tsx のほか、
//   extensions/views/McpServerActionsView.tsx と OpenTUI 版の ui/opentui/dialog-data.ts からも利用）
// テストは同ディレクトリの utils.test.ts。
// 【補足】t() は i18n（多言語化）関数で、英語のキー文字列を現在の UI 言語に翻訳して返す。

import { t } from '../../../i18n/index.js';
import type { MCPServerDisplayInfo, GroupedServers } from './types.js';
import { SOURCE_ORDER } from './constants.js';

// 【補足】出所の識別子をグループ見出し用の表示名（翻訳済み）に変換する。未知の値はそのまま返す。
function getSourceDisplayName(source: string): string {
  switch (source) {
    case 'user':
      return t('User MCPs');
    case 'project':
      return t('Project MCPs');
    case 'workspace':
      return t('Workspace Settings');
    case 'system':
      return t('System Settings');
    case 'extension':
      return t('Extension MCPs');
    default:
      return source;
  }
}

/**
 * 按来源分组服务器
 *
 * 日本語
 * サーバーを出所（source）ごとにグループ化する。
 * 【補足】処理の流れ:
 * 1. Map<source, サーバー配列> に振り分ける（入力順は各グループ内で保持）
 * 2. constants.ts の SOURCE_ORDER の順に、サーバーが 1 件以上あるグループだけを結果に詰める
 * SOURCE_ORDER に無い出所のサーバーは結果に含まれない点に注意。
 */
export function groupServersBySource(
  servers: MCPServerDisplayInfo[],
): GroupedServers[] {
  const groups = new Map<string, MCPServerDisplayInfo[]>();

  for (const server of servers) {
    const existing = groups.get(server.source);
    if (existing) {
      existing.push(server);
    } else {
      groups.set(server.source, [server]);
    }
  }

  // 按优先级排序: user > project > extension
  // 優先度順に並べる: user > project > extension
  // 【注意: 実装との差異】実際の順序は SOURCE_ORDER（user > project > workspace > system > extension）に従う。
  const result: GroupedServers[] = [];

  for (const source of SOURCE_ORDER) {
    const servers = groups.get(source);
    if (servers && servers.length > 0) {
      result.push({
        source,
        displayName: getSourceDisplayName(source),
        servers,
      });
    }
  }

  return result;
}

/**
 * 获取状态颜色
 *
 * 日本語
 * 接続状態に対応する表示色を取得する（connected=緑、connecting=黄、disconnected=赤、その他=灰）。
 * 【補足】戻り値の型を文字列リテラルのユニオン型にすることで、Ink の color に渡せる値に限定している。
 */
export function getStatusColor(
  status: string,
): 'green' | 'yellow' | 'red' | 'gray' {
  switch (status) {
    case 'connected':
      return 'green';
    case 'connecting':
      return 'yellow';
    case 'disconnected':
      return 'red';
    default:
      return 'gray';
  }
}

/**
 * 获取状态图标
 *
 * 日本語
 * 接続状態に対応するアイコン文字を取得する。
 */
export function getStatusIcon(status: string): string {
  switch (status) {
    case 'connected':
      return '✓';
    case 'connecting':
      return '…';
    case 'disconnected':
      return '✗';
    default:
      return '?';
  }
}

/**
 * 截断文本
 *
 * 日本語
 * テキストを最大長で切り詰める（末尾 3 文字分を '...' に置き換えるので、結果は maxLength 文字以内）。
 */
export function truncateText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  return text.substring(0, maxLength - 3) + '...';
}

/**
 * 格式化服务器命令显示
 *
 * 日本語
 * サーバーの接続先（コマンド）表示用文字列を整形する。
 * 【補足】判定の優先順は httpUrl（Streamable HTTP）→ url（SSE）→ command（stdio でローカルプロセス起動）。
 * どれも無ければ「Unknown」の翻訳を返す。
 */
export function formatServerCommand(server: MCPServerDisplayInfo): string {
  const config = server.config;
  if (config.httpUrl) {
    return `${config.httpUrl} (http)`;
  }
  if (config.url) {
    return `${config.url} (sse)`;
  }
  if (config.command) {
    const args = config.args?.join(' ') || '';
    return `${config.command} ${args} (stdio)`.trim();
  }
  return t('Unknown');
}

/**
 * Check if a tool is valid (has both name and description required by LLM)
 *
 * 日本語
 * ツールが有効か（LLM が必要とする name と description の両方を持つか）を判定する。
 * 【補足】`!!x` は値を boolean に変換するイディオム（空文字や undefined は false になる）。
 * @param name - Tool name （ツール名）
 * @param description - Tool description （ツールの説明）
 * @returns boolean indicating if the tool is valid （ツールが有効かどうかを表す boolean）
 */
export function isToolValid(name?: string, description?: string): boolean {
  return !!name && !!description;
}

/**
 * Get the reason why a tool is invalid
 *
 * 日本語
 * ツールが無効な理由を取得する。
 * @param name - Tool name （ツール名）
 * @param description - Tool description （ツールの説明）
 * @returns Array of missing fields （欠けている項目の配列（翻訳済みの文言））
 */
export function getToolInvalidReasons(
  name?: string,
  description?: string,
): string[] {
  const reasons: string[] = [];
  if (!name) reasons.push(t('missing name'));
  if (!description) reasons.push(t('missing description'));
  return reasons;
}
