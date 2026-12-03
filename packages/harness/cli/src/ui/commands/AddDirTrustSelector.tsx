/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /add-dir（作業ディレクトリ追加）で、まだ信頼されていない
// ディレクトリを追加しようとしたときに出す「どう信頼するか」の選択ダイアログ。
// addDirCommand.tsx から custom_dialog として表示され、選択結果は onSelect で呼び出し元に返る。
// 関連: components/permissions/TrustTab.tsx・AddWorkspaceDirectory.tsx も選択値の型を共有する。
import { Box, Text } from 'ink';
import type React from 'react';
import { theme } from '../semantic-colors.js';
import {
  RadioButtonSelect,
  type RadioSelectItem,
} from '../components/shared/RadioButtonSelect.js';
import { BaseTabDialog } from '../components/shared/BaseTabDialog.js';
import { SHORTCUT_HINTS } from '../constants/shortcuts.js';

// 【補足】文字列リテラルのユニオン型（Java の enum に近いが、実体は単なる文字列）。
// 'memory' = 今回のセッションだけ信頼（ディスクに保存しない）
// 'persist' = settings.local.json に保存して次回以降も信頼する
export type AddDirTrustChoice = 'memory' | 'persist';

interface AddDirTrustSelectorProps {
  directory: string;
  onSelect: (choice: AddDirTrustChoice) => void;
  onClose: () => void;
}

export const AddDirTrustSelector: React.FC<AddDirTrustSelectorProps> = ({
  directory,
  onSelect,
  onClose,
}) => {
  // 【補足】ラジオボタンの選択肢。value が onSelect に渡される値になる。
  const options: Array<RadioSelectItem<AddDirTrustChoice>> = [
    {
      label: 'Trust (this session only)',
      value: 'memory',
      key: 'memory',
      sublabel: 'Add to workspace context in memory only — not saved to disk.',
    },
    {
      label: 'Trust (remember across sessions)',
      value: 'persist',
      key: 'persist',
      sublabel:
        'Add to workspace context and save to settings.local.json so it is remembered across sessions.',
    },
  ];

  // 【補足】BaseTabDialog は共通のダイアログ枠。ここではタブを使わないため tabs は空配列、
  // onTabChange は何もしない関数を渡している。Esc 等で閉じると onClose が呼ばれる。
  return (
    <BaseTabDialog
      title="Add Directory"
      tabs={[]}
      activeKey=""
      onTabChange={() => {}}
      onClose={onClose}
      extraHints={[{ label: SHORTCUT_HINTS.SELECT, order: 30 }]}
    >
      <Box flexDirection="column">
        <Box flexDirection="column" marginBottom={1}>
          <Text bold color={theme.text.primary}>
            How do you want to trust this directory?
          </Text>
          <Text color={theme.text.secondary}>{directory}</Text>
        </Box>

        <RadioButtonSelect items={options} onSelect={onSelect} isFocused />
      </Box>
    </BaseTabDialog>
  );
};
