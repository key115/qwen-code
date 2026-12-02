/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Box, Text } from 'ink';
import { theme } from '../semantic-colors.js';
import { type SlashCommand } from '../commands/types.js';
import { t } from '../../i18n/index.js';
import {
  formatSupportedModes,
  getCommandDisplayName,
  getCommandSourceBadge,
  getCommandSourceGroup,
  getCommandSubcommandNames,
} from '../../services/commandMetadata.js';
import { useKeypress } from '../hooks/useKeypress.js';
import type { HelpTab } from '../contexts/UIActionsContext.js';

// 【補足】このファイルの役割: /help で表示されるヘルプ画面（タブ付き）を描画するコンポーネント。
// タブは 3 種類: general（概要とショートカット）、commands（組み込みスラッシュコマンド一覧）、
// custom-commands（カスタム / スキル / プラグイン / MCP 由来のコマンド一覧）。
// 呼び出し元:
// - packages/cli/src/ui/components/DialogManager.tsx（対話的なダイアログとして表示。Tab/Esc/↑↓ が効く）
// - packages/cli/src/ui/components/HistoryItemDisplay.tsx（履歴項目 type 'help' として静的に表示）
// コマンドのグループ分け・表示名・バッジは services/commandMetadata.ts の関数に委ねている。

export type { HelpTab };

interface HelpProps {
  commands: readonly SlashCommand[];
  width?: number;
  activeTab?: HelpTab;
  onTabChange?: (tab: HelpTab) => void;
  onClose?: () => void;
  isInteractive?: boolean;
}

type CommandGroup = {
  key: string;
  title: string;
  order: number;
  commands: SlashCommand[];
};

const DEFAULT_WIDTH = 100;
const KEY_COL_WIDTH = 20;
const COMMAND_LIST_VISIBLE_LINES = 18;
const TAB_DEFS: Array<{ tab: HelpTab; labelKey: string }> = [
  { tab: 'general', labelKey: 'general' },
  { tab: 'commands', labelKey: 'commands' },
  { tab: 'custom-commands', labelKey: 'custom-commands' },
];
const DOCS_URL = 'https://qwenlm.github.io/qwen-code-docs/';

export const Help: React.FC<HelpProps> = ({
  commands,
  width = DEFAULT_WIDTH,
  activeTab = 'general',
  onTabChange,
  onClose,
  isInteractive = false,
}) => {
  const safeWidth = Math.max(72, width);
  const bodyWidth = safeWidth - 6;
  // 【補足】direction は 1（次のタブ）か -1（前のタブ）。`+ TAB_DEFS.length` してから剰余を取るのは、
  // JavaScript の % が負の数に対して負の結果を返すため（Java の % と同じ挙動）。先頭↔末尾で循環する。
  const handleTabChange = useCallback(
    (direction: 1 | -1) => {
      const currentIndex = TAB_DEFS.findIndex((tab) => tab.tab === activeTab);
      const nextIndex =
        (currentIndex + direction + TAB_DEFS.length) % TAB_DEFS.length;
      onTabChange?.(TAB_DEFS[nextIndex].tab);
    },
    [activeTab, onTabChange],
  );

  // 【補足】isInteractive が true（DialogManager から開いた場合）のときだけキー入力を購読する。
  // 履歴に静的表示された Help（HistoryItemDisplay 経由）はキー操作を受け付けない。
  useKeypress(
    (key) => {
      if (key.name === 'escape') {
        onClose?.();
        return;
      }
      if (key.name === 'tab') {
        handleTabChange(key.shift ? -1 : 1);
      }
    },
    { isActive: isInteractive },
  );

  return (
    <Box flexDirection="column" width={safeWidth}>
      <Box
        borderColor={theme.border.default}
        borderStyle="single"
        width={safeWidth}
      >
        <Box
          flexDirection="column"
          paddingX={2}
          paddingY={1}
          width={safeWidth - 2}
        >
          <HelpTabs activeTab={activeTab} />
          <Box marginTop={1}>
            {activeTab === 'general' && <GeneralHelp width={bodyWidth} />}
            {activeTab === 'commands' && (
              <CommandsHelp
                commands={commands}
                width={bodyWidth}
                customOnly={false}
                isInteractive={isInteractive}
              />
            )}
            {activeTab === 'custom-commands' && (
              <CommandsHelp
                commands={commands}
                width={bodyWidth}
                customOnly
                isInteractive={isInteractive}
              />
            )}
          </Box>
          <Box marginTop={1}>
            <Text color={theme.text.secondary}>
              {t('For more help:')} <Text underline>{DOCS_URL}</Text>
            </Text>
          </Box>
          <Box marginTop={1}>
            <Text italic color={theme.text.secondary}>
              {t('Tab/Shift+Tab to switch tabs  ·  Esc to cancel')}
            </Text>
          </Box>
        </Box>
      </Box>
    </Box>
  );
};

