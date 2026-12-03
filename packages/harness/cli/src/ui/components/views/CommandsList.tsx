/**
 * @license
 * Copyright 2026 Google LLC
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
import { CommandKind } from '../../commands/types.js';
import { useUIState } from '../../contexts/UIStateContext.js';
import {
  formatLocalizedShortcutHint,
  resolveCommandDescription,
  useI18nService,
  type UiMessageKey,
} from '../../i18n/index.js';
import { useCommandDescriptionKeys } from '../../contexts/CommandDescriptionContext.js';

// 【補足】このファイルの役割: `/commands` スラッシュコマンドで開く「コマンド一覧」ダイアログ。
// 呼び出し元: packages/harness/cli/src/ui/commands/commandsCommand.tsx が
// `<CommandsList onClose={() => context.ui.removeComponent()} />` を返し、画面に差し込む。
// コマンドの一覧自体は UIStateContext（useUIState）の slashCommands から読む。
// 種類（組み込み・MCP プロンプト・スキル・プラグインなど）ごとにタブを分け、
// SettingsListPanel を「読み取り専用モード」で流用して検索付きリストとして表示する。

interface CommandsListProps {
  onClose?: () => void;
}

/** Human-readable labels for each CommandKind. */
// CommandKind ごとの分かりやすい表示名。
// 【補足】Record<CommandKind, ...> は「すべての CommandKind をキーに持つオブジェクト」という型。
// 新しい CommandKind が追加されたのにここへ書き忘れると、コンパイルエラーで気付ける。
// 値は表示文字列そのものではなく i18n のメッセージキーで、描画時に getUiText で翻訳する。
const KIND_LABEL_KEYS: Record<CommandKind, UiMessageKey> = {
  [CommandKind.BUILT_IN]: 'commands.kind.builtIn',
  [CommandKind.DYNAMIC]: 'commands.kind.dynamic',
  [CommandKind.MCP_PROMPT]: 'commands.kind.mcp',
  [CommandKind.AGENT]: 'commands.kind.agent',
  [CommandKind.SKILL]: 'commands.kind.skill',
  [CommandKind.PLUGIN]: 'commands.kind.plugin',
  [CommandKind.WORKFLOW]: 'commands.kind.workflow',
};

/**
 * Ordered list of command kinds for display (first = top tab).
 */
// コマンドの種類をタブの表示順に並べた一覧。
// 先頭の種類を最初のタブにする。
const ORDERED_KINDS: CommandKind[] = [
  CommandKind.BUILT_IN,
  CommandKind.DYNAMIC,
  CommandKind.MCP_PROMPT,
  CommandKind.AGENT,
  CommandKind.SKILL,
  CommandKind.PLUGIN,
  CommandKind.WORKFLOW,
];

// 【補足】onTabChange で受け取るタブのキーは string 型なので、正しい CommandKind かを確かめるための集合。
const ALL_KIND_VALUES = new Set<string>(ORDERED_KINDS);

// 【補足】リストに一度に表示する最大件数。超えた分はスクロールで見る。
const MAX_ITEMS_TO_SHOW = 10;

/**
 * CommandsList - Inline dialog listing all registered slash commands.
 *
 * Renders all registered slash commands grouped by kind in a tabbed dialog.
 * Each command is displayed as a read-only list item with its description
 * shown directly below the command name.
 *
 * Uses BaseTabDialog + SettingsListPanel for consistent UI patterns.
 * ESC closes the view.
 */
