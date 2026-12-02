/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useState, useCallback, useEffect, useMemo } from 'react';
import { Box, Text } from 'ink';
import { type AutoModeDenial } from '@qwen-code/core';
import { RadioButtonSelect } from '../shared/RadioButtonSelect.js';
import { theme } from '../../semantic-colors.js';
import { useKeypress, type Key } from '../../hooks/useKeypress.js';

// ── Types ────────────────────────────────────────────────────────────────────
// ── 型 ────────────────────────────────────────────────────────────────────

export interface RecentDenialsState {
  approved: Set<number>;
  retry: Set<number>;
  denials: readonly AutoModeDenial[];
}

interface RecentDenialsTabProps {
  /**
   * The refusals this session's classifier recorded, snapshotted by the parent
   * when the dialog opened. Injected rather than read from a global so the tab
   * can only ever list this session's denials.
   */
  // このセッションの分類器が記録した拒否の一覧を、親が画面を開いた時点で取得する。
  // 親から渡すことで、他のセッションの履歴がこのタブに表示されるのを防ぐ。
  initialDenials: readonly AutoModeDenial[];
  /** Called when approved/retry state changes so parent can act on exit */
  // 許可または再試行の状態が変わったときに親へ通知し、画面を閉じる際に反映できるようにする。
  onStateChange: (state: RecentDenialsState) => void;
}

// ── Component ────────────────────────────────────────────────────────────────
// ── コンポーネント ────────────────────────────────────────────────────────────────

/**
 * "Recently denied" tab content for the /permissions dialog.
 *
 * Shows commands recently blocked by the auto-mode classifier.
 * Users can:
 *  - Press Enter to toggle approval (✓/✗)
 *  - Press 'r' to mark for retry (will re-execute on exit)
 */
// /permissions の「Recently denied」タブ。
// 自動モードの分類器が最近止めたコマンドを表示する。
// Enter で許可するかどうかを切り替え、r で画面を閉じた後に再実行する操作を選べる。
export function RecentDenialsTab({
  initialDenials,
  onStateChange,
}: RecentDenialsTabProps): React.JSX.Element {
  const [denials] = useState<readonly AutoModeDenial[]>(() => initialDenials);
  const [approved, setApproved] = useState<Set<number>>(() => new Set());
  const [retry, setRetry] = useState<Set<number>>(() => new Set());
  const [focusedIdx, setFocusedIdx] = useState(0);

  // Notify parent of state changes
  // 状態の変更を親に知らせる。
  useEffect(() => {
    onStateChange({ approved, retry, denials });
  }, [approved, retry, denials, onStateChange]);

  // Handle 'r' key for retry toggle
  // r キーで再試行対象かどうかを切り替える。
  const handleRetryKey = useCallback(
    (key: Key) => {
      if (key.sequence === 'r') {
        setRetry((prev) => {
          const next = new Set(prev);
          if (next.has(focusedIdx)) {
            next.delete(focusedIdx);
          } else {
            next.add(focusedIdx);
          }
          return next;
        });
        // Auto-approve when marking for retry
        // 再試行対象にしたときは同時に許可する。
        setApproved((prev) => {
          if (prev.has(focusedIdx)) return prev;
          const next = new Set(prev);
          next.add(focusedIdx);
          return next;
        });
        return true;
      }
      return false;
    },
    [focusedIdx],
  );

  useKeypress(handleRetryKey, { isActive: denials.length > 0 });

  const items = useMemo(
    () =>
      denials.map((d, idx) => {
        const suffix = retry.has(idx) ? ' (retry)' : '';
        const label = `${d.toolName} \u2014 ${d.reason}${suffix}`;

        return {
          key: String(idx),
          label,
          value: idx,
        };
      }),
    [denials, retry],
  );

  const handleSelect = useCallback((value: number) => {
    setApproved((prev) => {
      const next = new Set(prev);
      if (next.has(value)) {
        next.delete(value);
      } else {
        next.add(value);
      }
      return next;
    });
  }, []);

  if (denials.length === 0) {
    return (
      <Text dimColor>
        No recent denials. Commands denied by the auto mode classifier will
        appear here.
      </Text>
    );
  }

  return (
    <Box flexDirection="column">
      <Text>Commands recently denied by the auto mode classifier.</Text>
      <Box marginTop={1}>
        <RadioButtonSelect
          items={items}
          onSelect={handleSelect}
          onHighlight={(value) => setFocusedIdx(value)}
          isFocused={true}
          maxItemsToShow={Math.min(10, items.length)}
          renderItem={(item, ctx) => {
            const isApproved = approved.has(item.value);
            const icon = isApproved ? '✓' : '✗';
            const iconColor = isApproved
              ? theme.status.success
              : theme.status.error;
            return (
              <Text color={ctx.isSelected ? ctx.titleColor : undefined}>
                <Text color={iconColor}>{icon} </Text>
                {item.label}
              </Text>
            );
          }}
        />
      </Box>
    </Box>
  );
}
