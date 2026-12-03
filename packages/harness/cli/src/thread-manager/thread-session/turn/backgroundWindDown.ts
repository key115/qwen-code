/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 会话结束前的后台任务收尾：退出前排干排队的主线续跑，等待或强收仍在跑的后台任务，
 * 并逐个上报「已停止」事实；等待上限与硬界由宿主注入的 policy 决定。
 *
 * 到点必须真收：`close()` 返回后 daemon 还在跑，未收掉的任务会变成没有归属的孤儿执行。
 *
 * 日本語
 * セッション終了前のバックグラウンドタスクの後始末を行う。終了前にキューに積まれたメインラインの
 * 継続実行（continuation）を排出（drain）し、まだ動いているバックグラウンドタスクを待つか強制終了し、
 * 1 件ずつ「停止した」という事実を通知する。待ち時間の上限とハード上限（hard bound）は、
 * ホストから注入される policy で決まる。
 *
 * 期限が来たら必ず本当に回収すること: `close()` が返った後もデーモン（daemon）は動き続けるので、
 * 回収されなかったタスクは所有者のいない孤児実行（orphan execution）になってしまう。
 */
// 【補足】このファイルの役割: スレッドセッション（ThreadSession）を閉じる直前の
// 「バックグラウンド作業の後始末ループ」を実装する。
// - 主な呼び出し元: thread-session/threadSession.ts の drainBackgroundWork()
//   （close 処理の途中で drainBackgroundWorkBeforeClose() を await する）。
// - 対象: TaskRegistry（core）に登録されたバックグラウンドの bash / agent / workflow / チームメイト。
// - 停止通知は notifyStopped コールバックで上位へ渡すだけで、ワイヤーフレームの形は上位層が決める。
// - policy は headless/backgroundWindDownPolicy.ts などが作り、未指定時は既定値が使われる。

import {
  ExecutionLifecycleService,
  isInternalAgentTask,
  isTerminalStatus,
  runLogger,
  type BackgroundWindDownPolicy,
  type TaskRegistry,
  type UnifiedTask,
} from '@qwen-code/core';

/** 收尾轮询间隔、强收前的宽限期、终态通知等待上限。 */
// 【補足】後始末のポーリング間隔、強制終了前の猶予期間（grace）、終端状態の通知を待つ上限。
const BACKGROUND_TASK_POLL_MS = 100;
const BACKGROUND_TASK_WIND_DOWN_GRACE_MS = 5_000;
const TERMINAL_NOTIFICATION_WAIT_MS = 240_000;

// 【補足】タスク ID ごとに「終端状態になったのに完了通知がまだ積まれていない」状態を
// 最初に観測した時刻と、待ち上限を超えて諦めたか（expired）を記録する。
interface TerminalNotificationWait {
  firstSeenAt: number;
  expired: boolean;
}

/** 生效上限 = `min(waitCeilingMs, boundMs)`；`waitCeilingMs` 为 `0` 表示无限等，此时只有硬界生效。 */
// 【補足】実効上限 = `min(waitCeilingMs, boundMs)`。`waitCeilingMs` が `0` なら無制限に待つ意味で、
// その場合はハード上限（boundMs）だけが効く。
function effectiveWaitCeilingMs(
  policy: BackgroundWindDownPolicy,
): number {
  const { waitCeilingMs, boundMs } = policy;
  if (boundMs === undefined) return waitCeilingMs;
  return waitCeilingMs > 0 ? Math.min(waitCeilingMs, boundMs) : boundMs;
}

