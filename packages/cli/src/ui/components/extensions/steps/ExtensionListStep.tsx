/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: インストール済み拡張機能を 1 行ずつ（名前・有効/無効・更新状態・説明 2 行まで）
// 一覧表示し、↑↓ で選択、Enter/Space で選択した拡張機能のインデックスを onExtensionSelect で親へ通知する。
// - 列を揃えるため、全拡張機能の名前と状態ラベルの最大幅を事前に計算する。
// - 旧ステップ型 UI の一部で、現在は steps/ExtensionListStep.test.tsx からのみ参照されている
//   （本番の一覧表示は tabs/InstalledTab.tsx が担当）。
import { useState, useEffect, useMemo } from 'react';
import { Box, Text } from 'ink';
import { theme } from '../../../semantic-colors.js';
import { useKeypress } from '../../../hooks/useKeypress.js';
import { keyMatchers, Command } from '../../../keyMatchers.js';
import type { Extension } from '@qwen-code/qwen-code-core/extension/extensionManager.js';
import {
  getExtensionDisplayName,
  getExtensionDescription,
} from '@qwen-code/qwen-code-core/extension/i18n.js';
import { useTerminalSize } from '../../../hooks/useTerminalSize.js';
import { t, getCurrentLanguage } from '../../../../i18n/index.js';
import { ExtensionUpdateState } from '../../../state/extensions.js';

interface ExtensionListStepProps {
  extensions: Extension[];
  extensionsUpdateState: Map<string, string>;
  onExtensionSelect: (extensionIndex: number) => void;
}