const HelpTabs: React.FC<{ activeTab: HelpTab }> = ({ activeTab }) => (
  <Box flexDirection="row">
    <Text bold color={theme.text.accent}>
      Qwen Code
    </Text>
    <Text color={theme.text.secondary}> </Text>
    {TAB_DEFS.map(({ tab, labelKey }) => {
      const active = tab === activeTab;
      return (
        <Box key={tab} marginLeft={1}>
          <Text
            color={active ? theme.background.primary : theme.text.primary}
            backgroundColor={active ? theme.text.accent : undefined}
          >
            {` ${t(labelKey)} `}
          </Text>
        </Box>
      );
    })}
  </Box>
);

const GeneralHelp: React.FC<{ width: number }> = ({ width }) => {
  const shortcuts: Array<[string, string]> = [
    ['@', t('Add files or folders as context')],
    ['!', t('Run shell commands')],
    ['/', t('Open command menu')],
    ['Tab', t('Accept ghost text or completion')],
    ['Esc Esc', t('Clear input or cancel operation')],
    ['Ctrl+L', t('Clear the screen')],
    ['Ctrl+Q', t('Queue message for the next turn')],
    [
      process.platform === 'win32' ? 'Ctrl+Enter' : 'Ctrl+J',
      t('Insert a newline'),
    ],
    [
      process.platform === 'win32' ? 'Tab' : 'Shift+Tab',
      t('Cycle approval modes'),
    ],
    ['Alt+←/→', t('Jump through words')],
    ['↑/↓', t('Cycle prompt history')],
  ];
  const left = shortcuts.slice(0, Math.ceil(shortcuts.length / 2));
  const right = shortcuts.slice(Math.ceil(shortcuts.length / 2));
  const colWidth = Math.floor((width - 2) / 2);

  return (
    <Box flexDirection="column">
      <Box marginBottom={1}>
        <Text color={theme.text.primary}>
          {t(
            'Qwen Code understands your codebase, makes edits with your permission, and executes commands right from your terminal.',
          )}
        </Text>
      </Box>
      <Text bold color={theme.text.primary}>
        {t('Shortcuts')}
      </Text>
      <Box flexDirection="row" gap={2}>
        <Box flexDirection="column" width={colWidth}>
          {left.map(([key, desc]) => (
            <ShortcutRow
              key={key}
              shortcutKey={key}
              desc={desc}
              width={colWidth}
            />
          ))}
        </Box>
        <Box flexDirection="column" width={colWidth}>
          {right.map(([key, desc]) => (
            <ShortcutRow
              key={key}
              shortcutKey={key}
              desc={desc}
              width={colWidth}
            />
          ))}
        </Box>
      </Box>
    </Box>
  );
};

const ShortcutRow: React.FC<{
  shortcutKey: string;
  desc: string;
  width: number;
}> = ({ shortcutKey, desc, width }) => (
  <Box flexDirection="row" width={width}>
    <Box width={KEY_COL_WIDTH} flexShrink={0}>
      <Text color={theme.text.accent}>{shortcutKey}</Text>
    </Box>
    <Text color={theme.text.primary} wrap="truncate">
      {truncateText(desc, width - KEY_COL_WIDTH - 1)}
    </Text>
  </Box>
);

