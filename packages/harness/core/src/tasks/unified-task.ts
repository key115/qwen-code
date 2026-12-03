/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CompletionBehavior } from '../services/executionLifecycleService.js';
import type {
  AgentColor,
  SubagentProgress,
} from '../agents/types.js';
import type {
  WorkflowPhaseSeed,
  WorkflowProgressItem,
} from '../workflows/workflow-types.js';
import type { Message } from '../protocol/transcript/message.js';

// 【補足】このファイルの役割: バックグラウンドで実行される各種タスク（シェルコマンド、サブエージェント、
// ワークフロー、内部エージェント、動画生成）を一元的に扱うための「統合タスク（UnifiedTask）」の型定義と、
// 種類・状態を判定するヘルパー関数を提供する。
// 実際の登録・更新・通知は task-registry.ts の TaskRegistry が行い、UI（タスク一覧・詳細表示）や
// task-control.ts（停止操作）がこれらの型を参照する。
// TypeScript の「判別可能なユニオン型（discriminated union）」を使っており、`type` フィールドの値で
// どの具体型かを見分ける（Java の継承＋instanceof の代わり）。

// 【補足】タスクの種類。local_bash = シェルコマンド、local_agent = サブエージェント、
// in_process_teammate = 同一プロセス内で動くチームメイトのエージェント、local_workflow = ワークフロースクリプト、
// internal_agent = メモリ整理などシステム内部のエージェント、local_video_gen = 動画生成。

export type TaskType =
  | 'local_bash'
  | 'local_agent'
  | 'in_process_teammate'
  | 'local_workflow'
  | 'internal_agent'
  | 'local_video_gen';

// 【補足】タスクの状態。終了状態（terminal）は completed / failed / killed の 3 つ（isTerminalStatus）。
// paused は終了状態ではないが、isActiveStatus でも「アクティブ」には含まれない点に注意。
export type TaskStatus =
  | 'pending'
  | 'running'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'killed';

// 【補足】全種類のタスクに共通するフィールド。
export interface UnifiedTaskBase {
  /** Unique task ID. Format: type prefix + executionId or agentId (e.g. "b-2000000001", "a-explore-abc123") （一意なタスク ID。形式は種類を表す接頭辞 + executionId または agentId） */
  id: string;
  /** Stable task identifier exposed to tools and SDK consumers. （ツールや SDK 利用者に公開する安定したタスク識別子。例: task-id.ts が生成する ID） */
  publicId?: string;
  /** Session that owns the task. （このタスクを所有するセッション） */
  sessionId?: string;
  /** Attribution captured when this task was created. （タスク作成時に記録した帰属情報（どの業務に属するか）） */
  businessId?: string;
  /** Subagent that created the task. Undefined for the main session. （このタスクを作成したサブエージェント。メインセッションが作成した場合は undefined） */
  ownerAgentId?: string;
  type: TaskType;
  status: TaskStatus;
  description: string;
  startTime: number;
  endTime?: number;
  /** Whether this task's completion notification has been queued. （完了通知を既にキューに積んだかどうか。二重通知の防止に使う） */
  notified: boolean;
  /** ExecutionLifecycleService execution ID. （ExecutionLifecycleService 上の実行 ID。execution-bridge.ts で対応付けに使う） */
  executionId: number;
  /** Tool call that launched the task. （このタスクを起動したツール呼び出しの ID） */
  toolUseId?: string;
  /** Output file exposed by background task notifications. （バックグラウンドタスクの通知で LLM に提示する出力ファイルのパス） */
  outputPath?: string;
  // 【補足】完了時の振る舞い: 'inject'（結果を会話に注入）/ 'notify'（通知のみ）/ 'silent'（何もしない）。
  completionBehavior: CompletionBehavior;
  /** When set, prevents eviction by evictTerminal(). （設定されている間は evictTerminal() による削除（メモリからの追い出し）を防ぐ。UI で表示中のタスクを消さないため） */
  retainReason?: 'agent-session-view' | 'task-detail-view';
}

// 【補足】シェルコマンド（Bash ツール / Monitor ツール）のタスク。kind で両者を区別する。
export interface BashUnifiedTask extends UnifiedTaskBase {
  type: 'local_bash';
  kind?: 'bash' | 'monitor';
  command: string;
  exitCode?: number;
  isBackgrounded: boolean;
  /** Live output buffer. May be mutated in place for performance. （実行中の出力バッファ。性能のためオブジェクトを作り直さずその場で書き換えることがある） */
  output: string;
  timeoutMs?: number;
  persistent?: boolean;
}

