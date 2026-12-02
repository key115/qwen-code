/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { Box, Text } from 'ink';
import { type ReactNode } from 'react';
import { theme } from '../semantic-colors.js';
import { MarkdownDisplay } from '../utils/MarkdownDisplay.js';
import { RadioButtonSelect } from './shared/RadioButtonSelect.js';
import { t } from '../../i18n/index.js';
import { clampDialogHeight } from '../utils/layoutUtils.js';
import { useKeypress } from '../hooks/useKeypress.js';

// 【補足】このファイルの役割: 「この操作を許可しますか？ Yes / No」型の同意確認ダイアログ。
// prompt（文字列なら Markdown として描画、React 要素ならそのまま描画）と Yes/No の選択肢を表示し、
// 選ばれた真偽値を onConfirm に返す。dismissOnEscape=true なら Esc で No（false）扱いにする。
// 主な呼び出し元: components/DialogManager.tsx（汎用の確認要求 uiState.confirmationRequest と、
// 拡張機能の更新確認 confirmUpdateExtensionRequests）、
// components/extensions/ExtensionsManagerDialog.tsx。

type ConsentPromptProps = {
  // If a simple string is given, it will render using markdown by default.
  //
  // 日本語
  // 文字列だけを渡した場合は、既定で Markdown として描画する。
  prompt: ReactNode;
  onConfirm: (value: boolean) => void;
  dismissOnEscape?: boolean;
  terminalWidth: number;
  availableTerminalHeight?: number;
};

// Border, vertical padding, option margin, and two Yes/No option rows.
// 枠線・上下余白・選択肢の上マージン・Yes/No の 2 行が消費する行数（プロンプト本文に使えない行数）。
const CONSENT_PROMPT_CHROME_ROWS = 7;

export const ConsentPrompt = (props: ConsentPromptProps) => {
  const {
    prompt,
    onConfirm,
    dismissOnEscape = false,
    terminalWidth,
    availableTerminalHeight,
  } = props;
  useKeypress(
    (key) => {
      if (key.name === 'escape') onConfirm(false);
    },
    { isActive: dismissOnEscape },
  );
  // 【補足】高さ制限があるとき、本文に使える行数（availablePromptRows）を求める。
  // 2 行以下しか残らない文字列プロンプトは内容が大きく欠けるため、
  // 「切り詰められた: 端末を広げて確認して」という注記を 1 行出し、その分本文を 1 行減らす。
  const constrainedHeight = clampDialogHeight(availableTerminalHeight);
  const availablePromptRows =
    constrainedHeight === undefined
      ? undefined
      : Math.max(1, constrainedHeight - CONSENT_PROMPT_CHROME_ROWS);
  const showPromptTruncationNotice =
    typeof prompt === 'string' &&
    availablePromptRows !== undefined &&
    availablePromptRows <= 2;
  const promptHeight =
    availablePromptRows === undefined
      ? undefined
      : Math.max(1, availablePromptRows - (showPromptTruncationNotice ? 1 : 0));

  // 【補足】`{...(cond ? { a: x } : {})}` は条件付きで props を渡すスプレッド構文。
  // promptHeight が undefined のときは availableTerminalHeight 自体を渡さない（undefined を明示的に渡すのと区別するため）。
  return (
    <Box
      borderStyle="round"
      borderColor={theme.border.default}
      flexDirection="column"
      paddingY={1}
      paddingX={2}
      height={constrainedHeight}
      overflow="hidden"
    >
      <Box flexDirection="column" flexShrink={1} overflow="hidden">
        {typeof prompt === 'string' ? (
          <MarkdownDisplay
            isPending={true}
            text={prompt}
            contentWidth={terminalWidth}
            {...(promptHeight !== undefined
              ? { availableTerminalHeight: promptHeight }
              : {})}
          />
        ) : (
          prompt
        )}
      </Box>
      {showPromptTruncationNotice && (
        <Text color={theme.text.secondary} wrap="truncate">
          {t('Content truncated - resize terminal to review')}
        </Text>
      )}
      <Box marginTop={1} flexShrink={0}>
        <RadioButtonSelect
          items={[
            { label: 'Yes', value: true, key: 'Yes' },
            { label: 'No', value: false, key: 'No' },
          ]}
          onSelect={onConfirm}
        />
      </Box>
    </Box>
  );
};
