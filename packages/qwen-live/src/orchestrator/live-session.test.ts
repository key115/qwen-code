/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - ./live-session.ts の LiveSession（1 本のライブ音声通話を管理するオーケストレーター）の単体テスト。
// - 本物の Realtime API（WebSocket）・Host（音声 UI）・バックエンド（Qwen Code 等のエージェント）は使わず、
//   すべてテストダブル（FakeAdaptor / createFakeHost / createFakeRealtime / FakeProactiveScheduler）で置き換える。
// - テストの基本の流れ:
//   1. startSession() で LiveSession を生成し start() まで済ませた「リグ（rig）」を得る。
//   2. callTool() で「Realtime モデルがツールを呼んだ」状況を onFunctionCall コールバック経由で再現する。
//   3. adaptor.queue('s1').push(...) で「バックエンドからイベントが届いた」状況を再現する。
//   4. realtime.submitFunctionOutput（ツール結果＝レシート）や sendBackendContext / speakToUser
//      （モデルへ渡す文脈・発話指示）、host のモック呼び出しを検証する。
// - 大きな describe は 4 つ: subagent 一覧/操作 API、レビューで見つかった不具合の再現テスト（R2-x 等）、
//   LiveSession 本体の挙動全般、記憶（memory）機能との統合。
// - Java でいえば、Mockito のモックで依存を全部差し替えた上で、イベント駆動のクラスを結合的に検証する
//   大きなテストクラスに相当する。vi.fn() は Mockito の mock()、vi.waitFor() は Awaitility の await() に近い。

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import type {
  BackendAdaptor,
  BackendCapabilities,
  BackendEvent,
  BackendHandle,
  ContentBlock,
  PermissionDecision,
  PermissionOption,
  PromptReceipt,
  SessionSummary,
} from '../adaptor/types.js';
import { BackendRegistry } from '../adaptor/registry.js';
import { AsyncEventQueue } from '../adaptor/async-event-queue.js';
import { displayLiveMessage, liveMessage } from '../i18n/messages.js';
import { DEFAULT_PROACTIVE_CONFIG, type ProactiveConfig } from '../config.js';
import type { LiveVisualCapture } from '../host/live-host-coordinator.js';
import type { LiveState, LiveVisualInput } from '../host/types.js';
import type { SessionLog } from '../log/session-log.js';
import type { SubagentsSnapshot } from '../subagents/types.js';
import { LiveLogger } from '../logger.js';
import { resolveMemoryConfig } from '../memory/config.js';
import { MemoryService } from '../memory/service.js';
import { MemoryStore } from '../memory/store.js';
import { MEMORY_SYSTEM_PROMPT } from '../memory/tools.js';
import {
  ProactiveScheduler,
  type ProactiveDelivery,
  type ProactiveSchedulerControl,
  type ProactiveSchedulerOptions,
} from '../proactive/scheduler.js';
import type { ProactiveTask } from '../proactive/task-manager.js';
import {
  QwenRealtimeError,
  type openQwenRealtimeSession,
  type QwenRealtimeCallbacks,
  type QwenRealtimeConfig,
  type QwenRealtimeSession,
  type RealtimeCloseInfo,
  type RealtimeCloseOptions,
  type RealtimeFunctionCallRef,
  type RealtimeTranscriptEntry,
} from '../realtime/realtime-session.js';
import {
  CANCEL_PROACTIVE_TASK_TOOL_NAME,
  CREATE_LIVE_NARRATION_TOOL_NAME,
  CREATE_PROACTIVE_MONITOR_TOOL_NAME,
  CREATE_PROACTIVE_TIMER_TOOL_NAME,
  LIST_PROACTIVE_TASKS_TOOL_NAME,
  LIVE_SESSION_TOOLS,
  PROACTIVE_SESSION_TOOLS,
  UPDATE_PROACTIVE_TASK_TOOL_NAME,
} from '../tools/definitions.js';
import { LiveSession } from './live-session.js';
import { buildLiveInstructions } from '../realtime/instructions.js';

// 【補足】バックエンドの権限確認（permission_request）で使う標準の選択肢。
// kind: 'proceed' は許可、'reject' は拒否を意味する。
const PERMISSION_OPTIONS: readonly PermissionOption[] = [
  { optionId: 'allow', kind: 'proceed' },
  { optionId: 'deny', kind: 'reject' },
];
const DEFAULT_VISUAL_INPUT: LiveVisualInput = {
  source: 'screen',
  mode: 'on-demand',
  fps: 1,
  liveWidth: 1280,
  liveHeight: 720,
};
// 【補足】JPEG の開始/終了マーカーだけの最小データ（base64）。画面キャプチャ画像のダミーとして使う。
const TEST_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');

// 【補足】指定ミリ秒だけ待つ Promise。Java の Thread.sleep に近いが、スレッドを止めずに
// イベントループへ制御を返すので、その間に他の非同期処理が進む。
const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

// -- test doubles -----------------------------------------------------------
// （テストダブル: 本物の依存の代わりに使う偽物の実装）

/** Minimal push-driven async queue backing FakeAdaptor.events(). （FakeAdaptor.events() の裏側で使う、push で値を流し込む最小限の非同期キュー） */
// 【補足】AsyncIterable<T> は `for await (const x of queue)` で回せる型（Java の Iterable の非同期版）。
// - push(): 待っている消費者（waiter）がいれば直接渡し、いなければバッファに溜める。
// - end(): 以降は done: true を返し、for await ループを終わらせる（ストリーム切断の再現に使う）。
// - next(): バッファ → 終了済み → 未到着なら Promise で待機、の順に判定する。
class AsyncQueue<T> implements AsyncIterable<T> {
  private readonly buffered: T[] = [];
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = [];
  private ended = false;

  push(item: T): void {
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ value: item, done: false });
      return;
    }
    this.buffered.push(item);
  }

  end(): void {
    this.ended = true;
    for (const waiter of this.waiters.splice(0)) {
      waiter({ value: undefined as never, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        if (this.buffered.length > 0) {
          const value = this.buffered.shift() as T;
          return Promise.resolve({ value, done: false });
        }
        if (this.ended) {
          return Promise.resolve({ value: undefined as never, done: true });
        }
        return new Promise((resolve) => {
          this.waiters.push(resolve);
        });
      },
    };
  }
}

// 【補足】BackendAdaptor（バックエンドのエージェントを操作するポート）の偽実装。
// - createSession(): 呼ぶたびに s1, s2, ... という ID のハンドルを返す。
// - prompt(): promptReceipt（既定は jobRef 'p1' で受理）を返す。テストごとに書き換えて挙動を変える。
// - cancel / cancelJob / respondPermission: 呼び出しを記録する vi.fn()（Mockito の mock に相当）。
// - events(): セッション ID ごとの AsyncEventQueue を購読させる。テストは queue('s1').push(...) で
//   バックエンドイベント（turn_complete, permission_request など）を任意のタイミングで注入できる。
// - busy: isBusy() の戻り値。「バックエンドが作業中か」を切り替えるためのフラグ。
class FakeAdaptor implements BackendAdaptor {
  constructor(readonly name = 'fake') {}
  busy = false;
  promptReceipt: PromptReceipt = { status: 'accepted', jobRef: 'p1' };
  summaries: SessionSummary[] = [];
  readonly queues = new Map<string, AsyncEventQueue<BackendEvent>>();
  private sessionSeq = 0;

  readonly createSession = vi.fn(
    async (_opts?: {
      cwd?: string;
      label?: string;
    }): Promise<BackendHandle> => ({
      id: `s${++this.sessionSeq}`,
      adaptor: this.name,
    }),
  );

  readonly prompt = vi.fn(
    async (
      _handle: BackendHandle,
      _blocks: readonly ContentBlock[],
      _opts?: { steer?: boolean },
    ): Promise<PromptReceipt> => this.promptReceipt,
  );

  readonly cancel = vi.fn(async (_handle: BackendHandle): Promise<void> => {});
  readonly cancelJob = vi.fn(
    async (
      _handle: BackendHandle,
      _jobRef: string,
    ): Promise<'stopping' | 'stopped' | 'not_found'> => 'stopping',
  );

  readonly respondPermission = vi.fn(
    async (
      _handle: BackendHandle,
      _requestId: string,
      _decision: PermissionDecision,
    ): Promise<'delivered' | 'already_resolved'> => 'delivered',
  );

  capabilities(): BackendCapabilities {
    return {
      steering: 'native',
      imageInput: true,
      permissionForwarding: true,
      proactiveSpeak: true,
      sessionList: true,
      eventDelivery: 'stream',
    };
  }

  async preflight(): Promise<void> {}

  async listSessions(): Promise<SessionSummary[]> {
    return this.summaries;
  }

  events(
    handle: BackendHandle,
    opts?: { signal?: AbortSignal },
  ): AsyncIterable<BackendEvent> {
    return this.queue(handle.id).subscribe({
      ...(opts?.signal ? { signal: opts.signal } : {}),
    });
  }

  isBusy(_handle: BackendHandle): boolean {
    return this.busy;
  }

  async close(): Promise<void> {}

  queue(backendId: string): AsyncEventQueue<BackendEvent> {
    let queue = this.queues.get(backendId);
    if (!queue) {
      queue = new AsyncEventQueue<BackendEvent>();
      this.queues.set(backendId, queue);
    }
    return queue;
  }
}

/**
 * FakeAdaptor whose events() hands out one stream per subscription: the
 * first can be ended (without session_closed) to simulate a dropped SSE
 * stream; the pump must resubscribe and land on the second.
 *
 * 日本語
 * events() の購読ごとに別のストリームを渡す FakeAdaptor。1 本目は session_closed を送らずに
 * 終了させられるので、SSE（Server-Sent Events）ストリームが途中で切れた状況を再現できる。
 * LiveSession のイベントポンプ（pump）は再購読して 2 本目のストリームに乗り換えなければならない。
 */
class ResubscribeAdaptor extends FakeAdaptor {
  readonly streams = [
    new AsyncQueue<BackendEvent>(),
    new AsyncQueue<BackendEvent>(),
  ];
  eventsCalls = 0;

  override events(): AsyncIterable<BackendEvent> {
    const stream = this.streams[
      Math.min(this.eventsCalls, this.streams.length - 1)
    ] as AsyncQueue<BackendEvent>;
    this.eventsCalls += 1;
    return stream;
  }
}

// 【補足】Host（音声 UI を持つクライアント側。本物は LiveHostCoordinator）の偽物を作る。
// - 第 1 引数の epoch は通話の世代番号。LiveSession は古い通話の操作を防ぐために必ず epoch を渡す。
// - setCallState で渡された通話状態（listening / thinking など）を states 配列に記録し、遷移を検証できる。
// - captureVisualContext は引数 capture をそのまま返す（画面キャプチャの代わり）。
// - setOutputMuted() はテスト側から「スピーカーがミュート中」を切り替えるための裏口。
function createFakeHost(capture: LiveVisualCapture) {
  const states: Array<Exclude<LiveState, 'unavailable' | 'idle'>> = [];
  let outputMuted = false;
  return {
    states,
    setOutputMuted: (muted: boolean): void => {
      outputMuted = muted;
    },
    setCallState: vi.fn(
      (
        _epoch: number,
        state: Exclude<LiveState, 'unavailable' | 'idle'>,
      ): boolean => {
        states.push(state);
        return true;
      },
    ),
    setCoordinator: vi.fn(
      (
        _epoch: number,
        _locator: { workspaceCwd: string; sessionId: string },
      ): boolean => true,
    ),
    sendOutputAudio: vi.fn(
      (_epoch: number, _pcm16: Uint8Array): boolean => true,
    ),
    finishOutputAudio: vi.fn((_epoch: number): void => {}),
    isOutputMuted: vi.fn((): boolean => outputMuted),
    clearOutput: vi.fn((_epoch: number): void => {}),
    setCaption: vi.fn((_epoch: number, _caption: string): boolean => true),
    setStatusText: vi.fn(
      (_epoch: number, _statusText?: string): boolean => true,
    ),
    setTranscript: vi.fn(
      (_epoch: number, _transcript: string): boolean => true,
    ),
    failCall: vi.fn((_epoch: number, _message?: string): boolean => true),
    captureVisualContext: vi.fn(
      async (
        _callerSessionId: string,
        _options?: { persistAsset?: boolean; screenScope?: 'display' },
      ): Promise<LiveVisualCapture> => capture,
    ),
  };
}

// 【補足】QwenRealtimeSession（Realtime 音声モデルとの WebSocket 接続）の偽物を作る。
// - 全メソッドが vi.fn() なので「モデルへ何を送ったか」を検証できる。主に見るのは:
//   submitFunctionOutput（ツール呼び出しへの結果＝レシートを返す）、
//   sendBackendContext（バックエンドの進捗などを会話文脈として注入）、
//   speakToUser（モデルにユーザーへ話させる）。
// - closed は永遠に解決しない Promise。「接続が勝手に切れない」状態を表す。
function createFakeRealtime() {
  return {
    callEpoch: 1,
    closed: new Promise<RealtimeCloseInfo>(() => {}),
    configure: vi.fn(
      (_update: Parameters<QwenRealtimeSession['configure']>[0]): boolean =>
        true,
    ),
    pushAudio: vi.fn((_pcm16: Uint8Array): boolean => true),
    pushImage: vi.fn((_jpegBase64: string): boolean => true),
    commitInputAudio: vi.fn((): boolean => true),
    clearInputAudio: vi.fn((): boolean => true),
    cancelResponse: vi.fn((): boolean => true),
    submitFunctionOutput: vi.fn(
      (_ref: RealtimeFunctionCallRef, _output: string): boolean => true,
    ),
    sendBackendContext: vi.fn((_text: string): boolean => true),
    speakToUser: vi.fn((_message: string): boolean => true),
    respondToProactiveEvent: vi.fn((_event: string): boolean => true),
    requestProactiveRepair: vi.fn(
      (_instruction: string, _allowedToolNames: readonly string[]): boolean =>
        true,
    ),
    takeTranscriptTail: vi.fn((): readonly RealtimeTranscriptEntry[] => []),
    close: vi.fn((_options?: RealtimeCloseOptions): void => {}),
  };
}

// 【補足】ReturnType<typeof f> は「関数 f の戻り値の型」を取り出す TypeScript の型演算。
// 明示的なクラス/インターフェースを書かずに、ファクトリ関数の戻り値をそのまま型として使える。
type FakeRealtime = ReturnType<typeof createFakeRealtime>;

// 【補足】startSession() に渡すオプション。指定したものだけ LiveSession のコンストラクタへ渡される。
interface StartSessionOptions {
  logger?: LiveLogger;
  visualInput?: LiveVisualInput;
  capture?: LiveVisualCapture;
  proactive?: ProactiveConfig;
  memory?: MemoryService;
  onSubagentsChanged?: (snapshot: SubagentsSnapshot) => void;
  createProactiveScheduler?: (
    options: ProactiveSchedulerOptions,
  ) => ProactiveSchedulerControl;
}

// 【補足】以下は FakeProactiveScheduler が返す固定の Proactive タスク（能動通知タスク）のサンプル。
// MONITOR: 画面/音声を監視して条件成立時に介入、NARRATION: 常時実況、TIMER: 時間で通知、
// UPDATED/CANCELLED: 更新・キャンセル後の姿。`...MONITOR_TASK` はスプレッド構文で、
// 既存オブジェクトをコピーして一部のプロパティだけ上書きする。
const MONITOR_TASK: ProactiveTask = {
  taskId: 'task-monitor',
  title: 'Watch posture',
  taskType: 'perception_monitor',
  status: 'running',
  monitorMode: 'event',
  repeat: true,
  generation: 1,
  createdAt: 1,
  updatedAt: 1,
  triggerCount: 0,
  failureCount: 0,
  modalities: ['vision', 'audio'],
  taskDescription: 'The user starts slouching.',
  interventionText: 'Remind the user to sit upright.',
};

const NARRATION_TASK: ProactiveTask = {
  ...MONITOR_TASK,
  taskId: 'task-narration',
  title: 'Narrate the workspace',
  monitorMode: 'always',
  taskDescription: 'Meaningful workspace changes.',
  interventionText: 'Brief English narration.',
};

const TIMER_TASK: ProactiveTask = {
  taskId: 'task-timer',
  title: 'Tea timer',
  taskType: 'time_reminder',
  status: 'running',
  monitorMode: 'event',
  repeat: false,
  generation: 1,
  createdAt: 1,
  updatedAt: 1,
  triggerCount: 0,
  failureCount: 0,
  durationSec: 300,
  reminderText: 'The tea is ready.',
  remainingSec: 240,
};

const UPDATED_TASK: ProactiveTask = {
  ...MONITOR_TASK,
  title: 'Watch desk posture',
  repeat: false,
  generation: 2,
};

const CANCELLED_TASK: ProactiveTask = {
  ...TIMER_TASK,
  status: 'cancelled',
};

// 【補足】ProactiveScheduler（../proactive/scheduler.ts）の偽物。
// Proactive 系ツールが正しいメソッドに正しい引数で委譲されるか、配信（delivery）の
// 受領/延期/失敗が通知されるかを、各 vi.fn() の呼び出し記録で検証する。
class FakeProactiveScheduler implements ProactiveSchedulerControl {
  activeTasks: ProactiveTask[] = [MONITOR_TASK, TIMER_TASK];

  readonly createPerceptionMonitor = vi.fn(
    (
      _input: Parameters<
        ProactiveSchedulerControl['createPerceptionMonitor']
      >[0],
    ): ProactiveTask => MONITOR_TASK,
  );
  readonly createLiveNarration = vi.fn(
    (
      _input: Parameters<ProactiveSchedulerControl['createLiveNarration']>[0],
    ): ProactiveTask => NARRATION_TASK,
  );
  readonly createTimer = vi.fn(
    (
      _input: Parameters<ProactiveSchedulerControl['createTimer']>[0],
    ): ProactiveTask => TIMER_TASK,
  );
  readonly updateTask = vi.fn(
    (
      _input: Parameters<ProactiveSchedulerControl['updateTask']>[0],
    ): ProactiveTask => UPDATED_TASK,
  );
  readonly cancelTasks = vi.fn(
    (
      _selector: Parameters<ProactiveSchedulerControl['cancelTasks']>[0],
    ): ProactiveTask[] => [CANCELLED_TASK],
  );
  readonly cancelTaskById = vi.fn(
    (_taskId: string): ProactiveTask | undefined => CANCELLED_TASK,
  );
  readonly listTasks = vi.fn((): ProactiveTask[] => this.activeTasks);
  readonly feedAudio = vi.fn((_pcm16: Uint8Array): void => {});
  readonly feedImage = vi.fn((_jpegBase64: string): void => {});
  readonly resetVisualSource = vi.fn((): void => {});
  readonly announcementStarted = vi.fn(
    (_delivery: ProactiveDelivery): void => {},
  );
  readonly deferDelivery = vi.fn(
    (_delivery: ProactiveDelivery): boolean => true,
  );
  readonly acknowledgeDelivery = vi.fn(
    (_delivery: ProactiveDelivery): void => {},
  );
  readonly failDelivery = vi.fn(
    (_delivery: ProactiveDelivery, _error: string): void => {},
  );
  readonly dispose = vi.fn((): void => {});
}

// 【補足】LiveSession の createProactiveScheduler オプションに渡すファクトリと、
// そこへ渡された ProactiveSchedulerOptions（コールバック群）を後から取り出す options() をまとめて返す。
// テストは options().deliver(...) などを直接呼んで「スケジューラが通知を発火した」状況を作れる。
function createProactiveHarness(): {
  scheduler: FakeProactiveScheduler;
  createScheduler: ReturnType<typeof vi.fn>;
  options: () => ProactiveSchedulerOptions;
} {
  const scheduler = new FakeProactiveScheduler();
  let schedulerOptions: ProactiveSchedulerOptions | undefined;
  const createScheduler = vi.fn(
    (options: ProactiveSchedulerOptions): ProactiveSchedulerControl => {
      schedulerOptions = options;
      return scheduler;
    },
  );
  return {
    scheduler,
    createScheduler,
    options: () => {
      if (!schedulerOptions) throw new Error('scheduler was not created');
      return schedulerOptions;
    },
  };
}

// -- rig ---------------------------------------------------------------------
// （リグ: テスト対象とテストダブルを組み立てた実験台）

let tempDir: string;
let pngPath: string;

beforeAll(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'qwen-live-session-test-'));
  pngPath = join(tempDir, 'shot.png');
  // A real (if tiny) PNG signature so image blocks carry non-empty bytes.
  // ごく小さいが本物の PNG シグネチャを書き込み、画像ブロックが空でないバイト列を持つようにする。
  // 【補足】screenshotPath としてこのファイルを渡し、LiveSession が読み込んでバックエンドへ
  // 画像ブロックとして添付する経路を検証するため。
  await writeFile(
    pngPath,
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]),
  );
});

