/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useRef } from 'react';
import { Box, Text } from 'ink';
import { theme } from '../semantic-colors.js';
import { useStreamingContext } from '../contexts/StreamingContext.js';
import { StreamingState } from '../types.js';
import { RespondingSpinner } from './RespondingSpinner.js';
import { WAITING_SPINNER_FRAME } from '../constants.js';
import { formatDuration, formatTokenCount } from '../utils/formatters.js';
import { useTerminalSize } from '../hooks/useTerminalSize.js';
import { useAnimationFrame } from '../hooks/useAnimationFrame.js';
import { isNarrowWidth } from '../utils/isNarrowWidth.js';
import { t } from '../../i18n/index.js';

// 【補足】このファイルの役割: LLM 応答待ち・ストリーミング中に入力欄の上に出る 1 行のステータス表示。
// スピナー、ローディングフレーズ、経過時間、出力トークン数の推定値（文字数 / 4）、任意で t/s（毎秒トークン数）、
// 「esc to cancel」ヒントを表示する。StreamingState が Idle のときは何も描画しない。
// 呼び出し元: packages/cli/src/ui/components/Composer.tsx と agent-view/AgentComposer.tsx。
// ストリーミング中の文字数は ref（streamingCharsRef）で受け取り、このコンポーネント内だけで
// アニメーション再描画することで、親（Composer）や InputPrompt の再描画とちらつきを防いでいる。

interface LoadingIndicatorProps {
  currentLoadingPhrase?: string;
  elapsedTime: number;
  showCancelHint?: boolean;
  rightContent?: React.ReactNode;
  candidatesTokens?: number;
  taskStartTokens?: number;
  taskStartStreamingChars?: number;
  /**
   * Live-updating character counter for the streaming response. When provided
   * together with `isStreaming`, the indicator animates a token estimate
   * (chars / 4) internally, so the animation never re-renders `Composer` or
   * the input prompt.
   *
   * 日本語
   * ストリーミング応答の文字数をリアルタイムに保持するカウンター。`isStreaming` と一緒に渡されると、
   * インジケーターが内部でトークン数の推定値（文字数 / 4）をアニメーション表示する。
   * そのためアニメーションによって `Composer` や入力プロンプトが再描画されることはない。
   * 【補足】React.RefObject は値が変わっても再描画を起こさない「箱」。親は .current を更新するだけでよい。
   */
  streamingCharsRef?: React.RefObject<number>;
  /** Whether to poll `streamingCharsRef` (true during Responding/WaitingForConfirmation). （`streamingCharsRef` をポーリングするかどうか。Responding / WaitingForConfirmation 中は true） */
  isStreaming?: boolean;
  /** Show live response speed next to the token counter. （トークン数の横に現在の応答速度を表示するか） */
  showResponseTokensPerSecond?: boolean;
  /**
   * True when receiving content (shows ↓ arrow), false when waiting for API
   * response (shows ↑ arrow).
   *
   * 日本語
   * コンテンツ受信中なら true（↓ 矢印を表示）、API の応答待ち（送信側）なら false（↑ 矢印を表示）。
   * @default true
   */
  isReceivingContent?: boolean;
}

