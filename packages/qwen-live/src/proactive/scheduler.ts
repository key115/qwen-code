/**
 * @license
 * Copyright 2026 Alibaba Group Holding Limited
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 * Adapted to TypeScript from qwen-omni-realtime-agent; modified for Qwen Live.
 */

// 【補足】このファイルの役割: Proactive（能動通知）タスクの実行エンジン（ProactiveScheduler）。
// 1 通話（ライブセッション）につき 1 つ作られ、次を担当する:
// - タスク台帳（task-manager.ts の ProactiveTaskManager）の操作と、知覚監視タスクごとの
//   監視モデル接続（realtime-monitor.ts の DashScopeRealtimeMonitor）の作成・破棄
// - マイク音声（feedAudio）・カメラ画像（feedImage / captureVision）を各モニターへ配る
// - 定期ポーリング（poll）で十分なメディアが溜まったモニターに評価を依頼し、結果が発火なら通知を作る
// - 時刻リマインダーのタイマー管理
// - 通知（delivery）のライフサイクル管理: queued（待ち）→ announcing（読み上げ中）→ 完了/失敗/延期
// 呼び出し元: packages/qwen-live/src/orchestrator/live-session.ts（new ProactiveScheduler(...)、
// ツール呼び出しで create*/updateTask/cancelTasks、通知の読み上げ開始・完了で announcementStarted /
// acknowledgeDelivery など）。onEvent コールバックで live-session に [PROACTIVE_EVENT] を渡し、
// 会話モデルがユーザーに話しかける。
// 世代（generation）による整合性: タスク更新・取消のたびに世代が変わり、古い世代のモニター結果・
// タイマー・通知はすべて無視される。非同期処理の「遅れて届いた古い結果」による誤動作を防ぐ要。

import { randomUUID } from 'node:crypto';
import type { ProactiveConfig } from '../config.js';
import type { MonitorDebugStore } from './monitor-debug-store.js';
import {
  QWEN_REALTIME_INPUT_SAMPLE_RATE,
  QWEN_REALTIME_LIMITS,
} from '../realtime/realtime-session.js';
import {
  DashScopeRealtimeMonitor,
  type DashScopeRealtimeMonitorCallbacks,
  type DashScopeRealtimeMonitorOptions,
  type ProactiveRealtimeMonitor,
} from './realtime-monitor.js';
import {
  buildMonitorInstruction,
  formatProactiveEvent,
  type MonitorEvaluationResult,
} from './monitor-protocol.js';
import {
  ProactiveTaskManager,
  type CreateMonitorInput,
  type CreateNarrationInput,
  type CreateTimerInput,
  type PerceptionTask,
  type ProactiveTask,
  type TaskSelector,
  type UpdateTaskInput,
} from './task-manager.js';

// 【補足】setTimeout に渡せる最大値（2^31-1 ミリ秒 ≒ 24.8 日）。これを超えると Node.js は即時実行して
// しまうため、長いタイマーはこの長さ以下の区間に分けて張り直す（scheduleTimerSegment()）。
const MAX_TIMEOUT_MS = 2_147_483_647;

// 【補足】タスクごとの「直近に監視モデルへ送ったメディアの記録」。評価を始めてよいだけの映像・音声が
// 溜まったか（hasWarmEvidence）を判断するのに使う。vision は送ったフレームの時刻、visionStartedAt は
// 連続したフレーム列の開始時刻、audio は送った音声チャンクの時刻とバイト数。
interface MediaEvidence {
  vision: number[];
  visionStartedAt?: number;
  audio: Array<{ capturedAt: number; bytes: number }>;
}

// 【補足】繰り返しタスクの発火後状態。cooldownUntil まではメディア供給と評価を止める（0 なら解除済み）。
// awaitingFalse は 'event' モードで「一度条件が不成立に戻るまで再発火しない」ためのフラグ
// （同じ状況が続く間に何度も通知しないよう、立ち上がりエッジだけを拾う）。
interface RepeatState {
  cooldownUntil: number;
  awaitingFalse: boolean;
}

// 【補足】時刻リマインダー 1 件のタイマー情報。deadline は発火予定時刻（ミリ秒）。
// ReturnType<typeof setTimeout> は「setTimeout の戻り値の型」（Node.js では Timeout オブジェクト）。
interface TimerRecord {
  generation: number;
  deadline: number;
  timer?: ReturnType<typeof setTimeout>;
}

// 【補足】ユーザーへの通知 1 件。event は formatProactiveEvent() で作った [PROACTIVE_EVENT] テキストで、
// live-session.ts が会話モデルに注入する。deliveryId・taskId・taskGeneration の 3 つで同一性を判定する。
export interface ProactiveDelivery {
  taskId: string;
  taskGeneration: number;
  deliveryId: string;
  event: string;
}

// 【補足】未完了の通知の状態。queued = 読み上げ待ち、announcing = 読み上げ中。
interface DeliveryRecord {
  delivery: ProactiveDelivery;
  status: 'queued' | 'announcing';
}

// 【補足】監視モデル（DashScope Realtime API）への接続情報。
export interface ProactiveSchedulerRealtimeConfig {
  endpoint: string;
  apiKey?: string;
  model: string;
}

// 【補足】スケジューラの設定とコールバック:
// - config: 評価間隔・fps・ウィンドウ長・クールダウンなど（config.ts の ProactiveConfig）
// - onEvent: 通知を live-session に渡す。false を返すと受け付け拒否（通知失敗扱い）
// - onDeliveryInvalidated: 取消・更新・失敗で通知が無効になったとき、キューから取り下げさせる
// - onTaskChanged: UI（WebShell 等）へのタスク状態通知。notification は通知の進行状況
// - captureVision: 画面/カメラ画像を能動的に取得する関数（指定時のみ定期キャプチャを行う）
// - createMonitor / now: テストでモニターや時計を差し替えるための注入ポイント
// - debug: 診断ログ
export interface ProactiveSchedulerOptions {
  config: ProactiveConfig;
  realtime: ProactiveSchedulerRealtimeConfig;
  onEvent: (delivery: ProactiveDelivery) => boolean;
  onDeliveryInvalidated?: (delivery: ProactiveDelivery) => void;
  /** Called exactly once when a task first enters the failed state. （タスクが初めて失敗状態になったときにちょうど 1 回だけ呼ばれる） */
  onTaskFailed?: (task: ProactiveTask, error: string) => void;
  onTaskChanged?: (
    task: ProactiveTask,
    notification?: 'queued' | 'speaking' | 'delivered',
  ) => void;
  captureVision?: () => Promise<string | undefined>;
  monitorDebug?: MonitorDebugStore;
  createMonitor?: (
    options: DashScopeRealtimeMonitorOptions,
    callbacks: DashScopeRealtimeMonitorCallbacks,
  ) => ProactiveRealtimeMonitor;
  now?: () => number;
  debug?: (event: string, details: Record<string, unknown>) => void;
}

