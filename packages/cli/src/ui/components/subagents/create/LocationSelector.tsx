/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - 作成ウィザードのステップ 1。サブエージェント定義ファイルの保存先を選ぶ。
//   プロジェクトレベル（`.qwen/agents/`、そのリポジトリでのみ有効）か、
//   ユーザーレベル（`~/.qwen/agents/`、全プロジェクトで有効）か。
// - 選んだ値は state.location（core の SubagentLevel）に入り、最終ステップ CreationSummary の保存処理で使われる。

import { Box } from 'ink';
import { RadioButtonSelect } from '../../shared/RadioButtonSelect.js';
import type { WizardStepProps } from '../types.js';
import { t } from '../../../../i18n/index.js';

interface LocationOption {
  label: string;
  value: 'project' | 'user';
}

const locationOptions: LocationOption[] = [
  {
    get label() {
      return t('Project Level (.qwen/agents/)');
    },
    value: 'project',
  },
  {
    get label() {
      return t('User Level (~/.qwen/agents/)');
    },
    value: 'user',
  },
];

/**
 * Step 1: Location selection for subagent storage.
 * （ステップ 1: サブエージェントの保存場所の選択。選択後すぐ次のステップへ進む。）
 */
export function LocationSelector({ state, dispatch, onNext }: WizardStepProps) {
  const handleSelect = (selectedValue: string) => {
    const location = selectedValue as 'project' | 'user';
    dispatch({ type: 'SET_LOCATION', location });
    onNext();
  };

  return (
    <Box flexDirection="column">
      <RadioButtonSelect
        items={locationOptions.map((option) => ({
          key: option.value,
          label: option.label,
          value: option.value,
        }))}
        initialIndex={locationOptions.findIndex(
          (opt) => opt.value === state.location,
        )}
        onSelect={handleSelect}
        isFocused={true}
      />
    </Box>
  );
}
