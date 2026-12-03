/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useEffect, useId } from 'react';
import { Box, Text } from 'ink';
import { theme } from '../../semantic-colors.js';
import { useOverflowActions } from '../../contexts/OverflowContext.js';
import { isNarrowWidth } from '../../utils/isNarrowWidth.js';
import { Command } from '../../key/keyBindings.js';
import { formatCommand } from '../../key/keybindingUtils.js';

// 【補足】このファイルの役割: 長いツール出力などを決められた高さに収めて表示する箱。
// はみ出した部分は隠し、「... first N lines hidden (キー to show) ...」のような省略表示を出す。
// - 何行隠れるかは自分では測らず、呼び出し側（主に ./SlicingMaxSizedBox.tsx）が事前に行を切り詰めて
//   その数を additionalHiddenLinesCount で渡す設計になっている。
// - 隠れた行があるあいだは OverflowContext に自分の ID を登録する。これにより画面全体で
//   「どこかが省略されている」ことが分かり、../ShowMoreLines.tsx が「全文表示」キーの案内を出す。

/**
 * Minimum height for the MaxSizedBox component.
 * This ensures there is room for at least one line of content as well as the
 * message that content was truncated.
 */
// MaxSizedBox の最小の高さ。
// 省略されたことを示すメッセージに加え、少なくとも本文 1 行を表示できるようにする。
export const MINIMUM_MAX_HEIGHT = 2;

export interface MaxSizedBoxProps {
  children?: React.ReactNode;
  maxWidth?: number;
  maxHeight?: number;
  overflowDirection?: 'top' | 'bottom';
  additionalHiddenLinesCount?: number;
  paddingX?: number;
}

/**
 * A React component that constrains the size of its children using pure Yoga
 * layout (`maxHeight` + `overflow="hidden"`).
 *
 * Hidden-line counts are determined statically from caller-provided
 * `additionalHiddenLinesCount` — no ResizeObserver is used, eliminating
 * the synchronous layout-measurement feedback loop that caused stack overflows.
 */
// Yoga の maxHeight と overflow="hidden" だけで子の大きさを制限する React コンポーネント。
// 隠れる行数は呼び出し側の additionalHiddenLinesCount から静的に決める。
// ResizeObserver を使わないため、スタックオーバーフローの原因だった同期的なレイアウト計測の循環が起こらない。
export const MaxSizedBox: React.FC<MaxSizedBoxProps> = ({
  children,
  maxWidth,
  maxHeight,
  overflowDirection = 'top',
  additionalHiddenLinesCount = 0,
  paddingX = 0,
}) => {
  // 【補足】useId() はコンポーネントインスタンスごとに一意で安定した ID を生成する React のフック。
  // OverflowContext の Provider 外で使われると useOverflowActions() は undefined を返すので、
  // `|| {}` で空オブジェクトにし、以降は `?.()`（存在すれば呼ぶ）で安全に呼び出す。
  const id = useId();
  const { addOverflowingId, removeOverflowingId } = useOverflowActions() || {};

  const effectiveMaxHeight =
    maxHeight !== undefined
      ? Math.max(Math.round(maxHeight), MINIMUM_MAX_HEIGHT)
      : undefined;

  const totalHiddenLines = additionalHiddenLinesCount;
  const showIndicator = totalHiddenLines > 0;

  // When the indicator is shown it occupies 1 line, so content gets 1 less.
  // 省略の表示が出ると 1 行を占めるので、本文に使える行数は 1 行減る。
  const contentMaxHeight =
    showIndicator && effectiveMaxHeight !== undefined
      ? effectiveMaxHeight - 1
      : effectiveMaxHeight;

  const isNarrow = maxWidth !== undefined && isNarrowWidth(maxWidth);
  const showMoreKey = formatCommand(Command.SHOW_MORE_LINES);

  // 【補足】隠れた行の有無が変わるたびに OverflowContext への登録/解除を行う。
  // 2 つ目の useEffect はアンマウント時の解除専用（登録したままだと「省略あり」が残り続けるため）。
  useEffect(() => {
    if (totalHiddenLines > 0) {
      addOverflowingId?.(id);
    } else {
      removeOverflowingId?.(id);
    }
  }, [id, totalHiddenLines, addOverflowingId, removeOverflowingId]);

  useEffect(
    () => () => {
      removeOverflowingId?.(id);
    },
    [id, removeOverflowingId],
  );

  // 【補足】高さ制限なしなら単に幅だけ指定して全部表示する。
  // 制限ありなら、外側 Box で全体の最大高さ、内側 Box（overflow="hidden"）で本文の最大高さを指定し、
  // overflowDirection に応じて省略表示を上（先頭が隠れた）または下（末尾が隠れた）に置く。
  // 端末幅が狭いときは省略表示を短い文言にする。
  if (effectiveMaxHeight === undefined) {
    return (
      <Box flexDirection="column" width={maxWidth}>
        {children}
      </Box>
    );
  }

  return (
    <Box
      flexDirection="column"
      width={maxWidth}
      maxHeight={effectiveMaxHeight}
      flexShrink={0}
    >
      {showIndicator && overflowDirection === 'top' && (
        <Box paddingX={paddingX}>
          <Text color={theme.text.secondary} wrap="truncate">
            {isNarrow
              ? `... ${totalHiddenLines} hidden (${showMoreKey}) ...`
              : `... first ${totalHiddenLines} line${totalHiddenLines === 1 ? '' : 's'} hidden (${showMoreKey} to show) ...`}
          </Text>
        </Box>
      )}
      <Box
        flexDirection="column"
        overflow="hidden"
        flexGrow={0}
        maxHeight={contentMaxHeight}
      >
        <Box flexDirection="column" flexShrink={0}>
          {children}
        </Box>
      </Box>
      {showIndicator && overflowDirection === 'bottom' && (
        <Box paddingX={paddingX}>
          <Text color={theme.text.secondary} wrap="truncate">
            {isNarrow
              ? `... ${totalHiddenLines} hidden (${showMoreKey}) ...`
              : `... last ${totalHiddenLines} line${totalHiddenLines === 1 ? '' : 's'} hidden (${showMoreKey} to show) ...`}
          </Text>
        </Box>
      )}
    </Box>
  );
};