/** The call-scoped surface consumed by LiveSession and its tests. （LiveSession とそのテストが使う、通話スコープの操作インターフェース） */
// 【補足】テストではこのインターフェースを満たす偽物（フェイク）を差し込める。
export interface ProactiveSchedulerControl {
  createPerceptionMonitor(input: CreateMonitorInput): ProactiveTask;
  createLiveNarration(input: CreateNarrationInput): ProactiveTask;
  createTimer(input: CreateTimerInput): ProactiveTask;
  updateTask(input: UpdateTaskInput): ProactiveTask;
  cancelTasks(selector: TaskSelector): ProactiveTask[];
  cancelTaskById(taskId: string): ProactiveTask | undefined;
  listTasks(): ProactiveTask[];
  feedAudio(pcm16: Uint8Array): void;
  feedImage(jpegBase64: string): void;
  resetVisualSource(): void;
  announcementStarted(delivery: ProactiveDelivery): void;
  deferDelivery(delivery: ProactiveDelivery): boolean;
  acknowledgeDelivery(delivery: ProactiveDelivery): void;
  failDelivery(delivery: ProactiveDelivery, error: string): void;
  dispose(): void;
}

// 【補足】主な内部状態（いずれも taskId または deliveryId をキーにした Map）:
// monitors = 監視モデル接続、evidence = 送ったメディアの記録、visualCaptureFailures = 画像取得の連続失敗数、
// repeats = 繰り返しタスクのクールダウン、timers = リマインダーのタイマー、deliveries = 未完了の通知、
// deliveryTimers = 読み上げ完了待ちのタイムアウト、diagnosticStates = 同じ診断ログを繰り返さないための前回値。
// pollTimer / visionTimer は評価ポーリングと画像キャプチャの setInterval。
export class ProactiveScheduler implements ProactiveSchedulerControl {
  private readonly manager: ProactiveTaskManager;
  private readonly monitors = new Map<string, ProactiveRealtimeMonitor>();
  private readonly evidence = new Map<string, MediaEvidence>();
  private readonly visualCaptureFailures = new Map<string, number>();
  private readonly repeats = new Map<string, RepeatState>();
  private readonly timers = new Map<string, TimerRecord>();
  private readonly deliveries = new Map<string, DeliveryRecord>();
  private readonly deliveryTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  private readonly createMonitor: NonNullable<
    ProactiveSchedulerOptions['createMonitor']
  >;
  private readonly now: () => number;
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private visionTimer: ReturnType<typeof setInterval> | undefined;
  private visionCaptureInFlight = false;
  private lastVisionAt = 0;
  private disposed = false;
  private readonly diagnosticStates = new Map<string, string>();

  // 【補足】台帳の変更通知を notifyTask() につなぎ、モニター生成関数と時計を決め、定期ループを開始する。
  // NonNullable<…> は「undefined を除いた型」。createMonitor は既定値で必ず埋まるのでこう宣言している。
  constructor(private readonly options: ProactiveSchedulerOptions) {
    this.manager = new ProactiveTaskManager(undefined, (task) =>
      this.notifyTask(task),
    );
    this.createMonitor =
      options.createMonitor ??
      ((monitorOptions, callbacks) =>
        new DashScopeRealtimeMonitor(monitorOptions, callbacks));
    this.now = options.now ?? Date.now;
    this.startLoops();
  }

  // 【補足】条件監視タスクを作り、監視モデル接続を開始する（接続完了で provisioning → running）。
  createPerceptionMonitor(input: CreateMonitorInput): ProactiveTask {
    this.ensureActive();
    const task = this.manager.createMonitor(input);
    this.installMonitor(task);
    return this.manager.get(task.taskId) ?? task;
  }

  // 【補足】実況タスクを作り、監視モデル接続を開始する。
  createLiveNarration(input: CreateNarrationInput): ProactiveTask {
    this.ensureActive();
    const task = this.manager.createNarration(input);
    this.installMonitor(task);
    return this.manager.get(task.taskId) ?? task;
  }

  // 【補足】時刻リマインダーを作る。外部接続が不要なので即座に running にしてタイマーを張る。
  createTimer(input: CreateTimerInput): ProactiveTask {
    this.ensureActive();
    const task = this.manager.createTimer(input);
    const running = this.manager.mutate(
      task.taskId,
      task.generation,
      (current) => {
        if (current.status !== 'provisioning') return false;
        current.status = 'running';
        return true;
      },
    );
    if (!running) {
      throw new Error('Timer left provisioning before it could be activated.');
    }
    this.armTimer(task);
    this.notifyTask(this.manager.get(task.taskId)!);
    return this.manager.get(task.taskId) ?? running;
  }

