/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /output-style コマンドで開く「出力スタイル」選択画面。
// 出力スタイル（output style）は、システムプロンプトに追加される「応答の書き方」の指示
// （例: 説明重視の Explanatory、学習用の Learning など）。core の prompts/outputStyles/ で定義・解決される。
// 定義元（Project / User / Built-in / Plugin）ごとにタブで分けて一覧表示し、Enter で選択する。
// 呼び出し元は commands/outputStyleCommand.tsx（onSelect でプロジェクト設定に保存）。
// 選択は即時ではなく /clear か /new の後の新しい会話から適用される（フッターの案内文のとおり）。
import {
  DEFAULT_OUTPUT_STYLE_NAME,
  getErrorMessage,
  type OutputStyleConfig,
  type OutputStyleSource,
} from '@qwen-code/core';
import { Box, Text } from 'ink';
import type React from 'react';
import { useCallback, useMemo, useState } from 'react';
import { SHORTCUT_HINTS } from '../constants/shortcuts.js';
import { useKeyMatchers } from '../hooks/useKeyMatchers.js';
import type { Key } from '../hooks/useKeypress.js';
import { Command } from '../key/keyMatchers.js';
import { theme } from '../semantic-colors.js';
import { BaseTabDialog, type TabItem } from './shared/BaseTabDialog.js';
import {
  SettingsListPanel,
  type SettingsDialogItem,
} from './shared/SettingsListPanel.js';

type OutputStyleTabKey = 'project' | 'user' | 'built-in' | 'plugin';

export interface OutputStyleBrowserProps {
  /** Effective styles after name-based precedence is applied. */
  // 同名の定義間の優先順位を適用した後の、有効なスタイル。
  styles: Readonly<Record<string, OutputStyleConfig | null>>;
  /** Visible definitions before precedence, including shadowed duplicates. */
  // 優先順位を適用する前に表示対象となる定義。
  // 同名で優先順位が低いものも含む。
  definitions: readonly OutputStyleConfig[];
  activeStyleName: string;
  configuredStyleName?: string;
  onSelect: (
    name: string,
    style: OutputStyleConfig | null,
  ) => void | Promise<void>;
  onExit: () => void;
}

const MAX_ITEMS_TO_SHOW = 8;

// 【補足】Record<K, V> は「K の全キーに V を対応させたオブジェクト」の型。キーの書き漏れはコンパイルエラーになる。
const SOURCE_TO_TAB: Record<OutputStyleSource, OutputStyleTabKey> = {
  projectSettings: 'project',
  userSettings: 'user',
  'built-in': 'built-in',
  plugin: 'plugin',
};

const SOURCE_LABELS: Record<OutputStyleSource, string> = {
  projectSettings: 'Project',
  userSettings: 'User',
  'built-in': 'Built-in',
  plugin: 'Plugin',
};

// 【補足】一覧の 1 項目。shadowedBy は「同名のスタイルが優先度の高い定義元にもあるため、この定義は
// 隠されて（shadowed）使われない」場合に、その優先される側の定義元を持つ。
interface OutputStyleEntry {
  key: string;
  name: string;
  description: string;
  source: OutputStyleSource;
  style: OutputStyleConfig | null;
  shadowedBy?: OutputStyleSource;
}

// 【補足】definitions の 1 件が、名前解決後に実際に有効なスタイル（effective）と同一の定義かを全項目で比較する。
// 同一でなければ、その定義は別の定義元に隠されている（shadowed）と判断する。
function isSameDefinition(
  definition: OutputStyleConfig,
  effective: OutputStyleConfig,
): boolean {
  return (
    definition.name === effective.name &&
    definition.description === effective.description &&
    definition.prompt === effective.prompt &&
    definition.source === effective.source &&
    definition.pluginName === effective.pluginName &&
    definition.keepCodingInstructions === effective.keepCodingInstructions &&
    definition.forceForPlugin === effective.forceForPlugin
  );
}

