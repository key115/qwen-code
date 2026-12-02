/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { ToolConfirmationOutcome } from '@qwen-code/qwen-code-core/tools/tools.js';
import { Box, Text } from 'ink';
import type React from 'react';
import { theme } from '../semantic-colors.js';
import type { RadioSelectItem } from './shared/RadioButtonSelect.js';
import { RadioButtonSelect } from './shared/RadioButtonSelect.js';
import { MaxSizedBox } from './shared/MaxSizedBox.js';
import { useKeypress } from '../hooks/useKeypress.js';
import { t } from '../../i18n/index.js';
import { clampDialogHeight } from '../utils/layoutUtils.js';

// 【補足】このファイルの役割: カスタムスラッシュコマンド（.toml 等で定義し、プロンプト内に
// `!{...}` でシェル実行を埋め込めるもの）がシェルコマンドを実行する前に、
// ユーザーの承認を求める確認ダイアログ。
// 要求は packages/cli/src/ui/hooks/slashCommandProcessor.ts の shellConfirmationRequest state で作られ、
// packages/cli/src/ui/components/DialogManager.tsx がこのダイアログを描画する。
// 選択結果（ToolConfirmationOutcome）と承認されたコマンド一覧を onConfirm で呼び出し元へ返す。
// 端末の高さが足りないときは、コマンド一覧の縮小表示 → 非表示 → 承認選択肢自体の非表示、
// と段階的にレイアウトを縮める。

// Border, title, subtitle, question, and option rows that must remain visible.
// 枠線・タイトル・サブタイトル・質問文・選択肢の行は、必ず表示されなければならない（その合計行数）。
const SHELL_CONFIRMATION_FIXED_ROWS = 9;
// 【補足】コマンド一覧を隠した状態でも承認選択肢を出すのに必要な最低の高さ。
// これ未満では、内容を確認できないまま承認させないよう「No」だけを残す。
const MIN_HEIGHT_WITH_HIDDEN_COMMAND_OPTIONS = 8;

// 【補足】commands: 実行予定のシェルコマンド一覧。onConfirm: 結果のコールバック。
// approvedCommands は承認時のみ渡される（`?` はオプショナル引数）。
export interface ShellConfirmationRequest {
  commands: string[];
  onConfirm: (
    outcome: ToolConfirmationOutcome,
    approvedCommands?: string[],
  ) => void;
}

export interface ShellConfirmationDialogProps {
  request: ShellConfirmationRequest;
  availableTerminalHeight?: number;
  contentWidth?: number;
}

export const ShellConfirmationDialog: React.FC<
  ShellConfirmationDialogProps
