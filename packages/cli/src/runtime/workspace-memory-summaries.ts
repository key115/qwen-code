/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ワークスペースの自動メモリ（managed auto-memory）操作の結果を
// 人間向けの 1 行要約文字列に整形する。serve/workspace-remember.ts と acp-integration/acpAgent.ts
// の両方から使い、デーモン経由でも ACP 子プロセス経由でも同じ文言になるようにしている。

// 【補足】forget（忘却）結果の要約。削除件数が 1 なら "entry"、それ以外は "entries" と単複を切り替える。
export function formatWorkspaceMemoryForgetSummary(
  removedEntryCount: number,
): string {
  return removedEntryCount > 0
    ? `Forgot ${removedEntryCount} memory entr${removedEntryCount === 1 ? 'y' : 'ies'}.`
    : 'No managed auto-memory entries matched.';
}

// 【補足】dream（メモリをトピック単位に整理・統合する処理）結果の要約。変更されたトピック数で文言を切り替える。
export function formatWorkspaceMemoryDreamSummary(
  touchedTopicCount: number,
): string {
  return touchedTopicCount > 0
    ? 'Managed auto-memory dream completed.'
    : 'No managed auto-memory topics changed.';
}