  // 【補足】タスクを更新する。手順:
  // 1. 台帳を更新（世代が 1 つ進む）し、そのタスクの未完了通知を無効化する。
  // 2. リマインダー: 時間が変わっていなければタイマーはそのまま世代だけ合わせる（文言変更のみ等）。
  //    時間が変わったらタイマーを張り直す（新しい時間は「今から」数え直し）。
  // 3. 知覚監視: 古いモニターを閉じ、running → provisioning に戻して新しい指示でモニターを作り直す。
  //    provisioning に戻せなければタスクを失敗にして例外を投げる。
  updateTask(input: UpdateTaskInput): ProactiveTask {
    this.ensureActive();
    const before = this.manager.listActive();
    const updated = this.manager.update(input);
    const previous = before.find((task) => task.taskId === updated.taskId);
    this.invalidateDeliveries(new Set([updated.taskId]));
    if (updated.taskType === 'time_reminder') {
      const record = this.timers.get(updated.taskId);
      if (
        record &&
        previous?.taskType === 'time_reminder' &&
        previous.durationSec === updated.durationSec
      ) {
        record.generation = updated.generation;
      } else {
        this.clearTimer(updated.taskId);
        this.armTimer(updated);
      }
      return this.manager.get(updated.taskId) ?? updated;
    }
    this.closeMonitor(updated.taskId);
    this.visualCaptureFailures.delete(updated.taskId);
    this.repeats.delete(updated.taskId);
    const current = this.manager.mutate(
      updated.taskId,
      updated.generation,
      (candidate) => {
        if (candidate.status !== 'running') return false;
        candidate.status = 'provisioning';
        return true;
      },
    );
    if (!current || current.taskType !== 'perception_monitor') {
      this.failTask(
        updated.taskId,
        updated.generation,
        'Updated monitor could not enter provisioning.',
      );
      throw new Error('Updated monitor could not enter provisioning.');
    }
    this.installMonitor(current);
    return this.manager.get(updated.taskId) ?? current;
  }

  // 【補足】タスクを取り消し、モニター/タイマー等の資源を片付け、未完了の通知を無効化する。
  cancelTasks(selector: TaskSelector): ProactiveTask[] {
    this.ensureActive();
    const cancelled = this.manager.cancel(selector);
    for (const task of cancelled) {
      this.cleanupTask(task.taskId);
    }
    this.invalidateDeliveries(new Set(cancelled.map((task) => task.taskId)));
    return cancelled;
  }

  cancelTaskById(taskId: string): ProactiveTask | undefined {
    this.ensureActive();
    const task = this.manager.cancelById(taskId);
    if (!task) return undefined;
    this.cleanupTask(task.taskId);
    this.invalidateDeliveries(new Set([task.taskId]));
    return task;
  }

  // 【補足】有効なタスクの一覧に、通知待ち件数とリマインダーの残り秒数を付けて返す（一覧ツールの結果用）。
  listTasks(): ProactiveTask[] {
    const pendingCounts = new Map<string, number>();
    for (const { delivery } of this.deliveries.values()) {
      pendingCounts.set(
        delivery.taskId,
        (pendingCounts.get(delivery.taskId) ?? 0) + 1,
      );
    }
    return this.manager.listActive().map((task) => {
      const timer =
        task.taskType === 'time_reminder'
          ? this.timers.get(task.taskId)
          : undefined;
      return {
        ...task,
        pendingDeliveryCount: pendingCounts.get(task.taskId) ?? 0,
        ...(timer
          ? { remainingSec: Math.max(0, (timer.deadline - this.now()) / 1_000) }
          : {}),
      } as ProactiveTask;
    });
  }

  // 【補足】マイクの PCM16 音声を、音声を監視する各タスクのモニターへ配る。クールダウン中のタスクは
  // 飛ばす。モニターが受け取れた（true）ときだけ evidence に記録し、古い記録を捨てる。
  feedAudio(pcm16: Uint8Array): void {
    if (this.disposed || pcm16.byteLength === 0) return;
    const capturedAt = this.now();
    for (const task of this.manager.activePerceptionTasks()) {
      if (
        !task.modalities.includes('audio') ||
        !this.resumeRepeatForMedia(task, capturedAt)
      ) {
        continue;
      }
      const monitor = this.monitors.get(task.taskId);
      if (!monitor?.feedAudio(pcm16)) continue;
      const state = this.evidenceFor(task.taskId);
      state.audio.push({ capturedAt, bytes: pcm16.byteLength });
      this.pruneEvidence(state, capturedAt);
    }
  }

  // 【補足】JPEG 画像（base64）を、映像を監視する各タスクのモニターへ配る。
  // - 設定 fps より短い間隔で来た画像は捨てる（帯域とトークン量の節約）。
  // - 前のフレームから「3 フレーム分（最低 1 秒）」以上空いたら、連続性が途切れたとみなして
  //   フレーム列をリセットする（途切れた映像を連続とみなして評価を始めないため）。
  feedImage(jpegBase64: string): void {
    if (this.disposed || !jpegBase64) return;
    const capturedAt = this.now();
    const minimumGap = 1_000 / this.options.config.vision.fps;
    if (capturedAt - this.lastVisionAt < minimumGap) return;
    const tasks = this.manager
      .activePerceptionTasks()
      .filter(
        (task) =>
          task.modalities.includes('vision') &&
          this.resumeRepeatForMedia(task, capturedAt),
      );
    if (tasks.length === 0) return;
    this.lastVisionAt = capturedAt;
    for (const task of tasks) {
      const monitor = this.monitors.get(task.taskId);
      if (!monitor?.feedImage(jpegBase64)) continue;
      const state = this.evidenceFor(task.taskId);
      this.pruneEvidence(state, capturedAt);
      const lastFrame = state.vision.at(-1);
      const continuityGapMs = Math.max(
        1_000,
        (3 * 1_000) / this.options.config.vision.fps,
      );
      if (lastFrame !== undefined && capturedAt - lastFrame > continuityGapMs) {
        state.vision = [];
        state.visionStartedAt = undefined;
      }
      state.visionStartedAt ??= capturedAt;
      state.vision.push(capturedAt);
    }
  }

  // 【補足】映像ソースが切り替わった（カメラ⇔画面共有など）ときに呼ばれる。映像を使うモニターを
  // 作り直し、前のソースのフレームが新しい評価に混ざらないようにする。
  resetVisualSource(): void {
    if (this.disposed) return;
    this.lastVisionAt = 0;
    for (const task of this.manager.activePerceptionTasks()) {
      if (!task.modalities.includes('vision')) continue;
      this.visualCaptureFailures.delete(task.taskId);
      if (!this.monitors.has(task.taskId)) continue;
      this.closeMonitor(task.taskId);
      this.clearTaskEvidence(task.taskId);
      this.installMonitor(task);
    }
  }

