/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application, Request, RequestHandler, Response } from 'express';
import { createDebugLogger } from '@qwen-code/qwen-code-core';
import { randomUUID } from 'node:crypto';
import type {
  AcpSessionBridge,
  BridgeAutoMemoryTopic,
  BridgeWorkspaceMemoryDreamResult,
  BridgeWorkspaceMemoryForgetResult,
  BridgeWorkspaceMemoryRememberContextMode,
  BridgeWorkspaceMemoryRememberTargetScope,
  BridgeWorkspaceMemoryRememberResult,
} from './acp-session-bridge.js';
import { WorkspaceDrainingError } from './acp-session-bridge.js';
import {
  createWorkspaceMemoryExtractionErrorLogger,
  shouldSuppressRememberErrorDetails,
  workspaceMemoryFailureCode,
  workspaceMemoryFailureDiagnostics,
} from '../runtime/workspace-remember-errors.js';
import { MAX_REMEMBER_CONTENT_BYTES } from '../runtime/workspace-memory-remember-constants.js';
import {
  formatWorkspaceMemoryDreamSummary,
  formatWorkspaceMemoryForgetSummary,
} from '../runtime/workspace-memory-summaries.js';

// 【補足】このファイルの役割: serve デーモンの「ワークスペースメモリ」操作 HTTP API を提供する。
// - POST /workspace/memory/remember（および /workspaces/:workspace/memory/remember）: 記憶の追加
// - POST .../forget: 記憶の削除（クエリに一致するエントリ）
// - POST .../dream: 記憶の整理・重複排除（コンパクション）
// - GET .../{remember|forget|dream}/:taskId: 非同期タスクの状態取得
// 各操作は LLM エージェントを使う重い処理なので、POST は即座に 202 Accepted とタスク ID を返し、
// 実処理は WorkspaceRememberTaskLane が 1 本の直列キューで順番に実行する（クライアントは GET でポーリング）。
// 主な呼び出し元: serve/server.ts（mountWorkspaceMemoryRememberRoutes / mountWorkspaceQualifiedMemoryRememberRoutes と
// レーン生成）、serve/acp-http/index.ts（ワークスペースごとのレーン生成・ドレイン）。
// 実際のメモリ操作は AcpSessionBridge（エージェント子プロセス側）の runWorkspaceMemory* が行う。

const debugLogger = createDebugLogger('WORKSPACE_REMEMBER');

// 【補足】タスクの状態遷移: queued（待機）→ running（実行中）→ completed（成功）/ failed（失敗）。
export type WorkspaceMemoryTaskStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed';

/** @deprecated Use WorkspaceMemoryTaskStatus. （非推奨: WorkspaceMemoryTaskStatus を使うこと） */
export type WorkspaceMemoryRememberTaskStatus = WorkspaceMemoryTaskStatus;

export type WorkspaceMemoryTaskKind = 'remember' | 'forget' | 'dream';

// 【補足】全タスク共通の、クライアントに返すスナップショットの基底型。時刻は ISO 8601 文字列。
// error.details は診断用の詳細で、機微情報を含み得るコードでは付与しない（createTaskError 参照）。
interface WorkspaceMemoryTaskBaseSnapshot {
  taskId: string;
  status: WorkspaceMemoryTaskStatus;
  createdAt: string;
  updatedAt: string;
  error?: {
    code: string;
    message: string;
    details?: string;
  };
}

export interface WorkspaceMemoryRememberTaskSnapshot
  extends WorkspaceMemoryTaskBaseSnapshot {
  contextMode: BridgeWorkspaceMemoryRememberContextMode;
  scope?: BridgeWorkspaceMemoryRememberTargetScope;
  result?: BridgeWorkspaceMemoryRememberResult;
}

export interface WorkspaceMemoryForgetTaskSnapshot
  extends WorkspaceMemoryTaskBaseSnapshot {
  scope?: BridgeWorkspaceMemoryRememberTargetScope;
  result?: BridgeWorkspaceMemoryForgetResult;
}

export interface WorkspaceMemoryDreamTaskSnapshot
  extends WorkspaceMemoryTaskBaseSnapshot {
  result?: BridgeWorkspaceMemoryDreamResult;
}

// 【補足】内部保持用のタスクレコード。kind で 3 種のスナップショット型を区別する判別可能ユニオン型に、
// 依頼元クライアント ID（originatorClientId）を交差型（&）で足したもの。
// originatorClientId は GET 時のアクセス制御と、memory_changed イベントの送信元識別に使う。
type WorkspaceMemoryTaskRecord = (
  | ({ kind: 'remember' } & WorkspaceMemoryRememberTaskSnapshot)
  | ({ kind: 'forget' } & WorkspaceMemoryForgetTaskSnapshot)
  | ({ kind: 'dream' } & WorkspaceMemoryDreamTaskSnapshot)
) & {
  originatorClientId?: string;
};

// 【補足】ルートが必要とする依存の束（DI 用）。
// - mutate: 変更系ルート用の認証ゲート（Express ミドルウェア）を返すファクトリ（serve/auth.ts の createMutationGate()）。
//   strict: true のルートでは、信頼済みループバック以外からのリクエストに検証済み資格情報を要求する。
// - parseClientId: リクエストからクライアント ID を取得（不正なら応答を送って null を返す）。
// - safeBody: リクエストボディを安全にオブジェクトとして取り出す。
// - isWorkspaceTrusted: ワークスペースが信頼済みか（false のときのみ 403）。
// - captureGenerationAssertion: リクエスト時点のランタイム世代を捕まえ、後で「まだ同じ世代か」を確認する関数を返す。
export interface WorkspaceRememberRouteDeps {
  bridge: AcpSessionBridge;
  lane: WorkspaceRememberTaskLane;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  parseClientId: (req: Request, res: Response) => string | undefined | null;
  safeBody: (req: Request) => Record<string, unknown>;
  isWorkspaceTrusted?: () => boolean;
  captureGenerationAssertion?: () => (() => void) | undefined;
}

