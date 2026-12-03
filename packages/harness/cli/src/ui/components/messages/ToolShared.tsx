/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ツール表示で共通に使う小さな部品と判定関数を集めたもの。
// - isShellTool: ツール名がシェル系（bash / PowerShell 等）か判定する。
// - ToolStatusIndicator: 行頭の状態記号（待機・実行中アニメーション・成功・確認中・取消・エラー）。
// - ToolInfo: ツール名と説明の 1 行表示。
// - McpProgressIndicator: MCP ツールが通知する進捗のバー表示。
// - TrailingIndicator: 強調表示時に行末へ付ける「←」。
// 利用元: ToolMessage.tsx、ShellToolMessage.tsx、DenseToolMessage.tsx など各ツール表示コンポーネント。
import React from 'react';
import { useThemeRevision } from '../../hooks/useThemeRevision.js';
import { Box, Text } from 'ink';
import { ToolCallStatus, mapCoreStatusToDisplayStatus } from '../../types.js';
import { SHELL_COMMAND_NAME, SHELL_NAME } from '../../constants.js';
import { theme } from '../../semantic-colors.js';
import type { CoreToolCallStatus } from '@qwen-code/core';
import { SHELL_TOOL_NAME, POWERSHELL_TOOL_NAME } from '@qwen-code/core';
import { isCompletedAskUserTool } from '../../utils/toolConfirmationUtils.js';
import { INDENT } from '../../constants/messageLayout.js';
import { FEED_MARKER } from '../../constants/feedGrammar.js';
import { useSettings } from '../../contexts/SettingsContext.js';
import { debugState } from '../../debug.js';
import { useTerminalViewport } from '../../../ink/hooks/use-terminal-viewport.js';
import { useAlternateBuffer } from '../../hooks/useAlternateBuffer.js';

export const STATUS_INDICATOR_WIDTH = INDENT.STATUS_INDICATOR_WIDTH;
const TOOL_STATUS_PULSE_INTERVAL_MS = 1200;
const ALWAYS_VISIBLE = () => true;

/**
 * Returns true if the tool name corresponds to a shell tool.
 */
// ツール名がシェルツールに対応する場合は true を返す。
export function isShellTool(name: string): boolean {
  return (
    name === SHELL_COMMAND_NAME ||
    name === SHELL_NAME ||
    name === SHELL_TOOL_NAME ||
    name === POWERSHELL_TOOL_NAME
  );
}

// 【補足】文字列リテラルのユニオン型。Java の enum に近いが、実体はただの文字列で、この 3 値以外は型エラーになる。
export type TextEmphasis = 'high' | 'medium' | 'low';

type ToolStatusIndicatorProps = {
  status: CoreToolCallStatus;
  isFocused?: boolean;
};

// 【補足】実行中のツールに表示する「点滅（パルス）」アニメーション。
// setInterval で 1.2 秒ごとにフレーム番号を進め、FEED_MARKER.toolExecutingFrames の記号を順に切り替える。
// - isVisible() が false（画面外にスクロール済み）のときは更新を飛ばし、無駄な再描画を減らす。
// - useEffect の戻り値（クリーンアップ関数）で、アンマウント時にタイマーを必ず解除する。
// - debugState.debugNumAnimatedComponents はデバッグ用に動作中アニメーション数を数えるカウンター。
// shouldAnimate が false（設定でスピナー無効）なら静止記号を表示する。
export const ToolStatusPulseFrames: React.FC<{
  shouldAnimate: boolean;
  isVisible?: () => boolean;
}> = ({ shouldAnimate, isVisible = ALWAYS_VISIBLE }) => {
  const [frame, setFrame] = React.useState(0);

  React.useEffect(() => {
    if (!shouldAnimate) {
      return undefined;
    }

    debugState.debugNumAnimatedComponents++;
    const interval = setInterval(() => {
      if (!isVisible()) {
        return;
      }
      setFrame((prev) => (prev + 1) % FEED_MARKER.toolExecutingFrames.length);
    }, TOOL_STATUS_PULSE_INTERVAL_MS);

    return () => {
      clearInterval(interval);
      debugState.debugNumAnimatedComponents--;
    };
  }, [isVisible, shouldAnimate]);

  if (!shouldAnimate) {
    return <>{FEED_MARKER.toolSuccess}</>;
  }

  return <>{FEED_MARKER.toolExecutingFrames[frame]}</>;
};

export const ToolStatusPulse: React.FC<{
  isVisible?: () => boolean;
}> = ({ isVisible }) => {
  const settings = useSettings();
  return (
    <ToolStatusPulseFrames
      shouldAnimate={settings.merged.ui?.showSpinner !== false}
      isVisible={isVisible}
    />
  );
};

