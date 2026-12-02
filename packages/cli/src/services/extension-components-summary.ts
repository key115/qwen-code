/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 拡張機能が同梱するコンポーネント数（MCP サーバー・スキル・コマンド・
// エージェント・ワークフロー）を「2 MCP · 3 Skills」のような 1 行にまとめる表示用ヘルパー。
// - 呼び出し元: ui/components/extensions/views/PluginDetailView.tsx（Ink 版 UI）と
//   ui/opentui/dialog-data.ts（OpenTUI 版ダイアログ）。
import type { Extension } from '@qwen-code/qwen-code-core';
import { t } from '../i18n/index.js';

/**
 * One-line summary of what an extension ships, for the extension detail
 * views. The Ink view and the OpenTUI dialog both call this, so the two
 * surfaces cannot drift apart.
 *
 * 日本語
 * 拡張機能の詳細表示向けに、その拡張機能が何を同梱しているかを 1 行で要約する。Ink 版の表示と
 * OpenTUI 版のダイアログの両方がこれを呼ぶので、2 つの表示が食い違うことはない。
 * 【補足】件数 0 の種類は省略し、何も無ければ t('None') を返す。各文言は t() で多言語化される。
 */
export function extensionComponentsSummary(extension: Extension): string {
  const parts: string[] = [];
  const mcpCount = extension.mcpServers
    ? Object.keys(extension.mcpServers).length
    : 0;
  if (mcpCount) parts.push(t('{{count}} MCP', { count: String(mcpCount) }));
  if (extension.skills?.length)
    parts.push(
      t('{{count}} Skills', { count: String(extension.skills.length) }),
    );
  if (extension.commands?.length)
    parts.push(
      t('{{count}} Commands', { count: String(extension.commands.length) }),
    );
  if (extension.agents?.length)
    parts.push(
      t('{{count}} Agents', { count: String(extension.agents.length) }),
    );
  if (extension.workflows?.length)
    parts.push(
      t('{{count}} Workflows', { count: String(extension.workflows.length) }),
    );
  return parts.length ? parts.join(' · ') : t('None');
}