const CommandsHelp: React.FC<{
  commands: readonly SlashCommand[];
  width: number;
  customOnly: boolean;
  isInteractive: boolean;
}> = ({ commands, width, customOnly, isInteractive }) => {
  const groups = useMemo(
    () => groupCommands(commands, customOnly),
    [commands, customOnly],
  );
  const lines = useMemo(
    () => renderCommandLines(groups, width),
    [groups, width],
  );
  // 【補足】コマンド一覧は表示行（CommandLine）の配列に平坦化し、COMMAND_LIST_VISIBLE_LINES 行分だけを
  // scrollOffset から切り出して表示する仮想スクロール。タブやコマンド一覧が変わったら先頭に戻し、
  // 行数が減ったときは offset を maxScroll 以下に切り詰める（下の 2 つの useEffect）。
  const maxScroll = Math.max(0, lines.length - COMMAND_LIST_VISIBLE_LINES);
  const [scrollOffset, setScrollOffset] = useState(0);

  useEffect(() => {
    setScrollOffset(0);
  }, [customOnly, commands]);

  useEffect(() => {
    setScrollOffset((offset) => Math.min(offset, maxScroll));
  }, [maxScroll]);

  useKeypress(
    (key) => {
      if (key.name === 'up') {
        setScrollOffset((offset) => Math.max(0, offset - 1));
      } else if (key.name === 'down') {
        setScrollOffset((offset) => Math.min(maxScroll, offset + 1));
      } else if (key.name === 'pageup') {
        setScrollOffset((offset) =>
          Math.max(0, offset - COMMAND_LIST_VISIBLE_LINES),
        );
      } else if (key.name === 'pagedown') {
        setScrollOffset((offset) =>
          Math.min(maxScroll, offset + COMMAND_LIST_VISIBLE_LINES),
        );
      }
    },
    { isActive: isInteractive },
  );

  if (groups.length === 0) {
    return (
      <Text color={theme.text.secondary}>
        {customOnly
          ? t('No custom commands are currently available.')
          : t('No commands are currently available.')}
      </Text>
    );
  }

  const visibleLines = lines.slice(
    scrollOffset,
    scrollOffset + COMMAND_LIST_VISIBLE_LINES,
  );

  return (
    <Box flexDirection="column">
      <Box marginBottom={1}>
        <Text color={theme.text.primary}>
          {customOnly
            ? t('Browse custom, skill, plugin, and MCP commands:')
            : t('Browse built-in commands:')}
        </Text>
      </Box>
      <Box flexDirection="column" height={COMMAND_LIST_VISIBLE_LINES}>
        {visibleLines.map((line, index) => {
          const stableKey =
            line.type === 'blank'
              ? `blank:${index}`
              : `${line.type}:${line.text}:${index}`;
          return <CommandLine key={stableKey} line={line} />;
        })}
      </Box>
      {maxScroll > 0 &&
        (() => {
          const totalCommands = lines.filter(
            (l) => l.type === 'signature',
          ).length;
          const visibleSignatures = visibleLines.filter(
            (l): l is Extract<CommandLine, { type: 'signature' }> =>
              l.type === 'signature',
          );
          const firstCmd =
            visibleSignatures.length > 0
              ? visibleSignatures[0].commandIndex + 1
              : 0;
          const lastCmd =
            visibleSignatures.length > 0
              ? visibleSignatures[visibleSignatures.length - 1].commandIndex + 1
              : 0;
          const range =
            firstCmd === lastCmd ? `${firstCmd}` : `${firstCmd}-${lastCmd}`;
          return (
            <Box marginTop={1}>
              <Text color={theme.text.secondary}>
                {t('Use ↑/↓ to scroll')} {`(${range}/${totalCommands})`}
              </Text>
            </Box>
          );
        })()}
    </Box>
  );
};

// 【補足】一覧の 1 行を表す判別可能ユニオン型（discriminated union）。type フィールドの値で
// どの形かを判別でき、switch (line.type) の各 case 内では TypeScript が型を自動的に絞り込む
// （Java の sealed interface + パターンマッチに近い）。同名の CommandLine コンポーネントと
// 型・値で名前空間が別なので共存できる。
type CommandLine =
  | { type: 'group'; text: string; count: number }
  | { type: 'signature'; text: string; meta: string; commandIndex: number }
  | { type: 'description'; text: string }
  | { type: 'subcommands'; text: string }
  | { type: 'blank' };

