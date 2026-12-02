/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { CoreToolCallStatus } from '@qwen-code/core';
import { isShellTool } from '../components/messages/ToolShared.js';
import { theme } from '../semantic-colors.js';
import type {
  HistoryItem,
  HistoryItemWithoutId,
  HistoryItemToolGroup,
  IndividualToolCallDisplay,
} from '../types.js';
import type { TrackedToolCall } from '../hooks/useToolScheduler.js';
import { isUnicodeSupported } from './terminalUtils.js';

// ---------------------------------------------------------------------------
// Semantic border styles (Phase 9)
// ---------------------------------------------------------------------------
// 用途に応じた枠線スタイル（第 9 段階）。

/**
 * Semantic border style categories.
 *
 * Instead of hardcoding 'round', 'single', etc. throughout the codebase,
 * components should use these semantic names so the visual language can be
 * changed in one place.
 */
// 枠線スタイルを用途別に分類する。
// 各コンポーネントでは round や single などを直書きせず用途名を使い、見た目を一か所で変えられるようにする。
export type SemanticBorderStyle =
  | 'dialog' // Modal dialogs, confirmation prompts, consent screens（モーダルダイアログ、確認プロンプト、同意画面。）
  | 'panel' // Non-modal panels, list views, section headers（非モーダルパネル、一覧画面、セクション見出し。）
  | 'emphasis' // Diff blocks, highlighted content requiring attention（差分ブロックや、注意を要する強調表示の内容。）
  | 'focused' // Active/focused elements (rare, typically dynamic)（有効またはフォーカス中の要素。使用箇所は少なく、通常は動的に変わる。）
  | 'tool' // Tool result containers, dense tool messages（ツール結果を囲む領域や、高密度表示のツールメッセージ。）
  | 'input'; // Input prompts, search boxes（入力プロンプトと検索欄。）

/**
 * Ink-compatible border style names from cli-boxes.
 */
// cli-boxes が提供する、Ink と互換性のある枠線スタイルの名前。
type InkBorderStyle =
  | 'single'
  | 'double'
  | 'round'
  | 'bold'
  | 'singleDouble'
  | 'doubleSingle'
  | 'classic'
  | 'arrow';

/**
 * Map semantic border names to Ink border style strings.
 * Centralizes the visual language for easy theme-wide updates.
 *
 * When the terminal does not support Unicode box-drawing characters
 * (e.g. legacy Windows CMD / conhost with CP437), we degrade gracefully:
 *   • 'round' → 'classic'   (╭╮╰╯ → +--+)
 *   • 'bold'  → 'classic'   (┏┓┗┛┃━ → +|-)
 *   • Others remain unchanged because 'single' (│─┌┐└┘) and 'double'
 *     (║═╔╗╚╝) use characters in CP437 and render correctly.
 */
// 用途別の名前と Ink の枠線スタイルの対応表。
// テーマ全体の見た目を一か所で更新できる。
// Unicode の罫線文字を扱えない CP437 の従来の Windows CMD や conhost では、round と bold を ASCII の classic に置き換える。
// single と double の罫線は CP437 でも表示できるためそのまま使う。
const UNICODE_BORDER_STYLE_MAP: Record<SemanticBorderStyle, InkBorderStyle> = {
  dialog: 'round',
  panel: 'single',
  emphasis: 'double',
  focused: 'bold',
  tool: 'round',
  input: 'round',
};

const ASCII_BORDER_STYLE_MAP: Record<SemanticBorderStyle, InkBorderStyle> = {
  dialog: 'classic',
  panel: 'single',
  emphasis: 'double',
  focused: 'classic',
  tool: 'classic',
  input: 'classic',
};

/**
 * Get the Ink border style string for a semantic category.
 * Automatically selects Unicode or ASCII-safe border styles based on
 * terminal capability detection.
 *
 * Usage:
 *   <Box borderStyle={getBorderStyle('dialog')}>
 */
// 使い方
export function getBorderStyle(semantic: SemanticBorderStyle): InkBorderStyle {
  const map = isUnicodeSupported()
    ? UNICODE_BORDER_STYLE_MAP
    : ASCII_BORDER_STYLE_MAP;
  return map[semantic];
}

function isTrackedToolCall(
  tool: IndividualToolCallDisplay | TrackedToolCall,
): tool is TrackedToolCall {
  return 'request' in tool;
}

/**
 * Calculates the border color and dimming state for a tool group message.
 */
// ツールグループメッセージの枠線の色と、淡色表示にするかを求める。
export function getToolGroupBorderAppearance(
  item:
    | HistoryItem
    | HistoryItemWithoutId
    | { type: 'tool_group'; tools: TrackedToolCall[] },
  activeShellId: number | null | undefined,
  allPendingItems: HistoryItemWithoutId[] = [],
): { borderColor: string; borderDimColor: boolean } {
  if (item.type !== 'tool_group') {
    return { borderColor: '', borderDimColor: false };
  }

  // If this item has no tools, it's a closing slice for the current batch.
  // We need to look at the last pending item to determine the batch's appearance.
  // ツールのない項目は現在のバッチの枠を閉じる区間なので、外観を決める際には最後の保留中の項目を参照する。
  const toolsToInspect: Array<IndividualToolCallDisplay | TrackedToolCall> =
    item.tools.length > 0
      ? item.tools
      : allPendingItems
          .filter(
            (i): i is HistoryItemToolGroup =>
              i !== null &&
              i !== undefined &&
              i.type === 'tool_group' &&
              i.tools.length > 0,
          )
          .slice(-1)
          .flatMap((i) => i.tools);

  const hasPending = toolsToInspect.some((t) => {
    if (isTrackedToolCall(t)) {
      return (
        t.status !== 'success' &&
        t.status !== 'error' &&
        t.status !== 'cancelled'
      );
    } else {
      return (
        t.status !== CoreToolCallStatus.Success &&
        t.status !== CoreToolCallStatus.Error &&
        t.status !== CoreToolCallStatus.Cancelled
      );
    }
  });

  const isShellCommand = toolsToInspect.some((t) => {
    if (isTrackedToolCall(t)) {
      return isShellTool(t.request.name);
    } else {
      return isShellTool(t.name);
    }
  });

  // If we have an active shell that isn't a background shell, then the current
  // pending batch is definitely a shell batch.
  // バックグラウンド以外のシェルが実行中なら、現在の保留中バッチはシェルのバッチとして扱える。
  const isCurrentlyInShellTurn = !!activeShellId;

  const isShell =
    isShellCommand || (item.tools.length === 0 && isCurrentlyInShellTurn);
  const isPending =
    hasPending || (item.tools.length === 0 && isCurrentlyInShellTurn);

  const borderColor =
    isShell && isPending
      ? theme.ui.active
      : isPending
        ? theme.status.warning
        : theme.border.default;

  const borderDimColor = isPending;

  return { borderColor, borderDimColor };
}