afterAll(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

// 【補足】startSession() が返すリグ。callbacks は LiveSession が openRealtime に渡した
// Realtime 用コールバック（onFunctionCall など）で、テストはこれを直接呼んでモデル側の動きを再現する。
// currentCallbacks() は再接続（start の再呼び出し）後に差し替わった最新のコールバックを取るためのもの。
interface Rig {
  session: LiveSession;
  adaptor: FakeAdaptor;
  host: ReturnType<typeof createFakeHost>;
  realtime: FakeRealtime;
  log: { write: ReturnType<typeof vi.fn>; close: () => Promise<void> };
  config: QwenRealtimeConfig;
  callbacks: QwenRealtimeCallbacks;
  currentCallbacks: () => QwenRealtimeCallbacks;
}

// 【補足】LiveSession を組み立てて通話を開始（start）するテスト共通ヘルパー。
// 1. adaptorArg が配列なら [既定バックエンド, 2 つ目のバックエンド] として BackendRegistry に登録する。
// 2. 偽 Host・偽 Realtime を作り、openRealtime を「渡された config/callbacks を記録して偽 Realtime を返す」
//    関数に差し替える（本物の WebSocket 接続は行わない）。
// 3. session.start({ epoch: 1, callId: 'call-1', mode: 'new' }) で通話を開始する。
// 4. openRealtime が呼ばれていなければ（= 接続処理に到達していなければ）例外にする。
// `...(cond ? { key: v } : {})` は「条件付きでプロパティを足す」TypeScript/JS の定番イディオム。
async function startSession(
  adaptorArg?: FakeAdaptor | FakeAdaptor[],
  options: StartSessionOptions = {},
): Promise<Rig & { secondary?: FakeAdaptor }> {
  const adaptor: FakeAdaptor =
    adaptorArg === undefined
      ? new FakeAdaptor()
      : Array.isArray(adaptorArg)
        ? (adaptorArg[0] as FakeAdaptor)
        : adaptorArg;
  const secondary: FakeAdaptor | undefined = Array.isArray(adaptorArg)
    ? adaptorArg[1]
    : undefined;
  const host = createFakeHost(
    options.capture ?? {
      source: 'screen',
      image: TEST_JPEG,
      width: 1280,
      height: 720,
      appName: 'Safari',
      windowTitle: 'Docs',
      accessibilityText: 'visible text',
      screenshotPath: pngPath,
    },
  );
  const realtime = createFakeRealtime();
  let config: QwenRealtimeConfig | undefined;
  let callbacks: QwenRealtimeCallbacks = {};
  const openRealtime: typeof openQwenRealtimeSession = (cfg, cbs = {}) => {
    config = cfg;
    callbacks = cbs;
    return Promise.resolve(realtime as unknown as QwenRealtimeSession);
  };
  const log = { write: vi.fn(), close: async () => {} };
  const session = new LiveSession({
    host,
    registry: new BackendRegistry(
      secondary
        ? [
            { adaptor, isDefault: true },
            { adaptor: secondary, isDefault: false },
          ]
        : [{ adaptor, isDefault: true }],
    ),
    realtime: {
      endpoint: 'https://dashscope.example.com',
      model: 'qwen-omni-turbo-realtime',
      voice: 'Cherry',
    },
    log: log as unknown as SessionLog,
    ...(options.logger ? { logger: options.logger } : {}),
    openRealtime,
    ...(options.proactive ? { proactive: options.proactive } : {}),
    ...(options.memory ? { memory: options.memory } : {}),
    ...(options.onSubagentsChanged
      ? { onSubagentsChanged: options.onSubagentsChanged }
      : {}),
    ...(options.createProactiveScheduler
      ? { createProactiveScheduler: options.createProactiveScheduler }
      : {}),
  });
  await session.start({
    epoch: 1,
    callId: 'call-1',
    mode: 'new',
    visualInput: options.visualInput ?? DEFAULT_VISUAL_INPUT,
  });
  if (!config) throw new Error('openRealtime was not called');
  return {
    session,
    adaptor,
    ...(secondary ? { secondary } : {}),
    host,
    realtime,
    log,
    config,
    callbacks,
    currentCallbacks: () => callbacks,
  };
}

// 【補足】ツール呼び出し ID（fc_1, fc_2, ...）を一意にするための通し番号。
let callSeq = 0;

// 【補足】Realtime モデルがツール（関数）を呼び出した状況を再現する。引数は JSON 文字列化して渡す
// （本物の Realtime API も arguments を JSON 文字列で送ってくるため）。
// activeTranscript はそのツール呼び出し時点の会話文字起こし（handoff で文脈として使われる）。
function callTool(
  callbacks: QwenRealtimeCallbacks,
  name: string,
  args: Record<string, unknown>,
  activeTranscript: readonly RealtimeTranscriptEntry[] = [],
): void {
  callToolForResponse(
    callbacks,
    `resp_${callSeq}`,
    name,
    args,
    activeTranscript,
  );
}

function callToolForResponse(
  callbacks: QwenRealtimeCallbacks,
  responseId: string,
  name: string,
  args: Record<string, unknown>,
  activeTranscript: readonly RealtimeTranscriptEntry[] = [],
): void {
  callSeq += 1;
  callbacks.onFunctionCall?.({
    callEpoch: 1,
    responseId,
    callId: `fc_${callSeq}`,
    name,
    arguments: JSON.stringify(args),
    activeTranscript,
  });
}

// 【補足】これまでに submitFunctionOutput で返したツール結果（レシート）を JSON パースして配列で返す。
function receipts(realtime: FakeRealtime): Array<Record<string, unknown>> {
  return realtime.submitFunctionOutput.mock.calls.map(
    ([, output]) => JSON.parse(output) as Record<string, unknown>,
  );
}

// 【補足】ツール処理は非同期なので、レシートが count 件そろうまで vi.waitFor で待ってから返す。
// vi.waitFor はコールバックが例外を投げなくなるまで短い間隔で再試行する（タイムアウトあり）。
async function awaitReceipts(
  realtime: FakeRealtime,
  count: number,
): Promise<Array<Record<string, unknown>>> {
  await vi.waitFor(() => {
    expect(realtime.submitFunctionOutput).toHaveBeenCalledTimes(count);
  });
  return receipts(realtime);
}

// -- tests --------------------------------------------------------------------
// （テスト本体）

// 【補足】subagent（バックエンドに委譲した作業＝タスク）を、音声通話とは独立に一覧・停止・権限応答する
// API（session.handleSubagentsRequest / getSubagentsSnapshot）の検証。通話を切った後（stop 後）も
// UI から操作できる必要があるため、「通話なし」の状態で動くことを重点的に確かめる。
describe('standalone subagent controls', () => {
  // 【補足】どのタスクにも紐付かない（jobRef なし）権限要求が、通話終了後でも
  // スナップショット・変更通知（onSubagentsChanged）・一覧ページの 3 か所で件数として見えること、
  // そして deny で解決すると 0 に戻り、音声（speakToUser）では読み上げないことを確認する。
  it('signals unassigned approvals in the summary, getter and page even without a task or call', async () => {
    const updates: SubagentsSnapshot[] = [];
    const { session, adaptor, callbacks, realtime } = await startSession(
      undefined,
      { onSubagentsChanged: (snapshot) => updates.push(snapshot) },
    );
    try {
      callTool(callbacks, 'session_create', {});
      await awaitReceipts(realtime, 1);
      await session.stop({ epoch: 1, callId: 'call-1' });
      adaptor.queue('s1').push({
        type: 'permission_request',
        requestId: 'unassigned',
        title: 'Real waiting operation',
        options: PERMISSION_OPTIONS,
      });
      await vi.waitFor(() =>
        expect(session.getSubagentsSnapshot()).toMatchObject({
          counts: { needsAttention: 0 },
          tasks: [],
          pendingUnassignedPermissions: 1,
        }),
      );
      await vi.waitFor(() =>
        expect(updates.at(-1)?.pendingUnassignedPermissions).toBe(1),
      );
      expect(
        await session.handleSubagentsRequest({ action: 'list' }),
      ).toMatchObject({
        type: 'page',
        page: { snapshot: { pendingUnassignedPermissions: 1 } },
      });
      expect(
        await session.handleSubagentsRequest({
          action: 'permission',
          requestHandle: 'req_1',
          decision: 'deny',
        }),
      ).toMatchObject({ outcome: 'denied' });
      expect(session.getSubagentsSnapshot().pendingUnassignedPermissions).toBe(
        0,
      );
      await vi.waitFor(() =>
        expect(updates.at(-1)?.pendingUnassignedPermissions).toBe(0),
      );
      expect(realtime.speakToUser).not.toHaveBeenCalled();
    } finally {
      session.dispose();
    }
  });

  // 【補足】完了済みタスクの詳細は件数上限（ここでは 33 件作って最初の 1 件を押し出す）で破棄される。
  // しかし、そのタスクに属する未解決の権限要求は破棄してはならない（本当にバックエンドが待っているため）。
  // 詳細が消えた後は「未割り当て（unassigned）」として一覧に残り、deny でバックエンドへ届くことを確認する。
  it('keeps a real pending permission visible after its terminal task detail is evicted', async () => {
    const { session, adaptor, callbacks, realtime } = await startSession();
    try {
      for (let index = 0; index < 33; index += 1) {
        const jobRef = `terminal-${index}`;
        adaptor.promptReceipt = { status: 'accepted', jobRef };
        callTool(callbacks, 'handoff', { task: `Terminal task ${index}` });
        await awaitReceipts(realtime, index + 1);
        if (index === 0)
          adaptor.queue('s1').push({
            type: 'permission_request',
            jobRef,
            requestId: 'still-pending',
            title: 'Unresolved file operation',
            options: PERMISSION_OPTIONS,
          });
        adaptor
          .queue('s1')
          .push({ type: 'turn_complete', jobRef, summary: 'Finished' });
        await vi.waitFor(() =>
          expect(session.getSubagentsSnapshot().counts.completed).toBe(
            index + 1,
          ),
        );
      }
      const result = await session.handleSubagentsRequest({
        action: 'list',
        selectedId: 'harness:job_1',
      });
      expect(result.type).toBe('page');
      if (result.type !== 'page') throw new Error('No page');
      expect(result.page.selected).toBeUndefined();
      expect(result.page.unassignedPermissions).toMatchObject([
        {
          requestHandle: 'req_1',
          backend: 'fake',
          sessionId: 'session_1',
          title: 'Unresolved file operation',
        },
      ]);
      expect(
        await session.handleSubagentsRequest({
          action: 'permission',
          requestHandle: 'req_1',
          decision: 'deny',
        }),
      ).toMatchObject({ outcome: 'denied' });
      expect(adaptor.respondPermission).toHaveBeenCalledExactlyOnceWith(
        { id: 's1', adaptor: 'fake' },
        'still-pending',
        'deny',
      );
    } finally {
      session.dispose();
    }
  });

  // 【補足】2 点を確認する:
  // 1. turn_error（ファイルシステムのアクセス拒否）は権限要求ではないので、承認項目を勝手に作らない。
  // 2. タイトルが長すぎて切り詰められた（titleTruncated）権限要求は、内容をユーザーが確認できないため
  //    allow を選択肢に出さず、allow 要求は permission_unavailable で拒否する（安全側に倒す）。deny は可能。
  it('does not invent approvals for filesystem failures or allow an incomplete request', async () => {
    const { session, adaptor, callbacks, realtime } = await startSession();
    try {
      callTool(callbacks, 'handoff', { task: 'Write a file' });
      await awaitReceipts(realtime, 1);
      await session.stop({ epoch: 1, callId: 'call-1' });
      adaptor.queue('s1').push({
        type: 'turn_error',
        jobRef: 'p1',
        error: 'Filesystem denied access',
      });
      await vi.waitFor(() =>
        expect(session.getSubagentsSnapshot().tasks[0]?.status).toBe('failed'),
      );
      expect(
        await session.handleSubagentsRequest({
          action: 'list',
          selectedId: 'harness:job_1',
        }),
      ).toMatchObject({
        type: 'page',
        page: { selected: { permissions: [] }, unassignedPermissions: [] },
      });
      adaptor.queue('s1').push({
        type: 'permission_request',
        requestId: 'long',
        title: 'command '.repeat(600),
        options: PERMISSION_OPTIONS,
      });
      await vi.waitFor(async () =>
        expect(
          await session.handleSubagentsRequest({ action: 'list' }),
        ).toMatchObject({
          type: 'page',
          page: {
            unassignedPermissions: [
              {
                requestHandle: 'req_1',
                backend: 'fake',
                sessionId: 'session_1',
                titleTruncated: true,
                choices: [{ decision: 'deny' }],
              },
            ],
          },
        }),
      );
      expect(
        await session.handleSubagentsRequest({
          action: 'permission',
          requestHandle: 'req_1',
          decision: 'allow',
        }),
      ).toMatchObject({ type: 'error', code: 'permission_unavailable' });
      expect(adaptor.respondPermission).not.toHaveBeenCalled();
      expect(
        await session.handleSubagentsRequest({
          action: 'permission',
          requestHandle: 'req_1',
          decision: 'deny',
        }),
      ).toMatchObject({ outcome: 'denied' });
    } finally {
      session.dispose();
    }
  });

  // 【補足】タスク停止の正確さを確認する:
  // - 同じ停止要求を同時に 2 回送っても cancelJob は 1 回だけ（二重キャンセル防止）。
  // - 停止を「要求した」段階では cancelled にせず stopping と表示し、バックエンドの終了通知で初めて cancelled にする。
  // - 停止要求と確定の 2 つの SUBAGENT_CONTROL 文脈がモデルへ送られる。
  // - 終了済み ID は already_ended、存在しない ID は not_found、セッション全体の cancel は呼ばない。
  it('stops an exact job once, preserves requested versus terminal state, and rejects stale IDs', async () => {
    const { session, adaptor, callbacks, realtime } = await startSession();
    try {
      callTool(callbacks, 'handoff', { task: 'First task' });
      await awaitReceipts(realtime, 1);
      const list = await session.handleSubagentsRequest({
        action: 'list',
        selectedId: 'harness:job_1',
      });
      expect(list).toMatchObject({
        type: 'page',
        page: {
          selected: { id: 'harness:job_1', canStop: true, permissions: [] },
        },
      });
      const request = { action: 'stop', taskId: 'harness:job_1' } as const;
      expect(
        await Promise.all([
          session.handleSubagentsRequest(request),
          session.handleSubagentsRequest(request),
        ]),
      ).toEqual([
        { type: 'outcome', outcome: 'stopping', taskId: request.taskId },
        { type: 'outcome', outcome: 'stopping', taskId: request.taskId },
      ]);
      expect(adaptor.cancelJob).toHaveBeenCalledTimes(1);
      expect(session.getSubagentsSnapshot().tasks[0]?.status).not.toBe(
        'cancelled',
      );
      expect(
        await session.handleSubagentsRequest({ action: 'list' }),
      ).toMatchObject({
        type: 'page',
        page: {
          snapshot: { tasks: [{ canStop: false, stopReason: 'stopping' }] },
        },
      });
      adaptor
        .queue('s1')
        .push({ type: 'turn_error', jobRef: 'p1', error: 'cancelled' });
      await vi.waitFor(() =>
        expect(session.getSubagentsSnapshot().tasks[0]?.status).toBe(
          'cancelled',
        ),
      );
      const texts = realtime.sendBackendContext.mock.calls.map(
        ([text]) => text,
      );
      expect(texts.filter((text) => text.includes('SUBAGENT_CONTROL'))).toEqual(
        [
          '[SUBAGENT_CONTROL harness:job_1] Stop requested. Awaiting backend terminal confirmation.',
          '[SUBAGENT_CONTROL harness:job_1] Backend confirmed cancellation.',
        ],
      );
      adaptor.promptReceipt = { status: 'accepted', jobRef: 'p2' };
      callTool(callbacks, 'handoff', { task: 'Replacement task' });
      await awaitReceipts(realtime, 2);
      expect(await session.handleSubagentsRequest(request)).toMatchObject({
        outcome: 'already_ended',
      });
      expect(
        await session.handleSubagentsRequest({
          action: 'stop',
          taskId: 'harness:missing',
        }),
      ).toMatchObject({ type: 'error', code: 'not_found' });
      callTool(callbacks, 'session_stop', {
        job: 'missing',
        session: 'session_1',
      });
      expect((await awaitReceipts(realtime, 3))[2]).toMatchObject({
        status: 'error',
      });
      expect(adaptor.cancelJob).toHaveBeenCalledTimes(1);
      expect(adaptor.cancel).not.toHaveBeenCalled();
    } finally {
      session.dispose();
    }
  });

  // 【補足】通話していない間に起きた停止操作の記録（SUBAGENT_CONTROL）は、次の通話で
  // モデルに伝えるため保持しておく。再開（resume）した通話で送信が失敗（sendBackendContext が false）
  // したら捨てずに次の再開でもう一度送り、送れたら以後は二度と送らないことを確認する。
  it('retains complete silent receipts across hangup and a refused resumed transport', async () => {
    const { session, adaptor, callbacks, realtime } = await startSession();
    try {
      callTool(callbacks, 'handoff', { task: 'Offline task' });
      await awaitReceipts(realtime, 1);
      await session.stop({ epoch: 1, callId: 'call-1' });
      await session.handleSubagentsRequest({
        action: 'stop',
        taskId: 'harness:job_1',
      });
      adaptor
        .queue('s1')
        .push({ type: 'turn_error', jobRef: 'p1', error: 'cancelled' });
      await vi.waitFor(() =>
        expect(session.getSubagentsSnapshot().tasks[0]?.status).toBe(
          'cancelled',
        ),
      );
      expect(realtime.sendBackendContext).not.toHaveBeenCalled();
      realtime.sendBackendContext.mockReturnValue(false);
      await session.start({
        epoch: 2,
        callId: 'call-2',
        mode: 'resume',
        visualInput: DEFAULT_VISUAL_INPUT,
      });
      expect(realtime.sendBackendContext).toHaveBeenCalled();
      expect(realtime.speakToUser).not.toHaveBeenCalled();
      await session.stop({ epoch: 2, callId: 'call-2' });
      realtime.sendBackendContext.mockClear().mockReturnValue(true);
      await session.start({
        epoch: 3,
        callId: 'call-3',
        mode: 'resume',
        visualInput: DEFAULT_VISUAL_INPUT,
      });
      expect(
        realtime.sendBackendContext.mock.calls.map(([text]) => text),
      ).toEqual([
        '[SUBAGENT_CONTROL harness:job_1] Stop requested. Awaiting backend terminal confirmation.',
        '[SUBAGENT_CONTROL harness:job_1] Backend confirmed cancellation.',
      ]);
      await session.stop({ epoch: 3, callId: 'call-3' });
      realtime.sendBackendContext.mockClear();
      await session.start({
        epoch: 4,
        callId: 'call-4',
        mode: 'resume',
        visualInput: DEFAULT_VISUAL_INPUT,
      });
      expect(realtime.sendBackendContext).not.toHaveBeenCalled();
    } finally {
      session.dispose();
    }
  });

  // 【補足】停止要求の処理中にバックエンドがタスクを完了させてしまう競合（race）を再現する。
  // cancelJob のモック内で turn_complete を流し込み、結果が「キャンセル成功」と偽らず
  // already_ended / completed になり、モデルにも「キャンセルは確認できなかった」と伝わることを確認する。
  it('reports completion racing a stop without claiming cancellation', async () => {
    const { session, adaptor, callbacks, realtime } = await startSession();
    try {
      callTool(callbacks, 'handoff', { task: 'Race task' });
      await awaitReceipts(realtime, 1);
      adaptor.cancelJob.mockImplementation(async () => {
        adaptor.queue('s1').push({
          type: 'turn_complete',
          jobRef: 'p1',
          summary: 'Actually completed',
        });
        await delay(10);
        return 'stopping';
      });
      expect(
        await session.handleSubagentsRequest({
          action: 'stop',
          taskId: 'harness:job_1',
        }),
      ).toMatchObject({ outcome: 'already_ended' });
      expect(session.getSubagentsSnapshot().tasks[0]?.status).toBe('completed');
      expect(
        realtime.sendBackendContext.mock.calls.map(([text]) => text),
      ).toEqual([
        '[SUBAGENT_CONTROL harness:job_1] Stop requested. Awaiting backend terminal confirmation.',
        '[SUBAGENT_CONTROL harness:job_1] Backend reported completion after the stop request; cancellation was not confirmed.',
      ]);
    } finally {
      session.dispose();
    }
  });

  // 【補足】バックエンドが提示した権限の選択肢（always 許可 / 一回だけ拒否）が、そのままの範囲（scope）で
  // UI に表示されること、タスク付きと未割り当ての要求が別枠になること、選択肢にない決定（allow）は
  // permission_unavailable になること、一度解決した要求は再回答できないことを確認する。
  it('keeps real permission choices exact and unassigned requests separate after hangup', async () => {
    const { session, adaptor, callbacks, realtime } = await startSession();
    try {
      callTool(callbacks, 'handoff', { task: 'Permission task' });
      await awaitReceipts(realtime, 1);
      await session.stop({ epoch: 1, callId: 'call-1' });
      const queue = adaptor.queue('s1');
      queue.push({
        type: 'permission_request',
        jobRef: 'p1',
        requestId: 'real',
        title: 'Write fixture',
        options: [
          { optionId: 'always', kind: 'proceed', escalation: 'always' },
          { optionId: 'deny', kind: 'reject', escalation: 'once' },
        ],
      });
      queue.push({
        type: 'permission_request',
        requestId: 'unassigned',
        title: 'Unassigned operation',
        options: [{ optionId: 'unknown', kind: 'other' }],
      });
      await vi.waitFor(async () =>
        expect(
          await session.handleSubagentsRequest({
            action: 'list',
            selectedId: 'harness:job_1',
          }),
        ).toMatchObject({
          type: 'page',
          page: {
            selected: {
              permissions: [
                {
                  requestHandle: 'req_1',
                  choices: [
                    { decision: 'allow', scope: 'always' },
                    { decision: 'deny', scope: 'once' },
                  ],
                },
              ],
            },
            unassignedPermissions: [{ requestHandle: 'req_2', choices: [] }],
          },
        }),
      );
      expect(
        await session.handleSubagentsRequest({
          action: 'permission',
          requestHandle: 'req_2',
          decision: 'allow',
        }),
      ).toMatchObject({ type: 'error', code: 'permission_unavailable' });
      expect(
        await session.handleSubagentsRequest({
          action: 'permission',
          requestHandle: 'req_1',
          decision: 'deny',
        }),
      ).toMatchObject({
        type: 'outcome',
        outcome: 'denied',
        requestHandle: 'req_1',
      });
      expect(adaptor.respondPermission).toHaveBeenCalledExactlyOnceWith(
        { id: 's1', adaptor: 'fake' },
        'real',
        'deny',
      );
      expect(
        await session.handleSubagentsRequest({
          action: 'permission',
          requestHandle: 'req_1',
          decision: 'allow',
        }),
      ).toMatchObject({ type: 'error', code: 'permission_unavailable' });
      expect(adaptor.respondPermission).toHaveBeenCalledTimes(1);
      expect(realtime.speakToUser).not.toHaveBeenCalled();
    } finally {
      session.dispose();
    }
  });

  // 【補足】Proactive タスク（ここではタイマー）は ID で停止する。同じタイトルで作り直した新タスクがあっても、
  // 古い ID への停止要求は already_ended を返し、新タスクを止めない（タイトルでの曖昧な照合をしない）ことを確認する。
  it('stops a Proactive ID without touching its same-title replacement', async () => {
    const { session, callbacks, realtime } = await startSession(undefined, {
      proactive: DEFAULT_PROACTIVE_CONFIG,
    });
    try {
      const input = {
        title: 'Timer',
        duration_sec: 600,
        reminder_text: 'Ready',
      };
      callTool(callbacks, CREATE_PROACTIVE_TIMER_TOOL_NAME, input);
      await vi.waitFor(() =>
        expect(realtime.submitFunctionOutput).toHaveBeenCalledTimes(1),
      );
      const original = session.getSubagentsSnapshot().tasks[0]!;
      expect(
        await session.handleSubagentsRequest({
          action: 'stop',
          taskId: original.id,
        }),
      ).toMatchObject({ outcome: 'stopped' });
      callTool(callbacks, CREATE_PROACTIVE_TIMER_TOOL_NAME, input);
      await vi.waitFor(() =>
        expect(realtime.submitFunctionOutput).toHaveBeenCalledTimes(2),
      );
      expect(
        await session.handleSubagentsRequest({
          action: 'stop',
          taskId: original.id,
        }),
      ).toMatchObject({ outcome: 'already_ended' });
      const replacement = session
        .getSubagentsSnapshot()
        .tasks.find((task) => task.id !== original.id);
      expect(replacement?.status).toBe('monitoring');
    } finally {
      session.dispose();
    }
  });
});

// 【補足】コードレビューで見つかった不具合を再現し、修正が維持されることを確認する回帰テスト群。
// テスト名の先頭の「R2-8」などはレビュー指摘の番号と思われる【推測】。
describe('runtime review reproductions', () => {
  // 【補足】R2-8 系テストの共通背景（「合流（join）」したタスクの紐付け）:
  // - handoff ツールはバックエンドへ prompt() を送る。バックエンドが既に作業中だと、新しい指示は
  //   実行中のターンに「合流（joinedActiveTurn: true）」することがあり、その場合レシート（PromptReceipt）に
  //   jobRef が無い／当てにならないことがある。
  // - 確実な手掛かりは joinedMessageId と、バックエンドイベント turn_joined（messageId → jobRef の対応）。
  // - prompt() の完了（レシート）とバックエンドイベントの到着順は保証されないため、
  //   「レシートの前（before）／後（after）」の両方で、正しいタスクに結果を紐付け、推測で誤った
  //   タスクに結び付けないことを検証する。多くのテストで prompt() を手動解決（finish）にして順序を制御する。
  // `let finish!: ...` の `!` は「後で必ず代入される」と型チェッカーに伝える明確な代入アサーション。
  // `it.each([...])` は同じテストを引数違いで繰り返す（JUnit の @ParameterizedTest に相当、%s に値が入る）。
  //
  // 【補足】レシートの jobRef（'unrelated-next-turn'）は prompt 完了時点で走っていた別ターンを指しており
  // 当てにならない。joinedMessageId と turn_joined の厳密な対応（'correct-turn'）の方を信じて完了を紐付け、
  // 停止要求で無関係なターンを cancelJob しないことを確認する。
  it('R2-8 trusts an exact message acknowledgement instead of a conflicting active-ref snapshot in the receipt', async () => {
    const { session, adaptor, callbacks, realtime, log } = await startSession();
    try {
      let finish!: (value: PromptReceipt) => void;
      adaptor.prompt.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      callTool(callbacks, 'handoff', { task: 'Joined task' });
      await vi.waitFor(() => expect(adaptor.prompt).toHaveBeenCalledOnce());
      adaptor.queue('s1').push({
        type: 'turn_joined',
        messageId: 'message',
        jobRef: 'correct-turn',
      });
      adaptor.queue('s1').push({
        type: 'turn_complete',
        jobRef: 'correct-turn',
        summary: 'Correct result',
      });
      adaptor
        .queue('s1')
        .push({ type: 'turn_started', jobRef: 'unrelated-next-turn' });
      await vi.waitFor(() =>
        expect(log.write).toHaveBeenCalledWith(
          'backend.event',
          expect.objectContaining({
            type: 'turn_started',
            jobRef: 'unrelated-next-turn',
          }),
        ),
      );
      finish({
        status: 'accepted',
        joinedActiveTurn: true,
        joinedMessageId: 'message',
        jobRef: 'unrelated-next-turn',
      });
      await awaitReceipts(realtime, 1);
      expect(session.getSubagentsSnapshot().counts.completed).toBe(1);
      expect(session.getSubagentsSnapshot().tasks[0]).toMatchObject({
        status: 'completed',
        output: 'Correct result',
      });
      callTool(callbacks, 'session_stop', { job: 'job_1' });
      await awaitReceipts(realtime, 2);
      expect(adaptor.cancelJob).not.toHaveBeenCalled();
    } finally {
      session.dispose();
    }
  });

  // 【補足】turn_joined イベントが来ないまま、メッセージ ID がそのまま新しいターンの jobRef に
  // 昇格（promoted）するケース。レシートの前後どちらでイベントが届いても、joinedMessageId と同じ
  // jobRef のターンの結果をこのタスクに紐付けることを確認する。
  it.each(['before', 'after'] as const)(
    'R2-8 follows the exact message ID when an undrained join is promoted %s its receipt',
    async (timing) => {
      const { session, adaptor, callbacks, realtime, log } =
        await startSession();
      try {
        let finish!: (value: PromptReceipt) => void;
        adaptor.prompt.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finish = resolve;
            }),
        );
        callTool(callbacks, 'handoff', { task: 'Promoted task' });
        await vi.waitFor(() => expect(adaptor.prompt).toHaveBeenCalledOnce());
        const events = () => {
          adaptor
            .queue('s1')
            .push({ type: 'turn_started', jobRef: 'promoted-message' });
          adaptor.queue('s1').push({
            type: 'turn_complete',
            jobRef: 'promoted-message',
            summary: 'Promoted result',
          });
        };
        if (timing === 'before') {
          events();
          await vi.waitFor(() =>
            expect(log.write).toHaveBeenCalledWith(
              'backend.event',
              expect.objectContaining({ type: 'turn_complete' }),
            ),
          );
        }
        finish({
          status: 'accepted',
          joinedActiveTurn: true,
          joinedMessageId: 'promoted-message',
        });
        await awaitReceipts(realtime, 1);
        if (timing === 'after') events();
        await vi.waitFor(() =>
          expect(session.getSubagentsSnapshot().counts.completed).toBe(1),
        );
        expect(session.getSubagentsSnapshot().tasks[0]).toMatchObject({
          status: 'completed',
          output: 'Promoted result',
        });
      } finally {
        session.dispose();
      }
    },
  );

  // 【補足】追加指示（2 回目の handoff）は job_2 としてモデルに返されたが、後から届いた turn_joined で
  // 実は既存タスク job_1（jobRef p1）への合流だったと判明するケース。タスクは 1 件に統合しつつ、
  // モデルに約束済みのハンドル job_2 は使えるまま（job_2 の停止で p1 が止まる）であることを確認する。
  it('R2-8 preserves a promised joined handle after its late acknowledgement aliases an existing task', async () => {
    const { session, adaptor, callbacks, realtime } = await startSession();
    try {
      callTool(callbacks, 'handoff', { task: 'Original task' });
      await awaitReceipts(realtime, 1);
      adaptor.promptReceipt = {
        status: 'accepted',
        joinedActiveTurn: true,
        joinedMessageId: 'late-known-join',
      };
      callTool(callbacks, 'handoff', { task: 'Additional instruction' });
      const receipts = await awaitReceipts(realtime, 2);
      expect(receipts[1]).toMatchObject({ job: 'job_2' });
      adaptor.queue('s1').push({
        type: 'turn_joined',
        messageId: 'late-known-join',
        jobRef: 'p1',
      });
      await vi.waitFor(() =>
        expect(session.getSubagentsSnapshot().tasks).toHaveLength(1),
      );
      expect(session.getSubagentsSnapshot().tasks[0]).toMatchObject({
        id: 'harness:job_1',
        request: 'Original task',
        status: 'running',
      });
      callTool(callbacks, 'session_stop', { job: 'job_2' });
      await awaitReceipts(realtime, 3);
      expect(adaptor.cancelJob).toHaveBeenCalledWith(
        { id: 's1', adaptor: 'fake' },
        'p1',
      );
      adaptor
        .queue('s1')
        .push({ type: 'turn_error', jobRef: 'p1', error: 'cancelled' });
      await vi.waitFor(() =>
        expect(session.getSubagentsSnapshot().counts.cancelled).toBe(1),
      );
      expect(session.getSubagentsSnapshot().counts.completed).toBe(0);
      expect(session.getSubagentsSnapshot().tasks).toHaveLength(1);
    } finally {
      session.dispose();
    }
  });

  // 【補足】同じ joinedMessageId のレシートが 2 回返った（再送など）場合、2 つ目も job_1 を再利用し、
  // タスクを重複作成しない／最初のハンドルを宙に浮かせない（orphan にしない）ことを確認する。
  it('R2-8 reuses duplicate message acknowledgements without orphaning the first promised handle', async () => {
    const { session, adaptor, callbacks, realtime } = await startSession();
    try {
      adaptor.promptReceipt = {
        status: 'accepted',
        joinedActiveTurn: true,
        joinedMessageId: 'same-join',
      };
      callTool(callbacks, 'handoff', { task: 'First instruction' });
      await awaitReceipts(realtime, 1);
      callTool(callbacks, 'handoff', { task: 'Retry same instruction' });
      const receipts = await awaitReceipts(realtime, 2);
      expect(receipts[0]).toMatchObject({ job: 'job_1' });
      expect(receipts[1]).toMatchObject({ job: 'job_1' });
      adaptor.queue('s1').push({
        type: 'turn_joined',
        messageId: 'same-join',
        jobRef: 'external',
      });
      adaptor
        .queue('s1')
        .push({ type: 'turn_complete', jobRef: 'external', summary: 'Result' });
      await vi.waitFor(() =>
        expect(session.getSubagentsSnapshot().counts.completed).toBe(1),
      );
      expect(session.getSubagentsSnapshot().tasks).toHaveLength(1);
    } finally {
      session.dispose();
    }
  });

  // 【補足】同じセッションに 2 つの handoff を並行送信し、レシートを逆順（2 つ目→1 つ目）で返す。
  // それぞれの messageId → jobRef の対応に従い、結果が取り違えられずに正しいタスクへ入ることを確認する。
  it.each(['before', 'after'] as const)(
    'R2-8 isolates concurrent message identities when exact signals arrive %s their receipts',
    async (timing) => {
      const { session, adaptor, callbacks, realtime, log } =
        await startSession();
      try {
        callTool(callbacks, 'session_create', {});
        await awaitReceipts(realtime, 1);
        const finish: Array<(value: PromptReceipt) => void> = [];
        adaptor.prompt.mockImplementation(
          () => new Promise<PromptReceipt>((resolve) => finish.push(resolve)),
        );
        for (const task of ['First task', 'Second task'])
          callTool(callbacks, 'handoff', { session: 'session_1', task });
        await vi.waitFor(() => expect(finish).toHaveLength(2));
        const signals = () => {
          for (const suffix of ['one', 'two']) {
            adaptor.queue('s1').push({
              type: 'turn_joined',
              messageId: `message-${suffix}`,
              jobRef: `ref-${suffix}`,
            });
            adaptor.queue('s1').push({
              type: 'turn_complete',
              jobRef: `ref-${suffix}`,
              summary: `Result ${suffix}`,
            });
          }
        };
        if (timing === 'before') {
          signals();
          await vi.waitFor(() =>
            expect(log.write).toHaveBeenCalledWith(
              'backend.event',
              expect.objectContaining({
                type: 'turn_complete',
                jobRef: 'ref-two',
              }),
            ),
          );
        }
        finish[1]!({
          status: 'accepted',
          joinedActiveTurn: true,
          joinedMessageId: 'message-two',
        });
        finish[0]!({
          status: 'accepted',
          joinedActiveTurn: true,
          joinedMessageId: 'message-one',
        });
        await awaitReceipts(realtime, 3);
        if (timing === 'after') signals();
        await vi.waitFor(() =>
          expect(session.getSubagentsSnapshot().counts.completed).toBe(2),
        );
        expect(
          session
            .getSubagentsSnapshot()
            .tasks.map((task) => [task.request, task.output]),
        ).toEqual(
          expect.arrayContaining([
            ['First task', 'Result one'],
            ['Second task', 'Result two'],
          ]),
        );
      } finally {
        session.dispose();
      }
    },
  );

  // 【補足】1 つの messageId に対して 2 つの異なる jobRef が報告される（矛盾した）ケース。
  // - before: レシート時点で既に矛盾が分かっているので、どちらにも紐付けない（完了 0 件のまま）。
  // - after: レシート時点では最初の対応（expected-ref）で確定済みなので、後から来た矛盾は無視し、
  //   expected-ref の完了だけを受け入れる。
  it.each(['before', 'after'] as const)(
    'R2-8 rejects conflicting refs for one exact message %s the receipt',
    async (timing) => {
      const { session, adaptor, callbacks, realtime, log } =
        await startSession();
      try {
        let finish!: (receipt: PromptReceipt) => void;
        adaptor.prompt.mockImplementationOnce(
          () =>
            new Promise<PromptReceipt>((resolve) => {
              finish = resolve;
            }),
        );
        callTool(callbacks, 'handoff', { task: 'Join one task' });
        await vi.waitFor(() => expect(adaptor.prompt).toHaveBeenCalledOnce());
        const signals = () => {
          for (const jobRef of ['expected-ref', 'conflicting-ref'])
            adaptor
              .queue('s1')
              .push({ type: 'turn_joined', messageId: 'message', jobRef });
        };
        if (timing === 'before') {
          signals();
          await vi.waitFor(() =>
            expect(log.write).toHaveBeenCalledWith(
              'backend.event',
              expect.objectContaining({
                type: 'turn_joined',
                jobRef: 'conflicting-ref',
              }),
            ),
          );
        }
        finish({
          status: 'accepted',
          joinedActiveTurn: true,
          joinedMessageId: 'message',
        });
        await awaitReceipts(realtime, 1);
        if (timing === 'after') signals();
        adaptor.queue('s1').push({
          type: 'turn_complete',
          jobRef: 'conflicting-ref',
          summary: 'Wrong task',
        });
        await vi.waitFor(() =>
          expect(log.write).toHaveBeenCalledWith(
            'backend.event',
            expect.objectContaining({
              type: 'turn_complete',
              jobRef: 'conflicting-ref',
            }),
          ),
        );
        expect(session.getSubagentsSnapshot().counts.completed).toBe(0);
        adaptor.queue('s1').push({
          type: 'turn_complete',
          jobRef: 'expected-ref',
          summary: 'Expected task',
        });
        await vi.waitFor(() =>
          expect(log.write).toHaveBeenCalledWith(
            'backend.event',
            expect.objectContaining({
              type: 'turn_complete',
              jobRef: 'expected-ref',
            }),
          ),
        );
        expect(session.getSubagentsSnapshot().counts.completed).toBe(
          timing === 'after' ? 1 : 0,
        );
        expect(session.getSubagentsSnapshot().tasks[0]?.output).toBe(
          timing === 'after' ? 'Expected task' : '',
        );
      } finally {
        session.dispose();
      }
    },
  );

  // 【補足】レシート返却後に届いた外部ターンの開始・完了イベントを、このタスクのものとみなすのは
  // 自分の messageId と一致する turn_joined があった場合（matching）だけ。turn_joined なし（missing）や
  // 別メッセージ（foreign）の場合はタスクを starting のまま残す。いずれの場合も完了内容自体は
  // [COMPLETE ...] としてモデルに伝える（情報は失わない）。
  it.each(['matching', 'missing', 'foreign'] as const)(
    'R2-8 attributes late lifecycle events only with a %s message acknowledgement',
    async (signal) => {
      const { session, adaptor, callbacks, realtime } = await startSession();
      try {
        adaptor.promptReceipt = {
          status: 'accepted',
          joinedActiveTurn: true,
          joinedMessageId: 'our-message',
        };
        callTool(callbacks, 'handoff', { task: 'Join external work' });
        await awaitReceipts(realtime, 1);
        if (signal !== 'missing')
          adaptor.queue('s1').push({
            type: 'turn_joined',
            messageId:
              signal === 'matching' ? 'our-message' : 'foreign-message',
            jobRef: 'late-external-turn',
          });
        adaptor.queue('s1').push({
          type: 'turn_started',
          jobRef: 'late-external-turn',
        });
        adaptor.queue('s1').push({
          type: 'turn_complete',
          jobRef: 'late-external-turn',
          summary: 'Late external result',
        });
        await vi.waitFor(() =>
          expect(realtime.sendBackendContext).toHaveBeenCalledWith(
            expect.stringMatching(
              /^\[COMPLETE (job_1|session_1)\] Late external result$/,
            ),
          ),
        );
        expect(session.getSubagentsSnapshot().counts.completed).toBe(
          signal === 'matching' ? 1 : 0,
        );
        expect(session.getSubagentsSnapshot().tasks[0]).toMatchObject({
          status: signal === 'matching' ? 'completed' : 'starting',
          output: signal === 'matching' ? 'Late external result' : '',
        });
      } finally {
        session.dispose();
      }
    },
  );

  // 【補足】追加指示が既知のターン p1（job_1）に合流し、そのターンがレシート到着前に完了してしまうケース。
  // jobRef の無いレシートでも joinedMessageId 経由で job_1 を再利用し、タスクを増やさないことを確認する。
  it('R2-8 reuses a known joined turn even when it completes before the ref-less receipt', async () => {
    const { session, adaptor, callbacks, realtime, log } = await startSession();
    try {
      callTool(callbacks, 'handoff', { task: 'Original task' });
      await awaitReceipts(realtime, 1);
      let finish!: (value: PromptReceipt) => void;
      adaptor.prompt.mockImplementationOnce(
        () =>
          new Promise<PromptReceipt>((resolve) => {
            finish = resolve;
          }),
      );
      callTool(callbacks, 'handoff', {
        session: 'session_1',
        task: 'Additional instruction',
      });
      await vi.waitFor(() => expect(adaptor.prompt).toHaveBeenCalledTimes(2));
      adaptor.queue('s1').push({
        type: 'turn_joined',
        messageId: 'known-join',
        jobRef: 'p1',
      });
      adaptor.queue('s1').push({
        type: 'turn_complete',
        jobRef: 'p1',
        summary: 'Original result',
      });
      await vi.waitFor(() =>
        expect(log.write).toHaveBeenCalledWith(
          'backend.event',
          expect.objectContaining({ type: 'turn_complete' }),
        ),
      );
      finish({
        status: 'accepted',
        joinedActiveTurn: true,
        joinedMessageId: 'known-join',
      });
      const receipts = await awaitReceipts(realtime, 2);
      expect(receipts[1]).toMatchObject({ job: 'job_1' });
      const snapshot = session.getSubagentsSnapshot();
      expect(snapshot.counts.completed).toBe(1);
      expect(snapshot.tasks).toHaveLength(1);
      expect(snapshot.tasks[0]).toMatchObject({
        request: 'Original task',
        status: 'completed',
        output: 'Original result',
      });
    } finally {
      session.dispose();
    }
  });

  // 【補足】messageId も jobRef も無い「合流した」レシートの場合、直前に観測した複数のターン
  // （earlier / later）のどれかを推測で選ばず、タスクを starting のまま残すことを確認する。
  it('R2-8 does not guess a joined receipt identity from multiple observed refs', async () => {
    const { session, adaptor, callbacks, realtime, log } = await startSession();
    try {
      let finish!: (value: PromptReceipt) => void;
      adaptor.prompt.mockImplementationOnce(
        () =>
          new Promise<PromptReceipt>((resolve) => {
            finish = resolve;
          }),
      );
      callTool(callbacks, 'handoff', { task: 'Uncertain joined task' });
      await vi.waitFor(() => expect(adaptor.prompt).toHaveBeenCalledOnce());
      for (const jobRef of ['earlier', 'later'])
        adaptor.queue('s1').push({
          type: 'turn_complete',
          jobRef,
          summary: `Result ${jobRef}`,
        });
      await vi.waitFor(() =>
        expect(log.write).toHaveBeenCalledWith(
          'backend.event',
          expect.objectContaining({ jobRef: 'later' }),
        ),
      );
      finish({ status: 'accepted', joinedActiveTurn: true });
      await awaitReceipts(realtime, 1);
      expect(session.getSubagentsSnapshot().counts.completed).toBe(0);
      expect(session.getSubagentsSnapshot().tasks[0]).toMatchObject({
        status: 'starting',
        output: '',
      });
    } finally {
      session.dispose();
    }
  });

  // 【補足】再接続時などにバックエンドが過去の turn_complete を再送（replay）することがある。
  // 別の合流送信の最中にその再送を見ても、既に完了済みの job_1 を再利用せず新しい job_2 を作ることを確認する。
  it('R2-8 does not reuse an already completed job from a replay during another joined submission', async () => {
    const { session, adaptor, callbacks, realtime, log } = await startSession();
    try {
      callTool(callbacks, 'handoff', { task: 'Completed earlier' });
      await awaitReceipts(realtime, 1);
      adaptor.queue('s1').push({
        type: 'turn_complete',
        jobRef: 'p1',
        summary: 'Earlier result',
      });
      await vi.waitFor(() =>
        expect(session.getSubagentsSnapshot().counts.completed).toBe(1),
      );
      let finish!: (value: PromptReceipt) => void;
      adaptor.prompt.mockImplementationOnce(
        () =>
          new Promise<PromptReceipt>((resolve) => {
            finish = resolve;
          }),
      );
      log.write.mockClear();
      callTool(callbacks, 'handoff', { task: 'Join a different task' });
      await vi.waitFor(() => expect(adaptor.prompt).toHaveBeenCalledTimes(2));
      adaptor.queue('s1').push({
        type: 'turn_complete',
        jobRef: 'p1',
        summary: 'Earlier result',
      });
      await vi.waitFor(() =>
        expect(log.write).toHaveBeenCalledWith(
          'backend.event',
          expect.objectContaining({ type: 'turn_complete' }),
        ),
      );
      finish({ status: 'accepted', joinedActiveTurn: true });
      const receipts = await awaitReceipts(realtime, 2);
      expect(receipts[1]).toMatchObject({ job: 'job_2' });
      expect(session.getSubagentsSnapshot().counts.completed).toBe(1);
      expect(session.getSubagentsSnapshot().tasks).toHaveLength(2);
      expect(session.getSubagentsSnapshot().tasks[0]).toMatchObject({
        request: 'Join a different task',
        status: 'starting',
        output: '',
      });
    } finally {
      session.dispose();
    }
  });

  // 【補足】2 つの送信が重なっている間に観測した外部ターンが 1 つだけでも、1 つ目が別 jobRef で
  // 確定した後に「残り 1 つだから 2 つ目のものだろう」と採用（adopt）しないことを確認する。
  it('R2-8 does not adopt a sole observed ref after overlapping submissions settle', async () => {
    const { session, adaptor, callbacks, realtime, log } = await startSession();
    try {
      callTool(callbacks, 'session_create', {});
      await awaitReceipts(realtime, 1);
      const finish: Array<(value: PromptReceipt) => void> = [];
      adaptor.prompt.mockImplementation(
        () => new Promise<PromptReceipt>((resolve) => finish.push(resolve)),
      );
      callTool(callbacks, 'handoff', {
        session: 'session_1',
        task: 'First request',
      });
      callTool(callbacks, 'handoff', {
        session: 'session_1',
        task: 'Second request',
      });
      await vi.waitFor(() => expect(finish).toHaveLength(2));
      adaptor.queue('s1').push({
        type: 'turn_complete',
        jobRef: 'external-turn',
        summary: 'Unattributed result',
      });
      await vi.waitFor(() =>
        expect(log.write).toHaveBeenCalledWith(
          'backend.event',
          expect.objectContaining({ jobRef: 'external-turn' }),
        ),
      );
      finish[0]!({ status: 'accepted', jobRef: 'known-turn' });
      await awaitReceipts(realtime, 2);
      finish[1]!({ status: 'accepted', joinedActiveTurn: true });
      await awaitReceipts(realtime, 3);
      expect(session.getSubagentsSnapshot().counts.completed).toBe(0);
      expect(session.getSubagentsSnapshot().tasks).toHaveLength(2);
      expect(
        session
          .getSubagentsSnapshot()
          .tasks.every((task) => task.output === ''),
      ).toBe(true);
    } finally {
      session.dispose();
    }
  });

  // 【補足】A 実行中・B キュー待ちの状態で「A に合流」する 3 つ目の指示を送り、その途中で B が
  // キャンセルされるケース。識別情報の無いレシートを B のキャンセルに結び付けず、A・B・新タスクが
  // それぞれ running / cancelled / starting になることを確認する。
  it('R2-8 does not attribute a missing joined receipt to a different queued job that is cancelled', async () => {
    const { session, adaptor, callbacks, realtime, log } = await startSession();
    try {
      callTool(callbacks, 'handoff', { task: 'Running A' });
      await awaitReceipts(realtime, 1);
      adaptor.busy = true;
      adaptor.queue('s1').push({ type: 'turn_started', jobRef: 'p1' });
      await vi.waitFor(() =>
        expect(session.getSubagentsSnapshot().tasks[0]?.status).toBe('running'),
      );
      adaptor.promptReceipt = { status: 'queued', jobRef: 'p2' };
      callTool(callbacks, 'handoff', { task: 'Queued B' });
      await awaitReceipts(realtime, 2);
      let finish!: (value: PromptReceipt) => void;
      adaptor.prompt.mockImplementationOnce(
        () =>
          new Promise<PromptReceipt>((resolve) => {
            finish = resolve;
          }),
      );
      callTool(callbacks, 'handoff', { task: 'Join running A' });
      await vi.waitFor(() => expect(adaptor.prompt).toHaveBeenCalledTimes(3));
      adaptor.queue('s1').push({
        type: 'turn_error',
        jobRef: 'p2',
        error: 'cancelled',
      });
      await vi.waitFor(() =>
        expect(log.write).toHaveBeenCalledWith(
          'backend.event',
          expect.objectContaining({ type: 'turn_error', jobRef: 'p2' }),
        ),
      );
      finish({ status: 'accepted', joinedActiveTurn: true });
      const receipts = await awaitReceipts(realtime, 3);
      expect(receipts[2]).toMatchObject({ job: 'job_3' });
      const snapshot = session.getSubagentsSnapshot();
      expect(snapshot.tasks).toHaveLength(3);
      expect(
        snapshot.tasks.find((task) => task.id === 'harness:job_1'),
      ).toMatchObject({ status: 'running', request: 'Running A' });
      expect(
        snapshot.tasks.find((task) => task.id === 'harness:job_2'),
      ).toMatchObject({ status: 'cancelled', request: 'Queued B' });
      expect(
        snapshot.tasks.find((task) => task.id === 'harness:job_3'),
      ).toMatchObject({ status: 'starting', request: 'Join running A' });
    } finally {
      session.dispose();
    }
  });

  // 【補足】レシート前に届いて一時保管（buffer）されていた外部ターンの完了を、jobRef の無いレシートでも
  // joinedMessageId と turn_joined の一致を根拠にこのタスクの完了として反映することを確認する。
  it('R2-8 attributes buffered external completion to a joined jobRef-less receipt', async () => {
    const { session, adaptor, callbacks, realtime, log } = await startSession();
    try {
      callTool(callbacks, 'session_create', {});
      await awaitReceipts(realtime, 1);
      let finish!: (value: PromptReceipt) => void;
      adaptor.prompt.mockImplementationOnce(
        () =>
          new Promise<PromptReceipt>((resolve) => {
            finish = resolve;
          }),
      );
      callTool(callbacks, 'handoff', {
        session: 'session_1',
        task: 'Join the externally started task',
      });
      await vi.waitFor(() => expect(adaptor.prompt).toHaveBeenCalledOnce());
      adaptor.queue('s1').push({
        type: 'turn_joined',
        messageId: 'external-join',
        jobRef: 'external-turn',
      });
      adaptor.queue('s1').push({
        type: 'turn_complete',
        jobRef: 'external-turn',
        summary: 'External result',
      });
      await vi.waitFor(() =>
        expect(log.write).toHaveBeenCalledWith(
          'backend.event',
          expect.objectContaining({ type: 'turn_complete' }),
        ),
      );
      finish({
        status: 'accepted',
        joinedActiveTurn: true,
        joinedMessageId: 'external-join',
      });
      await awaitReceipts(realtime, 2);
      await vi.waitFor(() =>
        expect(realtime.sendBackendContext).toHaveBeenCalledWith(
          expect.stringMatching(
            /^\[COMPLETE (job_1|session_1)\] External result$/,
          ),
        ),
      );
      const snapshot = session.getSubagentsSnapshot();
      expect(snapshot.counts.completed).toBe(1);
      expect(snapshot.tasks).toHaveLength(1);
      expect(snapshot.tasks[0]).toMatchObject({
        status: 'completed',
        output: 'External result',
      });
    } finally {
      session.dispose();
    }
  });

  // 【補足】prompt() のレシート待ちの間に届いた外部ターンの権限要求と完了は、レシートがどうなっても
  // （一致 / jobRef なし / 別 jobRef / 拒否 / 例外）捨ててはならない。レシート確定後に
  // - 権限要求に respond_permission で応答でき、バックエンドへ届く。
  // - 完了内容が [COMPLETE ...] としてモデルに伝わる。
  // - 紐付けが不確かな場合（different / missing）は新タスクを完了扱いにしない。
  // expect.soft は失敗しても即座に止まらず残りの検証も実行する（複数の不具合をまとめて報告するため）。
  it.each(['matching', 'missing', 'different', 'rejected', 'throws'] as const)(
    'R1-8 retains buffered external permission and completion for a %s receipt',
    async (outcome) => {
      const { session, adaptor, callbacks, realtime, log } =
        await startSession();
      try {
        callTool(callbacks, 'session_create', {});
        await awaitReceipts(realtime, 1);
        let finish!: (value: PromptReceipt) => void;
        let reject!: (error: Error) => void;
        adaptor.prompt.mockImplementationOnce(
          () =>
            new Promise<PromptReceipt>((resolve, fail) => {
              finish = resolve;
              reject = fail;
            }),
        );
        callTool(callbacks, 'handoff', {
          session: 'session_1',
          task: 'New requested task',
        });
        await vi.waitFor(() => expect(adaptor.prompt).toHaveBeenCalledOnce());
        adaptor.queue('s1').push({
          type: 'permission_request',
          jobRef: 'external-turn',
          requestId: 'external-permission',
          title: 'External task needs approval',
          options: PERMISSION_OPTIONS,
        });
        adaptor.queue('s1').push({
          type: 'turn_complete',
          jobRef: 'external-turn',
          summary: 'External result',
        });
        await vi.waitFor(() =>
          expect(log.write).toHaveBeenCalledWith(
            'backend.event',
            expect.objectContaining({ type: 'turn_complete' }),
          ),
        );
        expect(realtime.sendBackendContext).not.toHaveBeenCalled();
        if (outcome === 'throws') reject(new Error('prompt rejected'));
        else
          finish({
            status: outcome === 'rejected' ? 'rejected' : 'accepted',
            ...(outcome === 'matching' ? { jobRef: 'external-turn' } : {}),
            ...(outcome === 'different' ? { jobRef: 'new-turn' } : {}),
          });
        await awaitReceipts(realtime, 2);
        await delay(30);
        callTool(callbacks, 'respond_permission', {
          request_id: 'req_1',
          decision: 'allow',
        });
        const results = await awaitReceipts(realtime, 3);
        expect.soft(results[2]).toEqual({ status: 'delivered' });
        expect
          .soft(adaptor.respondPermission)
          .toHaveBeenCalledWith(
            { id: 's1', adaptor: 'fake' },
            'external-permission',
            'allow',
          );
        expect
          .soft(realtime.sendBackendContext)
          .toHaveBeenCalledWith(
            expect.stringMatching(
              /^\[COMPLETE (job_1|session_1)\] External result$/,
            ),
          );
        if (outcome === 'different' || outcome === 'missing') {
          expect(session.getSubagentsSnapshot().counts.completed).toBe(0);
          expect(session.getSubagentsSnapshot().tasks[0]).toMatchObject({
            request: 'New requested task',
            status: 'starting',
            output: '',
          });
        }
      } finally {
        session.dispose();
      }
    },
  );

  // 【補足】一時保管中の権限要求が、レシート前に別経路（画面上での操作など、byUs: false）で解決済みに
  // なった場合、レシート確定後にそれを復活させない（応答不可・モデルへ通知しない・要対応 0 件）ことを確認する。
  it.each(['external-turn', 'new-turn'])(
    'R1-8 does not resurrect a buffered permission resolved before receipt %s',
    async (jobRef) => {
      const { session, adaptor, callbacks, realtime, log } =
        await startSession();
      try {
        let finish!: (value: PromptReceipt) => void;
        adaptor.prompt.mockImplementationOnce(
          () => new Promise<PromptReceipt>((resolve) => (finish = resolve)),
        );
        callTool(callbacks, 'handoff', { task: 'New requested task' });
        await vi.waitFor(() => expect(adaptor.prompt).toHaveBeenCalledOnce());
        adaptor.queue('s1').push({
          type: 'permission_request',
          jobRef: 'external-turn',
          requestId: 'already-resolved',
          title: 'Resolved on screen',
          options: PERMISSION_OPTIONS,
        });
        adaptor.queue('s1').push({
          type: 'permission_resolved',
          requestId: 'already-resolved',
          byUs: false,
        });
        await vi.waitFor(() =>
          expect(log.write).toHaveBeenCalledWith(
            'backend.event',
            expect.objectContaining({ type: 'permission_resolved' }),
          ),
        );
        finish({ status: 'accepted', jobRef });
        await awaitReceipts(realtime, 1);
        callTool(callbacks, 'respond_permission', {
          request_id: 'req_1',
          decision: 'allow',
        });
        const results = await awaitReceipts(realtime, 2);
        expect(results[1]).toMatchObject({ status: 'error' });
        expect(adaptor.respondPermission).not.toHaveBeenCalled();
        expect(realtime.sendBackendContext).not.toHaveBeenCalledWith(
          expect.stringContaining('[PERMISSION'),
        );
        expect(session.getSubagentsSnapshot().counts.needsAttention).toBe(0);
      } finally {
        session.dispose();
      }
    },
  );

  // 【補足】Realtime プロバイダーのエラーが「この応答だけの失敗（fatal=false）」か「接続全体の致命的失敗
  // （fatal=true）」かで扱いを分けることを確認する。
  // - 非致命的: 通話は続け、遅れて届いたツール結果も送信を試みる（失敗しても通話は閉じない）。
  // - 致命的: 通話を失敗扱い（host.failCall）にして Realtime を閉じ、結果の送信は試みない。
  it.each([false, true])(
    'R1-9 distinguishes provider response failure from terminal failure (fatal=%s)',
    async (fatal) => {
      const { session, adaptor, callbacks, realtime, host } =
        await startSession();
      try {
        let finish!: (value: PromptReceipt) => void;
        adaptor.prompt.mockImplementationOnce(
          () => new Promise<PromptReceipt>((resolve) => (finish = resolve)),
        );
        callbacks.onResponseCreated?.({
          callEpoch: 1,
          responseId: 'slow-response',
          authority: 'direct',
        });
        callToolForResponse(callbacks, 'slow-response', 'handoff', {
          task: 'Slow backend submission',
        });
        await vi.waitFor(() => expect(adaptor.prompt).toHaveBeenCalledOnce());
        callbacks.onError?.(
          new QwenRealtimeError(
            'provider response failed',
            'response_failed',
            fatal,
          ),
        );
        if (!fatal) {
          expect(host.failCall).not.toHaveBeenCalled();
          callbacks.onResponseDone?.({
            callEpoch: 1,
            responseId: 'slow-response',
            status: 'failed',
            authority: 'direct',
          });
        }
        realtime.submitFunctionOutput.mockReturnValue(false);
        finish({ status: 'accepted', jobRef: 'slow-job' });
        await delay(30);
        expect(host.failCall).toHaveBeenCalledTimes(fatal ? 1 : 0);
        if (fatal) {
          expect(realtime.submitFunctionOutput).not.toHaveBeenCalled();
          expect(realtime.close).toHaveBeenCalled();
        } else {
          expect(realtime.submitFunctionOutput).toHaveBeenCalledOnce();
          expect(realtime.close).not.toHaveBeenCalled();
        }
      } finally {
        session.dispose();
      }
    },
  );

  // 【補足】ツール結果の送信（submitFunctionOutput）が拒否されたとき、それを「応答が失敗/キャンセル/
  // 切断されたから仕方ない」と黙って握りつぶさないことを確認する。バックエンドには作業が送られたのに
  // モデルがそれを知らない不整合になるため、通話を失敗扱いにし、未処理の入力を捨てて閉じる。
  it.each(['different-response', 'cancelled', 'client-close'] as const)(
    'R1-9 does not suppress rejected tool output for %s',
    async (failure) => {
      const { session, adaptor, callbacks, realtime, host } =
        await startSession();
      try {
        let finish!: (value: PromptReceipt) => void;
        adaptor.prompt.mockImplementationOnce(
          () => new Promise<PromptReceipt>((resolve) => (finish = resolve)),
        );
        callToolForResponse(callbacks, 'slow-response', 'handoff', {
          task: 'Slow backend submission',
        });
        await vi.waitFor(() => expect(adaptor.prompt).toHaveBeenCalledOnce());
        callbacks.onResponseDone?.({
          callEpoch: 1,
          responseId:
            failure === 'different-response'
              ? 'other-response'
              : 'slow-response',
          status: failure === 'cancelled' ? 'cancelled' : 'failed',
          authority: 'direct',
        });
        if (failure === 'client-close') {
          callbacks.onClose?.({ reason: 'client' });
        }
        realtime.submitFunctionOutput.mockReturnValue(false);
        finish({ status: 'accepted', jobRef: 'slow-job' });
        await vi.waitFor(() => expect(host.failCall).toHaveBeenCalledOnce());
        expect(realtime.close).toHaveBeenCalledWith({
          discardPendingInput: true,
        });
      } finally {
        session.dispose();
      }
    },
  );

  // 【補足】Proactive 通知の配信中は、バックエンド結果の注入（sendBackendContext）を一時停止して
  // 発話が重ならないようにしている。その配信が無効化（invalidated）され、遅れて来た Proactive 応答の
  // 再生をクリアした後に、注入の一時停止が解除され、バックエンドの完了がモデルへ届くことを確認する
  // （解除されないと完了報告が永久に届かない）。
  it('R1-14 reopens backend injection after invalidated pending Proactive clears old playback', async () => {
    const harness = createProactiveHarness();
    const { session, adaptor, callbacks, realtime, host } = await startSession(
      undefined,
      {
        proactive: DEFAULT_PROACTIVE_CONFIG,
        createProactiveScheduler: harness.createScheduler,
      },
    );
    try {
      callTool(callbacks, 'handoff', { task: 'Watch for changes' });
      await awaitReceipts(realtime, 1);
      const delivery: ProactiveDelivery = {
        taskId: 'task-monitor',
        taskGeneration: 1,
        deliveryId: 'pending-invalidated',
        event: 'Pending notification',
      };
      harness.options().onEvent(delivery);
      expect(realtime.respondToProactiveEvent).toHaveBeenCalledOnce();
      session.playbackStarted({ epoch: 1 });
      harness.options().onDeliveryInvalidated?.(delivery);
      callbacks.onResponseCreated?.({
        callEpoch: 1,
        responseId: 'late-proactive',
        authority: 'proactive',
      });
      expect(host.clearOutput).toHaveBeenCalledWith(1);
      callbacks.onResponseDone?.({
        callEpoch: 1,
        responseId: 'late-proactive',
        authority: 'proactive',
        status: 'cancelled',
        cancellationReason: 'client_cancelled',
      });
      session.playbackCompleted({ epoch: 1 });
      adaptor.queue('s1').push({
        type: 'turn_complete',
        jobRef: 'p1',
        summary: 'Finished after invalidation',
      });
      await vi.waitFor(() =>
        expect(session.getSubagentsSnapshot().counts.completed).toBe(1),
      );
      await delay(1_000);
      expect(realtime.sendBackendContext).toHaveBeenCalledWith(
        '[COMPLETE job_1] Finished after invalidation',
      );
    } finally {
      session.dispose();
    }
  });

  it.each([
    'tool_continuation',
    'backend_speech',
    'direct',
    'proactive',
    'proactive_repair',
  ] as const)(
    // 【補足】モデルが「停止しました」と口では言ったのに cancel ツールを呼ばなかった場合、LiveSession は
    // 修復（requestProactiveRepair）を依頼して実際にツールを呼ばせる。他の応答が進行中で依頼が
    // 失敗（false）したら、その応答（どの authority でも）が終わって空いた時点で再試行することを確認する。
    'R1-15 retries a deferred cancel repair after %s becomes idle',
    async (authority) => {
      const harness = createProactiveHarness();
      const { session, callbacks, realtime } = await startSession(undefined, {
        proactive: DEFAULT_PROACTIVE_CONFIG,
        createProactiveScheduler: harness.createScheduler,
      });
      try {
        realtime.requestProactiveRepair.mockReturnValueOnce(false);
        callbacks.onResponseCreated?.({
          callEpoch: 1,
          responseId: 'cancel-claim',
          inputItemId: 'cancel-input',
          authority: 'direct',
        });
        callbacks.onDirectTranscript?.({
          callEpoch: 1,
          responseId: 'cancel-claim',
          inputItemId: 'cancel-input',
          entries: [
            { role: 'assistant', text: '好的，已经停止这个提醒任务了。' },
          ],
        });
        callbacks.onResponseDone?.({
          callEpoch: 1,
          responseId: 'cancel-claim',
          inputItemId: 'cancel-input',
          authority: 'direct',
          status: 'completed',
        });
        expect(realtime.requestProactiveRepair).toHaveBeenCalledOnce();
        callbacks.onResponseCreated?.({
          callEpoch: 1,
          responseId: 'blocking-response',
          authority,
        });
        callbacks.onResponseDone?.({
          callEpoch: 1,
          responseId: 'blocking-response',
          authority,
          status: 'completed',
        });
        expect(realtime.requestProactiveRepair).toHaveBeenCalledTimes(2);
      } finally {
        session.dispose();
      }
    },
  );

  // 【補足】バックエンドのイベント購読が恒久的に失敗する（session not found）場合の現状の挙動を固定する
  // （characterize）テスト。偽タイマー（vi.useFakeTimers）で時間を早送りし、
  // - 通話終了後も再購読を繰り返し、エラーをログし、タスクに「再接続中」と表示する。
  // - dispose() 後は再試行を完全に止める（リソースリーク防止）。
  it('R1-19 characterizes permanent stream errors surviving hangup but stopping on dispose', async () => {
    const adaptor = new FakeAdaptor();
    const { session, callbacks, realtime, log } = await startSession(adaptor);
    const events = vi.spyOn(adaptor, 'events').mockImplementation(() => {
      throw new Error('session not found');
    });
    vi.useFakeTimers();
    try {
      callTool(callbacks, 'handoff', { task: 'Lost backend session' });
      await awaitReceipts(realtime, 1);
      await vi.advanceTimersByTimeAsync(3_000);
      const beforeStop = events.mock.calls.length;
      await session.stop({ epoch: 1, callId: 'call-1' });
      await vi.advanceTimersByTimeAsync(100_000);
      expect(events.mock.calls.length).toBeGreaterThan(beforeStop + 5);
      expect(log.write).toHaveBeenCalledWith(
        'error',
        expect.objectContaining({
          source: 'pump',
          message: 'session not found',
        }),
      );
      expect(session.getSubagentsSnapshot().tasks[0]?.activity).toBe(
        liveMessage('subagents.reconnecting'),
      );
      session.dispose();
      const afterDispose = events.mock.calls.length;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(events).toHaveBeenCalledTimes(afterDispose);
    } finally {
      session.dispose();
      vi.useRealTimers();
    }
  });

  // 【補足】キャンセル修復の再試行待ちの間に複数の応答（backend_speech, proactive）が並んでいても、
  // ユーザーのキャンセル意図（どの監視タスクを止めるか）を失わず、最後の応答が終わってから再試行し、
  // 修復応答の cancel ツールで正しいタイトルのタスクが止まることを確認する。
  it('R1-15 preserves adjacent cancel authority while waiting for the last foreground response', async () => {
    const harness = createProactiveHarness();
    const { session, callbacks, realtime } = await startSession(undefined, {
      proactive: DEFAULT_PROACTIVE_CONFIG,
      createProactiveScheduler: harness.createScheduler,
    });
    try {
      callTool(callbacks, CREATE_PROACTIVE_MONITOR_TOOL_NAME, {
        title: MONITOR_TASK.title,
        modalities: ['vision'],
        condition: 'The user starts slouching',
        trigger_response: 'Sit upright',
      });
      await vi.waitFor(() =>
        expect(realtime.submitFunctionOutput).toHaveBeenCalledOnce(),
      );
      realtime.requestProactiveRepair.mockReturnValueOnce(false);
      callbacks.onResponseCreated?.({
        callEpoch: 1,
        responseId: 'user-cancel',
        inputItemId: 'cancel-input',
        authority: 'direct',
      });
      callbacks.onDirectTranscript?.({
        callEpoch: 1,
        responseId: 'user-cancel',
        entries: [
          { role: 'assistant', text: '好的，已经停止这个提醒任务了。' },
        ],
      });
      callbacks.onResponseDone?.({
        callEpoch: 1,
        responseId: 'user-cancel',
        inputItemId: 'cancel-input',
        authority: 'direct',
        status: 'completed',
      });
      for (const authority of ['backend_speech', 'proactive'] as const) {
        callbacks.onResponseCreated?.({
          callEpoch: 1,
          responseId: authority,
          authority,
        });
      }
      callbacks.onResponseDone?.({
        callEpoch: 1,
        responseId: 'backend_speech',
        authority: 'backend_speech',
        status: 'completed',
      });
      expect(realtime.requestProactiveRepair).toHaveBeenCalledOnce();
      callbacks.onResponseDone?.({
        callEpoch: 1,
        responseId: 'proactive',
        authority: 'proactive',
        status: 'completed',
      });
      expect(realtime.requestProactiveRepair).toHaveBeenCalledTimes(2);
      callbacks.onResponseCreated?.({
        callEpoch: 1,
        responseId: 'cancel-repair',
        authority: 'proactive_repair',
      });
      callToolForResponse(
        callbacks,
        'cancel-repair',
        CANCEL_PROACTIVE_TASK_TOOL_NAME,
        {},
      );
      await vi.waitFor(() =>
        expect(realtime.submitFunctionOutput).toHaveBeenCalledTimes(2),
      );
      expect(harness.scheduler.cancelTasks).toHaveBeenCalledWith({
        targetTitle: MONITOR_TASK.title,
      });
    } finally {
      session.dispose();
    }
  });

  // 【補足】通話中に視覚入力の設定（画面/カメラ、オンデマンド/ライブ配信）を変えたとき、モデルへ送る
  // [VISUAL_INPUT] の告知文が、通話開始時のシステムプロンプト（buildLiveInstructions）の該当行と
  // 一字一句同じであることを確認する（文言がずれるとモデルが混乱するため）。
  it.each(['screen', 'camera'] as const)(
    'R1-25 keeps the full runtime visual announcement identical to prompt for %s',
    async (source) => {
      const { session, realtime } = await startSession();
      try {
        for (const mode of ['on-demand', 'live-feed'] as const) {
          const visualInput = { ...DEFAULT_VISUAL_INPUT, source, mode };
          session.setVisualSettings({
            epoch: 1,
            callId: 'call-1',
            visualInput,
          });
          const marker = buildLiveInstructions(visualInput)
            .split('\n')
            .find((line) => line.startsWith('[VISUAL_INPUT]'));
          expect(marker).toBeDefined();
          expect(realtime.sendBackendContext).toHaveBeenLastCalledWith(marker);
        }
      } finally {
        session.dispose();
      }
    },
  );
});

