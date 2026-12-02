/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Tracks in-flight and recently-finished workflow runs spawned via the
 * `Workflow` tool. Sibling of `BackgroundTaskRegistry` (agents),
 * `BackgroundShellRegistry` (shells), and `MonitorRegistry` (monitors).
 * Each entry holds the metadata that the footer pill, the `/workflows`
 * slash command, and the Background tasks dialog use to query, observe,
 * or cancel an active workflow.
 *
 * State machine: running → pausing → paused → running, with every active
 * state able to settle as completed, failed, or cancelled.
 *
 * Model-started foreground runs return through the tool-result channel.
 * Background and client-started foreground runs emit `<task-notification>` through a
 * dedicated model-completion callback. That slot is separate from the
 * terminal-bell callback so the CLI can subscribe to both without either
 * consumer replacing the other.
 *
 * 日本語
 * Workflow ツールから起動した、実行中と終了直後のワークフローを追跡します。エージェント用の BackgroundTaskRegistry、シェル用の BackgroundShellRegistry、モニター用の MonitorRegistry に対応するレジストリです。フッターのステータス表示、/workflows スラッシュコマンド、バックグラウンドタスクのダイアログは、各項目のメタデータを使ってワークフローの照会、監視、キャンセルを行います。
 * 実行状態は running、pausing、paused、running の順に遷移します。実行中のどの状態からも completed、failed、cancelled で終了できます。
 * モデルが開始したフォアグラウンド実行は、ツール結果の経路で応答します。バックグラウンド実行とクライアントが開始したフォアグラウンド実行は、モデル向けの専用の完了コールバックから <task-notification> を通知します。端末ベル用のコールバックとは別なので、CLI が両方を購読しても一方で他方を上書きしません。
 */

import {
  MAX_WORKFLOW_CALL_TRACES,
  type WorkflowCallTrace,
  type WorkflowSourceRef,
} from './workflow-correlation.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Config } from '../config/config.js';
import type { TaskBase, TaskRegistration } from './tasks/types.js';
import type { WorkflowMeta } from './runtime/workflow-sandbox.js';
import type { WorkflowRunHandle } from './runtime/workflow-runner.js';
import {
  AgentEventType,
  type AgentApprovalRequestEvent,
  type AgentEventEmitter,
  type AgentToolResultEvent,
  type AgentStartEvent,
} from './runtime/agent-events.js';
import {
  ToolConfirmationOutcome,
  type ToolConfirmationPayload,
} from '../tools/tools.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  getChannelWorkflowOrigin,
  getInvocationContext,
  type ChannelWorkflowOrigin,
} from '../utils/invocation-context.js';
import {
  promptIdContext,
  todoWorkChainContext,
} from '../utils/promptIdContext.js';
import { stripAnsiAndControl } from '../utils/textUtils.js';
import {
  buildFailureLines,
  reportedFailureLines,
} from './workflow-failure-lines.js';
import {
  sanitizeWorkflowText,
  stringifyWorkflowResult,
  truncateWorkflowText,
} from './workflow-result-format.js';
import {
  formatWorkflowSizeWarningLog,
  type WorkflowSizeWarning,
} from './runtime/workflow-size.js';
import { parseExtensionWorkflowName } from './runtime/workflow-saved.js';
import {
  buildResumeCall,
  hasUninlinableResumeArgs,
  NO_JOURNAL_NO_RESUME_NOTE,
  RESUME_ARGS_TOO_LARGE_NOTE,
} from './workflow-resume-call.js';
import {
  escapeXml,
  escapeXmlElementText,
  escapeXmlWithinBudget,
} from '../utils/xml.js';
import { runOutsideAgentContext } from './runtime/agent-context.js';
import type { WorkflowDispatchState } from './runtime/workflow-dispatch-scheduler.js';

const debugLogger = createDebugLogger('WORKFLOW_REGISTRY');

// Match the default tool-output budget without allowing configuration to
// disable the notification bound. Count XML-escaped characters on the wire.
//
// 日本語
// ツール出力の既定の予算に合わせつつ、設定で
// 通知の上限を無効にできないようにします。通信時の XML エスケープ後の文字数を数えます。
const MAX_COMPLETION_RESULT_CHARS = 25_000;

const mutatingWorkflowTasks = new Map<string, symbol>();
const activeWorkflowRunKeys = new Map<string, number>();
const workflowTaskMutationContext = new AsyncLocalStorage<
  ReadonlyMap<string, symbol>
>();
const inMemoryMutationScopeIds = new WeakMap<object, number>();
let nextInMemoryMutationScopeId = 1;

export function getWorkflowTaskMutationKey(
  config: Config,
  taskId: string,
  namespace = 'run',
): string {
  const storage = config.storage as
    | { getWorkflowRunsDir?: () => string }
    | undefined;
  const workflowRunsDir = storage?.getWorkflowRunsDir?.();
  if (workflowRunsDir) {
    return `${workflowRunsDir}\0${namespace}\0${taskId}`;
  }

  const owner = storage ?? config.getWorkflowRunRegistry?.() ?? config;
  let scopeId = inMemoryMutationScopeIds.get(owner);
  if (scopeId === undefined) {
    scopeId = nextInMemoryMutationScopeId++;
    inMemoryMutationScopeIds.set(owner, scopeId);
  }
  return `memory:${scopeId}\0${namespace}\0${taskId}`;
}

export type WorkflowTaskMutationAttempt<T> =
  | { acquired: true; value: T }
  | { acquired: false };

export async function tryWithWorkflowTaskMutation<T>(
  mutationKey: string,
  operation: () => Promise<T>,
): Promise<WorkflowTaskMutationAttempt<T>> {
  const inherited = workflowTaskMutationContext.getStore();
  const inheritedOwner = inherited?.get(mutationKey);
  if (
    inheritedOwner !== undefined &&
    mutatingWorkflowTasks.get(mutationKey) === inheritedOwner
  ) {
    return { acquired: true, value: await operation() };
  }
  if (mutatingWorkflowTasks.has(mutationKey)) return { acquired: false };

  const owner = Symbol(mutationKey);
  mutatingWorkflowTasks.set(mutationKey, owner);
  const context = new Map(inherited);
  context.set(mutationKey, owner);
  try {
    return {
      acquired: true,
      value: await workflowTaskMutationContext.run(context, operation),
    };
  } finally {
    if (mutatingWorkflowTasks.get(mutationKey) === owner) {
      mutatingWorkflowTasks.delete(mutationKey);
    }
  }
}

