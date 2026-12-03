/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import { ExecutionLifecycleService } from '../services/executionLifecycleService.js';
import { getBusinessInfoFromContext } from '../utils/sessionIdContext.js';
import type {
  AgentUnifiedTask,
  BashUnifiedTask,
  InternalAgentUnifiedTask,
  UnifiedTask,
  VideoGenUnifiedTask,
  WorkflowUnifiedTask,
} from './unified-task.js';
import {
  isAgentTask,
  isActiveStatus,
  isInternalAgentTask,
  isTerminalStatus,
} from './unified-task.js';
import type { SubagentProgress } from '../agents/types.js';
import type {
  WorkflowProgressItem,
  WorkflowTerminationReason,
} from '../workflows/workflow-types.js';
import type { Message } from '../protocol/transcript/message.js';

// 【補足】このファイルの役割:
// バックグラウンドタスク（unified-task.ts の UnifiedTask）をメモリ上で一元管理する登録簿 TaskRegistry を提供する。
// - 登録・更新・削除のたびに 'task_registered' / 'task_updated' / 'task_removed' イベントを発行し、
//   UI（タスク一覧・詳細表示）や SDK イベント送出がそれを購読する
// - サブエージェント進捗やライブ会話記録の更新は 100ms 単位で間引き（throttle）して再描画の嵐を防ぐ
// - Agent ツールの同時実行数スロット（concurrency slot）の確保/解放も担う
// - 終了したタスクは一定時間後に evictTerminal() でメモリから追い出す
// インスタンス生成: packages/harness/cli/src/ui/AppContainer.tsx（対話 UI）、
// packages/harness/cli/src/thread-manager/thread-session/threadSession.ts（daemon / SDK）。
// シェル実行の自動登録は execution-bridge.ts、停止操作は task-control.ts が行う。

// 【補足】終了タスクを追い出すまでの猶予（30 秒）と、進捗・メッセージ通知の間引き間隔（100ms）。
const EVICT_GRACE_MS = 30_000;
const PROGRESS_THROTTLE_MS = 100;
export const MAX_BASH_OUTPUT_SIZE = 10_000_000;
export const BASH_OUTPUT_TRUNCATION_BUFFER = 1_000_000;

// 【補足】Bash タスクの出力をメモリに保持する上限（約 1,000 万文字）に収める。
// 上限 + バッファ（100 万文字）を超えたときだけ末尾 maxSize 文字に切り詰める。
// バッファ分の余裕を持たせるのは、出力が追記されるたびに毎回 slice（大きな文字列のコピー）が
// 走るのを避け、切り詰めをまとめて行うため。古い出力（先頭側）が捨てられ、最新の出力が残る。
export function truncateBashOutput(
  output: string,
  maxSize = MAX_BASH_OUTPUT_SIZE,
  bufferSize = BASH_OUTPUT_TRUNCATION_BUFFER,
): string {
  if (output.length <= maxSize + bufferSize) {
    return output;
  }

  return output.slice(-maxSize);
}

// 【補足】TaskRegistry が発行するイベント名と、リスナーが受け取る引数（ラベル付きタプル型）の対応表。
// 下の emit / on / off のオーバーライドでこの表を使い、イベント名と引数の型をコンパイル時に検査する
// （素の Node.js EventEmitter は型安全でないため）。
export interface TaskRegistryEvents {
  task_registered: [task: UnifiedTask];
  task_updated: [taskId: string, task: UnifiedTask];
  task_removed: [taskId: string];
}

// 【補足】update() に渡す部分更新オブジェクトの型。各タスク型の Partial（全フィールド省略可能版）のユニオン。
type UnifiedTaskPatch =
  | Partial<BashUnifiedTask>
  | Partial<AgentUnifiedTask>
  | Partial<WorkflowUnifiedTask>
  | Partial<InternalAgentUnifiedTask>
  | Partial<VideoGenUnifiedTask>;

// 【補足】Agent の同時実行スロットが空くのを待っている呼び出し元 1 件分の情報。
// resolve にはスロット解放用の関数を渡す。signal が中断されたら待ち行列から外して reject する。
type AgentSlotWaiter = {
  maxConcurrent: number;
  signal?: AbortSignal;
  onAbort?: () => void;
  resolve: (release: () => void) => void;
  reject: (error: unknown) => void;
};

// A restored idle teammate has no running member loop to do final cleanup.
// 復元されたアイドル状態のチームメイトには、最後の後始末をしてくれる実行中のメンバーループが無い。
// 【補足】そのため、そのチームメイトが起動したシェルを、タスク終了・削除時にここで代わりに止める。
function stopIdleTeammateShells(task: UnifiedTask | undefined): void {
  if (
    task?.type === 'in_process_teammate' &&
    task.isIdle &&
    task.sessionId &&
    isActiveStatus(task.status)
  ) {
    void ExecutionLifecycleService.stopShellsForAgent(
      task.sessionId,
      task.agentId,
    );
  }
}

