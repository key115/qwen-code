/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 選択中の MCP サーバーが公開しているリソース（MCP Resources）の一覧画面。
// 上下キーで選択、Enter で詳細（ResourceDetailStep）へ、Esc で戻る。件数が
// VISIBLE_RESOURCES_COUNT（constants.ts、10 件）を超える場合は選択位置に追従するスクロール窓で表示する。
// 親の MCPManagementDialog.tsx が RESOURCE_LIST ステップで描画する。テストは ResourceListStep.test.tsx。

import { useState, useMemo } from 'react';
import { Box, Text } from 'ink';
import { theme } from '../../../semantic-colors.js';
import { useKeypress } from '../../../hooks/useKeypress.js';
import { keyMatchers, Command } from '../../../keyMatchers.js';
import { t } from '../../../../i18n/index.js';
import type {
  ResourceListStepProps,
  MCPResourceDisplayInfo,
} from '../types.js';
import { VISIBLE_RESOURCES_COUNT } from '../constants.js';

/** Friendly label for a resource (title preferred, then name), only when it
 * adds information beyond the URI that is already shown.
 * （リソースの分かりやすいラベル（title を優先し、無ければ name）。すでに表示している URI 以上の
 * 情報を加える場合にだけ返し、そうでなければ undefined を返す） */
const getResourceLabel = (
  resource: MCPResourceDisplayInfo,
): string | undefined => {
  const label = resource.title || resource.name;
  if (!label || label === resource.uri) return undefined;
  return label;
};

export const ResourceListStep: React.FC<ResourceListStepProps> = ({
  resources,
  onSelect,
  onBack,
  isActive = true,
}) => {
  // 【補足】リスト全体の中で選択されている行のインデックス（表示窓内の位置ではない）。
  const [selectedIndex, setSelectedIndex] = useState(0);

  // 动态计算 URI 列的最大宽度（基于实际内容）。URI 是用户实际要输入的内容，
  // 因此给它更宽的列（最小 30，最大 60）。
  //
  // 日本語
  // URI 列の最大幅を実際の内容から動的に計算する。URI はユーザーが実際に入力する内容なので、
  // 広めの列幅（最小 30、最大 60）を与える。
  // 【補足】useMemo は依存配列（[resources]）が変わったときだけ再計算するメモ化フック。
  const uriWidth = useMemo(() => {
    if (resources.length === 0) return 30;
    const maxLength = Math.max(...resources.map((r) => r.uri.length));
    return Math.min(Math.max(maxLength + 2, 30), 60);
  }, [resources]);

  // 计算可视区域的起始索引（滚动窗口）
  // 表示領域の開始インデックス（スクロール窓）を計算する。
  // 【補足】例: 30 件・表示 10 件で selectedIndex=15 なら offset=6（0 始まりで 6〜15 番目を表示し、選択行が最下段）。
  const scrollOffset = useMemo(() => {
    if (resources.length <= VISIBLE_RESOURCES_COUNT) {
      return 0;
    }
    // 确保选中项在可视区域内
    // 選択中の項目が必ず表示領域内に入るようにする。
    if (selectedIndex < VISIBLE_RESOURCES_COUNT - 1) {
      return 0;
    }
    return Math.min(
      selectedIndex - VISIBLE_RESOURCES_COUNT + 1,
      resources.length - VISIBLE_RESOURCES_COUNT,
    );
  }, [selectedIndex, resources.length]);

  // 当前可视的资源列表
  // 現在表示領域に入っているリソースの一覧。
  const displayResources = useMemo(
    () => resources.slice(scrollOffset, scrollOffset + VISIBLE_RESOURCES_COUNT),
    [resources, scrollOffset],
  );

  // 【補足】キー操作: Esc=戻る、上下（keyMatchers の SELECTION_UP/DOWN。矢印キー等の割り当て）=選択移動
  // （端で止まる）、Enter=選択中リソースの詳細へ。isActive が false なら入力を無視する。
  useKeypress(
    (key) => {
      if (key.name === 'escape') {
        onBack();
      } else if (keyMatchers[Command.SELECTION_UP](key)) {
        setSelectedIndex((prev) => Math.max(0, prev - 1));
      } else if (keyMatchers[Command.SELECTION_DOWN](key)) {
        setSelectedIndex((prev) => Math.min(resources.length - 1, prev + 1));
      } else if (key.name === 'return') {
        if (resources[selectedIndex]) {
          onSelect(resources[selectedIndex]);
        }
      }
    },
    { isActive },
  );

  if (resources.length === 0) {
    return (
      <Box flexDirection="column">
        <Text color={theme.text.secondary}>
          {t('No resources available for this server.')}
        </Text>
      </Box>
    );
  }

  // 【補足】JSX 内コメントの訳:
  // - 资源列表: リソース一覧
  // - 滚动提示: スクロール位置の表示。上下に続きがあれば ↑/↓ を出す
  return (
    <Box flexDirection="column">
      {/* 资源列表 */}
      <Box flexDirection="column">
        {displayResources.map((resource, index) => {
          // 【補足】index は表示窓内の位置なので、全体の位置に直してから選択判定する。
          const actualIndex = scrollOffset + index;
          const isSelected = actualIndex === selectedIndex;
          const label = getResourceLabel(resource);

          // 【補足】JSX 内コメントの訳:
          // - 选择器: 選択カーソル
          // - 资源 URI - 固定宽度: リソース URI。固定幅
          // - 友好名称（若与 URI 不同）: 分かりやすい名前。URI と異なる場合のみ
          return (
            <Box key={resource.uri}>
              {/* 选择器 */}
              <Box minWidth={2}>
                <Text
                  color={isSelected ? theme.text.accent : theme.text.primary}
                >
                  {isSelected ? '❯' : ' '}
                </Text>
              </Box>
              {/* 资源 URI - 固定宽度 */}
              <Box width={uriWidth}>
                <Text
                  color={isSelected ? theme.text.accent : theme.text.primary}
                  wrap="truncate"
                >
                  {resource.uri}
                </Text>
              </Box>
              {/* 友好名称（若与 URI 不同） */}
              {label && (
                <Text color={theme.text.secondary} wrap="truncate">
                  {label}
                </Text>
              )}
            </Box>
          );
        })}
      </Box>

      {/* 滚动提示 */}
      {resources.length > VISIBLE_RESOURCES_COUNT && (
        <Box marginTop={1}>
          <Text color={theme.text.secondary}>
            {scrollOffset > 0 ? '↑ ' : '  '}
            {t('{{current}}/{{total}}', {
              current: (selectedIndex + 1).toString(),
              total: resources.length.toString(),
            })}
            {scrollOffset + VISIBLE_RESOURCES_COUNT < resources.length
              ? ' ↓'
              : ''}
          </Text>
        </Box>
      )}
    </Box>
  );
};
