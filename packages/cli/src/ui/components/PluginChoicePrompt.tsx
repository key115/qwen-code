/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { Box, Text } from 'ink';
import { useState, useCallback, useMemo } from 'react';
import { theme } from '../semantic-colors.js';
import { t } from '../../i18n/index.js';
import { useKeypress, type Key } from '../hooks/useKeypress.js';
import { keyMatchers, Command } from '../keyMatchers.js';

// 【補足】このファイルの役割: 拡張機能（extension）のインストール時に、マーケットプレイスが指定されたが
// プラグイン名が未指定の場合、どのプラグインをインストールするかをユーザーに選ばせるリスト形式のプロンプト
// （要求元は packages/core/src/extension/extensionManager.ts の requestChoicePlugin 呼び出し）。
// 呼び出し元: packages/cli/src/ui/components/DialogManager.tsx と
// packages/cli/src/ui/components/extensions/ExtensionsManagerDialog.tsx。
// 選択要求（pluginChoiceRequests）のキューは packages/cli/src/ui/hooks/useExtensionUpdates.ts が管理し、
// その先頭の要求がこのプロンプトとして表示される。

// 【補足】選択肢 1 件分（プラグイン名と任意の説明文）。
interface PluginChoice {
  name: string;
  description?: string;
}

// 【補足】terminalWidth は props として受け取るが、現状このコンポーネント内では参照されていない。
type PluginChoicePromptProps = {
  marketplaceName: string;
  plugins: PluginChoice[];
  onSelect: (pluginName: string) => void;
  onCancel: () => void;
  terminalWidth: number;
};

// Maximum number of visible items in the list
// 一覧に一度に表示する項目数の上限（超える分はスクロール表示）
const MAX_VISIBLE_ITEMS = 8;