type WorkspaceRememberResolvedRouteDeps = Omit<
  WorkspaceRememberRouteDeps,
  'mutate'
>;

// 【補足】未信頼のワークスペースなら 403 を返して false。isWorkspaceTrusted 未指定なら信頼済み扱い。
function requireTrustedWorkspace(
  deps: WorkspaceRememberResolvedRouteDeps,
  res: Response,
): boolean {
  if (deps.isWorkspaceTrusted?.() !== false) return true;
  res.status(403).json({
    error: 'Workspace is not trusted.',
    code: 'untrusted_workspace',
  });
  return false;
}

// 【補足】ランタイム世代がまだ有効かを確認し、閉じていれば 503 + Retry-After: 1 を返して false。
// （ワークスペースの差し替え・削除中のリクエストに、少し待ってから再試行するよう促す）
function requireOpenGeneration(
  assertGenerationOpen: (() => void) | undefined,
  res: Response,
): boolean {
  try {
    assertGenerationOpen?.();
    return true;
  } catch {
    res.set('Retry-After', '1');
    res.status(503).json({
      error: 'Workspace runtime is not active.',
      code: 'workspace_runtime_unavailable',
    });
    return false;
  }
}

function nowIso(): string {
  return new Date().toISOString();
}

function createMemoryTaskId(kind: WorkspaceMemoryTaskRecord['kind']): string {
  return `${kind}-${randomUUID()}`;
}

// 【補足】dream の結果は「トピック」単位なので、user/feedback トピックは user スコープ、それ以外は project スコープに変換する。
function touchedScopesFromTopics(
  topics: BridgeAutoMemoryTopic[],
): Array<'user' | 'project'> {
  const scopes = new Set<'user' | 'project'>();
  for (const topic of topics) {
    scopes.add(topic === 'user' || topic === 'feedback' ? 'user' : 'project');
  }
  return [...scopes];
}

// 【補足】内部レコードを外部公開用スナップショットへディープコピーする。
// レーン内部のオブジェクトを呼び出し側（JSON 応答）と共有して、後から書き換えられるのを防ぐため。
// originatorClientId と kind は公開スナップショットに含めない。
function cloneTask(
  task: WorkspaceMemoryTaskRecord,
):
  | WorkspaceMemoryRememberTaskSnapshot
  | WorkspaceMemoryForgetTaskSnapshot
  | WorkspaceMemoryDreamTaskSnapshot {
  const base = {
    taskId: task.taskId,
    status: task.status,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    error: task.error ? { ...task.error } : undefined,
  };
  if (task.kind === 'remember') {
    return {
      ...base,
      contextMode: task.contextMode,
      ...(task.scope ? { scope: task.scope } : {}),
      result: task.result
        ? {
            ...task.result,
            filesTouched: [...task.result.filesTouched],
            touchedScopes: [...task.result.touchedScopes],
          }
        : undefined,
    };
  }
  if (task.kind === 'forget') {
    return {
      ...base,
      ...(task.scope ? { scope: task.scope } : {}),
      result: task.result
        ? {
            ...task.result,
            removedEntries: task.result.removedEntries.map((entry) => ({
              ...entry,
            })),
            touchedTopics: [...task.result.touchedTopics],
            touchedScopes: [...task.result.touchedScopes],
          }
        : undefined,
    };
  }
  return {
    ...base,
    result: task.result
      ? {
          ...task.result,
          touchedTopics: [...task.result.touchedTopics],
        }
      : undefined,
  };
}

// 【補足】エラーコードからクライアントに見せる定型メッセージを作る（内部の詳細メッセージは出さない）。
export function publicErrorMessage(
  code: string,
  kind: WorkspaceMemoryTaskKind,
): string {
  if (code === 'managed_memory_unavailable') {
    return 'Managed memory is unavailable for this daemon workspace.';
  }
  if (code === 'remember_path_escape') {
    return 'Remember agent touched a path outside managed memory.';
  }
  if (code === 'remember_scope_mismatch') {
    return 'Remember agent wrote outside the requested memory scope.';
  }
  if (code === 'remember_no_update') {
    return 'Remember agent did not update any memory.';
  }
  if (code === 'remember_queue_full') {
    return kind === 'remember'
      ? 'Workspace memory remember queue is full.'
      : 'Workspace memory task queue is full.';
  }
  if (code === 'workspace_draining') {
    return 'Workspace runtime is being removed.';
  }
  if (
    code === 'remember_timeout' ||
    code === 'forget_timeout' ||
    code === 'dream_timeout'
  ) {
    return `Workspace memory ${kind} timed out.`;
  }
  return `Workspace memory ${kind} failed.`;
}

// 【補足】エラーコードから HTTP ステータスを決める: ドレイン中 503 / キュー満杯 429 / メモリ機能無効 409 / その他 500。
export function publicErrorStatus(code: string): number {
  if (code === 'workspace_draining') return 503;
  if (code === 'remember_queue_full') return 429;
  if (code === 'managed_memory_unavailable') return 409;
  return 500;
}

