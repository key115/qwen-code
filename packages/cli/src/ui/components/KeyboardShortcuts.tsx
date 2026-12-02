/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Box, Text } from 'ink';
import { theme } from '../semantic-colors.js';
import { useTerminalSize } from '../hooks/useTerminalSize.js';
import { t } from '../../i18n/index.js';

// 【補足】このファイルの役割: 入力欄で '?' を押したときなどに表示されるキーボードショートカット一覧。
// ターミナル幅に応じて 3 列 / 2 列 / 1 列のレイアウトを自動選択して描画する。
// 呼び出し元: packages/cli/src/ui/components/Composer.tsx（ショートカット表示フラグが立っているとき）。
// 説明文は t()（i18n/index.ts）で翻訳されるため、ロケールにより表示幅が変わる点に注意。

// 【補足】1 件のショートカット（キー表記と説明文）。
interface Shortcut {
  key: string;
  description: string;
}

// Platform-specific key mappings
// プラットフォーム（OS）ごとのキー割り当て
const getNewlineKey = () =>
  process.platform === 'win32' ? 'ctrl+enter' : 'ctrl+j';
const getPasteKey = () => {
  if (process.platform === 'win32') return 'alt+v';
  // macOS terminals (iTerm2, Terminal.app) intercept Cmd+V for text paste, so
  // advertise Ctrl+V and Option+V, which reach the CLI as image-paste keys.
  // macOS のターミナル（iTerm2, Terminal.app）は Cmd+V をテキスト貼り付けとして横取りしてしまうため、
  // CLI に画像貼り付けキーとして届く Ctrl+V と Option+V を案内する。
  return process.platform === 'darwin' ? 'ctrl+v / option+v' : 'ctrl+v';
};
// 【補足】darwin でもそれ以外でも 'ctrl+x' で同じ値（分岐は将来の差し替え用と思われる【推測】）。
const getExternalEditorKey = () =>
  process.platform === 'darwin' ? 'ctrl+x' : 'ctrl+x';

// Generate shortcuts with translations (called at render time)
// 翻訳付きのショートカット一覧を生成する（描画時に呼ばれる）。
// 【補足】モジュール読み込み時に固定せず描画のたびに t() を呼ぶので、【推測】言語切り替えが次の描画で反映される。
const getShortcuts = (): Shortcut[] => [
  { key: '!', description: t('for shell mode') },
  { key: '/', description: t('for commands') },
  { key: '@', description: t('for file paths') },
  { key: 'esc esc', description: t('to clear input') },
  {
    key: process.platform === 'win32' ? 'tab' : 'shift+tab',
    description: t('to cycle approvals'),
  },
  { key: 'ctrl+c', description: t('to quit') },
  { key: getNewlineKey(), description: t('for newline') + ' ⏎' },
  { key: 'ctrl+l', description: t('to clear screen') },
  { key: 'ctrl+o', description: t('to expand details') },
  { key: 'ctrl+r', description: t('to search history') },
  { key: 'ctrl+y', description: t('to retry last request') },
  { key: 'ctrl+q', description: t('to queue for the next turn') },
  { key: getPasteKey(), description: t('to paste images') },
  { key: getExternalEditorKey(), description: t('for external editor') },
];

const ShortcutItem: React.FC<{ shortcut: Shortcut }> = ({ shortcut }) => (
  <Text color={theme.text.secondary}>
    <Text color={theme.text.accent}>{shortcut.key}</Text> {shortcut.description}
  </Text>
);

// Layout constants
// レイアウト用の定数（列間の余白と左右マージン、単位は文字数）
const COLUMN_GAP = 4;
const MARGIN_LEFT = 2;
const MARGIN_RIGHT = 2;

// Column distribution for different layouts (5+5+4 for 3 cols, 7+7 for 2 cols)
// レイアウトごとの列への振り分け件数（3 列なら 5+5+4、2 列なら 7+7）。
// 【補足】Record<number, number[]> は Java の Map<Integer, int[]> に相当する型（実体は普通のオブジェクト）。
// 合計 14 件を前提としているため、getShortcuts() に項目を足すときはここも更新が必要。
const COLUMN_SPLITS: Record<number, number[]> = {
  3: [5, 5, 4],
  2: [7, 7],
  1: [14],
};

export const KeyboardShortcuts: React.FC = () => {
  const { columns: terminalWidth } = useTerminalSize();
  const shortcuts = getShortcuts();

  // Helper to calculate width needed for a column layout
  // 列レイアウトに必要な幅を計算するヘルパー（1 件の幅 = キー + 空白 1 文字 + 説明文）。
  // 【補足】calculateLayoutWidth は各列の最大幅と列間ギャップを合計し、そのレイアウト全体の幅を返す。
  const getShortcutWidth = (shortcut: Shortcut) =>
    shortcut.key.length + 1 + shortcut.description.length;

  const calculateLayoutWidth = (splits: number[]): number => {
    let startIndex = 0;
    let totalWidth = 0;
    splits.forEach((count, colIndex) => {
      const columnItems = shortcuts.slice(startIndex, startIndex + count);
      const columnWidth = Math.max(...columnItems.map(getShortcutWidth));
      totalWidth += columnWidth;
      if (colIndex < splits.length - 1) {
        totalWidth += COLUMN_GAP;
      }
      startIndex += count;
    });
    return totalWidth;
  };

  // Calculate number of columns based on terminal width and actual content
  // ターミナル幅と実際の表示内容から列数を決める（収まる最大の列数を選ぶ）
  const availableWidth = terminalWidth - MARGIN_LEFT - MARGIN_RIGHT;
  const width3Col = calculateLayoutWidth(COLUMN_SPLITS[3]);
  const width2Col = calculateLayoutWidth(COLUMN_SPLITS[2]);

  const numColumns =
    availableWidth >= width3Col ? 3 : availableWidth >= width2Col ? 2 : 1;

  // Split shortcuts into columns using predefined distribution
  // 事前に定義した振り分け件数に従ってショートカットを列に分割する
  const splits = COLUMN_SPLITS[numColumns];
  const columns: Shortcut[][] = [];
  let startIndex = 0;
  for (const count of splits) {
    columns.push(shortcuts.slice(startIndex, startIndex + count));
    startIndex += count;
  }

  return (
    <Box
      flexDirection="row"
      marginLeft={MARGIN_LEFT}
      marginRight={MARGIN_RIGHT}
    >
      {columns.map((column, colIndex) => (
        <Box
          key={colIndex}
          flexDirection="column"
          marginRight={colIndex < numColumns - 1 ? COLUMN_GAP : 0}
        >
          {column.map((shortcut) => (
            <ShortcutItem key={shortcut.key} shortcut={shortcut} />
          ))}
        </Box>
      ))}
    </Box>
  );
};