export const LoadingIndicator: React.FC<LoadingIndicatorProps> = ({
  currentLoadingPhrase,
  elapsedTime,
  showCancelHint = true,
  rightContent,
  candidatesTokens,
  taskStartTokens = 0,
  taskStartStreamingChars = 0,
  streamingCharsRef,
  isStreaming,
  showResponseTokensPerSecond = false,
  isReceivingContent = true,
}) => {
  const streamingState = useStreamingContext();
  const { columns: terminalWidth } = useTerminalSize();
  const isNarrow = isNarrowWidth(terminalWidth);

  // Animate the streaming-chars counter locally so only this component
  // re-renders on each animation frame (100ms ≈ spinner cadence). Siblings
  // like InputPrompt / Footer stay static, which eliminates terminal flicker
  // during streaming output.
  //
  // 日本語
  // ストリーミング文字数のカウンターをこのコンポーネント内でアニメーションさせ、アニメーションの
  // フレームごと（100ms ≒ スピナーの更新間隔）に再描画されるのはこのコンポーネントだけにする。
  // InputPrompt / Footer などの兄弟コンポーネントは静止したままなので、ストリーミング出力中の
  // ターミナルのちらつき（flicker）が解消される。
  // 【補足】useAnimationFrame（hooks/useAnimationFrame.ts）は第 2 引数が null ならポーリングを止める。
  // ref が未指定でもフックの呼び出し順を変えられない（React のフック規則）ため、fallbackRef を渡している。
  const fallbackRef = useRef(0);
  const animatedChars = useAnimationFrame(
    streamingCharsRef ?? fallbackRef,
    streamingCharsRef && isStreaming ? 100 : null,
  );

  if (streamingState === StreamingState.Idle) {
    return null;
  }

  // The spinner row shows status only: phrase, timer, token estimate, and the
  // cancel affordance. Model reasoning lives in the collapsible thinking block
  // in history, not here.
  //
  // 日本語
  // スピナー行はステータスのみ（フレーズ、タイマー、トークン推定値、キャンセル案内）を表示する。
  // モデルの推論（reasoning / thinking）は履歴側の折りたたみ可能な thinking ブロックに出し、ここには出さない。
  const primaryText = currentLoadingPhrase;

  // 【補足】トークン数の計算:
  // 1. ストリーミング中の文字数を 4 で割って概算トークン数にする（厳密なトークナイザーは使わない）。
  // 2. API から確定した candidatesTokens と足し合わせて出力トークン総数とする。
  // 3. タイマー開始時点の値（taskStart*）を差し引き、今回のタスクで増えた分だけを t/s 計算に使う。

  const streamingTokens = streamingCharsRef ? Math.round(animatedChars / 4) : 0;
  const outputTokens = (candidatesTokens ?? 0) + streamingTokens;
  const taskStartStreamingTokens = streamingCharsRef
    ? Math.round(taskStartStreamingChars / 4)
    : 0;
  const outputTokensSinceTimerStart = Math.max(
    0,
    outputTokens - taskStartTokens - taskStartStreamingTokens,
  );
  const showTokens = !isNarrow && outputTokens > 0;
  const tokenArrow = isReceivingContent ? '↓' : '↑';

  // Keep the timer's sub-second precision for rate calculations, but display
  // only completed whole seconds in the status line.
  // 速度計算用にはタイマーの 1 秒未満の精度を保ちつつ、ステータス行には経過した整数秒だけを表示する。
  const timeStr =
    elapsedTime < 60
      ? `${Math.floor(Math.max(0, elapsedTime))}s`
      : formatDuration(elapsedTime * 1000);

  const tokenStr = showTokens
    ? ` · ${tokenArrow} ${formatTokenCount(outputTokens)} tokens`
    : '';
  const tokenRateStr =
    showTokens &&
    showResponseTokensPerSecond &&
    isReceivingContent &&
    elapsedTime > 0
      ? ` · ${formatTokensPerSecond(outputTokensSinceTimerStart / elapsedTime)}`
      : '';

  const tokens = `${tokenStr}${tokenRateStr}`;
  const timerContent = showCancelHint
    ? t('({{time}}{{tokens}} · esc to cancel)', { time: timeStr, tokens })
    : `(${timeStr}${tokens})`;
  const cancelAndTimerContent =
    streamingState !== StreamingState.WaitingForConfirmation
      ? timerContent
      : null;
  const stackCancelAndTimer = isNarrow && Boolean(primaryText);
  // 【補足】確認待ち（WaitingForConfirmation）中はタイマー/キャンセル案内を隠す
  // （【推測】ツール承認ダイアログに注意を向けるため）。
  // 狭い端末でフレーズがある場合は、タイマーを次の行に積む（stackCancelAndTimer）。

  // 【補足】JSX 内の既存コメントの訳: {/* Main loading line */} は「メインのローディング行」。
  // {/* Spacer */} は flexGrow={1} の空 Box（スペーサー）で、余白を埋めて rightContent を右端に寄せる。
  return (
    <Box paddingLeft={2} flexDirection="column">
      {/* Main loading line */}
      <Box
        width="100%"
        flexDirection={isNarrow ? 'column' : 'row'}
        alignItems={isNarrow ? 'flex-start' : 'center'}
      >
        <Box>
          <Box marginRight={1}>
            <RespondingSpinner
              nonRespondingDisplay={
                streamingState === StreamingState.WaitingForConfirmation
                  ? WAITING_SPINNER_FRAME
                  : ''
              }
            />
          </Box>
          {primaryText && (
            <Text color={theme.text.accent} wrap="truncate-end">
              {primaryText}
            </Text>
          )}
          {!stackCancelAndTimer && cancelAndTimerContent && (
            <Text color={theme.text.secondary}>
              {primaryText
                ? ` ${cancelAndTimerContent}`
                : cancelAndTimerContent}
            </Text>
          )}
        </Box>
        {!isNarrow && <Box flexGrow={1}>{/* Spacer */}</Box>}
        {!isNarrow && rightContent && <Box>{rightContent}</Box>}
      </Box>
      {stackCancelAndTimer && cancelAndTimerContent && (
        <Box>
          <Text color={theme.text.secondary}>{cancelAndTimerContent}</Text>
        </Box>
      )}
      {isNarrow && rightContent && <Box>{rightContent}</Box>}
    </Box>
  );
};

// 【補足】毎秒トークン数を表示用文字列にする。NaN/Infinity/0 以下は "0 t/s"、10 以上は整数、
// 10 未満は小数 1 桁（例: 7.3 t/s）。
function formatTokensPerSecond(tokensPerSecond: number): string {
  if (!Number.isFinite(tokensPerSecond) || tokensPerSecond <= 0) {
    return '0 t/s';
  }

  const rounded =
    tokensPerSecond >= 10
      ? Math.round(tokensPerSecond).toString()
      : tokensPerSecond.toFixed(1);

  return `${rounded} t/s`;
}
