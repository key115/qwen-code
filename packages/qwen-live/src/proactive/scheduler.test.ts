/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_PROACTIVE_CONFIG, type ProactiveConfig } from '../config.js';
import { Injector } from '../orchestrator/injector.js';
import { QWEN_REALTIME_LIMITS } from '../realtime/realtime-session.js';
import { MonitorDebugStore } from './monitor-debug-store.js';
import {
  formatProactiveEvent,
  parseMonitorAction,
} from './monitor-protocol.js';
import type {
  DashScopeRealtimeMonitorCallbacks,
  DashScopeRealtimeMonitorOptions,
  ProactiveRealtimeMonitor,
} from './realtime-monitor.js';
import { ProactiveScheduler, type ProactiveDelivery } from './scheduler.js';
import type { ProactiveTask } from './task-manager.js';
// 【補足】このファイルの役割: scheduler.ts の ProactiveScheduler（能動通知タスクの司令塔）の単体テスト。
// スケジューラーは、知覚モニター（映像/音声を見張るタスク）ごとに監視クライアントを作り、
// 2 秒ごと（evalIntervalSec）の poll で「評価してよいだけのメディアが溜まったか（ウォームアップ）」を判断して評価を依頼し、
// 結果が発火なら [PROACTIVE_EVENT] を作って onEvent（実運用では live-session.ts → Injector）へ渡す。
// タイマー（time_reminder）の期限管理、通知の読み上げ開始/完了/延期/失敗の追跡、繰り返しタスクのクールダウン、
// 失敗回数の上限、診断ログ（debug）に秘密を出さないこと、なども検証対象。
// 監視クライアントは FakeMonitor に差し替え、評価結果やエラーをテストから直接発生させる。

// 【補足】監視クライアント（realtime-monitor.ts の DashScopeRealtimeMonitor）の偽物。
// 受け取ったメディア数・評価要求数・リセット回数を数え、result()/resultError()/action()/lifecycleError() で
// 「モデルの評価結果」や「接続エラー」をスケジューラーへ通知できる。
// acceptsEvaluation=false で「評価中で受け付けられない（busy）」状態を、autoReady=false で「接続完了しない」状態を、
// startFailure で start() の同期例外 / Promise の reject を再現する。
class FakeMonitor implements ProactiveRealtimeMonitor {
  audioFrames = 0;
  imageFrames = 0;
  evaluations = 0;
  resets = 0;
  closed = false;
  acceptsEvaluation = true;

  constructor(
    readonly options: DashScopeRealtimeMonitorOptions,
    private readonly callbacks: DashScopeRealtimeMonitorCallbacks,
    private readonly autoReady = true,
    private readonly startFailure?: 'throw' | 'reject',
  ) {}

  start(): Promise<void> {
    if (this.startFailure === 'throw') {
      throw new Error('monitor start threw');
    }
    if (this.startFailure === 'reject') {
      return Promise.reject(new Error('monitor start rejected'));
    }
    if (this.autoReady) {
      this.callbacks.onReady?.(this.options.taskGeneration);
    }
    return Promise.resolve();
  }

  feedAudio(): boolean {
    if (this.closed) return false;
    this.audioFrames += 1;
    return true;
  }

  feedImage(): boolean {
    if (this.closed) return false;
    this.imageFrames += 1;
    return true;
  }

  requestEvaluation(): boolean {
    if (this.closed || !this.acceptsEvaluation) return false;
    this.evaluations += 1;
    return true;
  }

  resetPendingCapture(): void {
    this.resets += 1;
  }

  close(): void {
    this.closed = true;
  }

  // 【補足】発火あり/なしの評価結果を通知する（発火時は summary を要約と現在状態の両方に入れる）。
  result(triggered: boolean, summary = 'condition matched'): void {
    this.callbacks.onResult(
      {
        triggered,
        summary: triggered ? summary : '',
        currentState: triggered ? summary : '',
      },
      this.options.taskGeneration,
    );
  }

  // 【補足】評価が失敗した（error 付き）結果を通知する。
  resultError(message: string): void {
    this.callbacks.onResult(
      {
        triggered: false,
        summary: '',
        currentState: '',
        error: message,
      },
      this.options.taskGeneration,
    );
  }

  // 【補足】モデルの生出力（'wait' / 'Reply: …' / 'Func_call: …'）を本物の parseMonitorAction() で解釈して通知する。
  action(raw: string): void {
    this.callbacks.onResult(
      parseMonitorAction(raw, this.options.monitorMode),
      this.options.taskGeneration,
    );
  }

  // 【補足】接続のライフサイクルエラー（認証失敗など、評価とは無関係な接続自体の問題）を通知する。
  lifecycleError(message: string): void {
    this.callbacks.onLifecycleError?.(
      new Error(message),
      this.options.taskGeneration,
    );
  }
}

// 【補足】createHarness() が返す一式。deliveries = onEvent に渡された通知、invalidated = 取り消された通知、
// failures = 失敗したタスクとエラー文。
interface SchedulerHarness {
  scheduler: ProactiveScheduler;
  monitors: FakeMonitor[];
  deliveries: ProactiveDelivery[];
  invalidated: ProactiveDelivery[];
  failures: Array<{ task: ProactiveTask; error: string }>;
}

// 【補足】作ったスケジューラーを記録し、afterEach で必ず dispose する（タイマーや監視の後始末）。
const activeSchedulers: ProactiveScheduler[] = [];

// 【補足】既定設定のディープコピーを返す（テストごとに書き換えても他へ影響しない）。
function config(): ProactiveConfig {
  return structuredClone(DEFAULT_PROACTIVE_CONFIG);
}

// 【補足】スケジューラーを組み立てるヘルパー。harnessOptions で各コールバックや異常系を差し替えられる。
// onEvent の戻り値（受け付けたか）は、個別指定 → acceptDelivery → true の順で決まる（`??` は null/undefined のときだけ右辺を使う演算子）。
// captureVision は指定時のみ渡す（渡すとスケジューラーが定期的に映像を自分で取りに行く）。
function createHarness(
  proactive = config(),
  harnessOptions: {
    autoReady?: boolean;
    acceptDelivery?: boolean;
    captureVision?: () => Promise<string | undefined>;
    createMonitorError?: Error;
    startFailure?: 'throw' | 'reject';
    onEvent?: (delivery: ProactiveDelivery) => boolean;
    onDeliveryInvalidated?: (delivery: ProactiveDelivery) => void;
    onTaskFailed?: (task: ProactiveTask, error: string) => void;
    onTaskChanged?: (
      task: ProactiveTask,
      notification?: 'queued' | 'speaking' | 'delivered',
    ) => void;
    debug?: (event: string, details: Record<string, unknown>) => void;
    monitorDebug?: MonitorDebugStore;
  } = {},
): SchedulerHarness {
  const monitors: FakeMonitor[] = [];
  const deliveries: ProactiveDelivery[] = [];
  const invalidated: ProactiveDelivery[] = [];
  const failures: Array<{ task: ProactiveTask; error: string }> = [];
  const scheduler = new ProactiveScheduler({
    config: proactive,
    realtime: {
      endpoint: 'https://dashscope.example.test',
      model: 'qwen3.5-omni-plus-realtime',
    },
    onEvent: (delivery) => {
      deliveries.push(delivery);
      return (
        harnessOptions.onEvent?.(delivery) ??
        harnessOptions.acceptDelivery ??
        true
      );
    },
    onDeliveryInvalidated: (delivery) => {
      invalidated.push(delivery);
      harnessOptions.onDeliveryInvalidated?.(delivery);
    },
    onTaskFailed: (task, error) => {
      failures.push({ task, error });
      harnessOptions.onTaskFailed?.(task, error);
    },
    onTaskChanged: harnessOptions.onTaskChanged,
    debug: harnessOptions.debug,
    monitorDebug: harnessOptions.monitorDebug,
    ...(harnessOptions.captureVision
      ? { captureVision: harnessOptions.captureVision }
      : {}),
    createMonitor: (options, callbacks) => {
      if (harnessOptions.createMonitorError) {
        throw harnessOptions.createMonitorError;
      }
      const monitor = new FakeMonitor(
        options,
        callbacks,
        harnessOptions.autoReady ?? true,
        harnessOptions.startFailure,
      );
      monitors.push(monitor);
      return monitor;
    },
    now: Date.now,
  });
  activeSchedulers.push(scheduler);
  return { scheduler, monitors, deliveries, invalidated, failures };
}

// 【補足】先頭タスクがタイマーなら残り秒数を返すヘルパー。task.taskType の判定で型が TimerTask に絞り込まれる（型ガード）。
function remainingSec(scheduler: ProactiveScheduler): number | undefined {
  const task = scheduler.listTasks()[0];
  return task?.taskType === 'time_reminder' ? task.remainingSec : undefined;
}

