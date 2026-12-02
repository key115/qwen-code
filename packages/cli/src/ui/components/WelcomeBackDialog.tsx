/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { Box, Text } from 'ink';
import { Colors } from '../colors.js';
import { type ProjectSummaryInfo } from '@qwen-code/qwen-code-core';
import {
  RadioButtonSelect,
  type RadioSelectItem,
} from './shared/RadioButtonSelect.js';
import { useKeypress } from '../hooks/useKeypress.js';
import { t } from '../../i18n/index.js';

// 【補足】このファイルの役割: 起動時、カレントディレクトリに前回の会話の要約
// （.qwen/PROJECT_SUMMARY.md。/summary コマンドなどで生成）がある場合に表示される「おかえりなさい」ダイアログ。
// 前回の全体目標・計画の進捗・未完了タスクを見せ、「新しいセッションを始める / 前回の会話を続ける」を選ばせる。
// - 描画: packages/cli/src/ui/components/DialogManager.tsx（uiState.showWelcomeBackDialog かつ hasHistory のとき）。
// - 状態と選択時の処理: packages/cli/src/ui/hooks/useWelcomeBack.ts。'continue' を選ぶと入力欄に
//   「@.qwen/PROJECT_SUMMARY.md, Based on our previous conversation, ...」が事前入力され、要約ファイルを
//   コンテキストとして会話を再開できる。'restart' は要約の指紋（fingerprint）を保存し、同じ要約では再表示しない。
// - 要約の読み込みと解析: packages/core/src/utils/projectSummary.ts の getProjectSummaryInfo()。

// 【補足】props: welcomeBackInfo = 要約から抽出した情報、onSelect = 選択結果の通知、onClose = Esc で閉じる。
interface WelcomeBackDialogProps {
  welcomeBackInfo: ProjectSummaryInfo;
  onSelect: (choice: 'restart' | 'continue') => void;
  onClose: () => void;
}

export function WelcomeBackDialog({
  welcomeBackInfo,
  onSelect,
  onClose,
}: WelcomeBackDialogProps) {
  useKeypress(
    (key) => {
      if (key.name === 'escape') {
        onClose();
      }
    },
    { isActive: true },
  );

  // 【補足】RadioSelectItem<T> はジェネリクス型で、各選択肢の value の型を 'restart' | 'continue' に限定する。
  const options: Array<RadioSelectItem<'restart' | 'continue'>> = [
    {
      key: 'restart',
      label: t('Start new chat session'),
      value: 'restart',
    },
    {
      key: 'continue',
      label: t('Continue previous conversation'),
      value: 'continue',
    },
  ];

  // Extract data from welcomeBackInfo
  // welcomeBackInfo から表示用のデータを取り出す。
  // 【補足】分割代入のデフォルト値（`= 0`、`= []`）は、プロパティが undefined の場合にだけ使われる。
  const {
    timeAgo,
    goalContent,
    totalTasks = 0,
    doneCount = 0,
    inProgressCount = 0,
    pendingTasks = [],
  } = welcomeBackInfo;

  // 【補足】JSX 内の既存コメントの訳: Overall Goal Section = 全体目標のセクション、
  // Current Plan Section = 現在の計画と進捗のセクション、Action Selection = 次の行動の選択。
  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={Colors.AccentBlue}
      padding={1}
      width="100%"
      marginLeft={1}
    >
      <Box flexDirection="column" marginBottom={1}>
        <Text color={Colors.AccentBlue} bold>
          {t('Welcome back! (Last updated: {{timeAgo}})', {
            timeAgo: timeAgo || '',
          })}
        </Text>
      </Box>

      {/* Overall Goal Section */}
      {goalContent && (
        <Box flexDirection="column" marginBottom={1}>
          <Text color={Colors.Foreground} bold>
            {t('Overall Goal:')}
          </Text>
          <Box marginTop={1} paddingLeft={2}>
            <Text color={Colors.Gray}>{goalContent}</Text>
          </Box>
        </Box>
      )}

      {/* Current Plan Section */}
      {totalTasks > 0 && (
        <Box flexDirection="column" marginBottom={1}>
          <Text color={Colors.Foreground} bold>
            {t('Current Plan:')}
          </Text>
          <Box marginTop={1} paddingLeft={2}>
            <Text color={Colors.Gray}>
              {t('Progress: {{done}}/{{total}} tasks completed', {
                done: String(doneCount),
                total: String(totalTasks),
              })}
              {inProgressCount > 0 &&
                t(', {{inProgress}} in progress', {
                  inProgress: String(inProgressCount),
                })}
            </Text>
          </Box>

          {pendingTasks.length > 0 && (
            <Box flexDirection="column" marginTop={1} paddingLeft={2}>
              <Text color={Colors.Foreground} bold>
                {t('Pending Tasks:')}
              </Text>
              {pendingTasks.map((task: string, index: number) => (
                <Text key={index} color={Colors.Gray}>
                  • {task}
                </Text>
              ))}
            </Box>
          )}
        </Box>
      )}

      {/* Action Selection */}
      <Box flexDirection="column" marginTop={1}>
        <Text bold>{t('What would you like to do?')}</Text>
        <Text>{t('Choose how to proceed with your session:')}</Text>
      </Box>

      <Box marginTop={1}>
        <RadioButtonSelect items={options} onSelect={onSelect} isFocused />
      </Box>
    </Box>
  );
}
