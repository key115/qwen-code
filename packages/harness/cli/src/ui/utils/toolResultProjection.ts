/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { HistoryItemWithoutId } from '../types.js';
import {
  projectToolCallDisplay,
  type ProjectToolDisplayInput,
} from './toolDisplayProjection.js';

// 【補足】このファイルの役割: ツール実行結果の配列を、画面の履歴（チャットログ）に表示する
// 1 件の「ツールグループ」項目（type: 'tool_group'）へまとめて追加する。
// 呼び出し元は ui/session/cliSessionBridge.ts。個々の結果を表示用の形に変換する処理
// （projectToolCallDisplay）は ./toolDisplayProjection.ts にある。
// addHistoryItem は履歴に 1 件追加するコールバック（React の状態更新関数を渡す想定）。
// `readonly ProjectToolDisplayInput[]` は Java の不変リストに近く、この関数内で配列を変更しないことを型で示す。
export function appendToolResultsToHistory(
  results: readonly ProjectToolDisplayInput[],
  addHistoryItem: (item: HistoryItemWithoutId) => void,
): void {
  addHistoryItem({
    type: 'tool_group',
    tools: results.map((result) => projectToolCallDisplay(result)),
  });
}
