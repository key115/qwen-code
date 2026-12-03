/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Box, Text } from 'ink';
import { theme } from '../semantic-colors.js';
import { checkExhaustive } from '@qwen-code/core';

// 【補足】このファイルの役割: チェックリスト（Checklist.tsx）の 1 項目を「状態アイコン + ラベル」で描画する。
// 状態ごとのアイコン: 完了 ✓ / 進行中 » / 未着手 ☐ / キャンセル ✗（ラベルに取り消し線）/ ブロック中 ⛔。
// switch の default で checkExhaustive(status) を呼ぶのは、状態を追加した時に対応漏れを
// コンパイルエラーで検出するため（引数が never 型でないと型エラーになる）。
// aria-label / aria-role はスクリーンリーダー向けの読み上げ情報。

export type ChecklistStatus =
  | 'pending'
  | 'in_progress'
  | 'completed'
  | 'cancelled'
  | 'blocked';

export interface ChecklistItemData {
  status: ChecklistStatus;
  label: string;
}

const ChecklistStatusDisplay: React.FC<{ status: ChecklistStatus }> = ({
  status,
}) => {
  switch (status) {
    case 'completed':
      return (
        <Text color={theme.status.success} aria-label="Completed">
          ✓
        </Text>
      );
    case 'in_progress':
      return (
        <Text color={theme.status.success} aria-label="In Progress">
          »
        </Text>
      );
    case 'pending':
      return (
        <Text color={theme.text.secondary} aria-label="Pending">
          ☐
        </Text>
      );
    case 'cancelled':
      return (
        <Text color={theme.status.error} aria-label="Cancelled">
          ✗
        </Text>
      );
    case 'blocked':
      return (
        <Text color={theme.status.warning} aria-label="Blocked">
          ⛔
        </Text>
      );
    default:
      checkExhaustive(status);
  }
};

export interface ChecklistItemProps {
  item: ChecklistItemData;
  wrap?: 'truncate';
  role?: 'listitem';
}

export const ChecklistItem: React.FC<ChecklistItemProps> = ({
  item,
  wrap,
  role: ariaRole,
}) => {
  const textColor = (() => {
    switch (item.status) {
      case 'in_progress':
        return theme.status.success;
      case 'completed':
      case 'cancelled':
      case 'blocked':
        return theme.text.secondary;
      case 'pending':
        return theme.text.primary;
      default:
        checkExhaustive(item.status);
    }
  })();
  const strikethrough = item.status === 'cancelled';

  return (
    <Box flexDirection="row" columnGap={1} aria-role={ariaRole}>
      <ChecklistStatusDisplay status={item.status} />
      <Box flexShrink={1}>
        <Text color={textColor} wrap={wrap} strikethrough={strikethrough}>
          {item.label}
        </Text>
      </Box>
    </Box>
  );
};
