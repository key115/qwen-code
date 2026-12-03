/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useMemo } from 'react';
import { Box, Text } from 'ink';
import type { ThoughtSummary } from '@qwen-code/core';
import { theme } from '../../semantic-colors.js';
import { normalizeEscapedNewlines } from '../../utils/textUtils.js';
import { useFoldState } from '../../contexts/FoldStateContext.js';
import { formatCommand } from '../../key/keybindingUtils.js';
import { Command } from '../../key/keyBindings.js';
import { wrapAnsi } from '../../../ink/wrapAnsi.js';
import { FEED_MARKER } from '../../constants/feedGrammar.js';
import { INDENT } from '../../constants/messageLayout.js';

// 【補足】このファイルの役割: モデルの「思考（thinking / reasoning）」の要約を、本文とは区別した縦線付きの欄に表示する。
// 推論系モデルは回答の前に思考過程を出力することがあり、core はそれを ThoughtSummary（subject=見出し, description=本文）として渡す。
// 呼び出し元: HistoryItemDisplay.tsx（履歴項目の type が 'thinking' のとき）。
// 高さ制限モード（constrainHeight）では、長い思考を「先頭 2 行 + … +N rows + 末尾 3 行」に折りたたむ。

interface ThinkingMessageProps {
  thought: ThoughtSummary;
  terminalWidth: number;
  isFirstThinking?: boolean;
}

/** Aligns the thinking rail with tool/subagent container borders. */
// 思考表示の縦線をツールやサブエージェントの枠線にそろえる。
const THINKING_LEFT_OFFSET = INDENT.FEED_LEFT_OFFSET;
/** Total horizontal chrome consumed before thinking text starts. */
// 思考本文の開始位置より前に、枠と余白が使う幅の合計。
const THINKING_CHROME_WIDTH =
  THINKING_LEFT_OFFSET + FEED_MARKER.thinkingRail.length;

/** Visual rows to show at the top when collapsed */
// 折りたたんだときに先頭に残す表示行。
const THINKING_HEAD_ROWS = 2;
/** Visual rows to show at the bottom when collapsed */
// 折りたたんだときに末尾に残す表示行。
const THINKING_TAIL_ROWS = 3;
// 【補足】表示行数がこの値（2+3=5）以下なら折りたたんでも隠す行が無いので、折りたたまない。
const FOLD_THRESHOLD = THINKING_HEAD_ROWS + THINKING_TAIL_ROWS;
const EXPAND_KEY = formatCommand(Command.SHOW_MORE_LINES);

interface VisualWrapResult {
  /** All visual rows after wrapping */
  // 折り返し後のすべての表示行。
  allRows: string[];
  /** Head rows to show when folded, or null if no fold needed */
  // 折りたたみ表示の先頭部分。
  // 折りたたみが不要なら null。
  headRows: string[] | null;
  /** Tail rows to show when folded, or null if no fold needed */
  // 折りたたみ表示の末尾部分。
  // 折りたたみが不要なら null。
  tailRows: string[] | null;
  /** Number of hidden visual rows, 0 if no fold */
  // 隠れている表示行の数。
  // 折りたたんでいなければ0。
  foldedRows: number;
}

/**
 * Pre-wrap text with wrapAnsi to get visual rows, then compute head/tail
 * slices for folding. The allRows field is used for both folded and unfolded
 * rendering to ensure consistent wrapping.
 */
// 先に wrapAnsi で実際の表示行を求め、折りたたむときに残す先頭と末尾の範囲を決める。
// 展開時も折りたたみ時も allRows を使い、両方で同じ位置に折り返す。
function computeVisualWrap(
  lines: string[],
  contentWidth: number,
  shouldFold: boolean,
): VisualWrapResult {
  // 【補足】hard:true は単語の途中でも幅で強制的に折り返す、trim:true は行頭/行末の空白を詰める指定。
  // 端末の自動折り返しに任せず自前で折り返すことで、「何行目までを表示するか」を正確に数えられる。
  const joined = lines.join('\n');
  const wrapped = wrapAnsi(joined, contentWidth, {
    hard: true,
    trim: true,
  });
  const allRows = wrapped.split('\n');
  const total = allRows.length;

  if (!shouldFold || total <= FOLD_THRESHOLD) {
    return { allRows, headRows: null, tailRows: null, foldedRows: 0 };
  }

  return {
    allRows,
    headRows: allRows.slice(0, THINKING_HEAD_ROWS),
    tailRows: allRows.slice(-THINKING_TAIL_ROWS),
    foldedRows: total - THINKING_HEAD_ROWS - THINKING_TAIL_ROWS,
  };
}