export function markWorkflowRunPersistenceActive(
  config: Config,
  runId: string,
): () => void {
  const key = getWorkflowTaskMutationKey(config, runId);
  activeWorkflowRunKeys.set(key, (activeWorkflowRunKeys.get(key) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const count = activeWorkflowRunKeys.get(key) ?? 0;
    if (count <= 1) activeWorkflowRunKeys.delete(key);
    else activeWorkflowRunKeys.set(key, count - 1);
  };
}

export function isWorkflowRunPersistenceActive(
  config: Config,
  runId: string,
): boolean {
  const key = getWorkflowTaskMutationKey(config, runId);
  return activeWorkflowRunKeys.has(key) || mutatingWorkflowTasks.has(key);
}

/**
 * Cap on terminal entries retained for dialog history. Picked smaller
 * than `MAX_RETAINED_TERMINAL_AGENTS` (32) because workflow rows carry
 * the heavier label (workflow name + phase tree) and because users
 * typically run far fewer workflows than agents per session.
 *
 * 日本語
 * ダイアログの履歴に残す終了済み項目の上限です。ワークフローの行には名前とフェーズのツリーがあり、一行あたりの情報が多く、通常は一セッションで実行するワークフローの数もエージェント数より少ないため、MAX_RETAINED_TERMINAL_AGENTS（32）より小さくします。
 */
export const MAX_RETAINED_TERMINAL_WORKFLOWS = 10;

export type WorkflowStatus =
  | WorkflowDispatchState
  | 'completed'
  | 'failed'
  | 'cancelled';
export type WorkflowTerminalStatus = Extract<
  WorkflowStatus,
  'completed' | 'failed' | 'cancelled'
>;
export type WorkflowRunStartMode = 'retry' | 'rerun';

export function isActiveWorkflowStatus(
  status: WorkflowStatus,
): status is WorkflowDispatchState {
  return status === 'running' || status === 'pausing' || status === 'paused';
}

export function isTerminalWorkflowStatus(
  status: WorkflowStatus,
): status is WorkflowTerminalStatus {
  // Explicit positive match rather than `!isActiveWorkflowStatus(status)`:
  // a status later added to WorkflowStatus must not silently classify as
  // terminal and flow into WorkflowSnapshot.status (typed to this union).
  //
  // 日本語
  // !isActiveWorkflowStatus(status) ではなく、終了状態を明示的に列挙して判定します。
  // WorkflowStatus に追加した状態を気付かず終了状態に分類し、
  // この共用体型に限定した WorkflowSnapshot.status に渡さないためです。
  return (
    status === 'completed' || status === 'failed' || status === 'cancelled'
  );
}

export const MAX_PENDING_WORKFLOW_APPROVALS = 32;
export const MAX_WORKFLOW_APPROVAL_DISPLAY_CHARS = 64 * 1024;

export interface WorkflowApproval {
  approvalId: string;
  subagentId: string;
  callId: string;
  name: string;
  description: string;
  confirmationDetails: AgentApprovalRequestEvent['confirmationDetails'];
  at: number;
}

export type WorkflowDispatchTraceStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'cached';

export interface WorkflowPhaseVisit {
  id: string;
  index: number;
  title: string;
  startedAt: number;
  endedAt?: number;
}

export interface WorkflowDispatchTrace {
  stepId?: string;
  workflowCallId?: string;
  id: string;
  phaseVisitId: string | null;
  label: string;
  prompt: string;
  subagentId?: string;
  status: WorkflowDispatchTraceStatus;
  dependsOn: string[];
  queuedAt: number;
  startedAt?: number;
  endedAt?: number;
  error?: string;
}

export interface WorkflowDispatchQueued {
  stepId?: string;
  workflowCallId?: string;
  id: string;
  label?: string;
  prompt: string;
  dependsOn: string[];
  queuedAt: number;
  cached?: boolean;
}

interface WorkflowEventBase {
  at: number;
}

type WorkflowEventPayload =
  | (WorkflowEventBase & {
      type: 'phase-started';
      phaseVisitId: string;
      title: string;
    })
  | (WorkflowEventBase & {
      type: 'phase-completed';
      phaseVisitId: string;
    })
  | (WorkflowEventBase & {
      type:
        | 'dispatch-queued'
        | 'dispatch-started'
        | 'dispatch-completed'
        | 'dispatch-cancelled'
        | 'dispatch-cached';
      dispatchId: string;
    })
  | (WorkflowEventBase & {
      type: 'dispatch-failed';
      dispatchId: string;
      error: string;
    })
  | (WorkflowEventBase & {
      type: 'log';
      message: string;
    })
  | (WorkflowEventBase & {
      type: 'approval-requested' | 'approval-settled';
      name: string;
      dispatchId?: string;
    })
  | (WorkflowEventBase & {
      type: 'workflow-completed' | 'workflow-cancelled';
    })
  | (WorkflowEventBase & {
      type: 'workflow-failed';
      error: string;
    });

/** Ordered, JSON-safe facts captured while a workflow runs. （ワークフローの実行中に集めた、出現順の JSON にシリアライズできる記録です。） */
export type WorkflowEvent = WorkflowEventPayload & { id: string };

/**
 * Workflow kind of `TaskState`. Tracks one orchestrator run — the
 * top-level `Workflow` tool call, not its internal subagent dispatches
 * (those are routed through the regular subagent path and recorded by
 * `BackgroundTaskRegistry` when backgrounded). The `phases` array is
 * the sandbox's `getPhases()` snapshot; `currentPhase` is the head of
 * the most recent `phase()` call.
 *
 * 日本語
 * TaskState のワークフロー型です。オーケストレーターの一回の実行、つまり最上位の Workflow ツール呼び出しを追跡します。内部のサブエージェントは通常のサブエージェント経路を通り、バックグラウンドの場合は BackgroundTaskRegistry が記録します。phases 配列はサンドボックスの getPhases() のスナップショットで、currentPhase は直近の phase() 呼び出しの現在のフェーズです。
 */
export interface WorkflowTask extends TaskBase<WorkflowStatus> {
  /** Turn that registered this workflow run. （このワークフローを登録したターンです。） */
  sourceTurnId?: string;
  /** Live daemon client that originated the workflow's prompt, when known. （分かる場合に記録する、ワークフローのプロンプトを発行した接続中のデーモンクライアントです。） */
  sourceOriginatorClientId?: string;
  channelWorkflowOrigin?: ChannelWorkflowOrigin;
  sourceRef?: WorkflowSourceRef;
  workflowCalls?: WorkflowCallTrace[];
  workflowCallsTruncated?: boolean;
  kind: 'workflow';
  /** Run identifier (e.g. `wf_<8hex>`); aliased to `TaskBase.id`. （wf_<8hex> などの実行識別子です。TaskBase.id と同じ値です。） */
  runId: string;
  /** Tool call in the parent session that launched this workflow. （このワークフローを起動した、親セッションのツール呼び出しです。） */
  toolUseId?: string;
  /** Chat that owns the dispatch transcripts, including project-wide history. （各エージェントの会話記録を所有するチャットです。プロジェクト全体の履歴も含みます。） */
  parentSessionId?: string;
  /** Saved workflow definition name, when this run came from one. （保存済みの定義から実行を始めた場合の、ワークフロー定義名です。） */
  workflowName?: string;
  /** Run whose result or journal led to this attempt. （この試行のきっかけになった結果またはジャーナルを持つ実行です。） */
  sourceRunId?: string;
  /** Whether this attempt reused the journal or started from scratch. （この試行がジャーナルを再利用したか、最初から開始したかを示します。） */
  startMode?: WorkflowRunStartMode;
  /**
   * Parsed `export const meta = {...}` from the workflow script, or
   * `null` if the script had no meta declaration. The pill / dialog
   * row label falls back to `runId` when meta is null.
   *
   * 日本語
   * スクリプトの export const meta = {...} を解析した値です。宣言がなければ null になり、ステータス表示とダイアログの行ラベルには runId を使います。
   */
  meta: WorkflowMeta | null;
  status: WorkflowStatus;
  /** Whether the tool returned before this run reached a terminal state. （ワークフローが終了状態に達する前に、ツールが戻ったかを示します。） */
  isBackgrounded?: boolean;
  /** Deliver client-started foreground results through the notification queue. （クライアントが開始したフォアグラウンド実行の結果を、通知キュー経由で届けます。） */
  notifyOnCompletion?: boolean;
  /** Whether a model-visible resume may preserve background execution. （モデルに提示する再開方法で、バックグラウンド実行を引き継げるかを示します。） */
  resumeInBackground?: boolean;
  /** Title of the most recent `phase(...)` call, or `null` before the first phase. （直近の phase(...) のタイトルです。最初のフェーズより前は null です。） */
  currentPhase: string | null;
  /**
   * All phase titles seen so far (deduplicated against the previous
   * entry — matches the sandbox's `safePhase` collapse). Capped at
   * `MAX_PHASE_ENTRIES` (10_000) by the sandbox.
   *
   * 日本語
   * これまでに見た全てのフェーズのタイトルです。サンドボックスの safePhase と同様に直前の項目との重複を除き、サンドボックスが MAX_PHASE_ENTRIES（10_000）を上限とします。
   */
  phases: string[];
  /** Chronological phase entries; unlike `phases`, each revisit has a stable id. （時系列順のフェーズ項目です。phases と異なり、同じフェーズを再訪しても、各訪問に固有で変わらない ID があります。） */
  phaseVisits: WorkflowPhaseVisit[];
  /** Current phase visit used to associate newly-issued dispatches. （これから発行する実行要求と対応付ける、現在のフェーズの訪問です。） */
  currentPhaseVisitId: string | null;
  /** Dispatch-level execution graph for live UI consumers. （実行中の状態を表示する UI が使う、呼び出し単位の実行グラフです。） */
  dispatches: WorkflowDispatchTrace[];
  /** Cumulative `agent()` dispatches issued by this run. （このワークフローが発行した agent() の累積件数です。） */
  agentsDispatched: number;
  /** Cumulative `agent()` dispatches that have resolved (success or thrown). （成功または例外で終了した agent() の累積件数です。） */
  agentsCompleted: number;
  /**
   * Journaled `agent()` calls this resume ran live again — because the
   * previous run failed them, or was interrupted with them in flight. `0` for
   * a fresh run. Reported so a resume that looks like it re-did everything
   * can be told apart from one that genuinely had nothing to replay.
   *
   * Optional on read: a snapshot written before this field existed has no
   * value for it, and an old run's history is worth more than a uniform
   * shape. Treat `undefined` as `0`.
   *
   * 日本語
   * 再開時に、ジャーナルにあるものの実際に実行し直した agent() の件数です。以前の実行で失敗したか、実行中に中断した場合が該当します。新規実行では 0 です。全てを実行し直したように見える再開と、本当に再生できるものがなかった再開を区別するために報告します。
   * このフィールドの導入前のスナップショットも読み込めるよう、読み取り時には省略を許します。undefined は 0 として扱います。
   */
  agentsRespawned?: number;
  /**
   * The large-run flag, recorded the first time this run scheduled more agents
   * or projected more output tokens than its thresholds. At most one per run;
   * absent while the run stays within bounds.
   *
   * 日本語
   * 実行が初めて、エージェントの予定件数か出力トークンの推定値で閾値を超えたときに記録する大規模実行の印です。各実行に最大一つで、閾値内ならありません。
   */
  sizeWarning?: WorkflowSizeWarning;
  /** Most recent log lines from the sandbox's `getLogs()`. Capped at 100 for the UI. （サンドボックスの getLogs() が返す最近のログ行です。UI 用に 100 行まで保持します。） */
  recentLogs: string[];
  /** Ordered runtime facts used to replay this run after it settles. （実行が完了した後に再現するため、順序を保った実行時の記録です。） */
  events: WorkflowEvent[];
  /**
   * P5: cumulative output tokens spent by this run's `agent()` dispatches.
   * Mirrored from the budget's per-run spend (`runSpent()`) after each successful completion via
   * the `budgetUpdated` emitter event. Stays at `0` for runs without a
   * budget (legacy callers) and for the period between register and the
   * first dispatch settling.
   *
   * 日本語
   * P5。この実行の agent() が消費した出力トークンの累計です。成功した実行が完了するたびに budgetUpdated イベントを通して予算の runSpent() を反映します。従来のように予算を渡さない呼び出し元では 0 のままです。登録から最初の実行が完了するまでの間も 0 です。
   */
  tokensSpent: number;
  /**
   * P5: per-run token cap from `QWEN_CODE_MAX_TOKENS_PER_WORKFLOW`. `null`
   * when no cap is set — the dialog renders `tokensSpent` alone in that
   * case rather than the `M / N` form. Set at register time from
   * `budget.total` and re-affirmed by every `budgetUpdated` fire (the
   * budget's `total` is immutable so the value never changes mid-run).
   *
   * 日本語
   * P5。QWEN_CODE_MAX_TOKENS_PER_WORKFLOW による実行ごとのトークン上限です。未設定なら null で、ダイアログは M / N の形式ではなく tokensSpent だけを表示します。登録時に budget.total から設定し、budgetUpdated が発生するたびに同じ値を確認します。予算の total は不変なので実行中には変わりません。
   */
  tokenBudgetTotal: number | null;
  /**
   * P5: per-phase token attribution. Delta tokens are attributed to the
   * entry's `currentPhase` at the moment `budgetUpdated` fires. A
   * workflow that dispatches an agent before its first `phase()` call
   * accumulates that agent's tokens under a sentinel `null` phase, which
   * the UI surfaces as `(no phase)` so the share is observable rather
   * than hidden.
   *
   * 日本語
   * P5。フェーズごとのトークン集計です。増加分は budgetUpdated が発生した時点の currentPhase に加えます。最初の phase() の前に起動したエージェントのトークンは、フェーズなしを表す null に加算します。UI は見えるように (no phase) と表示します。
   */
  perPhaseTokens: Map<string | null, number>;
  /**
   * P7b: the workflow script source (verbatim, as the tool received it).
   * Used by the run-snapshot writer (so a persisted run carries its
   * script) and the save-to-disk dialog (so a completed run can be saved
   * to `.qwen/workflows/<name>.js`). Empty string for legacy callers that
   * don't supply it.
   *
   * 日本語
   * P7b。ツールが受け取ったとおりのワークフロースクリプトのソースです。スナップショットの書き出し処理が、永続化する実行にスクリプトを含めるために使います。保存ダイアログも、完了した実行を .qwen/workflows/<name>.js に保存するために使います。ソースを渡さない従来の呼び出し元では空文字です。
   */
  script: string;
  /** Original structured arguments, retained so a failed run can resume the same journal prefix. （元の構造化引数です。失敗した実行を、ジャーナルの同じ先頭部分から再開できるよう残します。） */
  args?: unknown;
  /**
   * The loaded saved-workflow path or the persisted copy of an inline script.
   * `undefined` only when an inline script could not be persisted.
   *
   * 日本語
   * 読み込んだ保存済みワークフローのパス、または保存したインラインスクリプトのコピーのパスです。インラインスクリプトを保存できなかった場合だけ undefined です。
   */
  scriptPath?: string;
  /**
   * This run's resume journal (`<projectDir>/workflows/<runId>/journal.jsonl`),
   * when the config had a `storage` to hold one. Recorded so the terminal
   * notification can point the model at the per-agent results without
   * reconstructing the path from a storage handle it does not have.
   *
   * 日本語
   * config に storage があれば、この実行の再開用ジャーナル（<projectDir>/workflows/<runId>/journal.jsonl）を記録します。終了通知はストレージのハンドルを持たなくても、パスを組み立て直さずにモデルをエージェントごとの結果へ案内できます。
   */
  journalPath?: string;
  /** Snapshot destination; the runner persists it after emitting completion. （スナップショットの保存先です。ランナーが完了を通知した後で保存します。） */
  snapshotPath?: string;
  /**
   * Failure hint naming where the authoring reference is in this session, for
   * a script the model authored. The foreground tool result carries it in the
   * run trailer; a backgrounded run has only its completion notification, so
   * it rides here. Process-local, like the notification it feeds.
   *
   * 日本語
   * モデルが書いたスクリプトの場合に、作成時の参考情報がセッションのどこにあるかを示す失敗時のヒントです。フォアグラウンドではツール結果の末尾に付き、バックグラウンドでは完了通知だけを受け取るため、ここに保持します。通知と同じくプロセス内だけで使います。
   */
  authoringHint?: string;
  /**
   * The name a name-only session may resume this run by. The runner sets it
   * only when the run's workflow name resolved, as the run started, to the
   * script the run executed: a name recorded from a path in a subdirectory,
   * one a same-named project workflow shadows, or one a retry carried over to
   * an inline copy would lead a resume to a different script. Process-local,
   * like the notification it feeds.
   *
   * 日本語
   * 名前だけを許可するセッションで再開に使う名前です。ワークフローの起動時に、その名前が実行したスクリプトそのものを指した場合だけランナーが設定します。サブディレクトリのパスから取った名前、同名のプロジェクト側のワークフローが優先される名前、再試行時にインラインのコピーへ持ち越した名前では、再開時に別のスクリプトを指します。通知と同じくプロセス内だけで使います。
   */
  resumeName?: string;
  /** Process-local approval requests; omitted from persisted snapshots. （プロセス内だけで使う承認要求です。永続化するスナップショットには含めません。） */
  pendingApprovals: readonly WorkflowApproval[];
  /** Final script return value once the run completes (success path). （成功して完了した後のスクリプトの最終戻り値です。） */
  result?: unknown;
  /** Error message on `failed` (terminal). （終了状態 failed のエラーメッセージです。） */
  error?: string;
}

/**
 * Shape callers pass to `register()`. The four `TaskBase` fields the
 * registry derives — `id`, `kind`, `outputOffset`, `notified` — are
 * omitted; everything else (including `outputFile`) is supplied by the
 * caller. `currentPhase` / `phases` / `agentsDispatched` /
 * `agentsCompleted` / `recentLogs` all default to their empty
 * counterparts at register time and become observable via subsequent
 * `onPhaseStarted` / `onAgentDispatched` / etc.
 *
 * 日本語
 * register() の引数の形です。レジストリが求める TaskBase の四つのフィールド（id、kind、outputOffset、notified）は省き、outputFile を含む残りの値は呼び出し元が渡します。currentPhase、phases、agentsDispatched、agentsCompleted、recentLogs は登録時にそれぞれの空の値になり、後続の onPhaseStarted や onAgentDispatched などを通して変化を観測できます。
 */
export type WorkflowTaskRegistration = Omit<
  TaskRegistration<WorkflowTask>,
  | 'currentPhase'
  | 'phases'
  | 'phaseVisits'
  | 'currentPhaseVisitId'
  | 'dispatches'
  | 'agentsDispatched'
  | 'agentsCompleted'
  | 'agentsRespawned'
  | 'sizeWarning'
  | 'recentLogs'
  | 'events'
  | 'tokensSpent'
  | 'tokenBudgetTotal'
  | 'perPhaseTokens'
  | 'script'
  | 'description'
  | 'pendingApprovals'
  | 'isBackgrounded'
> & {
  // Allow the caller to omit `description` — we synthesize it from
  // `meta?.name ?? runId` for symmetry with shell registry's `command`
  // synthesis.
  //
  // 日本語
  // 呼び出し元は description を省略できます。
  // シェルレジストリが command を組み立てるのと同じように、
  // meta?.name ?? runId から組み立てます。
  description?: string;
  /**
   * P5: optional per-run token cap at register time. Defaults to `null`
   * (no cap). Persists for the life of the entry — `onBudgetUpdated`
   * does NOT re-write it because the budget's `total` is immutable.
   *
   * 日本語
   * P5。登録時に指定できる実行単位のトークン上限です。既定値は上限なしを示す null です。項目がある間は保持し、予算の total は不変なので onBudgetUpdated では書き換えません。
   */
  tokenBudgetTotal?: number | null;
  /**
   * P7b: the workflow script source. Defaults to `''` when omitted (legacy
   * callers / tests). Needed for run snapshots + the save-to-disk dialog.
   *
   * 日本語
   * P7b。ワークフロースクリプトのソースです。従来の呼び出し元やテストで省いた場合は、既定で空文字です。実行のスナップショットと保存ダイアログが使います。
   */
  script?: string;
  /** Defaults to false for legacy and foreground callers. （従来の呼び出し元とフォアグラウンドの呼び出し元では、既定で false です。） */
  isBackgrounded?: boolean;
};

/** Fires when a new entry is registered. （新しい項目が登録されると通知します。） */
export type WorkflowRunRegisterCallback = (entry: WorkflowTask) => void;

/**
 * Fires whenever the entry's `status`, `currentPhase`, or dispatch
 * counts change. Symmetric with the other registries' `statusChange`
 * callback so the unified `useBackgroundTaskView` hook can subscribe
 * to all four with the same shape.
 *
 * 日本語
 * 項目の status、currentPhase、実行件数が変わるたびに通知します。ほかのレジストリの statusChange コールバックと同じ形にそろえ、共通の useBackgroundTaskView フックが四種類全てを同じ方法で購読できるようにします。
 */
export type WorkflowRunStatusChangeCallback = (entry?: WorkflowTask) => void;

/**
 * P-notif: fires once when a run reaches a terminal state worth surfacing to
 * the user — `completed` / `failed`, but NOT a user-initiated `cancel` (the
 * user already knows). The CLI wires this to the terminal-bell notification
 * service. A separate slot from `statusChangeCallback` (which the dialog's
 * `useBackgroundTaskView` owns), so the two never clobber each other.
 *
 * 日本語
 * P-notif。実行がユーザーに知らせるべき終了状態（completed または failed）に達したとき、一回だけ通知します。ユーザー自身による cancel は本人が把握しているので通知しません。CLI では端末ベルの通知サービスにつなぎます。ダイアログの useBackgroundTaskView が使う statusChangeCallback と別枠なので、互いを上書きしません。
 */
export type WorkflowRunNotificationCallback = (entry: WorkflowTask) => void;
export interface WorkflowRunCompletionMeta {
  isBackgrounded?: boolean;
  runId: string;
  status: Extract<WorkflowStatus, 'completed' | 'failed'>;
  todoWorkChainId?: string;
  sourceTurnId?: string;
}
export type WorkflowRunCompletionCallback = (
  displayText: string,
  modelText: string,
  meta: WorkflowRunCompletionMeta,
) => void;
export type WorkflowApprovalChangeCallback = (entry: WorkflowTask) => void;
export type WorkflowApprovalRequestCallback = (
  entry: WorkflowTask,
  approval: WorkflowApproval,
  args: Record<string, unknown>,
  signal: AbortSignal,
) => void | Promise<void>;

/**
 * Fires when the runner has safely persisted a terminal run's snapshot to
 * the shared store. The owning session uses this to retire its
 * unpersisted history cache: once the run exists on disk, absence from
 * the store means a deletion happened, not "not written yet".
 *
 * 日本語
 * ランナーが終了済みの実行のスナップショットを共有ストレージに保存し終えたときに通知します。所有するセッションは、未保存分の履歴キャッシュをここで片付けます。ディスクに保存した後にストレージから見つからなければ、まだ書いていないのではなく削除されたことになります。
 */
export type WorkflowSnapshotPersistedCallback = (runId: string) => void;

interface WorkflowApprovalRuntime {
  respond: AgentApprovalRequestEvent['respond'];
  requestController?: AbortController;
  releaseSource: () => void;
}

export class WorkflowRunRegistry {
  /**
   * The session runs named workflows only (`tools.workflowNameOnly`). Set by
   * the owning Config, which holds the lock; read when a notification offers
   * a resume call.
   *
   * 日本語
   * セッションを名前付きワークフローのみに制限します（tools.workflowNameOnly）。制限を保持する所有側の Config が設定し、通知が再開の呼び出しを案内するときに参照します。
   */
  private nameOnly = false;

  setNameOnly(nameOnly: boolean): void {
    this.nameOnly = nameOnly;
  }

  private readonly entries = new Map<string, WorkflowTask>();
  private readonly handles = new Map<string, WorkflowRunHandle>();
  private readonly starting = new Map<string, AbortController>();
  /** Reserved controllers of runs that start in the background. （バックグラウンドで開始処理中の実行に予約したコントローラーです。） */
  private readonly backgroundStarts = new WeakSet<AbortController>();

  private registerCallback: WorkflowRunRegisterCallback | undefined;
  private statusChangeCallback: WorkflowRunStatusChangeCallback | undefined;
  private notificationCallback: WorkflowRunNotificationCallback | undefined;
  private completionCallback: WorkflowRunCompletionCallback | undefined;
  private approvalChangeCallback: WorkflowApprovalChangeCallback | undefined;
  private approvalRequestCallback: WorkflowApprovalRequestCallback | undefined;
  private snapshotPersistedCallback:
    | WorkflowSnapshotPersistedCallback
    | undefined;
  private readonly approvalRuntimes = new Map<
    string,
    WorkflowApprovalRuntime
  >();
  private nextApprovalId = 1;
  /**
   * P5 T7: one-time usage-warning latch. The first `Workflow` tool
   * invocation per session checks `shouldShowUsageWarning()`; if true,
   * the tool prepends a one-line banner to the result describing the
   * token-budget knob (`QWEN_CODE_MAX_TOKENS_PER_WORKFLOW`) and how to
   * suppress (`skipWorkflowUsageWarning` setting). The latch flips on
   * the same call so subsequent runs are quiet. Survives `reset()` —
   * the warning is per-session, not per-clear.
   *
   * 日本語
   * P5 T7。一度だけ使用量の警告を表示します。セッション最初の Workflow ツールの呼び出しで shouldShowUsageWarning() を確認します。true なら、トークン予算の QWEN_CODE_MAX_TOKENS_PER_WORKFLOW と、表示を抑える skipWorkflowUsageWarning 設定を示す一行を結果の先頭に加えます。同じ呼び出しで表示済みにするので、二回目以降は表示しません。警告はセッション単位で、一回のクリアごとに出すものではないため、reset() 後も表示済みを維持します。
   */
  private usageWarningShown = false;

  /**
   * P5 T7: gate the one-time usage warning. Returns `true` exactly once
   * per session, flipping the latch as a side effect. Settings-level
   * suppression (`skipWorkflowUsageWarning`) is enforced upstream by
   * the caller (`WorkflowTool`) before invoking — the registry only
   * tracks session-scoped freshness.
   *
   * 日本語
   * P5 T7。使用量の警告を表示するかを判定します。セッションごとに一度だけ true を返し、そのとき表示済みにします。設定の skipWorkflowUsageWarning による抑制は、呼び出し元の WorkflowTool がこの関数より前に適用します。レジストリはセッションで初回かどうかだけを記録します。
   */
  shouldShowUsageWarning(): boolean {
    if (this.usageWarningShown) return false;
    this.usageWarningShown = true;
    return true;
  }

  setRegisterCallback(cb: WorkflowRunRegisterCallback | undefined): void {
    this.registerCallback = cb;
  }

  setStatusChangeCallback(
    cb: WorkflowRunStatusChangeCallback | undefined,
  ): void {
    this.statusChangeCallback = cb;
  }

  clearStatusChangeCallback(cb: WorkflowRunStatusChangeCallback): void {
    if (this.statusChangeCallback === cb) this.statusChangeCallback = undefined;
  }

  setNotificationCallback(
    cb: WorkflowRunNotificationCallback | undefined,
  ): void {
    this.notificationCallback = cb;
  }

  setCompletionCallback(cb: WorkflowRunCompletionCallback | undefined): void {
    this.completionCallback = cb;
  }

  hasCompletionCallback(): boolean {
    return this.completionCallback !== undefined;
  }

  setApprovalChangeCallback(
    cb: WorkflowApprovalChangeCallback | undefined,
  ): void {
    this.approvalChangeCallback = cb;
  }

  setApprovalRequestCallback(
    cb: WorkflowApprovalRequestCallback | undefined,
  ): void {
    this.approvalRequestCallback = cb;
  }

  setSnapshotPersistedCallback(
    cb: WorkflowSnapshotPersistedCallback | undefined,
  ): void {
    this.snapshotPersistedCallback = cb;
  }

  /** Called by the runner once a terminal run's snapshot is persisted. （ランナーが終了済みの実行のスナップショットを保存した後に呼び出します。） */
  notifySnapshotPersisted(runId: string): void {
    if (!this.snapshotPersistedCallback) return;
    try {
      this.snapshotPersistedCallback(runId);
    } catch (error) {
      debugLogger.error('Failed to notify snapshot persistence:', error);
    }
  }

  /** Fire the terminal-completion notification (best-effort). （可能な範囲で、実行が終了状態になったことを通知します。） */
  private emitNotification(entry: WorkflowTask): void {
    if (!this.notificationCallback) return;
    try {
      this.notificationCallback(entry);
    } catch (error) {
      debugLogger.error('Failed to emit workflow notification:', error);
    }
  }

  private emitCompletion(entry: WorkflowTask): void {
    if (
      (!entry.isBackgrounded && !entry.notifyOnCompletion) ||
      !this.completionCallback
    )
      return;
    if (entry.status !== 'completed' && entry.status !== 'failed') return;

    const statusText = entry.status === 'completed' ? 'completed' : 'failed';
    const label =
      sanitizeWorkflowText(stripAnsiAndControl(entry.description)) ||
      entry.runId;
    const prefix = entry.isBackgrounded ? 'Background workflow' : 'Workflow';
    const summary = `${prefix} "${label}" ${statusText}.`;
    const resultText =
      entry.status === 'completed'
        ? sanitizeWorkflowText(stringifyWorkflowResult(entry.result))
        : '';
    const failures = buildFailureLines(entry);
    const reported = reportedFailureLines(entry.result);
    const displayText = entry.isBackgrounded
      ? summary
      : [
          `${summary} Run ID: ${entry.runId}`,
          entry.status === 'failed'
            ? `Error: ${entry.error ?? ''}`
            : `Result: ${resultText}`,
          ...failures,
          ...reported,
        ]
          .map((block) => truncateWorkflowText(block, 4_096))
          .join('\n');
    const modelParts = [
      '<task-notification>',
      '<kind>workflow</kind>',
      `<task-id>${escapeXml(entry.runId)}</task-id>`,
      `<status>${entry.status}</status>`,
      `<summary>${prefix} "${escapeXml(label)}" ${statusText}.</summary>`,
    ];
    if (entry.status === 'completed' && entry.result !== undefined) {
      const { text: modelResult, truncated } = escapeXmlWithinBudget(
        resultText,
        MAX_COMPLETION_RESULT_CHARS,
      );
      modelParts.push(`<result>${modelResult}</result>`);
      if (truncated) {
        const snapshotHint = entry.snapshotPath
          ? `Aggregate result snapshot after finalization (if persistence succeeds): ${stripAnsiAndControl(entry.snapshotPath)}. Its result field is plain JSON, so Error, Map, and Set contents are not preserved there; its resultPreview field keeps the result as bounded display text, shown by /workflows ${entry.runId}. Result and reported-failure previews may also be truncated.`
          : `Inspect workflow run ${entry.runId} after it settles.`;
        modelParts.push(
          `<result-truncated>Preview truncated. ${escapeXml(snapshotHint)}</result-truncated>`,
        );
      }
    }
    if (entry.status === 'failed') {
      modelParts.push(
        `<result>Error: ${escapeXml(entry.error ?? '')}</result>`,
      );
    }
    // What the run cost, so the model can size the next fan-out against a
    // number instead of a guess. `agents_cached` is the resume-relevant half:
    // a resumed run whose agents all replayed spent nothing and proves it here.
    //
    // 日本語
    // 実行の消費量です。モデルが次の並列処理の規模を
    // 推測せず、実際の値で判断できます。再開に関わるのは agents_cached です。
    // 全エージェントの結果を再生できた再開では、消費量がなかったことがここで分かります。
    modelParts.push(`<usage>${escapeXml(buildUsageLine(entry))}</usage>`);
    // Which agents were lost, not just how many. A run can complete with a
    // third of its fan-out missing — the script simply saw `null` for those
    // slots — and the count alone gives the reader no way to judge whether
    // the result is thin because the work was thin or because the agents
    // failed. These are the errors the registry already recorded.
    //
    // 日本語
    // 失敗したエージェントの件数だけでなく、どのエージェントだったかも示します。
    // 並列実行の三分の一を失っても、スクリプトがそれらの枠で null を受け取り、
    // ワークフロー自体は完了する場合があります。件数だけでは、
    // 結果が少ない理由が依頼の規模かエージェントの
    // 失敗か分かりません。ここにはレジストリが記録したエラーを載せます。
    if (failures.length > 0) {
      modelParts.push(
        `<failures>${escapeXmlElementText(failures.join('\n'))}</failures>`,
      );
    }
    if (reported.length > 0) {
      modelParts.push(
        `<reported-failures>${escapeXmlElementText(reported.join('\n'))}</reported-failures>`,
      );
    }
    // The two recovery routes a backgrounded run needs and cannot reconstruct:
    // a failure needs the resume call (the script is on disk, editable before
    // the retry); a success needs the journal, because an empty-looking result
    // is far more often a script that dropped its values than a fan-out that
    // produced none.
    //
    // 日本語
    // バックグラウンド実行側では組み立て直せない二種類の復旧手掛かりです。
    // 失敗なら再開の呼び出しが必要です。スクリプトはディスクにあり、再試行前に編集できます。
    // 成功なら、結果が空に見える場合に調べるジャーナルが必要です。
    // 並列処理が何も返さなかった場合よりも、スクリプトが受け取った値を
    // 返さなかった場合の方がはるかに多いためです。
    const recovery =
      entry.status === 'failed'
        ? buildRecoveryLines(entry, this.nameOnly)
        : buildDiagnosticsLines(entry, this.nameOnly);
    if (recovery.length > 0) {
      const tag = entry.status === 'failed' ? 'recovery' : 'diagnostics';
      modelParts.push(
        `<${tag}>${escapeXmlElementText(recovery.join('\n'))}</${tag}>`,
      );
    }
    modelParts.push('</task-notification>');

    const meta: WorkflowRunCompletionMeta = {
      ...(!entry.isBackgrounded ? { isBackgrounded: false } : {}),
      runId: entry.runId,
      status: entry.status,
      todoWorkChainId: entry.todoWorkChainId,
      sourceTurnId: entry.sourceTurnId,
    };
    try {
      runOutsideAgentContext(() =>
        this.completionCallback!(
          sanitizeWorkflowText(displayText),
          sanitizeWorkflowText(modelParts.join('\n')),
          meta,
        ),
      );
    } catch (error) {
      debugLogger.error('Failed to emit workflow completion:', error);
    }
  }

  /**
   * Hold a run id for a workflow whose start is still in flight — the
   * runner reserves before it loads the script and replays the journal,
   * and only `register`s once both succeeded. The reservation is what
   * makes the id visible to liveness and cancel checks during that
   * window; the returned controller is the run's own.
   *
   * 日本語
   * 開始処理が進行中のワークフローの実行 ID を予約します。ランナーは、スクリプトの読み込みとジャーナルの再生より前に予約し、両方が成功した時点で register します。この間も、プロセスの稼働確認やキャンセルの処理から ID が見えるのは予約があるためです。返すコントローラーは実行自身のものです。
   */
  reserveStart(
    runId: string,
    createController: () => AbortController,
    options: { background?: boolean } = {},
  ): AbortController {
    const refusal = this.describeLiveRun(runId);
    if (refusal) throw new Error(refusal);
    const controller = createController();
    this.starting.set(runId, controller);
    if (options.background) this.backgroundStarts.add(controller);
    return controller;
  }

  /**
   * Why a run id cannot be started again yet, or `undefined` when it can. A
   * second start under a live id would run two copies of its agents against
   * one journal, so each case says what to do instead of only that it is
   * taken.
   *
   * 日本語
   * 実行 ID をまだ再利用できない理由を返します。再利用できるなら undefined です。実行中の ID で二回目の開始を許すと、同じジャーナルで二組のエージェントが動きます。各ケースで、単に使用中と示すだけでなく、どう対処するかを伝えます。
   */
  private describeLiveRun(runId: string): string | undefined {
    const twoCopies =
      'Starting it again now would run two copies of its agents against the same journal';
    if (this.starting.has(runId)) {
      return `Workflow run ${runId} is already starting. Wait for that start to settle before resuming it.`;
    }
    const existing = this.entries.get(runId);
    if (existing && isActiveWorkflowStatus(existing.status)) {
      // Only a run that has finished pausing can be resumed (`resume()`
      // wants `paused`), so a run still on its way there is told to wait.
      //
      // 日本語
      // 再開できるのは一時停止が完了した実行だけです。resume() は paused を要求するため、
      // 一時停止に移行中の実行には、完了まで待つよう伝えます。
      if (existing.status === 'pausing') {
        return `Workflow run ${runId} is pausing, not finished. ${twoCopies}: wait for it to pause and resume it from /workflows, or cancel it there and wait for it to exit.`;
      }
      return existing.status === 'paused'
        ? `Workflow run ${runId} is paused, not finished. ${twoCopies}: resume it from /workflows, or cancel it there and wait for it to exit.`
        : `Workflow run ${runId} is still running. ${twoCopies}: cancel it from /workflows first, or wait for it to settle.`;
    }
    if (this.handles.has(runId)) {
      return `Workflow run ${runId} is not running but its run has not exited yet. ${twoCopies}: wait for it to exit.`;
    }
    return undefined;
  }

  releaseStart(runId: string, controller: AbortController): void {
    if (this.starting.get(runId) === controller) this.starting.delete(runId);
  }

  isStarting(runId: string): boolean {
    return this.starting.has(runId);
  }

  /**
   * Run ids reserved by `reserveStart` and not yet registered. A session
   * reports these as active-work holds: `list()` has no entry for the
   * starting window, and a daemon that judged the session idle from
   * `list()` alone would close it and abort the start under the client
   * that just asked for it.
   *
   * 日本語
   * reserveStart で予約し、まだ登録していない実行 ID です。セッションは、これらを処理中として報告します。開始中は list() に項目がないため、デーモンが list() だけからアイドルと判定すると、クライアントが開始を要求した直後にセッションを閉じ、その処理を中断してしまいます。
   */
  listStartingRunIds(): string[] {
    return [...this.starting.keys()];
  }

  /**
   * Cancel a run that has been reserved but not yet registered. Aborts
   * the reserved controller only — the reservation itself is the
   * runner's to release, in its start-failure path, exactly as after
   * `abortAll`. Returns `false` when nothing is starting under `runId`,
   * so a caller can fall through to the registered-entry route.
   *
   * 日本語
   * 予約済みで未登録の実行をキャンセルします。予約したコントローラーだけを中断します。予約自体は、abortAll の後と同じくランナーが開始失敗の経路で解除します。runId で開始中の処理がなければ false を返し、呼び出し元は登録済みの項目を扱う経路に進めます。
   */
  cancelStarting(runId: string): boolean {
    const controller = this.starting.get(runId);
    if (!controller) return false;
    try {
      controller.abort();
    } catch (error) {
      debugLogger.error('Failed to abort a starting workflow:', error);
    }
    return true;
  }

  /**
   * Register a new run. Mutates the registration in place to graduate
   * it to a `WorkflowTask` (sets `id`, `kind`, derived counters), so
   * callers can keep using their local reference post-register and
   * observers see updates without an extra `get()`.
   *
   * 日本語
   * 新しい実行を登録します。id、kind、派生するカウンターを設定し、登録情報をその場で WorkflowTask にします。呼び出し元は登録後も手元の参照を使え、監視側も get() を追加で呼ばずに更新を受け取れます。
   */
  register(
    registration: WorkflowTaskRegistration,
    startController?: AbortController,
  ): WorkflowTask {
    const existing = this.entries.get(registration.runId);
    const reservedController = this.starting.get(registration.runId);
    if (
      (existing && isActiveWorkflowStatus(existing.status)) ||
      this.handles.has(registration.runId) ||
      (reservedController !== undefined &&
        reservedController !== startController)
    ) {
      throw new Error(`Workflow run ${registration.runId} is already active.`);
    }
    if (reservedController === startController) {
      this.starting.delete(registration.runId);
    }
    const entry = registration as WorkflowTask;
    entry.id = registration.runId;
    entry.kind = 'workflow';
    entry.outputOffset = 0;
    entry.notified = false;
    entry.isBackgrounded = registration.isBackgrounded ?? false;
    entry.todoWorkChainId ??= todoWorkChainContext.getStore();
    const invocation = getInvocationContext();
    entry.channelWorkflowOrigin = getChannelWorkflowOrigin();
    entry.sourceTurnId ??= invocation?.promptId ?? promptIdContext.getStore();
    if (
      invocation?.originatorClientId &&
      invocation.promptId === entry.sourceTurnId
    ) {
      entry.sourceOriginatorClientId = invocation.originatorClientId;
    }
    entry.currentPhase = null;
    entry.phases = [];
    entry.phaseVisits = [];
    entry.currentPhaseVisitId = null;
    entry.dispatches = [];
    entry.workflowCalls = [];
    entry.workflowCallsTruncated = false;
    entry.agentsDispatched = 0;
    entry.agentsCompleted = 0;
    entry.agentsRespawned = 0;
    delete entry.sizeWarning;
    entry.recentLogs = [];
    entry.events = [];
    entry.tokensSpent = 0;
    // Preserve a caller-supplied cap; default to "no cap" otherwise.
    // Note: the registration's optional `tokenBudgetTotal` shape is the
    // sole way to seed this — `onBudgetUpdated` only mirrors mid-run
    // updates, never the initial value.
    //
    // 日本語
    // 呼び出し元が指定した上限を保持します。指定がなければ上限なしにします。
    // 初期値を指定できるのは、登録情報の省略可能な tokenBudgetTotal だけです。
    // onBudgetUpdated は実行途中の更新だけを反映し、
    // 初期値は設定しません。
    if (entry.tokenBudgetTotal === undefined) {
      entry.tokenBudgetTotal = null;
    }
    entry.perPhaseTokens = new Map();
    entry.pendingApprovals = [];
    // P7b: default the script source so the snapshot writer + save dialog
    // always have a (possibly empty) string to work with.
    //
    // 日本語
    // P7b。スクリプトのソースに既定値を用意し、
    // スナップショットの書き出しと保存ダイアログが、空の場合も文字列を受け取れるようにします。
    if (entry.script === undefined) entry.script = '';
    if (!entry.description) {
      entry.description = entry.meta?.name ?? entry.runId;
    }
    this.entries.set(entry.runId, entry);
    debugLogger.info(`Registered workflow run: ${entry.runId}`);

    if (this.registerCallback) {
      try {
        this.registerCallback(entry);
      } catch (error) {
        debugLogger.error('Failed to emit register callback:', error);
      }
    }
    this.emitStatusChange(entry);
    return entry;
  }

  attachHandle(handle: WorkflowRunHandle): void {
    const status = this.entries.get(handle.runId)?.status;
    if (status && isActiveWorkflowStatus(status)) {
      this.handles.set(handle.runId, handle);
    }
  }

  pause(runId: string): boolean {
    const entry = this.entries.get(runId);
    const handle = this.handles.get(runId);
    if (!entry?.isBackgrounded || entry.status !== 'running' || !handle) {
      return false;
    }
    return handle.pause();
  }

  resume(runId: string): boolean {
    const entry = this.entries.get(runId);
    const handle = this.handles.get(runId);
    if (!entry || entry.status !== 'paused' || !handle) return false;
    return handle.resume();
  }

  onDispatchStateChange(runId: string, state: WorkflowDispatchState): void {
    const entry = this.entries.get(runId);
    if (!entry || isTerminalWorkflowStatus(entry.status)) return;
    if (state === 'pausing' && entry.status !== 'running') return;
    if (state === 'paused' && entry.status !== 'pausing') return;
    if (state === 'running' && entry.status !== 'paused') return;
    entry.status = state;
    this.emitStatusChange(entry);
  }

  getHandle(runId: string): WorkflowRunHandle | undefined {
    return this.handles.get(runId);
  }

  releaseHandle(runId: string, handle: WorkflowRunHandle): void {
    if (this.handles.get(runId) !== handle) return;
    this.handles.delete(runId);
    this.evictTerminal();
  }

  bridgeApprovalEvents(
    runId: string,
    emitter: AgentEventEmitter,
    dispatchId?: string,
    expectedEntry?: WorkflowTask,
  ): () => void {
    const ownedApprovalIds = new Set<string>();
    const seenSources = new Set<string>();
    const isCurrentEntry = () =>
      expectedEntry === undefined || this.entries.get(runId) === expectedEntry;
    const onStart = (event: AgentStartEvent) => {
      if (!isCurrentEntry() || !dispatchId) return;
      const entry = this.entries.get(runId);
      const dispatch = entry?.dispatches.find(({ id }) => id === dispatchId);
      if (!entry || !dispatch || dispatch.subagentId) return;
      dispatch.subagentId = event.subagentId;
      this.emitStatusChange(entry);
    };
    const onWaiting = (event: AgentApprovalRequestEvent) => {
      if (!isCurrentEntry()) return;
      if (dispatchId) {
        const dispatch = this.entries
          .get(runId)
          ?.dispatches.find(({ id }) => id === dispatchId);
        if (dispatch && !dispatch.subagentId) {
          dispatch.subagentId = event.subagentId;
        }
      }
      const sourceKey = JSON.stringify([event.subagentId, event.callId]);
      if (seenSources.has(sourceKey)) {
        debugLogger.warn(
          `Workflow approval re-emission dropped (source still latched): ${runId}/${sourceKey}`,
        );
        return;
      }
      seenSources.add(sourceKey);
      const parked = this.parkPendingApproval(runId, event, dispatchId, () =>
        seenSources.delete(sourceKey),
      );
      if (parked === 'duplicate') {
        seenSources.delete(sourceKey);
        return;
      }
      if (parked === 'rejected') {
        seenSources.delete(sourceKey);
        this.rejectResponder(event.respond);
        return;
      }
      ownedApprovalIds.add(parked);
    };
    const onResult = (event: AgentToolResultEvent) => {
      if (!isCurrentEntry()) return;
      this.clearPendingApproval(
        runId,
        event.subagentId,
        event.callId,
        event.timestamp,
      );
    };
    emitter.on(AgentEventType.START, onStart);
    emitter.on(AgentEventType.TOOL_WAITING_APPROVAL, onWaiting);
    emitter.on(AgentEventType.TOOL_RESULT, onResult);
    return () => {
      emitter.off(AgentEventType.START, onStart);
      emitter.off(AgentEventType.TOOL_WAITING_APPROVAL, onWaiting);
      emitter.off(AgentEventType.TOOL_RESULT, onResult);
      if (!isCurrentEntry()) return;
      this.rejectPendingApprovals(runId, (approval) =>
        ownedApprovalIds.has(approval.approvalId),
      );
    };
  }

  async resolvePendingApproval(
    runId: string,
    approvalId: string,
    outcome: ToolConfirmationOutcome,
    payload?: ToolConfirmationPayload,
  ): Promise<boolean> {
    const entry = this.entries.get(runId);
    if (!entry) return false;
    const approval = entry.pendingApprovals.find(
      (candidate) => candidate.approvalId === approvalId,
    );
    if (!approval) return false;
    this.appendApprovalEvent(entry, approval, 'approval-settled', Date.now());
    entry.pendingApprovals = entry.pendingApprovals.filter(
      (candidate) => candidate !== approval,
    );
    const runtime = this.releaseApprovalRuntime(approvalId);
    this.emitApprovalChange(entry);
    if (!runtime) return false;
    const normalized = normalizeWorkflowApprovalOutcome(outcome);
    try {
      await runtime.respond(
        normalized,
        normalized === outcome ? payload : undefined,
      );
    } catch (error) {
      debugLogger.error(
        `Failed to resolve workflow approval ${runId}/${approvalId}:`,
        error,
      );
      this.fail(
        runId,
        `Failed to resolve workflow approval: ${approvalId}`,
        Date.now(),
      );
      try {
        (this.handles.get(runId) ?? entry.abortController).abort();
      } catch (abortError) {
        debugLogger.error(
          'Failed to abort workflow after approval error:',
          abortError,
        );
      }
      return false;
    }
    return true;
  }

  clearPendingApproval(
    runId: string,
    subagentId: string,
    callId: string,
    at = Date.now(),
  ): boolean {
    const entry = this.entries.get(runId);
    const approval = entry?.pendingApprovals.find(
      (candidate) =>
        candidate.subagentId === subagentId && candidate.callId === callId,
    );
    if (!entry || !approval) return false;
    this.appendApprovalEvent(entry, approval, 'approval-settled', at);
    entry.pendingApprovals = entry.pendingApprovals.filter(
      (candidate) => candidate !== approval,
    );
    this.releaseApprovalRuntime(approval.approvalId);
    this.emitApprovalChange(entry);
    return true;
  }

  private parkPendingApproval(
    runId: string,
    event: AgentApprovalRequestEvent,
    dispatchId: string | undefined,
    releaseSource: () => void,
  ): string | 'duplicate' | 'rejected' {
    const entry = this.entries.get(runId);
    // A change callback only repaints the "needs approval" badge; it cannot
    // answer the request. Requiring a real responder is what keeps a parked
    // approval from waiting forever on a badge-only host.
    //
    // 日本語
    // 変更コールバックは「needs approval」の表示を更新するだけで、
    // 要求には応答できません。実際に応答できる経路を必須にすることで、
    // 表示だけを行うホストで保留した承認が待ち続けることを防ぎます。
    if (
      !entry ||
      !isActiveWorkflowStatus(entry.status) ||
      !this.approvalRequestCallback
    ) {
      debugLogger.warn(
        `Workflow approval rejected for ${runId}/${event.callId}: entry missing, not active, or no host responder`,
      );
      return 'rejected';
    }
    if (
      entry.pendingApprovals.some(
        (approval) =>
          approval.subagentId === event.subagentId &&
          approval.callId === event.callId,
      )
    ) {
      return 'duplicate';
    }
    if (entry.pendingApprovals.length >= MAX_PENDING_WORKFLOW_APPROVALS) {
      debugLogger.warn(
        `Workflow approval rejected for ${runId}/${event.callId}: pending limit (${MAX_PENDING_WORKFLOW_APPROVALS}) reached`,
      );
      return 'rejected';
    }
    const confirmationDetails = restrictWorkflowConfirmationDetails(
      event.confirmationDetails,
    );
    if (
      !confirmationDetails ||
      event.name.length +
        event.description.length +
        JSON.stringify(confirmationDetails).length >
        MAX_WORKFLOW_APPROVAL_DISPLAY_CHARS
    ) {
      debugLogger.warn(
        `Workflow approval rejected for ${runId}/${event.callId}: unsupported type (${event.confirmationDetails.type}) or payload exceeds ${MAX_WORKFLOW_APPROVAL_DISPLAY_CHARS} chars`,
      );
      return 'rejected';
    }
    const approvalId = `wfap_${this.nextApprovalId++}`;
    const approval: WorkflowApproval = {
      approvalId,
      subagentId: event.subagentId,
      callId: event.callId,
      name: event.name,
      description: event.description,
      confirmationDetails,
      at: event.timestamp,
    };
    const approvalRequestCallback = this.approvalRequestCallback;
    const requestController = new AbortController();
    this.approvalRuntimes.set(approvalId, {
      respond: event.respond,
      requestController,
      releaseSource,
    });
    entry.pendingApprovals = [...entry.pendingApprovals, approval];
    this.appendEvent(entry, {
      type: 'approval-requested',
      at: approval.at,
      name: approval.name,
      ...(dispatchId ? { dispatchId } : {}),
    });
    this.emitApprovalChange(entry);
    if (requestController && !requestController.signal.aborted) {
      try {
        const request = approvalRequestCallback(
          entry,
          approval,
          event.args,
          requestController.signal,
        );
        void Promise.resolve(request).catch((error) => {
          debugLogger.error('Workflow approval channel failed:', error);
          return this.resolvePendingApproval(
            runId,
            approvalId,
            ToolConfirmationOutcome.Cancel,
          );
        });
      } catch (error) {
        debugLogger.error('Workflow approval channel failed:', error);
        this.appendApprovalEvent(
          entry,
          approval,
          'approval-settled',
          Date.now(),
        );
        entry.pendingApprovals = entry.pendingApprovals.filter(
          (candidate) => candidate.approvalId !== approvalId,
        );
        this.releaseApprovalRuntime(approvalId);
        this.emitApprovalChange(entry);
        return 'rejected';
      }
    }
    return approvalId;
  }

  /**
   * Append a phase title. Mirrors the sandbox's `safePhase` collapse:
   * a phase identical to the most recent entry is treated as the same
   * phase and not re-appended. `currentPhase` is set unconditionally.
   *
   *
   * 日本語
   * フェーズのタイトルを追記します。サンドボックスの safePhase と同様に、直前の項目と同じタイトルは同一フェーズとみなし、再度追記しません。currentPhase はこの判定にかかわらず設定します。
   * runId は更新する実行、rawTitle はサンドボックスの phase() に渡されたタイトルです。
   * @param runId    the run to update
   * @param rawTitle the phase title from the sandbox `phase()` call
   */
  onPhaseStarted(runId: string, rawTitle: string, at = Date.now()): void {
    const entry = this.entries.get(runId);
    if (!entry || !isActiveWorkflowStatus(entry.status)) return;
    // Script-derived titles reach persisted snapshots and TUI rendering:
    // normalize at this registry boundary like every sibling string.
    //
    // 日本語
    // スクリプトに由来するタイトルは、永続化するスナップショットと TUI の表示に使います。
    // ほかの文字列と同じように、このレジストリの境界で正規化します。
    const title = stripAnsiAndControl(rawTitle).slice(0, 200) || 'phase';
    entry.currentPhase = title;
    const last = entry.phases[entry.phases.length - 1];
    if (last !== title) {
      entry.phases.push(title);
      const priorVisit = entry.phaseVisits[entry.phaseVisits.length - 1];
      if (priorVisit && priorVisit.endedAt === undefined) {
        this.closeCurrentPhase(entry, at);
      }
      const index = entry.phaseVisits.length;
      const visit: WorkflowPhaseVisit = {
        id: `phase-${index + 1}`,
        index,
        title,
        startedAt: at,
      };
      entry.phaseVisits.push(visit);
      entry.currentPhaseVisitId = visit.id;
      this.appendEvent(entry, {
        type: 'phase-started',
        at,
        phaseVisitId: visit.id,
        title,
      });
    }
    this.emitStatusChange(entry);
  }

  onDispatchQueued(runId: string, event: WorkflowDispatchQueued): void {
    const entry = this.entries.get(runId);
    if (!entry || !isActiveWorkflowStatus(entry.status)) return;
    if (entry.dispatches.some((dispatch) => dispatch.id === event.id)) return;
    const fallbackLabel = `Agent ${entry.dispatches.length + 1}`;
    entry.dispatches.push({
      ...(event.stepId !== undefined ? { stepId: event.stepId } : {}),
      ...(event.workflowCallId ? { workflowCallId: event.workflowCallId } : {}),
      id: event.id,
      phaseVisitId: entry.currentPhaseVisitId,
      label:
        stripAnsiAndControl(event.label ?? '').slice(0, 200) || fallbackLabel,
      prompt: stripAnsiAndControl(event.prompt).slice(0, 4_096),
      status: event.cached ? 'cached' : 'queued',
      dependsOn: Array.from(new Set(event.dependsOn)).filter((id) =>
        entry.dispatches.some((dispatch) => dispatch.id === id),
      ),
      queuedAt: event.queuedAt,
      ...(event.cached ? { endedAt: event.queuedAt } : {}),
    });
    this.appendEvent(entry, {
      type: 'dispatch-queued',
      at: event.queuedAt,
      dispatchId: event.id,
    });
    if (event.cached) {
      this.appendEvent(entry, {
        type: 'dispatch-cached',
        at: event.queuedAt,
        dispatchId: event.id,
      });
    }
    this.emitStatusChange(entry);
  }

  onWorkflowCallUpdated(runId: string, call: WorkflowCallTrace): void {
    const entry = this.entries.get(runId);
    if (!entry || !isActiveWorkflowStatus(entry.status)) return;
    const calls = (entry.workflowCalls ??= []);
    const existing = calls.find(({ id }) => id === call.id);
    if (existing && existing.status !== 'running') return;
    if (!existing && calls.length >= MAX_WORKFLOW_CALL_TRACES) {
      this.onWorkflowCallsTruncated(runId);
      return;
    }
    const record = {
      ...call,
      ...(call.workflowName
        ? { workflowName: stripAnsiAndControl(call.workflowName).slice(0, 256) }
        : {}),
      ...(call.error
        ? { error: stripAnsiAndControl(call.error).slice(0, 4_096) }
        : {}),
    };
    if (existing) Object.assign(existing, record);
    else calls.push(record);
    this.emitStatusChange(entry);
  }

  onWorkflowCallsTruncated(runId: string): void {
    const entry = this.entries.get(runId);
    if (!entry || entry.workflowCallsTruncated) return;
    entry.workflowCallsTruncated = true;
    this.emitStatusChange(entry);
  }

  onDispatchStarted(runId: string, dispatchId: string, at = Date.now()): void {
    const entry = this.entries.get(runId);
    const dispatch = entry?.dispatches.find(({ id }) => id === dispatchId);
    if (!entry || !dispatch || dispatch.status !== 'queued') return;
    dispatch.status = 'running';
    dispatch.startedAt = at;
    this.appendEvent(entry, {
      type: 'dispatch-started',
      at,
      dispatchId,
    });
    this.emitStatusChange(entry);
  }

  onDispatchSettled(
    runId: string,
    dispatchId: string,
    error?: string,
    at = Date.now(),
    cancelRequested = false,
  ): void {
    const entry = this.entries.get(runId);
    const dispatch = entry?.dispatches.find(({ id }) => id === dispatchId);
    if (!entry || !dispatch || dispatch.endedAt !== undefined) return;
    const shouldRecordEvent = isActiveWorkflowStatus(entry.status);
    dispatch.status =
      entry.status === 'cancelled' || cancelRequested
        ? 'cancelled'
        : error !== undefined
          ? 'failed'
          : dispatch.status === 'cached'
            ? 'cached'
            : 'completed';
    dispatch.endedAt = at;
    if (error !== undefined && dispatch.status !== 'cancelled')
      dispatch.error = stripAnsiAndControl(error).slice(0, 4_096);
    if (!shouldRecordEvent) {
      this.emitStatusChange(entry);
      return;
    }
    if (dispatch.status === 'failed') {
      this.appendEvent(entry, {
        type: 'dispatch-failed',
        at,
        dispatchId,
        error: dispatch.error || 'Dispatch failed.',
      });
    } else {
      this.appendEvent(entry, {
        type:
          dispatch.status === 'cached'
            ? 'dispatch-cached'
            : dispatch.status === 'cancelled'
              ? 'dispatch-cancelled'
              : 'dispatch-completed',
        at,
        dispatchId,
      });
    }
    this.emitStatusChange(entry);
  }

  /** Record one sandbox log line without forcing a TUI redraw per line. （サンドボックスのログを一行記録します。一行ごとには TUI を再描画しません。） */
  onLogAppended(runId: string, line: string, at = Date.now()): void {
    const entry = this.entries.get(runId);
    // Mirrors setRecentLogs's 'cancelled' allowance: a dialog cancel flips
    // the status before the sandbox's run-end flush fires its last mirror
    // lines, and the two persisted log projections must keep agreeing.
    //
    // 日本語
    // setRecentLogs が 'cancelled' を受け入れるのと同じ扱いです。
    // ダイアログからキャンセルすると、サンドボックスが終了時に残りのログを反映する前に状態が切り替わります。
    // 状態が切り替わった後も、永続化する二種類のログ表示の内容を一致させます。
    if (
      !entry ||
      (!isActiveWorkflowStatus(entry.status) && entry.status !== 'cancelled')
    )
      return;
    const message = stripAnsiAndControl(line).slice(0, 4_096);
    if (entry.recentLogs.length === 100) {
      entry.recentLogs.shift();
      const firstLog = entry.events.findIndex((event) => event.type === 'log');
      if (firstLog >= 0) entry.events.splice(firstLog, 1);
    }
    entry.recentLogs.push(message);
    this.appendEvent(entry, { type: 'log', at, message });
  }

  /** Cumulative dispatch counter — incremented before each `agent()` call resolves. （実行要求の累積カウンターです。各 agent() の呼び出しが解決する前に増やします。） */
  onAgentDispatched(runId: string): void {
    const entry = this.entries.get(runId);
    if (!entry || !isActiveWorkflowStatus(entry.status)) return;
    entry.agentsDispatched++;
    this.emitStatusChange(entry);
  }

  /** Cumulative completion counter — incremented after each `agent()` call settles. （完了の累積カウンターです。各 agent() の呼び出しが確定してから増やします。） */
  onAgentCompleted(runId: string): void {
    const entry = this.entries.get(runId);
    // No status gate: the runner's `finally` aborts the controller after
    // EVERY settlement (completed / failed / cancelled alike), so
    // dispatches in flight at settlement always drain after the terminal
    // status is set — regardless of which terminal it is. Gating the
    // drain to `cancelled` alone froze completed / failed counters
    // mid-drain (e.g. a run that fire-and-forget'd 2 of 5 dispatches
    // permanently showing 3/5 agents). The cap is the only guard needed.
    //
    // 日本語
    // 状態では制限しません。ランナーの finally は、実行が終了した後でコントローラーを中断します。
    // completed、failed、cancelled のどの場合も同じです。
    // その時点で進行中の処理は、終了状態の種類にかかわらず、
    // 終了状態を設定した後に完了します。
    // この完了処理を cancelled に限定すると、completed と failed の件数が途中で止まります。
    // たとえば五件のうち二件の結果を待たなかった実行が、
    // いつまでも 3/5 件と表示されます。件数の上限を確認するだけで十分です。
    if (!entry || entry.agentsCompleted >= entry.agentsDispatched) return;
    entry.agentsCompleted++;
    this.emitStatusChange(entry);
  }

  /**
   * A resume re-ran a call the journal already knew about. Counted for the
   * usage line and written to the log the user reads in `/workflows`, because
   * "why is it running that agent again?" is the first question a resume
   * raises and the journal alone cannot answer it out loud.
   *
   * 日本語
   * 再開時に、ジャーナルがすでに記録している呼び出しを実行し直したことを記録します。使用量の表示用に件数に加え、ユーザーが /workflows で読むログにも書きます。再開時に最初に生じる「なぜそのエージェントをもう一度実行するのか」という疑問には、ジャーナルだけでは答えが表示されないためです。
   */
  onResumeRespawn(runId: string, line: string): void {
    const entry = this.entries.get(runId);
    if (
      !entry ||
      (!isActiveWorkflowStatus(entry.status) && entry.status !== 'cancelled')
    )
      return;
    entry.agentsRespawned = (entry.agentsRespawned ?? 0) + 1;
    this.onLogAppended(runId, line);
  }

  /**
   * Record the large-run flag. Returns whether it was recorded: a run is
   * flagged at most once, and only while it is still active — a warning for a
   * run that already settled would ask the user to stop something stopped.
   *
   * 日本語
   * 大規模な実行の印を記録し、実際に記録したかを返します。印を付けるのは、一回の実行につき一度だけで、実行が有効な間に限ります。すでに終了したものに警告を出すと、止まった実行を停止するよう求めることになります。
   */
  onSizeWarning(runId: string, warning: WorkflowSizeWarning): boolean {
    const entry = this.entries.get(runId);
    if (
      !entry ||
      entry.sizeWarning !== undefined ||
      !isActiveWorkflowStatus(entry.status)
    ) {
      return false;
    }
    entry.sizeWarning = warning;
    this.onLogAppended(
      runId,
      formatWorkflowSizeWarningLog(warning),
      warning.at,
    );
    this.emitStatusChange(entry);
    return true;
  }

  /**
   * P5: mirror a `budgetUpdated` emitter event into the entry. Attributes
   * the cumulative delta (`spent - entry.tokensSpent`) to the entry's
   * `currentPhase`. Per-phase attribution is best-effort: agents in
   * flight when the script issues a new `phase()` will attribute their
   * tokens to whichever phase was current when `budgetUpdated` fires —
   * the orchestrator fires immediately after `agentCompleted`, so the
   * race window is bounded but not zero. Tasks before the first
   * `phase()` call attribute to the sentinel `null` key.
   *
   * 日本語
   * P5。budgetUpdated イベントを項目に反映します。累積値の差分 spent - entry.tokensSpent を currentPhase に加えます。フェーズ別の値は概算です。スクリプトが新たに phase() を呼んだときに実行中だったエージェントのトークンは、budgetUpdated の時点でのフェーズに入ります。オーケストレーターは agentCompleted の直後に budgetUpdated を送るので、競合の時間は限定されますが、ゼロではありません。最初の phase() より前の処理は、フェーズなしを示す null のキーに割り当てます。
   */
  onBudgetUpdated(runId: string, spent: number, total: number | null): void {
    const entry = this.entries.get(runId);
    // Symmetric with `onAgentCompleted`: dispatches in flight at
    // settlement still drain afterwards for EVERY terminal status (the
    // runner's `finally` aborts the controller after every settlement,
    // and the production dispatch reports tokens in a `finally`), and
    // their burn keeps mirroring into `tokensSpent` so the live entry's
    // completed-agent count and token total stay consistent. The
    // persisted snapshot and telemetry event are a best-effort
    // projection frozen at settlement — the runner captures both
    // before its first await, ahead of the in-flight drain — so they
    // may read lower than this entry.
    //
    // 日本語
    // onAgentCompleted と同様に、実行状態が確定した時点で動いていたエージェントは、
    // どの終了状態でも、その後に処理を終えます。
    // ランナーは終了後に必ず finally でコントローラーを中断し、
    // 本番のエージェント実行は finally でトークン数を報告します。
    // 追加の消費を tokensSpent に反映し続け、
    // 現在の項目の完了件数とトークン総数の整合性を保ちます。
    // 保存済みスナップショットとテレメトリイベントは、完了時点の状態を
    // 可能な範囲で記録したものです。ランナーは最初の await より前で、
    // 進行中のエージェントの片付けを待たずに両方を取得するため、
    // 現在のレジストリ項目より小さい値になる場合があります。
    if (!entry) return;
    const delta = spent - entry.tokensSpent;
    const totalChanged = entry.tokenBudgetTotal !== total;
    // P5 R1 (#8): skip the statusChange emit when nothing observable
    // changed. The orchestrator fires `budgetUpdated` after EVERY
    // successful dispatch — including dispatches whose subagent
    // reported `outputTokens === 0` (early failures, fast no-op
    // responses). Those produce a no-delta call here; firing the
    // UI re-render anyway burns frames for no visible effect.
    //
    // 日本語
    // P5 R1（指摘 8）。観測できる変化がなければ statusChange を通知しません。
    // オーケストレーターは実行が成功して終了するたびに budgetUpdated を送ります。
    // サブエージェントが outputTokens === 0 を報告するケースも含みます。
    // 早期の失敗や、何もしないまますぐに完了する応答が該当します。
    // その場合、この関数に渡る差分は 0 です。それでも UI を再描画すると、
    // 表示が変わらないのに描画の処理時間を使います。
    if (delta <= 0 && !totalChanged) return;
    if (delta > 0) {
      const key = entry.currentPhase;
      const prior = entry.perPhaseTokens.get(key) ?? 0;
      entry.perPhaseTokens.set(key, prior + delta);
    }
    entry.tokensSpent = spent;
    // `total` is immutable on the budget, but mirror it defensively so
    // a stale register-time value can't drift if the caller wires a
    // budget without seeding `tokenBudgetTotal`.
    //
    // 日本語
    // 予算の total は不変ですが、念のため現在の値を反映します。
    // 呼び出し元が tokenBudgetTotal の初期値を渡さず予算だけを接続した場合も、
    // 登録時の古い値とのずれを防ぎます。
    entry.tokenBudgetTotal = total;
    this.emitStatusChange(entry);
  }

  /**
   * Replace the recent-log tail. The sandbox owns the source-of-truth
   * `getLogs()` array; we mirror it here for the UI so the dialog
   * doesn't have to thread a sandbox reference. Capped at 100 entries
   * (the tail) so a chatty workflow doesn't bloat the registry.
   *
   * R7 (wenshao): allowed after a `'cancelled'` transition too. The
   * dialog-initiated cancel path calls `registry.cancel()` first
   * (status flips to `'cancelled'` synchronously), then the abort
   * propagates to the tool's catch arm which calls `setRecentLogs`.
   * Without this, dialog-cancelled runs always showed an empty Logs
   * section. `'completed'` / `'failed'` are still rejected — those
   * terminal states ARE final (no late-arriving logs to absorb).
   *
   * 日本語
   * 最近のログの末尾を置き換えます。正本はサンドボックスの getLogs() 配列です。ダイアログがサンドボックスへの参照を受け渡さずに済むよう、UI 向けにここで反映します。ログが多いワークフローでレジストリが膨らまないよう、末尾 100 件に制限します。
   * R7（wenshao）。'cancelled' に遷移した後も受け入れます。ダイアログからキャンセルすると、先に registry.cancel() が呼ばれ、状態が同期的に 'cancelled' に切り替わります。次に中断がツールの catch まで伝わり、setRecentLogs が呼ばれます。キャンセル後を受け入れなければ、ダイアログからキャンセルした実行の Logs 欄は常に空になります。'completed' と 'failed' の状態では引き続き拒否します。この二つは確定済みで、後から取り込むログはありません。
   */
  setRecentLogs(runId: string, logs: readonly string[]): void {
    const entry = this.entries.get(runId);
    if (!entry) return;
    if (!isActiveWorkflowStatus(entry.status) && entry.status !== 'cancelled')
      return;
    const tail = logs.length > 100 ? logs.slice(-100) : Array.from(logs);
    entry.recentLogs = tail.map((line) =>
      stripAnsiAndControl(line).slice(0, 4_096),
    );
    // The sandbox buffer tail is the run's final log account: nested merges
    // reach it via appendLog without re-emitting, and the overflow sentinel
    // can be pushed without emission, so the live-mirrored 'log' window can
    // disagree with it in membership AND order. Rebuild the window from the
    // same tail so the two persisted log projections keep agreeing.
    //
    // 日本語
    // サンドボックスのバッファの末尾が実行の最終ログです。入れ子のログは再通知せず appendLog で結合し、
    // 上限超過を示す行も通知なしで追加されることがあります。
    // このため、実行中に反映した 'log' の保持範囲は、項目の有無と順序の両方で
    // 末尾のログと食い違う場合があります。同じ末尾を使って作り直し、
    // 永続化する二種類のログ表示をそろえます。
    entry.events = entry.events.filter((event) => event.type !== 'log');
    for (const message of entry.recentLogs) {
      this.appendEvent(entry, { type: 'log', at: Date.now(), message });
    }
    this.emitStatusChange(entry);
  }

  complete(runId: string, result: unknown, endTime: number): void {
    const entry = this.entries.get(runId);
    if (!entry || !isActiveWorkflowStatus(entry.status)) return;
    this.rejectPendingApprovals(runId, undefined, endTime);
    entry.status = 'completed';
    entry.endTime = endTime;
    this.closeCurrentPhase(entry, endTime);
    this.cancelLiveDispatches(entry, endTime);
    this.cancelLiveWorkflowCalls(entry, endTime);
    entry.result = result;
    this.appendEvent(entry, { type: 'workflow-completed', at: endTime });
    entry.notified = true;
    this.emitStatusChange(entry);
    this.emitNotification(entry);
    this.emitCompletion(entry);
    this.evictTerminal();
  }

  fail(runId: string, message: string, endTime: number): void {
    const entry = this.entries.get(runId);
    if (!entry || !isActiveWorkflowStatus(entry.status)) return;
    this.rejectPendingApprovals(runId, undefined, endTime);
    entry.status = 'failed';
    entry.endTime = endTime;
    this.closeCurrentPhase(entry, endTime);
    this.cancelLiveDispatches(entry, endTime);
    this.cancelLiveWorkflowCalls(entry, endTime);
    // Script-derived failure text rides into the snapshot, the /workflows
    // render, and the completion-notification XML: normalize it once at
    // this boundary and persist the same string in both projections.
    //
    // 日本語
    // スクリプトに由来する失敗のテキストは、スナップショット、/workflows の表示、
    // 完了通知の XML に入ります。この境界で一度だけ正規化し、
    // 二つの保存用データに同じ文字列を使います。
    entry.error = sanitizeWorkflowText(stripAnsiAndControl(message)).slice(
      0,
      4_096,
    );
    this.appendEvent(entry, {
      type: 'workflow-failed',
      at: endTime,
      error: entry.error,
    });
    entry.notified = true;
    this.emitStatusChange(entry);
    this.emitNotification(entry);
    this.emitCompletion(entry);
    this.evictTerminal();
  }

  /**
   * Mark an active entry as cancelled and abort its controller. No-op
   * if the entry has already settled — protects against an explicit
   * dialog cancel racing with the natural complete/fail path.
   *
   * 日本語
   * 実行中の項目をキャンセル済みにし、コントローラーを中断します。すでに終了していれば何もしません。ダイアログからの明示的なキャンセルと、自然な完了や失敗の処理が競合する場合に備えます。
   */
  cancel(runId: string, endTime: number): void {
    const entry = this.entries.get(runId);
    if (!entry || !isActiveWorkflowStatus(entry.status)) return;
    this.rejectPendingApprovals(runId, undefined, endTime);
    entry.status = 'cancelled';
    entry.endTime = endTime;
    this.closeCurrentPhase(entry, endTime);
    this.cancelLiveDispatches(entry, endTime);
    this.cancelLiveWorkflowCalls(entry, endTime);
    this.appendEvent(entry, { type: 'workflow-cancelled', at: endTime });
    entry.notified = true;
    try {
      (this.handles.get(runId) ?? entry.abortController).abort();
    } catch (error) {
      debugLogger.error('Failed to abort workflow controller:', error);
    }
    this.emitStatusChange(entry);
    this.evictTerminal();
  }

  get(runId: string): WorkflowTask | undefined {
    return this.entries.get(runId);
  }

  removeTerminal(runId: string): boolean {
    const entry = this.entries.get(runId);
    if (
      !entry ||
      !isTerminalWorkflowStatus(entry.status) ||
      this.handles.has(runId)
    ) {
      return false;
    }
    this.rejectPendingApprovals(runId);
    this.entries.delete(runId);
    this.emitStatusChange();
    return true;
  }

  setLineage(
    runId: string,
    sourceRunId: string,
    startMode: WorkflowRunStartMode,
  ): boolean {
    const entry = this.entries.get(runId);
    if (!entry) return false;
    entry.sourceRunId = sourceRunId;
    entry.startMode = startMode;
    this.emitStatusChange(entry);
    return true;
  }

  /**
   * Cancel every active background run (running, pausing or paused) and
   * every background run still starting, and return their ids. For a host
   * that turns its workflow controls off while such runs exist: a
   * background run has no turn the user could cancel, so once the controls
   * are gone it could be neither seen nor stopped. Foreground runs belong
   * to a turn and are left alone.
   *
   * 日本語
   * running、pausing、paused のバックグラウンド実行と、バックグラウンドで開始中の全ての実行をキャンセルし、ID を返します。対象は、このような実行がある間にホスト側でワークフローの操作を無効にする場合です。バックグラウンド実行には、ユーザーがキャンセルできるターンがないため、操作を無効にすると実行が見えず停止もできません。フォアグラウンド実行はターンに属するため、そのままにします。
   */
  cancelBackgroundRuns(endTime: number): string[] {
    const cancelled: string[] = [];
    for (const [runId, controller] of Array.from(this.starting)) {
      if (!this.backgroundStarts.has(controller)) continue;
      this.cancelStarting(runId);
      cancelled.push(runId);
    }
    for (const entry of Array.from(this.entries.values())) {
      if (!entry.isBackgrounded || !isActiveWorkflowStatus(entry.status)) {
        continue;
      }
      this.cancel(entry.runId, endTime);
      cancelled.push(entry.runId);
    }
    return cancelled;
  }

  /** All entries (active + terminal, no filter). Iteration order = registration order. （実行中と終了済みの全項目です。絞り込みは行わず、登録順に反復します。） */
  list(): WorkflowTask[] {
    return Array.from(this.entries.values());
  }

  /**
   * R7 (wenshao): true if any entry is still actively executing.
   * Mirrors the three sibling registries' `hasUnfinalizedTasks()` /
   * `hasRunningEntries()` / `getRunning().length > 0` so the unified
   * `hasBlockingBackgroundWork()` helper (the gate `/clear` and session-
   * resume both use to refuse a switch with live work) can count
   * workflow runs the same way.
   *
   * R12 (doudouOUC): `paused` deliberately does NOT count. A paused run
   * has drained its dispatches and executes nothing, and its wall-clock
   * watchdog is suspended — if it blocked the switch, a paused-and-
   * forgotten run would block `/clear` and session switching forever
   * with no backstop to release it. Mirrors the sibling
   * `BackgroundTaskRegistry.hasRunningTasks()`, which also counts only
   * `running` (a paused background agent does not block a switch).
   * Session-switch teardown cancels paused runs via `abortAll()` before
   * `reset()` so they settle terminal instead of leaking.
   *
   * 日本語
   * R7（wenshao）。現在も処理中の項目があれば true です。ほかの三つのレジストリの hasUnfinalizedTasks()、hasRunningEntries()、getRunning().length > 0 にそろえます。/clear やセッションの再開が、動作中の処理がある場合に切り替えを拒否する共通の hasBlockingBackgroundWork() で、ワークフローも同じように判定できます。
   * R12（doudouOUC）。paused は意図的に数えません。一時停止した実行は、進行中の処理を終えて何も実行しておらず、実時間を測る監視タイマーも止めています。これを数えると、解除されないまま放置された実行が /clear やセッション切り替えを無期限に妨げます。BackgroundTaskRegistry.hasRunningTasks() と同様に、実際に稼働中の running を数え、一時停止中のバックグラウンドエージェントでは切り替えを妨げません。セッションの切り替えでは、reset() より前に abortAll() で一時停止中の実行をキャンセルし、終了状態にしてから片付けます。
   */
  hasRunningEntries(): boolean {
    if (this.starting.size > 0) return true;
    for (const entry of this.entries.values()) {
      if (entry.status === 'running' || entry.status === 'pausing') {
        return true;
      }
    }
    return false;
  }

  /**
   * R7 (wenshao): drop every in-memory entry without touching
   * controllers. Mirrors `BackgroundShellRegistry.reset()` and the
   * other siblings' contract — callers (`/clear`, session-resume)
   * MUST verify via `hasRunningEntries()` first that no active
   * work exists before invoking. The companion path that aborts
   * controllers is `abortAll()`.
   *
   * 日本語
   * R7（wenshao）。メモリ上の全項目を消去します。コントローラーには触れません。BackgroundShellRegistry.reset() などほかのレジストリと同じ規則です。/clear やセッションの再開などの呼び出し元は、先に hasRunningEntries() で実行中の処理がないことを確認してから呼ぶ必要があります。コントローラーを中断する処理は abortAll() です。
   */
  reset(): void {
    if (this.entries.size === 0) return;
    // Snapshot a sample entry for the statusChange callback so a single
    // subscriber notify is enough — the only consumer
    // (`useBackgroundTaskView`) ignores the entry arg and re-pulls
    // `list()` on every fire.
    //
    // 日本語
    // statusChange コールバックに渡す代表の項目を確保し、
    // 購読側への通知を一回で済ませます。唯一の利用側の
    // useBackgroundTaskView はその引数を参照せず、
    // 通知のたびに list() を取り直します。
    const sample = this.entries.values().next().value as
      | WorkflowTask
      | undefined;
    for (const entry of this.entries.values()) {
      this.rejectPendingApprovals(entry.runId);
    }
    for (const approvalId of Array.from(this.approvalRuntimes.keys())) {
      const runtime = this.releaseApprovalRuntime(approvalId);
      if (runtime) this.rejectResponder(runtime.respond);
    }
    this.entries.clear();
    this.handles.clear();
    if (sample) this.emitStatusChange(sample);
  }

  /**
   * R7 (wenshao): cancel every active entry. Called on session/
   * Config shutdown so workflow runs don't outlive the CLI process and
   * leak orphaned dispatches. Symmetric with `BackgroundShellRegistry.
   * abortAll()` and `BackgroundTaskRegistry.abortAll()`.
   *
   * Settles each entry inline (status → 'cancelled', abort the
   * controller) and fires the status-change callback exactly once
   * after the loop — the per-entry `cancel()` path would have fired
   * the callback for every active entry, wasteful on shutdown.
   *
   * 日本語
   * R7（wenshao）。実行中の全項目をキャンセルします。セッションや Config の終了時に呼び、CLI プロセスが終わった後にエージェントの処理が残らないようにします。BackgroundShellRegistry.abortAll() と BackgroundTaskRegistry.abortAll() と同じ動作です。
   * 各項目をその場で 'cancelled' にし、コントローラーを中断します。全項目の処理後、状態変更コールバックを一度だけ呼びます。項目ごとに cancel() を呼ぶと全ての実行中の項目で通知し、終了時に無駄が生じます。
   */
  abortAll(): void {
    const endTime = Date.now();
    let lastCancelled: WorkflowTask | undefined;
    for (const controller of this.starting.values()) {
      controller.abort();
    }
    for (const entry of Array.from(this.entries.values())) {
      if (!isActiveWorkflowStatus(entry.status)) continue;
      this.rejectPendingApprovals(entry.runId, undefined, endTime);
      entry.status = 'cancelled';
      entry.endTime = endTime;
      this.closeCurrentPhase(entry, endTime);
      this.cancelLiveDispatches(entry, endTime);
      this.cancelLiveWorkflowCalls(entry, endTime);
      this.appendEvent(entry, { type: 'workflow-cancelled', at: endTime });
      entry.notified = true;
      try {
        (this.handles.get(entry.runId) ?? entry.abortController).abort();
      } catch (error) {
        debugLogger.error(
          'abortAll: failed to abort workflow controller:',
          error,
        );
      }
      lastCancelled = entry;
    }
    if (lastCancelled) this.emitStatusChange(lastCancelled);
    this.evictTerminal();
  }

  private closeCurrentPhase(entry: WorkflowTask, endTime: number): void {
    const current = entry.phaseVisits[entry.phaseVisits.length - 1];
    if (current && current.endedAt === undefined) {
      current.endedAt = endTime;
      this.appendEvent(entry, {
        type: 'phase-completed',
        at: endTime,
        phaseVisitId: current.id,
      });
    }
  }

  private cancelLiveWorkflowCalls(entry: WorkflowTask, endTime: number): void {
    for (const call of entry.workflowCalls ?? []) {
      if (call.status !== 'running') continue;
      call.status = 'cancelled';
      call.endedAt = endTime;
    }
  }

  private cancelLiveDispatches(entry: WorkflowTask, endTime: number): void {
    for (const dispatch of entry.dispatches) {
      if (dispatch.status !== 'queued' && dispatch.status !== 'running') {
        continue;
      }
      dispatch.status = 'cancelled';
      dispatch.endedAt = endTime;
      this.appendEvent(entry, {
        type: 'dispatch-cancelled',
        at: endTime,
        dispatchId: dispatch.id,
      });
    }
  }

  private appendEvent(
    entry: WorkflowTask,
    payload: WorkflowEventPayload,
  ): void {
    const lastId = entry.events.at(-1)?.id;
    const nextId = lastId ? Number(lastId.slice('event-'.length)) + 1 : 1;
    entry.events.push({
      id: `event-${nextId}`,
      ...payload,
    });
  }

  private appendApprovalEvent(
    entry: WorkflowTask,
    approval: WorkflowApproval,
    type: 'approval-requested' | 'approval-settled',
    at: number,
  ): void {
    const dispatchId = entry.dispatches.find(
      (dispatch) => dispatch.subagentId === approval.subagentId,
    )?.id;
    this.appendEvent(entry, {
      type,
      at,
      name: approval.name,
      ...(dispatchId ? { dispatchId } : {}),
    });
  }

  /**
   * Sweep terminal entries when they exceed `MAX_RETAINED_TERMINAL_WORKFLOWS`.
   * Active entries are always retained. Oldest terminal entries
   * (by `endTime`) are evicted first.
   *
   * 日本語
   * 終了済み項目が MAX_RETAINED_TERMINAL_WORKFLOWS を超えたら整理します。実行中の項目は必ず残し、終了済み項目は endTime の古いものから削除します。
   */
  private evictTerminal(): void {
    const terminal = this.list().filter(
      (entry) =>
        isTerminalWorkflowStatus(entry.status) &&
        !this.handles.has(entry.runId),
    );
    if (terminal.length <= MAX_RETAINED_TERMINAL_WORKFLOWS) return;
    terminal.sort((a, b) => (a.endTime ?? 0) - (b.endTime ?? 0));
    const toEvict = terminal.slice(
      0,
      terminal.length - MAX_RETAINED_TERMINAL_WORKFLOWS,
    );
    for (const e of toEvict) {
      this.entries.delete(e.runId);
    }
    // Eviction is a row-removing mutation like every other one, and the
    // consumers that render these rows (tasks dialog, `/workflows`
    // roster) re-read the registry only when a status change is
    // emitted. Two paths reach here without a usable emission:
    // `releaseHandle` emits nothing of its own, and complete / fail /
    // cancel / abortAll emit BEFORE sweeping, so a synchronous consumer
    // reads the pre-eviction list. Either way the roster kept showing
    // an evicted row until some unrelated status change fired. Emit
    // once here, after the sweep, so every eviction converges on its
    // own — and so a future eviction site inherits the guarantee
    // instead of having to remember it.
    //
    // 日本語
    // 保持上限による削除も、ほかの更新と同様に表示する行を減らします。
    // タスクダイアログや /workflows の一覧など、行を描画する利用側は、
    // 状態変更の通知を受けたときにだけレジストリを読み直します。
    // 二つの経路では、この時点までに利用できる通知がありません。
    // releaseHandle 自体は何も通知せず、complete、fail、
    // cancel、abortAll は整理の前に通知するため、同期的に読み直す利用側は
    // 削除前の一覧を受け取ります。どちらの場合も、無関係な状態変更が起こるまで、
    // 一覧に削除済みの行を表示し続けていました。
    // 整理した直後に一度通知し、削除のたびに表示を同期させます。
    // 将来、整理を呼ぶ箇所を追加しても、
    // 呼び出し元が別途通知を実装する必要はありません。
    this.emitStatusChange();
  }

  private emitStatusChange(entry?: WorkflowTask): void {
    if (!this.statusChangeCallback) return;
    try {
      this.statusChangeCallback(entry);
    } catch (error) {
      debugLogger.error('Failed to emit workflow status change:', error);
    }
  }

  private rejectPendingApprovals(
    runId: string,
    predicate: (approval: WorkflowApproval) => boolean = () => true,
    at = Date.now(),
  ): void {
    const entry = this.entries.get(runId);
    if (!entry) return;
    const rejected = entry.pendingApprovals.filter(predicate);
    if (rejected.length === 0) return;
    const rejectedIds = new Set(
      rejected.map((approval) => approval.approvalId),
    );
    for (const approval of rejected) {
      this.appendApprovalEvent(entry, approval, 'approval-settled', at);
    }
    entry.pendingApprovals = entry.pendingApprovals.filter(
      (approval) => !rejectedIds.has(approval.approvalId),
    );
    const runtimes: WorkflowApprovalRuntime[] = [];
    for (const approvalId of rejectedIds) {
      const runtime = this.releaseApprovalRuntime(approvalId);
      if (!runtime) continue;
      runtimes.push(runtime);
    }
    this.emitApprovalChange(entry);
    for (const runtime of runtimes) this.rejectResponder(runtime.respond);
  }

  private releaseApprovalRuntime(
    approvalId: string,
  ): WorkflowApprovalRuntime | undefined {
    const runtime = this.approvalRuntimes.get(approvalId);
    if (!runtime) return undefined;
    this.approvalRuntimes.delete(approvalId);
    runtime.releaseSource();
    runtime.requestController?.abort();
    return runtime;
  }

  private rejectResponder(respond: AgentApprovalRequestEvent['respond']): void {
    void respond(ToolConfirmationOutcome.Cancel).catch((error) => {
      debugLogger.error('Failed to reject workflow approval:', error);
    });
  }

  private emitApprovalChange(entry: WorkflowTask): void {
    if (!this.approvalChangeCallback) return;
    try {
      this.approvalChangeCallback(entry);
    } catch (error) {
      debugLogger.error('Failed to emit workflow approval change:', error);
    }
  }
}

function normalizeWorkflowApprovalOutcome(
  outcome: ToolConfirmationOutcome,
): ToolConfirmationOutcome {
  return outcome === ToolConfirmationOutcome.ProceedOnce ||
    outcome === ToolConfirmationOutcome.Cancel
    ? outcome
    : ToolConfirmationOutcome.Cancel;
}

function restrictWorkflowConfirmationDetails(
  details: AgentApprovalRequestEvent['confirmationDetails'],
): AgentApprovalRequestEvent['confirmationDetails'] | undefined {
  switch (details.type) {
    case 'edit':
      return {
        type: 'edit',
        title: details.title,
        fileName: details.fileName,
        filePath: details.filePath,
        fileDiff: details.fileDiff,
        originalContent: null,
        newContent: '',
        hideAlwaysAllow: true,
        hideModify: true,
        skipIdeDiff: true,
        warnings: details.warnings ? [...details.warnings] : undefined,
      };
    case 'exec':
      return {
        type: 'exec',
        title: details.title,
        command: details.command,
        rootCommand: details.rootCommand,
        hideAlwaysAllow: true,
        warnings: details.warnings ? [...details.warnings] : undefined,
      };
    case 'mcp':
      return {
        type: 'mcp',
        title: details.title,
        serverName: details.serverName,
        toolName: details.toolName,
        toolDisplayName: details.toolDisplayName,
        hideAlwaysAllow: true,
      };
    case 'info':
      return {
        type: 'info',
        title: details.title,
        prompt: details.prompt,
        renderPromptAsPlainText: details.renderPromptAsPlainText,
        urls: details.urls ? [...details.urls] : undefined,
        hideAlwaysAllow: true,
      };
    case 'plan':
    case 'ask_user_question':
      return undefined;
    default: {
      const _exhaustive: never = details;
      return _exhaustive;
    }
  }
}

/** Flat `key=value` usage line for the terminal notification. （終了通知用の、平坦な key=value 形式の使用量の行です。） */
function buildUsageLine(entry: WorkflowTask): string {
  const countByStatus = (status: WorkflowDispatchTraceStatus): number =>
    entry.dispatches.reduce((n, d) => (d.status === status ? n + 1 : n), 0);
  // A run that never settled its end time reads as zero elapsed rather than
  // as a negative duration computed against `Date.now()`.
  //
  // 日本語
  // 終了時刻が確定していない実行の経過時間は 0 として表示します。
  // Date.now() との計算で負の時間を出しません。
  const durationMs = Math.max(
    0,
    (entry.endTime ?? entry.startTime) - entry.startTime,
  );
  return [
    `agents_dispatched=${entry.dispatches.length}`,
    `agents_succeeded=${countByStatus('completed')}`,
    `agents_cached=${countByStatus('cached')}`,
    `agents_failed=${countByStatus('failed')}`,
    `agents_cancelled=${countByStatus('cancelled')}`,
    `agents_respawned=${entry.agentsRespawned ?? 0}`,
    `tokens_spent=${entry.tokensSpent}`,
    `duration_ms=${durationMs}`,
  ].join(' ');
}

/** `<recovery>` body for a failed run. （失敗した実行に付ける <recovery> の本文です。） */
function buildRecoveryLines(entry: WorkflowTask, nameOnly: boolean): string[] {
  const lines: string[] = [];
  const resume = buildResumeCall({ ...entry, nameOnly });
  // A resume replays the run's journal, so a run that wrote none is not
  // offered one: the call would be refused.
  //
  // 日本語
  // 再開は実行のジャーナルを再生します。ジャーナルを書かなかった実行では、
  // 呼び出しても拒否されるので案内しません。
  if (resume && !entry.journalPath) {
    lines.push(NO_JOURNAL_NO_RESUME_NOTE);
  } else if (resume) {
    // Only an extension workflow's name carries `<extension>:`. Its file is
    // third-party and an extension update replaces it, so the copy has to
    // land somewhere the user owns.
    //
    // 日本語
    // 名前に <extension>: が付くのは、拡張機能のワークフローだけです。
    // ファイルは第三者が提供し、拡張機能の更新で置き換わるため、
    // コピーはユーザーが所有する場所に置く必要があります。
    const extension = entry.workflowName
      ? parseExtensionWorkflowName(entry.workflowName)
      : null;
    const pathAdvice = extension
      ? `This reads the /${entry.workflowName} workflow the ${extension.extensionName} extension ships; copy it into .qwen/workflows before making a run-specific change.`
      : entry.workflowName
        ? `This reads the saved /${entry.workflowName} workflow; copy it before making a run-specific change.`
        : 'Edit the generated script copy first if the script needs to change.';
    lines.push(
      `Resume: ${resume} — ${pathAdvice} The journal replays the longest unchanged prefix of agent() calls; the first changed call onward runs live.`,
    );
    if (hasUninlinableResumeArgs(entry)) {
      lines.push(RESUME_ARGS_TOO_LARGE_NOTE);
    }
  } else if (nameOnly) {
    // The model may not pass a script here, and this run has no name that
    // leads back to the one it ran — a host's script, or a name that now
    // resolves elsewhere — so the resume is not the model's to make.
    //
    // 日本語
    // ここではモデルがスクリプトを指定できず、この実行には元のスクリプトを指す名前もありません。
    // ホスト自身のスクリプトが元の場合や、その名前の解決先が
    // 今は別のものになっている場合は、モデルから再開できません。
    lines.push(
      'This session runs named workflows only, and this run cannot be resumed by name, so only whoever started it can retry it.',
    );
  }
  if (entry.journalPath) {
    lines.push(`Journal: ${stripAnsiAndControl(entry.journalPath)}`);
  }
  if (entry.authoringHint) {
    lines.push(stripAnsiAndControl(entry.authoringHint));
  }
  return lines;
}

/** `<diagnostics>` body for a completed run. （完了した実行に付ける <diagnostics> の本文です。） */
function buildDiagnosticsLines(
  entry: WorkflowTask,
  nameOnly: boolean,
): string[] {
  const lines: string[] = [];
  if (entry.journalPath) {
    lines.push(
      `Per-agent results: ${stripAnsiAndControl(entry.journalPath)} — one {"type":"result",...} line per completed agent with its full return value. If the result above is empty or unexpected, read this file BEFORE diagnosing.`,
    );
  }
  // Offered only beside a journal: without one the call would be refused.
  //
  // 日本語
  // ジャーナルがある場合だけ案内します。ジャーナルがなければ、呼び出しを拒否します。
  const resume = entry.journalPath
    ? buildResumeCall({ ...entry, nameOnly })
    : null;
  if (resume) {
    lines.push(
      entry.workflowName
        ? parseExtensionWorkflowName(entry.workflowName)
          ? `Re-run the /${entry.workflowName} extension workflow: ${resume}`
          : `Re-run the saved /${entry.workflowName} workflow: ${resume}`
        : `Re-run after editing the generated script: ${resume}`,
    );
    if (hasUninlinableResumeArgs(entry)) {
      lines.push(RESUME_ARGS_TOO_LARGE_NOTE);
    }
  }
  return lines;
}
