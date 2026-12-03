/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 入力欄で `?` を押したときなどに Composer.tsx が表示する「キーボードショートカット一覧」。
// キー表記はキーバインド定義（key/keyBindings.ts の Command）から formatCommand で生成するため、
// ユーザーがキー割り当てを変えても表示が追従する。端末幅が狭いときは 1 列、広いときは 3 列で並べる。
import type { I18nService } from '@qwen-code/core';

import type React from 'react';
import { Box, Text } from 'ink';
import { theme } from '../semantic-colors.js';
import { isNarrowWidth } from '../utils/isNarrowWidth.js';
import { SectionHeader } from './shared/SectionHeader.js';
import { useUIState } from '../contexts/UIStateContext.js';
import { Command } from '../key/keyBindings.js';
import { formatCommand } from '../key/keybindingUtils.js';
import { useI18nService } from '../i18n/index.js';

type ShortcutItem = {
  key: string;
  description: string;
};

// 【補足】表示するショートカットの一覧を作る。引数 t は翻訳関数（I18nService['get'] は
// 「I18nService 型の get メソッドの型」を取り出すインデックスアクセス型。Java にはない TypeScript 固有の書き方）。
// 配列の並び順（インデックス 0〜9）は下の itemsForDisplay の並べ替えで参照されるため、順番を変えると表示が崩れる。
const buildShortcutItems = (t: I18nService['get']): ShortcutItem[] => [
  { key: '!', description: t('shortcuts.shellMode') },
  { key: '@', description: t('shortcuts.selectPath') },
  { key: 'Double Esc', description: t('shortcuts.clearRewind') },
  {
    key: formatCommand(Command.TOGGLE_YOLO),
    description: t('shortcuts.yoloMode'),
  },
  {
    key: formatCommand(Command.CYCLE_PERMISSION_MODE),
    description: t('shortcuts.cycleMode'),
  },
  {
    key: formatCommand(Command.PASTE_CLIPBOARD_IMAGE),
    description: t('shortcuts.pasteImages'),
  },
  {
    key: formatCommand(Command.TOGGLE_MARKDOWN),
    description: t('shortcuts.rawMarkdown'),
  },
  {
    key: formatCommand(Command.REVERSE_SEARCH),
    description: t('shortcuts.reverseSearch'),
  },
  {
    key: formatCommand(Command.OPEN_EXTERNAL_EDITOR),
    description: t('shortcuts.externalEditor'),
  },
  { key: '/btw', description: t('shortcuts.sideQuestion') },
];

const Shortcut: React.FC<{ item: ShortcutItem }> = ({ item }) => (
  <Box flexDirection="row">
    <Box flexShrink={0} marginRight={1}>
      <Text color={theme.text.accent}>{item.key}</Text>
    </Box>
    <Box flexGrow={1}>
      <Text color={theme.text.primary}>{item.description}</Text>
    </Box>
  </Box>
);

export const ShortcutsHelp: React.FC = () => {
  const { terminalWidth } = useUIState();
  const i18n = useI18nService();
  const isNarrow = isNarrowWidth(terminalWidth);
  const items = buildShortcutItems(i18n.get);
  // 【補足】flexWrap で幅 33% の箱を左から右へ詰めるため、配列の順番がそのまま「行ごと」の並びになる。
  // 例: [items[0], items[5], items[6]] が 1 行目、[items[1], items[4], items[7]] が 2 行目…となり、
  // 結果として 1 列目には items[0], items[1], items[2], items[3], items[9] が縦に並ぶ。
  const itemsForDisplay = isNarrow
    ? items
    : [
        // Keep first column stable: !, @, Esc Esc, Tab Tab, /btw.
        // 3 columns, filled row by row:
        // 3列の下に行単位でキーを配置し、先頭列は !、@、Esc の2回押し、Tab の2回押し、/btw の順を保つ。
        items[0],
        items[5],
        items[6],
        items[1],
        items[4],
        items[7],
        items[2],
        items[8],
        items[3],
        items[9],
      ];

  return (
    <Box flexDirection="column" width="100%">
      <SectionHeader
        title={i18n.get('shortcuts.title')}
        subtitle={i18n.get('shortcuts.subtitle')}
      />
      <Box flexDirection="row" flexWrap="wrap" paddingLeft={1} paddingRight={2}>
        {itemsForDisplay.map((item, index) => (
          <Box
            key={`${item.key}-${index}`}
            width={isNarrow ? '100%' : '33%'}
            paddingRight={isNarrow ? 0 : 2}
          >
            <Shortcut item={item} />
          </Box>
        ))}
      </Box>
    </Box>
  );
};