  // 【補足】live-session が通知の読み上げを始めたときに呼ぶ。queued → announcing にし、
  // maxWaitTtsSec 以内に完了（acknowledgeDelivery）が来なければ通知失敗とするタイムアウトを張る。
  // unref() はこのタイマーだけが残っていても Node.js プロセスの終了を妨げないようにする指定。
  announcementStarted(delivery: ProactiveDelivery): void {
    const current = this.deliveries.get(delivery.deliveryId);
    if (!current || !this.sameDelivery(current.delivery, delivery)) return;
    if (current.status !== 'queued') return;
    current.status = 'announcing';
    this.notifyTaskId(delivery.taskId);
    const timer = setTimeout(() => {
      this.deliveryTimers.delete(delivery.deliveryId);
      this.failDelivery(
        delivery,
        'Proactive announcement playback acknowledgement timed out.',
      );
    }, this.options.config.scheduler.repeat.maxWaitTtsSec * 1_000);
    timer.unref?.();
    this.deliveryTimers.set(delivery.deliveryId, timer);
  }

  // 【補足】ユーザーの割り込みなどで読み上げを後回しにする。queued に戻してタイムアウトを解除する。
  // 該当する通知がなければ false（呼び出し側は延期できなかったと分かる）。
  deferDelivery(delivery: ProactiveDelivery): boolean {
    const current = this.deliveries.get(delivery.deliveryId);
    if (!current || !this.sameDelivery(current.delivery, delivery))
      return false;
    current.status = 'queued';
    this.notifyTaskId(delivery.taskId);
    this.clearDeliveryTimer(delivery.deliveryId);
    this.debug('proactive.delivery_deferred', {
      taskId: delivery.taskId,
      deliveryId: delivery.deliveryId,
    });
    return true;
  }

  // 【補足】読み上げ完了の通知。通知を削除し、1 回限りのタスクなら completed にして資源を片付ける。
  // 繰り返しタスクは running のまま次の発火を待つ。世代が変わっていたら何もしない。
  acknowledgeDelivery(delivery: ProactiveDelivery): void {
    const current = this.deliveries.get(delivery.deliveryId);
    if (!current || !this.sameDelivery(current.delivery, delivery)) return;
    const task = this.manager.get(delivery.taskId);
    if (!task || task.generation !== delivery.taskGeneration) return;
    this.clearDeliveryTimer(delivery.deliveryId);
    this.deliveries.delete(delivery.deliveryId);
    this.debug('proactive.delivery_acknowledged', {
      taskId: delivery.taskId,
      deliveryId: delivery.deliveryId,
    });
    if (!task.repeat) {
      this.manager.completeDelivery(task.taskId, task.generation);
      this.cleanupTask(task.taskId);
    }
    this.notifyTaskId(task.taskId, 'delivered');
  }

  // 【補足】通知が失敗した（拒否・タイムアウト等）。そのタスク自体を失敗状態にする。
  failDelivery(delivery: ProactiveDelivery, error: string): void {
    const current = this.deliveries.get(delivery.deliveryId);
    if (!current || !this.sameDelivery(current.delivery, delivery)) return;
    this.failTask(delivery.taskId, delivery.taskGeneration, error);
  }