export class TaskRegistry extends EventEmitter {
  // 【補足】主な内部状態:
  // - tasks: タスク ID → タスク本体
  // - concurrentAgentSlots / agentSlotWaiters: Agent 同時実行数のカウンタと、空き待ちの FIFO キュー
  // - progressThrottles / messageThrottles: タスクごとの最終通知時刻（間引き判定用）
  // - progressFlushTimers / messageFlushTimers: 間引きで保留した通知を後で送るためのタイマー
  // - transcriptViewerCounts: 会話記録ビューアを開いている数（表示中はライブメッセージを保持し続ける）
  private readonly tasks = new Map<string, UnifiedTask>();
  private concurrentAgentSlots = 0;
  private readonly agentSlotWaiters: AgentSlotWaiter[] = [];
  private readonly progressThrottles = new Map<string, number>();
  private readonly progressFlushTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  private readonly messageThrottles = new Map<string, number>();
  private readonly messageFlushTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  private readonly transcriptViewerCounts = new Map<string, number>();

  // 【補足】EventEmitter の emit/on/off を型付きで上書きしている。`K extends keyof TaskRegistryEvents` は
  // 「K はイベント名のどれか」というジェネリクス制約で、引数の型が TaskRegistryEvents[K] に決まる。
  // 実際の処理は親クラス（super）に委ねるだけ。
  override emit<K extends keyof TaskRegistryEvents>(
    event: K,
    ...args: TaskRegistryEvents[K]
  ): boolean {
    return super.emit(event, ...args);
  }

  override on<K extends keyof TaskRegistryEvents>(
    event: K,
    listener: (...args: TaskRegistryEvents[K]) => void,
  ): this {
    return super.on(event, listener as (...args: unknown[]) => void);
  }

  override off<K extends keyof TaskRegistryEvents>(
    event: K,
    listener: (...args: TaskRegistryEvents[K]) => void,
  ): this {
    return super.off(event, listener as (...args: unknown[]) => void);
  }

  // 【補足】タスクを登録する。同じ ID が既にあれば update() として扱う（二重登録しない）。
  register(task: UnifiedTask): void {
    // 创建时固定业务归属，后台完成或重试时不依赖当时所在的异步上下文。
    // 作成時点で業務の帰属（businessId）を確定させる。バックグラウンド完了時やリトライ時に、
    // その時点の非同期コンテキストに依存しないようにするため。
    // 【補足】getBusinessInfoFromContext() は AsyncLocalStorage（Java の ThreadLocal に近い仕組み）から
    // 現在の業務情報を読む。後から読むと別の業務のコンテキストになっている可能性があるので、ここで固定する。
    task = {
      ...task,
      businessId: task.businessId ?? getBusinessInfoFromContext()?.id,
    };
    if (task.type === 'local_bash') {
      task.output = truncateBashOutput(task.output);
    }

    const existing = this.tasks.get(task.id);
    if (existing) {
      this.update(task.id, task);
      return;
    }
    this.tasks.set(task.id, task);
    this.emit('task_registered', task);
  }

  /**
   * Atomically reserves one Agent-tool concurrency slot. The returned release
   * callback is idempotent and must be held until the underlying agent run
   * settles, including when the tool call itself has already backgrounded.
   *
   * 日本語
   * Agent ツールの同時実行スロットを 1 つ、アトミックに確保する。返される解放コールバックは
   * 冪等（何度呼んでも 1 回分しか解放しない）で、ツール呼び出し自体が既にバックグラウンド化した場合も含め、
   * 実際のエージェント実行が決着するまで保持し続けなければならない。
   * 【補足】上限に達していれば待たずに undefined を返す（fail-fast）。呼び出し元は
   * packages/harness/core/src/agents/subagent-tool.ts。JS はシングルスレッドなので、
   * 比較と加算の間に割り込まれることはなく「アトミック」が成り立つ。
   */
  tryAcquireAgentSlot(maxConcurrent: number): (() => void) | undefined {
    if (this.concurrentAgentSlots >= maxConcurrent) return undefined;
    return this.reserveAgentSlot();
  }