// 【補足】useTerminalViewport で自分が画面内に見えているかを調べ、見えていないときはアニメーションを止める。
// 代替画面バッファー（alternate buffer: 全画面モード）では可視判定を省略して常に動かす。
// 確認待ち（Confirming）はフォーカス中ならフォーカス色、そうでなければ警告色で表示する。
export const ToolStatusIndicator: React.FC<ToolStatusIndicatorProps> = ({
  status: coreStatus,
  isFocused,
}) => {
  const [viewportRef, , readVisibility] = useTerminalViewport();
  const bypassVisibility = useAlternateBuffer();
  const isVisible = React.useCallback(
    () => bypassVisibility || readVisibility(),
    [bypassVisibility, readVisibility],
  );
  useThemeRevision();
  const status = mapCoreStatusToDisplayStatus(coreStatus);
  const executingColor = theme.text.primary;
  const confirmingColor = isFocused ? theme.ui.focus : theme.status.warning;

  return (
    <Box ref={viewportRef} minWidth={STATUS_INDICATOR_WIDTH}>
      {status === ToolCallStatus.Pending && (
        <Text color={theme.text.secondary}>{FEED_MARKER.toolPending}</Text>
      )}
      {status === ToolCallStatus.Executing && (
        <Text color={executingColor} aria-label={'Executing:'}>
          <ToolStatusPulse isVisible={isVisible} />
        </Text>
      )}
      {status === ToolCallStatus.Success && (
        <Text color={theme.status.success} aria-label={'Success:'}>
          {FEED_MARKER.toolSuccess}
        </Text>
      )}
      {status === ToolCallStatus.Confirming && (
        <Text color={confirmingColor} aria-label={'Confirming:'}>
          {FEED_MARKER.toolConfirming}
        </Text>
      )}
      {status === ToolCallStatus.Canceled && (
        <Text color={theme.text.secondary} aria-label={'Canceled:'} bold>
          {FEED_MARKER.toolCanceled}
        </Text>
      )}
      {status === ToolCallStatus.Error && (
        <Text color={theme.status.error} aria-label={'Error:'} bold>
          {FEED_MARKER.toolError}
        </Text>
      )}
    </Box>
  );
};

type ToolInfoProps = {
  name: string;
  description: string;
  status: CoreToolCallStatus;
  emphasis: TextEmphasis;
  progressMessage?: string;
  originalRequestName?: string;
};

// 【補足】originalRequestName はモデルが最初に要求したツール名。別名やリダイレクトで実際のツール名と
// 異なる場合に「(redirection from 元の名前)」と添える。キャンセル済みは取り消し線で表示する。
export const ToolInfo: React.FC<ToolInfoProps> = ({
  name,
  description,
  status: coreStatus,
  emphasis,
  progressMessage: _progressMessage,
  originalRequestName,
}) => {
  useThemeRevision();
  const status = mapCoreStatusToDisplayStatus(coreStatus);
  const nameColor =
    emphasis === 'low' ? theme.text.secondary : theme.text.primary;

  // Hide description for completed Ask User tools (the result display speaks for itself)
  // 完了した Ask User ツールは結果表示だけで内容が伝わるため、説明を隠す。
  const isCompletedAskUser = isCompletedAskUserTool(name, status);

  return (
    <Box overflow="hidden" height={1} flexGrow={1} flexShrink={1}>
      <Text strikethrough={status === ToolCallStatus.Canceled} wrap="truncate">
        <Text color={nameColor} bold>
          {name}
        </Text>
        {originalRequestName && originalRequestName !== name && (
          <Text color={theme.ui.comment} italic>
            {' '}
            (redirection from {originalRequestName})
          </Text>
        )}
        {!isCompletedAskUser && (
          <>
            {' '}
            <Text color={theme.text.response}>{description}</Text>
          </>
        )}
      </Text>
    </Box>
  );
};

export interface McpProgressIndicatorProps {
  progress: number;
  total?: number;
  message?: string;
  barWidth: number;
}

export const McpProgressIndicator: React.FC<McpProgressIndicatorProps> = ({
  progress,
  total,
  message,
  barWidth,
}) => {
  // 【補足】進捗バーの計算。
  // - total がある: 進捗率（%）と、その割合に応じた塗りつぶし幅を出す。
  // - total がない（全体量が不明）: 進捗値を (barWidth + 1) で割った余りを幅にし、伸び縮みで「動いている」ことだけを示す。
  // NaN や範囲外の値が来ても 0〜barWidth に収める。█ が完了部分、░ が残り部分。
  const percentage =
    total && total > 0
      ? Math.min(100, Math.round((progress / total) * 100))
      : null;

  let rawFilled: number;
  if (total && total > 0) {
    rawFilled = Math.round((progress / total) * barWidth);
  } else {
    rawFilled = Math.floor(progress) % (barWidth + 1);
  }

  const filled = Math.max(
    0,
    Math.min(Number.isFinite(rawFilled) ? rawFilled : 0, barWidth),
  );
  const empty = Math.max(0, barWidth - filled);
  const progressBar = '\u2588'.repeat(filled) + '\u2591'.repeat(empty);

  return (
    <Box flexDirection="column">
      <Box>
        <Text color={theme.text.accent}>
          {progressBar} {percentage !== null ? `${percentage}%` : `${progress}`}
        </Text>
      </Box>
      {message && (
        <Text color={theme.text.response} wrap="truncate">
          {message}
        </Text>
      )}
    </Box>
  );
};

export const TrailingIndicator: React.FC = () => (
  <Text color={theme.text.primary} wrap="truncate">
    {' '}
    ←
  </Text>
);