  // 【補足】通話終了時の後片付け。ループを止め、全タスクを cancelled として UI に通知し、
  // モニター・タイマー・通知をすべて破棄する。以後の操作は ensureActive() で例外になる。
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.pollTimer !== undefined) clearInterval(this.pollTimer);
    if (this.visionTimer !== undefined) clearInterval(this.visionTimer);
    this.pollTimer = undefined;
    this.visionTimer = undefined;
    for (const task of this.manager.listActive()) {
      this.notifyTask({ ...task, status: 'cancelled', updatedAt: this.now() });
      this.cleanupTask(task.taskId);
    }
    this.invalidateDeliveries();
    this.manager.clear();
    this.diagnosticStates.clear();
  }

  // 【補足】2 つの定期処理を開始する: evalIntervalSec ごとの評価ポーリング（poll）と、
  // captureVision が与えられていれば fps に合わせた画像キャプチャ。
  // `() => void this.captureVision()` の void は「Promise を待たない（戻り値を捨てる）」ことの明示。
  private startLoops(): void {
    this.pollTimer = setInterval(
      () => this.poll(),
      this.options.config.scheduler.evalIntervalSec * 1_000,
    );
    this.pollTimer.unref?.();
    if (this.options.captureVision) {
      this.visionTimer = setInterval(
        () => void this.captureVision(),
        1_000 / this.options.config.vision.fps,
      );
      this.visionTimer.unref?.();
    }
  }

  // 【補足】画像を 1 枚取得して feedImage() に流す。映像を必要とするタスクがなければ何もしない。
  // 前回の取得がまだ終わっていなければスキップ（visionCaptureInFlight で多重実行を防止）。
  // 取得失敗は recordVisualCaptureFailure() で数え、成功したら失敗数をリセットする。
  private async captureVision(): Promise<void> {
    if (this.disposed || this.visionCaptureInFlight) return;
    const now = this.now();
    const tasks = this.manager
      .activePerceptionTasks()
      .filter(
        (task) =>
          task.modalities.includes('vision') &&
          this.resumeRepeatForMedia(task, now),
      );
    if (tasks.length === 0) return;
    this.visionCaptureInFlight = true;
    try {
      const image = await this.options.captureVision?.();
      if (!image || image.trim().length === 0) return;
      this.feedImage(image);
      this.clearVisualCaptureFailures(tasks);
    } catch {
      this.recordVisualCaptureFailure(tasks);
      this.debug('proactive.visual_capture_failed', {
        taskIds: tasks.map((task) => task.taskId),
        reason: 'capture_rejected',
      });
    } finally {
      this.visionCaptureInFlight = false;
    }
  }

  // 【補足】画像取得失敗を数える。ただし世代が変わったタスクや、直近の有効なフレームがまだ残っている
  // タスクは数えない。連続失敗が maxFailuresPerTask に達したらタスクを失敗にする
  // （カメラが使えないまま監視中のふりを続けないため）。
  private recordVisualCaptureFailure(tasks: PerceptionTask[]): void {
    const now = this.now();
    for (const expected of tasks) {
      const task = this.manager.get(expected.taskId);
      if (
        !task ||
        task.taskType !== 'perception_monitor' ||
        task.generation !== expected.generation ||
        (task.status !== 'provisioning' && task.status !== 'running') ||
        !task.modalities.includes('vision')
      ) {
        continue;
      }
      const state = this.evidenceFor(task.taskId);
      this.pruneEvidence(state, now);
      if (state.vision.length > 0) continue;
      const failures = (this.visualCaptureFailures.get(task.taskId) ?? 0) + 1;
      this.visualCaptureFailures.set(task.taskId, failures);
      if (failures >= this.options.config.scheduler.maxFailuresPerTask) {
        this.failTask(
          task.taskId,
          task.generation,
          'Maximum visual capture failures exceeded.',
        );
      }
    }
  }

  private clearVisualCaptureFailures(tasks: PerceptionTask[]): void {
    for (const expected of tasks) {
      const task = this.manager.get(expected.taskId);
      if (task?.generation === expected.generation) {
        this.visualCaptureFailures.delete(task.taskId);
      }
    }
  }

  // 【補足】知覚監視タスク用に監視モデル接続を作って開始する。
  // 1. createMonitor() に接続情報・監視指示・ウィンドウ長・セッション再作成間隔などを渡す。
  // 2. コールバック（onReady / onResult / onLifecycleError / onDebug）は、isCurrentMonitor() で
  //    「今もこのモニターが現役か」を確認してから処理する。作り直し後に古いモニターから届いた
  //    イベントを無視するため（monitor 変数はクロージャで捕捉され、後で代入される）。
  // 3. onReady で provisioning → running。生成・開始（同期例外・Promise の reject とも）に失敗したら
  //    タスクを失敗にする。
  private installMonitor(task: PerceptionTask): void {
    const generation = task.generation;
    let monitor: ProactiveRealtimeMonitor;
    const isCurrentMonitor = (): boolean =>
      this.monitors.get(task.taskId) === monitor;
    try {
      monitor = this.createMonitor(
        {
          endpoint: this.options.realtime.endpoint,
          ...(this.options.realtime.apiKey
            ? { apiKey: this.options.realtime.apiKey }
            : {}),
          model: this.options.realtime.model,
          taskId: task.taskId,
          taskGeneration: generation,
          instruction: buildMonitorInstruction({
            title: task.title,
            taskDescription: task.taskDescription,
            monitorMode: task.monitorMode,
            ...(task.monitorMode === 'always'
              ? { narrationStyle: task.interventionText }
              : {}),
          }),
          monitorMode: task.monitorMode,
          modalities: task.modalities,
          contextWindowSec: {
            vision: this.options.config.vision.windowSizeSec,
            audio: this.options.config.audio.windowSizeSec,
          },
          sessionRecycleEvals: this.options.config.monitor.sessionRecycleEvals,
          monitorDebug: this.options.monitorDebug,
        },
        {
          onReady: (taskGeneration) => {
            if (!isCurrentMonitor()) return;
            const current = this.manager.mutate(
              task.taskId,
              taskGeneration,
              (candidate) => {
                if (candidate.status !== 'provisioning') return false;
                candidate.status = 'running';
                return true;
              },
            );
            if (current?.status === 'running') {
              this.debug('proactive.task_running', { taskId: task.taskId });
            }
          },
          onResult: (result, taskGeneration) => {
            if (!isCurrentMonitor()) return;
            this.onMonitorResult(task.taskId, taskGeneration, result);
          },
          onLifecycleError: (error, taskGeneration) => {
            if (!isCurrentMonitor()) return;
            this.onMonitorLifecycleError(task.taskId, taskGeneration, error);
          },
          onDebug: (event, details) => {
            if (isCurrentMonitor()) this.debug(event, details);
          },
        },
      );
    } catch (error) {
      this.failMonitorSetup(task.taskId, generation, error);
      return;
    }
    this.monitors.set(task.taskId, monitor);
    this.evidence.set(task.taskId, { vision: [], audio: [] });
    let opening: Promise<void>;
    try {
      opening = monitor.start();
    } catch (error) {
      if (isCurrentMonitor()) {
        this.failMonitorSetup(task.taskId, generation, error);
      }
      return;
    }
    void opening.catch((error: unknown) => {
      if (!isCurrentMonitor()) return;
      this.failMonitorSetup(task.taskId, generation, error);
    });
  }

  private failMonitorSetup(
    taskId: string,
    generation: number,
    error: unknown,
  ): void {
    const message = error instanceof Error ? error.message : String(error);
    this.failTask(taskId, generation, `Monitor setup failed: ${message}`);
  }

  // 【補足】リマインダーのタイマーを張る。Extract<…> はユニオン型から条件に合う型（ここでは TimerTask）を
  // 取り出すユーティリティ型。
  private armTimer(
    task: Extract<ProactiveTask, { taskType: 'time_reminder' }>,
  ): void {
    const deadline = this.now() + task.durationSec * 1_000;
    const record: TimerRecord = {
      generation: task.generation,
      deadline,
    };
    this.timers.set(task.taskId, record);
    this.scheduleTimerSegment(task.taskId, record);
  }

  // 【補足】締め切りまでの残り時間を MAX_TIMEOUT_MS 以下に区切って setTimeout し、起きるたびに
  // 自分を呼び直す。締め切りを過ぎていれば発火する。record が差し替えられていたら（張り直し・取消）何もしない。
  private scheduleTimerSegment(taskId: string, record: TimerRecord): void {
    if (this.timers.get(taskId) !== record) return;
    const remainingMs = record.deadline - this.now();
    if (remainingMs <= 0) {
      this.fireTimer(taskId, record);
      return;
    }
    record.timer = setTimeout(
      () => this.scheduleTimerSegment(taskId, record),
      Math.min(remainingMs, MAX_TIMEOUT_MS),
    );
    record.timer.unref?.();
  }

  // 【補足】リマインダー発火。タスクが現役・running・同じ世代のときだけ通知を作る（発生源モダリティは 'text'）。
  private fireTimer(taskId: string, record: TimerRecord): void {
    if (this.timers.get(taskId) !== record) return;
    this.timers.delete(taskId);
    const task = this.manager.get(taskId);
    if (
      !task ||
      task.taskType !== 'time_reminder' ||
      task.status !== 'running' ||
      task.generation !== record.generation
    ) {
      return;
    }
    this.trigger(task, task.reminderText, ['text']);
  }

  // 【補足】evalIntervalSec ごとに呼ばれる定期処理。
  // 1. リマインダーの残り時間を UI に通知する（notifyTaskId）。
  // 2. 各知覚監視タスクについて、クールダウン中ならスキップ、メディアが十分溜まっていなければ待機、
  //    溜まっていればモニターに評価を依頼する（モニターが評価中なら busy として次回に回す）。
  // 各判断は debugGate() で（状態が変わったときだけ）診断ログに出す。
  private poll(): void {
    if (this.disposed) return;
    const now = this.now();
    for (const id of this.timers.keys()) this.notifyTaskId(id);
    for (const task of this.manager.activePerceptionTasks()) {
      if (!this.resumeRepeatForMedia(task, now)) {
        this.debugGate(task, 'cooldown', {});
        continue;
      }
      const state = this.evidenceFor(task.taskId);
      this.pruneEvidence(state, now);
      const audioSeconds = this.audioSeconds(state);
      const media = {
        visionFrames: state.vision.length,
        audioSeconds: Math.round(audioSeconds * 100) / 100,
        modalities: task.modalities,
      };
      if (!this.hasWarmEvidence(task, state)) {
        this.debugGate(task, 'waiting_for_media', media);
        continue;
      }
      const accepted =
        this.monitors.get(task.taskId)?.requestEvaluation() ?? false;
      this.debugGate(
        task,
        accepted ? 'evaluation_requested' : 'evaluation_busy',
        media,
      );
    }
  }

  // 【補足】評価を始めてよいだけのメディアが溜まったか（ウォームアップ完了か）を判定する。
  // - 映像: フレームが minEvalDurationSec × fps 枚以上、または（取得が遅い環境向けに）
  //   連続フレーム列の経過時間が minEvalDurationSec 以上。
  // - 音声: 合計の長さが audio.minEvalDurationSec 秒以上。
  // 少なすぎる材料で評価すると誤発火や見落としが増えるため。
  private hasWarmEvidence(task: PerceptionTask, state: MediaEvidence): boolean {
    if (task.modalities.includes('vision')) {
      if (state.vision.length === 0) return false;
      const minimumFrames = Math.ceil(
        this.options.config.vision.minEvalDurationSec *
          this.options.config.vision.fps,
      );
      // Retain the nominal-rate contract, but let slower successful captures
      // warm by elapsed observation time across a continuously fresh window.
      //
      // 日本語
      // 名目上のフレームレートに基づく条件は維持しつつ、取得成功の間隔が遅い場合でも、途切れずに新しい
      // フレームが続いている期間の経過時間でウォームアップ完了とみなせるようにする。
      if (
        state.vision.length < minimumFrames &&
        state.vision.at(-1)! - state.visionStartedAt! <
          this.options.config.vision.minEvalDurationSec * 1_000
      ) {
        return false;
      }
    }
    if (task.modalities.includes('audio')) {
      if (state.audio.length === 0) return false;
      const seconds = this.audioSeconds(state);
      if (seconds < this.options.config.audio.minEvalDurationSec) return false;
    }
    return true;
  }

  // 【補足】記録した音声バイト数を秒数に換算する（PCM16 = 1 サンプル 2 バイト、モノラル想定）。
  private audioSeconds(state: MediaEvidence): number {
    return (
      state.audio.reduce((total, input) => total + input.bytes, 0) /
      (QWEN_REALTIME_INPUT_SAMPLE_RATE * 2)
    );
  }

  // 【補足】モニターの評価結果を処理する。
  // 1. タスクが現役・running・同じ世代でなければ無視。
  // 2. 繰り返しタスクのクールダウン中なら結果を捨てる（解除時刻を過ぎていれば解除する）。
  // 3. エラーなら連続失敗数を増やし、maxFailuresPerTask に達したらタスクを失敗にする。
  // 4. 成功なら失敗数をリセット。'event' モードの繰り返しで awaitingFalse 中は、不成立の結果が来るまで発火しない。
  // 5. 発火（triggered）なら trigger() で通知を作る。
  private onMonitorResult(
    taskId: string,
    generation: number,
    result: MonitorEvaluationResult,
  ): void {
    const task = this.manager.get(taskId);
    if (
      !task ||
      task.taskType !== 'perception_monitor' ||
      task.generation !== generation ||
      task.status !== 'running'
    ) {
      return;
    }
    this.debug('proactive.evaluation_result', {
      taskId,
      generation,
      triggered: result.triggered,
      failed: Boolean(result.error),
      summaryChars: result.summary.length,
      ...(result.ignoredAction ? { ignoredAction: result.ignoredAction } : {}),
    });
    const repeat = this.repeats.get(taskId);
    if (repeat && repeat.cooldownUntil > 0) {
      this.resumeRepeatForMedia(task, this.now());
      return;
    }
    if (result.error) {
      const failed = this.manager.mutate(taskId, generation, (current) => {
        if (current.status !== 'running') return false;
        current.failureCount += 1;
        return true;
      });
      if (
        failed &&
        failed.failureCount >= this.options.config.scheduler.maxFailuresPerTask
      ) {
        this.failTask(taskId, generation, 'Maximum monitor failures exceeded.');
      }
      return;
    }
    this.manager.mutate(taskId, generation, (current) => {
      if (current.status !== 'running') return false;
      current.failureCount = 0;
      return true;
    });
    if (task.repeat && task.monitorMode === 'event' && repeat?.awaitingFalse) {
      if (!result.triggered) repeat.awaitingFalse = false;
      return;
    }
    if (!result.triggered) return;
    this.trigger(task, result.summary, task.modalities);
  }

  // 【補足】モニター接続のエラー（切断など）。起動中ならセットアップ失敗としてタスクを失敗にし、
  // 実行中なら評価エラー 1 回として扱う（連続すれば失敗になる）。
  private onMonitorLifecycleError(
    taskId: string,
    generation: number,
    error: Error,
  ): void {
    const task = this.manager.get(taskId);
    if (!task || task.generation !== generation) return;
    if (task.status === 'provisioning') {
      this.failTask(
        taskId,
        generation,
        `Monitor setup failed: ${error.message}`,
      );
      return;
    }
    if (task.status === 'running') {
      this.onMonitorResult(taskId, generation, {
        triggered: false,
        summary: '',
        currentState: '',
        error: error.message,
      });
    }
  }

  // 【補足】通知（delivery）を作って live-session に渡す。
  // 1. 台帳で beginDelivery（世代・状態が合わなければ中止）。
  // 2. [PROACTIVE_EVENT] テキストを作る。会話モデルの関数出力の上限を超えるならタスクを失敗にする。
  // 3. deliveries に queued で登録。
  // 4. 繰り返しタスクはクールダウンを設定し、溜まったメディアを捨てる（同じ場面で再発火しないため）。
  //    1 回限りの知覚監視はもう監視不要なのでモニターを閉じる。
  // 5. onEvent で live-session に渡し、拒否・例外なら通知失敗（＝タスク失敗）にする。
  private trigger(
    task: ProactiveTask,
    summary: string,
    sourceModalities: readonly string[],
  ): void {
    const delivering = this.manager.beginDelivery(
      task.taskId,
      task.generation,
      summary,
    );
    if (!delivering) return;
    const interventionText =
      delivering.taskType === 'perception_monitor'
        ? delivering.interventionText
        : '';
    const deliveryId = `delivery_${randomUUID().replaceAll('-', '')}`;
    const delivery: ProactiveDelivery = {
      taskId: delivering.taskId,
      taskGeneration: delivering.generation,
      deliveryId,
      event: formatProactiveEvent({
        taskId: delivering.taskId,
        deliveryId,
        title: delivering.title,
        taskType: delivering.taskType,
        summary,
        sourceModalities,
        interventionText,
        monitorMode: delivering.monitorMode,
      }),
    };
    if (delivery.event.length > QWEN_REALTIME_LIMITS.maxFunctionOutputChars) {
      this.failTask(
        delivering.taskId,
        delivering.generation,
        'Proactive event exceeds the foreground response limit.',
      );
      return;
    }
    this.deliveries.set(deliveryId, { delivery, status: 'queued' });
    this.notifyTaskId(delivering.taskId);
    if (delivering.repeat) {
      this.repeats.set(delivering.taskId, {
        cooldownUntil:
          this.now() + this.options.config.scheduler.repeat.cooldownSec * 1_000,
        awaitingFalse: delivering.monitorMode === 'event',
      });
      this.clearTaskEvidence(delivering.taskId);
      this.monitors.get(delivering.taskId)?.resetPendingCapture();
    } else if (delivering.taskType === 'perception_monitor') {
      this.closeMonitor(delivering.taskId);
      this.evidence.delete(delivering.taskId);
    }
    let accepted = false;
    try {
      accepted = this.options.onEvent(delivery);
    } catch {
      this.debug('proactive.event_delivery_failed', {
        taskId: delivery.taskId,
        deliveryId,
        reason: 'admission_callback_failed',
      });
    }
    if (!accepted) {
      this.failDelivery(delivery, 'Proactive event delivery was rejected.');
      return;
    }
    this.debug('proactive.event_queued', {
      taskId: delivery.taskId,
      deliveryId: delivery.deliveryId,
      generation: delivery.taskGeneration,
    });
  }

  // 【補足】このタスクに今メディアを流してよいか（＝評価対象か）を返す。副作用としてクールダウンの解除も行う。
  // - provisioning: 接続準備中でもメディアを溜め始めるため true。running 以外の状態は false。
  // - クールダウン中は false。期限を過ぎたら解除し、設定 clearBufferOnResume が true なら
  //   クールダウン中の古いメディアを捨てて新しい状態から評価をやり直す。
  private resumeRepeatForMedia(task: PerceptionTask, now: number): boolean {
    if (task.status === 'provisioning') return true;
    if (task.status !== 'running') return false;
    const repeat = this.repeats.get(task.taskId);
    if (!repeat || repeat.cooldownUntil === 0) return true;
    if (repeat.cooldownUntil > now) return false;
    repeat.cooldownUntil = 0;
    if (this.options.config.scheduler.repeat.clearBufferOnResume) {
      this.clearTaskEvidence(task.taskId);
      this.monitors.get(task.taskId)?.resetPendingCapture();
    }
    return true;
  }

  // 【補足】タスクの evidence を取得する（なければ空で作る）。
  private evidenceFor(taskId: string): MediaEvidence {
    let state = this.evidence.get(taskId);
    if (!state) {
      state = { vision: [], audio: [] };
      this.evidence.set(taskId, state);
    }
    return state;
  }

  // 【補足】ウィンドウ長（windowSizeSec）より古いメディア記録を捨てる。監視モデル側の文脈ウィンドウと
  // 同じ範囲だけを「評価材料」として数えるため。
  private pruneEvidence(state: MediaEvidence, now: number): void {
    const visionCutoff = now - this.options.config.vision.windowSizeSec * 1_000;
    const audioCutoff = now - this.options.config.audio.windowSizeSec * 1_000;
    state.vision = state.vision.filter(
      (capturedAt) => capturedAt >= visionCutoff,
    );
    if (state.vision.length === 0) state.visionStartedAt = undefined;
    state.audio = state.audio.filter(
      (input) => input.capturedAt >= audioCutoff,
    );
  }

  private clearTaskEvidence(taskId: string): void {
    this.evidence.set(taskId, { vision: [], audio: [] });
  }

  // 【補足】タスクを失敗状態にし、資源を片付け、未完了の通知を無効化して onTaskFailed を呼ぶ。
  // manager.fail() は終端状態や世代違いなら何もしないので、失敗通知は最初の 1 回だけになる。
  private failTask(
    taskId: string,
    generation: number,
    error: string,
  ): ProactiveTask | undefined {
    const failed = this.manager.fail(taskId, generation, error);
    if (!failed || failed.status !== 'failed') return undefined;
    this.cleanupTask(taskId);
    this.invalidateDeliveries(new Set([taskId]));
    this.notifyTaskFailed(failed, error);
    return failed;
  }

  // 【補足】失敗コールバックの例外はスケジューラに波及させない。
  private notifyTaskFailed(task: ProactiveTask, error: string): void {
    try {
      this.options.onTaskFailed?.(task, error);
    } catch {
      this.debug('proactive.task_failure_callback_failed', {
        taskId: task.taskId,
        reason: 'failure_callback_failed',
      });
    }
  }

  private notifyTaskId(taskId: string, notification?: 'delivered'): void {
    const task = this.manager.get(taskId);
    if (task) this.notifyTask(task, notification);
  }

  // 【補足】タスクの状態を UI（onTaskChanged）と診断ログに通知する。
  // 通知の進行状況は、読み上げ中の通知があれば 'speaking'、待ちがあれば 'queued'、なければ引数の値。
  // 診断ログは状態の組み合わせが前回と変わったときだけ出す（ログの洪水防止）。
  private notifyTask(task: ProactiveTask, notification?: 'delivered'): void {
    const terminal = ['completed', 'failed', 'cancelled'].includes(task.status);
    const pending = terminal
      ? []
      : [...this.deliveries.values()].filter(
          (record) => record.delivery.taskId === task.taskId,
        );
    const currentNotification = pending.some(
      (record) => record.status === 'announcing',
    )
      ? 'speaking'
      : pending.length
        ? 'queued'
        : notification;
    if (this.options.debug) {
      const stateKey = JSON.stringify([
        task.generation,
        task.status,
        task.triggerCount,
        task.failureCount,
        pending.length,
        currentNotification,
      ]);
      if (this.diagnosticStates.get(`state:${task.taskId}`) !== stateKey) {
        this.diagnosticStates.set(`state:${task.taskId}`, stateKey);
        this.debug('proactive.task_state', {
          taskId: task.taskId,
          generation: task.generation,
          status: task.status,
          taskType: task.taskType,
          triggerCount: task.triggerCount,
          failureCount: task.failureCount,
          pendingDeliveryCount: pending.length,
          notification: currentNotification ?? 'none',
        });
      }
      if (terminal) {
        this.diagnosticStates.delete(`state:${task.taskId}`);
        this.diagnosticStates.delete(`gate:${task.taskId}`);
      }
    }
    if (!this.options.onTaskChanged) return;
    const timer = this.timers.get(task.taskId);
    try {
      this.options.onTaskChanged(
        {
          ...task,
          pendingDeliveryCount: pending.length,
          ...(timer
            ? {
                remainingSec: Math.max(0, (timer.deadline - this.now()) / 1000),
              }
            : {}),
        },
        currentNotification,
      );
    } catch {
      // A read-only UI observer must never change task delivery semantics.
      // （読み取り専用の UI 監視者が、タスクの通知の振る舞いを変えてはならない＝例外は無視する）
    }
  }

  // 【補足】タスクに紐づく実行資源（モニター・タイマー・メディア記録・クールダウン・診断状態）を破棄する。
  // 台帳上のタスク自体は消さない。
  private cleanupTask(taskId: string): void {
    this.closeMonitor(taskId);
    this.clearTimer(taskId);
    this.evidence.delete(taskId);
    this.visualCaptureFailures.delete(taskId);
    this.repeats.delete(taskId);
    this.diagnosticStates.delete(`state:${taskId}`);
    this.diagnosticStates.delete(`gate:${taskId}`);
  }

  // 【補足】指定タスク（省略時は全タスク）の未完了通知を削除し、live-session に取り下げを依頼する。
  private invalidateDeliveries(taskIds?: ReadonlySet<string>): void {
    const invalidated: ProactiveDelivery[] = [];
    for (const { delivery } of this.deliveries.values()) {
      if (taskIds && !taskIds.has(delivery.taskId)) continue;
      this.deliveries.delete(delivery.deliveryId);
      this.clearDeliveryTimer(delivery.deliveryId);
      invalidated.push(delivery);
    }
    // Retract queued tails before aborting the active head, which can
    // synchronously reopen the Injector and submit its next item.
    //
    // 日本語
    // 実行中の先頭（読み上げ中の通知）を中断する前に、キューの後ろにある待ち通知を先に取り下げる。
    // 先頭を中断すると、その場で同期的に Injector（会話モデルへの注入係）が再開され、
    // 次の項目を送信してしまう可能性があるため。
    // 【補足】そのため登録順の逆（reverse）、つまり後ろから順に取り下げている。
    for (const delivery of invalidated.reverse()) {
      this.options.onDeliveryInvalidated?.(delivery);
    }
  }

  private closeMonitor(taskId: string): void {
    const monitor = this.monitors.get(taskId);
    this.monitors.delete(taskId);
    monitor?.close();
  }

  private clearTimer(taskId: string): void {
    const record = this.timers.get(taskId);
    this.timers.delete(taskId);
    if (record?.timer !== undefined) clearTimeout(record.timer);
  }

  private clearDeliveryTimer(deliveryId: string): void {
    const timer = this.deliveryTimers.get(deliveryId);
    this.deliveryTimers.delete(deliveryId);
    if (timer !== undefined) clearTimeout(timer);
  }

  // 【補足】2 つの通知が同一か（ID・タスク・世代がすべて一致するか）。古い世代の通知への操作を弾く。
  private sameDelivery(
    current: ProactiveDelivery | undefined,
    candidate: ProactiveDelivery,
  ): boolean {
    return (
      current?.deliveryId === candidate.deliveryId &&
      current.taskId === candidate.taskId &&
      current.taskGeneration === candidate.taskGeneration
    );
  }

  private ensureActive(): void {
    if (this.disposed) throw new Error('The Proactive scheduler is closed.');
  }

  private debug(event: string, details: Record<string, unknown>): void {
    try {
      this.options.debug?.(event, details);
    } catch {
      // Diagnostics must not change task admission or delivery.
      // （診断処理がタスクの受け付けや通知に影響してはならない）
    }
  }

  // 【補足】poll() の判断理由（cooldown / waiting_for_media / evaluation_requested 等）を診断ログに出す。
  // 同じタスク・同じ世代で理由が変わらない限り繰り返し出さない。
  private debugGate(
    task: PerceptionTask,
    reason: string,
    details: Record<string, unknown>,
  ): void {
    if (!this.options.debug) return;
    if (
      !this.monitors.has(task.taskId) ||
      this.manager.get(task.taskId)?.generation !== task.generation
    )
      return;
    const key = `gate:${task.taskId}`;
    const state = `${task.generation}:${reason}`;
    if (this.diagnosticStates.get(key) === state) return;
    this.diagnosticStates.set(key, state);
    this.debug('proactive.evaluation_gate', {
      taskId: task.taskId,
      generation: task.generation,
      reason,
      ...details,
    });
  }
}