  /**
   * Wait for an Agent-tool concurrency slot without changing the configured
   * limit. Used by UltraCode; ordinary Agent calls retain fail-fast behavior.
   *
   * 日本語
   * 設定された上限を変えずに、Agent ツールの同時実行スロットが空くまで待つ。
   * UltraCode で使われる。通常の Agent 呼び出しは従来どおり即座に失敗する（fail-fast）挙動のまま。
   * 【補足】すぐ確保できればそのまま返し、できなければ待ち行列に積んで Promise を返す。
   * signal が中断されたら待ち行列から外して AbortError で reject する。
   */
  acquireAgentSlot(
    maxConcurrent: number,
    signal?: AbortSignal,
  ): Promise<() => void> {
    const immediate = this.tryAcquireAgentSlot(maxConcurrent);
    if (immediate) return Promise.resolve(immediate);
    if (signal?.aborted) {
      return Promise.reject(agentSlotAbortError(signal));
    }

    return new Promise<() => void>((resolve, reject) => {
      const waiter: AgentSlotWaiter = {
        maxConcurrent,
        signal,
        resolve,
        reject,
      };
      if (signal) {
        waiter.onAbort = () => {
          const index = this.agentSlotWaiters.indexOf(waiter);
          if (index >= 0) this.agentSlotWaiters.splice(index, 1);
          reject(agentSlotAbortError(signal));
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      this.agentSlotWaiters.push(waiter);
    });
  }

  // 【補足】スロットを 1 つ確保し、解放関数を返す。解放関数は released フラグで二重解放を防ぎ、
  // 解放したら待ち行列の先頭から順に空きスロットを割り当てる（drainAgentSlotWaiters）。
  private reserveAgentSlot(): () => void {
    this.concurrentAgentSlots++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.concurrentAgentSlots = Math.max(0, this.concurrentAgentSlots - 1);
      this.drainAgentSlotWaiters();
    };
  }

  // 【補足】待ち行列を先頭（FIFO）から処理する。中断済みの待機者は reject して捨て、
  // 先頭の待機者の上限にまだ空きが無ければそこで止める（後ろの待機者を追い越させない）。
  private drainAgentSlotWaiters(): void {
    while (this.agentSlotWaiters.length > 0) {
      const waiter = this.agentSlotWaiters[0];
      if (waiter.signal?.aborted) {
        this.agentSlotWaiters.shift();
        waiter.signal.removeEventListener('abort', waiter.onAbort!);
        waiter.reject(agentSlotAbortError(waiter.signal));
        continue;
      }
      if (this.concurrentAgentSlots >= waiter.maxConcurrent) return;
      this.agentSlotWaiters.shift();
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener('abort', waiter.onAbort);
      }
      waiter.resolve(this.reserveAgentSlot());
    }
  }

  getConcurrentAgentSlotCount(): number {
    return this.concurrentAgentSlots;
  }

  // 【補足】タスクを部分更新する（イミュータブルに新しいオブジェクトを作って差し替える）。処理の流れ:
  //   1. 既存タスクに patch を上書きマージ（businessId だけは作成時の値を維持）
  //   2. Bash 出力を上限内に切り詰め
  //   3. 終了状態になったら: endTime を補完し、アイドルなチームメイトのシェルを停止、保留中の通知タイマーを解除、
  //      ライブメッセージが残っていれば即座に通知して、実行中ツール ID をクリア
  //   4. エージェントのセッション表示（agent-session-view）が外れ、ビューアも無ければ、ライブメッセージを最新 1 件に縮める
  //   5. 保存して 'task_updated' を発行
  update(taskId: string, patch: UnifiedTaskPatch): void {
    const existing = this.tasks.get(taskId);
    if (!existing) return;

    // 更新任务状态时保留创建时的业务 ID，不能把后台结果挪到后续会话。
    // タスク状態の更新時も作成時の業務 ID を保持する。バックグラウンドの結果を後続のセッション（業務）に付け替えてはならない。
    let updated = {
      ...existing,
      ...patch,
      businessId: existing.businessId,
    } as UnifiedTask;
    if (updated.type === 'local_bash') {
      updated.output = truncateBashOutput(updated.output);
    }

    if (isTerminalStatus(updated.status) && !updated.endTime) {
      updated.endTime = Date.now();
    }
    if (isTerminalStatus(updated.status)) {
      stopIdleTeammateShells(existing);
      this.clearProgressFlush(taskId);
      this.clearMessageFlush(taskId);
      if (isAgentTask(updated) && updated.liveMessages?.length) {
        this.emitMessages(taskId, updated, Date.now());
        updated = {
          ...updated,
          inProgressToolUseIds: undefined,
        };
      }
    }

    if (
      isAgentTask(updated) &&
      existing.type !== 'local_bash' &&
      isAgentTask(existing) &&
      existing.retainReason === 'agent-session-view' &&
      updated.retainReason !== 'agent-session-view' &&
      (this.transcriptViewerCounts.get(taskId) ?? 0) === 0 &&
      updated.liveMessages &&
      updated.liveMessages.length > 1
    ) {
      updated = {
        ...updated,
        liveMessages: updated.liveMessages.slice(-1),
      };
    }

    this.tasks.set(taskId, updated);
    this.emit('task_updated', taskId, updated);
  }

