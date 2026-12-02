/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import { Text } from 'ink';
import { theme } from '../semantic-colors.js';
import { prepareSuggestionLabel } from '../utils/suggestions.js';

// 【補足】このファイルの役割: 補完候補（サジェスト）のラベルを、ユーザー入力に一致した部分だけ
// 反転色（背景色と文字色を入れ替え）で強調表示するコンポーネント。
// 呼び出し元: packages/cli/src/ui/components/SuggestionsDisplay.tsx。
// ラベルを「一致前 / 一致部分 / 一致後」に分割するロジックは ../utils/suggestions.js の
// prepareSuggestionLabel() にあり、このファイルは描画のみを担う。
// 下の export は別名での再エクスポート（re-export）。既存の呼び出し側が MAX_WIDTH という名前で
// 参照できるよう互換性を保つためと思われる【推測】。
export { MAX_SUGGESTION_LABEL_WIDTH as MAX_WIDTH } from '../utils/suggestions.js';

// 【補足】matchedIndex はラベル内で入力に一致した開始位置（省略可）。isExpanded は長いラベルを
// 省略せずに全文表示するかどうか。
export interface PrepareLabelProps {
  label: string;
  matchedIndex?: number;
  userInput: string;
  textColor: string;
  isExpanded?: boolean;
}

const _PrepareLabel: React.FC<PrepareLabelProps> = ({
  label,
  matchedIndex,
  userInput,
  textColor,
  isExpanded = false,
}) => {
  const { before, match, after } = prepareSuggestionLabel(
    label,
    matchedIndex,
    userInput,
    isExpanded,
  );

  // 【補足】一致部分は空白で分割して（split の正規表現にキャプチャグループ `(\s+)` があるため
  // 空白自体も配列要素として残る）要素ごとに反転色の Text にする。
  return (
    <Text color={textColor} wrap="wrap">
      {before}
      {match
        ? match.split(/(\s+)/).map((part, index) => (
            <Text
              key={`match-${index}`}
              color={theme.background.primary}
              backgroundColor={theme.text.primary}
            >
              {part}
            </Text>
          ))
        : null}
      {after}
    </Text>
  );
};

// 【補足】React.memo で包み、props が変わらない限り再レンダリングしない（候補一覧は頻繁に再描画されるため）。
export const PrepareLabel = React.memo(_PrepareLabel);