// 【補足】サブエージェント / チームメイトのタスク。
export interface AgentUnifiedTask extends UnifiedTaskBase {
  type: 'local_agent' | 'in_process_teammate';
  agentId: string;
  agentName: string;
  agentType: string;
  /** Agent 首次启动时解析出的模型。 （エージェントの初回起動時に解決されたモデル） */
  resolvedModel?: string;
  prompt: string;
  color?: AgentColor;
  isBackgrounded: boolean;
  /** Live progress snapshot from ProgressTracker. （ProgressTracker から得た最新の進捗スナップショット） */
  progress?: SubagentProgress;
  result?: string;
  error?: string;
  worktreePath?: string;
  /** AgentTaskRecord taskId for disk persistence (crash recovery). （ディスク永続化（クラッシュからの復旧用）に使う AgentTaskRecord の taskId） */
  taskId: string;
  /**
   * Latest write-race event, or the live suffix retained by an open viewer.
   * The viewed suffix may be mutated in place; observe `transcriptVersion` or
   * TaskRegistry update events rather than array identity for new messages.
   *
   * 日本語
   * 最新の書き込み競合（write-race）イベント、または表示中のビューアが保持しているライブな末尾部分。
   * 表示中の末尾部分はその場で書き換えられることがあるので、新しいメッセージの検出には
   * 配列の同一性（参照が変わったか）ではなく `transcriptVersion` や TaskRegistry の更新イベントを見ること。
   */
  liveMessages?: Message[];
  /** Bumped whenever a live transcript event is observed. （ライブな会話記録イベントを観測するたびに 1 増える版数） */
  transcriptVersion?: number;
  /** Tool use IDs that have not received a matching tool_result yet. （対応する tool_result がまだ返っていないツール呼び出し ID。実行中のツール） */
  inProgressToolUseIds?: string[];
  /** Session-derived implicit team identity for in-process teammates. （プロセス内チームメイト用の、セッションから導出される暗黙のチーム名） */
  teamName?: string;
  /** True while a teammate is waiting for a message or shared task. （チームメイトがメッセージや共有タスクを待っている間は true） */
  isIdle?: boolean;
  /** Abort controller used by structured teammate shutdown. （チームメイトを手順に沿って停止させるときに使う中断コントローラー（AbortController）） */
  abortController?: AbortController;
}

// 【補足】ワークフロー（スクリプトで複数エージェントを制御する仕組み）のタスク。
// agentControllers は各サブエージェントの中断用コントローラー（キーはエージェント ID）【推測】。
export interface WorkflowUnifiedTask extends UnifiedTaskBase {
  type: 'local_workflow';
  workflowRunId: string;
  workflowName: string;
  title?: string;
  scriptPath: string;
  transcriptDir: string;
  args?: unknown;
  phases?: WorkflowPhaseSeed[];
  progress: WorkflowProgressItem[];
  logs: string[];
  agentCount: number;
  totalTokens: number;
  totalToolCalls: number;
  result?: unknown;
  error?: string;
  abortController?: AbortController;
  agentControllers?: Record<string, AbortController>;
}

// 【補足】メモリ整理（memory / dream）などシステム内部のエージェントのタスク。
// `'memory' | 'dream' | string` は実質 string と同じだが、代表的な値を文書化する意味がある。
// killable が false のものはユーザーが停止できない（task-control.ts 参照）。
export interface InternalAgentUnifiedTask extends UnifiedTaskBase {
  type: 'internal_agent';
  agentName: string;
  agentType: 'memory' | 'dream' | string;
  prompt: string;
  phase?: string;
  detail?: string;
  result?: string;
  error?: string;
  isBackgrounded: true;
  killable: boolean;
}

// 【補足】動画生成 API への非同期ジョブのタスク。
export interface VideoGenUnifiedTask extends UnifiedTaskBase {
  type: 'local_video_gen';
  /** Server-side video id (e.g. video_01abc...). （サーバー側の動画 ID） */
  videoId: string;
  /** Prompt submitted to the server. （サーバーに送信したプロンプト） */
  prompt: string;
  /** Model name resolved for this task. （このタスク用に解決されたモデル名） */
  model?: string;
  /** Output duration in seconds, when set on submit. （出力動画の長さ（秒）。送信時に指定された場合） */
  seconds?: number;
  /** Wire size value, when set on submit. （API に送るサイズ指定の値。送信時に指定された場合） */
  size?: string;
  /** Local artifact file name. （ローカルに保存する成果物のファイル名） */
  fileName?: string;
  /** Authoritative lifecycle state returned by the video API. （動画 API が返す正式なライフサイクル状態） */
  serverStatus?: 'queued' | 'in_progress' | 'completed' | 'failed';
  /** Signed OSS URL — only set once status=completed. （署名付き OSS（オブジェクトストレージ）URL。status=completed になって初めて設定される） */
  videoUrl?: string;
  /** Local file path — set once the video has been downloaded. （ローカルのファイルパス。動画のダウンロード後に設定される） */
  filePath?: string;
  /** Error message (status=failed). （エラーメッセージ（status=failed のとき）） */
  error?: string;
  /** Always true — video tasks are always backgrounded. （常に true。動画タスクは必ずバックグラウンド実行） */
  isBackgrounded: true;
}

// 【補足】全タスク型のユニオン型。`task.type` で分岐すると TypeScript が自動的に型を絞り込む。
export type UnifiedTask =
  | BashUnifiedTask
  | AgentUnifiedTask
  | WorkflowUnifiedTask
  | InternalAgentUnifiedTask
  | VideoGenUnifiedTask;

// 【補足】終了状態（これ以上状態が変わらない）かどうか。
export function isTerminalStatus(status: TaskStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'killed';
}

// 【補足】アクティブ（待機中または実行中）かどうか。paused は含まない。
export function isActiveStatus(status: TaskStatus): boolean {
  return status === 'pending' || status === 'running';
}

// 【補足】以下は型ガード関数。戻り値の型 `task is XxxTask` により、true の分岐内では
// task が具体型として扱われる（Java の instanceof＋キャストを 1 つにまとめたもの）。
export function isBashTask(task: UnifiedTask): task is BashUnifiedTask {
  return task.type === 'local_bash';
}

export function isAgentTask(task: UnifiedTask): task is AgentUnifiedTask {
  return task.type === 'local_agent' || task.type === 'in_process_teammate';
}

export function isWorkflowTask(task: UnifiedTask): task is WorkflowUnifiedTask {
  return task.type === 'local_workflow';
}

export function isInternalAgentTask(
  task: UnifiedTask,
): task is InternalAgentUnifiedTask {
  return task.type === 'internal_agent';
}

export function isVideoGenTask(task: UnifiedTask): task is VideoGenUnifiedTask {
  return task.type === 'local_video_gen';
}