  /**
   * Update agent progress with throttling to avoid excessive re-renders.
   * The progress object is stored by reference (not cloned) for efficiency.
   *
   * 日本語
   * 過剰な再描画を避けるため、間引き（throttling）付きでエージェントの進捗を更新する。
   * 効率のため、進捗オブジェクトは複製せず参照のまま保存する。
   * 【補足】前回通知から 100ms 未満なら、既存オブジェクトにだけ反映（Object.assign で直接書き換え）し、
   * 残り時間後に 1 回だけ通知するタイマーを予約する。100ms 以上経っていれば即座に新オブジェクトで通知する。
   * 結果として「最初は即時、その後は最大 100ms に 1 回」の通知になる。
   */
  updateProgress(taskId: string, progress: SubagentProgress): void {
    const existing = this.tasks.get(taskId);
    if (!existing || !isAgentTask(existing)) return;

    const now = Date.now();
    const lastUpdate = this.progressThrottles.get(taskId);
    if (lastUpdate !== undefined && now - lastUpdate < PROGRESS_THROTTLE_MS) {
      Object.assign(existing, { progress });
      this.scheduleProgressFlush(taskId, PROGRESS_THROTTLE_MS - (now - lastUpdate));
      return;
    }

    this.clearProgressFlush(taskId);
    this.emitProgress(taskId, { ...existing, progress }, now);
  }

  // 【補足】実行中ワークフローの進捗項目を既存の進捗とマージし、ログ（最大 1000 件超なら直近 500 件）と
  // 使用量（エージェント数・トークン数・ツール呼び出し数）を再計算して更新する。
  // `.filter((item): item is Extract<...> => ...)` は型ガード付き filter で、結果の配列型を
  // workflow_log 型だけに絞り込む（Extract はユニオン型から条件に合う型を取り出すユーティリティ型）。
  updateWorkflowProgress(taskId: string, items: WorkflowProgressItem[]): void {
    const existing = this.tasks.get(taskId);
    if (
      !existing ||
      existing.type !== 'local_workflow' ||
      existing.status !== 'running'
    ) {
      return;
    }

    const merged = mergeWorkflowProgress(existing.progress, items);
    const logs = merged
      .filter((item): item is Extract<WorkflowProgressItem, { type: 'workflow_log' }> =>
        item.type === 'workflow_log',
      )
      .map((item) => item.message);
    const usage = computeWorkflowUsage(merged);
    this.update(taskId, {
      progress: merged,
      logs: logs.length > 1000 ? logs.slice(-500) : logs,
      agentCount: usage.agentCount,
      totalTokens: usage.totalTokens,
      totalToolCalls: usage.totalToolCalls,
    } as UnifiedTaskPatch);
  }

  // 【補足】ワークフロー内の個々のエージェント用 AbortController を登録/削除する（controller が undefined なら削除）。
  // skipWorkflowAgent / retryWorkflowAgent で個別に中断するために使う。
  setWorkflowAgentController(
    taskId: string,
    agentKey: string,
    controller: AbortController | undefined,
  ): void {
    const existing = this.tasks.get(taskId);
    if (
      !existing ||
      existing.type !== 'local_workflow' ||
      existing.status !== 'running'
    ) {
      return;
    }

    const agentControllers = { ...existing.agentControllers };
    if (controller) {
      agentControllers[agentKey] = controller;
    } else {
      delete agentControllers[agentKey];
    }
    this.update(taskId, { agentControllers });
  }

  // 【補足】ユーザー操作でワークフロー内の 1 エージェントをスキップ / 再試行させる。
  // どちらも該当エージェントを中断し、中断理由（'user-skip' / 'user-retry'）でワークフロー側が挙動を変える。
  skipWorkflowAgent(taskId: string, agentKey: string): boolean {
    return this.abortWorkflowAgent(taskId, agentKey, 'user-skip');
  }

  retryWorkflowAgent(taskId: string, agentKey: string): boolean {
    return this.abortWorkflowAgent(taskId, agentKey, 'user-retry');
  }

  // 【補足】実行中のワークフローを一時停止する。全体の AbortController を 'workflow-pause' で中断し、
  // 状態を paused に変える（終了状態ではないので後で再開できる想定【推測】）。成功時のみ true。
  pauseWorkflow(taskId: string): boolean {
    const existing = this.tasks.get(taskId);
    if (!existing || existing.type !== 'local_workflow') return false;
    if (existing.status !== 'running' || !existing.abortController) return false;

    existing.abortController.abort('workflow-pause');
    this.update(taskId, {
      status: 'paused',
      endTime: Date.now(),
      notified: true,
      abortController: undefined,
      agentControllers: undefined,
    } as UnifiedTaskPatch);
    return true;
  }

  private abortWorkflowAgent(
    taskId: string,
    agentKey: string,
    reason: 'user-skip' | 'user-retry',
  ): boolean {
    const existing = this.tasks.get(taskId);
    if (!existing || existing.type !== 'local_workflow') return false;

    if (existing.status !== 'running') return false;
    const controller = existing.agentControllers?.[agentKey];
    if (!controller || controller.signal.aborted) return false;
    controller.abort(reason);
    return true;
  }

