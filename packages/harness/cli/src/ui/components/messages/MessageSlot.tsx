/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Box } from 'ink';
import {
  type SpacingCategory,
  getSpacingGap,
} from '../../constants/messageLayout.js';

// 【補足】このファイルの役割: 会話履歴の各メッセージを包み、メッセージ同士の縦の間隔（marginTop）を決める枠コンポーネント。
// 呼び出し元: HistoryItemDisplay.tsx。間隔は constants/messageLayout.ts の getSpacingGap(前の区分, 今の区分) で計算する。
// 各メッセージが自分で外側余白を付けると、並び方によって空行が二重になったり欠けたりするため、ここに集約している。

export interface MessageSlotProps {
  /** The spacing category of this message (defaults to 'system-notice') */
  // このメッセージで用いる余白の区分。
  // 既定は system-notice。
  category?: SpacingCategory;
  /** The spacing category of the previous message (undefined if first) */
  // 直前のメッセージの余白の区分。
  // 先頭のメッセージなら未定義。
  prevCategory?: SpacingCategory;
  /** Terminal width for the outer Box */
  // 一番外側の Box に割り当てる端末幅。
  terminalWidth: number;
  children: React.ReactNode;
}

/**
 * MessageSlot — the single source of truth for inter-message spacing.
 *
 * Every message rendered in HistoryItemDisplay is wrapped by MessageSlot.
 * Message components themselves must NOT set external margin (M1 rule).
 * All spacing decisions are made here via getSpacingGap().
 */
// メッセージ間の余白は MessageSlot が一元管理する。
// HistoryItemDisplay が描画するすべてのメッセージをこれで囲み、メッセージ自身には外余白を設定しない（規則 M1）。
// 必要な間隔はここで getSpacingGap() から求める。
export const MessageSlot: React.FC<MessageSlotProps> = ({
  category,
  prevCategory,
  terminalWidth,
  children,
}) => {
  const effectiveCategory = category ?? 'system-notice';
  const gap = getSpacingGap(prevCategory, effectiveCategory);

  return (
    <Box flexDirection="column" width={terminalWidth} marginTop={gap}>
      {children}
    </Box>
  );
};