export function OutputStyleBrowser({
  styles,
  definitions,
  activeStyleName,
  configuredStyleName,
  onSelect,
  onExit,
}: OutputStyleBrowserProps): React.JSX.Element {
  const keyMatchers = useKeyMatchers();
  // 【補足】activeStyleName＝現在の会話で有効なスタイル、configuredStyleName＝プロジェクト設定に保存済みのスタイル
  // （次の会話から有効）。初期カーソルは保存済みを優先する。
  const focusedStyleName = configuredStyleName ?? activeStyleName;

  // 【補足】一覧データ。先頭に「既定（default）」の疑似エントリーを置き（style: null で追加指示なし）、
  // 続けて全定義を並べる。key は同名・同定義元が複数あっても一意になるよう添字まで含める。
  const styleEntries = useMemo<OutputStyleEntry[]>(
    () => [
      {
        key: `${DEFAULT_OUTPUT_STYLE_NAME}:built-in`,
        name: DEFAULT_OUTPUT_STYLE_NAME,
        description: 'Use the default output style',
        source: 'built-in',
        style: null,
      },
      ...definitions.map((style, index) => {
        const effectiveStyle = styles[style.name];
        const shadowedBy =
          effectiveStyle && !isSameDefinition(style, effectiveStyle)
            ? effectiveStyle.source
            : undefined;
        return {
          key: `${style.name}:${style.source}:${style.pluginName ?? ''}:${index}`,
          name: style.name,
          description: style.description,
          source: style.source,
          style,
          shadowedBy,
        };
      }),
    ],
    [definitions, styles],
  );

  const initialTab =
    SOURCE_TO_TAB[
      styleEntries.find(
        (entry) => !entry.shadowedBy && entry.name === focusedStyleName,
      )?.source ?? 'built-in'
    ];
  const [activeSourceTab, setActiveSourceTab] =
    useState<OutputStyleTabKey>(initialTab);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  // 【補足】プラグインが forceForPlugin で強制しているスタイル。これが有効な間は他のスタイルを選べない
  // （選ぼうとすると「先にプラグインを無効化して」と案内する）。
  const forcedEntry = useMemo(
    () =>
      styleEntries.find(
        (entry) =>
          !entry.shadowedBy &&
          entry.name === activeStyleName &&
          entry.style?.source === 'plugin' &&
          entry.style.forceForPlugin === true,
      ),
    [activeStyleName, styleEntries],
  );

  // 【補足】タブごとの件数を数えつつ、選択中タブの項目だけを抜き出す。Plugin タブは該当が 1 件以上のときだけ出す。
  // maxEntriesAcrossTabs は全タブの最大件数で、タブを切り替えてもリストの高さが変わらない（画面がガタつかない）
  // よう、最小の行数として使う。
  const { tabs, entries, maxEntriesAcrossTabs } = useMemo(() => {
    const counts: Record<OutputStyleTabKey, number> = {
      project: 0,
      user: 0,
      'built-in': 0,
      plugin: 0,
    };
    const filtered: OutputStyleEntry[] = [];

    for (const entry of styleEntries) {
      const tab = SOURCE_TO_TAB[entry.source];
      counts[tab]++;
      if (tab === activeSourceTab) {
        filtered.push(entry);
      }
    }

    const sourceTabs: TabItem[] = [
      { key: 'project', label: `Project (${counts.project})` },
      { key: 'user', label: `User (${counts.user})` },
      { key: 'built-in', label: `Built-in (${counts['built-in']})` },
    ];
    if (counts.plugin > 0) {
      sourceTabs.push({
        key: 'plugin',
        label: `Plugin (${counts.plugin})`,
      });
    }

    return {
      tabs: sourceTabs,
      entries: filtered,
      maxEntriesAcrossTabs: Math.max(...Object.values(counts)),
    };
  }, [activeSourceTab, styleEntries]);

  // 【補足】SettingsListPanel 用の表示項目に変換する。右側の状態表示（displayValue）には
  // current（現在有効）/ configured for project（保存済み）/ non-coding（コーディング用の標準指示を外す）/
  // forced by …（プラグインが強制）を「 · 」でつないで出す。隠された定義はグレー表示。
  // rawValue はチェックマーク表示用で、保存済みの設定があればそれ、無ければ現在有効なものに付く。
  const items = useMemo(
    (): SettingsDialogItem[] =>
      entries.map((entry) => {
        const statuses: string[] = [];
        const isCurrent =
          !entry.shadowedBy && entry.name === activeStyleName;
        const isConfigured =
          !entry.shadowedBy && entry.name === configuredStyleName;

        if (isCurrent) {
          statuses.push('current');
        }
        if (isConfigured) {
          statuses.push('configured for project');
        }
        if (entry.style?.keepCodingInstructions === false) {
          statuses.push('non-coding');
        }
        if (entry.style?.forceForPlugin) {
          statuses.push(`forced by ${entry.style.pluginName ?? 'plugin'}`);
        }

        return {
          key: entry.key,
          label: entry.name,
          labelSuffix: entry.shadowedBy
            ? {
                text: `[shadowed by ${SOURCE_LABELS[entry.shadowedBy]}]`,
                color: theme.text.secondary,
              }
            : undefined,
          description: entry.description || undefined,
          type: 'boolean',
          displayValue: statuses.join(' · '),
          isGreyedOut: !!entry.shadowedBy,
          rawValue:
            !entry.shadowedBy &&
            (configuredStyleName ? isConfigured : isCurrent),
        };
      }),
    [activeStyleName, configuredStyleName, entries],
  );

  const initialActiveKey = useMemo(
    () =>
      entries.find(
        (entry) => !entry.shadowedBy && entry.name === focusedStyleName,
      )?.key,
    [focusedStyleName, entries],
  );

  // 【補足】選択処理の流れ:
  // 1. 隠された定義なら選べない旨を表示して終了。
  // 2. プラグインに強制されている間に別のスタイルを選ぼうとしたら、案内を表示して終了。
  // 3. onSelect（設定への保存）を await。失敗したらエラーを表示し、ダイアログは開いたままにする。
  // 4. 成功したら onExit で閉じる（閉じる処理の失敗も個別に表示する）。
  const selectEntry = useCallback(
    async (key: string) => {
      const entry = styleEntries.find((candidate) => candidate.key === key);
      if (!entry) return;

      if (entry.shadowedBy) {
        setStatusMessage(
          `This output style is shadowed by ${SOURCE_LABELS[entry.shadowedBy]} and cannot be selected.`,
        );
        return;
      }

      if (forcedEntry && entry.name !== forcedEntry.name) {
        const pluginName =
          forcedEntry.style?.pluginName ?? 'the forcing plugin';
        setStatusMessage(
          `Disable plugin "${pluginName}" before selecting another output style.`,
        );
        return;
      }

      setStatusMessage(null);
      try {
        await onSelect(entry.name, entry.style);
      } catch (error: unknown) {
        setStatusMessage(
          `Unable to select output style: ${getErrorMessage(error)}`,
        );
        return;
      }

      try {
        onExit();
      } catch (error: unknown) {
        setStatusMessage(
          `Output style selected, but unable to close dialog: ${getErrorMessage(error)}`,
        );
      }
    },
    [forcedEntry, onExit, onSelect, styleEntries],
  );

  // 【補足】SettingsListPanel は readOnly（値の切り替え・編集なし）で使い、Enter だけをここで拾って選択に使う。
  // false を返したキーは SettingsListPanel 側の既定処理（上下移動・検索入力など）に任される。
  const handleKeyPress = useCallback(
    (key: Key, currentItem: SettingsDialogItem | undefined): boolean => {
      if (!keyMatchers[Command.RETURN](key) || !currentItem) {
        return false;
      }
      void selectEntry(currentItem.key);
      return true;
    },
    [keyMatchers, selectEntry],
  );

  return (
    <BaseTabDialog
      title="Output Style"
      tabs={tabs}
      activeKey={activeSourceTab}
      onTabChange={(key) => {
        if (
          key === 'project' ||
          key === 'user' ||
          key === 'built-in' ||
          key === 'plugin'
        ) {
          setActiveSourceTab(key);
          setStatusMessage(null);
        }
      }}
      onClose={onExit}
      extraHints={[{ label: SHORTCUT_HINTS.SELECT, order: 30 }]}
    >
      <SettingsListPanel
        searchEnabled={true}
        searchPlaceholder="Search output styles"
        searchResetKey={activeSourceTab}
        items={items}
        initialActiveKey={initialActiveKey}
        maxItemsToShow={MAX_ITEMS_TO_SHOW}
        minItemSlots={maxEntriesAcrossTabs}
        itemHeight={3}
        readOnly={true}
        onItemToggle={() => {}}
        onEditCommit={() => {}}
        onItemClear={() => {}}
        onClose={onExit}
        onKeyPress={handleKeyPress}
        footer={
          statusMessage
            ? {
                content: (
                  <Box>
                    <Text color={theme.status.warning}>{statusMessage}</Text>
                  </Box>
                ),
                height: 2,
              }
            : {
                content: (
                  <Text dimColor>
                    Project setting: {configuredStyleName ?? 'not set'} · Applies
                    after /clear or /new.
                  </Text>
                ),
                height: 2,
              }
        }
        reservedFooterHeight={2}
      />
    </BaseTabDialog>
  );
}
