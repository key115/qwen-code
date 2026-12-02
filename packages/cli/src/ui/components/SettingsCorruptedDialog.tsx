/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useState } from 'react';
import { Box, Text } from 'ink';
import { useKeypress } from '../hooks/useKeypress.js';
import { theme } from '../semantic-colors.js';
import { t } from '../../i18n/index.js';

// 【補足】このファイルの役割: ワークスペースの設定ファイル（.qwen/settings.json）が不正な JSON で
// 読み込めなかったときに（ユーザー設定など他スコープの破損はこのダイアログの対象外で、読み込み時にエラーになる）
// 起動時に表示する警告ダイアログ。選択肢は 2 つ:
//   - 「終了して破損ファイルを復元」(onExit)
//   - 「復旧した設定 / 空の設定で続行」(onContinue)
// packages/cli/src/ui/App.tsx から描画され、onExit では破損ファイルのコピー（corruptedPath）を
// 元のパスへ書き戻してからプロセスを終了する。破損の検出とコピー作成は
// packages/cli/src/config/settings.ts（LoadedSettings の corruptedPath / wasRecovered）で行われる。

// 【補足】選択肢のインデックス。上キーで「終了」、下キーで「続行」を選ぶだけの 2 択なので定数で表す。
const EXIT_INDEX = 0;
const CONTINUE_INDEX = 1;

// 【補足】corruptedPath: 退避された破損ファイルのパス（ユーザーへの参考表示用）。
// wasRecovered: 破損ファイルから一部の設定を復旧できたか（続行ボタンの文言が変わる）。
interface SettingsCorruptedDialogProps {
  corruptedPath: string;
  wasRecovered: boolean;
  onExit: () => void;
  onContinue: () => void;
}

export const SettingsCorruptedDialog: React.FC<
  SettingsCorruptedDialogProps
> = ({ corruptedPath, wasRecovered, onExit, onContinue }) => {
  const [selectedIndex, setSelectedIndex] = useState(EXIT_INDEX);

  // 【補足】キー操作: Esc は「続行」、Ctrl+C は「終了」の即時ショートカット。
  // ↑/↓ で選択を移動し、Enter で現在の選択を確定する。初期選択は安全側の「終了」。
  useKeypress(
    (key) => {
      if (key.name === 'escape') {
        onContinue();
        return;
      }
      if (key.ctrl && key.name === 'c') {
        onExit();
        return;
      }
      if (key.name === 'up') {
        setSelectedIndex(EXIT_INDEX);
      }
      if (key.name === 'down') {
        setSelectedIndex(CONTINUE_INDEX);
      }
      if (key.name === 'return') {
        if (selectedIndex === EXIT_INDEX) {
          onExit();
        } else {
          onContinue();
        }
      }
    },
    { isActive: true },
  );

  const continueLabel = wasRecovered
    ? t('Continue with recovered settings (esc)')
    : t('Continue with empty settings (esc)');

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={theme.status.error}
      padding={1}
      width="100%"
      marginLeft={1}
    >
      <Box marginBottom={1} flexDirection="column">
        <Text>
          <Text color={theme.status.error}>{'> '}</Text>
          <Text bold color={theme.status.error}>
            {t('Settings file corrupted')}
          </Text>
        </Text>
        <Text color={theme.text.secondary}>
          {t(
            'Your settings file had invalid JSON. A copy of the corrupted file has been saved for reference.',
          )}
        </Text>
        <Text color={theme.text.secondary}>{corruptedPath}</Text>
      </Box>
      <Box flexDirection="column">
        <Box>
          <Text>
            {selectedIndex === EXIT_INDEX ? (
              <Text color={theme.status.success}>{'> '}</Text>
            ) : (
              '  '
            )}
          </Text>
          <Text
            color={
              selectedIndex === EXIT_INDEX
                ? theme.status.success
                : theme.text.primary
            }
          >
            {t('Exit and restore corrupted file')}
          </Text>
        </Box>
        <Box>
          <Text>
            {selectedIndex === CONTINUE_INDEX ? (
              <Text color={theme.status.success}>{'> '}</Text>
            ) : (
              '  '
            )}
          </Text>
          <Text
            color={
              selectedIndex === CONTINUE_INDEX
                ? theme.status.success
                : theme.text.primary
            }
          >
            {continueLabel}
          </Text>
        </Box>
      </Box>
    </Box>
  );
};