> = ({ request, availableTerminalHeight, contentWidth = 80 }) => {
  const { commands, onConfirm } = request;
  // 【補足】高さ計算の流れ:
  // 1. constrainedHeight: 利用可能な高さ（未指定なら undefined = 高さ制限なし）
  // 2. commandPreviewHeight: 固定行を引いた残りをコマンド一覧に割り当てる。
  //    残りが 2 行未満なら 0（一覧を表示しない）。
  // 3. commandsHidden: 一覧を表示できない状態
  // 4. commandApprovalUnavailable: 一覧非表示かつ高さが極端に小さい → 承認系の選択肢を隠す
  // 5. compactHiddenCommandsLayout: 一覧非表示かつ固定行も収まらない → 説明文と質問文を省く
  // ネストした三項演算子 `a ? b : c ? d : e` は if / else if / else と同じ意味。
  const constrainedHeight = clampDialogHeight(availableTerminalHeight);
  const commandPreviewHeight =
    constrainedHeight === undefined
      ? undefined
      : constrainedHeight >= SHELL_CONFIRMATION_FIXED_ROWS + 2
        ? Math.max(2, constrainedHeight - SHELL_CONFIRMATION_FIXED_ROWS)
        : 0;
  const commandsHidden =
    constrainedHeight !== undefined &&
    commandPreviewHeight === 0 &&
    commands.length > 0;
  const commandApprovalUnavailable =
    commandsHidden &&
    constrainedHeight !== undefined &&
    constrainedHeight < MIN_HEIGHT_WITH_HIDDEN_COMMAND_OPTIONS;
  const compactHiddenCommandsLayout =
    commandsHidden && constrainedHeight <= SHELL_CONFIRMATION_FIXED_ROWS;

  useKeypress(
    (key) => {
      if (key.name === 'escape') {
        onConfirm(ToolConfirmationOutcome.Cancel);
      }
    },
    { isActive: true },
  );

  const handleSelect = (item: ToolConfirmationOutcome) => {
    if (item === ToolConfirmationOutcome.Cancel) {
      onConfirm(item);
    } else {
      // For both ProceedOnce and ProceedAlways, we approve all the
      // commands that were requested.
      // 「今回のみ許可」でも「常に許可」でも、要求されたコマンドすべてを承認する。
      // 【補足】承認されたコマンドは slashCommandProcessor.ts でその実行限りの許可（one-time grant）
      // として渡される。
      // 【注意: 実装との差異】コメントは「ProceedAlways」と書くが、このダイアログが返すのは
      // ProceedAlwaysProject / ProceedAlwaysUser。slashCommandProcessor.ts がセッション許可リストへ
      // 追加するのは outcome === ProceedAlways の場合だけなので、現状「常に許可」を選んでも
      // 実質「今回のみ」と同じ扱いになる（2026-12 時点のコードで確認）。
      onConfirm(item, commands);
    }
  };

  const options: Array<RadioSelectItem<ToolConfirmationOutcome>> = [
    {
      label: t('Yes, allow once'),
      value: ToolConfirmationOutcome.ProceedOnce,
      key: 'Yes, allow once',
    },
    {
      label: t('Always allow in this project'),
      value: ToolConfirmationOutcome.ProceedAlwaysProject,
      key: 'Always allow in this project',
    },
    {
      label: t('Always allow for this user'),
      value: ToolConfirmationOutcome.ProceedAlwaysUser,
      key: 'Always allow for this user',
    },
    {
      label: t('No (esc)'),
      value: ToolConfirmationOutcome.Cancel,
      key: 'No (esc)',
    },
  ];
  // 【補足】コマンドを確認できないほど画面が狭い場合は「No」だけを表示する（安全側に倒す）。
  const visibleOptions = commandApprovalUnavailable
    ? options.filter(
        (option) => option.value === ToolConfirmationOutcome.Cancel,
      )
    : options;

  // 【補足】コマンド一覧部分は 3 通りで描画される:
  // - 高さ制限なし: 枠付きで全コマンドを表示
  // - 制限あり・余裕あり: MaxSizedBox で高さを切り詰めて表示（overflowDirection="top" で上側を省略）
  // - 制限あり・余裕なし: 「N 件のコマンドが非表示。端末を広げて確認を」という警告のみ
  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={theme.status.warning}
      paddingX={1}
      paddingY={constrainedHeight === undefined ? 1 : 0}
      width="100%"
      marginLeft={1}
      height={constrainedHeight}
      overflow="hidden"
    >
      <Text bold color={theme.text.primary} wrap="truncate">
        {t('Shell Command Execution')}
      </Text>
      {!compactHiddenCommandsLayout && (
        <Text color={theme.text.primary} wrap="truncate">
          {t('A custom command wants to run the following shell commands:')}
        </Text>
      )}
      {constrainedHeight === undefined ? (
        <Box
          flexDirection="column"
          marginTop={1}
          marginBottom={1}
          flexShrink={1}
        >
          <Box
            flexDirection="column"
            borderStyle="round"
            borderColor={theme.border.default}
            paddingX={1}
          >
            {commands.map((cmd) => (
              <Text key={cmd} color={theme.text.link}>
                {cmd}
              </Text>
            ))}
          </Box>
        </Box>
      ) : commandPreviewHeight !== undefined && commandPreviewHeight > 0 ? (
        <Box flexDirection="column" flexShrink={1}>
          <MaxSizedBox
            maxHeight={commandPreviewHeight}
            maxWidth={Math.max(1, contentWidth - 8)}
            overflowDirection="top"
          >
            {commands.map((cmd) => (
              <Box key={cmd}>
                <Text color={theme.text.link}>{cmd}</Text>
              </Box>
            ))}
          </MaxSizedBox>
        </Box>
      ) : commandsHidden ? (
        <Text color={theme.status.warning} wrap="truncate">
          {commands.length}{' '}
          {t('shell commands hidden - resize terminal to review')}
        </Text>
      ) : null}

      {!compactHiddenCommandsLayout && (
        <Box
          marginBottom={constrainedHeight === undefined ? 1 : 0}
          flexShrink={0}
        >
          <Text color={theme.text.primary}>{t('Do you want to proceed?')}</Text>
        </Box>
      )}

      <Box flexShrink={0}>
        <RadioButtonSelect
          items={visibleOptions}
          onSelect={handleSelect}
          isFocused
        />
      </Box>
    </Box>
  );
};
