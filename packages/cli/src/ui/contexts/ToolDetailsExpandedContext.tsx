/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 折りたたまれたツール実行結果のバッチ（まとまり）のうち、
// ユーザーが展開したものの ID 集合を共有する Context。
// - 提供側: ui/AppContainer.tsx が <ToolDetailsExpandedProvider value={toolDetailsExpandedValue}> で配る。
// - 利用側: components/HistoryItemDisplay.tsx が expandedBatchIds で展開済みか判定し、
//   クリック時に expandBatch(expansionKey) を呼ぶ。
// ThoughtExpandedContext と違い「展開」のみで、個別に折りたたみ直す操作は持たない。

import { createContext, useContext } from 'react';

export interface ToolDetailsExpandedValue {
  expandedBatchIds: ReadonlySet<string>;
  expandBatch: (batchId: string) => void;
}

const EMPTY_IDS: ReadonlySet<string> = new Set<string>();

const ToolDetailsExpandedContext = createContext<ToolDetailsExpandedValue>({
  expandedBatchIds: EMPTY_IDS,
  expandBatch: () => {},
});

export const useToolDetailsExpanded = (): ToolDetailsExpandedValue =>
  useContext(ToolDetailsExpandedContext);

export const ToolDetailsExpandedProvider = ToolDetailsExpandedContext.Provider;