// 登録されたスラッシュコマンドを種類別のタブで一覧表示するダイアログ。
// 各コマンドは読み取り専用で、名前の直下に説明を表示する。
// BaseTabDialog と SettingsListPanel で他の画面と操作をそろえ、Esc で閉じる。
export const CommandsList: React.FC<CommandsListProps> = ({ onClose }) => {
  const { slashCommands } = useUIState();
  const i18n = useI18nService();
  const getUiText = i18n.get;
  const { locale } = i18n;
  const builtinCommandDescriptionKeys = useCommandDescriptionKeys();
  // 【補足】useMemo は「依存配列（第 2 引数）の値が変わったときだけ再計算する」React のフック。
  // 再描画のたびに filter し直すのを避け、また同じ配列オブジェクトを返すことで下流の useMemo も無駄に動かないようにする。
  // Filter out hidden commands
  // 非表示のコマンドを除く。
  const visibleCommands = useMemo(
    () => (slashCommands ?? []).filter((cmd) => !cmd.hidden),
    [slashCommands],
  );

  // Count commands per kind and determine initial active tab
  // 種類ごとのコマンド数を数え、最初に表示するタブを決める。
  const { kindCounts, initialTab } = useMemo(() => {
    const counts = new Map<CommandKind, number>();
    for (const kind of ORDERED_KINDS) {
      counts.set(kind, 0);
    }
    for (const cmd of visibleCommands) {
      counts.set(cmd.kind, (counts.get(cmd.kind) ?? 0) + 1);
    }

    // Pick the first non-empty tab in display order
    // 表示順で最初に項目があるタブを選ぶ。
    let first: CommandKind = CommandKind.BUILT_IN;
    for (const kind of ORDERED_KINDS) {
      if ((counts.get(kind) ?? 0) > 0) {
        first = kind;
        break;
      }
    }
    return { kindCounts: counts, initialTab: first };
  }, [visibleCommands]);

  // 【補足】useState の初期値は最初の描画でだけ使われる。後から initialTab が変わっても
  // activeTab は自動では追従しない（ユーザーが選んだタブを保つため）。
  const [activeTab, setActiveTab] = useState<CommandKind>(initialTab);

  // Build tabs (only show tabs that have commands)
  // コマンドがある種類だけタブを作る。
  const tabs: TabItem[] = useMemo(
    () =>
      ORDERED_KINDS.filter((kind) => (kindCounts.get(kind) ?? 0) > 0).map(
        (kind) => ({
          key: kind,
          label: `${getUiText(KIND_LABEL_KEYS[kind])} (${kindCounts.get(kind) ?? 0})`,
        }),
      ),
    [kindCounts, getUiText],
  );

  // Filter and sort commands for active tab
  // 選択中のタブに該当するコマンドを絞り込み、並べ替える。
  const filteredCommands = useMemo(
    () =>
      visibleCommands
        .filter((cmd) => cmd.kind === activeTab)
        .sort((a, b) => a.name.localeCompare(b.name)),
    [visibleCommands, activeTab],
  );

  // Max commands across all tabs for stable layout height
  // タブを切り替えても表示の高さを保てるよう、1つのタブにあるコマンド数の最大値を求める。
  const maxCommandsAcrossTabs = useMemo(() => {
    let max = 0;
    for (const count of kindCounts.values()) {
      if (count > max) max = count;
    }
    return max;
  }, [kindCounts]);

  // Convert slash commands to SettingsDialogItem[]
  // スラッシュコマンドを SettingsDialogItem の配列に変換する。
  const listItems: SettingsDialogItem[] = useMemo(
    () =>
      filteredCommands.map((cmd) => {
        const altStr =
          cmd.altNames && cmd.altNames.length > 0
            ? cmd.altNames.map((n) => `/${n}`).join(', ')
            : '';
        const shownName =
          cmd.kind === CommandKind.MCP_PROMPT && cmd.displayName
            ? cmd.displayName
            : cmd.name;

        // 【補足】MCP プロンプトは内部名と別に表示名（displayName）を持つことがあるので、あればそちらを見せる。
        // 別名（altNames）は右側の値欄に「/a, /b」の形で表示し、isGreyedOut で編集不可の見た目にする。
        // 説明文は resolveCommandDescription が、組み込みコマンドなら翻訳キーから、
        // それ以外ならコマンド自身の description から現在の言語で解決する【推測】。
        return {
          key: cmd.name,
          label: `/${shownName}`,
          description:
            resolveCommandDescription(
              cmd,
              cmd.name,
              getUiText,
              locale,
              builtinCommandDescriptionKeys,
            ) || undefined,
          type: 'string' as const,
          displayValue: altStr,
          isGreyedOut: true,
        };
      }),
    [filteredCommands, locale, getUiText, builtinCommandDescriptionKeys],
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
  // 【補足】SettingsListPanel は本来設定を編集するための部品で、これらのコールバックが必須引数になっている。
  // 一覧表示では何も変更しないので空関数を渡す（引数名の先頭 _ は「使わない」ことを示す慣習）。

  // 【補足】表示できるコマンドが 1 つもないときは、タブを出さず「コマンドがありません」とだけ表示する。
  if (visibleCommands.length === 0) {
    return (
      <BaseTabDialog
        title={i18n.get('commands.title')}
        onClose={handleClose}
        footer={formatLocalizedShortcutHint(i18n.get, 'GO_BACK')}
      >
        <Text color={theme.text.primary}> {i18n.get('commands.empty')}</Text>
      </BaseTabDialog>
    );
  }

  // 【補足】通常表示。itemHeight={2} は「名前の行＋説明の行」で 1 項目 2 行という意味。
  // minItemSlots に全タブ中の最大件数を渡し、タブ切り替えでダイアログの高さが伸び縮みしないようにする。
  return (
    <BaseTabDialog
      title={i18n.get('commands.title')}
      tabs={tabs}
      activeKey={activeTab}
      onTabChange={(key: string) => {
        if (ALL_KIND_VALUES.has(key)) {
          setActiveTab(key as CommandKind);
        }
      }}
      isActive={true}
      showSeparator={true}
      showContent={true}
      onClose={handleClose}
      footer={formatLocalizedShortcutHint(
        i18n.get,
        'TAB_SWITCH',
        'NAVIGATE',
        'GO_BACK',
      )}
    >
      <SettingsListPanel
        searchEnabled={true}
        searchPlaceholder={i18n.get('commands.search')}
        emptyMessage={i18n.get('commands.noMatches')}
        items={listItems}
        maxItemsToShow={MAX_ITEMS_TO_SHOW}
        minItemSlots={maxCommandsAcrossTabs}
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
