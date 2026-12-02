/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - 作成ウィザードのステップ 2。サブエージェントを Qwen Code（LLM）で生成するか、手動で作成するかを選ぶ。
// - 選んだ方法は state.generationMethod に入り、以降のステップ構成（../utils.ts の getStepKind()）が変わる。
//   'qwen' なら DescriptionInput（説明から LLM 生成）、'manual' なら名前/プロンプト/説明を順に手入力する。

import { Box } from 'ink';
import { RadioButtonSelect } from '../../shared/RadioButtonSelect.js';
import type { WizardStepProps } from '../types.js';
import { t } from '../../../../i18n/index.js';

interface GenerationOption {
  label: string;
  value: 'qwen' | 'manual';
}

// 【補足】label を `get label()`（ゲッター）にしているのは、t() による翻訳をモジュール読み込み時ではなく
// 参照時に評価し、言語設定の変更を反映するため【推測】。
const generationOptions: GenerationOption[] = [
  {
    get label() {
      return t('Generate with Qwen Code (Recommended)');
    },
    value: 'qwen',
  },
  {
    get label() {
      return t('Manual Creation');
    },
    value: 'manual',
  },
];

/**
 * Step 2: Generation method selection.
 * （ステップ 2: 生成方法の選択。）
 * 【補足】`onPrevious: _onPrevious` は分割代入時の別名付けで、先頭の `_` は「未使用」を示す慣習。
 */
export function GenerationMethodSelector({
  state,
  dispatch,
  onNext,
  onPrevious: _onPrevious,
}: WizardStepProps) {
  // 【補足】`as 'qwen' | 'manual'` は型アサーション（Java のキャストに近いが実行時チェックはない）。
  const handleSelect = (selectedValue: string) => {
    const method = selectedValue as 'qwen' | 'manual';
    dispatch({ type: 'SET_GENERATION_METHOD', method });
    onNext();
  };

  return (
    <Box flexDirection="column">
      <RadioButtonSelect
        items={generationOptions.map((option) => ({
          key: option.value,
          label: option.label,
          value: option.value,
        }))}
        initialIndex={generationOptions.findIndex(
          (opt) => opt.value === state.generationMethod,
        )}
        onSelect={handleSelect}
        isFocused={true}
      />
    </Box>
  );
}