const CommandLine: React.FC<{ line: CommandLine }> = ({ line }) => {
  switch (line.type) {
    case 'group':
      return (
        <Text bold color={theme.text.primary}>
          {line.text}{' '}
          <Text color={theme.text.secondary}>{`(${line.count})`}</Text>
        </Text>
      );
    case 'signature':
      return (
        <Box flexDirection="row">
          <Text color={theme.text.accent}> {line.text}</Text>
          {line.meta && <Text color={theme.text.secondary}> {line.meta}</Text>}
        </Box>
      );
    case 'description':
      return (
        <Box paddingLeft={4}>
          <Text color={theme.text.primary} wrap="truncate">
            {line.text}
          </Text>
        </Box>
      );
    case 'subcommands':
      return (
        <Box paddingLeft={4}>
          <Text color={theme.text.secondary} wrap="truncate">
            {line.text}
          </Text>
        </Box>
      );
    case 'blank':
      return <Text> </Text>;
    default:
      return null;
  }
};

function renderCommandLines(
  groups: CommandGroup[],
  width: number,
): CommandLine[] {
  const lines: CommandLine[] = [];
  let commandIndex = 0;
  groups.forEach((group, groupIndex) => {
    lines.push({
      type: 'group',
      text: group.title,
      count: group.commands.length,
    });
    group.commands.forEach((cmd) => {
      const sigLine = getCommandSignatureLine(cmd, width);
      lines.push({ ...sigLine, commandIndex: commandIndex++ } as CommandLine);
      const descriptionLine = getCommandDescriptionLine(cmd, width);
      if (descriptionLine) {
        lines.push(descriptionLine);
      }
      const subcommandsLine = getCommandSubcommandsLine(cmd, width);
      if (subcommandsLine) {
        lines.push(subcommandsLine);
      }
    });
    if (groupIndex < groups.length - 1) {
      lines.push({ type: 'blank' });
    }
  });
  return lines;
}

function getCommandSignatureLine(
  command: SlashCommand,
  width: number,
): CommandLine {
  const badge = getCommandSourceBadge(command);
  const name = getCommandDisplayName(command, {
    prefix: '/',
    includeAliases: false,
  });
  const signature = [name, command.argumentHint].filter(Boolean).join(' ');
  const meta = [
    badge,
    formatSupportedModes(command),
    command.modelInvocable ? '[model]' : undefined,
  ]
    .filter(Boolean)
    .join(' ');

  return {
    type: 'signature',
    text: truncateText(signature, Math.floor(width * 0.42)),
    meta,
    commandIndex: -1, // assigned by renderCommandLines （renderCommandLines 側で通し番号を振り直す）
  };
}

function getCommandDescriptionLine(
  command: SlashCommand,
  width: number,
): CommandLine | null {
  if (!command.description) {
    return null;
  }
  return {
    type: 'description',
    text: truncateText(command.description, Math.max(20, width - 4)),
  };
}

function getCommandSubcommandsLine(
  command: SlashCommand,
  width: number,
): CommandLine | null {
  const subcommands = getCommandSubcommandNames(command);
  if (subcommands.length === 0) {
    return null;
  }
  const descWidth = Math.max(20, width - 4);
  return {
    type: 'subcommands',
    text: `${t('subcommands:')} ${truncateText(subcommands.join(', '), descWidth - 13)}`,
  };
}

// 【補足】説明文があり hidden でないコマンドをソース別グループ（getCommandSourceGroup）にまとめる。
// customOnly=true なら組み込み（'built-in'）以外だけ、false なら組み込みだけを残す。
// グループは order 順、グループ内はコマンド名のアルファベット順に並べる。
function groupCommands(
  commands: readonly SlashCommand[],
  customOnly: boolean,
): CommandGroup[] {
  const groups = new Map<string, CommandGroup>();

  commands
    .filter((cmd) => cmd.description && !cmd.hidden)
    .forEach((cmd) => {
      const group = getCommandSourceGroup(cmd);
      if (customOnly ? group.key === 'built-in' : group.key !== 'built-in') {
        return;
      }
      const existing = groups.get(group.key);
      if (existing) {
        existing.commands.push(cmd);
      } else {
        groups.set(group.key, {
          key: group.key,
          title: group.title,
          order: group.order,
          commands: [cmd],
        });
      }
    });

  return Array.from(groups.values())
    .sort((a, b) => a.order - b.order)
    .map((group) => ({
      ...group,
      commands: group.commands.sort((a, b) => a.name.localeCompare(b.name)),
    }));
}

function truncateText(text: string, maxLength: number): string {
  if (maxLength <= 1 || text.length <= maxLength) return text;
  return `${text.slice(0, maxLength - 1)}…`;
}