/** running/pending 且未转后台的任务才算在跑；内部 agent 与空闲的进程内队友不算。 */
// 【補足】running/pending で、かつバックグラウンドへ移されていない（isBackgrounded === false）
// ものを除いたタスクだけを「実行中」とみなす。内部エージェントと、アイドル中のプロセス内チームメイトは数えない。
export function isRunningBackgroundTask(task: UnifiedTask): boolean {
  if (
    (task.status !== 'running' && task.status !== 'pending') ||
    isInternalAgentTask(task)
  ) {
    return false;
  }
  // 空闲的进程内队友不算「还在跑」：它只是挂着等下一条消息，为它阻塞退出没有意义。
  // アイドル中のプロセス内チームメイトは「まだ動いている」とはみなさない。次のメッセージを待って
  // ぶら下がっているだけなので、そのために終了をブロックしても意味がない。
  if (task.type === 'in_process_teammate' && task.isIdle) {
    return false;
  }
  // 【補足】`'isBackgrounded' in task` は TypeScript の in 演算子による型の絞り込み（narrowing）。
  // UnifiedTask はユニオン型で、そのプロパティを持つ型だけに絞ってから値を読む。
  if ('isBackgrounded' in task && task.isBackgrounded === false) {
    return false;
  }
  return true;
}

/** 会自己把结果以通知形式送出的后台任务类型。 */
// 【補足】自分で結果を通知の形で送り出すバックグラウンドタスクの種類（bash / agent / workflow）。
export function isNotificationBackedBackgroundTask(task: UnifiedTask): boolean {
  return (
    task.type === 'local_bash' ||
    task.type === 'local_agent' ||
    task.type === 'local_workflow'
  );
}

/** 已到终态、完成通知却还没入队。 */
// 【補足】終端状態に達したが、完了通知がまだキューに積まれていない（notified が false）タスクか。
export function isPendingTerminalTaskNotification(task: UnifiedTask): boolean {
  if (!isNotificationBackedBackgroundTask(task)) {
    return false;
  }
  if ('isBackgrounded' in task && task.isBackgrounded === false) {
    return false;
  }
  return isTerminalStatus(task.status) && !task.notified;
}

/** 通知里的任务 ID：local_agent 用 `taskId`，其余用 `publicId` 兜底 `id`。 */
// 【補足】通知に載せるタスク ID: local_agent は `taskId`、それ以外は `publicId`、無ければ `id` を使う。
export function getTaskNotificationId(task: UnifiedTask): string {
  if (task.type === 'local_agent') return task.taskId;
  return task.publicId ?? task.id;
}

/**
 * 只要还有未发出的终态通知就返回 true；超时未到的通知标记 expired 并不再阻塞退出。
 * `waits` 由调用方跨轮持有：计时要连续，每轮新建就等于永远等不到 240s 上限。
 *
 * 【補足】未送信の終端状態の通知が 1 件でも残っていれば true を返す。待ち上限
 * （TERMINAL_NOTIFICATION_WAIT_MS）を過ぎた通知は expired にして、以降は終了をブロックしない。
 * `waits` は呼び出し元がループをまたいで保持する: 計測を連続させるため。毎回新しく作ると
 * 240 秒の上限に永遠に到達しない。
 */
export function hasPendingTerminalTaskNotifications(
  waits: Map<string, TerminalNotificationWait>,
  tasks: UnifiedTask[],
  now: number,
  sessionId: string,
): boolean {
  let pending = false;
  const currentTaskIds = new Set<string>();

  for (const task of tasks) {
    if (!isPendingTerminalTaskNotification(task)) continue;

    currentTaskIds.add(task.id);
    let wait = waits.get(task.id);
    if (!wait) {
      wait = { firstSeenAt: now, expired: false };
      waits.set(task.id, wait);
    }
    if (wait.expired) continue;

    if (now - wait.firstSeenAt >= TERMINAL_NOTIFICATION_WAIT_MS) {
      wait.expired = true;
      runLogger.warn(
        `[thread-session] Task ${task.id} became terminal but its completion notification was not queued within ${TERMINAL_NOTIFICATION_WAIT_MS}ms; exiting without it.`,
        { sessionId },
      );
      continue;
    }

    pending = true;
  }

  // 【補足】今回の一覧に無くなった（通知済み・削除済みの）タスクの待ち記録を掃除する。
  for (const taskId of waits.keys()) {
    if (!currentTaskIds.has(taskId)) {
      waits.delete(taskId);
    }
  }

  return pending;
}