  // 【補足】間引きで保留した進捗通知を delay ミリ秒後に 1 回だけ送るタイマーを予約する（予約済みなら何もしない）。
  // unref() はタイマーがプロセス終了を妨げないようにする指定。環境によっては unref が無いので `?.()` で安全に呼ぶ。
  private scheduleProgressFlush(taskId: string, delay: number): void {
    if (this.progressFlushTimers.has(taskId)) return;

    const timer = setTimeout(() => {
      this.progressFlushTimers.delete(taskId);
      const latest = this.tasks.get(taskId);
      if (!latest || !isAgentTask(latest)) return;
      this.emitProgress(taskId, { ...latest }, Date.now());
    }, Math.max(0, delay));

    const maybeUnref = timer as ReturnType<typeof setTimeout> & {
      unref?: () => void;
    };
    maybeUnref.unref?.();
    this.progressFlushTimers.set(taskId, timer);
  }

  private emitProgress(
    taskId: string,
    task: AgentUnifiedTask,
    timestamp: number,
  ): void {
    this.progressThrottles.set(taskId, timestamp);
    this.tasks.set(taskId, task);
    this.emit('task_updated', taskId, task);
  }

  private clearProgressFlush(taskId: string): void {
    const timer = this.progressFlushTimers.get(taskId);
    if (!timer) return;
    clearTimeout(timer);
    this.progressFlushTimers.delete(taskId);
  }

