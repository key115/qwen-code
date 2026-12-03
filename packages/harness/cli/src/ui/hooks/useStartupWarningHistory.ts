/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef } from 'react';
import {
  WarningPriority,
  type StartupWarning,
} from '@qwen-code/core';
import { persistentState } from '../../utils/persistentState.js';
import { MessageType, type HistoryItemWithoutId } from '../types.js';

// 【補足】このファイルの役割: 起動時に検出された警告（設定の問題、非推奨オプションなど）を会話履歴の
// WARNING 項目として表示するフック。呼び出し元: ui/AppContainer.tsx の
// useStartupWarningHistory(startupWarnings, historyManager.addItem)。

// 【補足】低優先度の警告は、CLI を何回起動しても合計 3 回までしか表示しない（毎回出るとうるさいため）。
// 回数は persistentState（ユーザーのホーム配下に保存される永続状態）の startupWarningCounts に記録される。
const MAX_LOW_PRIORITY_SHOW_COUNT = 3;

/**
 * Adds startup warnings to the conversation history once per UI session.
 *
 * Startup warnings are passive history entries: they must not take keyboard
 * focus or consume the first key the user types after launch.
 *
 * Low-priority warnings retain the existing cross-session display limit. High
 * priority warnings are shown once whenever a new UI session starts.
 */
// 起動時の警告を各 UI セッションにつき一度、会話履歴に追加する。
// 警告は表示専用の履歴で、キーボードフォーカスを奪ったり、起動後にユーザーが最初に打ったキーを消費したりしてはならない。
// 低優先度の警告には従来のセッション横断の表示回数制限を適用する。
// 高優先度の警告は新しい UI セッションを開始するたびに一度表示する。
export function useStartupWarningHistory(
  warnings: readonly StartupWarning[],
  addItem: (item: HistoryItemWithoutId, baseTimestamp?: number) => number,
): void {
  // 【補足】この UI セッション中に処理済みの警告 ID。warnings 配列が作り直されて effect が再実行されても、
  // 同じ警告を二重に履歴へ追加しないためのもの。
  const handledWarningIdsRef = useRef(new Set<string>());

  useEffect(() => {
    if (warnings.length === 0) {
      return;
    }

    // 【補足】永続状態の表示回数をコピーして更新し、変化があったときだけ最後にまとめて保存する。
    const counts = {
      ...(persistentState.get('startupWarningCounts') ?? {}),
    };
    let countsChanged = false;

    for (const warning of warnings) {
      if (handledWarningIdsRef.current.has(warning.id)) {
        continue;
      }
      handledWarningIdsRef.current.add(warning.id);

      if (warning.priority === WarningPriority.Low) {
        const showCount = counts[warning.id] ?? 0;
        if (showCount >= MAX_LOW_PRIORITY_SHOW_COUNT) {
          continue;
        }
        counts[warning.id] = showCount + 1;
        countsChanged = true;
      }

      addItem({
        type: MessageType.WARNING,
        text: warning.message,
      });
    }

    if (countsChanged) {
      persistentState.set('startupWarningCounts', counts);
    }
  }, [addItem, warnings]);
}