// 【補足】思考の見出しと本文を表示用の行配列に整える。
// エスケープされた改行（文字列 "\\n"）を本物の改行に直し、空行や「...」だけの行（ノイズ）を除く。
export function normalizeThoughtLines(thought: ThoughtSummary): string[] {
  const subject = normalizeEscapedNewlines(thought.subject).trim();
  const description = normalizeEscapedNewlines(thought.description).trim();

  const isNoise = (text: string) => {
    const trimmed = text.trim();
    return !trimmed || /^\.+$/.test(trimmed);
  };

  const lines: string[] = [];

  if (subject && !isNoise(subject)) {
    lines.push(subject);
  }

  if (description) {
    const descriptionLines = description
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => !isNoise(line));
    lines.push(...descriptionLines);
  }

  return lines;
}

// 【補足】表示すべき内容があるかどうか。HistoryItemDisplay などで空の思考項目を描画しないための判定に使う【推測】。
export function hasRenderableThought(thought: ThoughtSummary): boolean {
  return normalizeThoughtLines(thought).length > 0;
}

/**
 * Renders a model's thought as a quiet side-channel rail.
 */
// モデルの思考を、主な応答と見分けやすい控えめな縦線付きの欄に表示する。
export const ThinkingMessage: React.FC<ThinkingMessageProps> = ({
  thought,
  terminalWidth,
  isFirstThinking,
}) => {
  const fullLines = useMemo(() => normalizeThoughtLines(thought), [thought]);
  const { constrainHeight } = useFoldState();

  const contentWidth = Math.max(1, terminalWidth - THINKING_CHROME_WIDTH);
  const wrap = useMemo(
    () => computeVisualWrap(fullLines, contentWidth, constrainHeight),
    [fullLines, contentWidth, constrainHeight],
  );
  const isFolded = wrap.headRows !== null;
  // 【補足】isFirstThinking は連続する思考項目の最初だけ見出し（thinkingHeader）を出すためのフラグ。
  // 折りたたみ時の `wrap.headRows!` の `!` は「null ではない」とコンパイラに伝える非 null アサーション（isFolded で確認済み）。

  if (fullLines.length === 0) {
    return null;
  }

  return (
    <Box width={terminalWidth} flexDirection="column">
      {isFirstThinking && (
        <Box paddingLeft={THINKING_LEFT_OFFSET}>
          <Text color={theme.text.primary} italic>
            {FEED_MARKER.thinkingHeader}
          </Text>
        </Box>
      )}

      <Box flexDirection="column">
        {isFolded ? (
          <>
            {wrap.headRows!.map((row, index) => (
              <Box key={`row-${index}`} paddingLeft={THINKING_LEFT_OFFSET}>
                <Text color={theme.border.default}>
                  {FEED_MARKER.thinkingRail}
                </Text>
                <Text color={theme.text.secondary} italic>
                  {row}
                </Text>
              </Box>
            ))}
            <Box paddingLeft={THINKING_LEFT_OFFSET}>
              <Text color={theme.border.default}>
                {FEED_MARKER.thinkingRail}
              </Text>
              <Text color={theme.border.default}>
                {`… +${wrap.foldedRows} rows (${EXPAND_KEY})`}
              </Text>
            </Box>
            {wrap.tailRows!.map((row, index) => (
              <Box
                key={`row-${THINKING_HEAD_ROWS + 1 + index}`}
                paddingLeft={THINKING_LEFT_OFFSET}
              >
                <Text color={theme.border.default}>
                  {FEED_MARKER.thinkingRail}
                </Text>
                <Text color={theme.text.secondary} italic>
                  {row}
                </Text>
              </Box>
            ))}
          </>
        ) : (
          wrap.allRows.map((row, index) => (
            <Box key={`row-${index}`} paddingLeft={THINKING_LEFT_OFFSET}>
              <Text color={theme.border.default}>
                {FEED_MARKER.thinkingRail}
              </Text>
              <Text color={theme.text.secondary} italic>
                {row}
              </Text>
            </Box>
          ))
        )}
      </Box>
    </Box>
  );
};