// 【補足】タスクの error オブジェクトを作る。shouldSuppressRememberErrorDetails が true のコードでは
// details を付けない（パスなど内部情報の漏洩防止）。
function createTaskError(
  code: string,
  kind: WorkspaceMemoryTaskKind,
  details?: string,
): WorkspaceMemoryTaskBaseSnapshot['error'] {
  const error: WorkspaceMemoryTaskBaseSnapshot['error'] = {
    code,
    message: publicErrorMessage(code, kind),
  };
  if (shouldSuppressRememberErrorDetails(code)) return error;
  return {
    ...error,
    ...(details ? { details } : {}),
  };
}

const logWorkspaceMemoryExtractionError =
  createWorkspaceMemoryExtractionErrorLogger(debugLogger);

// 【補足】ワークスペースごとのメモリタスク直列実行キュー（"lane"＝車線）。
// - tail: 最後に積んだタスクの Promise。新しいタスクは tail.then(...) でつなぎ、1 件ずつ順番に実行する。
// - tasks: タスク ID → レコード。終了済みタスクは 5 分（TERMINAL_TASK_TTL_MS）後、または
//   件数が MAX_TASKS を超えたときに古いものから削除する。
// - draining / disposed: ワークスペース削除時に新規受付を止める・待機中タスクを失敗にするためのフラグ。
// 生成元: serve/server.ts（プライマリ）と serve/acp-http/index.ts（信頼済みセカンダリワークスペースの ACP マウントごと）。
export class WorkspaceRememberTaskLane {
  private static readonly MAX_TASKS = 1000;
  private static readonly TERMINAL_TASK_TTL_MS = 5 * 60_000;
  // Two-tier pending capacity: all tasks share the global cap, while
  // forget/dream share a smaller sub-cap so bursts cannot starve remember.
  //
  // 日本語
  // 2 段階の保留上限: すべてのタスクは全体上限を共有し、forget/dream はさらに小さい
  // 副上限を共有する。これにより forget/dream が集中しても remember が枯渇しない。
  private static readonly MAX_PENDING = 16;
  private static readonly MAX_NON_REMEMBER_PENDING = 8;
  private static readonly NON_REMEMBER_KINDS = new Set<WorkspaceMemoryTaskKind>(
    ['forget', 'dream'],
  );
  private readonly tasks = new Map<string, WorkspaceMemoryTaskRecord>();
  private tail: Promise<void> = Promise.resolve();
  private draining = false;
  private disposed = false;

  constructor(
    private readonly bridge: AcpSessionBridge,
    private readonly workspaceCwd = 'workspace',
  ) {}

  // 【補足】ドレイン開始（新規受付停止）。acp-http/index.ts でワークスペース削除時に呼ばれる。
  beginDrain(): void {
    this.draining = true;
  }

  // 【補足】ドレイン取り消し。dispose 済みなら元に戻さない。
  cancelDrain(): void {
    if (!this.disposed) this.draining = false;
  }

  pendingCount(): number {
    return this.pendingCounts().total;
  }

