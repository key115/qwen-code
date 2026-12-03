/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ACTIVE_SHELL_MAX_LINES,
  COMPLETED_SHELL_MAX_LINES,
} from '../constants.js';
import { CoreToolCallStatus } from '@qwen-code/core';

// 【補足】このファイルの役割: 会話履歴に表示するツール結果（ファイル内容、シェル出力など）を
// 何行まで表示するかを、端末の高さと表示モードから計算する。
// 主な利用先: ui/components/messages/ToolResultDisplay.tsx（calculateToolContentMaxLines）、
// ui/components/messages/ToolGroupMessage.tsx・CodeModeDisplay.tsx（TOOL_OUTPUT_COMPACT_MAX_LINES）。
// 「ASB」は代替スクリーンバッファ（Alternate Screen Buffer。全画面モード）の略で、
// 通常モード（Standard。端末のスクロールバックに追記していく）とは予約行数が異なる。

/**
 * Constants used for calculating available height for tool results.
 * These MUST be kept in sync between ToolGroupMessage (for overflow detection)
 * and ToolResultDisplay (for actual truncation).
 */
// ツール結果に使える高さを計算する定数。
// あふれを検出する ToolGroupMessage と表示を実際に切り詰める ToolResultDisplay で、必ず同じ値を使う。
// 【補足】STATIC_HEIGHT: ツール名・状態行の 1 行。ASB_RESERVED / STANDARD_RESERVED: 各モードで
// 案内表示や余白のために空けておく行数。MIN_LINES_SHOWN: 端末が小さくても最低限見せる行数。
export const TOOL_RESULT_STATIC_HEIGHT = 1;
export const TOOL_RESULT_ASB_RESERVED_LINE_COUNT = 6;
export const TOOL_RESULT_STANDARD_RESERVED_LINE_COUNT = 2;
export const TOOL_RESULT_MIN_LINES_SHOWN = 2;

/**
 * Maximum lines of tool output to show in compact/truncated mode.
 * Default: 3 lines.
 * Used when FoldLevel is GroupExpandedToolCollapsed.
 */
// 簡易表示や省略表示で出すツールの最大行数。
// 既定は 3 行。
// FoldLevel が GroupExpandedToolCollapsed の場合に使う。
export const TOOL_OUTPUT_COMPACT_MAX_LINES = 3;

/**
 * The vertical space (in lines) consumed by the shell UI elements
 * (1 line for the shell title/header and 2 lines for the top and bottom borders).
 */
// シェルの UI が占める行数。
// タイトル・見出しに 1 行、上下の枠線に 2 行を使う。
export const SHELL_CONTENT_OVERHEAD =
  TOOL_RESULT_STATIC_HEIGHT + TOOL_RESULT_STANDARD_RESERVED_LINE_COUNT;

/**
 * Calculates the final height available for the content of a tool result display.
 *
 * This accounts for:
 * 1. The static height of the tool message (name, status line).
 * 2. Reserved space for hints and padding (different in ASB vs Standard mode).
 * 3. Enforcing a minimum number of lines shown.
 */
// ツール結果の本文に使える最終的な高さを計算する。
// ツール名や状態行の固定高、案内や余白用の予約領域（代替画面と通常モードで異なる）、最低限表示する行数を考慮する。
export function calculateToolContentMaxLines(options: {
  availableTerminalHeight: number | undefined;
  isAlternateBuffer: boolean;
  maxLinesLimit?: number;
}): number | undefined {
  const { availableTerminalHeight, isAlternateBuffer, maxLinesLimit } = options;
  // 【補足】戻り値 undefined は「行数制限なし（全部表示）」を意味する。
  // 例: 通常モードで利用可能な高さ 20 行なら 20 - 1 - 2 = 17 行。高さが極端に小さくても
  // MIN_LINES_SHOWN + 1 = 3 行は確保し、maxLinesLimit があればさらにその値以下に抑える。

  const reservedLines = isAlternateBuffer
    ? TOOL_RESULT_ASB_RESERVED_LINE_COUNT
    : TOOL_RESULT_STANDARD_RESERVED_LINE_COUNT;

  let contentHeight =
    availableTerminalHeight !== undefined
      ? Math.max(
          availableTerminalHeight - TOOL_RESULT_STATIC_HEIGHT - reservedLines,
          TOOL_RESULT_MIN_LINES_SHOWN + 1,
        )
      : undefined;

  if (maxLinesLimit !== undefined) {
    contentHeight =
      contentHeight !== undefined
        ? Math.min(contentHeight, maxLinesLimit)
        : maxLinesLimit;
  }

  return contentHeight;
}

/**
 * Calculates the maximum number of lines to display for shell output.
 *
 * This logic distinguishes between:
 * 1. Process Status: Active (Executing) vs Completed.
 * 2. Expansion State: Whether the current view is height-constrained.
 */
// シェル出力を表示する最大行数を求める。
// プロセスが実行中か完了済みかと、現在の表示に高さ制限があるかを区別する。
export function calculateShellMaxLines(options: {
  status: CoreToolCallStatus;
  isAlternateBuffer: boolean;
  availableTerminalHeight: number | undefined;
  constrainHeight: boolean;
  isExpandable: boolean | undefined;
}): number | undefined {
  const {
    status,
    isAlternateBuffer,
    availableTerminalHeight,
    constrainHeight,
  } = options;
  // 【補足】options.isExpandable は型には含まれるが、ここでは分割代入しておらず計算に使われていない。
  // 実行中のシェルは ACTIVE_SHELL_MAX_LINES（10 行）、完了後は COMPLETED_SHELL_MAX_LINES（8 行）を
  // 上限とし、どちらも枠線・見出し分（SHELL_CONTENT_OVERHEAD = 3 行）を差し引いた値になる。

  // 1. Unconstrained views render the complete output.
  // 1. 高さ制限がない表示では全出力を描く。
  if (!constrainHeight) {
    return undefined;
  }

  // 2. Handle cases where height is unknown (Standard mode history).
  // 2. 通常モードの履歴など、高さが分からない場合を扱う。
  if (availableTerminalHeight === undefined) {
    return isAlternateBuffer
      ? ACTIVE_SHELL_MAX_LINES - SHELL_CONTENT_OVERHEAD
      : undefined;
  }

  const maxLinesBasedOnHeight = Math.max(
    1,
    availableTerminalHeight - TOOL_RESULT_STANDARD_RESERVED_LINE_COUNT,
  );

  // 3. Fall back to process-based constants.
  // 3. それ以外はプロセス状態ごとの定数を使う。
  const isExecuting = status === CoreToolCallStatus.Executing;
  const shellMaxLinesLimit = isExecuting
    ? ACTIVE_SHELL_MAX_LINES - SHELL_CONTENT_OVERHEAD
    : COMPLETED_SHELL_MAX_LINES - SHELL_CONTENT_OVERHEAD;

  return Math.min(maxLinesBasedOnHeight, shellMaxLinesLimit);
}
