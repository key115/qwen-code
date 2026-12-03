/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Box, Text } from 'ink';
import type { LoadableSettingScope } from '../../../config/settings.js';
import { getScopeItems } from '../../../utils/dialogScopeUtils.js';
import { RadioButtonSelect } from './RadioButtonSelect.js';

// 【補足】このファイルの役割: 設定変更をどの設定ファイルに保存するか（適用範囲 = scope）を選ばせる部品。
// 選択肢は getScopeItems() が返す「User（ユーザー全体の ~/.qwen/settings.json）」と
// 「Project（現在のプロジェクトの .qwen/settings.json）」の 2 つ。
// 例: ../ThemeDialog.tsx でテーマ変更の保存先を選ぶときに使われる。
// フォーカス中は見出しの前に「> 」を付け、番号キーでの選択も有効にする。

interface ScopeSelectorProps {
  /** Callback function when a scope is selected */
  // 適用範囲を選択したときのコールバック。
  onSelect: (scope: LoadableSettingScope) => void;
  /** Callback function when a scope is highlighted */
  // 適用範囲が強調表示されたときのコールバック。
  onHighlight: (scope: LoadableSettingScope) => void;
  /** Whether the component is focused */
  // コンポーネントにフォーカスがあるか。
  isFocused: boolean;
  /** The initial scope to select */
  // 最初に選択する適用範囲。
  initialScope: LoadableSettingScope;
}

export function ScopeSelector({
  onSelect,
  onHighlight,
  isFocused,
  initialScope,
}: ScopeSelectorProps): React.JSX.Element {
  const scopeItems = getScopeItems().map((item) => ({
    ...item,
    key: item.value,
  }));

  // 【補足】findIndex は見つからないと -1 を返すため、その場合は先頭（0）を初期選択にする。
  const initialIndex = scopeItems.findIndex(
    (item) => item.value === initialScope,
  );
  const safeInitialIndex = initialIndex >= 0 ? initialIndex : 0;

  return (
    <Box flexDirection="column">
      <Text bold={isFocused} wrap="truncate">
        {isFocused ? '> ' : '  '}Apply To
      </Text>
      <RadioButtonSelect
        items={scopeItems}
        initialIndex={safeInitialIndex}
        onSelect={onSelect}
        onHighlight={onHighlight}
        isFocused={isFocused}
        showNumbers={isFocused}
      />
    </Box>
  );
}
