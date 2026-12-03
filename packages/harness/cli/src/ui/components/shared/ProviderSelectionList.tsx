/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { Box, Text } from 'ink';
import { useSelectionList } from '../../hooks/useSelectionList.js';
import { calculateCenteredWindow } from '../../utils/calculateCenteredWindow.js';
import { figures } from '../../utils/figures.js';
import { theme } from '../../semantic-colors.js';

// 【補足】このファイルの役割: プロバイダー選択画面の一覧を「カスタムプロバイダー」と「プリセット」の
// 2 グループに分けて表示するリスト。./CustomModelWizard.tsx の provider ページで使われる。
// - 上下キーでの移動・Enter・Esc などの入力処理は useSelectionList フックが 1 本の連続した一覧として扱う。
// - 表示だけをグループに分け、各グループが独立したスクロール範囲（カスタム 3 件、プリセット 8 件）を持つ。
// items 配列は先頭 customCount 件がカスタム、残りがプリセットという並びが前提。
// 【補足】現状の呼び出し元（CustomModelWizard）はカスタム項目しか渡していないため、プリセット側は空で非表示になる。

interface ProviderItem {
  key: string;
  value: string;
  label: string;
  sublabel?: string;
}

/** One navigation sequence, with a separate viewport and fixed title per group. */
// グループをまたいで一つの順序で移動し、表示範囲と固定見出しはグループごとに持つ。
export function ProviderSelectionList({
  items,
  customCount,
  customTitle,
  presetTitle,
  focusKey,
  customFocus,
  presetFocus,
  onHighlight,
  onSelect,
  onCancel,
}: {
  items: ProviderItem[];
  customCount: number;
  customTitle: string;
  presetTitle: string;
  focusKey?: string;
  customFocus?: string;
  presetFocus?: string;
  onHighlight: (key: string) => void;
  onSelect: (key: string) => void;
  onCancel: () => void;
}) {
  const { activeIndex } = useSelectionList({
    items,
    focusKey,
    onHighlight,
    onSelect,
    onCancel,
    showNumbers: false,
    enableNumericSelection: false,
    wrapAround: false,
  });
  // 【補足】各グループの定義。offset は全体の通し番号でのグループ開始位置、remembered は
  // そのグループに最後にいたときの項目キー（非アクティブ時にどこを中心に表示するかに使う）、limit は表示件数。
  const groups = [
    {
      title: customTitle,
      items: items.slice(0, customCount),
      offset: 0,
      remembered: customFocus,
      limit: 3,
    },
    {
      title: presetTitle,
      items: items.slice(customCount),
      offset: customCount,
      remembered: presetFocus,
      limit: 8,
    },
  ];
  return (
    <Box flexDirection="column">
      {groups
        .filter((group) => group.items.length)
        .map((group) => {
          // 【補足】グループごとの描画手順:
          // 1. 全体のカーソル（activeIndex）がこのグループ内にあるか判定し、あればグループ内インデックスに変換する。
          //    無ければ remembered の位置（見つからなければ先頭）を基準にする。
          // 2. calculateCenteredWindow() で基準位置がなるべく中央に来る表示開始位置 start を求める。
          // 3. start から limit 件だけ描画し、上に続きがあれば先頭行に ▲、下に続きがあれば末尾行に ▼ を出す。
          //    選択中の行には ▲▼ の代わりにポインター記号を出す。
          const active =
            activeIndex >= group.offset &&
            activeIndex < group.offset + group.items.length;
          const localIndex = active
            ? activeIndex - group.offset
            : Math.max(
                0,
                group.items.findIndex((item) => item.key === group.remembered),
              );
          const start = calculateCenteredWindow(
            localIndex,
            group.items.length,
            group.limit,
          );
          return (
            <Box key={group.title} flexDirection="column" marginTop={1}>
              <Text bold color={theme.text.primary}>
                {group.title}
              </Text>
              {group.items
                .slice(start, start + group.limit)
                .map((item, index) => {
                  const selected = active && start + index === localIndex;
                  const scroll =
                    index === 0 && start > 0
                      ? '▲'
                      : index === group.limit - 1 &&
                          start + group.limit < group.items.length
                        ? '▼'
                        : ' ';
                  return (
                    <Box key={item.key}>
                      <Box width={3} flexShrink={0}>
                        <Text
                          color={
                            selected ? theme.ui.focus : theme.text.secondary
                          }
                        >
                          {' '}
                          {selected ? figures.pointer : scroll}
                        </Text>
                      </Box>
                      <Box flexDirection="column" flexGrow={1}>
                        <Text
                          color={selected ? theme.ui.focus : theme.text.primary}
                        >
                          {item.label}
                        </Text>
                        {item.sublabel && (
                          <Text color={theme.text.secondary}>
                            {item.sublabel}
                          </Text>
                        )}
                      </Box>
                    </Box>
                  );
                })}
            </Box>
          );
        })}
    </Box>
  );
}