// 【補足】LiveSession 本体の挙動全般（ツール処理、イベント注入、権限、通話状態、Proactive、視覚入力、
// 再接続、停止処理など）の検証。
describe('LiveSession', () => {
  // 【補足】2 つの handoff のバックエンドイベントがレシートより先に高速で届いても、レシートで
  // jobRef が確定するまでタスクに紐付けず（一覧は空のまま）、確定後に正しく対応させることを確認する。
  it('correlates concurrent fast backend events only after each prompt receipt supplies its stable jobRef', async () => {
    const { session, adaptor, callbacks, realtime } = await startSession();
    callTool(callbacks, 'session_create', {});
    await awaitReceipts(realtime, 1);
    const finish: Array<(receipt: PromptReceipt) => void> = [];
    adaptor.prompt.mockImplementation(
      async () => new Promise<PromptReceipt>((resolve) => finish.push(resolve)),
    );
    callTool(callbacks, 'handoff', {
      session: 'session_1',
      task: 'First request',
    });
    callTool(callbacks, 'handoff', {
      session: 'session_1',
      task: 'Second request',
    });
    await vi.waitFor(() => expect(finish).toHaveLength(2));
    for (const jobRef of ['first', 'second']) {
      adaptor.queue('s1').push({ type: 'turn_started', jobRef });
      adaptor
        .queue('s1')
        .push({ type: 'activity', jobRef, kind: 'message', text: jobRef });
      adaptor
        .queue('s1')
        .push({ type: 'turn_complete', jobRef, summary: `Result ${jobRef}` });
    }
    await delay(5);
    expect(session.getSubagentsSnapshot().tasks).toEqual([]);
    finish[1]!({ status: 'accepted', jobRef: 'second' });
    finish[0]!({ status: 'accepted', jobRef: 'first' });
    await awaitReceipts(realtime, 3);
    expect(session.getSubagentsSnapshot().counts.completed).toBe(2);
    expect(
      session
        .getSubagentsSnapshot()
        .tasks.map((task) => [task.request, task.output]),
    ).toEqual(
      expect.arrayContaining([
        ['First request', 'Result first'],
        ['Second request', 'Result second'],
      ]),
    );
    session.dispose();
  });

  // 【補足】通話を切った後も、バックエンドのイベント購読（observer）は 1 本だけ維持され、
  // タスクの途中出力・完了は一覧（スナップショット）に反映される。ただし通話が無いのでモデル呼び出し
  // （sendBackendContext / speakToUser / submitFunctionOutput）は一切行わないことを確認する。
  // さらに:
  // - デバッグログ（backend.lifecycle）には文字数などのメタ情報だけを出し、タスク本文や出力を含めない（情報漏えい防止）。
  // - 通話を再開（resume）しても events() を再購読しない（二重購読でイベントが重複しないように）。
  // - dispose() 後に届いたイベントでは状態（revision）が変わらない。
  it('keeps one backend observer after hangup and publishes public activity and completion without model calls', async () => {
    const logger = new LiveLogger();
    const debug = vi.spyOn(logger, 'debug').mockImplementation(() => {});
    const rig = await startSession(undefined, { logger });
    const { session, adaptor, callbacks, realtime } = rig;
    const subscriptions = vi.spyOn(adaptor, 'events');
    callTool(callbacks, 'handoff', { task: 'Run background tests' });
    await awaitReceipts(realtime, 1);
    expect(debug).toHaveBeenCalledWith(
      `subagents.job_state ${JSON.stringify({ sessionHandle: 'session_1', jobHandle: 'job_1', kind: 'harness', status: 'starting' })}`,
    );
    adaptor.queue('s1').push({ type: 'turn_started', jobRef: 'p1' });
    await vi.waitFor(() =>
      expect(session.getSubagentsSnapshot().tasks[0]?.status).toBe('running'),
    );
    await session.stop({ epoch: 1, callId: 'call-1' });
    realtime.sendBackendContext.mockClear();
    realtime.speakToUser.mockClear();
    realtime.submitFunctionOutput.mockClear();
    adaptor.queue('s1').push({
      type: 'activity',
      jobRef: 'p1',
      kind: 'message',
      text: 'Public partial output',
    });
    await vi.waitFor(() =>
      expect(session.getSubagentsSnapshot().tasks[0]?.output).toBe(
        'Public partial output',
      ),
    );
    adaptor.queue('s1').push({
      type: 'turn_complete',
      jobRef: 'p1',
      summary: 'All tests passed',
      detail: 'Final public result',
    });
    await vi.waitFor(() =>
      expect(session.getSubagentsSnapshot().counts.completed).toBe(1),
    );
    expect(session.getSubagentsSnapshot().tasks[0]?.output).toBe(
      'Final public result',
    );
    expect(realtime.sendBackendContext).not.toHaveBeenCalled();
    expect(realtime.speakToUser).not.toHaveBeenCalled();
    expect(realtime.submitFunctionOutput).not.toHaveBeenCalled();
    expect(adaptor.cancel).not.toHaveBeenCalled();
    expect(debug).toHaveBeenCalledWith(
      `backend.lifecycle ${JSON.stringify({ sessionHandle: 'session_1', jobHandle: 'job_1', type: 'activity', activeCall: false, buffered: false, kind: 'message', textChars: 'Public partial output'.length })}`,
    );
    expect(debug).toHaveBeenCalledWith(
      `backend.lifecycle ${JSON.stringify({ sessionHandle: 'session_1', jobHandle: 'job_1', type: 'turn_complete', activeCall: false, buffered: false, summaryChars: 'All tests passed'.length, detailChars: 'Final public result'.length })}`,
    );
    expect(JSON.stringify(debug.mock.calls)).not.toContain(
      'Run background tests',
    );
    expect(JSON.stringify(debug.mock.calls)).not.toContain(
      'Public partial output',
    );
    expect(JSON.stringify(debug.mock.calls)).not.toContain(
      'Final public result',
    );
    await session.start({
      epoch: 2,
      callId: 'call-2',
      mode: 'resume',
      visualInput: DEFAULT_VISUAL_INPUT,
    });
    expect(subscriptions).toHaveBeenCalledOnce();
    expect(session.getSubagentsSnapshot().counts.completed).toBe(1);
    const before = session.getSubagentsSnapshot().revision;
    session.dispose();
    adaptor.queue('s1').push({
      type: 'activity',
      jobRef: 'p1',
      kind: 'message',
      text: 'late event',
    });
    await delay(5);
    expect(session.getSubagentsSnapshot().revision).toBe(before);
  });

  // 【補足】成功タスク数を水増ししないことを確認する:
  // - 実行中ターンへの追加指示（joinedActiveTurn のステアリング）は新タスクにしない。
  // - 自分のものでない jobRef（unowned）の完了は数えない。
  // - session_monitor で確認したらバックエンドが idle だった（完了通知なしに止まっていた）タスクは、
  //   completed ではなく interrupted（中断）として数える。
  it('does not count joined steering or unknown idle as successful tasks', async () => {
    const { session, adaptor, callbacks, realtime } = await startSession();
    callTool(callbacks, 'handoff', { task: 'Run tests' });
    await awaitReceipts(realtime, 1);
    adaptor.busy = true;
    adaptor.queue('s1').push({ type: 'turn_started', jobRef: 'p1' });
    await vi.waitFor(() =>
      expect(session.getSubagentsSnapshot().tasks[0]?.status).toBe('running'),
    );
    adaptor.promptReceipt = {
      status: 'accepted',
      jobRef: 'p1',
      joinedActiveTurn: true,
    };
    callTool(callbacks, 'handoff', { task: 'Also lint' });
    await awaitReceipts(realtime, 2);
    expect(session.getSubagentsSnapshot().tasks).toHaveLength(1);
    expect(session.getSubagentsSnapshot().tasks[0]?.request).toBe('Run tests');
    adaptor.promptReceipt = { status: 'queued', jobRef: 'p2' };
    callTool(callbacks, 'handoff', { task: 'Next task' });
    await awaitReceipts(realtime, 3);
    expect(
      session
        .getSubagentsSnapshot()
        .tasks.find((task) => task.id === 'harness:job_2')?.status,
    ).toBe('queued');
    adaptor.queue('s1').push({
      type: 'turn_complete',
      jobRef: 'unowned',
      summary: 'Not our task',
    });
    await delay(5);
    expect(session.getSubagentsSnapshot().counts.completed).toBe(0);
    adaptor.busy = false;
    callTool(callbacks, 'session_monitor', { job: 'job_1' });
    await awaitReceipts(realtime, 4);
    expect(session.getSubagentsSnapshot().counts.completed).toBe(0);
    expect(session.getSubagentsSnapshot().counts.interrupted).toBe(2);
    session.dispose();
  });

  // 【補足】秘密の文字列（PRIVATE_BACKEND_SENTINEL）を全フィールドに入れたイベントを流し、
  // デバッグログにその文字列が一切出ない（件数・文字数・フラグのみ）ことを確認する。
  // また、ロガー自体が例外を投げるようになっても、セッションの処理（次のタスクの完了反映）は止まらないことを確認する。
  it('keeps background lifecycle diagnostics content-free and survives a throwing logger', async () => {
    const logger = new LiveLogger();
    const debug = vi.spyOn(logger, 'debug').mockImplementation(() => {});
    const { session, adaptor, callbacks, realtime, currentCallbacks } =
      await startSession(undefined, { logger });
    const secret = 'PRIVATE_BACKEND_SENTINEL';
    adaptor.promptReceipt = { status: 'accepted', jobRef: secret };
    callTool(callbacks, 'handoff', { task: secret });
    await awaitReceipts(realtime, 1);
    await session.stop({ epoch: 1, callId: 'call-1' });
    debug.mockClear();
    adaptor.queue('s1').push({
      type: 'permission_request',
      jobRef: secret,
      requestId: secret,
      title: secret,
      options: [{ optionId: secret, label: secret, kind: 'proceed' }],
      payload: { command: secret },
    });
    await vi.waitFor(() =>
      expect(session.getSubagentsSnapshot().counts.needsAttention).toBe(1),
    );
    adaptor
      .queue('s1')
      .push({ type: 'permission_resolved', requestId: secret, byUs: false });
    adaptor
      .queue('s1')
      .push({ type: 'progress', jobRef: secret, summary: secret });
    adaptor.queue('s1').push({ type: 'speak', text: secret });
    adaptor
      .queue('s1')
      .push({ type: 'turn_error', jobRef: secret, error: secret });
    await vi.waitFor(() =>
      expect(session.getSubagentsSnapshot().counts.failed).toBe(1),
    );
    const entries = debug.mock.calls
      .filter(([entry]) => entry.startsWith('backend.lifecycle '))
      .map(
        ([entry]) =>
          JSON.parse(entry.slice('backend.lifecycle '.length)) as Record<
            string,
            unknown
          >,
      );
    expect(entries.map((entry) => entry['type'])).toEqual([
      'permission_request',
      'permission_resolved',
      'progress',
      'speak',
      'turn_error',
    ]);
    expect(entries[0]).toMatchObject({
      sessionHandle: 'session_1',
      jobHandle: 'job_1',
      activeCall: false,
      permissionPending: true,
      permissionOptions: 1,
    });
    expect(entries[1]).toMatchObject({
      permissionPending: false,
      resolvedByUs: false,
    });
    expect(entries[2]).toMatchObject({ summaryChars: secret.length });
    expect(entries[3]).toMatchObject({ textChars: secret.length });
    expect(entries[4]).toMatchObject({ errorChars: secret.length });
    expect(JSON.stringify(debug.mock.calls)).not.toContain(secret);
    debug.mockImplementation(() => {
      throw new Error(secret);
    });
    await session.start({
      epoch: 2,
      callId: 'call-2',
      mode: 'resume',
      visualInput: DEFAULT_VISUAL_INPUT,
    });
    adaptor.promptReceipt = { status: 'accepted', jobRef: 'second-job' };
    callTool(currentCallbacks(), 'handoff', {
      task: 'New task after logger failure',
    });
    await awaitReceipts(realtime, 2);
    adaptor.queue('s1').push({
      type: 'turn_complete',
      jobRef: 'second-job',
      summary: 'Completed after logger failure',
    });
    await vi.waitFor(() =>
      expect(
        session
          .getSubagentsSnapshot()
          .tasks.find((task) => task.id === 'harness:job_2')?.output,
      ).toBe('Completed after logger failure'),
    );
    session.dispose();
  });

  // 【補足】通話中に allow_always（常に許可）と答えた後でも、通話を切った後に届いた同種の権限要求を
  // LiveSession が勝手に自動承認しないことを確認する（「常に許可」のルールを持つのはバックエンド側であり、
  // LiveSession が推測で承認するのは危険なため）。要求は要対応（needsAttention）として記録だけされる。
  it('records permission requests while hung up without auto-granting a standing rule', async () => {
    const logger = new LiveLogger();
    const debug = vi.spyOn(logger, 'debug').mockImplementation(() => {});
    const rig = await startSession(undefined, { logger });
    const { session, adaptor, callbacks, realtime } = rig;
    callTool(callbacks, 'handoff', { task: 'Check weather' });
    await awaitReceipts(realtime, 1);
    adaptor.queue('s1').push({
      type: 'permission_request',
      jobRef: 'p1',
      requestId: 'r1',
      title: 'curl weather.example',
      options: PERMISSION_OPTIONS,
    });
    await vi.waitFor(() =>
      expect(session.getSubagentsSnapshot().tasks[0]?.status).toBe('waiting'),
    );
    callTool(callbacks, 'respond_permission', {
      request_id: 'req_1',
      decision: 'allow_always',
    });
    await awaitReceipts(realtime, 2);
    await session.stop({ epoch: 1, callId: 'call-1' });
    adaptor.respondPermission.mockClear();
    realtime.speakToUser.mockClear();
    adaptor.queue('s1').push({
      type: 'permission_request',
      jobRef: 'p1',
      requestId: 'r2',
      title: 'curl weather.example',
      options: PERMISSION_OPTIONS,
    });
    await delay(10);
    expect(adaptor.respondPermission).not.toHaveBeenCalled();
    expect(realtime.speakToUser).not.toHaveBeenCalled();
    expect(session.getSubagentsSnapshot().counts.needsAttention).toBe(1);
    expect(debug).toHaveBeenCalledWith(
      `backend.lifecycle ${JSON.stringify({ sessionHandle: 'session_1', jobHandle: 'job_1', type: 'permission_request', activeCall: false, buffered: false, permissionPending: true, permissionOptions: 2 })}`,
    );
    expect(JSON.stringify(debug.mock.calls)).not.toContain(
      'curl weather.example',
    );
    session.dispose();
  });

  // 【補足】Realtime API の認証失敗（API キーがブロックされている、401）時に、ユーザーが対処できる
  // 具体的なメッセージ（どの環境変数を直して再起動すればよいか）を Host に表示し、英語・中国語の両方で
  // 表示できること、プロバイダー到達性（setProviderReachability）を「設定の問題で利用不可」にすることを確認する。
  it('surfaces an actionable Realtime authentication failure', async () => {
    const host = createFakeHost({
      source: 'screen',
      image: TEST_JPEG,
      width: 1280,
      height: 720,
    });
    const setProviderReachability = vi.fn();
    const error = new QwenRealtimeError(
      'API-key is blocked.',
      'InvalidApiKey',
      true,
      { kind: 'configuration', status: 401 },
    );
    const session = new LiveSession({
      host: { ...host, setProviderReachability },
      registry: new BackendRegistry([
        { adaptor: new FakeAdaptor(), isDefault: true },
      ]),
      realtime: {
        endpoint: 'https://dashscope.example.com',
        model: 'qwen3.5-omni-plus-realtime',
      },
      log: { write: vi.fn(), close: async () => {} } as unknown as SessionLog,
      openRealtime: () => Promise.reject(error),
    });

    await expect(
      session.start({
        epoch: 1,
        callId: 'call-1',
        mode: 'new',
        visualInput: DEFAULT_VISUAL_INPUT,
      }),
    ).rejects.toBe(error);
    const message =
      'Realtime authentication failed: API-key is blocked. Replace or unset DASHSCOPE_API_KEY/QWEN_LIVE_REALTIME_API_KEY (environment variables override config.json), then restart qwen-live.';
    expect(displayLiveMessage('en', host.failCall.mock.calls[0]![1]!)).toBe(
      message,
    );
    expect(
      displayLiveMessage('zh-CN', host.failCall.mock.calls[0]![1]!),
    ).toContain('身份验证失败');
    expect(setProviderReachability).toHaveBeenCalledWith({
      state: 'unavailable',
      blocker: 'provider_config',
      message: host.failCall.mock.calls[0]![1],
    });
  });

  // 【補足】接続処理が reject する前に onClose（エラー付き）が先に呼ばれる順序でも、汎用の切断エラーで
  // 上書きせず、認証失敗のメッセージを 1 回だけ表示することを確認する。
  it('preserves the authentication failure when close fires before connect rejects', async () => {
    const host = createFakeHost({
      source: 'screen',
      image: TEST_JPEG,
      width: 1280,
      height: 720,
    });
    const setProviderReachability = vi.fn();
    const error = new QwenRealtimeError(
      'API-key is blocked.',
      'InvalidApiKey',
      true,
      { kind: 'configuration', status: 401 },
    );
    const session = new LiveSession({
      host: { ...host, setProviderReachability },
      registry: new BackendRegistry([
        { adaptor: new FakeAdaptor(), isDefault: true },
      ]),
      realtime: {
        endpoint: 'https://dashscope.example.com',
        model: 'qwen3.5-omni-plus-realtime',
      },
      log: { write: vi.fn(), close: async () => {} } as unknown as SessionLog,
      openRealtime: async (_config, callbacks) => {
        callbacks?.onClose?.({ reason: 'error', error });
        throw error;
      },
    });

    await expect(
      session.start({
        epoch: 1,
        callId: 'call-1',
        mode: 'new',
        visualInput: DEFAULT_VISUAL_INPUT,
      }),
    ).rejects.toBe(error);
    const message =
      'Realtime authentication failed: API-key is blocked. Replace or unset DASHSCOPE_API_KEY/QWEN_LIVE_REALTIME_API_KEY (environment variables override config.json), then restart qwen-live.';
    expect(host.failCall).toHaveBeenCalledOnce();
    expect(displayLiveMessage('en', host.failCall.mock.calls[0]![1]!)).toBe(
      message,
    );
    expect(setProviderReachability).toHaveBeenCalledWith({
      state: 'unavailable',
      blocker: 'provider_config',
      message: host.failCall.mock.calls[0]![1],
    });
  });

  // 【補足】致命的なプロバイダーエラーで通話を停止するとき、停止処理の一部である「最後の入力音声の確定
  // （commitInputAudio）」を壊れた接続に送って別のエラーを起こし、元のエラーメッセージを上書きしないことを確認する。
  it('does not replace a fatal provider error with a final-input commit error', async () => {
    const { callbacks, host, realtime, session } = await startSession();
    let stopped: Promise<void | { error: string }> | undefined;
    host.failCall.mockImplementation((epoch: number): boolean => {
      stopped = session.stop({ epoch, callId: 'call-1' });
      return true;
    });
    callbacks.onSpeechStarted?.({ callEpoch: 1 });

    callbacks.onError?.(
      new QwenRealtimeError('Provider socket failed.', 'socket_error', true, {
        kind: 'transient',
      }),
    );

    await stopped;
    expect(host.failCall).toHaveBeenCalledWith(
      1,
      liveMessage('runtime.realtimeFailed', {
        detail: ' Provider socket failed.',
      }),
    );
    expect(realtime.commitInputAudio).not.toHaveBeenCalled();
  });

  // 【補足】start() が Realtime 接続をライブ用ツール一式（LIVE_SESSION_TOOLS）とシステムプロンプト付きで開き、
  // Host の通話状態を starting → listening と遷移させることを確認する。respond_permission は
  // ツール結果の後もモデルの応答を続ける（continuesResponse）設定であることも確認する。
  it('start opens the realtime session with the live tool surface and walks starting → listening', async () => {
    const { config, host } = await startSession();

    expect(config.tools).toBe(LIVE_SESSION_TOOLS);
    expect(
      config.tools.find((tool) => tool.function.name === 'respond_permission')
        ?.continuesResponse,
    ).toBe(true);
    expect(config.instructions.length).toBeGreaterThan(0);
    expect(config.instructions).toContain('Never pronounce internal handles');
    expect(host.states).toEqual(['starting', 'listening']);
  });

  // 【補足】Proactive 機能が有効なときだけ、プロンプトの「## Proactive routing」節・Proactive 用ツール・
  // スケジューラが追加されること、無効（enabled: false）や未設定のときは一切追加されないことを確認する。
  it('adds the Proactive prompt, tools, and scheduler only when enabled', async () => {
    const enabledHarness = createProactiveHarness();
    const enabled = await startSession(undefined, {
      proactive: DEFAULT_PROACTIVE_CONFIG,
      createProactiveScheduler: enabledHarness.createScheduler,
    });
    const proactiveNames = PROACTIVE_SESSION_TOOLS.map(
      (tool) => tool.function.name,
    );

    expect(enabled.config.instructions).toContain('## Proactive routing');
    expect(
      enabled.config.tools
        .map((tool) => tool.function.name)
        .filter((name) => proactiveNames.includes(name)),
    ).toEqual(proactiveNames);
    expect(enabledHarness.createScheduler).toHaveBeenCalledOnce();
    expect(enabledHarness.options().realtime).toEqual({
      endpoint: 'https://dashscope.example.com',
      model: 'qwen-omni-turbo-realtime',
    });

    const disabledHarness = createProactiveHarness();
    const disabled = await startSession(undefined, {
      proactive: { ...DEFAULT_PROACTIVE_CONFIG, enabled: false },
      createProactiveScheduler: disabledHarness.createScheduler,
    });
    expect(disabled.config.instructions).not.toContain('## Proactive routing');
    expect(
      disabled.config.tools.some((tool) =>
        proactiveNames.includes(tool.function.name),
      ),
    ).toBe(false);
    expect(disabledHarness.createScheduler).not.toHaveBeenCalled();

    const omittedHarness = createProactiveHarness();
    const omitted = await startSession(undefined, {
      createProactiveScheduler: omittedHarness.createScheduler,
    });
    expect(omitted.config.instructions).not.toContain('## Proactive routing');
    expect(
      omitted.config.tools.some((tool) =>
        proactiveNames.includes(tool.function.name),
      ),
    ).toBe(false);
    expect(omittedHarness.createScheduler).not.toHaveBeenCalled();

    enabled.session.dispose();
    disabled.session.dispose();
    omitted.session.dispose();
  });

  // 【補足】Realtime 接続後にスケジューラの生成が失敗したら、開いた接続を閉じて（リーク防止）start() を失敗させることを確認する。
  it('closes Realtime when Proactive scheduler setup fails', async () => {
    const host = createFakeHost({
      source: 'screen',
      image: TEST_JPEG,
      width: 1280,
      height: 720,
    });
    const realtime = createFakeRealtime();
    const error = new Error('scheduler setup failed');
    const session = new LiveSession({
      host,
      registry: new BackendRegistry([
        { adaptor: new FakeAdaptor(), isDefault: true },
      ]),
      realtime: {
        endpoint: 'https://dashscope.example.com',
        model: 'qwen3.5-omni-plus-realtime',
      },
      proactive: DEFAULT_PROACTIVE_CONFIG,
      log: { write: vi.fn(), close: async () => {} } as unknown as SessionLog,
      openRealtime: async () => realtime as unknown as QwenRealtimeSession,
      createProactiveScheduler: () => {
        throw error;
      },
    });

    await expect(
      session.start({
        epoch: 1,
        callId: 'call-1',
        mode: 'new',
        visualInput: DEFAULT_VISUAL_INPUT,
      }),
    ).rejects.toBe(error);
    expect(realtime.close).toHaveBeenCalledWith({ discardPendingInput: true });
  });

  // 【補足】音声・画像入力が Realtime と Proactive スケジューラの両方に分配（fan-out）されること、
  // スケジューラの画面取得（captureVision）は現在の視覚ソースだけを返し、取得中にソースが変わったら
  // 古い画像を捨てて（undefined）視覚状態をリセットすることを確認する。
  it('fans media into Proactive and captures only the current on-demand source', async () => {
    const harness = createProactiveHarness();
    const { host, realtime, session } = await startSession(undefined, {
      proactive: DEFAULT_PROACTIVE_CONFIG,
      createProactiveScheduler: harness.createScheduler,
      visualInput: { ...DEFAULT_VISUAL_INPUT, mode: 'live-feed' },
    });
    const audio = Buffer.from([1, 0, 2, 0]);

    expect(
      session.pushAudio({ epoch: 1, callId: 'call-1', pcm16: audio }),
    ).toBe(true);
    expect(realtime.pushAudio).toHaveBeenCalledWith(audio);
    expect(harness.scheduler.feedAudio).toHaveBeenCalledWith(audio);

    expect(
      session.pushImage({
        epoch: 1,
        callId: 'call-1',
        source: 'screen',
        image: TEST_JPEG,
      }),
    ).toBe(true);
    expect(realtime.pushImage).toHaveBeenCalledWith(TEST_JPEG);
    expect(harness.scheduler.feedImage).toHaveBeenCalledWith(TEST_JPEG);

    session.setVisualSettings({
      epoch: 1,
      callId: 'call-1',
      visualInput: DEFAULT_VISUAL_INPUT,
    });
    expect(harness.scheduler.resetVisualSource).not.toHaveBeenCalled();
    await expect(harness.options().captureVision?.()).resolves.toBe(TEST_JPEG);
    expect(host.captureVisualContext).toHaveBeenCalledWith('call-1', {
      persistAsset: false,
      screenScope: 'display',
    });

    let resolveCapture: ((capture: LiveVisualCapture) => void) | undefined;
    host.captureVisualContext.mockImplementationOnce(
      () =>
        new Promise<LiveVisualCapture>((resolve) => {
          resolveCapture = resolve;
        }),
    );
    const capturePending = harness.options().captureVision?.();
    session.setVisualSettings({
      epoch: 1,
      callId: 'call-1',
      visualInput: { ...DEFAULT_VISUAL_INPUT, source: 'camera' },
    });
    expect(harness.scheduler.resetVisualSource).toHaveBeenCalledOnce();
    resolveCapture?.({
      source: 'screen',
      image: TEST_JPEG,
      width: 1280,
      height: 720,
    });
    await expect(capturePending).resolves.toBeUndefined();

    session.dispose();
  });

  // 【補足】監視用のキャプチャ中に対象ディスプレイが変わった場合、古いディスプレイの画像を破棄し、
  // 選択または実際に解決されたディスプレイが変わったら監視の視覚状態をリセットすることを確認する。
  it('discards old-display monitor captures and resets vision on selected or resolved display changes', async () => {
    const harness = createProactiveHarness();
    const { host, session } = await startSession(undefined, {
      proactive: DEFAULT_PROACTIVE_CONFIG,
      createProactiveScheduler: harness.createScheduler,
    });
    let finish!: (capture: LiveVisualCapture) => void;
    host.captureVisualContext.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const pending = harness.options().captureVision?.();
    const displayId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    session.setVisualSettings({
      epoch: 1,
      callId: 'call-1',
      visualInput: { ...DEFAULT_VISUAL_INPUT, screenDisplayId: displayId },
    });
    expect(harness.scheduler.resetVisualSource).toHaveBeenCalledOnce();
    finish({
      source: 'screen',
      screenScope: 'display',
      displayId,
      image: TEST_JPEG,
      width: 1280,
      height: 720,
    });
    await expect(pending).resolves.toBeUndefined();
    session.setVisualSettings({
      epoch: 1,
      callId: 'call-1',
      visualInput: { ...DEFAULT_VISUAL_INPUT, mode: 'live-feed' },
    });
    harness.scheduler.resetVisualSource.mockClear();
    session.pushImage({
      epoch: 1,
      callId: 'call-1',
      source: 'screen',
      displayId,
      image: TEST_JPEG,
    });
    session.pushImage({
      epoch: 1,
      callId: 'call-1',
      source: 'screen',
      displayId: displayId.toUpperCase(),
      image: TEST_JPEG,
    });
    expect(harness.scheduler.resetVisualSource).not.toHaveBeenCalled();
    session.pushImage({
      epoch: 1,
      callId: 'call-1',
      source: 'screen',
      displayId: '11111111-2222-3333-4444-555555555555',
      image: TEST_JPEG,
    });
    expect(harness.scheduler.resetVisualSource).toHaveBeenCalledOnce();
    session.dispose();
  });

  // 【補足】視覚ソースがカメラのときは、監視用キャプチャに画面用の screenScope: 'display' を付けない
  // （カメラ画像をディスプレイ単位のキャプチャとして扱わない）ことを確認する。
  it('keeps camera monitor snapshots outside display capture', async () => {
    const harness = createProactiveHarness();
    const { host, session } = await startSession(undefined, {
      proactive: DEFAULT_PROACTIVE_CONFIG,
      createProactiveScheduler: harness.createScheduler,
      visualInput: { ...DEFAULT_VISUAL_INPUT, source: 'camera' },
    });
    host.captureVisualContext.mockResolvedValueOnce({
      source: 'camera',
      image: TEST_JPEG,
      width: 1280,
      height: 720,
    });
    await expect(harness.options().captureVision?.()).resolves.toBe(TEST_JPEG);
    expect(host.captureVisualContext).toHaveBeenCalledExactlyOnceWith(
      'call-1',
      { persistAsset: false },
    );
    session.dispose();
  });

  // 【補足】Proactive のバックグラウンド画面取得の最中に appshot ツール（画面を保存して添付）が呼ばれても、
  // 2 つのキャプチャを同時に走らせず直列化（serialize）することを確認する。前者は保存しない（persistAsset: false）、
  // 後者は保存する（persistAsset: true）。Host 側のキャプチャ API が並行実行に対応していないため【推測】。
  it('serializes background vision with persistent Appshot capture', async () => {
    const harness = createProactiveHarness();
    const { callbacks, host, realtime, session } = await startSession(
      undefined,
      {
        proactive: DEFAULT_PROACTIVE_CONFIG,
        createProactiveScheduler: harness.createScheduler,
      },
    );
    let resolveBackground: ((capture: LiveVisualCapture) => void) | undefined;
    host.captureVisualContext
      .mockImplementationOnce(
        () =>
          new Promise<LiveVisualCapture>((resolve) => {
            resolveBackground = resolve;
          }),
      )
      .mockResolvedValueOnce({
        source: 'screen',
        image: TEST_JPEG,
        width: 1280,
        height: 720,
        appName: 'Safari',
        accessibilityText: 'visible text',
        screenshotPath: pngPath,
      });

    const backgroundCapture = harness.options().captureVision?.();
    await vi.waitFor(() => {
      expect(host.captureVisualContext).toHaveBeenCalledTimes(1);
    });
    callTool(callbacks, 'appshot', {});
    await Promise.resolve();
    expect(host.captureVisualContext).toHaveBeenCalledTimes(1);

    resolveBackground?.({
      source: 'screen',
      image: TEST_JPEG,
      width: 1280,
      height: 720,
    });
    await expect(backgroundCapture).resolves.toBe(TEST_JPEG);
    await awaitReceipts(realtime, 1);

    expect(host.captureVisualContext.mock.calls).toEqual([
      ['call-1', { persistAsset: false, screenScope: 'display' }],
      ['call-1', { persistAsset: true }],
    ]);
    session.dispose();
  });

  // 【補足】Proactive タスクが失敗したとき:
  // - セッションログには詳細なエラー文を残す（後から調査するため）。
  // - デバッグログには文字数のみ（秘密情報 secret-token を含めない）。
  // - モデルへは内部 ID や秘密を含まない、そのまま読み上げてよい（speech-safe）中国語の通知を 1 回だけ送る。
  it('logs a failed Proactive task and queues one speech-safe notice', async () => {
    const harness = createProactiveHarness();
    const logger = new LiveLogger();
    const debug = vi.spyOn(logger, 'debug').mockImplementation(() => {});
    const { log, realtime, session } = await startSession(undefined, {
      logger,
      proactive: DEFAULT_PROACTIVE_CONFIG,
      createProactiveScheduler: harness.createScheduler,
    });

    harness
      .options()
      .onTaskFailed?.(MONITOR_TASK, 'authentication failed with secret-token');

    expect(log.write).toHaveBeenCalledWith('error', {
      source: 'proactive_task',
      taskId: 'task-monitor',
      message: 'authentication failed with secret-token',
    });
    expect(debug).toHaveBeenCalledWith(
      `proactive.task_failed ${JSON.stringify({ epoch: 1, taskId: 'task-monitor', reason: 'task_failed', errorChars: 'authentication failed with secret-token'.length })}`,
    );
    expect(JSON.stringify(debug.mock.calls)).not.toContain('secret-token');
    expect(realtime.sendBackendContext).toHaveBeenCalledWith(
      '[PROACTIVE_TASK_FAILED] “Watch posture”这项后台监控未能继续运行，请重新设置。',
    );
    expect(realtime.speakToUser).toHaveBeenCalledWith(
      '“Watch posture”这项后台监控未能继续运行，请重新设置。',
    );
    const modelVisible = [
      ...realtime.sendBackendContext.mock.calls,
      ...realtime.speakToUser.mock.calls,
    ].join(' ');
    expect(modelVisible).not.toContain('task-monitor');
    expect(modelVisible).not.toContain('secret-token');

    session.dispose();
  });

  // 【補足】6 つの Proactive ツール（監視作成・実況作成・タイマー作成・更新・キャンセル・一覧）が、
  // snake_case の引数を camelCase に変換してスケジューラの対応メソッドへ委譲されることを確認する。
  // ツール結果（レシート）はスケジューラが返したタスクに基づく確定情報（authoritative）の中国語文で、
  // 内部のタスク ID（task-monitor 等）を含まない（モデルが ID を読み上げないように）。
  it('maps all six Proactive tools and returns authoritative receipts', async () => {
    const harness = createProactiveHarness();
    const { callbacks, realtime, session } = await startSession(undefined, {
      proactive: DEFAULT_PROACTIVE_CONFIG,
      createProactiveScheduler: harness.createScheduler,
    });

    callTool(callbacks, CREATE_PROACTIVE_MONITOR_TOOL_NAME, {
      title: 'Watch posture',
      modalities: ['vision', 'audio'],
      condition: 'The user starts slouching.',
      trigger_response: 'Remind the user to sit upright.',
      repeat: true,
    });
    callTool(callbacks, CREATE_LIVE_NARRATION_TOOL_NAME, {
      title: 'Narrate the workspace',
      modalities: ['vision'],
      narration_focus: 'Meaningful workspace changes.',
      narration_style: 'Brief English narration.',
    });
    callTool(callbacks, CREATE_PROACTIVE_TIMER_TOOL_NAME, {
      title: 'Tea timer',
      duration_sec: 300,
      reminder_text: 'The tea is ready.',
    });
    callTool(callbacks, UPDATE_PROACTIVE_TASK_TOOL_NAME, {
      target_title_contains: 'posture',
      title: 'Watch desk posture',
      modalities: ['vision'],
      condition: 'The user leans too close to the screen.',
      trigger_response: 'Suggest moving back.',
      repeat: false,
    });
    callTool(callbacks, CANCEL_PROACTIVE_TASK_TOOL_NAME, {
      target_title: 'Tea timer',
    });
    callTool(callbacks, LIST_PROACTIVE_TASKS_TOOL_NAME, {});
    await vi.waitFor(() => {
      expect(realtime.submitFunctionOutput).toHaveBeenCalledTimes(6);
    });
    const toolReceipts = realtime.submitFunctionOutput.mock.calls.map(
      ([, output]) => output,
    );

    expect(harness.scheduler.createPerceptionMonitor).toHaveBeenCalledWith({
      title: 'Watch posture',
      modalities: ['vision', 'audio'],
      condition: 'The user starts slouching.',
      triggerResponse: 'Remind the user to sit upright.',
      repeat: true,
    });
    expect(harness.scheduler.createLiveNarration).toHaveBeenCalledWith({
      title: 'Narrate the workspace',
      modalities: ['vision'],
      narrationFocus: 'Meaningful workspace changes.',
      narrationStyle: 'Brief English narration.',
    });
    expect(harness.scheduler.createTimer).toHaveBeenCalledWith({
      title: 'Tea timer',
      durationSec: 300,
      reminderText: 'The tea is ready.',
    });
    expect(harness.scheduler.updateTask).toHaveBeenCalledWith({
      targetTitleContains: 'posture',
      title: 'Watch desk posture',
      modalities: ['vision'],
      condition: 'The user leans too close to the screen.',
      triggerResponse: 'Suggest moving back.',
      repeat: false,
    });
    expect(harness.scheduler.cancelTasks).toHaveBeenCalledWith({
      targetTitle: 'Tea timer',
    });

    expect(toolReceipts).toEqual([
      '画面和声音监控“Watch posture”已启动，条件是“The user starts slouching.”，触发后的回应要求是“Remind the user to sit upright.”，每次独立再次出现都会触发。',
      '画面和声音持续解说“Narrate the workspace”已启动，关注“Meaningful workspace changes.”，只在出现新事件或明显变化时更新。',
      '5分钟后的定时提醒“Tea timer”已启动，提醒内容是“The tea is ready.”。',
      '提醒任务“Watch desk posture”已更新。',
      '提醒任务“Tea timer”已停止。',
      '当前共有2项活动中的提醒任务：画面和声音监控任务“Watch posture”正在监控，条件是“The user starts slouching.”，触发后的回应要求是“Remind the user to sit upright.”，重复监控；定时提醒“Tea timer”正在计时等待，设定时长5分钟，剩余4分钟，提醒内容是“The tea is ready.”。',
    ]);
    expect(toolReceipts.join(' ')).not.toContain('task-monitor');
    expect(toolReceipts.join(' ')).not.toContain('task-timer');

    session.dispose();
  });

  // 【補足】モデルが引数を二重に JSON 文字列化して送ってくる（JSON.stringify(JSON.stringify(args))）ことがあるため、
  // 1 段だけ余分に包まれた引数も受け付けることを確認する。
  it('accepts Proactive arguments wrapped in one extra JSON string', async () => {
    const harness = createProactiveHarness();
    const { callbacks, realtime, session } = await startSession(undefined, {
      proactive: DEFAULT_PROACTIVE_CONFIG,
      createProactiveScheduler: harness.createScheduler,
    });
    const args = {
      title: 'Tea timer',
      duration_sec: 300,
      reminder_text: 'The tea is ready.',
    };

    callbacks.onFunctionCall?.({
      callEpoch: 1,
      responseId: 'double-encoded-arguments',
      callId: 'double-encoded-call',
      name: CREATE_PROACTIVE_TIMER_TOOL_NAME,
      arguments: JSON.stringify(JSON.stringify(args)),
      activeTranscript: [],
    });

    await vi.waitFor(() => {
      expect(realtime.submitFunctionOutput).toHaveBeenCalledOnce();
    });
    expect(harness.scheduler.createTimer).toHaveBeenCalledWith({
      title: 'Tea timer',
      durationSec: 300,
      reminderText: 'The tea is ready.',
    });

    session.dispose();
  });

  // 【補足】対象タイトル（selector）を省略した更新・キャンセルは「直前に作ったタスク（隣接タスク）」を対象とする。
  // その文脈はツール結果の続き（tool_continuation）の応答をまたいでも、次のユーザー由来の応答（direct）まで
  // 有効であることを確認する。例: 監視を作成 → 「繰り返して」で repeat: true → 「やめて」で更新後のタスクをキャンセル。
  it('scopes selector-less mutations to the next genuine direct turn', async () => {
    const harness = createProactiveHarness();
    const { callbacks, realtime, session } = await startSession(undefined, {
      proactive: DEFAULT_PROACTIVE_CONFIG,
      createProactiveScheduler: harness.createScheduler,
    });

    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'direct-create',
      inputItemId: 'input-create',
      authority: 'direct',
    });
    callToolForResponse(
      callbacks,
      'direct-create',
      CREATE_PROACTIVE_MONITOR_TOOL_NAME,
      {
        title: 'Watch posture',
        modalities: ['vision'],
        condition: 'The user starts slouching.',
        trigger_response: 'Remind the user to sit upright.',
        repeat: false,
      },
    );
    await vi.waitFor(() => {
      expect(realtime.submitFunctionOutput).toHaveBeenCalledTimes(1);
    });
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'direct-create',
      inputItemId: 'input-create',
      status: 'completed',
      authority: 'direct',
    });

    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'create-receipt',
      authority: 'tool_continuation',
    });
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'create-receipt',
      status: 'completed',
      authority: 'tool_continuation',
    });

    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'direct-repeat',
      inputItemId: 'input-repeat',
      authority: 'direct',
    });
    callToolForResponse(
      callbacks,
      'direct-repeat',
      UPDATE_PROACTIVE_TASK_TOOL_NAME,
      { repeat: true },
    );
    await vi.waitFor(() => {
      expect(harness.scheduler.updateTask).toHaveBeenCalledOnce();
    });
    expect(harness.scheduler.updateTask).toHaveBeenCalledWith({
      targetTitle: 'Watch posture',
      repeat: true,
    });
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'direct-repeat',
      inputItemId: 'input-repeat',
      status: 'completed',
      authority: 'direct',
    });

    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'direct-cancel',
      inputItemId: 'input-cancel',
      authority: 'direct',
    });
    callToolForResponse(
      callbacks,
      'direct-cancel',
      CANCEL_PROACTIVE_TASK_TOOL_NAME,
      {},
    );
    await vi.waitFor(() => {
      expect(harness.scheduler.cancelTasks).toHaveBeenCalledOnce();
    });
    expect(harness.scheduler.cancelTasks).toHaveBeenCalledWith({
      targetTitle: 'Watch desk posture',
    });

    session.dispose();
  });

  // 【補足】プロバイダーが 1 つのマイク入力（同じ inputItemId）に対する応答を、キャンセル（superseded）された
  // 前置き応答とツール応答に分割することがある。その場合も直前タスクの文脈を失わず、対象省略の更新が
  // 直前に作った監視タスクに適用されることを確認する。
  it('preserves adjacent-task context across a provider-split microphone response', async () => {
    const harness = createProactiveHarness();
    const { callbacks, realtime, session } = await startSession(undefined, {
      proactive: DEFAULT_PROACTIVE_CONFIG,
      createProactiveScheduler: harness.createScheduler,
    });

    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'direct-create-before-split',
      inputItemId: 'input-create-before-split',
      authority: 'direct',
    });
    callToolForResponse(
      callbacks,
      'direct-create-before-split',
      CREATE_PROACTIVE_MONITOR_TOOL_NAME,
      {
        title: 'Watch posture',
        modalities: ['vision'],
        condition: 'The user starts slouching.',
        trigger_response: 'Remind the user to sit upright.',
        repeat: false,
      },
    );
    await vi.waitFor(() => {
      expect(realtime.submitFunctionOutput).toHaveBeenCalledOnce();
    });
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'direct-create-before-split',
      inputItemId: 'input-create-before-split',
      status: 'completed',
      authority: 'direct',
    });

    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'split-preamble',
      inputItemId: 'input-split',
      authority: 'direct',
    });
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'split-preamble',
      status: 'cancelled',
      authority: 'direct',
      cancellationReason: 'superseded',
    });
    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'split-tool',
      inputItemId: 'input-split',
      authority: 'direct',
    });
    callToolForResponse(
      callbacks,
      'split-tool',
      UPDATE_PROACTIVE_TASK_TOOL_NAME,
      { repeat: true },
    );

    await vi.waitFor(() => {
      expect(harness.scheduler.updateTask).toHaveBeenCalledOnce();
    });
    expect(harness.scheduler.updateTask).toHaveBeenCalledWith({
      targetTitle: 'Watch posture',
      repeat: true,
    });
    session.dispose();
  });

  // 【補足】対象省略の更新が不正（repeat: false は対象省略不可）で失敗しても、直前タスクの文脈を消さず、
  // 次の正しい対象省略更新（repeat: true）が直前タスクに適用されることを確認する。エラーのレシート文言も検証する。
  it('preserves adjacent-task context when an implicit mutation fails', async () => {
    const harness = createProactiveHarness();
    const { callbacks, realtime, session } = await startSession(undefined, {
      proactive: DEFAULT_PROACTIVE_CONFIG,
      createProactiveScheduler: harness.createScheduler,
    });

    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'direct-create',
      inputItemId: 'input-create',
      authority: 'direct',
    });
    callToolForResponse(
      callbacks,
      'direct-create',
      CREATE_PROACTIVE_MONITOR_TOOL_NAME,
      {
        title: 'Watch posture',
        modalities: ['vision'],
        condition: 'The user starts slouching.',
        trigger_response: 'Remind the user to sit upright.',
        repeat: false,
      },
    );
    await vi.waitFor(() => {
      expect(realtime.submitFunctionOutput).toHaveBeenCalledTimes(1);
    });
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'direct-create',
      inputItemId: 'input-create',
      status: 'completed',
      authority: 'direct',
    });

    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'direct-invalid-update',
      inputItemId: 'input-invalid-update',
      authority: 'direct',
    });
    callToolForResponse(
      callbacks,
      'direct-invalid-update',
      UPDATE_PROACTIVE_TASK_TOOL_NAME,
      { repeat: false },
    );
    await vi.waitFor(() => {
      expect(realtime.submitFunctionOutput).toHaveBeenCalledTimes(2);
    });
    expect(realtime.submitFunctionOutput.mock.calls[1]?.[1]).toBe(
      '提醒任务未修改。仅对紧邻刚创建的任务设置 repeat=true 时可省略目标；其他修改必须提供 target_title 或 target_title_contains。',
    );
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'direct-invalid-update',
      inputItemId: 'input-invalid-update',
      status: 'completed',
      authority: 'direct',
    });

    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'direct-valid-update',
      inputItemId: 'input-valid-update',
      authority: 'direct',
    });
    callToolForResponse(
      callbacks,
      'direct-valid-update',
      UPDATE_PROACTIVE_TASK_TOOL_NAME,
      { repeat: true },
    );
    await vi.waitFor(() => {
      expect(harness.scheduler.updateTask).toHaveBeenCalledOnce();
    });
    expect(harness.scheduler.updateTask).toHaveBeenCalledWith({
      targetTitle: 'Watch posture',
      repeat: true,
    });

    session.dispose();
  });

  // 【補足】対象省略のキャンセルは引数が完全に空 {} のときだけ許可する。{ all: false } のような余計な引数があると
  // 意図が曖昧なので、キャンセルを実行しないことを確認する（誤って別タスクを止めないための安全策）。
  it('requires selector-less cancel arguments to be exactly empty', async () => {
    const harness = createProactiveHarness();
    const { callbacks, realtime, session } = await startSession(undefined, {
      proactive: DEFAULT_PROACTIVE_CONFIG,
      createProactiveScheduler: harness.createScheduler,
    });

    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'direct-with-context',
      inputItemId: 'input-with-context',
      authority: 'direct',
    });
    callToolForResponse(
      callbacks,
      'direct-with-context',
      CREATE_PROACTIVE_TIMER_TOOL_NAME,
      {
        title: 'Tea timer',
        duration_sec: 300,
        reminder_text: 'The tea is ready.',
      },
    );
    await vi.waitFor(() => {
      expect(realtime.submitFunctionOutput).toHaveBeenCalledTimes(1);
    });
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'direct-with-context',
      inputItemId: 'input-with-context',
      status: 'completed',
      authority: 'direct',
    });

    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'direct-invalid-cancel',
      inputItemId: 'input-invalid-cancel',
      authority: 'direct',
    });
    callToolForResponse(
      callbacks,
      'direct-invalid-cancel',
      CANCEL_PROACTIVE_TASK_TOOL_NAME,
      { all: false },
    );
    await vi.waitFor(() => {
      expect(realtime.submitFunctionOutput).toHaveBeenCalledTimes(2);
    });
    expect(harness.scheduler.cancelTasks).not.toHaveBeenCalled();

    session.dispose();
  });

  // 【補足】「修復（repair）」の基本ケース。モデルが「鍋を見張って、煙が出たら知らせるね」と約束したのに
  // Proactive ツールを呼ばずに応答を終えた場合、LiveSession は requestProactiveRepair で
  // 「該当するツールを 1 つだけ呼べ」という指示と、呼んでよいツール名の一覧を 1 回だけ送ることを確認する。
  // （silent: ユーザーには聞こえない裏方の指示。約束だけして実際は何もしない事態を防ぐ）
  it('requests one silent repair when a completed direct reply promises Proactive work without a tool', async () => {
    const harness = createProactiveHarness();
    const { callbacks, realtime, session } = await startSession(undefined, {
      proactive: DEFAULT_PROACTIVE_CONFIG,
      createProactiveScheduler: harness.createScheduler,
    });

    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'direct-missed-tool',
      inputItemId: 'input-missed-tool',
      authority: 'direct',
    });
    callbacks.onDirectTranscript?.({
      callEpoch: 1,
      responseId: 'direct-missed-tool',
      inputItemId: 'input-missed-tool',
      entries: [
        { role: 'user', text: '帮我盯着锅。' },
        { role: 'assistant', text: '好的，我会一直帮你盯着锅，冒烟就通知你。' },
      ],
    });
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'direct-missed-tool',
      inputItemId: 'input-missed-tool',
      status: 'completed',
      authority: 'direct',
    });

    expect(realtime.requestProactiveRepair).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('只调用一个匹配的提醒工具'),
      [
        CREATE_PROACTIVE_MONITOR_TOOL_NAME,
        CREATE_LIVE_NARRATION_TOOL_NAME,
        CREATE_PROACTIVE_TIMER_TOOL_NAME,
        UPDATE_PROACTIVE_TASK_TOOL_NAME,
        CANCEL_PROACTIVE_TASK_TOOL_NAME,
      ],
    );

    session.dispose();
  });

  // 【補足】修復応答（proactive_repair）はテキストのみで音声を出さないため、Host の通話状態を speaking にしないことを確認する。
  it('keeps the Host out of speaking state for a text-only Proactive repair', async () => {
    const harness = createProactiveHarness();
    const { callbacks, host, session } = await startSession(undefined, {
      proactive: DEFAULT_PROACTIVE_CONFIG,
      createProactiveScheduler: harness.createScheduler,
    });
    host.setCallState.mockClear();

    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'silent-proactive-repair',
      authority: 'proactive_repair',
    });

    expect(host.setCallState).not.toHaveBeenCalledWith(1, 'speaking');
    session.dispose();
  });

  // 【補足】修復の誤検知防止:
  // - ユーザー側の音声認識（ASR）結果に「見張る」と含まれていても、モデルの約束ではないので修復しない。
  // - 応答内で既に Proactive ツールを呼んでいれば、約束は果たされているので修復しない。
  it('does not infer a Proactive repair from ASR or from a response that called a mutation tool', async () => {
    const harness = createProactiveHarness();
    const { callbacks, realtime, session } = await startSession(undefined, {
      proactive: DEFAULT_PROACTIVE_CONFIG,
      createProactiveScheduler: harness.createScheduler,
    });

    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'direct-asr-only',
      inputItemId: 'input-asr-only',
      authority: 'direct',
    });
    callbacks.onInputTranscriptDone?.({
      callEpoch: 1,
      itemId: 'input-asr-only',
      text: '我会一直帮你盯着锅，冒烟就通知你。',
    });
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'direct-asr-only',
      inputItemId: 'input-asr-only',
      status: 'completed',
      authority: 'direct',
    });

    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'direct-with-tool',
      inputItemId: 'input-with-tool',
      authority: 'direct',
    });
    callToolForResponse(
      callbacks,
      'direct-with-tool',
      CREATE_PROACTIVE_TIMER_TOOL_NAME,
      {
        title: 'Tea timer',
        duration_sec: 300,
        reminder_text: 'The tea is ready.',
      },
    );
    callbacks.onDirectTranscript?.({
      callEpoch: 1,
      responseId: 'direct-with-tool',
      inputItemId: 'input-with-tool',
      entries: [
        { role: 'assistant', text: '好的，我会在五分钟后提醒你喝茶。' },
      ],
    });
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'direct-with-tool',
      inputItemId: 'input-with-tool',
      status: 'completed',
      authority: 'direct',
    });

    expect(realtime.requestProactiveRepair).not.toHaveBeenCalled();
    session.dispose();
  });

  // 【補足】モデルが「停止しました」と言っただけの場合、修復で許可するツールは cancel_proactive_task のみに限定する。
  // さらに直前に作成したタスクの文脈を修復応答に引き継ぎ、対象省略の cancel でそのタスクが止まることを確認する。
  it('limits cancel repair to cancel and carries adjacent-task authority into it', async () => {
    const harness = createProactiveHarness();
    const { callbacks, realtime, session } = await startSession(undefined, {
      proactive: DEFAULT_PROACTIVE_CONFIG,
      createProactiveScheduler: harness.createScheduler,
    });

    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'direct-create',
      inputItemId: 'input-create',
      authority: 'direct',
    });
    callToolForResponse(
      callbacks,
      'direct-create',
      CREATE_PROACTIVE_MONITOR_TOOL_NAME,
      {
        title: 'Watch posture',
        modalities: ['vision'],
        condition: 'The user starts slouching.',
        trigger_response: 'Remind the user to sit upright.',
        repeat: false,
      },
    );
    await vi.waitFor(() => {
      expect(realtime.submitFunctionOutput).toHaveBeenCalledTimes(1);
    });
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'direct-create',
      inputItemId: 'input-create',
      status: 'completed',
      authority: 'direct',
    });

    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'direct-cancel-claim',
      inputItemId: 'input-cancel-claim',
      authority: 'direct',
    });
    callbacks.onDirectTranscript?.({
      callEpoch: 1,
      responseId: 'direct-cancel-claim',
      inputItemId: 'input-cancel-claim',
      entries: [{ role: 'assistant', text: '好的，已经停止这个提醒任务了。' }],
    });
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'direct-cancel-claim',
      inputItemId: 'input-cancel-claim',
      status: 'completed',
      authority: 'direct',
    });
    expect(realtime.requestProactiveRepair).toHaveBeenCalledWith(
      expect.stringContaining('只调用cancel_proactive_task'),
      [CANCEL_PROACTIVE_TASK_TOOL_NAME],
    );

    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'cancel-repair',
      authority: 'proactive_repair',
    });
    callToolForResponse(
      callbacks,
      'cancel-repair',
      CANCEL_PROACTIVE_TASK_TOOL_NAME,
      {},
    );
    await vi.waitFor(() => {
      expect(harness.scheduler.cancelTasks).toHaveBeenCalledOnce();
    });
    expect(harness.scheduler.cancelTasks).toHaveBeenCalledWith({
      targetTitle: 'Watch posture',
    });

    session.dispose();
  });

  // 【補足】修復の依頼が失敗（他の応答が進行中）した場合の延期（defer）と破棄:
  // 1. 依頼失敗 → 待機中の tool_continuation 応答が終わったら再依頼する（2 回目の呼び出し）。
  // 2. その後ユーザーが新しく話し始めた（onSpeechStarted）場合、古い修復は意味を失うので破棄し、再依頼しない。
  it('defers a missing-tool repair through a queued tool continuation and drops it on new speech', async () => {
    const harness = createProactiveHarness();
    const { callbacks, realtime, session } = await startSession(undefined, {
      proactive: DEFAULT_PROACTIVE_CONFIG,
      createProactiveScheduler: harness.createScheduler,
    });
    realtime.requestProactiveRepair.mockReturnValueOnce(false);

    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'direct-deferred-repair',
      inputItemId: 'input-deferred-repair',
      authority: 'direct',
    });
    callbacks.onDirectTranscript?.({
      callEpoch: 1,
      responseId: 'direct-deferred-repair',
      inputItemId: 'input-deferred-repair',
      entries: [
        { role: 'assistant', text: '好的，我会一直帮你盯着锅，冒烟就通知你。' },
      ],
    });
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'direct-deferred-repair',
      inputItemId: 'input-deferred-repair',
      status: 'completed',
      authority: 'direct',
    });
    expect(realtime.requestProactiveRepair).toHaveBeenCalledOnce();

    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'queued-tool-continuation',
      authority: 'tool_continuation',
    });
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'queued-tool-continuation',
      status: 'completed',
      authority: 'tool_continuation',
    });
    expect(realtime.requestProactiveRepair).toHaveBeenCalledTimes(2);

    callbacks.onSpeechStarted?.({ callEpoch: 1 });
    callbacks.onInputCommitted?.({ callEpoch: 1, responsePending: true });
    realtime.requestProactiveRepair.mockClear();
    realtime.requestProactiveRepair.mockReturnValueOnce(false);
    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'direct-stale-repair',
      inputItemId: 'input-stale-repair',
      authority: 'direct',
    });
    callbacks.onDirectTranscript?.({
      callEpoch: 1,
      responseId: 'direct-stale-repair',
      inputItemId: 'input-stale-repair',
      entries: [
        { role: 'assistant', text: '我会继续听着，听到咳嗽就提醒你。' },
      ],
    });
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'direct-stale-repair',
      inputItemId: 'input-stale-repair',
      status: 'completed',
      authority: 'direct',
    });
    callbacks.onSpeechStarted?.({ callEpoch: 1 });
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'another-tool-continuation',
      status: 'completed',
      authority: 'tool_continuation',
    });
    expect(realtime.requestProactiveRepair).toHaveBeenCalledOnce();

    session.dispose();
  });

  // 【補足】延期中の修復を待っている間に、ブロックしていた応答自身が Proactive ツール（監視作成）を呼んだら、
  // 約束は果たされたので延期中の修復を取り消す（再依頼しない）ことを確認する。
  it('cancels a deferred repair when the blocking tool continuation performs a Proactive mutation', async () => {
    const harness = createProactiveHarness();
    const { callbacks, realtime, session } = await startSession(undefined, {
      proactive: DEFAULT_PROACTIVE_CONFIG,
      createProactiveScheduler: harness.createScheduler,
    });
    realtime.requestProactiveRepair.mockReturnValueOnce(false);

    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'direct-deferred-before-mutation',
      inputItemId: 'input-deferred-before-mutation',
      authority: 'direct',
    });
    callbacks.onDirectTranscript?.({
      callEpoch: 1,
      responseId: 'direct-deferred-before-mutation',
      inputItemId: 'input-deferred-before-mutation',
      entries: [
        { role: 'assistant', text: '好的，我会一直帮你盯着锅，冒烟就通知你。' },
      ],
    });
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'direct-deferred-before-mutation',
      inputItemId: 'input-deferred-before-mutation',
      status: 'completed',
      authority: 'direct',
    });
    expect(realtime.requestProactiveRepair).toHaveBeenCalledOnce();

    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'continuation-with-mutation',
      authority: 'tool_continuation',
    });
    callToolForResponse(
      callbacks,
      'continuation-with-mutation',
      CREATE_PROACTIVE_MONITOR_TOOL_NAME,
      {
        title: 'Watch the pot',
        modalities: ['vision'],
        condition: 'Smoke becomes visible above the pot.',
        trigger_response: 'Tell the user that the pot is smoking.',
        repeat: false,
      },
    );
    await vi.waitFor(() => {
      expect(harness.scheduler.createPerceptionMonitor).toHaveBeenCalledOnce();
    });
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'continuation-with-mutation',
      status: 'completed',
      authority: 'tool_continuation',
    });

    expect(realtime.requestProactiveRepair).toHaveBeenCalledOnce();
    session.dispose();
  });

  // 【補足】修復応答がツールを呼んだ後、その結果を受けた続きの応答（tool_continuation）が終わるまでは、
  // バックエンドの完了報告（sendBackendContext / speakToUser）を保留することを確認する。
  // 途中で割り込むと、モデルの発話が混ざって不自然になるため。
  it('holds queued backend events until a Proactive repair receipt continuation finishes', async () => {
    const harness = createProactiveHarness();
    const { adaptor, callbacks, realtime, session } = await startSession(
      undefined,
      {
        proactive: DEFAULT_PROACTIVE_CONFIG,
        createProactiveScheduler: harness.createScheduler,
      },
    );
    callTool(callbacks, 'handoff', { task: 'run the tests' });
    await awaitReceipts(realtime, 1);
    realtime.sendBackendContext.mockClear();
    realtime.speakToUser.mockClear();

    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'direct-needing-repair-receipt',
      inputItemId: 'input-needing-repair-receipt',
      authority: 'direct',
    });
    callbacks.onDirectTranscript?.({
      callEpoch: 1,
      responseId: 'direct-needing-repair-receipt',
      inputItemId: 'input-needing-repair-receipt',
      entries: [
        { role: 'assistant', text: '好的，我会一直帮你盯着锅，冒烟就通知你。' },
      ],
    });
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'direct-needing-repair-receipt',
      inputItemId: 'input-needing-repair-receipt',
      status: 'completed',
      authority: 'direct',
    });
    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'repair-with-receipt',
      authority: 'proactive_repair',
    });
    callToolForResponse(
      callbacks,
      'repair-with-receipt',
      CREATE_PROACTIVE_TIMER_TOOL_NAME,
      {
        title: 'Tea timer',
        duration_sec: 300,
        reminder_text: 'The tea is ready.',
      },
    );
    await vi.waitFor(() => {
      expect(realtime.submitFunctionOutput).toHaveBeenCalledTimes(2);
    });
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'repair-with-receipt',
      status: 'completed',
      authority: 'proactive_repair',
    });

    adaptor.queue('s1').push({
      type: 'turn_complete',
      jobRef: 'p1',
      summary: 'all tests pass',
    });
    await delay(30);
    expect(realtime.sendBackendContext).not.toHaveBeenCalled();
    expect(realtime.speakToUser).not.toHaveBeenCalled();

    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'repair-receipt-continuation',
      authority: 'tool_continuation',
    });
    await delay(30);
    expect(realtime.sendBackendContext).not.toHaveBeenCalled();
    expect(realtime.speakToUser).not.toHaveBeenCalled();

    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'repair-receipt-continuation',
      status: 'completed',
      authority: 'tool_continuation',
    });
    await vi.waitFor(() => {
      expect(realtime.sendBackendContext).toHaveBeenCalledOnce();
      expect(realtime.speakToUser).toHaveBeenCalledOnce();
    });

    session.dispose();
  });

  // 【補足】上のテストの保留中にユーザーが話し始めた場合、続きの応答は無効になるので保留を解除し、
  // 溜まっていたバックエンドの完了報告を送ることを確認する（解除しないと報告が永久に届かない）。
  it('releases a Proactive repair receipt hold when new speech invalidates the continuation', async () => {
    const harness = createProactiveHarness();
    const { adaptor, callbacks, realtime, session } = await startSession(
      undefined,
      {
        proactive: DEFAULT_PROACTIVE_CONFIG,
        createProactiveScheduler: harness.createScheduler,
      },
    );
    callTool(callbacks, 'handoff', { task: 'run the tests' });
    await awaitReceipts(realtime, 1);
    realtime.sendBackendContext.mockClear();
    realtime.speakToUser.mockClear();

    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'direct-repair-before-speech',
      inputItemId: 'input-repair-before-speech',
      authority: 'direct',
    });
    callbacks.onDirectTranscript?.({
      callEpoch: 1,
      responseId: 'direct-repair-before-speech',
      inputItemId: 'input-repair-before-speech',
      entries: [
        { role: 'assistant', text: '好的，我会在五分钟后提醒你喝茶。' },
      ],
    });
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'direct-repair-before-speech',
      inputItemId: 'input-repair-before-speech',
      status: 'completed',
      authority: 'direct',
    });
    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'repair-invalidated-by-speech',
      authority: 'proactive_repair',
    });
    callToolForResponse(
      callbacks,
      'repair-invalidated-by-speech',
      CREATE_PROACTIVE_TIMER_TOOL_NAME,
      {
        title: 'Tea timer',
        duration_sec: 300,
        reminder_text: 'The tea is ready.',
      },
    );
    await vi.waitFor(() => {
      expect(realtime.submitFunctionOutput).toHaveBeenCalledTimes(2);
    });
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'repair-invalidated-by-speech',
      status: 'completed',
      authority: 'proactive_repair',
    });

    adaptor.queue('s1').push({
      type: 'turn_complete',
      jobRef: 'p1',
      summary: 'all tests pass',
    });
    await delay(30);
    expect(realtime.sendBackendContext).not.toHaveBeenCalled();
    expect(realtime.speakToUser).not.toHaveBeenCalled();

    callbacks.onSpeechStarted?.({ callEpoch: 1 });
    callbacks.onInputCommitted?.({ callEpoch: 1, responsePending: true });
    await vi.waitFor(() => {
      expect(realtime.sendBackendContext).toHaveBeenCalledOnce();
      expect(realtime.speakToUser).toHaveBeenCalledOnce();
    });

    session.dispose();
  });

  // 【補足】キャンセルまたは失敗した応答は、約束の発話が最後まで届いていない可能性があるため修復の対象にしないことを確認する。
  it('does not repair cancelled or failed direct responses', async () => {
    const harness = createProactiveHarness();
    const { callbacks, realtime, session } = await startSession(undefined, {
      proactive: DEFAULT_PROACTIVE_CONFIG,
      createProactiveScheduler: harness.createScheduler,
    });
    for (const status of ['cancelled', 'failed'] as const) {
      const responseId = `direct-${status}`;
      const inputItemId = `input-${status}`;
      callbacks.onResponseCreated?.({
        callEpoch: 1,
        responseId,
        inputItemId,
        authority: 'direct',
      });
      callbacks.onDirectTranscript?.({
        callEpoch: 1,
        responseId,
        inputItemId,
        entries: [
          {
            role: 'assistant',
            text: '好的，我会一直帮你盯着锅，冒烟就通知你。',
          },
        ],
      });
      callbacks.onResponseDone?.({
        callEpoch: 1,
        responseId,
        inputItemId,
        status,
        authority: 'direct',
      });
    }

    expect(realtime.requestProactiveRepair).not.toHaveBeenCalled();
    session.dispose();
  });

  // 【補足】ユーザーの入力確定（onInputCommitted）より先にモデルの応答（direct）が始まる順序でも、
  // その応答中は Proactive 通知を送らず、応答完了（onResponseDone）後に保留していた通知を送ることを確認する
  // （Proactive の割り込みはユーザーとの会話が一段落してから）。
  it('releases Proactive after a direct response that started before input commit', async () => {
    const harness = createProactiveHarness();
    const { callbacks, realtime, session } = await startSession(undefined, {
      proactive: DEFAULT_PROACTIVE_CONFIG,
      createProactiveScheduler: harness.createScheduler,
    });
    callbacks.onSpeechStarted?.({ callEpoch: 1 });
    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'early-direct',
      authority: 'direct',
    });
    callbacks.onInputCommitted?.({
      callEpoch: 1,
      itemId: 'late-commit',
      responsePending: false,
    });
    harness.options().onEvent({
      taskId: 'task-timer',
      taskGeneration: 1,
      deliveryId: 'late-commit-event',
      event: 'Timer is ready.',
    });
    expect(realtime.respondToProactiveEvent).not.toHaveBeenCalled();
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'early-direct',
      authority: 'direct',
      status: 'completed',
    });
    expect(realtime.respondToProactiveEvent).toHaveBeenCalledExactlyOnceWith(
      'Timer is ready.',
    );
    session.dispose();
  });

  // 【補足】Proactive 通知の配信は先入れ先出し（FIFO）で 1 件ずつ行う。1 件目は
  // 「Host での再生完了（playbackCompleted）」と「モデル応答の完了（response.done）」の両方が揃って初めて
  // 受領（acknowledgeDelivery）とし、それから 2 件目を送る。片方だけ（900ms 待っても）では次へ進まないことを確認する。
  // onOutputAudioDone だけでは Host の出力を終了させない点も検証している。
  it('keeps Proactive events FIFO until playback completes and response.done arrives', async () => {
    const harness = createProactiveHarness();
    const { callbacks, host, realtime, session } = await startSession(
      undefined,
      {
        proactive: DEFAULT_PROACTIVE_CONFIG,
        createProactiveScheduler: harness.createScheduler,
      },
    );
    const first: ProactiveDelivery = {
      taskId: 'task-monitor',
      taskGeneration: 1,
      deliveryId: 'delivery-1',
      event: 'First proactive event',
    };
    const second: ProactiveDelivery = {
      taskId: 'task-timer',
      taskGeneration: 1,
      deliveryId: 'delivery-2',
      event: 'Second proactive event',
    };

    expect(harness.options().onEvent(first)).toBe(true);
    expect(harness.options().onEvent(second)).toBe(true);
    expect(realtime.respondToProactiveEvent).toHaveBeenCalledOnce();
    expect(realtime.respondToProactiveEvent).toHaveBeenCalledWith(first.event);

    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'proactive-1',
      authority: 'proactive',
    });
    expect(harness.scheduler.announcementStarted).toHaveBeenCalledOnce();
    expect(harness.scheduler.announcementStarted).toHaveBeenCalledWith(first);
    callbacks.onOutputAudioDelta?.({
      callEpoch: 1,
      responseId: 'proactive-1',
      audio: new Uint8Array([1, 2]),
    });
    callbacks.onOutputAudioDone?.({
      callEpoch: 1,
      responseId: 'proactive-1',
    });
    expect(host.finishOutputAudio).not.toHaveBeenCalled();

    session.playbackStarted({ epoch: 1 });
    expect(harness.scheduler.announcementStarted).toHaveBeenCalledOnce();
    expect(harness.scheduler.acknowledgeDelivery).not.toHaveBeenCalled();

    session.playbackCompleted({ epoch: 1 });
    expect(harness.scheduler.acknowledgeDelivery).not.toHaveBeenCalled();
    await delay(900);
    expect(realtime.respondToProactiveEvent).toHaveBeenCalledOnce();

    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'proactive-1',
    });
    expect(host.finishOutputAudio).toHaveBeenCalledWith(1);
    expect(
      harness.scheduler.acknowledgeDelivery,
    ).toHaveBeenCalledExactlyOnceWith(first);
    await vi.waitFor(
      () => {
        expect(realtime.respondToProactiveEvent).toHaveBeenCalledTimes(2);
      },
      { timeout: 2_000 },
    );
    expect(realtime.respondToProactiveEvent).toHaveBeenNthCalledWith(
      2,
      second.event,
    );

    session.dispose();
  });

  // 【補足】ユーザーへの通常応答（direct）の音声を再生中に届いた Proactive 通知は、再生が終わるまで保留し、
  // その後 FIFO 順に 1 件ずつ送ることを確認する（会話の返事に通知が被らないように）。
  it('holds queued Proactive events behind active direct playback, then delivers them FIFO', async () => {
    const harness = createProactiveHarness();
    const { callbacks, realtime, session } = await startSession(undefined, {
      proactive: DEFAULT_PROACTIVE_CONFIG,
      createProactiveScheduler: harness.createScheduler,
    });
    const first: ProactiveDelivery = {
      taskId: 'task-monitor',
      taskGeneration: 1,
      deliveryId: 'delivery-after-direct-1',
      event: 'First event queued during the direct answer',
    };
    const second: ProactiveDelivery = {
      taskId: 'task-timer',
      taskGeneration: 1,
      deliveryId: 'delivery-after-direct-2',
      event: 'Second event queued during the direct answer',
    };

    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'direct-playing',
      authority: 'direct',
    });
    callbacks.onOutputAudioDelta?.({
      callEpoch: 1,
      responseId: 'direct-playing',
      audio: new Uint8Array([1, 2]),
    });
    session.playbackStarted({ epoch: 1 });

    expect(harness.options().onEvent(first)).toBe(true);
    expect(harness.options().onEvent(second)).toBe(true);
    expect(realtime.respondToProactiveEvent).not.toHaveBeenCalled();

    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'direct-playing',
      authority: 'direct',
    });
    await delay(900);
    expect(realtime.respondToProactiveEvent).not.toHaveBeenCalled();

    session.playbackCompleted({ epoch: 1 });
    await vi.waitFor(
      () => {
        expect(realtime.respondToProactiveEvent).toHaveBeenCalledOnce();
      },
      { timeout: 2_000 },
    );
    expect(realtime.respondToProactiveEvent).toHaveBeenNthCalledWith(
      1,
      first.event,
    );

    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'proactive-after-direct-1',
      authority: 'proactive',
    });
    callbacks.onOutputAudioDelta?.({
      callEpoch: 1,
      responseId: 'proactive-after-direct-1',
      audio: new Uint8Array([3, 4]),
    });
    session.playbackStarted({ epoch: 1 });
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'proactive-after-direct-1',
      authority: 'proactive',
    });
    await delay(900);
    expect(realtime.respondToProactiveEvent).toHaveBeenCalledOnce();

    session.playbackCompleted({ epoch: 1 });
    await vi.waitFor(
      () => {
        expect(realtime.respondToProactiveEvent).toHaveBeenCalledTimes(2);
      },
      { timeout: 2_000 },
    );
    expect(realtime.respondToProactiveEvent).toHaveBeenNthCalledWith(
      2,
      second.event,
    );

    session.dispose();
  });

  // 【補足】response.done が再生完了より先に届く順序でも、再生完了までは 1 件目を受領扱いにせず、
  // 2 件目も送らないことを確認する（音声がまだ流れている間に次の通知を始めないため）。
  it('keeps the next Proactive event blocked when response.done precedes playback completion', async () => {
    const harness = createProactiveHarness();
    const { callbacks, realtime, session } = await startSession(undefined, {
      proactive: DEFAULT_PROACTIVE_CONFIG,
      createProactiveScheduler: harness.createScheduler,
    });
    const first: ProactiveDelivery = {
      taskId: 'task-monitor',
      taskGeneration: 1,
      deliveryId: 'delivery-1',
      event: 'First proactive event',
    };
    const second: ProactiveDelivery = {
      taskId: 'task-timer',
      taskGeneration: 1,
      deliveryId: 'delivery-2',
      event: 'Second proactive event',
    };

    harness.options().onEvent(first);
    harness.options().onEvent(second);
    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'proactive-1',
      authority: 'proactive',
    });
    session.playbackStarted({ epoch: 1 });
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'proactive-1',
    });

    await delay(900);
    expect(realtime.respondToProactiveEvent).toHaveBeenCalledOnce();
    expect(harness.scheduler.acknowledgeDelivery).not.toHaveBeenCalled();

    session.playbackCompleted({ epoch: 1 });
    expect(harness.scheduler.acknowledgeDelivery).toHaveBeenCalledWith(first);
    await vi.waitFor(
      () => {
        expect(realtime.respondToProactiveEvent).toHaveBeenCalledTimes(2);
      },
      { timeout: 2_000 },
    );
    expect(realtime.respondToProactiveEvent).toHaveBeenNthCalledWith(
      2,
      second.event,
    );

    session.dispose();
  });

  // 【補足】本物の ProactiveScheduler を使い、Host から再生開始/完了の確認（ACK）が来ない場合を再現する。
  // 待ち時間上限（maxWaitTtsSec = 0.05 秒）を過ぎたら 1 件目を失敗扱いにし、応答をキャンセル・出力をクリアして
  // エラーをログに残し、詰まらずに次の通知へ進むことを確認する。
  // structuredClone は既定設定を書き換えないための深いコピー（Java の deep clone に相当）。
  it('fails a Proactive delivery without Host playback ACKs and releases the next FIFO item', async () => {
    const proactive = structuredClone(DEFAULT_PROACTIVE_CONFIG);
    proactive.scheduler.repeat.maxWaitTtsSec = 0.05;
    let scheduler: ProactiveScheduler | undefined;
    const rig = await startSession(undefined, {
      proactive,
      createProactiveScheduler: (options) => {
        scheduler = new ProactiveScheduler(options);
        return scheduler;
      },
    });
    const { callbacks, host, log, realtime, session } = rig;
    if (!scheduler) throw new Error('Proactive scheduler was not created');

    scheduler.createTimer({
      title: 'First timer',
      durationSec: 0.001,
      reminderText: 'First timer finished.',
    });
    scheduler.createTimer({
      title: 'Second timer',
      durationSec: 0.001,
      reminderText: 'Second timer finished.',
    });
    await vi.waitFor(() => {
      expect(realtime.respondToProactiveEvent).toHaveBeenCalledOnce();
    });
    const firstEvent = realtime.respondToProactiveEvent.mock.calls[0]?.[0];

    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'proactive-without-host-ack',
      authority: 'proactive',
    });
    callbacks.onOutputAudioDelta?.({
      callEpoch: 1,
      responseId: 'proactive-without-host-ack',
      audio: new Uint8Array([1, 2]),
    });
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'proactive-without-host-ack',
      status: 'completed',
      authority: 'proactive',
    });

    await delay(20);
    expect(realtime.respondToProactiveEvent).toHaveBeenCalledOnce();
    await vi.waitFor(() => {
      expect(realtime.respondToProactiveEvent).toHaveBeenCalledTimes(2);
    });

    expect(realtime.respondToProactiveEvent.mock.calls[1]?.[0]).not.toBe(
      firstEvent,
    );
    expect(realtime.cancelResponse).toHaveBeenCalledOnce();
    expect(host.clearOutput).toHaveBeenCalledOnce();
    expect(log.write).toHaveBeenCalledWith(
      'error',
      expect.objectContaining({
        source: 'proactive_task',
        message: 'Proactive announcement playback acknowledgement timed out.',
      }),
    );

    session.dispose();
  });

  // 【補足】Proactive 通知の再生中にユーザーが話し始めて出力がクリアされた場合、その通知は失敗ではなく
  // 延期（deferDelivery）とし、ユーザーとのやり取りが終わった後に同じ通知を再送、その後に 2 件目へ進むことを確認する。
  it('retries Proactive playback cleared by user speech after response.done', async () => {
    const harness = createProactiveHarness();
    const { callbacks, realtime, session } = await startSession(undefined, {
      proactive: DEFAULT_PROACTIVE_CONFIG,
      createProactiveScheduler: harness.createScheduler,
    });
    const first: ProactiveDelivery = {
      taskId: 'task-monitor',
      taskGeneration: 1,
      deliveryId: 'delivery-cleared-after-done',
      event: 'First proactive event',
    };
    const second: ProactiveDelivery = {
      taskId: 'task-timer',
      taskGeneration: 1,
      deliveryId: 'delivery-after-cleared',
      event: 'Second proactive event',
    };

    harness.options().onEvent(first);
    harness.options().onEvent(second);
    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'proactive-cleared-after-done',
      authority: 'proactive',
    });
    callbacks.onOutputAudioDelta?.({
      callEpoch: 1,
      responseId: 'proactive-cleared-after-done',
      audio: new Uint8Array([1, 2]),
    });
    session.playbackStarted({ epoch: 1 });
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'proactive-cleared-after-done',
      status: 'completed',
      authority: 'proactive',
    });

    callbacks.onSpeechStarted?.({ callEpoch: 1 });

    expect(harness.scheduler.deferDelivery).toHaveBeenCalledWith(first);
    expect(harness.scheduler.failDelivery).not.toHaveBeenCalled();
    expect(realtime.respondToProactiveEvent).toHaveBeenCalledOnce();

    callbacks.onInputCommitted?.({
      callEpoch: 1,
      itemId: 'input-user',
      responsePending: true,
    });
    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'direct-after-cleared',
      authority: 'direct',
    });
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'direct-after-cleared',
      status: 'completed',
      authority: 'direct',
    });

    expect(realtime.respondToProactiveEvent).toHaveBeenCalledTimes(2);
    expect(realtime.respondToProactiveEvent).toHaveBeenNthCalledWith(
      2,
      first.event,
    );

    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'proactive-retry-after-cleared',
      authority: 'proactive',
    });
    callbacks.onOutputAudioDelta?.({
      callEpoch: 1,
      responseId: 'proactive-retry-after-cleared',
      audio: new Uint8Array([3, 4]),
    });
    session.playbackStarted({ epoch: 1 });
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'proactive-retry-after-cleared',
      status: 'completed',
      authority: 'proactive',
    });
    session.playbackCompleted({ epoch: 1 });
    await vi.waitFor(
      () => {
        expect(realtime.respondToProactiveEvent).toHaveBeenCalledTimes(3);
      },
      { timeout: 2_000 },
    );
    expect(realtime.respondToProactiveEvent).toHaveBeenNthCalledWith(
      3,
      second.event,
    );

    session.dispose();
  });

  // 【補足】出力がクリアされた後に遅れて届いた古い再生開始通知（playbackStarted）を、新しい再生として扱わないことを確認する。
  // 扱ってしまうと、延期した通知の再送が止まってしまう。
  it('ignores a late playback receipt after cleared Proactive output', async () => {
    const harness = createProactiveHarness();
    const { callbacks, realtime, session } = await startSession(undefined, {
      proactive: DEFAULT_PROACTIVE_CONFIG,
      createProactiveScheduler: harness.createScheduler,
    });
    const first: ProactiveDelivery = {
      taskId: 'task-monitor',
      taskGeneration: 1,
      deliveryId: 'delivery-late-playback',
      event: 'First proactive event',
    };
    const second: ProactiveDelivery = {
      taskId: 'task-timer',
      taskGeneration: 1,
      deliveryId: 'delivery-after-late-playback',
      event: 'Second proactive event',
    };

    harness.options().onEvent(first);
    harness.options().onEvent(second);
    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'proactive-before-late-receipt',
      authority: 'proactive',
    });
    callbacks.onOutputAudioDelta?.({
      callEpoch: 1,
      responseId: 'proactive-before-late-receipt',
      audio: new Uint8Array([1, 2]),
    });
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'proactive-before-late-receipt',
      status: 'completed',
      authority: 'proactive',
    });
    callbacks.onSpeechStarted?.({ callEpoch: 1 });

    session.playbackStarted({ epoch: 1 });
    callbacks.onInputCommitted?.({
      callEpoch: 1,
      itemId: 'input-user',
      responsePending: true,
    });
    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'direct-after-late-receipt',
      authority: 'direct',
    });
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'direct-after-late-receipt',
      status: 'completed',
      authority: 'direct',
    });

    expect(realtime.respondToProactiveEvent).toHaveBeenCalledTimes(2);
    expect(realtime.respondToProactiveEvent).toHaveBeenNthCalledWith(
      2,
      first.event,
    );

    session.dispose();
  });

  // 【補足】Proactive 応答が音声を出さずに失敗（status: failed）した場合、その配信を失敗扱い（failDelivery）にして
  // 次の通知を詰まらせずに送ることを確認する。
  it('fails a Proactive response without audio and releases the next FIFO item', async () => {
    const harness = createProactiveHarness();
    const { callbacks, realtime, session } = await startSession(undefined, {
      proactive: DEFAULT_PROACTIVE_CONFIG,
      createProactiveScheduler: harness.createScheduler,
    });
    const first: ProactiveDelivery = {
      taskId: 'task-monitor',
      taskGeneration: 1,
      deliveryId: 'delivery-failed',
      event: 'First proactive event',
    };
    const second: ProactiveDelivery = {
      taskId: 'task-timer',
      taskGeneration: 1,
      deliveryId: 'delivery-after-failure',
      event: 'Second proactive event',
    };

    harness.options().onEvent(first);
    harness.options().onEvent(second);
    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'proactive-failed',
      authority: 'proactive',
    });
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'proactive-failed',
      status: 'failed',
      authority: 'proactive',
    });

    expect(harness.scheduler.failDelivery).toHaveBeenCalledWith(
      first,
      expect.stringContaining('failed'),
    );
    await vi.waitFor(() => {
      expect(realtime.respondToProactiveEvent).toHaveBeenCalledTimes(2);
    });
    expect(realtime.respondToProactiveEvent).toHaveBeenNthCalledWith(
      2,
      second.event,
    );
    expect(harness.scheduler.acknowledgeDelivery).not.toHaveBeenCalled();

    session.dispose();
  });

  // 【補足】再生は先に完了したが、その後に応答が failed で終わったケース。再生完了だけで受領扱いにせず、
  // まず失敗（failDelivery）として確定させてから次の通知へ進むことを確認する。
  it('settles a failed Proactive delivery before releasing an already-drained playback cycle', async () => {
    const harness = createProactiveHarness();
    const { callbacks, realtime, session } = await startSession(undefined, {
      proactive: DEFAULT_PROACTIVE_CONFIG,
      createProactiveScheduler: harness.createScheduler,
    });
    const first: ProactiveDelivery = {
      taskId: 'task-monitor',
      taskGeneration: 1,
      deliveryId: 'delivery-late-failure',
      event: 'First proactive event',
    };
    const second: ProactiveDelivery = {
      taskId: 'task-timer',
      taskGeneration: 1,
      deliveryId: 'delivery-after-late-failure',
      event: 'Second proactive event',
    };

    harness.options().onEvent(first);
    harness.options().onEvent(second);
    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'proactive-late-failure',
      authority: 'proactive',
    });
    callbacks.onOutputAudioDelta?.({
      callEpoch: 1,
      responseId: 'proactive-late-failure',
      audio: new Uint8Array([1, 2]),
    });
    session.playbackStarted({ epoch: 1 });
    session.playbackCompleted({ epoch: 1 });

    expect(harness.scheduler.acknowledgeDelivery).not.toHaveBeenCalled();
    expect(realtime.respondToProactiveEvent).toHaveBeenCalledOnce();

    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'proactive-late-failure',
      status: 'failed',
      authority: 'proactive',
    });

    expect(harness.scheduler.failDelivery).toHaveBeenCalledWith(
      first,
      expect.stringContaining('failed'),
    );
    expect(harness.scheduler.acknowledgeDelivery).not.toHaveBeenCalled();
    await vi.waitFor(
      () => {
        expect(realtime.respondToProactiveEvent).toHaveBeenCalledTimes(2);
      },
      { timeout: 2_000 },
    );
    expect(realtime.respondToProactiveEvent).toHaveBeenNthCalledWith(
      2,
      second.event,
    );

    session.dispose();
  });

  // 【補足】Proactive 応答が completed でも音声が無ければ失敗扱いにする。その後の通常応答（direct）の再生完了を、
  // 誤って前の Proactive 配信の受領（ACK）と取り違えないことも確認する。
  it('fails a completed Proactive response with no audio and never ACKs later direct playback', async () => {
    const harness = createProactiveHarness();
    const { callbacks, session } = await startSession(undefined, {
      proactive: DEFAULT_PROACTIVE_CONFIG,
      createProactiveScheduler: harness.createScheduler,
    });
    const delivery: ProactiveDelivery = {
      taskId: 'task-monitor',
      taskGeneration: 1,
      deliveryId: 'delivery-no-audio',
      event: 'Proactive event without audio',
    };

    harness.options().onEvent(delivery);
    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'proactive-no-audio',
      authority: 'proactive',
    });
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'proactive-no-audio',
      status: 'completed',
      authority: 'proactive',
    });

    expect(harness.scheduler.failDelivery).toHaveBeenCalledWith(
      delivery,
      expect.stringContaining('without audio'),
    );
    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'later-direct',
      authority: 'direct',
    });
    session.playbackStarted({ epoch: 1 });
    session.playbackCompleted({ epoch: 1 });
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'later-direct',
      status: 'completed',
      authority: 'direct',
    });
    expect(
      harness.scheduler.announcementStarted,
    ).toHaveBeenCalledExactlyOnceWith(delivery);
    expect(harness.scheduler.acknowledgeDelivery).not.toHaveBeenCalled();

    session.dispose();
  });

  // 【補足】スピーカーが最初からミュートの場合、音声は Host に送られない（再生 ACK も来ない）。それでも
  // モデルは実際に音声を生成したので、response.done の時点で成功（acknowledgeDelivery）とし、次へ進むことを確認する
  // （ミュート中に永遠に待ち続けないため）。
  it('completes real Proactive audio suppressed by an existing output mute', async () => {
    const harness = createProactiveHarness();
    const { callbacks, host, realtime, session } = await startSession(
      undefined,
      {
        proactive: DEFAULT_PROACTIVE_CONFIG,
        createProactiveScheduler: harness.createScheduler,
      },
    );
    const first: ProactiveDelivery = {
      taskId: 'task-monitor',
      taskGeneration: 1,
      deliveryId: 'delivery-muted',
      event: 'Muted proactive event',
    };
    const second: ProactiveDelivery = {
      taskId: 'task-timer',
      taskGeneration: 1,
      deliveryId: 'delivery-after-muted',
      event: 'Next proactive event',
    };
    host.setOutputMuted(true);

    harness.options().onEvent(first);
    harness.options().onEvent(second);
    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'proactive-muted',
      authority: 'proactive',
    });
    callbacks.onOutputAudioDelta?.({
      callEpoch: 1,
      responseId: 'proactive-muted',
      audio: new Uint8Array([1, 2]),
    });
    expect(host.sendOutputAudio).not.toHaveBeenCalled();
    expect(harness.scheduler.acknowledgeDelivery).not.toHaveBeenCalled();

    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'proactive-muted',
      status: 'completed',
      authority: 'proactive',
    });
    expect(harness.scheduler.acknowledgeDelivery).toHaveBeenCalledWith(first);
    expect(harness.scheduler.failDelivery).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(realtime.respondToProactiveEvent).toHaveBeenCalledTimes(2);
    });
    expect(realtime.respondToProactiveEvent).toHaveBeenNthCalledWith(
      2,
      second.event,
    );

    session.dispose();
  });

  // 【補足】再生中にミュートされた（outputMuted）場合、再生完了は来ないので再生待ちを解除し、
  // response.done で成功扱いにして次の通知へ進むことを確認する。
  it('releases active playback when output is muted and completes after response.done', async () => {
    const harness = createProactiveHarness();
    const { callbacks, host, realtime, session } = await startSession(
      undefined,
      {
        proactive: DEFAULT_PROACTIVE_CONFIG,
        createProactiveScheduler: harness.createScheduler,
      },
    );
    const first: ProactiveDelivery = {
      taskId: 'task-monitor',
      taskGeneration: 1,
      deliveryId: 'delivery-muted-during-playback',
      event: 'Playing proactive event',
    };
    const second: ProactiveDelivery = {
      taskId: 'task-timer',
      taskGeneration: 1,
      deliveryId: 'delivery-after-playback-mute',
      event: 'Next proactive event',
    };

    harness.options().onEvent(first);
    harness.options().onEvent(second);
    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'proactive-playing-at-mute',
      authority: 'proactive',
    });
    callbacks.onOutputAudioDelta?.({
      callEpoch: 1,
      responseId: 'proactive-playing-at-mute',
      audio: new Uint8Array([1, 2]),
    });
    session.playbackStarted({ epoch: 1 });
    host.setOutputMuted(true);
    session.outputMuted({ epoch: 1 });

    expect(harness.scheduler.acknowledgeDelivery).not.toHaveBeenCalled();
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'proactive-playing-at-mute',
      status: 'completed',
      authority: 'proactive',
    });
    expect(harness.scheduler.acknowledgeDelivery).toHaveBeenCalledWith(first);
    expect(harness.scheduler.failDelivery).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(realtime.respondToProactiveEvent).toHaveBeenCalledTimes(2);
    });
    expect(realtime.respondToProactiveEvent).toHaveBeenNthCalledWith(
      2,
      second.event,
    );

    session.dispose();
  });

  // 【補足】response.done 後、残りの音声を再生している途中でミュートされた場合、その時点で受領扱いにして次へ進むことを確認する。
  it('releases a completed Proactive response when its remaining playback is muted', async () => {
    const harness = createProactiveHarness();
    const { callbacks, host, realtime, session } = await startSession(
      undefined,
      {
        proactive: DEFAULT_PROACTIVE_CONFIG,
        createProactiveScheduler: harness.createScheduler,
      },
    );
    const first: ProactiveDelivery = {
      taskId: 'task-monitor',
      taskGeneration: 1,
      deliveryId: 'delivery-response-done-before-mute',
      event: 'Completed response with playback still active',
    };
    const second: ProactiveDelivery = {
      taskId: 'task-timer',
      taskGeneration: 1,
      deliveryId: 'delivery-after-response-done-mute',
      event: 'Next proactive event',
    };

    harness.options().onEvent(first);
    harness.options().onEvent(second);
    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'proactive-response-done-before-mute',
      authority: 'proactive',
    });
    callbacks.onOutputAudioDelta?.({
      callEpoch: 1,
      responseId: 'proactive-response-done-before-mute',
      audio: new Uint8Array([1, 2]),
    });
    session.playbackStarted({ epoch: 1 });
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'proactive-response-done-before-mute',
      status: 'completed',
      authority: 'proactive',
    });

    expect(harness.scheduler.acknowledgeDelivery).not.toHaveBeenCalled();
    expect(realtime.respondToProactiveEvent).toHaveBeenCalledTimes(1);

    host.setOutputMuted(true);
    session.outputMuted({ epoch: 1 });

    expect(harness.scheduler.acknowledgeDelivery).toHaveBeenCalledWith(first);
    await vi.waitFor(() => {
      expect(realtime.respondToProactiveEvent).toHaveBeenCalledTimes(2);
    });
    expect(realtime.respondToProactiveEvent).toHaveBeenNthCalledWith(
      2,
      second.event,
    );

    session.dispose();
  });

  // 【補足】ミュートで前面の音声がクリアされた後に遅れて届いた playbackStarted を「再生中」とみなさず、
  // 新しい Proactive 通知をすぐ送れることを確認する（古い通知で通知が詰まらないように）。
  it('ignores a late playback-start receipt after mute clears foreground audio', async () => {
    const harness = createProactiveHarness();
    const { callbacks, host, realtime, session } = await startSession(
      undefined,
      {
        proactive: DEFAULT_PROACTIVE_CONFIG,
        createProactiveScheduler: harness.createScheduler,
      },
    );
    const delivery: ProactiveDelivery = {
      taskId: 'task-monitor',
      taskGeneration: 1,
      deliveryId: 'delivery-after-late-playback-start',
      event: 'Delivery after muted foreground playback',
    };

    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'direct-before-mute',
      authority: 'direct',
    });
    callbacks.onOutputAudioDelta?.({
      callEpoch: 1,
      responseId: 'direct-before-mute',
      audio: new Uint8Array([1, 2]),
    });
    session.playbackStarted({ epoch: 1 });
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'direct-before-mute',
      status: 'completed',
      authority: 'direct',
    });

    host.setOutputMuted(true);
    session.outputMuted({ epoch: 1 });
    session.playbackStarted({ epoch: 1 });
    harness.options().onEvent(delivery);

    expect(realtime.respondToProactiveEvent).toHaveBeenCalledExactlyOnceWith(
      delivery.event,
    );

    session.dispose();
  });

  it.each(['failed', 'cancelled'] as const)(
    // 【補足】ミュート中の失敗/キャンセル応答を「ミュートだったから成功」と誤判定しないことを確認する。
    'does not turn a %s response into success merely because its audio was muted',
    async (status) => {
      const harness = createProactiveHarness();
      const { callbacks, host, session } = await startSession(undefined, {
        proactive: DEFAULT_PROACTIVE_CONFIG,
        createProactiveScheduler: harness.createScheduler,
      });
      const delivery: ProactiveDelivery = {
        taskId: 'task-monitor',
        taskGeneration: 1,
        deliveryId: `delivery-muted-${status}`,
        event: 'Muted terminal proactive event',
      };
      host.setOutputMuted(true);

      harness.options().onEvent(delivery);
      callbacks.onResponseCreated?.({
        callEpoch: 1,
        responseId: `proactive-muted-${status}`,
        authority: 'proactive',
      });
      callbacks.onOutputAudioDelta?.({
        callEpoch: 1,
        responseId: `proactive-muted-${status}`,
        audio: new Uint8Array([1, 2]),
      });
      callbacks.onResponseDone?.({
        callEpoch: 1,
        responseId: `proactive-muted-${status}`,
        status,
        authority: 'proactive',
      });

      expect(harness.scheduler.acknowledgeDelivery).not.toHaveBeenCalled();
      if (status === 'cancelled') {
        await vi.waitFor(() => {
          expect(harness.scheduler.failDelivery).toHaveBeenCalledOnce();
        });
      }
      expect(harness.scheduler.failDelivery).toHaveBeenCalledWith(
        delivery,
        expect.stringContaining(status === 'failed' ? 'failed' : 'cancelled'),
      );

      session.dispose();
    },
  );

  // 【補足】再生完了後でも応答自体がキャンセルされた（client_cancelled）なら、受領ではなく失敗として扱うことを確認する。
  it('fails a cancelled Proactive response even after playback completed', async () => {
    const harness = createProactiveHarness();
    const { callbacks, session } = await startSession(undefined, {
      proactive: DEFAULT_PROACTIVE_CONFIG,
      createProactiveScheduler: harness.createScheduler,
    });
    const delivery: ProactiveDelivery = {
      taskId: 'task-monitor',
      taskGeneration: 1,
      deliveryId: 'delivery-cancelled-after-playback',
      event: 'Cancelled after its audio drained',
    };

    harness.options().onEvent(delivery);
    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'proactive-cancelled-after-playback',
      authority: 'proactive',
    });
    callbacks.onOutputAudioDelta?.({
      callEpoch: 1,
      responseId: 'proactive-cancelled-after-playback',
      audio: new Uint8Array([1, 2]),
    });
    session.playbackStarted({ epoch: 1 });
    session.playbackCompleted({ epoch: 1 });
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'proactive-cancelled-after-playback',
      status: 'cancelled',
      authority: 'proactive',
      cancellationReason: 'client_cancelled',
    });

    expect(harness.scheduler.acknowledgeDelivery).not.toHaveBeenCalled();
    expect(harness.scheduler.failDelivery).toHaveBeenCalledWith(
      delivery,
      expect.stringContaining('cancelled'),
    );

    session.dispose();
  });

  // 【補足】ユーザーの割り込み（barge-in: 再生中にユーザーが話し出す）で Proactive 応答が中断された場合、
  // その通知は延期（deferDelivery）とし、ユーザーとの会話後に後続の通知より先に再送する（順序を崩さない）ことを確認する。
  it('retries a user-interrupted Proactive delivery before later FIFO items', async () => {
    const harness = createProactiveHarness();
    const { callbacks, realtime, session } = await startSession(undefined, {
      proactive: DEFAULT_PROACTIVE_CONFIG,
      createProactiveScheduler: harness.createScheduler,
    });
    const first: ProactiveDelivery = {
      taskId: 'task-monitor',
      taskGeneration: 1,
      deliveryId: 'delivery-interrupted',
      event: 'First proactive event',
    };
    const second: ProactiveDelivery = {
      taskId: 'task-timer',
      taskGeneration: 1,
      deliveryId: 'delivery-after-interrupt',
      event: 'Second proactive event',
    };

    harness.options().onEvent(first);
    harness.options().onEvent(second);
    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'proactive-interrupted',
      authority: 'proactive',
    });
    callbacks.onOutputAudioDelta?.({
      callEpoch: 1,
      responseId: 'proactive-interrupted',
      audio: new Uint8Array([1, 2]),
    });
    session.playbackStarted({ epoch: 1 });
    callbacks.onSpeechStarted?.({ callEpoch: 1 });
    callbacks.onBargeIn?.({
      callEpoch: 1,
      responseId: 'proactive-interrupted',
    });
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'proactive-interrupted',
      status: 'cancelled',
      authority: 'proactive',
      cancellationReason: 'user_interrupted',
    });

    expect(harness.scheduler.deferDelivery).toHaveBeenCalledWith(first);
    expect(harness.scheduler.failDelivery).not.toHaveBeenCalled();
    expect(realtime.respondToProactiveEvent).toHaveBeenCalledOnce();

    callbacks.onInputCommitted?.({
      callEpoch: 1,
      itemId: 'input-user',
      responsePending: true,
    });
    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'direct-after-interrupt',
      authority: 'direct',
    });
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'direct-after-interrupt',
      status: 'completed',
      authority: 'direct',
    });
    expect(realtime.respondToProactiveEvent).toHaveBeenCalledTimes(2);
    expect(realtime.respondToProactiveEvent).toHaveBeenNthCalledWith(
      2,
      first.event,
    );

    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'proactive-retry',
      authority: 'proactive',
    });
    callbacks.onOutputAudioDelta?.({
      callEpoch: 1,
      responseId: 'proactive-retry',
      audio: new Uint8Array([3, 4]),
    });
    session.playbackStarted({ epoch: 1 });
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'proactive-retry',
      status: 'completed',
      authority: 'proactive',
    });
    session.playbackCompleted({ epoch: 1 });
    await vi.waitFor(
      () => {
        expect(realtime.respondToProactiveEvent).toHaveBeenCalledTimes(3);
      },
      { timeout: 2_000 },
    );
    expect(realtime.respondToProactiveEvent).toHaveBeenNthCalledWith(
      3,
      second.event,
    );

    session.dispose();
  });

  // 【補足】Proactive 応答が理由不明でキャンセルされた直後は、すぐ失敗にせず 250ms の猶予（grace window）を設ける。
  // その間に VAD（Voice Activity Detection: 発話検出）でユーザーの発話が検出されたら「ユーザーの割り込みだった」と判断し、
  // 通知を延期・再送する（失敗にしない）。手順:
  // 1. キャンセル → 猶予待ちのデバッグログ（proactive.cancel_grace_wait）。
  // 2. 15ms 後に発話検出 → deferDelivery と再キュー（proactive.delivery_requeued）。
  // 3. ユーザーとの応答が終わったら 1 件目を再送し、その再生完了後に 2 件目へ進む（FIFO を維持）。
  // 偽タイマーを使うため、startSession の Promise を先に作り advanceTimersByTimeAsync(0) で進めてから await している。
  it('retries a Proactive cancellation followed by VAD within the grace window in FIFO order', async () => {
    const harness = createProactiveHarness();
    vi.useFakeTimers();
    const starting = startSession(undefined, {
      proactive: DEFAULT_PROACTIVE_CONFIG,
      createProactiveScheduler: harness.createScheduler,
    });
    await vi.advanceTimersByTimeAsync(0);
    const { callbacks, host, realtime, session } = await starting;
    const first: ProactiveDelivery = {
      taskId: 'task-monitor',
      taskGeneration: 1,
      deliveryId: 'cancel-before-vad',
      event: 'Interrupted Proactive event',
    };
    const second: ProactiveDelivery = {
      ...first,
      taskId: 'task-timer',
      deliveryId: 'after-cancel-before-vad',
      event: 'Later Proactive event',
    };
    const debug = vi
      .spyOn(LiveLogger.prototype, 'debug')
      .mockImplementation(() => {});
    try {
      harness.options().onEvent(first);
      harness.options().onEvent(second);
      callbacks.onResponseCreated?.({
        callEpoch: 1,
        responseId: 'cancel-before-vad-response',
        authority: 'proactive',
      });
      callbacks.onResponseDone?.({
        callEpoch: 1,
        responseId: 'cancel-before-vad-response',
        authority: 'proactive',
        status: 'cancelled',
      });
      expect(host.finishOutputAudio).toHaveBeenCalledOnce();
      expect(host.states.at(-1)).toBe('listening');
      expect(harness.scheduler.failDelivery).not.toHaveBeenCalled();
      expect(harness.scheduler.deferDelivery).not.toHaveBeenCalled();
      expect(realtime.respondToProactiveEvent).toHaveBeenCalledOnce();
      expect(debug).toHaveBeenCalledWith(
        `proactive.cancel_grace_wait ${JSON.stringify({
          epoch: 1,
          taskId: first.taskId,
          deliveryId: first.deliveryId,
          responseId: 'cancel-before-vad-response',
          graceMs: 250,
        })}`,
      );

      vi.advanceTimersByTime(15);
      callbacks.onSpeechStarted?.({ callEpoch: 1, itemId: 'new-input' });
      expect(harness.scheduler.deferDelivery).toHaveBeenCalledExactlyOnceWith(
        first,
      );
      expect(debug).toHaveBeenCalledWith(
        `proactive.delivery_requeued ${JSON.stringify({
          epoch: 1,
          taskId: first.taskId,
          deliveryId: first.deliveryId,
          reason: 'user_interrupted',
        })}`,
      );
      vi.advanceTimersByTime(250);
      expect(harness.scheduler.failDelivery).not.toHaveBeenCalled();
      expect(realtime.respondToProactiveEvent).toHaveBeenCalledOnce();

      callbacks.onInputCommitted?.({
        callEpoch: 1,
        itemId: 'new-input',
        responsePending: true,
      });
      callbacks.onResponseCreated?.({
        callEpoch: 1,
        responseId: 'new-direct-response',
        authority: 'direct',
      });
      expect(realtime.respondToProactiveEvent).toHaveBeenCalledOnce();
      callbacks.onResponseDone?.({
        callEpoch: 1,
        responseId: 'new-direct-response',
        authority: 'direct',
        status: 'completed',
      });
      expect(realtime.respondToProactiveEvent).toHaveBeenNthCalledWith(
        2,
        first.event,
      );
      expect(realtime.respondToProactiveEvent).not.toHaveBeenCalledWith(
        second.event,
      );
      callbacks.onResponseCreated?.({
        callEpoch: 1,
        responseId: 'retry-response',
        authority: 'proactive',
      });
      callbacks.onOutputAudioDelta?.({
        callEpoch: 1,
        responseId: 'retry-response',
        audio: new Uint8Array([1, 2]),
      });
      session.playbackStarted({ epoch: 1 });
      callbacks.onResponseDone?.({
        callEpoch: 1,
        responseId: 'retry-response',
        authority: 'proactive',
        status: 'completed',
      });
      session.playbackCompleted({ epoch: 1 });
      vi.advanceTimersByTime(800);
      expect(
        harness.scheduler.acknowledgeDelivery,
      ).toHaveBeenCalledExactlyOnceWith(first);
      expect(realtime.respondToProactiveEvent).toHaveBeenNthCalledWith(
        3,
        second.event,
      );
      expect(realtime.commitInputAudio).not.toHaveBeenCalled();
    } finally {
      session.dispose();
      debug.mockRestore();
      vi.useRealTimers();
    }
  });

  // 【補足】猶予の境界値テスト。249ms 時点ではまだ失敗にせず、ちょうど 250ms で失敗（failDelivery）にして
  // 次の通知へ進むこと、その後は二重に失敗/延期しないことを確認する。
  it('fails an unclassified Proactive cancellation after exactly 250 ms without VAD', async () => {
    const harness = createProactiveHarness();
    const { callbacks, realtime, session } = await startSession(undefined, {
      proactive: DEFAULT_PROACTIVE_CONFIG,
      createProactiveScheduler: harness.createScheduler,
    });
    const first: ProactiveDelivery = {
      taskId: 'task-monitor',
      taskGeneration: 1,
      deliveryId: 'cancel-grace-expiry',
      event: 'Cancelled Proactive event',
    };
    const second = {
      ...first,
      deliveryId: 'after-grace-expiry',
      event: 'Next event',
    };
    const debug = vi
      .spyOn(LiveLogger.prototype, 'debug')
      .mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      harness.options().onEvent(first);
      harness.options().onEvent(second);
      callbacks.onResponseCreated?.({
        callEpoch: 1,
        responseId: 'grace-expiry-response',
        authority: 'proactive',
      });
      callbacks.onResponseDone?.({
        callEpoch: 1,
        responseId: 'grace-expiry-response',
        authority: 'proactive',
        status: 'cancelled',
      });
      vi.advanceTimersByTime(249);
      expect(harness.scheduler.failDelivery).not.toHaveBeenCalled();
      expect(realtime.respondToProactiveEvent).toHaveBeenCalledOnce();
      vi.advanceTimersByTime(1);
      expect(harness.scheduler.failDelivery).toHaveBeenCalledExactlyOnceWith(
        first,
        'Foreground Realtime cancelled a Proactive event.',
      );
      expect(debug).toHaveBeenCalledWith(
        `proactive.cancel_grace_expired ${JSON.stringify({
          epoch: 1,
          taskId: first.taskId,
          deliveryId: first.deliveryId,
          responseId: 'grace-expiry-response',
        })}`,
      );
      expect(realtime.respondToProactiveEvent).toHaveBeenNthCalledWith(
        2,
        second.event,
      );
      vi.advanceTimersByTime(1_000);
      expect(harness.scheduler.failDelivery).toHaveBeenCalledOnce();
      expect(harness.scheduler.deferDelivery).not.toHaveBeenCalled();
    } finally {
      session.dispose();
      debug.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each(['playback_completed', 'muted'] as const)(
    // 【補足】猶予中に再生完了やミュートの通知が来ても、キャンセルされた応答を成功（ACK）扱いにせず、猶予満了で失敗にすることを確認する。
    'does not ACK a cancelled Proactive response when %s arrives during cancellation grace',
    async (receipt) => {
      const harness = createProactiveHarness();
      const { callbacks, host, session } = await startSession(undefined, {
        proactive: DEFAULT_PROACTIVE_CONFIG,
        createProactiveScheduler: harness.createScheduler,
      });
      const delivery: ProactiveDelivery = {
        taskId: 'task-monitor',
        taskGeneration: 1,
        deliveryId: `cancel-grace-${receipt}`,
        event: 'Cancelled event',
      };
      vi.useFakeTimers();
      try {
        harness.options().onEvent(delivery);
        callbacks.onResponseCreated?.({
          callEpoch: 1,
          responseId: 'cancel-grace-with-audio',
          authority: 'proactive',
        });
        callbacks.onOutputAudioDelta?.({
          callEpoch: 1,
          responseId: 'cancel-grace-with-audio',
          audio: new Uint8Array([1, 2]),
        });
        session.playbackStarted({ epoch: 1 });
        callbacks.onResponseDone?.({
          callEpoch: 1,
          responseId: 'cancel-grace-with-audio',
          authority: 'proactive',
          status: 'cancelled',
        });
        if (receipt === 'playback_completed')
          session.playbackCompleted({ epoch: 1 });
        else {
          host.setOutputMuted(true);
          session.outputMuted({ epoch: 1 });
        }
        expect(harness.scheduler.acknowledgeDelivery).not.toHaveBeenCalled();
        vi.advanceTimersByTime(250);
        expect(harness.scheduler.acknowledgeDelivery).not.toHaveBeenCalled();
        expect(harness.scheduler.failDelivery).toHaveBeenCalledOnce();
      } finally {
        session.dispose();
        vi.useRealTimers();
      }
    },
  );

  it.each(['client_cancelled', 'superseded'] as const)(
    // 【補足】キャンセル理由が明示されている（client_cancelled / superseded）場合はユーザーの割り込みではないので、
    // 猶予を設けずに即失敗とし、後から発話が来ても再送しないことを確認する。
    'does not delay or retry a Proactive cancellation attributed to %s',
    async (cancellationReason) => {
      const harness = createProactiveHarness();
      const { callbacks, session } = await startSession(undefined, {
        proactive: DEFAULT_PROACTIVE_CONFIG,
        createProactiveScheduler: harness.createScheduler,
      });
      const delivery: ProactiveDelivery = {
        taskId: 'task-monitor',
        taskGeneration: 1,
        deliveryId: cancellationReason,
        event: 'Explicitly cancelled event',
      };
      vi.useFakeTimers();
      try {
        harness.options().onEvent(delivery);
        callbacks.onResponseCreated?.({
          callEpoch: 1,
          responseId: 'explicit-cancel-response',
          authority: 'proactive',
        });
        callbacks.onResponseDone?.({
          callEpoch: 1,
          responseId: 'explicit-cancel-response',
          authority: 'proactive',
          status: 'cancelled',
          cancellationReason,
        });
        expect(harness.scheduler.failDelivery).toHaveBeenCalledOnce();
        callbacks.onSpeechStarted?.({ callEpoch: 1 });
        vi.advanceTimersByTime(250);
        expect(harness.scheduler.deferDelivery).not.toHaveBeenCalled();
        expect(harness.scheduler.failDelivery).toHaveBeenCalledOnce();
      } finally {
        session.dispose();
        vi.useRealTimers();
      }
    },
  );

  it.each(['invalidate', 'dispose', 'stop', 'replace_call'] as const)(
    // 【補足】猶予タイマーが動いている間に、配信の無効化・dispose・通話停止・新しい通話への置き換えが起きたら、
    // タイマーを確実に解除する（vi.getTimerCount() が 0）ことを確認する。解除しないと、終わった通話の
    // タイマーが後で発火して無関係な配信を失敗/延期させてしまう。
    'clears Proactive cancellation grace on %s',
    async (action) => {
      const harness = createProactiveHarness();
      const { callbacks, currentCallbacks, realtime, session } =
        await startSession(undefined, {
          proactive: DEFAULT_PROACTIVE_CONFIG,
          createProactiveScheduler: harness.createScheduler,
        });
      const delivery: ProactiveDelivery = {
        taskId: 'task-monitor',
        taskGeneration: 1,
        deliveryId: `grace-clear-${action}`,
        event: 'Cancelled event',
      };
      vi.useFakeTimers();
      try {
        harness.options().onEvent(delivery);
        callbacks.onResponseCreated?.({
          callEpoch: 1,
          responseId: 'grace-clear-response',
          authority: 'proactive',
        });
        callbacks.onResponseDone?.({
          callEpoch: 1,
          responseId: 'grace-clear-response',
          authority: 'proactive',
          status: 'cancelled',
        });
        expect(vi.getTimerCount()).toBe(1);
        if (action === 'invalidate')
          harness.options().onDeliveryInvalidated?.(delivery);
        else if (action === 'dispose') session.dispose();
        else if (action === 'stop')
          await session.stop({ epoch: 1, callId: 'call-1' });
        else {
          const started = session.start({
            epoch: 2,
            callId: 'replacement-call',
            mode: 'new',
            visualInput: DEFAULT_VISUAL_INPUT,
          });
          await vi.advanceTimersByTimeAsync(0);
          await started;
        }
        expect(vi.getTimerCount()).toBe(0);
        vi.advanceTimersByTime(1_000);
        currentCallbacks().onSpeechStarted?.({
          callEpoch: action === 'replace_call' ? 2 : 1,
        });
        expect(harness.scheduler.failDelivery).not.toHaveBeenCalled();
        expect(harness.scheduler.deferDelivery).not.toHaveBeenCalled();
        expect(harness.scheduler.acknowledgeDelivery).not.toHaveBeenCalled();
        expect(realtime.cancelResponse).not.toHaveBeenCalled();
      } finally {
        session.dispose();
        vi.useRealTimers();
      }
    },
  );

  // 【補足】猶予中に別の応答（direct）が始まったら、その時点で前の配信を失敗として確定させてタイマーを止める。
  // 後で猶予満了の処理が走って、新しい応答の音声を誤ってクリアしないことを確認する。
  it('settles a cancelled Proactive grace before a replacement response without later clearing its audio', async () => {
    const harness = createProactiveHarness();
    const { callbacks, host, realtime, session } = await startSession(
      undefined,
      {
        proactive: DEFAULT_PROACTIVE_CONFIG,
        createProactiveScheduler: harness.createScheduler,
      },
    );
    const first: ProactiveDelivery = {
      taskId: 'task-monitor',
      taskGeneration: 1,
      deliveryId: 'grace-replaced-response',
      event: 'Cancelled event',
    };
    const second = {
      ...first,
      deliveryId: 'after-replaced-response',
      event: 'Next event',
    };
    vi.useFakeTimers();
    try {
      harness.options().onEvent(first);
      harness.options().onEvent(second);
      callbacks.onResponseCreated?.({
        callEpoch: 1,
        responseId: 'cancelled-before-replacement',
        authority: 'proactive',
      });
      callbacks.onResponseDone?.({
        callEpoch: 1,
        responseId: 'cancelled-before-replacement',
        authority: 'proactive',
        status: 'cancelled',
      });
      callbacks.onResponseCreated?.({
        callEpoch: 1,
        responseId: 'replacement-direct',
        authority: 'direct',
      });
      expect(harness.scheduler.failDelivery).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
      expect(realtime.respondToProactiveEvent).toHaveBeenCalledOnce();
      host.clearOutput.mockClear();
      callbacks.onOutputAudioDelta?.({
        callEpoch: 1,
        responseId: 'replacement-direct',
        audio: new Uint8Array([1, 2]),
      });
      vi.advanceTimersByTime(250);
      expect(host.clearOutput).not.toHaveBeenCalled();
      expect(host.states.at(-1)).toBe('speaking');
      expect(harness.scheduler.failDelivery).toHaveBeenCalledOnce();
      expect(realtime.respondToProactiveEvent).toHaveBeenCalledOnce();
    } finally {
      session.dispose();
      vi.useRealTimers();
    }
  });

  // 【補足】Proactive の応答が作られる（response.created）前に、ユーザーの発話でリクエスト自体がキャンセルされた場合も、
  // 延期として扱い、会話後に後続より先に再送することを確認する。
  it('retries a Proactive request cancelled by speech before response.created', async () => {
    const harness = createProactiveHarness();
    const { callbacks, realtime, session } = await startSession(undefined, {
      proactive: DEFAULT_PROACTIVE_CONFIG,
      createProactiveScheduler: harness.createScheduler,
    });
    const first: ProactiveDelivery = {
      taskId: 'task-monitor',
      taskGeneration: 1,
      deliveryId: 'delivery-pending-interrupt',
      event: 'Pending proactive event',
    };
    const second: ProactiveDelivery = {
      taskId: 'task-timer',
      taskGeneration: 1,
      deliveryId: 'delivery-after-pending-interrupt',
      event: 'Later proactive event',
    };

    harness.options().onEvent(first);
    harness.options().onEvent(second);
    callbacks.onSpeechStarted?.({ callEpoch: 1 });
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'cancelled-before-created',
      status: 'cancelled',
      authority: 'proactive',
      cancellationReason: 'user_interrupted',
    });
    expect(harness.scheduler.deferDelivery).toHaveBeenCalledWith(first);

    callbacks.onInputCommitted?.({
      callEpoch: 1,
      itemId: 'input-user',
      responsePending: true,
    });
    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'direct-after-pending-interrupt',
      authority: 'direct',
    });
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'direct-after-pending-interrupt',
      status: 'completed',
      authority: 'direct',
    });

    expect(realtime.respondToProactiveEvent).toHaveBeenCalledTimes(2);
    expect(realtime.respondToProactiveEvent).toHaveBeenNthCalledWith(
      2,
      first.event,
    );
    expect(realtime.respondToProactiveEvent).not.toHaveBeenCalledWith(
      second.event,
    );

    session.dispose();
  });

  // 【補足】スケジューラ側で明示的に無効化（onDeliveryInvalidated: タスクがキャンセルされた等）された配信は、
  // その後応答がキャンセルされても再送しないことを確認する。
  it('does not replay an explicitly cancelled active Proactive delivery', async () => {
    const harness = createProactiveHarness();
    const { callbacks, realtime, session } = await startSession(undefined, {
      proactive: DEFAULT_PROACTIVE_CONFIG,
      createProactiveScheduler: harness.createScheduler,
    });
    const first: ProactiveDelivery = {
      taskId: 'task-monitor',
      taskGeneration: 1,
      deliveryId: 'delivery-explicitly-cancelled',
      event: 'Cancelled proactive event',
    };
    const second: ProactiveDelivery = {
      taskId: 'task-timer',
      taskGeneration: 1,
      deliveryId: 'delivery-after-explicit-cancel',
      event: 'Next proactive event',
    };

    harness.options().onEvent(first);
    harness.options().onEvent(second);
    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'proactive-explicitly-cancelled',
      authority: 'proactive',
    });
    harness.options().onDeliveryInvalidated?.(first);
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'proactive-explicitly-cancelled',
      status: 'cancelled',
      authority: 'proactive',
      cancellationReason: 'client_cancelled',
    });

    expect(realtime.cancelResponse).toHaveBeenCalledOnce();
    expect(harness.scheduler.deferDelivery).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(realtime.respondToProactiveEvent).toHaveBeenCalledTimes(2);
    });
    expect(realtime.respondToProactiveEvent).toHaveBeenNthCalledWith(
      2,
      second.event,
    );

    session.dispose();
  });

  // 【補足】無効化済み配信の応答が作られた瞬間に cancelResponse を呼び、その中で同期的に response.done（cancelled）が
  // 返ってくる（再入: reentrancy）ケース。Host の状態が speaking のまま残らず listening に戻ることを確認する。
  it('keeps the Host listening when invalidation cancels response.created synchronously', async () => {
    const harness = createProactiveHarness();
    const { callbacks, host, realtime, session } = await startSession(
      undefined,
      {
        proactive: DEFAULT_PROACTIVE_CONFIG,
        createProactiveScheduler: harness.createScheduler,
      },
    );
    const delivery: ProactiveDelivery = {
      taskId: 'task-monitor',
      taskGeneration: 1,
      deliveryId: 'delivery-invalidated-before-created',
      event: 'Invalidated before response.created',
    };

    harness.options().onEvent(delivery);
    harness.options().onDeliveryInvalidated?.(delivery);
    realtime.cancelResponse.mockImplementationOnce(() => {
      callbacks.onResponseDone?.({
        callEpoch: 1,
        responseId: 'proactive-invalidated-before-created',
        status: 'cancelled',
        authority: 'proactive',
        cancellationReason: 'client_cancelled',
      });
      return true;
    });

    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'proactive-invalidated-before-created',
      authority: 'proactive',
    });

    expect(realtime.cancelResponse).toHaveBeenCalledOnce();
    expect(host.states.at(-1)).toBe('listening');

    session.dispose();
  });

  // 【補足】ユーザー発話と応答の文字起こし（transcript）は、個別の done コールバックと、まとめて届く
  // onDirectTranscript の両方で通知されるが、セッションログには各 1 回だけ記録する（重複防止）ことを確認する。
  it('logs each transcript once while draining direct transcript delivery', async () => {
    const { callbacks, log } = await startSession();

    callbacks.onInputTranscriptDone?.({
      callEpoch: 1,
      itemId: 'input_1',
      text: 'hello',
    });
    callbacks.onOutputTextDone?.({
      callEpoch: 1,
      responseId: 'resp_1',
      inputItemId: 'input_1',
      text: 'hi',
      source: 'audio_transcript',
    });
    callbacks.onDirectTranscript?.({
      callEpoch: 1,
      responseId: 'resp_1',
      inputItemId: 'input_1',
      entries: [
        { role: 'user', text: 'hello' },
        { role: 'assistant', text: 'hi' },
      ],
    });

    const transcripts = log.write.mock.calls.filter(
      ([type]) => type === 'transcript.user' || type === 'transcript.assistant',
    );
    expect(transcripts).toEqual([
      ['transcript.user', { text: 'hello' }],
      ['transcript.assistant', { text: 'hi' }],
    ]);
  });

  // 【補足】応答テキストの done が来ずに途中（delta）までしか届かなかった場合でも、onDirectTranscript の内容から
  // 部分的な応答をログに残す（direct: true の印付き）ことを確認する。中断された応答の記録を失わないため。
  it('keeps partial direct output that never emitted a done callback', async () => {
    const { callbacks, log } = await startSession();

    callbacks.onInputTranscriptDone?.({
      callEpoch: 1,
      itemId: 'input_1',
      text: 'hello',
    });
    callbacks.onOutputTextDelta?.({
      callEpoch: 1,
      responseId: 'resp_1',
      text: 'partial answer',
      source: 'audio_transcript',
    });
    callbacks.onDirectTranscript?.({
      callEpoch: 1,
      responseId: 'resp_1',
      inputItemId: 'input_1',
      entries: [
        { role: 'user', text: 'hello' },
        { role: 'assistant', text: 'partial answer' },
      ],
    });

    const transcripts = log.write.mock.calls.filter(
      ([type]) => type === 'transcript.user' || type === 'transcript.assistant',
    );
    expect(transcripts).toEqual([
      ['transcript.user', { text: 'hello' }],
      ['transcript.assistant', { text: 'partial answer', direct: true }],
    ]);
  });

  // 【補足】handoff（作業をバックエンドへ委譲するツール）の基本動作:
  // - セッション指定が無ければ既定バックエンドで新しいセッションを作る。
  // - プロンプトの先頭テキストブロックに、タスク本文と直近の音声会話（<recent_voice_context>）を含める
  //   （音声で話した前提をバックエンドのエージェントにも伝えるため）。
  // - レシートは内部 ID ではなく job_1 / session_1 という短いハンドル（handle）で返す。
  it('handoff creates a default session and prompts with the task plus voice context', async () => {
    const { adaptor, callbacks, realtime } = await startSession();

    callTool(callbacks, 'handoff', { task: 'fix tests' }, [
      { role: 'user', text: 'please fix the failing tests' },
    ]);
    const [receipt] = await awaitReceipts(realtime, 1);

    expect(adaptor.createSession).toHaveBeenCalledTimes(1);
    expect(adaptor.prompt).toHaveBeenCalledTimes(1);
    const blocks = adaptor.prompt.mock.calls[0]?.[1];
    expect(blocks).toBeDefined();
    const text = blocks?.[0];
    if (text?.type !== 'text') throw new Error('expected a leading text block');
    expect(text.text).toContain('fix tests');
    expect(text.text).toContain('<recent_voice_context>');
    expect(text.text).toContain('please fix the failing tests');
    expect(receipt).toMatchObject({
      status: 'accepted',
      job: 'job_1',
      session: 'session_1',
    });
  });

  // 【補足】バックエンドが作業中（busy）なら、新しいターンを始めるのではなく、実行中の作業に指示を割り込ませる
  // （steer: true）ことを確認する。
  it('handoff to a busy session steers instead of prompting fresh', async () => {
    const { adaptor, callbacks, realtime } = await startSession();
    adaptor.busy = true;

    callTool(callbacks, 'handoff', { task: 'also run lint' });
    await awaitReceipts(realtime, 1);

    expect(adaptor.prompt.mock.calls[0]?.[2]).toEqual({ steer: true });
  });

  // 【補足】ステアリングが実行中ターンに合流した場合（同じ jobRef が返る）、新しい job を作らず job_1 を再利用し、
  // そのターンの完了で job_1 が終わる（宙に浮いた job が残らない）ことを確認する。
  it('a steer that joined the running turn reuses that job instead of orphaning it', async () => {
    const { adaptor, callbacks, realtime } = await startSession();

    callTool(callbacks, 'handoff', { task: 'run the tests' });
    const [first] = await awaitReceipts(realtime, 1);
    expect(first).toMatchObject({ job: 'job_1', session: 'session_1' });
    adaptor.queue('s1').push({ type: 'turn_started', jobRef: 'p1' });

    // The backend joins the steer to the running turn: same jobRef back.
    // バックエンドがステアリング指示を実行中のターンに合流させる: 同じ jobRef が返ってくる。
    adaptor.busy = true;
    adaptor.promptReceipt = {
      status: 'accepted',
      jobRef: 'p1',
      joinedActiveTurn: true,
      note: 'joined the currently running task',
    };
    callTool(callbacks, 'handoff', { task: 'also run lint' });
    const [, second] = await awaitReceipts(realtime, 2);
    expect(second).toMatchObject({ job: 'job_1', session: 'session_1' });

    // One job only — and the turn's completion retires it.
    // job は 1 つだけ。そしてそのターンの完了で job が終了する。
    adaptor.queue('s1').push({
      type: 'turn_complete',
      jobRef: 'p1',
      summary: 'all done.',
    });
    await vi.waitFor(() => {
      expect(realtime.sendBackendContext).toHaveBeenCalledTimes(1);
    });
    adaptor.busy = false;
    callTool(callbacks, 'session_monitor', { session: 'session_1' });
    const [, , monitor] = await awaitReceipts(realtime, 3);
    expect(monitor).toEqual({
      status: 'ok',
      session: 'session_1',
      state: 'idle',
    });
  });

  // 【補足】appshot ツールで画面を保存すると asset_1 という参照が返る。handoff の input_refs にそれを渡すと、
  // 保存済み画像（PNG）がバックエンドへのプロンプトに画像ブロックとして添付されることを確認する。
  it('handoff attaches appshot-registered assets as image blocks', async () => {
    const { adaptor, callbacks, host, realtime } = await startSession();

    callTool(callbacks, 'appshot', {});
    const [appshotReceipt] = await awaitReceipts(realtime, 1);
    expect(host.captureVisualContext).toHaveBeenCalledWith('call-1', {
      persistAsset: true,
    });
    expect(realtime.submitFunctionOutput).toHaveBeenCalledWith(
      expect.any(Object),
      expect.any(String),
    );
    expect(appshotReceipt).toMatchObject({
      status: 'ok',
      app: 'Safari',
      window: 'Docs',
      asset: 'asset_1',
    });

    callTool(callbacks, 'handoff', {
      task: 'describe this window',
      input_refs: ['asset_1'],
    });
    await awaitReceipts(realtime, 2);

    const blocks = adaptor.prompt.mock.calls[0]?.[1];
    expect(blocks).toHaveLength(2);
    const image = blocks?.[1];
    if (image?.type !== 'image') throw new Error('expected an image block');
    expect(image.mimeType).toBe('image/png');
    expect(image.data.byteLength).toBeGreaterThan(0);
  });

  // 【補足】カメラ画像の appshot も画面と同じ「アセット登録 → asset_N を返す」経路で処理されることを確認する。
  it('returns Camera appshot through the same asset receipt path', async () => {
    const { callbacks, host, realtime } = await startSession(undefined, {
      visualInput: { ...DEFAULT_VISUAL_INPUT, source: 'camera' },
      capture: {
        source: 'camera',
        image: TEST_JPEG,
        width: 1280,
        height: 720,
        screenshotPath: pngPath,
      },
    });

    callTool(callbacks, 'appshot', {});
    const [receipt] = await awaitReceipts(realtime, 1);

    expect(host.captureVisualContext).toHaveBeenCalledWith('call-1', {
      persistAsset: true,
    });
    expect(realtime.submitFunctionOutput).toHaveBeenCalledWith(
      expect.any(Object),
      expect.any(String),
    );
    expect(receipt).toMatchObject({
      status: 'ok',
      source: 'camera',
      width: 1280,
      height: 720,
      asset: 'asset_1',
    });
    expect(receipt).not.toHaveProperty('image_delivery');
  });

  // 【補足】進行中の応答に対するツール結果の送信が拒否された場合、モデルとの状態が食い違うため、
  // エラーをログに残して通話を失敗扱いにし、Realtime 接続を閉じることを確認する。
  it('fails the call when an active Realtime response rejects a tool result', async () => {
    const { callbacks, host, log, realtime } = await startSession();
    realtime.submitFunctionOutput.mockReturnValue(false);
    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'active-tool-response',
      authority: 'direct',
    });
    callToolForResponse(callbacks, 'active-tool-response', 'session_list', {});
    await vi.waitFor(() => {
      expect(host.failCall).toHaveBeenCalledWith(
        1,
        liveMessage('runtime.toolResultFailed'),
      );
    });

    expect(log.write).toHaveBeenCalledWith(
      'error',
      expect.objectContaining({
        source: 'tool_output',
        message: 'Realtime rejected the tool result.',
      }),
    );
    expect(realtime.close).toHaveBeenCalledWith({ discardPendingInput: true });
  });

  // 【補足】session_list ツールが、バックエンドのセッション一覧を短いハンドル（session_N）と状態付きで返すことを確認する。
  // 内部 ID（'a', 'b'）はモデルに見せない。
  it('session_list returns handles and states for backend sessions', async () => {
    const { adaptor, callbacks, realtime } = await startSession();
    adaptor.summaries = [
      {
        handle: { id: 'a', adaptor: 'fake' },
        label: 'One',
        cwd: '/tmp/a',
        state: 'idle',
      },
      { handle: { id: 'b', adaptor: 'fake' }, state: 'busy' },
    ];

    callTool(callbacks, 'session_list', {});
    const [receipt] = await awaitReceipts(realtime, 1);

    expect(receipt).toMatchObject({ status: 'ok' });
    expect(receipt?.['sessions']).toEqual([
      {
        handle: 'session_1',
        backend: 'fake',
        label: 'One',
        cwd: '/tmp/a',
        state: 'idle',
      },
      { handle: 'session_2', backend: 'fake', state: 'busy' },
    ]);
  });

  // 【補足】session_stop は該当 job だけを cancelJob で止め（セッション全体の cancel はしない）、レシートは
  // 「停止中（cancelling）」とする。バックエンドの終了通知後に初めて cancelled と報告されることを確認する。
  it('session_stop targets the exact job and awaits its terminal confirmation', async () => {
    const { adaptor, callbacks, realtime } = await startSession();

    callTool(callbacks, 'handoff', { task: 'long task' });
    await awaitReceipts(realtime, 1);

    callTool(callbacks, 'session_stop', { job: 'job_1' });
    const [, stopReceipt] = await awaitReceipts(realtime, 2);

    expect(adaptor.cancelJob).toHaveBeenCalledExactlyOnceWith(
      { id: 's1', adaptor: 'fake' },
      'p1',
    );
    expect(adaptor.cancel).not.toHaveBeenCalled();
    expect(stopReceipt).toMatchObject({
      status: 'cancelling',
      session: 'session_1',
    });

    adaptor
      .queue('s1')
      .push({ type: 'turn_error', jobRef: 'p1', error: 'cancelled' });
    await delay(10);
    callTool(callbacks, 'session_monitor', { job: 'job_1' });
    const [, , monitorReceipt] = await awaitReceipts(realtime, 3);
    expect(monitorReceipt).toMatchObject({
      job: 'job_1',
      job_state: 'cancelled',
    });
  });

  // 【補足】バックエンドの完了/エラーイベントが、モデルへの文脈（[COMPLETE job_1] / [ERROR job_2]）と、
  // ユーザーへの読み上げ指示（speakToUser）の 2 つとして注入されることを確認する。
  it('injects turn_complete and turn_error events as context plus speech', async () => {
    const { adaptor, callbacks, realtime } = await startSession();

    callTool(callbacks, 'handoff', { task: 'run the tests' });
    await awaitReceipts(realtime, 1);
    const queue = adaptor.queue('s1');

    queue.push({
      type: 'turn_complete',
      jobRef: 'p1',
      summary: 'done: all tests pass',
    });
    await vi.waitFor(() => {
      expect(realtime.sendBackendContext).toHaveBeenCalledTimes(1);
    });
    expect(realtime.sendBackendContext.mock.calls[0]?.[0]).toMatch(
      /^\[COMPLETE job_1\]/,
    );
    expect(realtime.speakToUser).toHaveBeenCalledTimes(1);
    expect(realtime.speakToUser.mock.calls[0]?.[0]).toBe(
      'The task to run the tests finished. done: all tests pass',
    );

    adaptor.promptReceipt = { status: 'accepted', jobRef: 'p2' };
    callTool(callbacks, 'handoff', { task: 'run lint' });
    await awaitReceipts(realtime, 2);
    queue.push({ type: 'turn_error', jobRef: 'p2', error: 'lint exploded' });
    await vi.waitFor(() => {
      expect(realtime.sendBackendContext).toHaveBeenCalledTimes(2);
    });
    expect(realtime.sendBackendContext.mock.calls[1]?.[0]).toMatch(
      /^\[ERROR job_2\]/,
    );
  });

  // 【補足】モデルの発話中はバックエンド結果の注入を止め、Host の再生完了で再開する。このとき、現在の通話（epoch 1）の
  // 再生完了だけを信用し、以前の通話（epoch 0）からの遅れた通知では再開しないことを確認する。
  it('uses only active-epoch Host playback receipts to reopen injection', async () => {
    const { adaptor, callbacks, realtime, session } = await startSession();

    callTool(callbacks, 'handoff', { task: 'watch for changes' });
    await awaitReceipts(realtime, 1);
    const queue = adaptor.queue('s1');

    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'active-response',
      authority: 'direct',
    });
    queue.push({
      type: 'turn_complete',
      jobRef: 'p1',
      summary: 'The watched change finished.',
    });
    await delay(30);
    expect(realtime.speakToUser).not.toHaveBeenCalled();

    session.playbackStarted({ epoch: 1 });
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'active-response',
    });

    await delay(900);
    expect(realtime.speakToUser).not.toHaveBeenCalled();

    // A receipt from an earlier call must not release the queued item.
    // 以前の通話（epoch 0）からの再生完了通知で、待機中の項目を解放してはならない。
    session.playbackCompleted({ epoch: 0 });
    await delay(900);
    expect(realtime.speakToUser).not.toHaveBeenCalled();

    session.playbackCompleted({ epoch: 1 });
    await vi.waitFor(
      () => {
        expect(realtime.speakToUser).toHaveBeenCalledTimes(1);
      },
      { timeout: 2_000 },
    );
    expect(realtime.sendBackendContext).toHaveBeenCalledTimes(1);
  });

  // 【補足】ユーザーが話している最中に届いた完了報告は、発話が止まっただけでは送らず、入力が確定（input commit）した時点で
  // まとめて送ることを確認する（ユーザーの発言とモデルの返答の間に割り込まないため）。
  it('holds backend completion through speech stop and merges it on input commit', async () => {
    const { adaptor, callbacks, realtime } = await startSession();

    callTool(callbacks, 'handoff', { task: 'search the news' });
    await awaitReceipts(realtime, 1);
    callbacks.onSpeechStarted?.({ callEpoch: 1 });
    adaptor.queue('s1').push({
      type: 'turn_complete',
      jobRef: 'p1',
      summary: 'news found',
    });
    await delay(30);

    expect(realtime.sendBackendContext).not.toHaveBeenCalled();
    expect(realtime.speakToUser).not.toHaveBeenCalled();
    callbacks.onSpeechStopped?.({ callEpoch: 1 });
    await delay(30);
    expect(realtime.sendBackendContext).not.toHaveBeenCalled();
    expect(realtime.speakToUser).not.toHaveBeenCalled();

    callbacks.onInputCommitted?.({
      callEpoch: 1,
      itemId: 'input-weather',
      responsePending: true,
    });
    await vi.waitFor(() => {
      expect(realtime.sendBackendContext).toHaveBeenCalledTimes(1);
      expect(realtime.speakToUser).toHaveBeenCalledTimes(1);
    });
  });

  // 【補足】ユーザーの割り込み（barge-in）で応答がキャンセルされた直後、その応答の終了を理由に注入を再開してはならない。
  // 割り込んだ発話の入力が確定してから完了報告を送ることを確認する。
  it('closes injection before an interrupted response is finalized', async () => {
    const { adaptor, callbacks, realtime } = await startSession();

    callTool(callbacks, 'handoff', { task: 'search the news' });
    await awaitReceipts(realtime, 1);
    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'response-old',
      authority: 'direct',
    });
    adaptor.queue('s1').push({
      type: 'turn_complete',
      jobRef: 'p1',
      summary: 'news found',
    });
    await delay(30);

    callbacks.onSpeechStarted?.({ callEpoch: 1, itemId: 'input-weather' });
    callbacks.onBargeIn?.({ callEpoch: 1, responseId: 'response-old' });
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'response-old',
      status: 'cancelled',
    });
    await delay(30);
    expect(realtime.sendBackendContext).not.toHaveBeenCalled();
    expect(realtime.speakToUser).not.toHaveBeenCalled();

    callbacks.onInputCommitted?.({
      callEpoch: 1,
      itemId: 'input-weather',
      responsePending: true,
    });
    await vi.waitFor(() => {
      expect(realtime.sendBackendContext).toHaveBeenCalledTimes(1);
      expect(realtime.speakToUser).toHaveBeenCalledTimes(1);
    });
  });

  // 【補足】バックエンドの権限要求を音声会話へ回し（[PERMISSION req_1] の文脈と読み上げ）、ユーザーの回答を
  // respond_permission 経由でバックエンドへ返す一連の流れを確認する。ストリーム再送時に同じ要求を二重に尋ねないことも検証する。
  it('routes permission requests to the voice and relays the answer back', async () => {
    const { adaptor, callbacks, realtime } = await startSession();

    callTool(callbacks, 'handoff', { task: 'clean tmp' });
    await awaitReceipts(realtime, 1);
    const queue = adaptor.queue('s1');

    queue.push({
      type: 'permission_request',
      requestId: 'r1',
      title: 'Bash: rm -rf /tmp',
      options: PERMISSION_OPTIONS,
    });
    await vi.waitFor(() => {
      expect(realtime.sendBackendContext).toHaveBeenCalledTimes(1);
    });
    expect(realtime.sendBackendContext.mock.calls[0]?.[0]).toContain(
      '[PERMISSION req_1]',
    );
    expect(realtime.speakToUser).toHaveBeenCalledTimes(1);

    // A stream replay/resubscribe must not ask for the same backend request
    // a second time.
    //
    // 日本語
    // ストリームの再送（replay）や再購読が起きても、バックエンドの同じ権限要求を
    // 2 回目として尋ねてはならない。
    adaptor.queue('s1').push({
      type: 'permission_request',
      jobRef: 'p1',
      requestId: 'r1',
      title: 'Bash: rm -rf /tmp',
      options: PERMISSION_OPTIONS,
    });
    await delay(30);
    expect(realtime.speakToUser).toHaveBeenCalledTimes(1);

    callTool(callbacks, 'respond_permission', {
      request_id: 'req_1',
      decision: 'allow',
    });
    const [, respondReceipt] = await awaitReceipts(realtime, 2);

    expect(adaptor.respondPermission).toHaveBeenCalledTimes(1);
    const [, requestId, decision] =
      adaptor.respondPermission.mock.calls[0] ?? [];
    expect(requestId).toBe('r1');
    expect(decision).toBe('allow');
    expect(respondReceipt).toEqual({ status: 'delivered' });
  });

  // 【補足】権限確認の読み上げ（backend_speech）の直後にユーザーが話し始めた場合、権限はまだ未回答なので、
  // ユーザーの入力確定後にもう一度権限確認を読み上げる（再生: replay）ことを確認する。
  it('replays an unresolved permission after the user interrupts its speech', async () => {
    const { adaptor, callbacks, realtime } = await startSession();

    callTool(callbacks, 'handoff', { task: 'clean tmp' });
    await awaitReceipts(realtime, 1);
    adaptor.queue('s1').push({
      type: 'permission_request',
      jobRef: 'p1',
      requestId: 'r1',
      title: 'Bash: rm -rf /tmp',
      options: PERMISSION_OPTIONS,
    });
    await vi.waitFor(() => {
      expect(realtime.speakToUser).toHaveBeenCalledTimes(1);
    });
    realtime.sendBackendContext.mockClear();
    realtime.speakToUser.mockClear();

    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'permission-speech',
      authority: 'backend_speech',
    });
    callbacks.onOutputAudioDelta?.({
      callEpoch: 1,
      responseId: 'permission-speech',
      audio: new Uint8Array(48_000),
    });
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'permission-speech',
    });
    callbacks.onSpeechStarted?.({ callEpoch: 1, itemId: 'input-answer' });
    await delay(30);
    expect(realtime.speakToUser).not.toHaveBeenCalled();

    callbacks.onInputCommitted?.({
      callEpoch: 1,
      itemId: 'input-answer',
      responsePending: true,
    });
    await vi.waitFor(() => {
      expect(realtime.speakToUser).toHaveBeenCalledTimes(1);
    });
    expect(realtime.sendBackendContext.mock.calls[0]?.[0]).toContain(
      '[PERMISSION req_1]',
    );
  });

  // 【補足】権限確認の読み上げ中にユーザーが割り込んだ（barge-in）場合、出力をクリアし、入力確定後に読み上げをやり直すことを確認する。
  it('replays an active permission response after barge-in', async () => {
    const { adaptor, callbacks, host, realtime } = await startSession();

    callTool(callbacks, 'handoff', { task: 'clean tmp' });
    await awaitReceipts(realtime, 1);
    adaptor.queue('s1').push({
      type: 'permission_request',
      jobRef: 'p1',
      requestId: 'r1',
      title: 'Bash: rm -rf /tmp',
      options: PERMISSION_OPTIONS,
    });
    await vi.waitFor(() => {
      expect(realtime.speakToUser).toHaveBeenCalledTimes(1);
    });
    realtime.speakToUser.mockClear();
    host.clearOutput.mockClear();

    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'permission-speech',
      authority: 'backend_speech',
    });
    callbacks.onSpeechStarted?.({ callEpoch: 1, itemId: 'input-answer' });
    callbacks.onBargeIn?.({
      callEpoch: 1,
      responseId: 'permission-speech',
    });
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'permission-speech',
      status: 'cancelled',
    });
    expect(host.clearOutput).toHaveBeenCalledTimes(1);
    expect(realtime.speakToUser).not.toHaveBeenCalled();

    callbacks.onInputCommitted?.({
      callEpoch: 1,
      itemId: 'input-answer',
      responsePending: true,
    });
    await vi.waitFor(() => {
      expect(realtime.speakToUser).toHaveBeenCalledTimes(1);
    });
  });

  // 【補足】権限確認の後、モデルが respond_permission を呼ばずに通常の応答を終えた場合、一定時間後に
  // 能動的に再度確認する（リマインド）ことを確認する。勝手に承認/拒否はしない。
  it('actively reminds after a direct response leaves permission unresolved', async () => {
    const { adaptor, callbacks, realtime } = await startSession();

    callTool(callbacks, 'handoff', { task: 'clean tmp' });
    await awaitReceipts(realtime, 1);
    adaptor.queue('s1').push({
      type: 'permission_request',
      jobRef: 'p1',
      requestId: 'r1',
      title: 'Bash: rm -rf /tmp',
      options: PERMISSION_OPTIONS,
    });
    await vi.waitFor(() => {
      expect(realtime.speakToUser).toHaveBeenCalledTimes(1);
    });
    realtime.speakToUser.mockClear();

    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'direct-without-vote',
      authority: 'direct',
    });
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'direct-without-vote',
      inputItemId: 'input-allow',
    });

    await vi.waitFor(
      () => {
        expect(realtime.speakToUser).toHaveBeenCalledTimes(1);
      },
      { timeout: 2_000 },
    );
    expect(adaptor.respondPermission).not.toHaveBeenCalled();
  });

  // 【補足】リマインドのタイマーが発火して Injector に読み上げが待機している間に、遅れて respond_permission が届いた場合、
  // 待機中のリマインドを取り消し、回答済みの権限を再度尋ねないことを確認する。
  it('cancels a pending reminder when a delayed permission tool call arrives', async () => {
    const { adaptor, callbacks, realtime } = await startSession();

    callTool(callbacks, 'handoff', { task: 'clean tmp' });
    await awaitReceipts(realtime, 1);
    adaptor.queue('s1').push({
      type: 'permission_request',
      jobRef: 'p1',
      requestId: 'r1',
      title: 'Bash: rm -rf /tmp',
      options: PERMISSION_OPTIONS,
    });
    await vi.waitFor(() => {
      expect(realtime.speakToUser).toHaveBeenCalledTimes(1);
    });
    realtime.speakToUser.mockClear();

    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'direct-ack',
      authority: 'direct',
    });
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'direct-ack',
      inputItemId: 'input-allow',
    });
    await delay(500);
    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'direct-tool',
      authority: 'direct',
    });
    // Let the reminder timer fire while the delayed tool response owns the
    // response slot. The ask is now queued in Injector and must be retracted
    // by the delivered vote rather than leaking after response.done.
    //
    // 日本語
    // 遅れて来たツール応答が応答枠（response slot）を占有している間に、リマインドのタイマーを発火させる。
    // この時点でリマインドの読み上げは Injector に積まれており、届いた回答（vote）によって取り消されなければならない。
    // response.done の後に漏れ出て読み上げられてはいけない。
    await delay(600);
    callTool(callbacks, 'respond_permission', {
      request_id: 'req_1',
      decision: 'allow',
    });
    await awaitReceipts(realtime, 2);
    callbacks.onResponseDone?.({
      callEpoch: 1,
      responseId: 'direct-tool',
      inputItemId: 'input-allow',
    });
    await delay(1_100);

    expect(adaptor.respondPermission).toHaveBeenCalledTimes(1);
    expect(realtime.speakToUser).not.toHaveBeenCalled();
  });

  // 【補足】実行中 job_1 の権限要求を、後からキューに入った job_2 の状態として報告しないことを確認する
  // （session_monitor で job_2 は accepted、job_1 だけが waiting_for_permission）。
  it('does not attach an older job permission to a newer queued job', async () => {
    const { adaptor, callbacks, realtime } = await startSession();

    callTool(callbacks, 'handoff', { task: 'first task' });
    await awaitReceipts(realtime, 1);
    adaptor.busy = true;
    adaptor.queue('s1').push({ type: 'turn_started', jobRef: 'p1' });
    adaptor.queue('s1').push({
      type: 'permission_request',
      jobRef: 'p1',
      requestId: 'r1',
      title: 'Bash: first command',
      options: PERMISSION_OPTIONS,
    });
    await vi.waitFor(() => {
      expect(realtime.speakToUser).toHaveBeenCalledTimes(1);
    });

    adaptor.promptReceipt = { status: 'queued', jobRef: 'p2' };
    callTool(callbacks, 'handoff', { task: 'second task' });
    await awaitReceipts(realtime, 2);
    callTool(callbacks, 'session_monitor', { job: 'job_2' });
    callTool(callbacks, 'session_monitor', { job: 'job_1' });
    const [, , second, first] = await awaitReceipts(realtime, 4);

    expect(second).toMatchObject({
      status: 'ok',
      state: 'busy',
      job: 'job_2',
      job_state: 'accepted',
    });
    expect(second?.['pending_permission']).toBeUndefined();
    expect(first).toMatchObject({
      status: 'ok',
      state: 'waiting_for_permission',
      job: 'job_1',
      job_state: 'waiting_for_permission',
      pending_permission: { request_id: 'req_1' },
    });
  });

  // 【補足】未回答の権限要求は session_monitor / session_list で見える。通話を切って再開（resume）したら、
  // その権限確認を再び読み上げ、新しい通話のコールバック（currentCallbacks）から回答できることを確認する。
  it('reports and restores a pending permission across Live calls', async () => {
    const rig = await startSession();
    const { adaptor, callbacks, realtime, session } = rig;

    callTool(callbacks, 'handoff', { task: 'check the weather' });
    await awaitReceipts(realtime, 1);
    adaptor.busy = true;
    adaptor.summaries = [
      {
        handle: { id: 's1', adaptor: adaptor.name },
        label: 'Voice chat',
        state: 'busy',
      },
    ];
    adaptor.queue('s1').push({
      type: 'permission_request',
      jobRef: 'p1',
      requestId: 'r1',
      title: 'curl weather.example',
      options: PERMISSION_OPTIONS,
    });
    await vi.waitFor(() => {
      expect(realtime.speakToUser).toHaveBeenCalledTimes(1);
    });

    callTool(callbacks, 'session_monitor', { job: 'job_1' });
    callTool(callbacks, 'session_list', {});
    const [, monitor, list] = await awaitReceipts(realtime, 3);
    expect(monitor).toMatchObject({
      state: 'waiting_for_permission',
      job_state: 'waiting_for_permission',
      pending_permission: {
        request_id: 'req_1',
        title: 'curl weather.example',
      },
    });
    expect(list?.['sessions']).toEqual([
      expect.objectContaining({
        state: 'waiting_for_permission',
        pending_permission: expect.objectContaining({ request_id: 'req_1' }),
      }),
    ]);

    await session.stop({ epoch: 1, callId: 'call-1' });
    realtime.speakToUser.mockClear();
    await session.start({
      epoch: 2,
      callId: 'call-2',
      mode: 'resume',
      visualInput: DEFAULT_VISUAL_INPUT,
    });
    await vi.waitFor(() => {
      expect(realtime.speakToUser).toHaveBeenCalledTimes(1);
    });

    callTool(rig.currentCallbacks(), 'respond_permission', {
      request_id: 'req_1',
      decision: 'allow',
    });
    const resumedReceipts = await awaitReceipts(realtime, 4);
    expect(resumedReceipts[3]).toEqual({ status: 'delivered' });
    expect(adaptor.respondPermission).toHaveBeenLastCalledWith(
      { id: 's1', adaptor: adaptor.name },
      'r1',
      'allow',
    );
  });

  // 【補足】通話と通話の間（切断中）に届いた権限要求を溜めておき、次の通話開始時に読み上げて回答できることを確認する。
  it('consumes a permission request buffered between Live calls', async () => {
    const rig = await startSession();
    const { adaptor, callbacks, realtime, session } = rig;

    callTool(callbacks, 'handoff', { task: 'check the weather' });
    await awaitReceipts(realtime, 1);
    await session.stop({ epoch: 1, callId: 'call-1' });

    adaptor.queue('s1').push({
      type: 'permission_request',
      requestId: 'r-between',
      title: 'curl weather.example',
      options: PERMISSION_OPTIONS,
    });
    realtime.speakToUser.mockClear();
    await session.start({
      epoch: 2,
      callId: 'call-2',
      mode: 'resume',
      visualInput: DEFAULT_VISUAL_INPUT,
    });

    await vi.waitFor(() => {
      expect(realtime.speakToUser).toHaveBeenCalledTimes(1);
    });
    callTool(rig.currentCallbacks(), 'respond_permission', {
      request_id: 'req_1',
      decision: 'allow',
    });
    const resumedReceipts = await awaitReceipts(realtime, 2);
    expect(resumedReceipts[1]).toEqual({ status: 'delivered' });
    expect(adaptor.respondPermission).toHaveBeenLastCalledWith(
      { id: 's1', adaptor: adaptor.name },
      'r-between',
      'allow',
    );
  });

  // 【補足】切断中に別の場所（画面上など）で解決済みになった権限は、再開時に読み上げず、
  // 「既に他で処理済み（already handled elsewhere）」という文脈だけをモデルに伝えることを確認する。
  it('does not replay a permission resolved while Live was disconnected', async () => {
    const rig = await startSession();
    const { adaptor, callbacks, realtime, session } = rig;

    callTool(callbacks, 'handoff', { task: 'check the weather' });
    await awaitReceipts(realtime, 1);
    adaptor.queue('s1').push({
      type: 'permission_request',
      requestId: 'r1',
      title: 'curl weather.example',
      options: PERMISSION_OPTIONS,
    });
    await vi.waitFor(() => {
      expect(realtime.speakToUser).toHaveBeenCalledTimes(1);
    });
    await session.stop({ epoch: 1, callId: 'call-1' });

    adaptor
      .queue('s1')
      .push({ type: 'permission_resolved', requestId: 'r1', byUs: false });
    realtime.speakToUser.mockClear();
    realtime.sendBackendContext.mockClear();
    await session.start({
      epoch: 2,
      callId: 'call-2',
      mode: 'resume',
      visualInput: DEFAULT_VISUAL_INPUT,
    });
    await delay(30);

    expect(realtime.speakToUser).not.toHaveBeenCalled();
    expect(realtime.sendBackendContext).toHaveBeenCalledOnce();
    expect(realtime.sendBackendContext.mock.calls[0]?.[0]).toContain(
      'already handled elsewhere',
    );
  });

  // 【補足】allow_always で作った常設ルール（standing rule）に基づく自動回答がまだ処理中（Promise 未解決）の間に
  // 通話を再開しても、その権限要求を読み上げたり「権限待ち」と報告したりしないことを確認する。
  // なお live-session.ts では常設ルールによる自動回答は通話中（allowAutoAnswer: context !== undefined）のときだけ許可される。
  // 上の 'records permission requests while hung up without auto-granting a standing rule' は通話なしで処理されるため
  // 自動回答されないが、ここでは r2 が再開後の通話中に処理されるので自動回答（respondPermission の 2 回目）が起きる【推測】。
  it('does not speak while a standing-rule vote is still in flight on resume', async () => {
    const rig = await startSession();
    const { adaptor, callbacks, realtime, session } = rig;

    callTool(callbacks, 'handoff', { task: 'check the weather' });
    await awaitReceipts(realtime, 1);
    adaptor.queue('s1').push({
      type: 'permission_request',
      requestId: 'r1',
      title: 'curl weather.example',
      options: PERMISSION_OPTIONS,
    });
    await vi.waitFor(() => {
      expect(realtime.speakToUser).toHaveBeenCalledTimes(1);
    });
    callTool(callbacks, 'respond_permission', {
      request_id: 'req_1',
      decision: 'allow_always',
    });
    await awaitReceipts(realtime, 2);
    await session.stop({ epoch: 1, callId: 'call-1' });

    let finishAutoVote: (outcome: 'delivered') => void = () => undefined;
    const autoVote = new Promise<'delivered'>((resolve) => {
      finishAutoVote = resolve;
    });
    adaptor.respondPermission.mockImplementationOnce(async () => autoVote);
    adaptor.queue('s1').push({
      type: 'permission_request',
      requestId: 'r2',
      title: 'curl weather.example',
      options: PERMISSION_OPTIONS,
    });
    realtime.speakToUser.mockClear();

    await session.start({
      epoch: 2,
      callId: 'call-2',
      mode: 'resume',
      visualInput: DEFAULT_VISUAL_INPUT,
    });
    expect(realtime.speakToUser).not.toHaveBeenCalled();
    callTool(rig.currentCallbacks(), 'session_monitor', { job: 'job_1' });
    const [, , monitor] = await awaitReceipts(realtime, 3);
    expect(monitor?.['state']).not.toBe('waiting_for_permission');
    expect(monitor?.['pending_permission']).toBeUndefined();

    finishAutoVote('delivered');
    await delay(30);
    expect(adaptor.respondPermission).toHaveBeenCalledTimes(2);
    expect(realtime.speakToUser).not.toHaveBeenCalled();
  });

  // 【補足】respond_permission に補足メモ（note: 「キャッシュのサブフォルダだけ」など）が付いた場合、権限の回答とは別に、
  // その制約を同じセッションへのステアリングプロンプトとして送ることを確認する。
  it('relays a respond_permission note to the backend session after the vote', async () => {
    const { adaptor, callbacks, realtime } = await startSession();

    callTool(callbacks, 'handoff', { task: 'clean tmp' });
    await awaitReceipts(realtime, 1);
    adaptor.queue('s1').push({
      type: 'permission_request',
      requestId: 'r1',
      title: 'Bash: rm -rf /tmp',
      options: PERMISSION_OPTIONS,
    });
    await vi.waitFor(() => {
      expect(realtime.sendBackendContext).toHaveBeenCalledTimes(1);
    });

    adaptor.busy = true;
    callTool(callbacks, 'respond_permission', {
      request_id: 'req_1',
      decision: 'allow',
      note: 'only the cache subfolder',
    });
    const [, respondReceipt] = await awaitReceipts(realtime, 2);

    expect(respondReceipt).toEqual({ status: 'delivered' });
    expect(adaptor.respondPermission).toHaveBeenCalledWith(
      expect.objectContaining({ id: 's1' }),
      'r1',
      'allow',
    );
    // The vote channel has no note field: the constraint rides the prompt
    // path to the same session, steered into the running turn.
    //
    // 日本語
    // 権限回答の経路（vote）にはメモ欄が無いため、制約はプロンプトの経路で同じセッションへ送り、
    // 実行中のターンにステアリングとして割り込ませる。
    expect(adaptor.prompt).toHaveBeenCalledTimes(2);
    const [handle, blocks, opts] = adaptor.prompt.mock.calls[1] ?? [];
    expect(handle).toEqual(expect.objectContaining({ id: 's1' }));
    const text = blocks?.[0];
    if (text?.type !== 'text') throw new Error('expected a text block');
    expect(text.text).toContain('only the cache subfolder');
    expect(text.text).toContain('Bash: rm -rf /tmp');
    expect(opts).toEqual({ steer: true });
  });

  // 【補足】メモ無しの回答では追加のプロンプトを送らないことを確認する。
  it('delivers a note-less respond_permission without a follow-up prompt', async () => {
    const { adaptor, callbacks, realtime } = await startSession();

    callTool(callbacks, 'handoff', { task: 'clean tmp' });
    await awaitReceipts(realtime, 1);
    adaptor.queue('s1').push({
      type: 'permission_request',
      requestId: 'r1',
      title: 'Bash: rm -rf /tmp',
      options: PERMISSION_OPTIONS,
    });
    await vi.waitFor(() => {
      expect(realtime.sendBackendContext).toHaveBeenCalledTimes(1);
    });

    callTool(callbacks, 'respond_permission', {
      request_id: 'req_1',
      decision: 'deny',
    });
    const [, respondReceipt] = await awaitReceipts(realtime, 2);

    expect(respondReceipt).toEqual({ status: 'delivered' });
    // Only the handoff prompt — no constraint relay was needed.
    // handoff のプロンプトだけ。制約を中継する追加プロンプトは不要だった。
    expect(adaptor.prompt).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])(
    // 【補足】注入待ちの権限確認が、読み上げ前に解決された場合（自分の回答でも他所での回答でも）、
    // 待機中の読み上げを取り消すことを確認する。
    'retracts a queued permission ask when resolved (byUs=%s)',
    async (byUs) => {
      const { adaptor, callbacks, realtime } = await startSession();

      callTool(callbacks, 'handoff', { task: 'clean tmp' });
      await awaitReceipts(realtime, 1);
      const queue = adaptor.queue('s1');

      // Close the injection window: a realtime response is in flight.
      // 注入の窓を閉じる: Realtime の応答が進行中の状態にする（この間はバックエンド結果を注入しない）。
      callbacks.onResponseCreated?.({
        callEpoch: 1,
        responseId: 'resp_open',
        authority: 'direct',
      });

      queue.push({
        type: 'permission_request',
        requestId: 'r2',
        title: 'Bash: rm -rf /tmp',
        options: PERMISSION_OPTIONS,
      });
      await delay(30);
      expect(realtime.sendBackendContext).not.toHaveBeenCalled();

      queue.push({ type: 'permission_resolved', requestId: 'r2', byUs });
      await delay(30);

      // Reopen the window: the retracted ask must not surface.
      // 窓を再び開く: 取り消された権限確認が表に出てきてはならない。
      callbacks.onResponseDone?.({ callEpoch: 1, responseId: 'resp_open' });
      await delay(50);
      expect(realtime.sendBackendContext).not.toHaveBeenCalled();
      expect(realtime.speakToUser).not.toHaveBeenCalled();
    },
  );

  // 【補足】ユーザーの割り込み（barge-in）で Host の再生中音声をクリアすることを確認する（モデルが話し続けないように）。
  it('barge-in clears the host output', async () => {
    const { callbacks, host } = await startSession();

    callbacks.onBargeIn?.({ callEpoch: 1, responseId: 'resp_x' });

    expect(host.clearOutput).toHaveBeenCalledTimes(1);
  });

  // 【補足】応答自体は完了（response.done）していても Host 側でまだ音声の残り（tail）を再生中なら、
  // ユーザーが話し始めた時点でそれをクリアすることを確認する。
  it('clears playback tail when speech starts after response.done', async () => {
    const { session, callbacks, host } = await startSession();

    // Playback receipts arrive via coordinator handlers (not realtime
    // callbacks) — call the session methods directly as daemon.ts does.
    //
    // 日本語
    // 再生の通知（playback receipt）は Realtime のコールバックではなく、コーディネーターのハンドラー経由で届く。
    // そのため daemon.ts と同じように、セッションのメソッドを直接呼ぶ。
    session.playbackStarted({ epoch: 1 });
    callbacks.onOutputAudioDelta?.({
      callEpoch: 1,
      responseId: 'resp_tail',
      audio: new Uint8Array(48_000),
    });
    callbacks.onResponseDone?.({ callEpoch: 1, responseId: 'resp_tail' });
    callbacks.onSpeechStarted?.({ callEpoch: 1 });

    expect(host.clearOutput).toHaveBeenCalledTimes(1);
  });

  // 【補足】応答中の割り込みでは、発話開始（speech_started）と barge-in の両方が来るが、出力のクリアは 1 回だけ行い、
  // ログに「再生クリア」「応答キャンセル」を記録することを確認する。
  it('does not clear output twice for active-response barge-in', async () => {
    const { callbacks, host, log } = await startSession();

    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'resp_active',
      authority: 'direct',
    });
    callbacks.onSpeechStarted?.({ callEpoch: 1 });
    callbacks.onBargeIn?.({ callEpoch: 1, responseId: 'resp_active' });

    expect(host.clearOutput).toHaveBeenCalledTimes(1);
    expect(log.write).toHaveBeenCalledWith('playback.cleared', {
      reason: 'speech_started',
    });
    expect(log.write).toHaveBeenCalledWith('response.cancelled', {
      responseId: 'resp_active',
    });
  });

  // 【補足】以下の stop 系テストは「穏やかな停止（graceful drain）」を検証する。進行中の応答が無ければ即座に停止し、Realtime を閉じる。
  it('stop resolves immediately when no response is in flight', async () => {
    const { realtime, session } = await startSession();

    const outcome = await session.stop({ epoch: 1, callId: 'call-1' });

    expect(outcome).toBeUndefined();
    expect(realtime.close).toHaveBeenCalledTimes(1);
  });

  // 【補足】応答の途中で stop した場合は、その応答が終わる（response.done）まで待ってから閉じることを確認する
  // （ユーザーへの返答を途中で切らないため）。
  it('stop waits for the in-flight response to settle', async () => {
    const { callbacks, realtime, session } = await startSession();

    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'resp_1',
      authority: 'direct',
    });

    let settled = false;
    const pending = session
      .stop({ epoch: 1, callId: 'call-1' })
      .then((outcome) => {
        settled = true;
        return outcome;
      });
    await delay(150);
    expect(settled).toBe(false);

    callbacks.onResponseDone?.({ callEpoch: 1, responseId: 'resp_1' });
    await vi.waitFor(
      () => {
        expect(settled).toBe(true);
      },
      { timeout: 3_000, interval: 100 },
    );
    expect(await pending).toBeUndefined();
    expect(realtime.close).toHaveBeenCalledTimes(1);
  });

  // 【補足】ユーザーが話している途中で stop した場合、最後の音声を確定（commitInputAudio）し、その確認（ack）が来たら
  // すぐ停止を完了することを確認する。待機上限（既定 30 秒）まで待ち続けるのはバグ。
  it('stop drain settles on the input-commit ack instead of burning the budget', async () => {
    // Default drain budget: 30 s. The commit ack must settle the stop in
    // milliseconds — resolving only at the deadline is the bug.
    //
    // 日本語
    // 既定のドレイン待機上限は 30 秒。入力確定の ack が来たら数ミリ秒で停止を完了しなければならない。
    // 上限時刻になって初めて完了するのはバグ。
    const { callbacks, realtime, session } = await startSession();

    callbacks.onSpeechStarted?.({ callEpoch: 1 });

    let settled = false;
    const pending = session
      .stop({ epoch: 1, callId: 'call-1' })
      .then((outcome) => {
        settled = true;
        return outcome;
      });
    expect(realtime.commitInputAudio).toHaveBeenCalledTimes(1);
    await delay(150);
    expect(settled).toBe(false);

    callbacks.onInputCommitted?.({ callEpoch: 1, responsePending: true });
    await vi.waitFor(
      () => {
        expect(settled).toBe(true);
      },
      { timeout: 2_000, interval: 50 },
    );
    expect(await pending).toBeUndefined();
    expect(realtime.close).toHaveBeenCalledTimes(1);
  });

  // 【補足】最後の音声の確定送信自体が失敗したら、待たずにすぐエラー（runtime.finalInputCommit）を返すことを確認する。
  it('stop fails fast when the trailing speech cannot be committed', async () => {
    const { callbacks, realtime, session } = await startSession();
    realtime.commitInputAudio.mockReturnValue(false);

    callbacks.onSpeechStarted?.({ callEpoch: 1 });
    const outcome = await session.stop({ epoch: 1, callId: 'call-1' });

    expect(outcome).toEqual({
      error: liveMessage('runtime.finalInputCommit'),
    });
  });

  // 【補足】停止処理中に、確定した最後の発話からモデルの応答が生まれる場合、停止は応答完了まで待つが、
  // 通話状態を speaking に戻さず stopping のまま維持することを確認する。
  it('keeps the call state at stopping when response.created arrives during the drain', async () => {
    const { callbacks, host, session } = await startSession();

    callbacks.onSpeechStarted?.({ callEpoch: 1 });
    let settled = false;
    const pending = session
      .stop({ epoch: 1, callId: 'call-1' })
      .then((outcome) => {
        settled = true;
        return outcome;
      });
    callbacks.onInputCommitted?.({ callEpoch: 1, responsePending: true });

    // semantic_vad create_response: the committed trailing speech spawns a
    // response mid-drain. It must hold the drain open, but never flip the
    // coordinator back to 'speaking' — that would strand the stopping call.
    //
    // 日本語
    // semantic_vad の create_response 設定: 確定した最後の発話から、ドレイン中に応答が生成される。
    // その応答はドレインを開いたまま待たせるべきだが、コーディネーターの状態を 'speaking' に戻しては
    // ならない。戻すと停止中の通話が宙ぶらりんになる。
    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'resp_tail',
      authority: 'direct',
    });
    expect(host.states[host.states.length - 1]).toBe('stopping');
    await delay(150);
    expect(settled).toBe(false);

    callbacks.onResponseDone?.({ callEpoch: 1, responseId: 'resp_tail' });
    await vi.waitFor(
      () => {
        expect(settled).toBe(true);
      },
      { timeout: 2_000, interval: 50 },
    );
    expect(await pending).toBeUndefined();
    expect(host.states).not.toContain('speaking');
  });

  // 【補足】エラー文を読み上げ用に「最初の文」で切り詰めるとき、パスや IP アドレス内のピリオド（.qwen-live, 10.0.0.1）を
  // 文末と誤認して途中で切らないことを確認する。
  it('speaks error strings with mid-token periods untruncated', async () => {
    const { adaptor, callbacks, realtime } = await startSession();

    callTool(callbacks, 'handoff', { task: 'read config' });
    await awaitReceipts(realtime, 1);
    const queue = adaptor.queue('s1');

    queue.push({
      type: 'turn_error',
      jobRef: 'p1',
      error: 'ENOENT: open /home/user/.qwen-live/config.json',
    });
    await vi.waitFor(() => {
      expect(realtime.speakToUser).toHaveBeenCalledTimes(1);
    });
    expect(realtime.speakToUser.mock.calls[0]?.[0]).toContain(
      '/home/user/.qwen-live/config.json',
    );

    adaptor.promptReceipt = { status: 'accepted', jobRef: 'p2' };
    callTool(callbacks, 'handoff', { task: 'check connection' });
    await awaitReceipts(realtime, 2);
    queue.push({
      type: 'turn_error',
      jobRef: 'p2',
      error: 'Connection refused: 10.0.0.1:4170',
    });
    await vi.waitFor(() => {
      expect(realtime.speakToUser).toHaveBeenCalledTimes(2);
    });
    expect(realtime.speakToUser.mock.calls[1]?.[0]).toContain('10.0.0.1:4170');
  });

  // 【補足】長い中国語/日本語（CJK）の要約では、句点「。」の後に空白が無くても文を区切り、最後の文を完全な形で読み上げることを確認する。
  it('speaks the closing sentence of a long CJK summary', async () => {
    const { adaptor, callbacks, realtime } = await startSession();

    callTool(callbacks, 'handoff', { task: '跑测试' });
    await awaitReceipts(realtime, 1);

    // >200 chars, multiple sentences, no whitespace after 。 (standard CJK
    // typography): the spoken line must be the LAST sentence, complete.
    //
    // 日本語
    // 200 文字超、複数の文、「。」の後に空白なし（CJK の標準的な組版）:
    // 読み上げる行は最後の文で、しかも途中で切れていない完全な形でなければならない。
    const body = `${'任务进行中'.repeat(50)}。`;
    const closing = '所有测试都通过了。';
    adaptor.queue('s1').push({
      type: 'turn_complete',
      jobRef: 'p1',
      summary: `${body}${closing}`,
    });
    await vi.waitFor(() => {
      expect(realtime.speakToUser).toHaveBeenCalledTimes(1);
    });
    expect(realtime.speakToUser.mock.calls[0]?.[0]).toBe(
      `The task to 跑测试 finished. ${closing}`,
    );
  });

  // 【補足】ResubscribeAdaptor を使い、バックエンドのイベントストリームが session_closed なしに切れた
  // （デーモン再起動、SSE 接続断など）場合、再購読して 2 本目のストリームのイベントを受け取れることを確認する。
  // 第 3 引数の 10_000 はこのテスト個別のタイムアウト（ミリ秒）。
  it('resubscribes after the event stream ends without session_closed', async () => {
    const adaptor = new ResubscribeAdaptor();
    const { callbacks, realtime } = await startSession(adaptor);

    callTool(callbacks, 'handoff', { task: 'long task' });
    await awaitReceipts(realtime, 1);
    expect(adaptor.eventsCalls).toBe(1);

    // The stream drops without a session_closed (daemon restart, broken
    // SSE connection) — the session must not go permanently unobserved.
    //
    // 日本語
    // session_closed なしにストリームが切れる（デーモンの再起動、SSE 接続の断絶など）。
    // このときセッションが永久に監視されない状態になってはならない。
    adaptor.streams[0]?.end();
    adaptor.streams[1]?.push({
      type: 'turn_complete',
      jobRef: 'p1',
      summary: 'all tests pass.',
    });

    await vi.waitFor(
      () => {
        expect(realtime.sendBackendContext).toHaveBeenCalledTimes(1);
      },
      { timeout: 5_000, interval: 100 },
    );
    expect(realtime.sendBackendContext.mock.calls[0]?.[0]).toMatch(
      /^\[COMPLETE job_1\]/,
    );
    expect(adaptor.eventsCalls).toBe(2);
  }, 10_000);

  // 【補足】マイク音声フレームは通常 Realtime へ転送するが、停止処理中は転送しない（戻り値は true のまま）ことを確認する。
  it('pushAudio forwards frames to realtime but not while stopping', async () => {
    const { callbacks, realtime, session } = await startSession();

    const frame = Buffer.from([1, 2]);
    expect(
      session.pushAudio({ epoch: 1, callId: 'call-1', pcm16: frame }),
    ).toBe(true);
    expect(realtime.pushAudio).toHaveBeenCalledTimes(1);
    expect(realtime.pushAudio).toHaveBeenCalledWith(frame);

    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'resp_1',
      authority: 'direct',
    });
    const stopPending = session.stop({ epoch: 1, callId: 'call-1' });

    expect(
      session.pushAudio({ epoch: 1, callId: 'call-1', pcm16: frame }),
    ).toBe(true);
    expect(realtime.pushAudio).toHaveBeenCalledTimes(1);

    callbacks.onResponseDone?.({ callEpoch: 1, responseId: 'resp_1' });
    await stopPending;
  });

  // 【補足】ライブ配信モードの画像フレームは、最初の音声が送られるまでは最新の 1 枚だけ保持し、音声の後に送る
  // （Realtime API は音声より先に画像を受け付けないため【推測】）。その後は即時転送し、停止中や古い epoch の
  // フレームは送らないことを確認する。invocationCallOrder は呼び出し順序の比較に使う vitest のモック情報。
  it('queues the latest live frame until audio starts, then forwards active frames', async () => {
    const { callbacks, realtime, session } = await startSession();
    const image = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');
    const newerImage = Buffer.from([0xff, 0xd8, 1, 0xff, 0xd9]).toString(
      'base64',
    );

    session.setVisualSettings({
      epoch: 1,
      callId: 'call-1',
      visualInput: { ...DEFAULT_VISUAL_INPUT, mode: 'live-feed' },
    });
    expect(
      session.pushImage({
        epoch: 1,
        callId: 'call-1',
        source: 'screen',
        image,
      }),
    ).toBe(true);
    expect(
      session.pushImage({
        epoch: 1,
        callId: 'call-1',
        source: 'screen',
        image: newerImage,
      }),
    ).toBe(true);
    expect(realtime.pushImage).not.toHaveBeenCalled();

    const audio = Buffer.from([1, 0]);
    expect(
      session.pushAudio({ epoch: 1, callId: 'call-1', pcm16: audio }),
    ).toBe(true);
    expect(realtime.pushAudio).toHaveBeenCalledWith(audio);
    expect(realtime.pushImage).toHaveBeenCalledWith(newerImage);
    expect(realtime.pushAudio.mock.invocationCallOrder[0]).toBeLessThan(
      realtime.pushImage.mock.invocationCallOrder[0] ?? 0,
    );

    expect(
      session.pushImage({
        epoch: 1,
        callId: 'call-1',
        source: 'screen',
        image,
      }),
    ).toBe(true);
    expect(realtime.pushImage).toHaveBeenLastCalledWith(image);

    callbacks.onResponseCreated?.({
      callEpoch: 1,
      responseId: 'resp_1',
      authority: 'direct',
    });
    const stopPending = session.stop({ epoch: 1, callId: 'call-1' });
    expect(
      session.pushImage({
        epoch: 1,
        callId: 'call-1',
        source: 'screen',
        image,
      }),
    ).toBe(true);
    expect(
      session.pushImage({
        epoch: 0,
        callId: 'old-call',
        source: 'screen',
        image,
      }),
    ).toBe(true);
    expect(realtime.pushImage).toHaveBeenCalledTimes(2);

    callbacks.onResponseDone?.({ callEpoch: 1, responseId: 'resp_1' });
    await stopPending;
  });

  // 【補足】視覚入力のソース/モードを変えると、[VISUAL_INPUT] の文脈として（読み上げなしで）モデルに伝えることを確認する。
  it('forwards Source and Mode changes as silent realtime context', async () => {
    const { realtime, session } = await startSession();

    session.setVisualSettings({
      epoch: 1,
      callId: 'call-1',
      visualInput: {
        ...DEFAULT_VISUAL_INPUT,
        source: 'camera',
        mode: 'live-feed',
      },
    });
    session.setVisualSettings({
      epoch: 1,
      callId: 'call-1',
      visualInput: DEFAULT_VISUAL_INPUT,
    });

    expect(realtime.sendBackendContext).toHaveBeenNthCalledWith(
      1,
      '[VISUAL_INPUT] source=camera mode=live-feed.',
    );
    expect(realtime.sendBackendContext).toHaveBeenNthCalledWith(
      2,
      '[VISUAL_INPUT] source=screen mode=on-demand.',
    );
  });

  // 【補足】Realtime 接続の確立待ちの間に視覚設定が変わった場合、接続完了後に最新の設定をモデルへ伝えることを確認する
  // （接続前の変更を取りこぼさないため）。openRealtime を手動解決の Promise にしてタイミングを制御している。
  it('forwards the latest visual settings after a connection-time change', async () => {
    const adaptor = new FakeAdaptor();
    const host = createFakeHost({
      source: 'screen',
      image: TEST_JPEG,
      width: 1280,
      height: 720,
      appName: 'Safari',
      accessibilityText: 'visible text',
      screenshotPath: pngPath,
    });
    const realtime = createFakeRealtime();
    let resolveRealtime: ((session: QwenRealtimeSession) => void) | undefined;
    const openRealtime: typeof openQwenRealtimeSession = () =>
      new Promise((resolve) => {
        resolveRealtime = resolve;
      });
    const session = new LiveSession({
      host,
      registry: new BackendRegistry([{ adaptor, isDefault: true }]),
      realtime: {
        endpoint: 'https://dashscope.example.com',
        model: 'qwen-omni-turbo-realtime',
      },
      log: { write: vi.fn(), close: async () => {} } as unknown as SessionLog,
      openRealtime,
    });
    const started = session.start({
      epoch: 1,
      callId: 'call-1',
      mode: 'new',
      visualInput: DEFAULT_VISUAL_INPUT,
    });
    session.setVisualSettings({
      epoch: 1,
      callId: 'call-1',
      visualInput: {
        ...DEFAULT_VISUAL_INPUT,
        source: 'camera',
        mode: 'live-feed',
      },
    });

    resolveRealtime?.(realtime as unknown as QwenRealtimeSession);
    await started;

    expect(realtime.sendBackendContext).toHaveBeenCalledWith(
      '[VISUAL_INPUT] source=camera mode=live-feed.',
    );
  });

  // 【補足】バックエンドが 2 つ（serve と acp）ある場合、session_create は指定バックエンドで作成し、session_list は両方を
  // まとめて返し、handoff はセッションを所有するバックエンドだけへ送ることを確認する。
  it('routes tool calls to the owning adaptor when two backends coexist', async () => {
    const [primary, secondary] = [
      new FakeAdaptor('serve'),
      new FakeAdaptor('acp'),
    ];
    const { callbacks, realtime } = await startSession([primary, secondary]);

    // Create one session per backend.
    // バックエンドごとにセッションを 1 つずつ作る。
    callTool(callbacks, 'session_create', { backend: 'acp' });
    callTool(callbacks, 'session_create', {});
    await awaitReceipts(realtime, 2);
    const [acpReceipt, defaultReceipt] = receipts(realtime).slice(0, 2);
    expect(acpReceipt?.['status']).toBe('ok');
    expect(defaultReceipt?.['status']).toBe('ok');
    expect(secondary.createSession).toHaveBeenCalledTimes(1);
    expect(primary.createSession).toHaveBeenCalledTimes(1);

    // session_list fans out across both backends with backend labels.
    // session_list は両方のバックエンドへ問い合わせ（fan-out）、バックエンド名付きで返す。
    primary.summaries = [
      { handle: { id: 'a', adaptor: 'serve' }, state: 'idle' },
    ];
    secondary.summaries = [
      { handle: { id: 'b', adaptor: 'acp' }, state: 'idle' },
    ];
    callTool(callbacks, 'session_list', {});
    await awaitReceipts(realtime, 3);
    const listReceipt = receipts(realtime)[2];
    expect(listReceipt?.['sessions']).toEqual([
      { handle: 'session_3', backend: 'serve', state: 'idle' },
      { handle: 'session_4', backend: 'acp', state: 'idle' },
    ]);

    // A handoff naming the acp session drives the acp adaptor only.
    // acp のセッションを指定した handoff は acp のアダプターだけを動かす。
    callTool(callbacks, 'handoff', {
      task: 'do the thing',
      session: 'session_4',
    });
    await awaitReceipts(realtime, 4);
    expect(secondary.prompt).toHaveBeenCalledTimes(1);
    expect(primary.prompt).not.toHaveBeenCalled();
  });

  // 【補足】存在しない、または利用不可のバックエンドを指定した session_create はエラーのレシートを返すことを確認する。
  it('rejects session_create for an unknown or unavailable backend', async () => {
    const [primary, secondary] = [
      new FakeAdaptor('serve'),
      new FakeAdaptor('acp'),
    ];
    const { callbacks, realtime } = await startSession([primary, secondary]);

    callTool(callbacks, 'session_create', { backend: 'nope' });
    await awaitReceipts(realtime, 1);
    const unknown = receipts(realtime)[0];
    expect(unknown?.['status']).toBe('error');
    expect(String(unknown?.['note'])).toContain("unknown backend 'nope'");

    // The secondary reports unavailable via preflight at the registry level;
    // simulate the marked entry by making listSessions throw — the fan-out
    // must skip it without emptying the list.
    //
    // 日本語
    // 2 つ目のバックエンドはレジストリ層の preflight（事前確認）で利用不可と報告される。
    // ここでは listSessions に例外を投げさせてその状態を模擬する。fan-out はそのバックエンドを飛ばし、
    // 一覧全体を空にしてはならない。
    primary.summaries = [
      { handle: { id: 'a', adaptor: 'serve' }, state: 'idle' },
    ];
    secondary.summaries = [];
    secondary.listSessions = async () => {
      throw new Error('agent process exited');
    };
    callTool(callbacks, 'session_list', {});
    await awaitReceipts(realtime, 2);
    const list = receipts(realtime)[1];
    expect(list?.['status']).toBe('ok');
    expect(list?.['sessions']).toEqual([
      { handle: 'session_1', backend: 'serve', state: 'idle' },
    ]);
  });

  // 【補足】画像入力に対応していないバックエンド（capabilities().imageInput: false）へ handoff するときは、
  // 画像ブロックを取り除いて送り、レシートの note に「画像を受け取れない」と書いてモデルに知らせることを確認する。
  it('strips image blocks for an image-incapable backend and notes it', async () => {
    const adaptor = new FakeAdaptor();
    adaptor.capabilities = () => ({
      steering: 'native',
      imageInput: false,
      permissionForwarding: true,
      proactiveSpeak: false,
      sessionList: true,
      eventDelivery: 'stream',
    });
    const { callbacks, realtime } = await startSession(adaptor);

    // Register the asset first (appshot), then hand off referencing it.
    // 先にアセットを登録（appshot）し、それを参照して handoff する。
    callTool(callbacks, 'appshot', {});
    callTool(
      callbacks,
      'handoff',
      { task: 'look at this', input_refs: ['asset_1'] },
      [{ role: 'user', text: 'what is on my screen' }],
    );
    await awaitReceipts(realtime, 2);
    const receipt = receipts(realtime)[1];
    expect(receipt?.['status']).toBe('accepted');
    expect(String(receipt?.['note'] ?? '')).toContain('cannot take images');
    const blocks = adaptor.prompt.mock.calls[0]?.[1] as readonly ContentBlock[];
    expect(blocks.every((block) => block.type !== 'image')).toBe(true);
  });
});