  /**
   * Retain the live suffix for a transcript viewer while it loads a disk
   * snapshot. The returned release callback is idempotent. Viewers are counted
   * per agent task so multiple mounted views cannot release each other's data.
   *
   * 日本語
   * 会話記録ビューアがディスク上のスナップショットを読み込んでいる間、ライブな末尾部分を保持し続ける。
   * 返される解放コールバックは冪等。ビューア数はエージェントタスクごとに数えるので、
   * 複数の表示が同時に開かれていても、互いのデータを解放し合うことはない。
   * 【補足】最後のビューアが閉じられたら、ディスクに記録が残る（outputPath がある）タスクについて
   * ライブメッセージを最新 1 件に縮め、メモリを節約する。
   * 呼び出し元: packages/harness/cli/src/ui/components/messages/SubagentGroupDisplay.tsx。
   */
  acquireTranscriptViewer(taskId: string): () => void {
    const task = this.tasks.get(taskId);
    if (!task || !isAgentTask(task)) return () => {};

    this.transcriptViewerCounts.set(
      taskId,
      (this.transcriptViewerCounts.get(taskId) ?? 0) + 1,
    );
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const nextCount = (this.transcriptViewerCounts.get(taskId) ?? 1) - 1;
      if (nextCount > 0) {
        this.transcriptViewerCounts.set(taskId, nextCount);
        return;
      }
      this.transcriptViewerCounts.delete(taskId);
      const latest = this.tasks.get(taskId);
      if (
        latest &&
        isAgentTask(latest) &&
        latest.retainReason !== 'agent-session-view' &&
        latest.outputPath &&
        latest.liveMessages &&
        latest.liveMessages.length > 1
      ) {
        const updated = {
          ...latest,
          liveMessages: latest.liveMessages.slice(-1),
        };
        this.tasks.set(taskId, updated);
        this.emit('task_updated', taskId, updated);
      }
    };
  }

  /**
   * Append one live agent transcript event with throttling. Normally only the
   * newest event is retained to cover the interval before its transcript write
   * commits. An actively viewed independent transcript keeps the suffix that
   * arrived since its disk snapshot; leaving that view collapses it to one.
   * The viewed suffix is intentionally mutated in place to avoid repeatedly
   * copying a growing transcript; `transcriptVersion` is its change signal.
   *
   * 日本語
   * ライブなエージェントの会話記録イベントを 1 件、間引き付きで追加する。通常は、会話記録の
   * ディスク書き込みが確定するまでの間を埋めるため、最新のイベント 1 件だけを保持する。
   * 独立した会話記録を表示中の場合は、ディスクのスナップショット以降に届いた末尾部分を保持し、
   * 表示を閉じると 1 件に縮める。表示中の末尾部分は、伸び続ける会話記録を何度もコピーしないよう
   * 意図的にその場で書き換える。その変化のシグナルが `transcriptVersion`。
   * 【補足】同じ uuid のメッセージが続けて届いた場合（ストリーミング中の更新など）は末尾を置き換え、
   * 違えば追加する。ディスク記録が無い（outputPath なし）タスクは、ここが唯一の記録なので全件保持する。
   */
  appendMessage(
    taskId: string,
    message: Message,
    inProgressIds: string[],
  ): void {
    const existing = this.tasks.get(taskId);
    if (!existing || !isAgentTask(existing)) return;

    const currentMessages = existing.liveMessages ?? [];
    const retainViewedSuffix =
      existing.retainReason === 'agent-session-view' ||
      (this.transcriptViewerCounts.get(taskId) ?? 0) > 0 ||
      !existing.outputPath;
    let liveMessages: Message[];
    if (retainViewedSuffix) {
      liveMessages = currentMessages;
      const lastIndex = liveMessages.length - 1;
      if (lastIndex >= 0 && liveMessages[lastIndex].uuid === message.uuid) {
        liveMessages[lastIndex] = message;
      } else {
        liveMessages.push(message);
      }
    } else {
      liveMessages = [message];
    }
    const updated: AgentUnifiedTask = {
      ...existing,
      liveMessages,
      inProgressToolUseIds: [...inProgressIds],
      transcriptVersion: (existing.transcriptVersion ?? 0) + 1,
    };

    const now = Date.now();
    const lastUpdate = this.messageThrottles.get(taskId);
    if (lastUpdate !== undefined && now - lastUpdate < PROGRESS_THROTTLE_MS) {
      this.tasks.set(taskId, updated);
      this.scheduleMessageFlush(taskId, PROGRESS_THROTTLE_MS - (now - lastUpdate));
      return;
    }

    this.clearMessageFlush(taskId);
    this.emitMessages(taskId, updated, now);
  }

  private scheduleMessageFlush(taskId: string, delay: number): void {
    if (this.messageFlushTimers.has(taskId)) return;

    const timer = setTimeout(() => {
      this.messageFlushTimers.delete(taskId);
      const latest = this.tasks.get(taskId);
      if (!latest || !isAgentTask(latest)) return;
      this.emitMessages(taskId, { ...latest }, Date.now());
    }, Math.max(0, delay));

    const maybeUnref = timer as ReturnType<typeof setTimeout> & {
      unref?: () => void;
    };
    maybeUnref.unref?.();
    this.messageFlushTimers.set(taskId, timer);
  }

  private emitMessages(
    taskId: string,
    task: AgentUnifiedTask,
    timestamp: number,
  ): void {
    this.messageThrottles.set(taskId, timestamp);
    this.tasks.set(taskId, task);
    this.emit('task_updated', taskId, task);
  }

  // 【補足】保留中のメッセージ通知を待たずに即座に送る。
  flushMessages(taskId: string): void {
    this.clearMessageFlush(taskId);
    const latest = this.tasks.get(taskId);
    if (!latest || !isAgentTask(latest)) return;
    this.emitMessages(taskId, { ...latest }, Date.now());
  }

  private clearMessageFlush(taskId: string): void {
    const timer = this.messageFlushTimers.get(taskId);
    if (!timer) return;
    clearTimeout(timer);
    this.messageFlushTimers.delete(taskId);
  }

  /**
   * Mutate bash task output in place for performance (avoids cloning large strings).
   * Only emits event if `notify` is true (e.g. when the panel is visible).
   *
   * 日本語
   * 性能のため、Bash タスクの出力をその場で書き換える（大きな文字列を持つオブジェクトの複製を避ける）。
   * `notify` が true のとき（例: パネルが表示されているとき）だけイベントを発行する。
   * 【補足】出力全体を置き換える版。execution-bridge.ts でスナップショット形式の出力に使われる。
   */
  updateBashOutput(taskId: string, output: string, notify: boolean): void {
    const existing = this.tasks.get(taskId);
    if (!existing || existing.type !== 'local_bash') return;

    existing.output = truncateBashOutput(output);
    if (notify) {
      this.emit('task_updated', taskId, existing);
    }
  }

  /**
   * Append a bash output delta and keep only a bounded tail in memory.
   * Only emits event if `notify` is true (e.g. when the panel is visible).
   *
   * 日本語
   * Bash 出力の差分を追記し、メモリには上限付きの末尾部分だけを残す。
   * `notify` が true のとき（例: パネルが表示されているとき）だけイベントを発行する。
   */
  appendBashOutput(taskId: string, chunk: string, notify: boolean): void {
    if (chunk.length === 0) return;
    const existing = this.tasks.get(taskId);
    if (!existing || existing.type !== 'local_bash') return;

    existing.output = truncateBashOutput(existing.output + chunk);
    if (notify) {
      this.emit('task_updated', taskId, existing);
    }
  }

  // 【補足】タスクと関連する内部状態（間引き情報・タイマー・ビューア数）をすべて削除し、'task_removed' を発行する。
  remove(taskId: string): void {
    const task = this.tasks.get(taskId);
    if (!task) return;
    stopIdleTeammateShells(task);
    this.tasks.delete(taskId);
    this.progressThrottles.delete(taskId);
    this.messageThrottles.delete(taskId);
    this.transcriptViewerCounts.delete(taskId);
    this.clearProgressFlush(taskId);
    this.clearMessageFlush(taskId);
    this.emit('task_removed', taskId);
  }

  get(taskId: string): UnifiedTask | undefined {
    return this.tasks.get(taskId);
  }

  // 【補足】公開 ID / 実行 ID での検索は全件の線形探索（タスク数は少ない前提）。
  getByPublicId(publicId: string): UnifiedTask | undefined {
    for (const task of this.tasks.values()) {
      if (task.publicId === publicId) return task;
    }
    return undefined;
  }

  getByExecutionId(executionId: number): UnifiedTask | undefined {
    for (const task of this.tasks.values()) {
      if (task.executionId === executionId) return task;
    }
    return undefined;
  }

  all(): UnifiedTask[] {
    return [...this.tasks.values()];
  }

  /**
   * Count of running background tasks. Foreground agents
   * (isBackgrounded === false) are excluded so the status bar
   * only reflects genuinely backgrounded work.
   *
   * 日本語
   * 実行中のバックグラウンドタスクの数。フォアグラウンドのエージェント（isBackgrounded === false）は
   * 除外するので、ステータスバーには本当にバックグラウンドで動いている作業だけが反映される。
   * 【補足】isBackgrounded プロパティを持たない種類（ワークフロー等）は常にバックグラウンド扱いで数える。
   */
  runningCount(): number {
    let count = 0;
    for (const task of this.tasks.values()) {
      if (
        isActiveStatus(task.status) &&
        (!('isBackgrounded' in task) || task.isBackgrounded)
      ) {
        count++;
      }
    }
    return count;
  }

  // 【補足】指定のセッション・業務に、まだ終わっていないバックグラウンドタスクがあるか。
  // background-continuation-registry.ts の hasUnfinishedBackgroundWork() から呼ばれ、
  // セッションの完了報告を遅らせるかどうかの判定に使われる。paused も「未完了」に含まれる。
  hasUnfinishedBackgroundTasks(
    sessionId: string,
    businessId: string
  ): boolean {
    return [...this.tasks.values()].some(
      (task) =>
        task.sessionId === sessionId &&
        task.businessId === businessId &&
        !isTerminalStatus(task.status) &&
        (!('isBackgrounded' in task) || task.isBackgrounded !== false),
    );
  }

  /**
   * Evict a terminal-status task after its grace period has elapsed.
   * Returns true if the task was removed.
   *
   * 日本語
   * 終了状態のタスクを、猶予期間が過ぎた後にメモリから追い出す。削除した場合は true を返す。
   * 【補足】追い出さない条件: 終了していない / 完了通知前 / retainReason あり（UI で表示中）/
   * ビューアが開いている / ディスク記録の無いエージェントタスク / 終了から 30 秒未満。
   */
  evictTerminal(taskId: string): boolean {
    const task = this.tasks.get(taskId);
    if (!task) return false;
    if (!isTerminalStatus(task.status)) return false;
    if (!task.notified) return false;
    if (task.retainReason) return false;
    if ((this.transcriptViewerCounts.get(taskId) ?? 0) > 0) return false;
    // Without a durable transcript this task is the only lossless source for
    // Ctrl+O. Keep it for the session instead of silently degrading history.
    // 永続的な会話記録が無い場合、このタスクが Ctrl+O（詳細表示）用の唯一の欠損のない情報源になる。
    // 履歴を黙って劣化させるのではなく、セッションの間は保持し続ける。
    if (isAgentTask(task) && !task.outputPath && task.liveMessages?.length) {
      return false;
    }

    const evictAfter = (task.endTime ?? task.startTime) + EVICT_GRACE_MS;
    if (Date.now() < evictAfter) return false;

    this.remove(taskId);
    return true;
  }

  /**
   * Evict all terminal tasks whose grace period has elapsed.
   *
   * 日本語
   * 猶予期間が過ぎたすべての終了済みタスクを追い出す。
   * 【補足】packages/harness/cli/src/ui/AppContainer.tsx から 1 秒間隔で定期的に呼ばれる。
   * キー一覧を先に配列へコピーしてから回すのは、反復中に remove() で Map が変わるため。
   */
  evictAllTerminal(): void {
    for (const taskId of [...this.tasks.keys()]) {
      this.evictTerminal(taskId);
    }
  }

  /** Mark a task once its completion notification has been queued. （完了通知をキューに積んだ時点で、タスクを通知済みにする） */
  markNotified(taskId: string): void {
    const task = this.tasks.get(taskId);
    if (!task || task.notified) return;
    this.update(taskId, { notified: true });
  }

  /** Kill a task by claiming its status before aborting it with the first reason. （先に状態を killed として確定させてから、最初の理由で中断することでタスクを終了させる） */
  // 【補足】状態を先に確定させることで、中断に伴って発生する後続の状態更新（failed 等）より killed が優先される
  // （execution-bridge.ts の終了処理も既存の killed を維持する）。2 回目以降の kill は終了状態なので何もしない。
  // ワークフローは全体とサブエージェントの AbortController をすべて中断する。それ以外は状態更新だけで、
  // 実プロセスの停止は呼び出し側（task-control.ts など）が ExecutionLifecycleService.kill で行う。
  kill(taskId: string, reason: WorkflowTerminationReason = 'unknown'): void {
    const task = this.tasks.get(taskId);
    if (!task || isTerminalStatus(task.status)) return;
    if (isInternalAgentTask(task) && task.killable === false) return;
    if (task.type === 'local_workflow') {
      const abortController = task.abortController;
      const agentControllers = Object.values(task.agentControllers ?? {});
      this.update(taskId, {
        status: 'killed',
        endTime: Date.now(),
        abortController: undefined,
        agentControllers: undefined,
      });
      abortController?.abort(reason);
      for (const controller of agentControllers) {
        controller.abort(reason);
      }
      return;
    }
    this.update(taskId, { status: 'killed', endTime: Date.now() });
  }

  size(): number {
    return this.tasks.size;
  }

  // 【補足】全タスクと内部状態を破棄する（セッション終了時など）。スロット待ちの呼び出し元はすべて AbortError で reject する。
  // splice(0) は配列の全要素を取り出しつつ元の配列を空にするイディオム。
  clear(): void {
    for (const task of this.tasks.values()) stopIdleTeammateShells(task);
    for (const timer of this.progressFlushTimers.values()) {
      clearTimeout(timer);
    }
    for (const timer of this.messageFlushTimers.values()) {
      clearTimeout(timer);
    }
    this.tasks.clear();
    this.concurrentAgentSlots = 0;
    for (const waiter of this.agentSlotWaiters.splice(0)) {
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener('abort', waiter.onAbort);
      }
      waiter.reject(
        new DOMException('Agent slot wait cancelled', 'AbortError'),
      );
    }
    this.progressThrottles.clear();
    this.progressFlushTimers.clear();
    this.messageThrottles.clear();
    this.messageFlushTimers.clear();
    this.transcriptViewerCounts.clear();
  }
}

