/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ToolCall } from './types.js';

// 【補足】このファイルの役割: 実行中ツール呼び出し（ToolCall）一覧の「スナップショット」を
// 購読者へ配信する、ごく小さな Pub/Sub（発行・購読）の仕組みを定義する。
// - ツール実行器（tool-executor/streaming/streaming-tool-executor.ts）が状態変化のたびに発行し、
//   UI などがそれを購読して「どのツールが実行中/完了か」を表示する。
// - インメモリ実装 InMemoryToolCallSnapshotStore は config/config.ts と
//   agents/agent-context-factory.ts（サブエージェント用）で生成される。
// Java で言えば Observer パターンのリスナー登録/通知に相当する。

// 【補足】ある時点のツール呼び出し状態の一式。toolCallScopeId はどのスコープ
// （エージェント/応答単位）のスナップショットかを識別するための ID。
export interface ToolCallSnapshot {
  toolCallScopeId: string;
  toolCalls: ToolCall[];
  /** Identifies the CodeMode call and, via parentToolUseId, the tool call that launched the agent. （CodeMode 呼び出しを識別し、parentToolUseId 経由でそのエージェントを起動したツール呼び出しも示す） */
  codeMode?: { rootToolUseId: string; parentToolUseId?: string };
}

// 【補足】スナップショットを受け取るコールバック関数の型（Java の関数型インターフェースに相当）。
export type ToolCallSnapshotListener = (snapshot: ToolCallSnapshot) => void;

export interface ToolCallSnapshotPublisher {
  publishToolCallSnapshot(snapshot: ToolCallSnapshot): void;
}

export interface ToolCallSnapshotSubscriber {
  // 【補足】戻り値は「購読解除関数」。呼ぶとリスナー登録が外れる（React の useEffect の
  // クリーンアップでそのまま返せる形）。
  subscribeToolCallSnapshots(listener: ToolCallSnapshotListener): () => void;
}

export interface ToolCallSnapshotStore
  extends ToolCallSnapshotPublisher,
    ToolCallSnapshotSubscriber {
  clearToolCallSnapshotListeners(): void;
}

// 【補足】Set でリスナーを保持する最小実装。発行は同期的に全リスナーを順番に呼ぶだけで、
// 過去のスナップショットは保持しない（購読前の発行は受け取れない）。
export class InMemoryToolCallSnapshotStore implements ToolCallSnapshotStore {
  private readonly listeners = new Set<ToolCallSnapshotListener>();

  publishToolCallSnapshot(snapshot: ToolCallSnapshot): void {
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }

  subscribeToolCallSnapshots(listener: ToolCallSnapshotListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  clearToolCallSnapshotListeners(): void {
    this.listeners.clear();
  }
}