  // 【補足】レーンの破棄。以後の受付を止め、まだ開始していない（queued）タスクを workspace_removed で失敗にする。
  // 実行中のタスクは中断せず、完了時に failRunningTaskAfterRemoval で失敗扱いに置き換える。
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.draining = true;
    for (const task of this.tasks.values()) {
      if (task.status !== 'queued') continue;
      task.status = 'failed';
      task.updatedAt = nowIso();
      task.error = createTaskError(
        'workspace_removed',
        task.kind,
        'Workspace runtime was removed before the task started.',
      );
    }
  }

  // 【補足】実行中に dispose された場合、成功した結果も破棄して失敗扱いにする（削除済みワークスペースの結果を見せない）。
  private failRunningTaskAfterRemoval(task: WorkspaceMemoryTaskRecord): void {
    if (!this.disposed || task.status === 'completed') return;
    task.status = 'failed';
    delete task.result;
    task.updatedAt = nowIso();
    task.error = createTaskError(
      'workspace_removed',
      task.kind,
      'Workspace runtime was removed while the task was running.',
    );
  }

  private pendingCounts(): { total: number; nonRemember: number } {
    let total = 0;
    let nonRemember = 0;
    for (const task of this.tasks.values()) {
      if (task.status !== 'queued' && task.status !== 'running') continue;
      total++;
      if (WorkspaceRememberTaskLane.NON_REMEMBER_KINDS.has(task.kind)) {
        nonRemember++;
      }
    }
    return { total, nonRemember };
  }

  // 【補足】終了済みタスクの掃除。1) TTL を過ぎたものを削除、2) それでも MAX_TASKS を超えていれば
  // 挿入順（Map は挿入順を保つ）に古い終了済みタスクから削除する。実行中・待機中のタスクは消さない。
  private evictTerminalTasks(nowMs = Date.now()): void {
    const cutoffMs = nowMs - WorkspaceRememberTaskLane.TERMINAL_TASK_TTL_MS;
    for (const [id, task] of this.tasks) {
      if (task.status !== 'completed' && task.status !== 'failed') continue;
      const updatedAtMs = Date.parse(task.updatedAt);
      if (!Number.isNaN(updatedAtMs) && updatedAtMs <= cutoffMs) {
        this.tasks.delete(id);
      } else if (Number.isNaN(updatedAtMs)) {
        debugLogger.warn(
          'Task with unparseable updatedAt skipped for TTL eviction:',
          {
            taskId: id,
            updatedAt: task.updatedAt,
          },
        );
      }
    }

    if (this.tasks.size <= WorkspaceRememberTaskLane.MAX_TASKS) return;
    for (const [id, task] of this.tasks) {
      if (task.status === 'completed' || task.status === 'failed') {
        this.tasks.delete(id);
        if (this.tasks.size <= WorkspaceRememberTaskLane.MAX_TASKS) break;
      }
    }
  }

  // 【補足】新規タスクを受け付けられるかを確認する。ドレイン中なら WorkspaceDrainingError、
  // 全体上限超過・forget/dream の副上限超過なら code='remember_queue_full' 付きのエラーを投げる
  // （Object.assign で Error に code プロパティを後付けしている）。
  private assertCapacity(kind: WorkspaceMemoryTaskRecord['kind']): void {
    if (this.draining || this.disposed) {
      throw new WorkspaceDrainingError(this.workspaceCwd);
    }
    const pending = this.pendingCounts();
    if (pending.total >= WorkspaceRememberTaskLane.MAX_PENDING) {
      throw Object.assign(new Error('Workspace memory task queue is full'), {
        code: 'remember_queue_full',
      });
    }
    // Keep forget/dream from occupying the whole serial lane so remember stays
    // available during heavier destructive or compaction bursts.
    //
    // 日本語
    // forget/dream が直列レーン全体を占有しないようにし、削除やコンパクションが集中しても
    // remember を受け付けられる状態を保つ。
    if (
      WorkspaceRememberTaskLane.NON_REMEMBER_KINDS.has(kind) &&
      pending.nonRemember >= WorkspaceRememberTaskLane.MAX_NON_REMEMBER_PENDING
    ) {
      throw Object.assign(new Error('Workspace memory task queue is full'), {
        code: 'remember_queue_full',
      });
    }
  }

  // 【補足】タスクを登録して直列チェーンの末尾に実行をつなぐ。
  // then(runIfQueued, runIfQueued) で前のタスクが失敗しても次を実行する。実行時点で queued でなければ
  // （dispose で失敗済みなど）スキップする。戻り値はキュー投入時点のスナップショット（コピー）。
  // `void this.tail.catch(...)` は未処理の Promise 拒否（unhandled rejection）を防ぐためのログ出力。
  private queue(
    task: WorkspaceMemoryTaskRecord,
    run: () => Promise<void>,
  ):
    | WorkspaceMemoryRememberTaskSnapshot
    | WorkspaceMemoryForgetTaskSnapshot
    | WorkspaceMemoryDreamTaskSnapshot {
    this.tasks.set(task.taskId, task);
    this.evictTerminalTasks();

    const runIfQueued = async () => {
      if (task.status !== 'queued') return;
      await run();
    };
    this.tail = this.tail.then(runIfQueued, runIfQueued);
    void this.tail.catch((err: unknown) => {
      debugLogger.error('Unhandled task lane error:', err);
    });
    return cloneTask(task);
  }

  // 【補足】メモリが変わったことをワークスペースイベント（memory_changed）として購読中のクライアントへ通知する。
  // 通知失敗はタスクの結果に影響させずログのみ。originatorClientId を付けて送信元クライアントが自分の変更だと判別できるようにする。
  private publishManagedMemoryChanged(params: {
    source: string;
    taskId: string;
    touchedScopes: Array<'user' | 'project'>;
    originatorClientId?: string;
  }): void {
    if (params.touchedScopes.length === 0) return;
    try {
      this.bridge.publishWorkspaceEvent({
        type: 'memory_changed',
        data: {
          scope: 'managed',
          source: params.source,
          taskId: params.taskId,
          touchedScopes: params.touchedScopes,
        },
        ...(params.originatorClientId
          ? { originatorClientId: params.originatorClientId }
          : {}),
      });
    } catch (err) {
      debugLogger.error('Failed to publish memory_changed event:', err);
    }
  }

  // 【補足】remember タスクを投入する。実行内容:
  // 1. 世代チェック → ブリッジ経由で remember エージェントを実行 → 再度世代チェック（実行中に差し替えられていないか）。
  // 2. 1 ファイルも更新されなければ remember_no_update として失敗にする。
  // 3. 失敗時はエラーからコードと診断情報を抽出してログに残し、公開用エラーを記録する。
  // 4. 成功時は memory_changed を通知し、最後に終了済みタスクを掃除する。
  enqueue(params: {
    content: string;
    contextMode: BridgeWorkspaceMemoryRememberContextMode;
    scope?: BridgeWorkspaceMemoryRememberTargetScope;
    originatorClientId?: string;
    assertGenerationOpen?: () => void;
  }): WorkspaceMemoryRememberTaskSnapshot {
    this.assertCapacity('remember');
    const task: WorkspaceMemoryTaskRecord = {
      kind: 'remember',
      taskId: createMemoryTaskId('remember'),
      status: 'queued',
      contextMode: params.contextMode,
      ...(params.scope ? { scope: params.scope } : {}),
      createdAt: nowIso(),
      updatedAt: nowIso(),
      ...(params.originatorClientId
        ? { originatorClientId: params.originatorClientId }
        : {}),
    };
    const run = async () => {
      task.status = 'running';
      task.updatedAt = nowIso();
      try {
        params.assertGenerationOpen?.();
        const result = await this.bridge.runWorkspaceMemoryRemember({
          content: params.content,
          contextMode: params.contextMode,
          ...(params.scope ? { scope: params.scope } : {}),
        });
        params.assertGenerationOpen?.();
        if (result.filesTouched.length === 0) {
          throw Object.assign(
            new Error('Remember agent did not update any memory'),
            { code: 'remember_no_update' },
          );
        }
        if (!this.disposed) {
          task.status = 'completed';
          task.result = {
            summary: 'Memory update completed.',
            filesTouched: result.filesTouched,
            touchedScopes: result.touchedScopes,
          };
          task.updatedAt = nowIso();
        }
      } catch (err) {
        const code = workspaceMemoryFailureCode(
          err,
          'remember_failed',
          logWorkspaceMemoryExtractionError,
        );
        const diagnostics = workspaceMemoryFailureDiagnostics(
          err,
          logWorkspaceMemoryExtractionError,
        );
        debugLogger.error('Workspace memory remember task failed:', {
          taskId: task.taskId,
          code,
          details: diagnostics.debugDetails,
          ...(diagnostics.stack ? { stack: diagnostics.stack } : {}),
        });
        task.status = 'failed';
        task.error = createTaskError(code, task.kind, diagnostics.details);
        task.updatedAt = nowIso();
      }
      this.failRunningTaskAfterRemoval(task);
      try {
        if (task.status === 'completed' && task.result) {
          this.publishManagedMemoryChanged({
            source: 'workspace_memory_remember',
            taskId: task.taskId,
            touchedScopes: task.result.touchedScopes,
            ...(params.originatorClientId
              ? { originatorClientId: params.originatorClientId }
              : {}),
          });
        }
      } finally {
        this.evictTerminalTasks();
      }
    };

    return this.queue(task, run) as WorkspaceMemoryRememberTaskSnapshot;
  }

  // 【補足】forget タスクを投入する。流れは enqueue と同じで、結果に削除したエントリ一覧を持つ。
  // summary がブリッジから返らなければ削除件数から既定の要約文を作る。
  enqueueForget(params: {
    query: string;
    scope?: BridgeWorkspaceMemoryRememberTargetScope;
    originatorClientId?: string;
    assertGenerationOpen?: () => void;
  }): WorkspaceMemoryForgetTaskSnapshot {
    this.assertCapacity('forget');
    const task: WorkspaceMemoryTaskRecord = {
      kind: 'forget',
      taskId: createMemoryTaskId('forget'),
      status: 'queued',
      ...(params.scope ? { scope: params.scope } : {}),
      createdAt: nowIso(),
      updatedAt: nowIso(),
      ...(params.originatorClientId
        ? { originatorClientId: params.originatorClientId }
        : {}),
    };

    const run = async () => {
      task.status = 'running';
      task.updatedAt = nowIso();
      try {
        params.assertGenerationOpen?.();
        const result = await this.bridge.runWorkspaceMemoryForget({
          query: params.query,
          ...(params.scope ? { scope: params.scope } : {}),
        });
        params.assertGenerationOpen?.();
        if (!this.disposed) {
          task.status = 'completed';
          task.result = {
            summary:
              result.summary ??
              formatWorkspaceMemoryForgetSummary(result.removedEntries.length),
            removedEntries: result.removedEntries,
            touchedTopics: result.touchedTopics,
            touchedScopes: result.touchedScopes,
          };
          task.updatedAt = nowIso();
        }
      } catch (err) {
        const code = workspaceMemoryFailureCode(
          err,
          'forget_failed',
          logWorkspaceMemoryExtractionError,
        );
        const diagnostics = workspaceMemoryFailureDiagnostics(
          err,
          logWorkspaceMemoryExtractionError,
        );
        debugLogger.error('Workspace memory forget task failed:', {
          taskId: task.taskId,
          code,
          details: diagnostics.debugDetails,
          ...(diagnostics.stack ? { stack: diagnostics.stack } : {}),
        });
        task.status = 'failed';
        task.error = createTaskError(code, task.kind, diagnostics.details);
        task.updatedAt = nowIso();
      }
      this.failRunningTaskAfterRemoval(task);
      try {
        if (task.status === 'completed' && task.result) {
          this.publishManagedMemoryChanged({
            source: 'workspace_memory_forget',
            taskId: task.taskId,
            touchedScopes: task.result.touchedScopes,
            ...(params.originatorClientId
              ? { originatorClientId: params.originatorClientId }
              : {}),
          });
        }
      } finally {
        this.evictTerminalTasks();
      }
    };

    return this.queue(task, run) as WorkspaceMemoryForgetTaskSnapshot;
  }

  // 【補足】dream（記憶の整理・重複排除）タスクを投入する。結果は触れたトピックと重複除去件数。
  enqueueDream(params: {
    originatorClientId?: string;
    assertGenerationOpen?: () => void;
  }): WorkspaceMemoryDreamTaskSnapshot {
    this.assertCapacity('dream');
    const task: WorkspaceMemoryTaskRecord = {
      kind: 'dream',
      taskId: createMemoryTaskId('dream'),
      status: 'queued',
      createdAt: nowIso(),
      updatedAt: nowIso(),
      ...(params.originatorClientId
        ? { originatorClientId: params.originatorClientId }
        : {}),
    };

    const run = async () => {
      task.status = 'running';
      task.updatedAt = nowIso();
      try {
        params.assertGenerationOpen?.();
        const result = await this.bridge.runWorkspaceMemoryDream();
        params.assertGenerationOpen?.();
        if (!this.disposed) {
          task.status = 'completed';
          task.result = {
            summary:
              result.summary ??
              formatWorkspaceMemoryDreamSummary(result.touchedTopics.length),
            touchedTopics: result.touchedTopics,
            dedupedEntries: result.dedupedEntries,
          };
          task.updatedAt = nowIso();
        }
      } catch (err) {
        const code = workspaceMemoryFailureCode(
          err,
          'dream_failed',
          logWorkspaceMemoryExtractionError,
        );
        const diagnostics = workspaceMemoryFailureDiagnostics(
          err,
          logWorkspaceMemoryExtractionError,
        );
        debugLogger.error('Workspace memory dream task failed:', {
          taskId: task.taskId,
          code,
          details: diagnostics.debugDetails,
          ...(diagnostics.stack ? { stack: diagnostics.stack } : {}),
        });
        task.status = 'failed';
        task.error = createTaskError(code, task.kind, diagnostics.details);
        task.updatedAt = nowIso();
      }
      this.failRunningTaskAfterRemoval(task);
      try {
        if (task.status === 'completed' && task.result) {
          this.publishManagedMemoryChanged({
            source: 'workspace_memory_dream',
            taskId: task.taskId,
            touchedScopes: touchedScopesFromTopics(task.result.touchedTopics),
            ...(params.originatorClientId
              ? { originatorClientId: params.originatorClientId }
              : {}),
          });
        }
      } finally {
        this.evictTerminalTasks();
      }
    };

    return this.queue(task, run) as WorkspaceMemoryDreamTaskSnapshot;
  }

  // 【補足】タスクのスナップショットを取得する。kind が違う、または依頼元クライアントと要求元が一致しない場合は
  // undefined（＝404）にして、他クライアントのタスクの存在を漏らさない。
  // 依頼元なしで作られたタスクは、クライアント ID なしの要求からのみ参照できる。
  get(
    taskId: string,
    requesterClientId?: string,
    kind?: WorkspaceMemoryTaskRecord['kind'],
  ):
    | WorkspaceMemoryRememberTaskSnapshot
    | WorkspaceMemoryForgetTaskSnapshot
    | WorkspaceMemoryDreamTaskSnapshot
    | undefined {
    const task = this.tasks.get(taskId);
    if (!task) return undefined;
    if (kind && task.kind !== kind) return undefined;
    if (task.originatorClientId) {
      if (task.originatorClientId !== requesterClientId) return undefined;
    } else if (requesterClientId) {
      return undefined;
    }
    return cloneTask(task);
  }
}