// 【補足】中断理由が Error ならそれを、そうでなければ標準的な AbortError（DOMException）を作って返す。
function agentSlotAbortError(signal: AbortSignal): unknown {
  return signal.reason instanceof Error
    ? signal.reason
    : new DOMException('Agent slot wait aborted', 'AbortError');
}

// 【補足】ワークフロー進捗のマージ。処理の流れ:
//   1. 既存項目を順に並べ、ログ以外は "種類:index" をキーに位置を記録する
//   2. 新しい項目のうち、ログは末尾に追加。キーが既存にあればその位置の項目を更新、無ければ追加
//   3. ログが 1000 件を超えたら、ログ以外の項目は残しつつログだけ直近 500 件に減らす
// 例: 既存 [agent:0(running)], 新規 [agent:0(done), log "x"] → [agent:0(done), log "x"]
function mergeWorkflowProgress(
  existing: WorkflowProgressItem[],
  incoming: WorkflowProgressItem[],
): WorkflowProgressItem[] {
  const merged: WorkflowProgressItem[] = [];
  const indexes = new Map<string, number>();

  const keyFor = (item: WorkflowProgressItem): string | undefined => {
    if (item.type === 'workflow_log') return undefined;
    return `${item.type}:${item.index}`;
  };

  for (const item of existing) {
    const key = keyFor(item);
    if (key) indexes.set(key, merged.length);
    merged.push(item);
  }

  for (const item of incoming) {
    const key = keyFor(item);
    if (!key) {
      merged.push(item);
      continue;
    }
    const index = indexes.get(key);
    if (index === undefined) {
      indexes.set(key, merged.length);
      merged.push(item);
    } else {
      merged[index] = mergeWorkflowProgressItem(merged[index], item);
    }
  }

  const logIndexes = merged
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => item.type === 'workflow_log')
    .map(({ index }) => index);
  if (logIndexes.length <= 1000) return merged;

  const keepLogs = new Set(logIndexes.slice(-500));
  return merged.filter(
    (item, index) => item.type !== 'workflow_log' || keepLogs.has(index),
  );
}