// 【補足】発火イベントの受け付け（admission）とサイズ上限まわりのテスト群。
describe('Proactive event admission size', () => {
  // 【補足】デバッグ記録ストア（monitorDebug）を渡したときだけ各モニターへ引き渡し、渡さなければ undefined のままであること
  // （既定ではデバッグ記録を有効にしない）。
  it('passes the debug archive store to each monitor without enabling it by default', () => {
    const monitorDebug = new MonitorDebugStore(vi.fn(), 'inert-monitor-debug');
    const debugHarness = createHarness(config(), { monitorDebug });
    const regularHarness = createHarness();
    for (const modalities of [['vision'], ['audio']] as const) {
      for (const harness of [debugHarness, regularHarness]) {
        harness.scheduler.createPerceptionMonitor({
          title: `${modalities[0]} monitor`,
          modalities: [...modalities],
          condition: 'change',
          triggerResponse: 'notify',
          repeat: true,
        });
      }
    }
    expect(debugHarness.monitors).toHaveLength(2);
    expect(regularHarness.monitors).toHaveLength(2);
    for (const monitor of debugHarness.monitors) {
      expect(monitor.options.monitorDebug).toBe(monitorDebug);
    }
    for (const monitor of regularHarness.monitors) {
      expect(monitor.options.monitorDebug).toBeUndefined();
    }
  });

  // 【補足】旧来の同時実行上限（maxConcurrentTasks=1）に関係なく 40 個のモニターを独立に動かせること。
  // ID 指定の取消は対象のモニターだけを閉じ、その未配信通知を取り消す（invalidated）。同名で作り直した後継タスクは、
  // 古い ID への再取消で止まらない。
  it('keeps more than four independent monitors and cancels only the selected ID', () => {
    const proactive = config();
    proactive.scheduler.maxConcurrentTasks = 1;
    const { scheduler, monitors, invalidated, deliveries } =
      createHarness(proactive);
    const tasks = Array.from({ length: 40 }, (_, index) =>
      scheduler.createPerceptionMonitor({
        title: `Independent ${index}`,
        modalities: ['vision'],
        condition: 'change',
        triggerResponse: 'notify',
        repeat: true,
      }),
    );
    expect(monitors).toHaveLength(40);
    monitors[0]!.result(true);
    expect(deliveries).toHaveLength(1);
    const original = tasks[0]!;
    expect(scheduler.cancelTaskById(original.taskId)?.status).toBe('cancelled');
    expect(monitors[0]!.closed).toBe(true);
    expect(monitors.slice(1).every((monitor) => !monitor.closed)).toBe(true);
    expect(invalidated).toHaveLength(1);
    const replacement = scheduler.createPerceptionMonitor({
      title: original.title,
      modalities: ['vision'],
      condition: 'change',
      triggerResponse: 'notify',
      repeat: true,
    });
    scheduler.cancelTaskById(original.taskId);
    expect(
      scheduler.listTasks().some((task) => task.taskId === replacement.taskId),
    ).toBe(true);
    expect(scheduler.listTasks()).toHaveLength(40);
  });

  // 【補足】発火イベントが前景応答の上限（maxFunctionOutputChars）を超える場合、FIFO（Injector）に入れる前に失敗させ、
  // その後の小さなイベントは正常に配信されること。超過の原因を 6 パターンで試す:
  // 要約が長い / 要約と応答指針の合計が長い / エスケープ（\ が JSON で 2 倍になる）で長くなる / タイトルが長い /
  // 応答指針が長い / タイマーの提醒文が長い。
  // 上限超過をキューに入れると Injector で送れずレーン全体が詰まるため、入口で弾くことが重要。
  it.each([
    'summary',
    'combined',
    'escaped',
    'title',
    'guidance',
    'timer',
  ] as const)(
    'fails an oversized %s event before FIFO admission and still delivers the following small event',
    (source) => {
      const limit = QWEN_REALTIME_LIMITS.maxFunctionOutputChars;
      const requested: string[] = [];
      // 【補足】本物の Injector を使い、注入先（sink）で上限超過のイベントを拒否するようにしておく。
      const injector = new Injector({
        sink: {
          injectContext: () => true,
          injectSpeech: () => true,
          injectProactive: (event) => {
            if (event.length > limit) return false;
            requested.push(event);
            return true;
          },
        },
      });
      const harness = createHarness(config(), {
        onEvent: (delivery) =>
          injector.enqueue({
            kind: 'proactive',
            context: delivery.event,
            deliveryId: delivery.deliveryId,
          }),
      });
      try {
        const title = source === 'title' ? 't'.repeat(limit) : 'Oversized';
        if (source === 'timer') {
          harness.scheduler.createTimer({
            title,
            durationSec: 1,
            reminderText: 'r'.repeat(limit),
          });
          vi.advanceTimersByTime(1000);
        } else {
          const guidance =
            source === 'guidance'
              ? 'g'.repeat(limit)
              : source === 'combined'
                ? 'g'.repeat(20_000)
                : 'Tell me';
          harness.scheduler.createPerceptionMonitor({
            title,
            modalities: ['audio'],
            condition: 'A change occurs',
            triggerResponse: guidance,
            repeat: true,
          });
          const summary =
            source === 'summary'
              ? 's'.repeat(limit)
              : source === 'combined'
                ? 's'.repeat(50_000)
                : source === 'escaped'
                  ? '\\'.repeat(40_000)
                  : 'A short observation';
          harness.monitors[0]!.result(true, summary);
        }
        expect(harness.deliveries).toHaveLength(0);
        expect(harness.failures).toEqual([
          {
            task: expect.objectContaining({ status: 'failed' }),
            error: 'Proactive event exceeds the foreground response limit.',
          },
        ]);
        expect(injector.pendingCount).toBe(0);
        harness.scheduler.createTimer({
          title: 'Small reminder',
          durationSec: 1,
          reminderText: 'Take a break.',
        });
        vi.advanceTimersByTime(1000);
        expect(harness.deliveries).toHaveLength(1);
        expect(requested).toHaveLength(1);
        expect(requested[0]).toContain('Take a break.');
        expect(injector.pendingCount).toBe(0);
      } finally {
        injector.dispose();
      }
    },
  );

  // 【補足】境界値: ちょうど上限の長さのイベントは、切り詰めずにそのまま受け付けること。
  // formatProactiveEvent() で要約が空のときの包み（wrapper）の長さを測り、残りを要約で埋めて上限ぴったりにする。
  it('admits the exact foreground event limit without truncating it', () => {
    const limit = QWEN_REALTIME_LIMITS.maxFunctionOutputChars;
    const { scheduler, monitors, deliveries, failures } = createHarness();
    const task = scheduler.createPerceptionMonitor({
      title: 'Boundary',
      modalities: ['audio'],
      condition: 'A change occurs',
      triggerResponse: 'Tell me',
      repeat: false,
    });
    const wrapper = formatProactiveEvent({
      taskId: task.taskId,
      deliveryId: `delivery_${'0'.repeat(32)}`,
      title: task.title,
      taskType: task.taskType,
      summary: '',
      sourceModalities: ['audio'],
      interventionText: 'Tell me',
      monitorMode: 'event',
    });
    monitors[0]!.result(true, 's'.repeat(limit - wrapper.length));
    expect(failures).toEqual([]);
    expect(deliveries[0]?.event.length).toBe(limit);
  });
});

// 【補足】このファイルの全テストで偽タイマーを使い、時刻を固定する（ファイル直下の beforeEach は前後の describe すべてに効く）。
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-09-04T00:00:00.000Z'));
});

// 【補足】各テスト後に、作ったスケジューラーを破棄して本物のタイマーに戻す。
afterEach(() => {
  for (const scheduler of activeSchedulers.splice(0)) scheduler.dispose();
  vi.useRealTimers();
});