// 【補足】リクエストのクライアント ID を検証する。戻り値は 3 値:
// string（有効な ID）/ undefined（指定なし）/ null（不正で、既にエラー応答済み → 呼び出し側は即 return）。
function validateOriginatorClientId(
  deps: WorkspaceRememberResolvedRouteDeps,
  req: Request,
  res: Response,
): string | undefined | null {
  const clientId = deps.parseClientId(req, res);
  if (clientId === null) return null;
  if (clientId === undefined) return undefined;
  const known = deps.bridge.knownClientIds();
  if (!known.has(clientId)) {
    res.status(400).json({
      error: `Client id "${clientId}" is not registered for this workspace`,
      code: 'invalid_client_id',
      clientId,
    });
    return null;
  }
  return clientId;
}

// 【補足】ブリッジに管理メモリ機能が使えるか問い合わせる。使えなければ 409。
// 問い合わせ自体が失敗した場合、世代が閉じていれば 503、そうでなければ 500 を返す。
async function validateManagedMemoryAvailable(
  deps: WorkspaceRememberResolvedRouteDeps,
  res: Response,
  kind: WorkspaceMemoryTaskKind,
  assertGenerationOpen?: () => void,
): Promise<boolean> {
  try {
    const available = await deps.bridge.isWorkspaceMemoryRememberAvailable();
    if (!available) {
      res.status(409).json({
        error: 'Managed memory is unavailable for this daemon workspace',
        code: 'managed_memory_unavailable',
      });
      return false;
    }
    return true;
  } catch (err) {
    if (!requireOpenGeneration(assertGenerationOpen, res)) return false;
    debugLogger.error('Availability check failed:', err);
    const code = `${kind}_failed`;
    res.status(500).json({
      error: publicErrorMessage(code, kind),
      code,
    });
    return false;
  }
}