export interface BackgroundWindDownParams {
  readonly sessionId: string;
  readonly taskRegistry: TaskRegistry;
  /**
   * 报告一个后台任务被强制收尾。中立回调——本模块不构造帧，帧形态由上游适配层决定。
   *
   * 日本語
   * バックグラウンドタスクが強制的に後始末されたことを報告する。中立的なコールバックで、
   * このモジュールはフレームを組み立てない。フレームの形は上流のアダプター層が決める。
   */
  readonly notifyStopped: (notification: {
    taskId: string;
    summary: string;
  }) => void;
  /** 会话级中止信号；会话已经在关就别再等。 （セッション単位の中断シグナル（AbortSignal）。セッションが既に閉じ始めていれば、もう待たない。） */
  readonly signal: AbortSignal;
  /**
   * 会话关闭时的等待策略，由宿主在 open 时注入；`boundMs` 缺省表示不设硬界。
   *
   * 日本語
   * セッションを閉じる時の待機ポリシー。ホストが open 時に注入する。`boundMs` が未指定なら
   * ハード上限を設けない。
   */
  readonly policy: BackgroundWindDownPolicy;
  // 【補足】自セッションのキューに継続実行（continuation）が残っているかを返す。
  readonly hasQueuedContinuation: () => boolean;
  /** 排干排队的主线续跑，返回本轮排干条数（0 表示没有可排的）。 （キューに積まれたメインラインの継続実行を排出し、今回排出した件数を返す（0 は排出対象なし）。） */
  readonly drainContinuations: () => Promise<number>;
}

/**
 * 强收仍在跑的后台任务，逐个上报停止事实。`workflowTerminationReason` 只在等待上限或
 * 硬界触发时给；宽限期到点的正常收尾不带理由。
 *
 * 日本語
 * まだ動いているバックグラウンドタスクを強制的に回収し、1 件ずつ停止の事実を通知する。
 * `workflowTerminationReason` は待ち上限かハード上限に達した時だけ渡す。猶予期間（grace）が
 * 切れた通常の後始末では理由を付けない。
 * 【補足】種類ごとの扱い: local_bash / local_agent は ExecutionLifecycleService.kill() で
 * 実行単位ごとに kill、local_workflow は理由がある時だけ TaskRegistry.kill()、それ以外は待つのをやめるだけ。
 */
function windDownBackgroundTasks(
  params: BackgroundWindDownParams,
  tasks: UnifiedTask[],
  workflowTerminationReason?: 'headless_wait_ceiling',
): void {
  const { sessionId, taskRegistry, notifyStopped } = params;
  for (const task of tasks) {
    if (task.type === 'local_bash') {
      // 强杀后台任务是收尾链的关键节点，必须默认级别可见（runLogger 默认丢弃 debug）。
      // バックグラウンドタスクの強制終了は後始末チェーンの重要な節目なので、既定のログレベルで
      // 見えるようにする（runLogger は既定で debug を捨てる）。
      runLogger.log(
        `[thread-session] Killing background shell ${task.id} after ${BACKGROUND_TASK_WIND_DOWN_GRACE_MS}ms wind-down grace.`,
        { sessionId },
      );
      // 按 executionId 单个杀。绝不能用 ExecutionLifecycleService.terminateAll()：
      // 那是进程级 static 登记表，会杀掉所有会话的后台任务。
      // executionId 単位で個別に kill する。ExecutionLifecycleService.terminateAll() は絶対に使わない:
      // あれはプロセス全体の static な登録表なので、全セッションのバックグラウンドタスクを殺してしまう。
      void ExecutionLifecycleService.kill(task.executionId);
    } else if (task.type === 'local_workflow' && workflowTerminationReason) {
      taskRegistry.kill(task.id, workflowTerminationReason);
      runLogger.log(
        `[thread-session] Stopping Workflow ${task.id} after reaching the background wait ceiling.`,
        { sessionId },
      );
    } else if (task.type === 'local_agent') {
      runLogger.log(
        `[thread-session] Stopping background agent ${task.id} after ${BACKGROUND_TASK_WIND_DOWN_GRACE_MS}ms wind-down grace.`,
        { sessionId },
      );
      void ExecutionLifecycleService.kill(task.executionId);
    } else {
      runLogger.log(
        `[thread-session] No longer waiting for background ${task.type} task ${task.id}.`,
        { sessionId },
      );
    }

    notifyStopped({
      taskId: getTaskNotificationId(task),
      summary: task.description,
    });
  }
}

