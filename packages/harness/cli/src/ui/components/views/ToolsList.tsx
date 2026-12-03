/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useState, useMemo } from 'react';
import { Text } from 'ink';
import { theme } from '../../semantic-colors.js';
import { BaseTabDialog, type TabItem } from '../shared/BaseTabDialog.js';
import {
  SettingsListPanel,
  type SettingsDialogItem,
} from '../shared/SettingsListPanel.js';
import { type ToolDefinition } from '../../types.js';

// 【補足】このファイルの役割: `/tools` コマンドで開く「利用可能なツール一覧」ダイアログ。
// ここでいうツールは、LLM が Tool Calling で呼び出せる機能（ファイル読み書き、シェル実行、MCP サーバー提供のツールなど）。
// 呼び出し元: packages/harness/cli/src/ui/commands/toolsCommand.tsx が tools 配列を渡して描画する。
// 構造は CommandsList.tsx とほぼ同じで、SettingsListPanel を読み取り専用で使い、
// 組み込み（Built-in）と MCP の 2 タブに分けて検索付きで表示する。

interface ToolsListProps {
  tools: readonly ToolDefinition[];
  onClose?: () => void;
}

/** Tool category key. */
// ツールの分類を表すキー。
type ToolCategory = 'builtin' | 'mcp';

/** Human-readable labels for each category. */
// 分類ごとの表示名。
const CATEGORY_LABELS: Record<ToolCategory, string> = {
  builtin: 'Built-in',
  mcp: 'MCP',
};

/** Display order for categories. */
// 分類の表示順。
const ORDERED_CATEGORIES: ToolCategory[] = ['builtin', 'mcp'];

// 【補足】onTabChange から来る string が有効な分類かを確かめるための集合。
const ALL_CATEGORY_VALUES = new Set<string>(ORDERED_CATEGORIES);

const MAX_ITEMS_TO_SHOW = 10;

/**
 * ToolsList — Full-screen tool listing using SettingsListPanel.
 *
 * Renders all registered tools grouped by category (Built-in / MCP)
 * in a tabbed dialog. Each tool is displayed as a read-only list item
 * with its description shown directly below the tool name.
 *
 * Uses BaseTabDialog + SettingsListPanel for consistent UI patterns.
 * ESC closes the view.
 */
// 登録済みのツールを、組み込みと MCP のタブに分けて一覧表示する全画面のダイアログ。
// 各ツールは読み取り専用で、名前のすぐ下に説明を表示する。
// BaseTabDialog と SettingsListPanel で他の画面と操作をそろえ、Esc で閉じる。
export const ToolsList: React.FC<ToolsListProps> = ({ tools, onClose }) => {
  // Categorize tools
  // ツールを種類別に分ける。
  const { categoryCounts, initialTab } = useMemo(() => {
    const counts = new Map<ToolCategory, number>();
    for (const cat of ORDERED_CATEGORIES) {
      counts.set(cat, 0);
    }
    for (const tool of tools) {
      // 【補足】serverName（提供元の MCP サーバー名）を持つツールは MCP、持たないものは組み込みと判定する。
      const cat: ToolCategory = tool.serverName ? 'mcp' : 'builtin';
      counts.set(cat, (counts.get(cat) ?? 0) + 1);
    }

    // Pick the first non-empty tab in display order
    // 表示順で最初に項目があるタブを選ぶ。
    let first: ToolCategory = 'builtin';
    for (const cat of ORDERED_CATEGORIES) {
      if ((counts.get(cat) ?? 0) > 0) {
        first = cat;
        break;
      }
    }
    return { categoryCounts: counts, initialTab: first };
  }, [tools]);

  const [activeTab, setActiveTab] = useState<ToolCategory>(initialTab);

  // Build tabs (only show tabs that have tools)
  // ツールがある種類だけタブを作る。
  const tabs: TabItem[] = useMemo(
    () =>
      ORDERED_CATEGORIES.filter(
        (cat) => (categoryCounts.get(cat) ?? 0) > 0,
      ).map((cat) => ({
        key: cat,
        label: `${CATEGORY_LABELS[cat]} (${categoryCounts.get(cat) ?? 0})`,
      })),
    [categoryCounts],
  );

  // Filter and sort tools for active tab
  // 選択中のタブのツールを絞り込み、並べ替える。
  const filteredTools = useMemo(
    () =>
      tools
        .filter((tool) => {
          const cat: ToolCategory = tool.serverName ? 'mcp' : 'builtin';
          return cat === activeTab;
        })
        // 【補足】props の tools は readonly 配列なので、その場で並べ替える sort() の前に slice() でコピーする。
        // （filter() がすでに新しい配列を返すため、念のための防御的コピーでもある）
        .slice()
        .sort((a, b) => a.displayName.localeCompare(b.displayName)),
    [tools, activeTab],
  );

  // Max tools across all tabs for stable layout height
  // タブを切り替えても表示の高さを保てるよう、1つのタブにあるツール数の最大値を求める。
  const maxToolsAcrossTabs = useMemo(() => {
    let max = 0;
    for (const count of categoryCounts.values()) {
      if (count > max) max = count;
    }
    return max;
  }, [categoryCounts]);

  // Convert tools to SettingsDialogItem[]
  // ツールを SettingsDialogItem の配列に変換する。
  const listItems: SettingsDialogItem[] = useMemo(
    () =>
      filteredTools.map((tool) => ({
        key: tool.name,
        label: tool.displayName,
        description: tool.description || undefined,
        type: 'string' as const,
        // 【補足】右側の値欄に内部名を表示する。MCP ツールは「[サーバー名] ツール名」の形で提供元が分かるようにする。
        displayValue: tool.serverName
          ? `[${tool.serverName}] ${tool.name}`
          : tool.name,
        isGreyedOut: true,
      })),
    [filteredTools],
  );

  const handleClose = onClose ?? (() => {});

  // No-op handlers for read-only mode
  // 読み取り専用の一覧で使う、何もしないハンドラー。
  const noopToggle = (_key: string, _item: SettingsDialogItem) => {};
  const noopEdit = (
    _key: string,
    _val: string,
    _item: SettingsDialogItem,
  ) => {};
  const noopClear = (_key: string, _item: SettingsDialogItem) => {};

  // 【補足】ツールが 1 つも無い場合はタブを出さず、案内文だけを表示する。
  if (tools.length === 0) {
    return (
      <BaseTabDialog title="Tools" onClose={handleClose}>
        <Text color={theme.text.primary}> No tools available.</Text>
      </BaseTabDialog>
    );
  }

  // 【補足】通常表示。1 項目 2 行（名前＋説明）で、全タブ中の最大件数ぶんの高さを確保してタブ切り替え時のちらつきを防ぐ。
  return (
    <BaseTabDialog
      title="Tools"
      tabs={tabs}
      activeKey={activeTab}
      onTabChange={(key: string) => {
        if (ALL_CATEGORY_VALUES.has(key)) {
          setActiveTab(key as ToolCategory);
        }
      }}
      isActive={true}
      showSeparator={true}
      showContent={true}
      onClose={handleClose}
    >
      <SettingsListPanel
        searchEnabled={true}
        searchPlaceholder="Search tools"
        items={listItems}
        maxItemsToShow={MAX_ITEMS_TO_SHOW}
        minItemSlots={maxToolsAcrossTabs}
        itemHeight={2}
        readOnly={true}
        onItemToggle={noopToggle}
        onEditCommit={noopEdit}
        onItemClear={noopClear}
        onClose={handleClose}
      />
    </BaseTabDialog>
  );
};