describe('ProactiveScheduler', () => {
  // 【補足】監視モデルが Func_call を返しても、発火も失敗もさせず（failureCount も 0 のまま）、
  // 診断ログに ignoredAction='function_call' とだけ記録し、ツール名や意図の文字列（private…）は出さないこと。
  it('diagnoses ignored function calls without triggering or failing a task', () => {
    const debug = vi.fn();
    const { scheduler, monitors, deliveries, failures } = createHarness(
      config(),
      { debug },
    );
    const task = scheduler.createPerceptionMonitor({
      title: 'Watch',
      modalities: ['vision'],
      condition: 'A change occurs',
      triggerResponse: 'Tell me',
      repeat: false,
    });
    for (let index = 0; index < 4; index += 1) {
      monitors[0]!.action(
        'Func_call:private acknowledgment\n{"name":"private-tool","intent":"private-intent"}',
      );
    }
    expect(debug).toHaveBeenCalledWith('proactive.evaluation_result', {
      taskId: task.taskId,
      generation: 1,
      triggered: false,
      failed: false,
      summaryChars: 0,
      ignoredAction: 'function_call',
    });
    expect(JSON.stringify(debug.mock.calls)).not.toContain('private');
    expect(deliveries).toEqual([]);
    expect(failures).toEqual([]);
    expect(scheduler.listTasks()[0]).toMatchObject({
      status: 'running',
      failureCount: 0,
      triggerCount: 0,
    });
  });

  // 【補足】評価判定（evaluation gate）の診断ログを検証する:
  // - メディアがない間は 'waiting_for_media' を 1 回だけ記録（状態が変わらない poll では繰り返さない）。
  // - 1 秒分の音声（32,000 バイト = 16kHz × 2 バイト）を入れても監視側が busy なら 'evaluation_busy'。
  // - busy が解けると 'evaluation_requested' で評価が 1 回行われる。
  // - ログにタイトル・条件・応答指針などの中身は含めない。
  it('logs actual media and busy gates without repeating an unchanged poll state or exposing content', () => {
    const debug = vi.fn();
    const { scheduler, monitors } = createHarness(config(), { debug });
    const task = scheduler.createPerceptionMonitor({
      title: 'private-title',
      modalities: ['audio'],
      condition: 'private-condition',
      triggerResponse: 'private-guidance',
      repeat: true,
    });
    vi.advanceTimersByTime(4_000);
    expect(
      debug.mock.calls.filter(
        ([event]) => event === 'proactive.evaluation_gate',
      ),
    ).toEqual([
      [
        'proactive.evaluation_gate',
        {
          taskId: task.taskId,
          generation: 1,
          reason: 'waiting_for_media',
          visionFrames: 0,
          audioSeconds: 0,
          modalities: ['audio'],
        },
      ],
    ]);
    scheduler.feedAudio(new Uint8Array(32_000));
    monitors[0]!.acceptsEvaluation = false;
    vi.advanceTimersByTime(4_000);
    expect(debug).toHaveBeenCalledWith('proactive.evaluation_gate', {
      taskId: task.taskId,
      generation: 1,
      reason: 'evaluation_busy',
      visionFrames: 0,
      audioSeconds: 1,
      modalities: ['audio'],
    });
    expect(monitors[0]!.evaluations).toBe(0);
    monitors[0]!.acceptsEvaluation = true;
    vi.advanceTimersByTime(2_000);
    expect(debug).toHaveBeenCalledWith('proactive.evaluation_gate', {
      taskId: task.taskId,
      generation: 1,
      reason: 'evaluation_requested',
      visionFrames: 0,
      audioSeconds: 1,
      modalities: ['audio'],
    });
    expect(monitors[0]!.evaluations).toBe(1);
    for (const secret of [
      'private-title',
      'private-condition',
      'private-guidance',
    ]) {
      expect(JSON.stringify(debug.mock.calls)).not.toContain(secret);
    }
  });

  // 【補足】繰り返しタスクの通知状態の遷移ログ（none → queued → speaking → 延期で queued → speaking → delivered）を検証する。
  // 読み上げ開始後に deferDelivery()（割り込み等で延期）しても失敗にはならず、31 秒経っても読み上げ完了待ちタイムアウトに
  // ならない（延期中はタイムアウトを止める）。完了確認で pendingDeliveryCount が 0 に戻り、タスクは running のまま。
  // ログにタイトル・条件・要約などの中身は出さない。
  it('logs trigger and real queued, speaking, deferred and delivered states without altering repeat delivery', () => {
    const debug = vi.fn();
    const onTaskChanged = vi.fn();
    const { scheduler, monitors, deliveries, failures } = createHarness(
      config(),
      { debug, onTaskChanged },
    );
    const task = scheduler.createPerceptionMonitor({
      title: 'Private monitor title',
      modalities: ['audio'],
      condition: 'Private monitor condition',
      triggerResponse: 'Private speech guidance',
      repeat: true,
    });
    monitors[0]!.result(true, 'Private observed summary');
    const delivery = deliveries[0]!;
    expect(debug).toHaveBeenCalledWith('proactive.evaluation_result', {
      taskId: task.taskId,
      generation: 1,
      triggered: true,
      failed: false,
      summaryChars: 'Private observed summary'.length,
    });
    expect(debug).toHaveBeenCalledWith('proactive.event_queued', {
      taskId: task.taskId,
      deliveryId: delivery.deliveryId,
      generation: 1,
    });
    scheduler.announcementStarted(delivery);
    vi.advanceTimersByTime(15);
    expect(scheduler.deferDelivery(delivery)).toBe(true);
    vi.advanceTimersByTime(31_000);
    expect(failures).toEqual([]);
    expect(scheduler.listTasks()[0]).toMatchObject({
      status: 'running',
      pendingDeliveryCount: 1,
    });
    scheduler.announcementStarted(delivery);
    scheduler.acknowledgeDelivery(delivery);
    const stateLogs = debug.mock.calls
      .filter(([event]) => event === 'proactive.task_state')
      .map(([, details]) => details as Record<string, unknown>);
    expect(
      stateLogs.map((details) => [
        details['notification'],
        details['pendingDeliveryCount'],
      ]),
    ).toEqual([
      ['none', 0],
      ['none', 0],
      ['none', 0],
      ['queued', 1],
      ['speaking', 1],
      ['queued', 1],
      ['speaking', 1],
      ['delivered', 0],
    ]);
    expect(onTaskChanged.mock.calls.at(-1)?.[1]).toBe('delivered');
    expect(scheduler.listTasks()[0]).toMatchObject({
      status: 'running',
      triggerCount: 1,
      pendingDeliveryCount: 0,
    });
    for (const secret of [
      'Private monitor title',
      'Private monitor condition',
      'Private speech guidance',
      'Private observed summary',
    ]) {
      expect(JSON.stringify(debug.mock.calls)).not.toContain(secret);
    }
  });

  // 【補足】評価失敗（失敗上限 1 なので即 failed）と、onEvent が例外を投げた受け付け失敗（reason='admission_callback_failed'）を、
  // 秘密を含まない安全なメタデータとしてログに残すこと。終端状態（failed）になったタスクの診断用の前回値（diagnosticStates）は
  // 消して、メモリに残し続けないこと。
  // 【補足】Reflect.get(scheduler, 'diagnosticStates') は private フィールドをテストから覗き見るための手段（TypeScript の private は実行時には普通のプロパティ）。
  it('records evaluation failure and rejected admission as safe metadata and clears diagnostics for terminal tasks', () => {
    const debug = vi.fn();
    const proactive = config();
    proactive.scheduler.maxFailuresPerTask = 1;
    const { scheduler, monitors, failures } = createHarness(proactive, {
      debug,
      onEvent: () => {
        throw new Error('private-admission-payload');
      },
    });
    const monitor = scheduler.createPerceptionMonitor({
      title: 'Secret failure title',
      modalities: ['audio'],
      condition: 'Secret condition',
      triggerResponse: 'Secret trigger',
      repeat: true,
    });
    vi.advanceTimersByTime(2_000);
    monitors[0]!.resultError('private-provider-error');
    expect(debug).toHaveBeenCalledWith('proactive.evaluation_result', {
      taskId: monitor.taskId,
      generation: 1,
      triggered: false,
      failed: true,
      summaryChars: 0,
    });
    expect(debug).toHaveBeenCalledWith('proactive.task_state', {
      taskId: monitor.taskId,
      generation: 1,
      status: 'failed',
      taskType: 'perception_monitor',
      triggerCount: 0,
      failureCount: 1,
      pendingDeliveryCount: 0,
      notification: 'none',
    });
    const timer = scheduler.createTimer({
      title: 'Secret timer',
      durationSec: 1,
      reminderText: 'Secret reminder',
    });
    vi.advanceTimersByTime(1_000);
    expect(debug).toHaveBeenCalledWith('proactive.event_delivery_failed', {
      taskId: timer.taskId,
      deliveryId: expect.any(String),
      reason: 'admission_callback_failed',
    });
    expect(failures).toHaveLength(2);
    const diagnosticStates = Reflect.get(scheduler, 'diagnosticStates') as Map<
      string,
      string
    >;
    expect(diagnosticStates.size).toBe(0);
    expect(
      debug.mock.calls.filter(([event]) => event === 'proactive.event_queued'),
    ).toEqual([]);
    for (const secret of [
      'private-admission-payload',
      'private-provider-error',
      'Secret failure title',
      'Secret condition',
      'Secret trigger',
      'Secret timer',
      'Secret reminder',
    ]) {
      expect(JSON.stringify(debug.mock.calls)).not.toContain(secret);
    }
  });

  // 【補足】診断用の前回値（diagnosticStates、タスクごとに state と gate の 2 キー）が、更新・取消・完了・dispose で
  // 適切に消え、タスクを 20 回作っては消しても増え続けない（上限がある）こと。更新後は新しい世代（generation=2）で判定ログが出る。
  it('bounds diagnostic state across updates, cancellation, completion and disposal', () => {
    const debug = vi.fn();
    const { scheduler, deliveries } = createHarness(config(), { debug });
    const diagnosticStates = Reflect.get(scheduler, 'diagnosticStates') as Map<
      string,
      string
    >;
    for (let index = 0; index < 20; index += 1) {
      const task = scheduler.createPerceptionMonitor({
        title: `Task ${index}`,
        modalities: ['audio'],
        condition: 'A bell rings',
        triggerResponse: 'Notify',
        repeat: true,
      });
      vi.advanceTimersByTime(2_000);
      expect(diagnosticStates.size).toBe(2);
      scheduler.updateTask({
        targetTitle: task.title,
        condition: 'A second bell rings',
      });
      vi.advanceTimersByTime(2_000);
      expect(debug).toHaveBeenCalledWith(
        'proactive.evaluation_gate',
        expect.objectContaining({
          taskId: task.taskId,
          generation: 2,
          reason: 'waiting_for_media',
        }),
      );
      expect(diagnosticStates.size).toBe(2);
      scheduler.cancelTasks({ targetTitle: task.title });
      expect(diagnosticStates.size).toBe(0);
    }
    scheduler.createTimer({
      title: 'One-shot',
      durationSec: 1,
      reminderText: 'Ready',
    });
    vi.advanceTimersByTime(1_000);
    scheduler.acknowledgeDelivery(deliveries[0]!);
    expect(diagnosticStates.size).toBe(0);
    scheduler.createTimer({
      title: 'Disposed timer',
      durationSec: 100,
      reminderText: 'Ready',
    });
    expect(diagnosticStates.size).toBe(1);
    scheduler.dispose();
    expect(diagnosticStates.size).toBe(0);
  });

  // 【補足】診断ログの受け手が例外を投げても、タイマーやモニターの通知が影響を受けないこと（診断は本体を壊さない）。
  it('does not let a throwing debug observer change timer or monitor delivery', () => {
    const { scheduler, monitors, deliveries, failures } = createHarness(
      config(),
      {
        debug: () => {
          throw new Error('diagnostic sink unavailable');
        },
      },
    );
    scheduler.createPerceptionMonitor({
      title: 'Monitor',
      modalities: ['audio'],
      condition: 'A bell rings',
      triggerResponse: 'Notify',
      repeat: true,
    });
    scheduler.feedAudio(new Uint8Array(32_000));
    vi.advanceTimersByTime(2_000);
    monitors[0]!.result(true);
    scheduler.acknowledgeDelivery(deliveries[0]!);
    scheduler.createTimer({
      title: 'Timer',
      durationSec: 1,
      reminderText: 'Ready',
    });
    vi.advanceTimersByTime(1_000);
    scheduler.acknowledgeDelivery(deliveries[1]!);
    expect(deliveries).toHaveLength(2);
    expect(failures).toEqual([]);
    expect(scheduler.listTasks()[0]?.status).toBe('running');
  });

  // 【補足】requestEvaluation() の中で同期的に評価失敗が返ってきた（失敗上限 1 でタスクが即終了）場合に、
  // 判定ログ 'evaluation_requested' や診断用の前回値を残さないこと（終了済みタスクのゴミを残さない）。
  it('does not retain a gate when evaluation fails synchronously during request admission', () => {
    const debug = vi.fn();
    const proactive = config();
    proactive.scheduler.maxFailuresPerTask = 1;
    const { scheduler, monitors, failures } = createHarness(proactive, {
      debug,
    });
    scheduler.createPerceptionMonitor({
      title: 'Synchronous failure',
      modalities: ['audio'],
      condition: 'Bell',
      triggerResponse: 'Notify',
      repeat: true,
    });
    scheduler.feedAudio(new Uint8Array(32_000));
    vi.spyOn(monitors[0]!, 'requestEvaluation').mockImplementation(() => {
      monitors[0]!.resultError('private-synchronous-error');
      return true;
    });
    vi.advanceTimersByTime(2_000);
    expect(failures).toHaveLength(1);
    expect(scheduler.listTasks()).toEqual([]);
    const diagnosticStates = Reflect.get(scheduler, 'diagnosticStates') as Map<
      string,
      string
    >;
    expect(diagnosticStates.size).toBe(0);
    expect(
      debug.mock.calls.some(
        ([event, details]) =>
          event === 'proactive.evaluation_gate' &&
          details.reason === 'evaluation_requested',
      ),
    ).toBe(false);
    expect(JSON.stringify(debug.mock.calls)).not.toContain(
      'private-synchronous-error',
    );
  });

  // 【補足】映像キャプチャの例外や onTaskFailed コールバックの例外の本文を診断ログに出さず、
  // reason（'capture_rejected' / 'failure_callback_failed'）だけを記録すること。
  it('omits capture and failure-callback exception text from diagnostics', async () => {
    const debug = vi.fn();
    const proactive = config();
    proactive.scheduler.maxFailuresPerTask = 1;
    const { scheduler, failures } = createHarness(proactive, {
      debug,
      captureVision: async () => {
        throw new Error('private-capture-payload');
      },
      onTaskFailed: () => {
        throw new Error('private-callback-payload');
      },
    });
    const task = scheduler.createPerceptionMonitor({
      title: 'Private capture task',
      modalities: ['vision'],
      condition: 'Private condition',
      triggerResponse: 'Private response',
      repeat: true,
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(failures).toHaveLength(1);
    expect(debug).toHaveBeenCalledWith('proactive.visual_capture_failed', {
      taskIds: [task.taskId],
      reason: 'capture_rejected',
    });
    expect(debug).toHaveBeenCalledWith(
      'proactive.task_failure_callback_failed',
      { taskId: task.taskId, reason: 'failure_callback_failed' },
    );
    for (const value of [
      'private-capture-payload',
      'private-callback-payload',
      'Private capture task',
      'Private condition',
      'Private response',
    ]) {
      expect(JSON.stringify(debug.mock.calls)).not.toContain(value);
    }
  });

  // 【補足】debug オブザーバーが無いときは診断用の前回値を一切保持しないこと（無駄なメモリを使わない）。
  it('keeps diagnostic state empty when no debug observer is configured', () => {
    const { scheduler } = createHarness();
    scheduler.createPerceptionMonitor({
      title: 'No debug',
      modalities: ['audio'],
      condition: 'Bell',
      triggerResponse: 'Notify',
      repeat: true,
    });
    vi.advanceTimersByTime(4_000);
    const diagnosticStates = Reflect.get(scheduler, 'diagnosticStates') as Map<
      string,
      string
    >;
    expect(diagnosticStates.size).toBe(0);
  });

  // 【補足】onTaskChanged（UI 等への状態通知）で観測されるのは安定した「タスク」だけで、評価の 1 回 1 回は
  // 別タスクとして見えないこと。繰り返しの通知（speaking → delivered）、タイマー完了（completed）、dispose 時の取消（cancelled）が
  // 最終履歴として届き、観測されるタスク ID は 2 種類だけであること。
  it('observes stable tasks, repeat notifications and final history without exposing evaluation cycles as tasks', () => {
    const observed: Array<{ task: ProactiveTask; notification?: string }> = [];
    const { scheduler, monitors, deliveries } = createHarness(config(), {
      onTaskChanged: (task, notification) =>
        observed.push({ task, notification }),
    });
    const task = scheduler.createPerceptionMonitor({
      title: 'Watch cat',
      modalities: ['vision'],
      condition: 'A cat appears',
      triggerResponse: 'Tell me',
      repeat: true,
    });
    monitors[0]!.result(true, 'A cat appeared');
    const delivery = deliveries[0]!;
    scheduler.announcementStarted(delivery);
    expect(observed.at(-1)?.notification).toBe('speaking');
    scheduler.acknowledgeDelivery(delivery);
    expect(observed.at(-1)).toMatchObject({
      notification: 'delivered',
      task: {
        taskId: task.taskId,
        status: 'running',
        triggerCount: 1,
        pendingDeliveryCount: 0,
      },
    });
    const timer = scheduler.createTimer({
      title: 'Reminder',
      durationSec: 1,
      reminderText: 'Time is up',
    });
    vi.advanceTimersByTime(1000);
    scheduler.acknowledgeDelivery(deliveries[1]!);
    expect(observed.at(-1)).toMatchObject({
      notification: 'delivered',
      task: { taskId: timer.taskId, status: 'completed' },
    });
    scheduler.dispose();
    expect(observed.at(-1)?.task).toMatchObject({
      taskId: task.taskId,
      status: 'cancelled',
      pendingDeliveryCount: 0,
    });
    expect(new Set(observed.map((event) => event.task.taskId)).size).toBe(2);
    expect(scheduler.listTasks()).toEqual([]);
  });

  // 【補足】映像と音声を両方使うタスクで、映像の窓（10 秒）より長い音声の最小評価時間（20 秒）を要求した場合も、
  // 音声は自分の窓（60 秒）で溜め続けて 20 秒でウォームアップ完了し評価に進めること。
  // モニターへ渡す文脈ウィンドウもモダリティごとに独立（audio 60 / vision 10）。
  it('warms audio beyond the shorter vision window for a multimodal task', () => {
    const proactive = config();
    proactive.vision.windowSizeSec = 10;
    proactive.audio.windowSizeSec = 60;
    proactive.audio.minEvalDurationSec = 20;
    const { scheduler, monitors } = createHarness(proactive);
    scheduler.createPerceptionMonitor({
      title: 'Multimodal watch',
      modalities: ['vision', 'audio'],
      condition: 'The visible kettle whistles',
      triggerResponse: 'Tell me',
      repeat: false,
    });

    for (let second = 0; second < 20; second += 1) {
      scheduler.feedImage(`frame-${second}`);
      scheduler.feedAudio(new Uint8Array(32_000));
      expect(monitors[0]?.evaluations).toBe(0);
      vi.advanceTimersByTime(1_000);
    }

    expect(monitors[0]?.evaluations).toBe(1);
    expect(monitors[0]?.options.contextWindowSec).toEqual({
      audio: 60,
      vision: 10,
    });
  });

  // 【補足】映像のウォームアップの境界を検証する（5fps・最低 2 秒・窓 2 秒）:
  // 1. フレーム 1 枚だけで 2 秒待っても評価しない（時間待ちだけでは温まらない）。
  // 2. 450ms 間隔（連続性の閾値 1 秒以内）で 6 枚、約 2.25 秒続けると経過時間条件で評価される。
  // 3. その後 1 秒を超える空白を空けて届いたフレームは、前の連続列を引き継がない（再びウォームアップが必要で評価されない）。
  it('does not warm a single frame by waiting or carry warm-up across a capture gap', () => {
    const proactive = config();
    proactive.vision = { fps: 5, windowSizeSec: 2, minEvalDurationSec: 2 };
    const { scheduler, monitors } = createHarness(proactive);
    scheduler.createPerceptionMonitor({
      title: 'Watch',
      modalities: ['vision'],
      condition: 'A change occurs',
      triggerResponse: 'Tell me',
      repeat: false,
    });
    scheduler.feedImage('first');
    vi.advanceTimersByTime(2_001);
    expect(monitors[0]!.evaluations).toBe(0);

    for (let index = 0; index < 6; index += 1) {
      scheduler.feedImage(`slow-${index}`);
      if (index < 5) vi.advanceTimersByTime(450);
    }
    vi.advanceTimersByTime(1_749);
    expect(monitors[0]!.evaluations).toBe(1);

    // The previous capture is still retained at the last poll; this gap
    // expires it before the next frame, without an intervening empty poll.
    // 直前のキャプチャは最後の poll の時点ではまだ保持されている。この空白は、間に空の poll を挟むことなく、
    // 次のフレームが来る前にそれを期限切れにする。
    vi.advanceTimersByTime(252);
    scheduler.feedImage('after-gap');
    vi.advanceTimersByTime(1_748);
    expect(monitors[0]!.evaluations).toBe(1);
  });

  // 【補足】映像ソースを切り替える（resetVisualSource）と監視を作り直し、新しいソースでは改めてウォームアップが必要になること
  // （新ソースのフレーム 1 枚だけでは新しいモニターは評価しない）。
  it('requires fresh warm-up after resetting the visual source', () => {
    const proactive = config();
    proactive.vision = { fps: 5, windowSizeSec: 2, minEvalDurationSec: 2 };
    const { scheduler, monitors } = createHarness(proactive);
    scheduler.createPerceptionMonitor({
      title: 'Watch',
      modalities: ['vision'],
      condition: 'A change occurs',
      triggerResponse: 'Tell me',
      repeat: false,
    });
    for (let index = 0; index < 6; index += 1) {
      scheduler.feedImage(`slow-${index}`);
      if (index < 5) vi.advanceTimersByTime(450);
    }
    vi.advanceTimersByTime(1_750);
    expect(monitors[0]!.evaluations).toBe(1);
    scheduler.resetVisualSource();
    scheduler.feedImage('new-source');
    vi.advanceTimersByTime(2_000);
    expect(monitors[1]!.evaluations).toBe(0);
  });

  // 【補足】映像の窓が長い（60 秒）場合でも、音声は自分の短い窓（10 秒）で独立に期限切れになること。
  // 最初の音声は 20 秒後には窓外なので評価されず、新しい音声が入ってから評価に進む。
  it('expires audio independently when vision has the longer window', () => {
    const proactive = config();
    proactive.vision.windowSizeSec = 60;
    proactive.vision.minEvalDurationSec = 20;
    proactive.audio.windowSizeSec = 10;
    const { scheduler, monitors } = createHarness(proactive);
    scheduler.createPerceptionMonitor({
      title: 'Multimodal watch',
      modalities: ['vision', 'audio'],
      condition: 'The visible kettle whistles',
      triggerResponse: 'Tell me',
      repeat: false,
    });

    scheduler.feedAudio(new Uint8Array(32_000));
    for (let second = 0; second < 20; second += 1) {
      scheduler.feedImage(`frame-${second}`);
      vi.advanceTimersByTime(1_000);
    }
    expect(monitors[0]?.evaluations).toBe(0);
    scheduler.feedAudio(new Uint8Array(32_000));
    vi.advanceTimersByTime(2_000);
    expect(monitors[0]?.evaluations).toBe(1);
  });

  // 【補足】タイマーの準備中に期限が来てしまう（極短時間 + 呼ぶたびに進む時計）場合でも、取りこぼさず即座に配信すること。
  it('delivers a timer that expires while it is being armed', () => {
    let now = 0;
    const onEvent = vi.fn(() => true);
    const scheduler = new ProactiveScheduler({
      config: config(),
      realtime: { endpoint: 'https://example.test', model: 'test' },
      now: () => now++,
      onEvent,
    });
    activeSchedulers.push(scheduler);
    const task = scheduler.createTimer({
      title: 'Immediate timer',
      durationSec: 0.001,
      reminderText: 'Ready',
    });
    expect(onEvent).toHaveBeenCalledOnce();
    expect(task.status).toBe('delivering');
    expect(scheduler.listTasks()[0]?.pendingDeliveryCount).toBe(1);
  });

  // 【補足】タイトルや提醒文だけを変える更新では、タイマーの期限（残り 6 秒）を維持すること。
  // 期限ちょうどで更新後の文面が配信され、読み上げ開始では delivering のまま、完了確認でタスクが消える（1 回限りタイマー）。
  it('preserves a timer deadline when only metadata changes', () => {
    const { scheduler, deliveries } = createHarness();
    scheduler.createTimer({
      title: 'Tea',
      durationSec: 10,
      reminderText: 'First reminder',
    });

    vi.advanceTimersByTime(4_000);
    scheduler.updateTask({
      targetTitle: 'Tea',
      title: 'Tea renamed',
      reminderText: 'Updated reminder',
    });
    expect(remainingSec(scheduler)).toBe(6);

    vi.advanceTimersByTime(5_999);
    expect(deliveries).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]?.event).toContain('Updated reminder');
    expect(scheduler.listTasks()[0]?.status).toBe('delivering');

    scheduler.announcementStarted(deliveries[0]!);
    expect(scheduler.listTasks()[0]?.status).toBe('delivering');
    scheduler.acknowledgeDelivery(deliveries[0]!);
    expect(scheduler.listTasks()).toEqual([]);
  });

  // 【補足】時間（durationSec）を変えたときだけ、更新時点から新しい時間で数え直すこと（4 秒経過後に 20 秒へ変更 → そこから 20 秒）。
  it('reschedules a timer only when its duration changes', () => {
    const { scheduler, deliveries } = createHarness();
    scheduler.createTimer({
      title: 'Tea',
      durationSec: 10,
      reminderText: 'Done',
    });

    vi.advanceTimersByTime(4_000);
    scheduler.updateTask({ targetTitle: 'Tea', durationSec: 20 });
    expect(remainingSec(scheduler)).toBe(20);

    vi.advanceTimersByTime(6_000);
    expect(deliveries).toHaveLength(0);
    vi.advanceTimersByTime(13_999);
    expect(deliveries).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(deliveries).toHaveLength(1);
  });

  // 【補足】30 日のタイマーを、絶対的な期限ちょうどで発火させること。setTimeout は約 24.8 日（2^31-1 ms）を超える遅延を扱えないため、
  // スケジューラーは上限以下に区切って待ち直す。テストでは上限超えの遅延を 1ms に縮める setTimeout のスパイで、
  // 「区切りで起きたときに早まって発火しない」ことと、残り時間が正しく計算されることを確認する。setInterval はスパイで無効化する。
  it('fires a 30-day timer only at its absolute deadline', () => {
    const maxTimeoutMs = 2_147_483_647;
    const durationMs = 30 * 24 * 60 * 60 * 1_000;
    const fakeSetTimeout = globalThis.setTimeout;
    const intervalSpy = vi
      .spyOn(globalThis, 'setInterval')
      .mockReturnValue(0 as unknown as ReturnType<typeof setInterval>);
    const timeoutSpy = vi
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation((callback, delay) =>
        fakeSetTimeout(
          callback,
          delay !== undefined && delay > maxTimeoutMs ? 1 : delay,
        ),
      );

    try {
      const { scheduler, deliveries } = createHarness();
      scheduler.createTimer({
        title: 'Monthly reminder',
        durationSec: durationMs / 1_000,
        reminderText: 'Thirty days have passed',
      });

      vi.advanceTimersByTime(maxTimeoutMs);
      expect(deliveries).toHaveLength(0);
      expect(remainingSec(scheduler)).toBe((durationMs - maxTimeoutMs) / 1_000);

      vi.advanceTimersByTime(durationMs - maxTimeoutMs - 1);
      expect(deliveries).toHaveLength(0);
      vi.advanceTimersByTime(1);
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0]?.event).toContain('Thirty days have passed');
    } finally {
      timeoutSpy.mockRestore();
      intervalSpy.mockRestore();
    }
  });

  // 【補足】announcementStarted()（読み上げ開始）は何度呼んでも同じで、読み上げ完了待ちのタイムアウト（30 秒）を延長しないこと。
  // 読み上げ開始前は 60 秒待っても失敗しない。開始から 30 秒で取り消し（invalidated）・失敗となり、タスクは削除される。
  // その後に遅れて届いた failDelivery() は重複報告しない。
  it('keeps announcementStarted idempotent without extending its delivery timeout', () => {
    const { scheduler, monitors, deliveries, invalidated, failures } =
      createHarness();
    scheduler.createPerceptionMonitor({
      title: 'Tea',
      modalities: ['audio'],
      condition: 'The kettle whistles',
      triggerResponse: 'Tell me to turn it off',
      repeat: false,
    });
    monitors[0]!.result(true, 'The kettle is whistling.');
    const delivery = deliveries[0]!;

    vi.advanceTimersByTime(60_000);
    expect(invalidated).toHaveLength(0);
    expect(scheduler.listTasks()[0]?.status).toBe('delivering');

    scheduler.announcementStarted(delivery);
    vi.advanceTimersByTime(20_000);
    scheduler.announcementStarted(delivery);
    vi.advanceTimersByTime(9_999);
    expect(invalidated).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(invalidated).toEqual([delivery]);
    expect(failures).toEqual([
      {
        task: expect.objectContaining({ title: 'Tea', status: 'failed' }),
        error: 'Proactive announcement playback acknowledgement timed out.',
      },
    ]);
    expect(scheduler.listTasks()).toEqual([]);

    scheduler.failDelivery(delivery, 'late duplicate failure');
    expect(failures).toHaveLength(1);
  });

  // 【補足】読み上げが割り込まれて延期（deferDelivery）された間は、読み上げ完了待ちのタイムアウトを止めること。
  // 延期中に 30 秒経っても取り消されず、再開して完了確認すれば正常に終わる。
  it('clears the playback timeout while an interrupted delivery is deferred', () => {
    const { scheduler, monitors, deliveries, invalidated } = createHarness();
    scheduler.createPerceptionMonitor({
      title: 'Tea',
      modalities: ['audio'],
      condition: 'The kettle whistles',
      triggerResponse: 'Tell me to turn it off',
      repeat: false,
    });
    monitors[0]!.result(true, 'The kettle is whistling.');
    const delivery = deliveries[0]!;

    scheduler.announcementStarted(delivery);
    vi.advanceTimersByTime(20_000);
    expect(scheduler.deferDelivery(delivery)).toBe(true);
    expect(scheduler.listTasks()[0]).toMatchObject({
      status: 'delivering',
      pendingDeliveryCount: 1,
    });

    vi.advanceTimersByTime(30_000);
    expect(invalidated).toEqual([]);
    scheduler.announcementStarted(delivery);
    scheduler.acknowledgeDelivery(delivery);
    expect(scheduler.listTasks()).toEqual([]);
  });

  // 【補足】繰り返しタスクの再発火条件を検証する: 発火後はクールダウン（3 秒）を待ち、さらに一度「条件不成立（false）」を
  // 挟まないと次の通知をしない（エッジ検出 edge-triggered）。
  // - クールダウン中に届いた音声は監視へ渡さない（audioFrames が増えない）。クールダウン明けに未評価メディアをリセットする。
  // - 条件がずっと成立し続けているだけでは再通知しない。false を挟んで再び true になれば別の出来事として通知する。
  // これがないと、条件が続く間ずっと同じ通知を繰り返してしまう。
  it('requires cooldown and a later false edge before a repeat event rearms', () => {
    const { scheduler, monitors, deliveries } = createHarness();
    scheduler.createPerceptionMonitor({
      title: 'Posture',
      modalities: ['audio'],
      condition: 'The posture warning condition is present',
      triggerResponse: 'Remind me to correct it',
      repeat: true,
    });
    const monitor = monitors[0]!;
    scheduler.feedAudio(new Uint8Array(3_200));
    vi.advanceTimersByTime(2_000);
    expect(monitor.evaluations).toBe(1);

    monitor.result(true, 'Posture needs correction.');
    expect(deliveries).toHaveLength(1);
    scheduler.acknowledgeDelivery(deliveries[0]!);
    expect(scheduler.listTasks()[0]?.status).toBe('running');

    scheduler.feedAudio(new Uint8Array(3_200));
    monitor.result(false);
    expect(monitor.audioFrames).toBe(1);
    vi.advanceTimersByTime(3_000);
    scheduler.feedAudio(new Uint8Array(3_200));
    expect(monitor.audioFrames).toBe(2);
    expect(monitor.resets).toBe(2);

    monitor.result(true, 'The condition is still continuously true.');
    expect(deliveries).toHaveLength(1);
    monitor.result(false);
    monitor.result(true, 'A distinct occurrence happened.');
    expect(deliveries).toHaveLength(2);
    expect(scheduler.listTasks()[0]).toMatchObject({
      status: 'running',
      pendingDeliveryCount: 1,
    });
    scheduler.acknowledgeDelivery(deliveries[1]!);
    expect(scheduler.listTasks()[0]?.status).toBe('running');
  });

  // 【補足】実況（live narration）は、クールダウン後であれば false を挟まなくても新しい変化を通知できること（実況は連続報告が目的）。
  it('lets live narration emit a new change after cooldown without a false edge', () => {
    const { scheduler, monitors, deliveries } = createHarness();
    scheduler.createLiveNarration({
      title: 'Narration',
      modalities: ['audio'],
      narrationFocus: 'Describe meaningful changes',
      narrationStyle: 'Brief English',
    });
    const monitor = monitors[0]!;

    monitor.result(true, 'A person entered.');
    scheduler.acknowledgeDelivery(deliveries[0]!);
    vi.advanceTimersByTime(3_000);
    scheduler.feedAudio(new Uint8Array(3_200));
    monitor.result(true, 'The person sat down.');

    expect(deliveries).toHaveLength(2);
    expect(deliveries[1]?.event).toContain('The person sat down.');
  });

  // 【補足】前の通知がまだ配信待ち（未確認）でも観察を続け、区別できる別の出来事は別の配信 ID で並べて溜めること。
  // 「ドアが開いたまま」は同じ出来事として通知しないが、false を挟んだ「2 人目の来訪」は 2 件目として溜まる（pendingDeliveryCount=2）。
  it('continues observing and queues distinct occurrences while a prior event is held', () => {
    const { scheduler, monitors, deliveries } = createHarness();
    scheduler.createPerceptionMonitor({
      title: 'Door watch',
      modalities: ['vision'],
      condition: 'The door opens',
      triggerResponse: 'Tell me',
      repeat: true,
    });
    const monitor = monitors[0]!;
    scheduler.feedImage('first-frame');
    vi.advanceTimersByTime(2_000);
    monitor.result(true, 'The door opened for the first visitor.');

    vi.advanceTimersByTime(3_000);
    scheduler.feedImage('door-still-open');
    vi.advanceTimersByTime(1_000);
    monitor.result(true, 'The door is still open.');
    expect(deliveries).toHaveLength(1);
    monitor.result(false);

    vi.advanceTimersByTime(2_000);
    scheduler.feedImage('second-visitor');
    monitor.result(true, 'The door opened for the second visitor.');

    expect(monitor.imageFrames).toBe(3);
    expect(monitor.evaluations).toBeGreaterThan(1);
    expect(deliveries).toHaveLength(2);
    expect(deliveries[0]?.deliveryId).not.toBe(deliveries[1]?.deliveryId);
    expect(scheduler.listTasks()[0]).toMatchObject({
      status: 'running',
      triggerCount: 2,
      pendingDeliveryCount: 2,
    });
  });

  // 【補足】本物の Injector と組み合わせ、複数の実況イベントがユーザーへの直接応答（foreground）と Host 再生の後ろに FIFO で並び、
  // 1 件ずつ「応答完了 → 読み上げ完了確認 → 再生完了」の後に次が送られることを確認する。
  // 送信された（onInjected）時点で announcementStarted() を呼ぶ配線は、live-session.ts の実運用に倣ったもの。
  // 待っている間も監視は止まらず（モニターは閉じない）、3 件目の出来事も溜まる。
  it('delivers multiple narration events in FIFO behind foreground and Host playback', () => {
    const submitted: string[] = [];
    const injector = new Injector({
      now: Date.now,
      quietGapMs: 0,
      sink: {
        injectContext: () => true,
        injectSpeech: () => true,
        injectProactive: (event) => {
          submitted.push(event);
          return true;
        },
        onInjected: (item) => {
          const delivery = deliveries.find(
            (candidate) => candidate.deliveryId === item.deliveryId,
          );
          if (delivery) scheduler.announcementStarted(delivery);
        },
      },
    });
    const { scheduler, monitors, deliveries } = createHarness(config(), {
      onEvent: (delivery) =>
        injector.enqueue({
          kind: 'proactive',
          context: delivery.event,
          deliveryId: delivery.deliveryId,
        }),
    });
    scheduler.createLiveNarration({
      title: 'Narration',
      modalities: ['audio'],
      narrationFocus: 'Describe meaningful changes',
      narrationStyle: 'Brief English',
    });
    const monitor = monitors[0]!;
    injector.noteResponseCreated('direct');
    injector.notePlaybackStarted();
    for (const summary of ['A person entered.', 'They sat down.']) {
      scheduler.feedAudio(new Uint8Array(3_200));
      vi.advanceTimersByTime(2_000);
      monitor.result(true, summary);
      vi.advanceTimersByTime(3_000);
    }
    expect(submitted).toEqual([]);
    injector.noteResponseDone('direct');
    expect(submitted).toEqual([]);
    injector.notePlaybackCompleted();
    expect(submitted).toEqual([deliveries[0]!.event]);
    injector.noteResponseCreated('proactive');
    injector.notePlaybackStarted();

    scheduler.feedAudio(new Uint8Array(3_200));
    vi.advanceTimersByTime(2_000);
    monitor.result(true, 'They opened a book.');
    expect(monitor.evaluations).toBeGreaterThanOrEqual(3);
    expect(monitor.audioFrames).toBe(3);
    expect(scheduler.listTasks()[0]?.pendingDeliveryCount).toBe(3);

    for (const [index, delivery] of deliveries.entries()) {
      injector.noteResponseDone('proactive');
      expect(submitted).toHaveLength(index + 1);
      scheduler.acknowledgeDelivery(delivery);
      injector.notePlaybackCompleted();
      if (index < deliveries.length - 1) {
        injector.noteResponseCreated('proactive');
        injector.notePlaybackStarted();
      }
    }
    expect(submitted).toEqual(deliveries.map((delivery) => delivery.event));
    expect(scheduler.listTasks()[0]).toMatchObject({
      status: 'running',
      pendingDeliveryCount: 0,
    });
    expect(monitor.closed).toBe(false);
    injector.dispose();
  });

  // 【補足】取消 / 全取消 / 更新 / 配信失敗 / dispose のいずれでも、まだ配信していない通知を含む全ての未完了通知を
  // 新しい順（逆順）に取り消し（invalidated）、その後で読み上げ中の項目を解放すること。
  // onDeliveryInvalidated が呼ばれた時点では既に pendingDeliveryCount が 0 になっていること、Injector のキューからも
  // 取り除かれる（retractProactive、送信済みなら abortProactive）ことを確認する。
  // 取り消し後に遅れて届いた完了/延期/失敗は無視される。更新の場合はタスクが世代 2 で生き残り、新しいモニターからの発火だけが配信される。
  it.each(['cancel', 'cancel-all', 'update', 'failure', 'dispose'] as const)(
    'invalidates every pending event before releasing the active item on %s',
    (operation) => {
      const submitted: string[] = [];
      const injector = new Injector({
        now: Date.now,
        quietGapMs: 0,
        sink: {
          injectContext: () => true,
          injectSpeech: () => true,
          injectProactive: (event) => {
            submitted.push(event);
            return true;
          },
        },
      });
      const { scheduler, monitors, deliveries, invalidated } = createHarness(
        config(),
        {
          onEvent: (delivery) =>
            injector.enqueue({
              kind: 'proactive',
              context: delivery.event,
              deliveryId: delivery.deliveryId,
            }),
          onDeliveryInvalidated: (delivery) => {
            expect(
              scheduler
                .listTasks()
                .every((task) => task.pendingDeliveryCount === 0),
            ).toBe(true);
            if (!injector.retractProactive(delivery.deliveryId)) {
              injector.abortProactive(delivery.deliveryId);
            }
          },
        },
      );
      scheduler.createLiveNarration({
        title: 'Narration',
        modalities: ['audio'],
        narrationFocus: 'Describe meaningful changes',
        narrationStyle: 'Brief English',
      });
      const monitor = monitors[0]!;
      for (const summary of ['First change', 'Second change', 'Third change']) {
        scheduler.feedAudio(new Uint8Array(3_200));
        vi.advanceTimersByTime(2_000);
        monitor.result(true, summary);
        vi.advanceTimersByTime(3_000);
      }
      scheduler.announcementStarted(deliveries[0]!);
      if (operation === 'cancel-all') {
        scheduler.createTimer({
          title: 'Timer',
          durationSec: 1,
          reminderText: 'Timer finished',
        });
        vi.advanceTimersByTime(1_000);
      }
      expect(submitted).toHaveLength(1);

      switch (operation) {
        case 'cancel':
          scheduler.cancelTasks({ targetTitle: 'Narration' });
          break;
        case 'cancel-all':
          scheduler.cancelTasks({ all: true });
          break;
        case 'update':
          scheduler.updateTask({
            targetTitle: 'Narration',
            narrationFocus: 'Only describe the door',
          });
          break;
        case 'failure':
          scheduler.failDelivery(deliveries[0]!, 'Playback failed');
          break;
        case 'dispose':
          scheduler.dispose();
          break;
        default:
          throw new Error('Unexpected cleanup operation');
      }

      expect(invalidated).toEqual([...deliveries].reverse());
      expect(submitted).toHaveLength(1);
      expect(injector.pendingCount).toBe(0);
      expect(monitor.closed).toBe(true);
      scheduler.acknowledgeDelivery(deliveries[0]!);
      expect(scheduler.deferDelivery(deliveries[0]!)).toBe(false);
      scheduler.failDelivery(deliveries[0]!, 'Stale failure');
      const updatedTask = expect.objectContaining({
        status: 'running',
        generation: 2,
        pendingDeliveryCount: 0,
      });
      expect(scheduler.listTasks()).toEqual(
        operation === 'update' ? [updatedTask] : [],
      );
      if (operation === 'update') {
        monitors[1]!.result(true, 'A fresh event from the new task generation');
      }
      expect(deliveries.at(-1)?.taskGeneration).toBe(
        operation === 'update' ? 2 : 1,
      );
      injector.dispose();
    },
  );

  // 【補足】映像キャプチャが失敗し続けた場合、手元に映像の証拠（既に受け取ったフレーム）が無い映像タスクだけを失敗させること。
  // 既にフレームを持つ映像タスクと音声だけのタスクは生き残る。失敗上限 2 なので 2 回目の失敗で 'Maximum visual capture failures exceeded.'。
  it('fails only vision tasks without evidence after capture errors', async () => {
    const proactive = config();
    proactive.scheduler.maxFailuresPerTask = 2;
    const captureVision = vi
      .fn<() => Promise<string | undefined>>()
      .mockRejectedValue(new Error('capture unavailable'));
    const { scheduler, failures } = createHarness(proactive, {
      captureVision,
    });
    const bufferedVision = scheduler.createPerceptionMonitor({
      title: 'Buffered vision',
      modalities: ['vision'],
      condition: 'A person appears',
      triggerResponse: 'Tell me',
      repeat: false,
    });
    scheduler.feedImage('existing-frame');
    const emptyVision = scheduler.createPerceptionMonitor({
      title: 'Empty vision',
      modalities: ['vision'],
      condition: 'A package appears',
      triggerResponse: 'Tell me',
      repeat: false,
    });
    const audioOnly = scheduler.createPerceptionMonitor({
      title: 'Audio only',
      modalities: ['audio'],
      condition: 'A bell rings',
      triggerResponse: 'Tell me',
      repeat: false,
    });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(failures).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(failures).toEqual([
      {
        task: expect.objectContaining({
          taskId: emptyVision.taskId,
          status: 'failed',
        }),
        error: 'Maximum visual capture failures exceeded.',
      },
    ]);
    expect(scheduler.listTasks().map((task) => task.taskId)).toEqual([
      bufferedVision.taskId,
      audioOnly.taskId,
    ]);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(captureVision).toHaveBeenCalledTimes(3);
    expect(failures).toHaveLength(1);
  });

  // 【補足】キャプチャの連続失敗回数は、1 回でも成功フレームを受け取ればリセットされること（失敗 → 成功 → 失敗 → 失敗で初めて上限到達）。
  it('clears consecutive capture failures after a successful frame', async () => {
    const proactive = config();
    proactive.scheduler.maxFailuresPerTask = 2;
    proactive.vision.windowSizeSec = 0.5;
    const captureVision = vi
      .fn<() => Promise<string | undefined>>()
      .mockRejectedValueOnce(new Error('temporary capture error'))
      .mockResolvedValueOnce('recovered-frame')
      .mockRejectedValue(new Error('capture unavailable'));
    const { scheduler, monitors, failures } = createHarness(proactive, {
      captureVision,
    });
    const task = scheduler.createPerceptionMonitor({
      title: 'Visual watch',
      modalities: ['vision'],
      condition: 'A person appears',
      triggerResponse: 'Tell me',
      repeat: false,
    });

    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(monitors[0]?.imageFrames).toBe(1);
    expect(failures).toEqual([]);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(scheduler.listTasks()[0]?.taskId).toBe(task.taskId);
    expect(failures).toEqual([]);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(failures).toEqual([
      {
        task: expect.objectContaining({
          taskId: task.taskId,
          status: 'failed',
        }),
        error: 'Maximum visual capture failures exceeded.',
      },
    ]);
  });

  // 【補足】キャプチャ関数が undefined を返す（取得経路がまだ無い・一時的に使えない）のは失敗扱いにしないこと。
  it('does not treat an unavailable capture path as a capture failure', async () => {
    const proactive = config();
    proactive.scheduler.maxFailuresPerTask = 1;
    const captureVision = vi.fn(async () => undefined);
    const { scheduler, failures } = createHarness(proactive, { captureVision });
    const task = scheduler.createPerceptionMonitor({
      title: 'Live Feed watch',
      modalities: ['vision'],
      condition: 'A person appears',
      triggerResponse: 'Tell me',
      repeat: false,
    });

    await vi.advanceTimersByTimeAsync(3_000);

    expect(captureVision).toHaveBeenCalledTimes(3);
    expect(failures).toEqual([]);
    expect(scheduler.listTasks()[0]?.taskId).toBe(task.taskId);
  });

  // 【補足】選択された映像ソースが変わったら、モニター（とその時系列の証拠）を作り直すこと。
  // 古いモニターは閉じられ、そこから遅れて届いた発火結果は無視され（タスクは running のまま）、新しいモニターは新しいフレームで評価する。
  it('replaces the monitor timeline when the selected source changes', () => {
    const { scheduler, monitors } = createHarness();
    scheduler.createPerceptionMonitor({
      title: 'Visual watch',
      modalities: ['vision'],
      condition: 'A new person appears',
      triggerResponse: 'Tell me',
      repeat: false,
    });
    const monitor = monitors[0]!;

    scheduler.feedImage('jpeg-one');
    vi.advanceTimersByTime(2_000);
    expect(monitor.evaluations).toBe(1);
    scheduler.resetVisualSource();
    const replacement = monitors[1]!;
    expect(monitor.closed).toBe(true);
    vi.advanceTimersByTime(2_000);
    expect(replacement.evaluations).toBe(0);

    monitor.result(true, 'A late result from the old source.');
    expect(scheduler.listTasks()[0]?.status).toBe('running');

    scheduler.feedImage('jpeg-two');
    vi.advanceTimersByTime(2_000);
    expect(replacement.imageFrames).toBe(1);
    expect(replacement.evaluations).toBe(1);
  });

  // 【補足】準備中（provisioning）にモニターの接続エラーが起きたら、'Monitor setup failed: …' としてちょうど 1 回だけ失敗を報告し、
  // タスクを削除すること。遅れて届いた 2 回目のエラーは無視する。
  it('reports a monitor provisioning failure exactly once', () => {
    const { scheduler, monitors, failures } = createHarness(config(), {
      autoReady: false,
    });
    scheduler.createPerceptionMonitor({
      title: 'Door watch',
      modalities: ['vision'],
      condition: 'The door opens',
      triggerResponse: 'Tell me',
      repeat: false,
    });
    expect(scheduler.listTasks()[0]?.status).toBe('provisioning');

    monitors[0]!.lifecycleError('authentication failed');
    monitors[0]!.lifecycleError('late duplicate failure');

    expect(failures).toEqual([
      {
        task: expect.objectContaining({
          title: 'Door watch',
          status: 'failed',
          error: 'Monitor setup failed: authentication failed',
        }),
        error: 'Monitor setup failed: authentication failed',
      },
    ]);
    expect(scheduler.listTasks()).toEqual([]);
  });

  // 【補足】モニターの生成（コンストラクタ）が例外を投げた場合、タスクを失敗にして削除し、失敗を 1 回報告すること。
  it('fails and removes the task when monitor construction throws', () => {
    const { scheduler, monitors, failures } = createHarness(config(), {
      createMonitorError: new Error('monitor construction failed'),
    });

    const task = scheduler.createPerceptionMonitor({
      title: 'Door watch',
      modalities: ['vision'],
      condition: 'The door opens',
      triggerResponse: 'Tell me',
      repeat: false,
    });

    expect(task).toMatchObject({
      status: 'failed',
      error: 'Monitor setup failed: monitor construction failed',
    });
    expect(monitors).toEqual([]);
    expect(failures).toEqual([
      {
        task: expect.objectContaining({
          taskId: task.taskId,
          status: 'failed',
        }),
        error: 'Monitor setup failed: monitor construction failed',
      },
    ]);
    expect(scheduler.listTasks()).toEqual([]);
  });

  // 【補足】monitor.start() が同期的に例外を投げた場合、モニターを閉じ、タスクを失敗にして削除すること。遅延エラーは重複報告しない。
  it('fails, closes, and removes the task when monitor.start throws', () => {
    const { scheduler, monitors, failures } = createHarness(config(), {
      startFailure: 'throw',
    });

    const task = scheduler.createPerceptionMonitor({
      title: 'Door watch',
      modalities: ['vision'],
      condition: 'The door opens',
      triggerResponse: 'Tell me',
      repeat: false,
    });

    expect(task).toMatchObject({
      status: 'failed',
      error: 'Monitor setup failed: monitor start threw',
    });
    expect(monitors[0]?.closed).toBe(true);
    monitors[0]?.lifecycleError('late duplicate failure');
    expect(failures).toEqual([
      {
        task: expect.objectContaining({
          taskId: task.taskId,
          status: 'failed',
        }),
        error: 'Monitor setup failed: monitor start threw',
      },
    ]);
    expect(scheduler.listTasks()).toEqual([]);
  });

  // 【補足】monitor.start() の Promise が reject された（非同期の失敗）場合も同様。作成直後は provisioning で、
  // 失敗は非同期に届くので vi.waitFor で待つ。
  it('fails, closes, and removes the task when monitor.start rejects', async () => {
    const { scheduler, monitors, failures } = createHarness(config(), {
      startFailure: 'reject',
    });

    const task = scheduler.createPerceptionMonitor({
      title: 'Door watch',
      modalities: ['vision'],
      condition: 'The door opens',
      triggerResponse: 'Tell me',
      repeat: false,
    });
    expect(task.status).toBe('provisioning');

    await vi.waitFor(() => {
      expect(failures).toHaveLength(1);
    });
    expect(monitors[0]?.closed).toBe(true);
    monitors[0]?.lifecycleError('late duplicate failure');
    expect(failures).toEqual([
      {
        task: expect.objectContaining({
          taskId: task.taskId,
          status: 'failed',
        }),
        error: 'Monitor setup failed: monitor start rejected',
      },
    ]);
    expect(scheduler.listTasks()).toEqual([]);
  });

  // 【補足】評価失敗が連続して上限（2 回）に達したときだけタスクを失敗にし、その遷移を 1 回だけ報告すること。
  // 1 回目では running のまま failureCount=1、上限到達後の遅延失敗は無視する。
  it('reports only the first transition after consecutive monitor failures', () => {
    const proactive = config();
    proactive.scheduler.maxFailuresPerTask = 2;
    const { scheduler, monitors, failures } = createHarness(proactive);
    scheduler.createPerceptionMonitor({
      title: 'Kettle watch',
      modalities: ['audio'],
      condition: 'The kettle whistles',
      triggerResponse: 'Tell me to turn it off',
      repeat: true,
    });
    const monitor = monitors[0]!;

    monitor.resultError('temporary monitor failure');
    expect(failures).toEqual([]);
    expect(scheduler.listTasks()[0]).toMatchObject({
      status: 'running',
      failureCount: 1,
    });

    monitor.resultError('second monitor failure');
    monitor.resultError('late duplicate failure');

    expect(failures).toEqual([
      {
        task: expect.objectContaining({
          title: 'Kettle watch',
          status: 'failed',
          failureCount: 2,
          error: 'Maximum monitor failures exceeded.',
        }),
        error: 'Maximum monitor failures exceeded.',
      },
    ]);
    expect(scheduler.listTasks()).toEqual([]);
  });

  // 【補足】onEvent が配信を拒否（false）した場合、その通知を取り消し、タスクを失敗にして 1 回だけ報告すること。
  it('reports a rejected delivery exactly once', () => {
    const { scheduler, deliveries, invalidated, failures } = createHarness(
      config(),
      { acceptDelivery: false },
    );
    scheduler.createTimer({
      title: 'Tea',
      durationSec: 1,
      reminderText: 'Tea is ready',
    });

    vi.advanceTimersByTime(1_000);

    expect(deliveries).toHaveLength(1);
    expect(invalidated).toEqual([deliveries[0]]);
    expect(failures).toEqual([
      {
        task: expect.objectContaining({ title: 'Tea', status: 'failed' }),
        error: 'Proactive event delivery was rejected.',
      },
    ]);
    expect(scheduler.listTasks()).toEqual([]);

    scheduler.failDelivery(deliveries[0]!, 'late duplicate failure');
    expect(failures).toHaveLength(1);
  });
});