export const PluginChoicePrompt = (props: PluginChoicePromptProps) => {
  const { marketplaceName, plugins, onSelect, onCancel } = props;

  const [selectedIndex, setSelectedIndex] = useState(0);

  // 【補足】選択中の行頭記号（"❯ "）または空白 2 文字の幅。説明文の字下げに使う。
  const prefixWidth = 2; // "❯ " or "  "

  // 【補足】キー操作: Esc でキャンセル、Enter で選択中のプラグインを確定、上下キー（j/k も
  // keyMatchers 経由で対応）で選択移動（端で反対側に循環）、数字キー 1〜9 で該当項目を即確定。
  const handleKeypress = useCallback(
    (key: Key) => {
      const { name, sequence } = key;

      if (name === 'escape') {
        onCancel();
        return;
      }

      if (name === 'return') {
        const plugin = plugins[selectedIndex];
        if (plugin) {
          onSelect(plugin.name);
        }
        return;
      }

      // Navigate up
      // 上へ移動（先頭なら末尾へ）
      if (keyMatchers[Command.SELECTION_UP](key)) {
        setSelectedIndex((prev) => (prev > 0 ? prev - 1 : plugins.length - 1));
        return;
      }

      // Navigate down
      // 下へ移動（末尾なら先頭へ）
      if (keyMatchers[Command.SELECTION_DOWN](key)) {
        setSelectedIndex((prev) => (prev < plugins.length - 1 ? prev + 1 : 0));
        return;
      }

      // Number shortcuts (1-9)
      // 数字キーのショートカット（1〜9）
      // 【補足】番号は表示中のウィンドウではなく一覧全体の先頭からの位置を指す。
      const num = parseInt(sequence || '', 10);
      if (!isNaN(num) && num >= 1 && num <= plugins.length && num <= 9) {
        setSelectedIndex(num - 1);
        const plugin = plugins[num - 1];
        if (plugin) {
          onSelect(plugin.name);
        }
      }
    },
    [plugins, selectedIndex, onSelect, onCancel],
  );

  useKeypress(handleKeypress, { isActive: true });

  // Calculate visible range for scrolling
  // スクロール表示用に、表示する範囲を計算する
  // 【補足】戻り値: visiblePlugins = 表示する項目、startIndex = その先頭の全体での位置、
  // hasLess / hasMore = 上 / 下に隠れた項目があるか（「↑ N more above」等の表示に使う）。
  const { visiblePlugins, startIndex, hasMore, hasLess } = useMemo(() => {
    const total = plugins.length;
    if (total <= MAX_VISIBLE_ITEMS) {
      return {
        visiblePlugins: plugins,
        startIndex: 0,
        hasMore: false,
        hasLess: false,
      };
    }

    // Calculate window position to keep selected item visible
    // 選択中の項目が常に見えるように、表示ウィンドウの位置を計算する
    let start = 0;
    const halfWindow = Math.floor(MAX_VISIBLE_ITEMS / 2);

    if (selectedIndex <= halfWindow) {
      // Near the beginning
      // 先頭のあたり
      start = 0;
    } else if (selectedIndex >= total - halfWindow) {
      // Near the end
      // 末尾のあたり
      start = total - MAX_VISIBLE_ITEMS;
    } else {
      // In the middle - center on selected
      // 中間 — 選択中の項目を中央に置く
      start = selectedIndex - halfWindow;
    }

    const end = Math.min(start + MAX_VISIBLE_ITEMS, total);

    return {
      visiblePlugins: plugins.slice(start, end),
      startIndex: start,
      hasLess: start > 0,
      hasMore: end < total,
    };
  }, [plugins, selectedIndex]);

  // 【補足】下の JSX 内コメントの訳: 「上にまだ項目がある」表示 / 選択中の項目だけ説明文を全文表示 /
  // 「下にまだ項目がある」表示。項目数が上限を超えるときは「(現在位置/総数)」も表示する。
  return (
    <Box
      borderStyle="round"
      borderColor={theme.border.default}
      flexDirection="column"
      paddingY={1}
      paddingX={2}
      width="100%"
    >
      <Text bold color={theme.text.accent}>
        {t('Select a plugin from "{{name}}"', { name: marketplaceName })}
      </Text>

      <Box marginTop={1} flexDirection="column">
        {/* Show "more items above" indicator */}
        {hasLess && (
          <Box>
            <Text dimColor>
              {' '}
              ↑ {t('{{count}} more above', { count: String(startIndex) })}
            </Text>
          </Box>
        )}

        {visiblePlugins.map((plugin, visibleIndex) => {
          const actualIndex = startIndex + visibleIndex;
          const isSelected = actualIndex === selectedIndex;
          const prefix = isSelected ? '❯ ' : '  ';

          return (
            <Box key={plugin.name} flexDirection="column">
              <Box flexDirection="row">
                <Text color={isSelected ? theme.text.accent : undefined}>
                  {prefix}
                </Text>
                <Text
                  bold={isSelected}
                  color={isSelected ? theme.text.accent : undefined}
                >
                  {plugin.name}
                </Text>
              </Box>
              {/* Show full description only for selected item */}
              {isSelected && plugin.description && (
                <Box marginLeft={prefixWidth}>
                  <Text color={theme.text.accent}>{plugin.description}</Text>
                </Box>
              )}
            </Box>
          );
        })}

        {/* Show "more items below" indicator */}
        {hasMore && (
          <Box>
            <Text dimColor>
              {' '}
              ↓{' '}
              {t('{{count}} more below', {
                count: String(plugins.length - startIndex - MAX_VISIBLE_ITEMS),
              })}
            </Text>
          </Box>
        )}
      </Box>

      <Box marginTop={1} flexDirection="row" gap={2}>
        <Text dimColor>
          {t('Use ↑↓ or j/k to navigate, Enter to select, Escape to cancel')}
        </Text>
        {plugins.length > MAX_VISIBLE_ITEMS && (
          <Text dimColor>
            ({selectedIndex + 1}/{plugins.length})
          </Text>
        )}
      </Box>
    </Box>
  );
};