// 【補足】記憶（memory）機能との統合テスト。こちらはモックではなく本物の MemoryService / MemoryStore
// （一時ディレクトリ上の SQLite データベース）を使い、会話の記録・記憶ツール（omnibio: 記憶の追加/編集、
// omniretrieve: 過去の会話の検索）・システムプロンプトへの記憶の反映を検証する。
// 外部 LLM（要約/観察用）への HTTP 呼び出しは fetcher（fetch の差し替え）でモックする。
describe('LiveSession memory integration', () => {
  const memoryServices: MemoryService[] = [];
  const memoryRigs: Rig[] = [];

  // 【補足】一時ディレクトリに設定ファイルを作り、MemoryService を生成するヘルパー。既定ではベクトル検索と
  // 記憶更新（updater）を無効にして外部通信を避ける。fetcher を渡したときだけ API キーと fetch を設定する。
  // 作ったサービスは afterEach で close するため memoryServices に記録する。
  async function memoryService(
    rawMemory: Record<string, unknown> = {},
    fetcher?: typeof fetch,
  ) {
    const dataDir = await mkdtemp(join(tempDir, 'memory-'));
    const configPath = join(dataDir, 'config.json');
    const raw = {
      enabled: true,
      retrieve: { useVector: false },
      updater: { enabled: false },
      ...rawMemory,
    };
    await writeFile(configPath, JSON.stringify({ memory: raw }));
    const service = new MemoryService({
      config: resolveMemoryConfig(raw, dataDir, configPath),
      dataDir,
      connection: {
        baseUrl: 'https://memory.test/v1',
        ...(fetcher ? { apiKey: 'fixture-key' } : {}),
      },
      ...(fetcher ? { fetch: fetcher } : {}),
    });
    memoryServices.push(service);
    return service;
  }

  // 【補足】記憶サービス付きで startSession() を呼び、afterEach で dispose するためにリグを記録する。
  // Omit<T, 'memory'> は「型 T から memory プロパティを除いた型」を作る TypeScript のユーティリティ型。
  async function startMemory(
    service: MemoryService,
    options: Omit<StartSessionOptions, 'memory'> = {},
  ) {
    const rig = await startSession(undefined, { ...options, memory: service });
    memoryRigs.push(rig);
    return rig;
  }

  // 【補足】記憶データベース（SQLite）を直接開き、各テーブル（会話ターン・会話セグメント・作業記憶のスナップショット・
  // 更新ログ・環境観察）の中身を取り出す検証用ヘルパー。finally で必ずストアを閉じる。
  function inspectMemory(service: MemoryService) {
    const store = new MemoryStore({
      directory: service.settings.dir,
      defaultId: 'default',
    });
    const db = store.database(service.state().libraryId);
    try {
      return {
        turns: db.prepare('SELECT * FROM turns ORDER BY turn_idx').all(),
        segments: db
          .prepare('SELECT * FROM dialogue_segments ORDER BY id')
          .all(),
        wm: db.prepare('SELECT * FROM wm_snapshots ORDER BY seq').all(),
        updates: db
          .prepare('SELECT * FROM updater_log ORDER BY session_id')
          .all(),
        observations: db.prepare('SELECT * FROM stm_env ORDER BY id').all(),
      };
    } finally {
      store.close();
    }
  }

  // 【補足】ユーザーの発話 1 件（入力確定 + ユーザー側の対話テキスト）を Realtime コールバック経由で再現するヘルパー。
  function beginDialogue(
    callbacks: QwenRealtimeCallbacks,
    inputItemId: string,
    text: string,
  ) {
    callbacks.onInputCommitted?.({
      callEpoch: 1,
      itemId: inputItemId,
      responsePending: true,
    });
    callbacks.onDialogue?.({ callEpoch: 1, inputItemId, role: 'user', text });
  }

  // 【補足】count 件目のツール結果（記憶ツールは JSON ではなく文字列）を待って返すヘルパー。
  async function waitMemoryReceipt(realtime: FakeRealtime, count: number) {
    await vi.waitFor(() =>
      expect(realtime.submitFunctionOutput).toHaveBeenCalledTimes(count),
    );
    return realtime.submitFunctionOutput.mock.calls[count - 1]?.[1];
  }

  afterEach(async () => {
    memoryRigs.splice(0).forEach((rig) => rig.session.dispose());
    await Promise.all(
      memoryServices.splice(0).map((service) => service.close()),
    );
  });

  // 【補足】通話開始時に、保存済みの長期記憶（名前「小王」など）と 4 つの記憶セクション
  // （user_profile / recent / retrieved / personalized_user_memories）をシステムプロンプトに含め、
  // 記憶ツール（omnibio, omniretrieve）を公開し、記憶ライブラリをロックする（他の通話と同時に書き込まない）ことを確認する。
  // 記憶が無効なら、セクションもツールも追加しない。
  it('loads the initial profile and four memory sections and exposes only enabled memory tools', async () => {
    const service = await memoryService();
    const store = new MemoryStore({
      directory: service.settings.dir,
      defaultId: 'default',
    });
    try {
      store
        .database('default')
        .prepare(
          'INSERT INTO ltm_entries(field, content, created_at, updated_at, src_session) VALUES(?, ?, ?, ?, ?)',
        )
        .run('name', '小王', '2026-09-05', '2026-09-05', 'past-call');
    } finally {
      store.close();
    }
    const rig = await startMemory(service);
    expect(rig.config.instructions).toContain(MEMORY_SYSTEM_PROMPT);
    expect(rig.config.instructions).toContain('小王');
    for (const section of [
      'user_profile',
      'recent',
      'retrieved',
      'personalized_user_memories',
    ])
      expect(rig.config.instructions).toContain(`<${section}>`);
    expect(rig.config.tools.map((tool) => tool.function.name)).toEqual(
      expect.arrayContaining(['omnibio', 'omniretrieve']),
    );
    expect(service.state().locked).toBe(true);
    expect(rig.realtime.configure).toHaveBeenCalledWith({
      instructions: rig.config.instructions,
      tools: rig.config.tools,
    });

    const disabled = await memoryService({ enabled: false });
    const off = await startMemory(disabled);
    expect(off.config.instructions).not.toContain(
      '<personalized_user_memories>',
    );
    expect(off.config.tools.map((tool) => tool.function.name)).not.toContain(
      'omnibio',
    );
    expect(off.config.tools.map((tool) => tool.function.name)).not.toContain(
      'omniretrieve',
    );
  });

  // 【補足】応答テキストがユーザー発話の音声認識（ASR）結果より先に届いたり、同じ発話が重複して届いたりしても、
  // 会話ターンは 1 件だけ保存し、割り込まれた（interrupted）ことも記録することを確認する。
  it('records final dialogue exactly once even when an answer precedes late ASR', async () => {
    const service = await memoryService();
    const { callbacks, session } = await startMemory(service);
    callbacks.onInputCommitted?.({
      callEpoch: 1,
      itemId: 'input-1',
      responsePending: true,
    });
    callbacks.onDialogue?.({
      callEpoch: 1,
      inputItemId: 'input-1',
      role: 'assistant',
      text: '辣椒留三十厘米。',
      source: 'normal',
      interrupted: true,
    });
    callbacks.onInputTranscriptDone?.({
      callEpoch: 1,
      itemId: 'input-1',
      text: '辣椒间距多少',
    });
    callbacks.onOutputTextDone?.({
      callEpoch: 1,
      responseId: 'response-1',
      text: '辣椒留三十厘米。',
      source: 'audio_transcript',
    });
    callbacks.onDialogue?.({
      callEpoch: 1,
      inputItemId: 'input-1',
      role: 'user',
      text: '辣椒间距多少',
    });
    callbacks.onDialogue?.({
      callEpoch: 1,
      inputItemId: 'input-1',
      role: 'assistant',
      text: '辣椒留三十厘米。',
      source: 'normal',
    });
    callbacks.onDialogue?.({
      callEpoch: 1,
      inputItemId: 'input-1',
      role: 'user',
      text: 'duplicate user',
    });
    session.dispose();
    const saved = inspectMemory(service);
    expect(saved.turns).toHaveLength(1);
    expect(saved.turns[0]).toMatchObject({
      user_text: '辣椒间距多少',
      asst_text: '辣椒留三十厘米。',
      interrupted: 1,
    });
    expect(saved.segments).toHaveLength(1);
    expect(saved.segments[0]?.['body']).toContain('被用户打断');
  });

  // 【補足】omnibio で記憶を追加したら、ツール結果を返す前に Realtime のシステムプロンプトを更新（configure）する
  // （モデルが続きの応答で新しい記憶を使えるように）。また記憶の内容をログに出さず、バックエンドへも送らないことを確認する。
  it('publishes omnibio changes before its receipt and keeps memory content out of tool logs', async () => {
    const service = await memoryService();
    const { callbacks, realtime, adaptor, log } = await startMemory(service);
    realtime.configure.mockClear();
    const fact = '用户喜欢在阳台种薄荷。';
    callTool(callbacks, 'omnibio', { operations: { add: [fact] } });
    expect(await waitMemoryReceipt(realtime, 1)).toBe(
      'Successfully updated memory.',
    );
    expect(realtime.configure.mock.calls.at(-1)?.[0].instructions).toContain(
      `0. ${fact}`,
    );
    expect(realtime.configure.mock.invocationCallOrder[0]).toBeLessThan(
      realtime.submitFunctionOutput.mock.invocationCallOrder[0]!,
    );
    expect(adaptor.prompt).not.toHaveBeenCalled();
    expect(realtime.commitInputAudio).not.toHaveBeenCalled();
    expect(JSON.stringify(log.write.mock.calls)).not.toContain(fact);
  });

  // 【補足】omniretrieve の検索結果を、ツール結果を返す前にプロンプトの <retrieved> 節へ反映する。
  // 次の検索で一致が 0 件なら、前回の検索結果を消して空の <retrieved> にすることを確認する（古い情報を残さない）。
  it('publishes this lookup before its receipt and clears the previous lookup when there is no match', async () => {
    const service = await memoryService();
    const { callbacks, realtime } = await startMemory(service);
    beginDialogue(callbacks, 'lookup-source', '辣椒间距多少');
    callbacks.onDialogue?.({
      callEpoch: 1,
      inputItemId: 'lookup-source',
      role: 'assistant',
      text: '辣椒留三十到四十厘米。',
      source: 'normal',
    });
    realtime.configure.mockClear();
    callTool(callbacks, 'omniretrieve', {
      query: '辣椒 间距',
      source: 'dialogue',
    });
    expect(await waitMemoryReceipt(realtime, 1)).toBe(
      'Successfully searched past conversations. 1 matched.',
    );
    expect(realtime.configure.mock.calls.at(-1)?.[0].instructions).toContain(
      '三十到四十厘米',
    );
    expect(realtime.configure.mock.invocationCallOrder[0]).toBeLessThan(
      realtime.submitFunctionOutput.mock.invocationCallOrder[0]!,
    );
    callTool(callbacks, 'omniretrieve', {
      query: '量子纠缠',
      source: 'dialogue',
    });
    expect(await waitMemoryReceipt(realtime, 2)).toBe(
      'Successfully searched past conversations. 0 matched.',
    );
    expect(realtime.configure.mock.calls.at(-1)?.[0].instructions).toContain(
      '<retrieved>\n</retrieved>',
    );
    expect(
      realtime.configure.mock.calls.at(-1)?.[0].instructions,
    ).not.toContain('三十到四十厘米');
  });

  // 【補足】通話中に記憶を無効化すると、記憶の文脈とツールを即座に外し、その間の記憶操作は失敗させ、発言も保存しない。
  // 再度有効化すると作業記憶（WM: working memory）を復元する。無効化の前後に属する遅れて届いたイベントは保存しない
  // ことを確認する（プライバシー: 無効中の会話を記憶しない）。
  it('removes memory context and tools when disabled, restores WM when enabled, and rejects late old-input events', async () => {
    const service = await memoryService();
    const { callbacks, realtime, session } = await startMemory(service);
    beginDialogue(callbacks, 'old-input', '我喜欢种薄荷');
    callTool(callbacks, 'omnibio', {
      operations: { add: ['用户喜欢种薄荷。'] },
    });
    await waitMemoryReceipt(realtime, 1);
    service.applyAction({ action: 'set_enabled', enabled: false });
    session.syncMemorySettings();
    const off = realtime.configure.mock.calls.at(-1)?.[0];
    expect(off?.instructions).not.toContain('<personalized_user_memories>');
    expect(off?.tools.map((tool) => tool.function.name)).not.toContain(
      'omnibio',
    );
    beginDialogue(callbacks, 'off-input', '不应记住的关闭期间发言');
    callTool(callbacks, 'omnibio', {
      operations: { add: ['disabled mutation'] },
    });
    expect(await waitMemoryReceipt(realtime, 2)).toBe(
      'Failed to update memory.',
    );
    service.applyAction({ action: 'set_enabled', enabled: true });
    session.syncMemorySettings();
    expect(realtime.configure.mock.calls.at(-1)?.[0].instructions).toContain(
      '0. 用户喜欢种薄荷。',
    );
    callbacks.onDialogue?.({
      callEpoch: 1,
      inputItemId: 'old-input',
      role: 'assistant',
      text: 'late answer from before OFF',
      source: 'normal',
    });
    callbacks.onDialogue?.({
      callEpoch: 1,
      inputItemId: 'off-input',
      role: 'user',
      text: 'late OFF transcript',
    });
    beginDialogue(callbacks, 'new-input', '我也喜欢罗勒');
    callbacks.onDialogue?.({
      callEpoch: 1,
      inputItemId: 'new-input',
      role: 'assistant',
      text: '罗勒也很适合阳台。',
      source: 'normal',
    });
    session.dispose();
    const saved = inspectMemory(service);
    expect(saved.turns.map((turn) => turn['user_text'])).toEqual([
      '我喜欢种薄荷',
      '我也喜欢罗勒',
    ]);
    expect(JSON.stringify(saved)).not.toContain('disabled mutation');
    expect(JSON.stringify(saved)).not.toContain('late answer');
    expect(JSON.stringify(saved)).not.toContain('late OFF');
  });

  // 【補足】終了処理（dispose の二重呼び出し、onClose、サービスの close）が重複しても、
  // - 応答のないユーザー発話も 1 ターンとして保存（flush）する。
  // - 記憶の統合（consolidate: LLM による長期記憶の更新、fetcher 呼び出し）は 1 回だけ行う。
  // - ライブラリのロックを解除する。
  // - 切り離し後に届いた応答は保存しない。
  it('flushes unmatched user speech and consolidates once when all teardown paths repeat', async () => {
    const fetcher = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: '{"ltm_patch":{}}' } }],
          }),
        ),
    );
    const service = await memoryService(
      { updater: { enabled: true } },
      fetcher,
    );
    const { callbacks, realtime, session } = await startMemory(service);
    beginDialogue(callbacks, 'unanswered', '我还想说最后一件事');
    callTool(callbacks, 'omnibio', { operations: { add: ['用户喜欢园艺。'] } });
    await waitMemoryReceipt(realtime, 1);
    session.dispose();
    session.dispose();
    callbacks.onClose?.({ reason: 'remote' });
    callbacks.onDialogue?.({
      callEpoch: 1,
      inputItemId: 'unanswered',
      role: 'assistant',
      text: 'late detached reply',
    });
    await service.close();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(service.state().locked).toBe(false);
    const saved = inspectMemory(service);
    expect(saved.turns).toHaveLength(1);
    expect(saved.turns[0]).toMatchObject({
      user_text: '我还想说最后一件事',
      asst_text: '',
    });
    expect(saved.updates).toHaveLength(1);
  });

  // 【補足】検索の途中で記憶が無効化（切り離し）された場合、後から完了した検索結果をプロンプトに反映せず、
  // ツール結果は失敗とすることを確認する。
  it('does not publish or accept a retrieval completed after memory was detached', async () => {
    const service = await memoryService();
    const attach = vi.spyOn(service, 'attach');
    const { callbacks, realtime, session } = await startMemory(service);
    const attachment = attach.mock.results[0]?.value;
    expect(attachment).toBeDefined();
    let finish!: (value: {
      receipt: string;
      count: number;
      changed: boolean;
    }) => void;
    vi.spyOn(attachment!, 'retrieve').mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    callTool(callbacks, 'omniretrieve', {
      query: '迟到记忆',
      source: 'dialogue',
    });
    service.applyAction({ action: 'set_enabled', enabled: false });
    session.syncMemorySettings();
    realtime.configure.mockClear();
    finish({
      receipt: 'Successfully searched past conversations. 1 matched.',
      count: 1,
      changed: true,
    });
    expect(await waitMemoryReceipt(realtime, 1)).toBe(
      'Failed to search memory.',
    );
    expect(realtime.configure).not.toHaveBeenCalled();
  });

  it.each(['screen', 'camera'] as const)(
    // 【補足】視覚記憶（observer: 画面/カメラを定期的に観察して環境を記録する機能）用のキャプチャは、
    // 保存しない（persistAsset: false）・ディスプレイ単位でない・バックエンドや Realtime へ送らない「私的な」取得であり、
    // 画像は観察用 LLM（fetcher）にだけ送られることを確認する。
    'uses private %s on-demand window/camera captures for visual memory without display scope or persisted asset',
    async (source) => {
      const fetcher = vi.fn<typeof fetch>(
        async () =>
          new Response(
            JSON.stringify({
              choices: [{ message: { content: '用户把眼镜放在书桌旁。' } }],
            }),
          ),
      );
      const service = await memoryService(
        { observer: { enabled: true } },
        fetcher,
      );
      const { host, adaptor, realtime } = await startMemory(service, {
        visualInput: { ...DEFAULT_VISUAL_INPUT, source },
        capture: {
          source,
          image: TEST_JPEG,
          width: 1280,
          height: 720,
          screenshotPath: pngPath,
        },
      });
      await vi.waitFor(() =>
        expect(inspectMemory(service).observations).toHaveLength(1),
      );
      expect(host.captureVisualContext).toHaveBeenCalledWith('call-1', {
        persistAsset: false,
      });
      expect(adaptor.prompt).not.toHaveBeenCalled();
      expect(realtime.pushImage).not.toHaveBeenCalled();
      expect(realtime.commitInputAudio).not.toHaveBeenCalled();
      const body = JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body));
      expect(body.messages.at(-1).content[0].image_url.url).toBe(
        `data:image/jpeg;base64,${TEST_JPEG}`,
      );
    },
  );

  // 【補足】ライブ配信モードでは、Host から届く画像フレームを視覚記憶にそのまま使い（追加のスナップショットを要求しない）、
  // 前面の音声開始前でも観察が行われることを確認する。
  it('feeds live visual memory before foreground audio starts without requesting snapshots', async () => {
    const fetcher = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: '用户在书桌旁阅读。' } }],
          }),
        ),
    );
    const service = await memoryService(
      { observer: { enabled: true, intervalSec: 0.02 } },
      fetcher,
    );
    const { session, host, realtime } = await startMemory(service, {
      visualInput: {
        ...DEFAULT_VISUAL_INPUT,
        source: 'camera',
        mode: 'live-feed',
      },
    });
    session.pushImage({
      epoch: 1,
      callId: 'call-1',
      source: 'camera',
      image: TEST_JPEG,
    });
    await vi.waitFor(() =>
      expect(inspectMemory(service).observations).toHaveLength(1),
    );
    expect(host.captureVisualContext).not.toHaveBeenCalled();
    expect(realtime.pushImage).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalled();
    session.dispose();
  });

  // 【補足】視覚記憶用のキャプチャ中に視覚ソース（カメラ → 画面）が変わった場合、古いソースの画像を捨て（undefined）、
  // 次のキャプチャでは新しいソースの画像を返すことを確認する（別のソースの画像を誤って記録しないため）。
  it('rejects an old-source private capture when the source changes while capture is pending', async () => {
    const service = await memoryService();
    const attach = vi.spyOn(service, 'attach');
    const { session, host } = await startMemory(service, {
      visualInput: { ...DEFAULT_VISUAL_INPUT, source: 'camera' },
    });
    const capture = attach.mock.calls[0]?.[0].captureVision;
    expect(capture).toBeTypeOf('function');
    let finish!: (value: LiveVisualCapture) => void;
    host.captureVisualContext.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const pending = capture!();
    session.setVisualSettings({
      epoch: 1,
      callId: 'call-1',
      visualInput: DEFAULT_VISUAL_INPUT,
    });
    finish({ source: 'camera', image: TEST_JPEG, width: 1280, height: 720 });
    expect(await pending).toBeUndefined();
    expect(await capture!()).toEqual({ source: 'screen', image: TEST_JPEG });
    expect(host.captureVisualContext).toHaveBeenCalledWith('call-1', {
      persistAsset: false,
    });
  });
});