// 【補足】同じ種類の進捗項目同士を、新しい側の「undefined でない値」だけで上書きマージする
// （部分的な進捗更新で既存の値を undefined で消さないため）。種類が違う場合やログの場合は新しい項目で置き換える。
function mergeWorkflowProgressItem(
  previous: WorkflowProgressItem,
  next: WorkflowProgressItem,
): WorkflowProgressItem {
  if (previous.type !== next.type || previous.type === 'workflow_log') {
    return next;
  }
  const definedNextEntries = Object.entries(next).filter(
    ([, value]) => value !== undefined,
  );
  return {
    ...previous,
    ...Object.fromEntries(definedNextEntries),
  } as WorkflowProgressItem;
}

// 【補足】ワークフロー内のエージェント項目から、エージェント数（index の重複を除く）と
// トークン数・ツール呼び出し数の合計を集計する。
function computeWorkflowUsage(items: WorkflowProgressItem[]): {
  agentCount: number;
  totalTokens: number;
  totalToolCalls: number;
} {
  const agents = new Set<number>();
  let totalTokens = 0;
  let totalToolCalls = 0;
  for (const item of items) {
    if (item.type !== 'workflow_agent') continue;
    agents.add(item.index);
    totalTokens += item.tokens ?? 0;
    totalToolCalls += item.toolCalls ?? 0;
  }
  return { agentCount: agents.size, totalTokens, totalToolCalls };
}
