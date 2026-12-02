/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shared glyph grammar for the chat feed.
 *
 * Keep glyphs centralized so message components express intent instead of
 * scattering visual punctuation across result strings.
 */
// チャット表示に使う記号とその意味を共有する。
// 記号を一か所で管理し、各メッセージコンポーネントは結果の文字列に記号を個別に埋め込まず、伝えたい意味を指定できるようにする。
export const FEED_MARKER = {
  assistant: '▪ ',
  info: '● ',
  warning: '● ',
  toolPending: '▫ ',
  toolExecutingFrames: ['▫ ', '▪ '] as const,
  toolSuccess: '▪ ',
  toolConfirming: '? ',
  toolCanceled: '- ',
  toolError: 'x ',
  toolResultConnector: '└ ',
  subagentRunning: '◎',
  subagentCompleted: '◉',
  subagentCanceled: '-',
  subagentError: '◉',
  thinkingHeader: 'Thinking',
  thinkingRail: '│ ',
} as const;
