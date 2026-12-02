/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 選択中の MCP サーバーが提供するツールの一覧画面。各行にツール名と、
// 無効なツールなら警告（理由付き）、有効ならアノテーション（destructive / read-only 等）を表示する。
// 上下キーで選択、Enter で詳細（ToolDetailStep）へ、Esc で戻る。VISIBLE_TOOLS_COUNT（constants.ts、10 件）を
// 超える場合は選択位置に追従するスクロール窓で表示する（ResourceListStep.tsx と同じ仕組み）。
// 親: mcp/MCPManagementDialog.tsx（TOOL_LIST ステップ）。テストは ToolListStep.test.tsx。
// 【補足】serverName は props 型（ToolListStepProps）にあるが、このコンポーネントでは使っていない
// （サーバー名は親のヘッダーで表示される）。

import { useState, useMemo } from 'react';
import { Box, Text } from 'ink';
import { theme } from '../../../semantic-colors.js';
import { useKeypress } from '../../../hooks/useKeypress.js';
import { keyMatchers, Command } from '../../../keyMatchers.js';
import { t } from '../../../../i18n/index.js';
import type { ToolListStepProps, MCPToolDisplayInfo } from '../types.js';
import { VISIBLE_TOOLS_COUNT } from '../constants.js';

export const ToolListStep: React.FC<ToolListStepProps> = ({
  tools,
  onSelect,
  onBack,
  isActive = true,
}) => {
  // 【補足】ツール一覧全体の中で選択されている位置。
  const [selectedIndex, setSelectedIndex] = useState(0);

  // 动态计算工具名称列的最大宽度（基于实际内容）
  // ツール名列の最大幅を実際の内容から動的に計算する。
  // 【補足】map のコールバック引数名 `t` は i18n 関数 t() を一時的に隠している（シャドーイング）が、
  // このスコープ内では t() を呼んでいないので問題は無い。
  const toolNameWidth = useMemo(() => {
    if (tools.length === 0) return 30;
    const maxLength = Math.max(...tools.map((t) => t.name.length));
    // 最小 30，最大 50，留一些余量
    // 最小 30、最大 50 とし、少し余白を持たせる（+2）。
    return Math.min(Math.max(maxLength + 2, 30), 50);
  }, [tools]);

  // 计算可视区域的起始索引（滚动窗口）
  // 表示領域の開始インデックス（スクロール窓）を計算する。
  // 【補足】選択行が表示窓の最下段に来るように offset を決め、末尾を超えないよう上限を設ける。
  const scrollOffset = useMemo(() => {
    if (tools.length <= VISIBLE_TOOLS_COUNT) {
      return 0;
    }
    // 确保选中项在可视区域内
    // 選択中の項目が必ず表示領域内に入るようにする。
    if (selectedIndex < VISIBLE_TOOLS_COUNT - 1) {
      return 0;
    }
    return Math.min(
      selectedIndex - VISIBLE_TOOLS_COUNT + 1,
      tools.length - VISIBLE_TOOLS_COUNT,
    );
  }, [selectedIndex, tools.length]);

  // 当前可视的工具列表
  // 現在表示領域に入っているツールの一覧。
  const displayTools = useMemo(
    () => tools.slice(scrollOffset, scrollOffset + VISIBLE_TOOLS_COUNT),
    [tools, scrollOffset],
  );

  // 【補足】キー操作: Esc=戻る、上下=選択移動（端で止まる）、Enter=選択中ツールの詳細へ。
  useKeypress(
    (key) => {
      if (key.name === 'escape') {
        onBack();
      } else if (keyMatchers[Command.SELECTION_UP](key)) {
        setSelectedIndex((prev) => Math.max(0, prev - 1));
      } else if (keyMatchers[Command.SELECTION_DOWN](key)) {
        setSelectedIndex((prev) => Math.min(tools.length - 1, prev + 1));
      } else if (key.name === 'return') {
        if (tools[selectedIndex]) {
          onSelect(tools[selectedIndex]);
        }
      }
    },
    { isActive },
  );

  if (tools.length === 0) {
    return (
      <Box flexDirection="column">
        <Text color={theme.text.secondary}>
          {t('No tools available for this server.')}
        </Text>
      </Box>
    );
  }

  // 【補足】MCP のツールアノテーション（ヒント）を、翻訳済みのラベルをカンマ区切りにした文字列へ変換する。
  // 該当が無ければ空文字（＝表示しない）。
  const getToolAnnotations = (tool: MCPToolDisplayInfo): string => {
    const hints: string[] = [];
    if (tool.annotations?.destructiveHint) hints.push(t('destructive'));
    if (tool.annotations?.readOnlyHint) hints.push(t('read-only'));
    if (tool.annotations?.openWorldHint) hints.push(t('open-world'));
    if (tool.annotations?.idempotentHint) hints.push(t('idempotent'));
    return hints.join(', ');
  };

  // 【補足】JSX 内コメントの訳:
  // - 工具列表: ツール一覧
  // - 滚动提示: スクロール位置の表示。上下に続きがあれば ↑/↓ を出す
  return (
    <Box flexDirection="column">
      {/* 工具列表 */}
      <Box flexDirection="column">
        {displayTools.map((tool, index) => {
          const actualIndex = scrollOffset + index;
          const isSelected = actualIndex === selectedIndex;
          const annotations = getToolAnnotations(tool);

          // 【補足】JSX 内コメントの訳:
          // - 选择器: 選択カーソル
          // - 工具名称 - 固定宽度: ツール名。固定幅
          // - 显示无效工具警告: 無効なツールなら警告を表示。有効な場合だけアノテーションを表示
          return (
            <Box key={tool.name}>
              {/* 选择器 */}
              <Box minWidth={2}>
                <Text
                  color={isSelected ? theme.text.accent : theme.text.primary}
                >
                  {isSelected ? '❯' : ' '}
                </Text>
              </Box>
              {/* 工具名称 - 固定宽度 */}
              <Box width={toolNameWidth}>
                <Text
                  color={isSelected ? theme.text.accent : theme.text.primary}
                  wrap="truncate"
                >
                  {tool.name}
                </Text>
              </Box>
              {/* 显示无效工具警告 */}
              {!tool.isValid && (
                <Text color={theme.status.warning}>
                  {t('invalid: {{reason}}', {
                    reason: tool.invalidReason || t('unknown'),
                  })}
                </Text>
              )}
              {annotations && tool.isValid && (
                <Text color={theme.text.secondary}>{annotations}</Text>
              )}
            </Box>
          );
        })}
      </Box>

      {/* 滚动提示 */}
      {tools.length > VISIBLE_TOOLS_COUNT && (
        <Box marginTop={1}>
          <Text color={theme.text.secondary}>
            {scrollOffset > 0 ? '↑ ' : '  '}
            {t('{{current}}/{{total}}', {
              current: (selectedIndex + 1).toString(),
              total: tools.length.toString(),
            })}
            {scrollOffset + VISIBLE_TOOLS_COUNT < tools.length ? ' ↓' : ''}
          </Text>
        </Box>
      )}
    </Box>
  );
};