/**
 * 会话关闭前排干后台工作：直到没有排队续跑、没有运行中任务、没有待发终态通知，
 * 或撞上等待上限与硬界。
 *
 * 日本語
 * セッションを閉じる前にバックグラウンド作業を排出する。キューの継続実行・実行中タスク・
 * 未送信の終端通知がすべて無くなるか、待ち上限またはハード上限に達するまで繰り返す。
 * 【補足】ループ 1 回の流れ:
 *   1. drainSafely() でキューの継続実行を排出する
 *   2. TaskRegistry から実行中タスクと未送信の終端通知を調べ、何も無ければ終了
 *   3. 待ち時間（backgroundWaitStartedAt）を計測し、ハード上限を超えていれば全回収して終了
 *   4. 回収すべき状況なら期限（windDownDeadline）を決め、期限を過ぎたら回収して終了
 *   5. それ以外は BACKGROUND_TASK_POLL_MS 待って次のループへ（signal が中断されたら抜ける）
 */
export async function drainBackgroundWorkBeforeClose(
  params: BackgroundWindDownParams,
): Promise<void> {
  const {
    sessionId,
    taskRegistry,
    signal,
    policy,
    hasQueuedContinuation,
    drainContinuations,
  } = params;

  const terminalNotificationWaits = new Map<string, TerminalNotificationWait>();
  const startedAt = Date.now();
  let backgroundWaitStartedAt: number | null = null;
  let windDownDeadline: number | null = null;

  runLogger.log('[thread-session] background wind-down entered', {
    sessionId,
    waitCeilingMs: policy.waitCeilingMs,
    boundMs: policy.boundMs,
  });

  // 排干续跑失败不能让收尾跳过，否则正好造出本模块要防的孤儿执行：
  // 记 error、不再重试（失败那条已出队），循环继续走到收尾。
  // 継続実行の排出に失敗しても後始末を飛ばしてはいけない。飛ばすとまさにこのモジュールが
  // 防ぎたい孤児実行を生むことになる: error を記録し、再試行はせず（失敗した分は既にキューから出ている）、
  // ループはそのまま後始末まで進める。
  let drainFailed = false;
  const drainSafely = async (): Promise<number> => {
    if (drainFailed) return 0;
    try {
      return await drainContinuations();
    } catch (error) {
      drainFailed = true;
      runLogger.error(
        '[thread-session] draining queued continuations failed during background wind-down; collecting running tasks instead',
        { sessionId, error },
      );
      return 0;
    }
  };

  while (!signal.aborted) {
    const drainedCount = await drainSafely();
    const tasks = taskRegistry.all();
    const runningBackgroundTasks = tasks.filter(isRunningBackgroundTask);
    const hasQueued = hasQueuedContinuation();
    const now = Date.now();
    const hasPendingTerminalNotification = hasPendingTerminalTaskNotifications(
      terminalNotificationWaits,
      tasks,
      now,
      sessionId,
    );

    if (
      !hasQueued &&
      runningBackgroundTasks.length === 0 &&
      !hasPendingTerminalNotification
    ) {
      runLogger.log('[thread-session] background wind-down settled', {
        sessionId,
        durationMs: Date.now() - startedAt,
      });
      return;
    }

    // 没有续跑可排才开始计等待时间；一旦有活可干就把计时清零重来。
    // 排出できる継続実行が無い時だけ待ち時間の計測を始める。やることが出てきたら計測をリセットしてやり直す。
    // 【補足】`??=` は左辺が null/undefined の時だけ代入する演算子（初回の時刻だけを記録する）。
    if (!hasQueued && drainedCount === 0) {
      backgroundWaitStartedAt ??= now;
    } else {
      backgroundWaitStartedAt = null;
    }

    const waitCeiling = effectiveWaitCeilingMs(policy);
    const ceilingExceeded =
      waitCeiling > 0 &&
      backgroundWaitStartedAt !== null &&
      now - backgroundWaitStartedAt >= waitCeiling;

    // 硬界与等待上限分开判：`shouldStartWindDown` 要求还有运行中任务，管不到
    // 「没有运行中任务、只剩一个永远不来的终态通知」；那种状态只能等 240s 的 expired。
    // ハード上限と待ち上限は別々に判定する: `shouldStartWindDown` は実行中タスクが残っていることを
    // 条件にしているので、「実行中タスクは無く、永遠に来ない終端通知だけが残っている」状態は扱えない。
    // その状態は 240 秒の expired を待つしかない。
    if (policy.boundMs !== undefined && now - startedAt >= policy.boundMs) {
      runLogger.warn(
        `[thread-session] Giving up on background work after ${policy.boundMs}ms; closing the session anyway.`,
        { sessionId },
      );
      // 硬界的语义就是「等不下去了」，理由无条件给；不看 ceilingExceeded——
      // `backgroundWaitStartedAt` 每排到一轮活就清零，两者到点不同步。
      // ハード上限の意味は「もう待てない」なので、理由は無条件に付ける。ceilingExceeded は見ない:
      // `backgroundWaitStartedAt` は仕事を排出するたびにリセットされるので、両者の期限は同期しない。
      windDownBackgroundTasks(
        params,
        runningBackgroundTasks,
        'headless_wait_ceiling',
      );
      await drainSafely();
      return;
    }

    // 【補足】回収を始める条件: キューが空で実行中タスクがあり、かつ待ち上限を超えたか、
    // 「終端通知待ちが無く、チームメイトも通知型タスク（bash/agent/workflow）も含まない」場合。
    // 通知型タスクやチームメイトは自分で終わって通知してくれるので、上限までは待つ。
    const shouldStartWindDown =
      !hasQueued &&
      runningBackgroundTasks.length > 0 &&
      (ceilingExceeded ||
        (!hasPendingTerminalNotification &&
          !runningBackgroundTasks.some(
            (task) => task.type === 'in_process_teammate',
          ) &&
          !runningBackgroundTasks.some(isNotificationBackedBackgroundTask)));

    if (shouldStartWindDown) {
      // 上限触发就立刻收（已经等够了），否则给 5s 宽限让任务自己结束。
      // 上限超過なら即座に回収する（もう十分待った）。そうでなければ 5 秒の猶予を与えて自力で終わらせる。
      windDownDeadline ??= ceilingExceeded
        ? now
        : now + BACKGROUND_TASK_WIND_DOWN_GRACE_MS;
    } else {
      windDownDeadline = null;
    }

    if (windDownDeadline !== null && now >= windDownDeadline) {
      if (ceilingExceeded) {
        // daemon 的 stderr 是进程级共享的，多个会话往同一条流写会互相插话，
        // 这里用带 sessionId 的 warn。
        // デーモンの stderr はプロセス全体で共有されており、複数セッションが同じストリームに書くと
        // 出力が混ざるので、ここでは sessionId 付きの warn を使う。
        runLogger.warn(
          `[thread-session] Background tasks are still running after ${Math.round(waitCeiling / 1000)}s; terminating the wait.`,
          { sessionId },
        );
      }
      windDownBackgroundTasks(
        params,
        runningBackgroundTasks,
        ceilingExceeded ? 'headless_wait_ceiling' : undefined,
      );
      await drainSafely();
      return;
    }

    // 【補足】setTimeout を Promise で包んで一定時間待つ。unref() でこのタイマーが
    // Node.js プロセスの終了を妨げないようにする（`?.` は unref が無い環境向けのオプショナル呼び出し）。
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, BACKGROUND_TASK_POLL_MS);
      timer.unref?.();
    });
  }
}