// 【補足】ルートの依存を解決するときのオプション。creating はレーンを新規作成してよいか。
interface WorkspaceRememberRouteResolveOptions {
  /** POST routes create a lane on demand; GET routes must not allocate. （POST ルートは必要に応じてレーンを作成する。GET ルートは割り当てを行ってはならない） */
  creating: boolean;
  kind: WorkspaceMemoryTaskKind;
}

// 【補足】リクエストからそのワークスペースの依存を解決する関数の型。解決できなければエラー応答を送って null を返す。
type WorkspaceRememberRouteDepsResolver = (
  req: Request,
  res: Response,
  options: WorkspaceRememberRouteResolveOptions,
) => WorkspaceRememberResolvedRouteDeps | null;

// 【補足】basePath 配下に remember/forget/dream の POST・GET ルートを登録する共通実装。
// 各 POST ハンドラの検証順序: 依存解決 → 世代確認 → 信頼確認 → ボディ検証 → クライアント ID 検証 →
// （remember/dream のみ）メモリ機能の可否確認 → 再度の世代確認 → レーンへ投入 → 202 応答。
// 非同期の確認（await）をはさむので、投入直前にもう一度世代を確認している。
function mountWorkspaceMemoryRememberRoutesAt(
  app: Application,
  basePath: string,
  mutate: WorkspaceRememberRouteDeps['mutate'],
  resolveRouteDeps: WorkspaceRememberRouteDepsResolver,
): void {
  // 【補足】POST remember: content（必須・バイト数上限あり）、contextMode（'workspace' | 'clean'、既定 workspace）、
  // scope（'project' | 'user'、省略可）を受け付ける。
  app.post(
    `${basePath}/remember`,
    mutate({ strict: true }),
    async (req, res) => {
      const deps = resolveRouteDeps(req, res, {
        creating: true,
        kind: 'remember',
      });
      if (!deps) return;
      const assertGenerationOpen = deps.captureGenerationAssertion?.();
      if (!requireOpenGeneration(assertGenerationOpen, res)) return;
      if (!requireTrustedWorkspace(deps, res)) return;
      const body = deps.safeBody(req);
      const content = body['content'];
      const trimmedContent = typeof content === 'string' ? content.trim() : '';
      if (!trimmedContent) {
        res.status(400).json({
          error: '`content` must be a non-empty string',
          code: 'invalid_content',
        });
        return;
      }
      if (
        Buffer.byteLength(trimmedContent, 'utf8') > MAX_REMEMBER_CONTENT_BYTES
      ) {
        res.status(400).json({
          error: `\`content\` exceeds the ${MAX_REMEMBER_CONTENT_BYTES}-byte limit`,
          code: 'invalid_content',
        });
        return;
      }

      const contextModeRaw = body['contextMode'] ?? 'workspace';
      if (contextModeRaw !== 'workspace' && contextModeRaw !== 'clean') {
        res.status(400).json({
          error: '`contextMode` must be "workspace", "clean", or omitted',
          code: 'invalid_context_mode',
        });
        return;
      }

      const scopeRaw = body['scope'];
      if (
        scopeRaw !== undefined &&
        scopeRaw !== 'project' &&
        scopeRaw !== 'user'
      ) {
        res.status(400).json({
          error: '`scope` must be "project", "user", or omitted',
          code: 'invalid_scope',
        });
        return;
      }

      const originatorClientId = validateOriginatorClientId(deps, req, res);
      if (originatorClientId === null) return;

      if (
        !(await validateManagedMemoryAvailable(
          deps,
          res,
          'remember',
          assertGenerationOpen,
        ))
      ) {
        return;
      }
      if (!requireOpenGeneration(assertGenerationOpen, res)) return;

      let task: WorkspaceMemoryRememberTaskSnapshot;
      try {
        task = deps.lane.enqueue({
          content: trimmedContent,
          contextMode: contextModeRaw,
          ...(scopeRaw ? { scope: scopeRaw } : {}),
          ...(originatorClientId ? { originatorClientId } : {}),
          ...(assertGenerationOpen ? { assertGenerationOpen } : {}),
        });
      } catch (err) {
        const code = workspaceMemoryFailureCode(
          err,
          'remember_failed',
          logWorkspaceMemoryExtractionError,
        );
        res.status(publicErrorStatus(code)).json({
          error: publicErrorMessage(code, 'remember'),
          code,
        });
        return;
      }
      res.status(202).json(task);
    },
  );

  // 【補足】GET remember/:taskId: タスク状態の取得。読み取りでも mutate({ strict: true }) の認証ゲートを通している点に注意。
  app.get(
    `${basePath}/remember/:taskId`,
    mutate({ strict: true }),
    (req, res) => {
      const deps = resolveRouteDeps(req, res, {
        creating: false,
        kind: 'remember',
      });
      if (!deps) return;
      const assertGenerationOpen = deps.captureGenerationAssertion?.();
      if (!requireOpenGeneration(assertGenerationOpen, res)) return;
      if (!requireTrustedWorkspace(deps, res)) return;
      const requesterClientId = validateOriginatorClientId(deps, req, res);
      if (requesterClientId === null) return;
      const task = deps.lane.get(
        req.params['taskId'],
        requesterClientId,
        'remember',
      );
      if (!task) {
        res.status(404).json({
          error: 'Workspace memory remember task not found',
          code: 'remember_task_not_found',
        });
        return;
      }
      res.status(200).json(task);
    },
  );

  // 【補足】POST forget: query（必須・バイト数上限あり）と scope を受け付ける。
  // remember/dream と異なり、メモリ機能の可否確認（validateManagedMemoryAvailable）は行っていない。
  app.post(`${basePath}/forget`, mutate({ strict: true }), async (req, res) => {
    const deps = resolveRouteDeps(req, res, {
      creating: true,
      kind: 'forget',
    });
    if (!deps) return;
    const assertGenerationOpen = deps.captureGenerationAssertion?.();
    if (!requireOpenGeneration(assertGenerationOpen, res)) return;
    if (!requireTrustedWorkspace(deps, res)) return;
    const body = deps.safeBody(req);
    const query = body['query'];
    const trimmedQuery = typeof query === 'string' ? query.trim() : '';
    if (!trimmedQuery) {
      res.status(400).json({
        error: '`query` must be a non-empty string',
        code: 'invalid_query',
      });
      return;
    }
    if (Buffer.byteLength(trimmedQuery, 'utf8') > MAX_REMEMBER_CONTENT_BYTES) {
      res.status(400).json({
        error: `\`query\` exceeds the ${MAX_REMEMBER_CONTENT_BYTES}-byte limit`,
        code: 'invalid_query',
      });
      return;
    }
    const scopeRaw = body['scope'];
    if (
      scopeRaw !== undefined &&
      scopeRaw !== 'project' &&
      scopeRaw !== 'user'
    ) {
      res.status(400).json({
        error: '`scope` must be "project", "user", or omitted',
        code: 'invalid_scope',
      });
      return;
    }

    const originatorClientId = validateOriginatorClientId(deps, req, res);
    if (originatorClientId === null) return;
    if (!requireOpenGeneration(assertGenerationOpen, res)) return;

    try {
      const task = deps.lane.enqueueForget({
        query: trimmedQuery,
        ...(scopeRaw ? { scope: scopeRaw } : {}),
        ...(originatorClientId ? { originatorClientId } : {}),
        ...(assertGenerationOpen ? { assertGenerationOpen } : {}),
      });
      res.status(202).json(task);
    } catch (err) {
      const code = workspaceMemoryFailureCode(
        err,
        'forget_failed',
        logWorkspaceMemoryExtractionError,
      );
      res.status(publicErrorStatus(code)).json({
        error: publicErrorMessage(code, 'forget'),
        code,
      });
    }
  });

  app.get(
    `${basePath}/forget/:taskId`,
    mutate({ strict: true }),
    (req, res) => {
      const deps = resolveRouteDeps(req, res, {
        creating: false,
        kind: 'forget',
      });
      if (!deps) return;
      const assertGenerationOpen = deps.captureGenerationAssertion?.();
      if (!requireOpenGeneration(assertGenerationOpen, res)) return;
      if (!requireTrustedWorkspace(deps, res)) return;
      const requesterClientId = validateOriginatorClientId(deps, req, res);
      if (requesterClientId === null) return;
      const task = deps.lane.get(
        req.params['taskId'],
        requesterClientId,
        'forget',
      );
      if (!task) {
        res.status(404).json({
          error: 'Workspace memory forget task not found',
          code: 'forget_task_not_found',
        });
        return;
      }
      res.status(200).json(task);
    },
  );

  // 【補足】POST dream: ボディ不要。メモリ機能の可否を確認してからタスクを投入する。
  app.post(`${basePath}/dream`, mutate({ strict: true }), async (req, res) => {
    const deps = resolveRouteDeps(req, res, {
      creating: true,
      kind: 'dream',
    });
    if (!deps) return;
    const assertGenerationOpen = deps.captureGenerationAssertion?.();
    if (!requireOpenGeneration(assertGenerationOpen, res)) return;
    if (!requireTrustedWorkspace(deps, res)) return;
    const originatorClientId = validateOriginatorClientId(deps, req, res);
    if (originatorClientId === null) return;
    if (
      !(await validateManagedMemoryAvailable(
        deps,
        res,
        'dream',
        assertGenerationOpen,
      ))
    )
      return;
    if (!requireOpenGeneration(assertGenerationOpen, res)) return;

    try {
      const task = deps.lane.enqueueDream({
        ...(originatorClientId ? { originatorClientId } : {}),
        ...(assertGenerationOpen ? { assertGenerationOpen } : {}),
      });
      res.status(202).json(task);
    } catch (err) {
      const code = workspaceMemoryFailureCode(
        err,
        'dream_failed',
        logWorkspaceMemoryExtractionError,
      );
      res.status(publicErrorStatus(code)).json({
        error: publicErrorMessage(code, 'dream'),
        code,
      });
    }
  });

  app.get(`${basePath}/dream/:taskId`, mutate({ strict: true }), (req, res) => {
    const deps = resolveRouteDeps(req, res, {
      creating: false,
      kind: 'dream',
    });
    if (!deps) return;
    const assertGenerationOpen = deps.captureGenerationAssertion?.();
    if (!requireOpenGeneration(assertGenerationOpen, res)) return;
    if (!requireTrustedWorkspace(deps, res)) return;
    const requesterClientId = validateOriginatorClientId(deps, req, res);
    if (requesterClientId === null) return;
    const task = deps.lane.get(
      req.params['taskId'],
      requesterClientId,
      'dream',
    );
    if (!task) {
      res.status(404).json({
        error: 'Workspace memory dream task not found',
        code: 'dream_task_not_found',
      });
      return;
    }
    res.status(200).json(task);
  });
}

// 【補足】プライマリワークスペース向けルート（/workspace/memory/...）を登録する。依存は固定。
export function mountWorkspaceMemoryRememberRoutes(
  app: Application,
  deps: WorkspaceRememberRouteDeps,
): void {
  mountWorkspaceMemoryRememberRoutesAt(
    app,
    '/workspace/memory',
    deps.mutate,
    () => deps,
  );
}

// 【補足】ワークスペース指定付きルート（/workspaces/:workspace/memory/...）を登録する。
// resolveRouteDeps がパスの :workspace から対象ランタイムとそのレーンを解決する。
export function mountWorkspaceQualifiedMemoryRememberRoutes(
  app: Application,
  deps: {
    mutate: WorkspaceRememberRouteDeps['mutate'];
    resolveRouteDeps: WorkspaceRememberRouteDepsResolver;
  },
): void {
  mountWorkspaceMemoryRememberRoutesAt(
    app,
    '/workspaces/:workspace/memory',
    deps.mutate,
    deps.resolveRouteDeps,
  );
}