export const ExtensionListStep = ({
  extensions,
  extensionsUpdateState,
  onExtensionSelect,
}: ExtensionListStepProps) => {
  const [selectedIndex, setSelectedIndex] = useState(0);

  const { columns: termWidth } = useTerminalSize();

  // Calculate max widths for each column for alignment
  // 列を揃えるため、各列の最大幅を計算する。
  // 【補足】分割代入 `const { a, b } = ...` でオブジェクトの複数プロパティを一度に変数へ取り出している。
  const { maxNameWidth, maxStatusWidth } = useMemo(() => {
    let maxName = 0;
    let maxStatus = 0;
    for (const ext of extensions) {
      maxName = Math.max(
        maxName,
        getExtensionDisplayName(ext, getCurrentLanguage()).length,
      );
      const statusLength = ext.isActive
        ? t('active').length
        : t('disabled').length;
      maxStatus = Math.max(maxStatus, statusLength);
    }
    return {
      maxNameWidth: maxName,
      maxStatusWidth: maxStatus,
    };
  }, [extensions]);

  // Reset selection when extensions change
  // 拡張機能一覧が変わったら選択位置をリセットする。
  // 【補足】実際には、選択位置が一覧の範囲外になった場合（アンインストールで件数が減ったときなど）だけ先頭へ戻す。
  useEffect(() => {
    if (extensions.length > 0 && selectedIndex >= extensions.length) {
      setSelectedIndex(0);
    }
  }, [extensions, selectedIndex]);

  // Keyboard navigation
  // キーボード操作。
  // 【補足】↑↓ は端で反対側へ回り込む（循環選択）。setSelectedIndex に関数を渡す形式は、
  // 直前の state 値（prev）を基に更新するための React の書き方。
  useKeypress(
    (key) => {
      if (keyMatchers[Command.SELECTION_UP](key)) {
        setSelectedIndex((prev) =>
          prev > 0 ? prev - 1 : extensions.length - 1,
        );
      } else if (keyMatchers[Command.SELECTION_DOWN](key)) {
        setSelectedIndex((prev) =>
          prev < extensions.length - 1 ? prev + 1 : 0,
        );
      } else if (key.name === 'return' || key.name === 'space') {
        if (extensions.length > 0) {
          onExtensionSelect(selectedIndex);
        }
      }
    },
    { isActive: true },
  );

  if (extensions.length === 0) {
    return (
      <Box flexDirection="column">
        <Text color={theme.text.secondary}>
          {t('No extensions installed.')}
        </Text>
        <Text color={theme.text.secondary}>
          {t("Use '/extensions install' to install your first extension.")}
        </Text>
      </Box>
    );
  }

  // 【補足】更新状態（ExtensionUpdateState）ごとの表示色を返す。
  // 確認中/更新中 = 控えめ、更新あり/再起動が必要/警告付き更新 = 警告色、エラー = エラー色、最新・更新済み = 成功色。
  const getUpdateStateColor = (state: string | undefined): string => {
    if (!state) return theme.text.secondary;

    switch (state) {
      case ExtensionUpdateState.CHECKING_FOR_UPDATES:
      case ExtensionUpdateState.UPDATING:
        return theme.text.secondary;
      case ExtensionUpdateState.UPDATE_AVAILABLE:
      case ExtensionUpdateState.UPDATED_NEEDS_RESTART:
      case ExtensionUpdateState.UPDATED_WITH_WARNINGS:
        return theme.status.warning;
      case ExtensionUpdateState.ERROR:
        return theme.status.error;
      case ExtensionUpdateState.UP_TO_DATE:
      case ExtensionUpdateState.NOT_UPDATABLE:
      case ExtensionUpdateState.UPDATED:
        return theme.status.success;
      default:
        return theme.text.secondary;
    }
  };

  const getLocalizedUpdateState = (state: string | undefined): string => {
    if (!state) return '';
    // Map internal state values to translation keys
    // 内部の状態値を翻訳キー（翻訳済み文字列）に対応づける。
    // 【補足】Record<string, string> は Java の Map<String, String> に近いオブジェクト型。
    // 対応表に無い状態は `||` により元の値をそのまま表示する。
    const stateMap: Record<string, string> = {
      'up to date': t('up to date'),
      'update available': t('update available'),
      'checking...': t('checking...'),
      'not updatable': t('not updatable'),
      error: t('error'),
    };
    return stateMap[state] || state;
  };

  // 【補足】説明文を maxWidth 文字ごとに分割し、最大 maxLines 行に収める。
  // 最終行で収まらない場合は末尾を「…」に置き換えて切り詰める。幅が 0 以下なら説明を表示しない。
  const truncateDescription = (
    text: string,
    maxWidth: number,
    maxLines: number,
  ): string[] => {
    if (maxWidth <= 0) return [];
    const lines: string[] = [];
    let remaining = text;
    for (let i = 0; i < maxLines; i++) {
      if (!remaining) break;
      if (remaining.length <= maxWidth || i === maxLines - 1) {
        lines.push(
          remaining.length > maxWidth
            ? remaining.slice(0, maxWidth - 1) + '…'
            : remaining,
        );
        break;
      }
      lines.push(remaining.slice(0, maxWidth));
      remaining = remaining.slice(maxWidth);
    }
    return lines;
  };

  const renderExtensionItem = (
    extension: Extension,
    index: number,
    isSelected: boolean,
  ) => {
    const locale = getCurrentLanguage();
    const isActive = extension.isActive;
    const activeColor = isActive ? theme.status.success : theme.text.secondary;
    const activeString = isActive ? t('active') : t('disabled');

    const updateState = extensionsUpdateState.get(extension.name);
    const stateColor = getUpdateStateColor(updateState);
    const stateText = getLocalizedUpdateState(updateState);

    const description = getExtensionDescription(extension, locale);
    // selector(2) + name + gap(2) + status + gap(2) + update state
    // 選択記号(2) + 名前 + 間隔(2) + 状態 + 間隔(2) + 更新状態
    // 【補足】説明文に使える幅 = 端末幅 − 固定列の幅。コード上は「+ 4」（状態の括弧ぶんを含むと思われる）と
    // 「+ 15」（更新状態ラベルの想定幅）を足しており、コメントの内訳とは数値が完全には一致しない【推測】。
    const fixedWidth = 2 + maxNameWidth + 2 + maxStatusWidth + 4 + 15;
    const descWidth = Math.max(0, termWidth - fixedWidth);
    const descLines = description
      ? truncateDescription(description, descWidth, 2)
      : [];

    return (
      <Box
        key={extension.name}
        flexDirection="column"
        marginBottom={descLines.length > 0 ? 1 : 0}
      >
        <Box alignItems="center">
          <Box minWidth={2} flexShrink={0}>
            <Text color={isSelected ? theme.text.accent : theme.text.primary}>
              {isSelected ? '●' : ' '}
            </Text>
          </Box>
          <Box width={maxNameWidth} flexShrink={0}>
            <Text
              color={isSelected ? theme.text.accent : theme.text.primary}
              wrap="truncate"
            >
              {getExtensionDisplayName(extension, locale)}
            </Text>
          </Box>
          <Box marginLeft={2} width={maxStatusWidth + 2} flexShrink={0}>
            <Text color={activeColor}>({activeString})</Text>
          </Box>
          {stateText && <Text color={stateColor}>[{stateText}]</Text>}
        </Box>
        {descLines.length > 0 && (
          <Box paddingLeft={2} flexDirection="column">
            {descLines.map((line, i) => (
              <Text key={i} color={theme.text.secondary}>
                {line}
              </Text>
            ))}
          </Box>
        )}
      </Box>
    );
  };

  return (
    <Box flexDirection="column">
      <Box marginBottom={1}>
        <Text color={theme.text.secondary}>
          {t('{{count}} extensions installed', {
            count: extensions.length.toString(),
          })}
        </Text>
      </Box>
      <Box flexDirection="column">
        {extensions.map((extension, index) =>
          renderExtensionItem(extension, index, index === selectedIndex),
        )}
      </Box>
    </Box>
  );
};
