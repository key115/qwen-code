/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: モデルが応答を生成している間に入力欄の上に出る「処理中」表示。
// 例:「⠋ Thinking… (esc to cancel, 12s)  Reticulating splines…」
// - スピナー（ModelRespondingSpinner）＋ 現在の状態文言（primaryText）＋「Esc で中断・経過時間」＋
//   遊び心のある一言（wittyPhrase）を並べる。
// - ストリーミング状態（StreamingState: Idle / Responding / WaitingForConfirmation）は
//   contexts/StreamingContext から取得する。Idle かつ表示文言も無ければ何も描画しない。
// 呼び出し元は components/StatusRow.tsx。inline=true は 1 行に収める表示、false は端末幅に応じて
// 横並び / 縦積みを切り替える表示。
import type React from 'react';
import { Box, Text } from 'ink';
import { theme } from '../semantic-colors.js';
import { useStreamingContext } from '../contexts/StreamingContext.js';
import { StreamingState } from '../types.js';
import { ModelRespondingSpinner } from './ModelRespondingSpinner.js';
import { formatDuration } from '../utils/formatters.js';
import { useTerminalSize } from '../hooks/useTerminalSize.js';
import { isNarrowWidth } from '../utils/isNarrowWidth.js';
import {
  isModelProgressLabel,
  getModelProgressLabel,
} from '../utils/modelProgress.js';
import { useI18nService } from '../i18n/index.js';

interface LoadingIndicatorProps {
  currentLoadingPhrase?: string;
  wittyPhrase?: string;
  showWit?: boolean;
  showTips?: boolean;
  errorVerbosity?: 'low' | 'full';
  elapsedTime: number;
  inline?: boolean;
  rightContent?: React.ReactNode;
  showCancelAndTimer?: boolean;
  forceRealStatusOnly?: boolean;
  spinnerIcon?: string;
  isHookActive?: boolean;
  forceSpinner?: boolean;
}

export const LoadingIndicator: React.FC<LoadingIndicatorProps> = ({
  currentLoadingPhrase,
  wittyPhrase,
  showWit = false,
  elapsedTime,
  inline = false,
  rightContent,
  showCancelAndTimer = true,
  forceRealStatusOnly = false,
  spinnerIcon,
  isHookActive = false,
  forceSpinner = false,
}) => {
  const i18n = useI18nService();
  const streamingState = useStreamingContext();
  const { columns: terminalWidth } = useTerminalSize();
  const isNarrow = isNarrowWidth(terminalWidth);

  if (streamingState === StreamingState.Idle && !currentLoadingPhrase) {
    return null;
  }

  // 【補足】表示文言は、呼び出し側から渡された文言（フックの statusMessage など）を優先し、
  // 無ければ応答中のときだけ既定の「モデル処理中」ラベルを使う。`||` は左辺が空文字列でも右辺を使う。
  const primaryText =
    currentLoadingPhrase ||
    (streamingState === StreamingState.Responding
      ? getModelProgressLabel(null, i18n.get)
      : undefined);

  // 【補足】「(esc to cancel, 1m 5s)」のような中断案内と経過時間。60 秒未満は「12s」、以上は formatDuration で整形。
  const cancelAndTimerContent =
    showCancelAndTimer && streamingState === StreamingState.Responding
      ? i18n.get('status.loading.cancelAndTimer', {
          duration:
            elapsedTime < 60
              ? `${elapsedTime}s`
              : formatDuration(elapsedTime * 1000),
        })
      : null;

  // 【補足】一言フレーズは、設定で有効（showWit）かつ表示文言が既定の「モデル処理中」ラベルのときだけ出す。
  // ツール実行中などの具体的な状態表示を一言フレーズで紛らわしくしないため。
  const wittyPhraseNode =
    !forceRealStatusOnly &&
    showWit &&
    wittyPhrase &&
    isModelProgressLabel(primaryText, i18n.get) ? (
      <Box marginLeft={1}>
        <Text color={theme.text.secondary} dimColor italic>
          {wittyPhrase}
        </Text>
      </Box>
    ) : null;

  if (inline) {
    // Force a single-line row. Without overflow="hidden" + flexWrap="nowrap",
    // very long primaryText (e.g. a hook's long custom statusMessage) can
    // cause Ink's `truncate-end` to fail and silently wrap, pushing a phantom
    // multi-line block above the input box.
    // 行は必ず1行に収める。
    // はみ出しを隠して折り返しを無効にしないと、フックが長い statusMessage を返すなどして primaryText が長い場合に、Ink の truncate-end が効かず、入力欄の上に余分な行ができてしまう。
    return (
      <Box flexDirection="row" flexWrap="nowrap" overflow="hidden">
        <Box marginRight={1} flexShrink={0}>
          <ModelRespondingSpinner
            nonRespondingDisplay={
              spinnerIcon ??
              (streamingState === StreamingState.WaitingForConfirmation
                ? '⠏'
                : '')
            }
            isHookActive={isHookActive}
            forceSpinner={forceSpinner}
          />
        </Box>
        {primaryText && (
          <Box flexShrink={1} overflow="hidden">
            <Text color={theme.text.primary} italic wrap="truncate-end">
              {primaryText}
            </Text>
          </Box>
        )}
        {cancelAndTimerContent && (
          <>
            <Box flexShrink={0} width={1} />
            <Box flexShrink={0}>
              <Text color={theme.text.secondary}>{cancelAndTimerContent}</Text>
            </Box>
          </>
        )}
        {wittyPhraseNode}
      </Box>
    );
  }

  // 【補足】通常表示。JSX 内のコメント「Main loading line」は読み込み中の主な表示行、「Spacer」は
  // 右側コンテンツ（rightContent）を右端へ寄せるための伸縮する余白。
  // 端末幅が狭い（isNarrow）場合は、経過時間・一言・右側コンテンツを下の行へ移して縦に積む。
  // 確認待ち（WaitingForConfirmation）のときはスピナーを止め、固定の記号「⠏」を表示する。
  return (
    <Box paddingLeft={0} flexDirection="column">
      {/* Main loading line */}
      <Box
        width="100%"
        flexDirection={isNarrow ? 'column' : 'row'}
        alignItems={isNarrow ? 'flex-start' : 'center'}
      >
        <Box>
          <Box marginRight={1}>
            <ModelRespondingSpinner
              nonRespondingDisplay={
                spinnerIcon ??
                (streamingState === StreamingState.WaitingForConfirmation
                  ? '⠏'
                  : '')
              }
              isHookActive={isHookActive}
              forceSpinner={forceSpinner}
            />
          </Box>
          {primaryText && (
            <Box flexShrink={1}>
              <Text color={theme.text.primary} italic wrap="truncate-end">
                {primaryText}
              </Text>
            </Box>
          )}
          {!isNarrow && cancelAndTimerContent && (
            <>
              <Box flexShrink={0} width={1} />
              <Text color={theme.text.secondary}>{cancelAndTimerContent}</Text>
            </>
          )}
          {!isNarrow && wittyPhraseNode}
        </Box>
        {!isNarrow && <Box flexGrow={1}>{/* Spacer */}</Box>}
        {!isNarrow && rightContent && <Box>{rightContent}</Box>}
      </Box>
      {isNarrow && cancelAndTimerContent && (
        <Box>
          <Text color={theme.text.secondary}>{cancelAndTimerContent}</Text>
        </Box>
      )}
      {isNarrow && wittyPhraseNode}
      {isNarrow && rightContent && <Box>{rightContent}</Box>}
    </Box>
  );
};
