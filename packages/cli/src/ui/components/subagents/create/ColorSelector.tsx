/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - サブエージェントの表示色を選ぶステップ（作成ウィザードの COLOR ステップ）。
//   create/AgentCreationWizard.tsx と manage/AgentsManagerDialog.tsx（色の編集ステップ）から使われる。
// - 選択肢は ../constants.ts の COLOR_OPTIONS。ハイライト中の色でエージェント名をプレビュー表示する。
// - 注意点: onSelect に渡すのは 16 進値ではなく色の「名前」（例: 'Blue'）。保存後の表示時には
//   ../utils.ts の getColorForDisplay() が名前から 16 進値に変換する。

import { useState, useEffect } from 'react';
import { Box, Text } from 'ink';
import { RadioButtonSelect } from '../../shared/RadioButtonSelect.js';
import { type ColorOption } from '../types.js';
import { theme } from '../../../semantic-colors.js';
import { COLOR_OPTIONS } from '../constants.js';

const colorOptions: ColorOption[] = COLOR_OPTIONS;

interface ColorSelectorProps {
  color?: string;
  agentName?: string;
  onSelect: (color: string) => void;
}

/**
 * Color selection with preview.
 * （プレビュー付きの色選択。）
 * 【補足】`color = 'auto'` のような引数の既定値は、props が undefined のときに使われる。
 */
export function ColorSelector({
  color = 'auto',
  agentName = 'Agent',
  onSelect,
}: ColorSelectorProps) {
  const [selectedColor, setSelectedColor] = useState<string>(color);

  // Update selected color when color prop changes
  // props の color が変わったら、選択中の色も更新する。
  useEffect(() => {
    setSelectedColor(color);
  }, [color]);

  // 【補足】RadioButtonSelect の値は option.id（例: 'blue'）。確定時は id から名前に変換して親に返し、
  // ハイライト（カーソル移動）時は名前をローカル状態に入れてプレビューだけ更新する。
  const handleSelect = (selectedValue: string) => {
    const colorOption = colorOptions.find(
      (option) => option.id === selectedValue,
    );
    if (colorOption) {
      onSelect(colorOption.name);
    }
  };

  const handleHighlight = (selectedValue: string) => {
    const colorOption = colorOptions.find(
      (option) => option.id === selectedValue,
    );
    if (colorOption) {
      setSelectedColor(colorOption.name);
    }
  };

  // 【補足】名前で一致する選択肢を探し、見つからなければ先頭（Automatic Color）にフォールバックする。
  // 初期値 'auto' は名前 'Automatic Color' と一致しないため、初回は先頭が選ばれる。
  const currentColor =
    colorOptions.find((option) => option.name === selectedColor) ||
    colorOptions[0];

  return (
    <Box flexDirection="column" gap={1}>
      <Box flexDirection="column">
        <RadioButtonSelect
          items={colorOptions.map((option) => ({
            key: option.id,
            label: option.name,
            value: option.id,
          }))}
          initialIndex={colorOptions.findIndex(
            (opt) => opt.id === currentColor.id,
          )}
          onSelect={handleSelect}
          onHighlight={handleHighlight}
          isFocused={true}
        />
      </Box>

      <Box flexDirection="row">
        <Text color={theme.text.secondary}>Preview:</Text>
        <Box marginLeft={2}>
          <Text color={currentColor.value}>{` ${agentName} `}</Text>
        </Box>
      </Box>
    </Box>
  );
}
