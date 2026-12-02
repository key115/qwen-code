/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  QueryEvent,
  ToolRegistry,
  SerializableConfirmationDetails,
  ReasoningEffortLevel,
  ToolCall,
  ToolCallSnapshotSubscriber,
} from '@qwen-code/core';
import type { SessionHandle } from './session.js';
import type { SessionArtifactRuntime } from './artifacts/sessionArtifactRuntime.js';

/** Current local execution facts, independent of any remote connection. */
// リモート接続の有無にかかわらず、現在ローカルで観測できる実行状態。
export interface SessionExecutionState {
  /** Config/MCP ready, idle and not responding, as required by the local owner. */
  // ローカルの所有者が要求する状態。Config/MCP の準備が済み、アイドル状態で応答の生成中ではない。
  readonly canSubmitMessage: boolean;
  /** Used when an observer attaches during an existing model turn. */
  // 既にモデルのターンが進行している間にオブザーバーが接続した場合に使う。
  readonly isResponding: boolean;
  /** Current calls let a new observer recover an already pending approval. */
  // 現在の呼び出しの一覧から、新しいオブザーバーも承認待ちの要求を復元できる。
  readonly pendingToolCalls: readonly ToolCall[];
}

export type SessionExecutionUpdate =
  | { type: 'snapshot'; state: SessionExecutionState }
  | { type: 'query_event'; event: QueryEvent }
  // This is the existing owner's completion notification, not send_finished.
  // 既存の所有者が発行する完了通知。send_finished とは別。
  | { type: 'turn_complete' };

/** Native settings facts. Protocol key names are chosen by each consumer. */
// ネイティブ設定の値。プロトコルに使うキー名は各利用側が決める。
export interface LocalSessionSettings {
  sources?: { user: unknown; project: unknown; local: unknown; flag: unknown };
  effective: Readonly<Record<string, unknown>>;
  applied: { effort: ReasoningEffortLevel | null; ultracode: boolean };
  outputStyle: string;
  outputStyles: readonly string[];
}
export type LocalSessionArtifacts = Pick<
  SessionArtifactRuntime,
  'snapshot' | 'subscribe' | 'present'
>;

/** A local executor exposes its existing events; it creates no second runner. */
// ローカルの実行機構は既存のイベントを公開し、別のランナーを作成しない。
export interface LocalSessionHandle extends SessionHandle {
  /** Uses the existing native title generator; the caller owns scheduling. */
  // 既存のネイティブタイトル生成機能を使う。実行時期は呼び出し側が管理する。
  generateTitle(): Promise<string | null>;
  /** Automatic title setting for this binding, updated through applySettings. */
  // このバインディングのタイトル自動設定。applySettings で更新する。
  readonly automaticTitleEnabled: boolean;
  readSettings(): Promise<LocalSessionSettings>;
  describeApproval(
    id: string,
  ): Promise<SerializableConfirmationDetails | undefined>;
  getArtifacts(): Promise<LocalSessionArtifacts>;
  getExecutionState(): SessionExecutionState;
  /** Current execution facts first, then ordered changes without an attach gap. */
  // 現在の実行状態を最初に、以降の変更を発生順に届ける。接続時にも変更を取りこぼさない。
  observeExecution(
    listener: (update: SessionExecutionUpdate) => void,
  ): () => void;
  /** Main-session tools stay outside Config and child-agent registries. */
  // メインセッションのツールは Config や子エージェントのレジストリに含めない。
  readonly toolRegistry: Pick<ToolRegistry, 'registerTool' | 'unregisterTool'>;
  /** Reuse the owner's tool snapshots; the subscriber owns its unsubscribe. */
  // 所有者のツールスナップショットを再利用する。購読解除は購読者が行う。
  readonly toolCallSnapshots: ToolCallSnapshotSubscriber;
}
