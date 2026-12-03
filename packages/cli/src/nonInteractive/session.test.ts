/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: session.ts の runNonInteractiveStreamJson()（SDK 向け stream-json セッション）のユニットテスト。
// このセッションは stdin から JSON 行（user メッセージ / control_request / control_response / control_cancel_request）を
// 読み続け、キューに積んで 1 件ずつ処理し、stdin の EOF で後片付けして終了する常駐ループ。テストの主な観点:
// 1. メッセージ・制御リクエストの振り分けと処理順序（初期化前後、処理中/アイドル中）
// 2. continue_last_turn（中断されたターンの再開）や interrupt（割り込み）の制御
// 3. EOF 後のメモリタスク待機の期限（5,000ms）、SIGINT での打ち切り
// 4. promptId（ターンごとの ID）の採番、再開（resume）時の採番の引き継ぎ
// 5. モニター通知・バックグラウンドタスク・ワークフローの後片付け
// 実際の 1 ターン分の処理（LLM 呼び出し）は nonInteractiveCli.ts の runNonInteractive() で、ここではモックに置き換えている。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SendMessageType,
  type ChatRecord,
  type Config,
} from '@qwen-code/qwen-code-core';
import type { Content } from '@google/genai';
import { runNonInteractiveStreamJson } from './session.js';
import type {
  CLIUserMessage,
  CLIControlRequest,
  CLIControlResponse,
  ControlCancelRequest,
} from './types.js';
import { StreamJsonInputReader } from './io/StreamJsonInputReader.js';
import { StreamJsonOutputAdapter } from './io/StreamJsonOutputAdapter.js';
import { ControlDispatcher } from './control/ControlDispatcher.js';
import { ControlContext } from './control/ControlContext.js';
import { ControlService } from './control/ControlService.js';
import { waitForPendingMemoryTasks } from './memory-tasks.js';

// 【補足】runNonInteractive（1 ターン分の処理）の差し替え先。vi.mock のファクトリはファイル先頭に巻き上げられるが、
// ここでは関数呼び出し時に遅延参照する `(...args) => runNonInteractiveMock(...args)` の形にしているため、
// vi.hoisted を使わずに通常の const で定義できる。テストごとに戻り値や実装を差し替えて「ターンの結果」を演出する。
const runNonInteractiveMock = vi.fn();

// Mock dependencies
// 依存モジュールをモックする
// 【補足】stdin 読み取り（StreamJsonInputReader）・stdout 出力（StreamJsonOutputAdapter）・制御プロトコル
// （ControlDispatcher / ControlContext / ControlService）はすべて vi.fn() のコンストラクタに置き換え、
// beforeEach で各テスト用の偽オブジェクトを返すよう設定する。TurnInterruptedError は session.ts が
// instanceof で判定するため、同名のクラスを用意している。
vi.mock('../nonInteractiveCli.js', () => ({
  runNonInteractive: (...args: unknown[]) => runNonInteractiveMock(...args),
  TurnInterruptedError: class TurnInterruptedError extends Error {
    constructor() {
      super('Operation cancelled.');
      this.name = 'TurnInterruptedError';
    }
  },
}));

vi.mock('./io/StreamJsonInputReader.js', () => ({
  StreamJsonInputReader: vi.fn(),
}));

vi.mock('./io/StreamJsonOutputAdapter.js', () => ({
  StreamJsonOutputAdapter: vi.fn(),
}));

vi.mock('./control/ControlDispatcher.js', () => ({
  ControlDispatcher: vi.fn(),
}));

vi.mock('./control/ControlContext.js', () => ({
  ControlContext: vi.fn(),
}));

vi.mock('./control/ControlService.js', () => ({
  ControlService: vi.fn(),
}));

// 【補足】createConfig() で既定値を上書きするための型。`[key: string]: unknown` はインデックスシグネチャで、
// 列挙していない任意のゲッターも追加で渡せるようにしている（Java の Map<String, Object> 的な逃げ道）。
interface ConfigOverrides {
  getSessionId?: () => string;
  getModel?: () => string;
  getIncludePartialMessages?: () => boolean;
  getDebugMode?: () => boolean;
  getApprovalMode?: () => string;
  getOutputFormat?: () => string;
  [key: string]: unknown;
}

// 【補足】各種バックグラウンド系レジストリのモック。beforeEach で毎回作り直し、
// セッション終了時に abortAll()（実行中のものを止める）が呼ばれるかなどを検証する。
// `ReturnType<typeof vi.fn>` は「vi.fn() の戻り値の型」を取り出す書き方。
let mockMonitorRegistry: {
  setNotificationCallback: ReturnType<typeof vi.fn>;
  setRegisterCallback: ReturnType<typeof vi.fn>;
  get: ReturnType<typeof vi.fn>;
  abortAll: ReturnType<typeof vi.fn>;
};
let mockBackgroundShellRegistry: {
  abortAll: ReturnType<typeof vi.fn>;
};
let mockBackgroundTaskRegistry: {
  abortAll: ReturnType<typeof vi.fn>;
};
let mockWorkflowRunRegistry: {
  list: ReturnType<typeof vi.fn>;
  getHandle: ReturnType<typeof vi.fn>;
  abortAll: ReturnType<typeof vi.fn>;
};

// 【補足】セッションが参照する Config の最小限の偽物を作る。スプレッド構文 `{ ...base, ...overrides }` で
// 後に書いた overrides が優先される（同名キーは上書き）。既定ではメモリタスクは 0 件。
function createConfig(overrides: ConfigOverrides = {}): Config {
  const base = {
    getSessionId: () => 'test-session',
    getModel: () => 'test-model',
    getIncludePartialMessages: () => false,
    getDebugMode: () => false,
    getApprovalMode: () => 'auto',
    getOutputFormat: () => 'stream-json',
    getWarnings: () => [],
    initialize: vi.fn(),
    waitForMcpReady: vi.fn().mockResolvedValue(undefined),
    getMonitorRegistry: () => mockMonitorRegistry,
    getBackgroundShellRegistry: () => mockBackgroundShellRegistry,
    getBackgroundTaskRegistry: () => mockBackgroundTaskRegistry,
    getWorkflowRunRegistry: () => mockWorkflowRunRegistry,
    getLlmClient: () => ({
      getPendingMemoryTaskPromises: vi.fn().mockReturnValue([]),
      removePendingMemoryTaskPromises: vi.fn(),
    }),
  };
  return { ...base, ...overrides } as unknown as Config;
}

function createUserMessage(content: string): CLIUserMessage {
  return {
    type: 'user',
    session_id: 'test-session',
    message: {
      role: 'user',
      content,
    },
    parent_tool_use_id: null,
  };
}

// 【補足】セッション再開（resume）時に読み込まれる過去の会話記録（ChatRecord）のうち、ユーザー発言の記録を作る。
// promptId 採番の引き継ぎテストで「過去に何ターンあったか」を表すのに使う。
function createResumedUserRecord(text: string): ChatRecord {
  return {
    uuid: `uuid-${text}`,
    parentUuid: null,
    sessionId: 'test-session',
    timestamp: new Date().toISOString(),
    type: 'user',
    cwd: '/tmp',
    version: 'test',
    message: { role: 'user', parts: [{ text }] },
  } as ChatRecord;
}

// 【補足】過去の実行で保存された ui_telemetry 記録（prompt_id を含む）を作る。
// ユーザー発言数より大きい promptId が記録されていれば、そちらを基準に採番を続ける必要があることを検証するのに使う。
function createResumedTelemetryRecord(promptId: string): ChatRecord {
  return {
    uuid: `uuid-${promptId}`,
    parentUuid: null,
    sessionId: 'test-session',
    timestamp: new Date().toISOString(),
    type: 'system',
    subtype: 'ui_telemetry',
    cwd: '/tmp',
    version: 'test',
    systemPayload: { uiEvent: { prompt_id: promptId } },
  } as unknown as ChatRecord;
}

// 【補足】SDK → CLI の制御リクエスト（control_request）を作るヘルパー。initialize はセッション初期化、
// set_model はモデル切り替え、interrupt は実行中ターンの割り込み。
function createControlRequest(
  subtype: 'initialize' | 'set_model' | 'interrupt' = 'initialize',
): CLIControlRequest {
  if (subtype === 'set_model') {
    return {
      type: 'control_request',
      request_id: 'req-1',
      request: {
        subtype: 'set_model',
        model: 'test-model',
      },
    };
  }
  if (subtype === 'interrupt') {
    return {
      type: 'control_request',
      request_id: 'req-1',
      request: {
        subtype: 'interrupt',
      },
    };
  }
  return {
    type: 'control_request',
    request_id: 'req-1',
    request: {
      subtype: 'initialize',
    },
  };
}

// 【補足】continue_last_turn: 中断・失敗した直前のターンを再開させる制御リクエスト。
function createContinueRequest(requestId = 'req-continue'): CLIControlRequest {
  return {
    type: 'control_request',
    request_id: requestId,
    request: {
      subtype: 'continue_last_turn',
    },
  };
}

// 【補足】CLI → SDK に送った制御リクエスト（権限確認など）への SDK 側からの応答。
function createControlResponse(requestId: string): CLIControlResponse {
  return {
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: requestId,
      response: {},
    },
  };
}

// 【補足】処理中の制御リクエストの取り消し通知。
function createControlCancel(requestId: string): ControlCancelRequest {
  return {
    type: 'control_cancel_request',
    request_id: requestId,
  };
}

describe('runNonInteractiveStreamJson', () => {
  let config: Config;
  let mockInputReader: {
    read: () => AsyncGenerator<
      | CLIUserMessage
      | CLIControlRequest
      | CLIControlResponse
      | ControlCancelRequest
    >;
  };
  let mockOutputAdapter: {
    send: ReturnType<typeof vi.fn>;
    emitResult: ReturnType<typeof vi.fn>;
    emitMessage: ReturnType<typeof vi.fn>;
    emitUserMessage: ReturnType<typeof vi.fn>;
    emitSystemMessage: ReturnType<typeof vi.fn>;
  };
  let mockDispatcher: {
    dispatch: ReturnType<typeof vi.fn>;
    handleControlResponse: ReturnType<typeof vi.fn>;
    handleCancel: ReturnType<typeof vi.fn>;
    shutdown: ReturnType<typeof vi.fn>;
    markInputClosed: ReturnType<typeof vi.fn>;
    getPendingIncomingRequestCount: ReturnType<typeof vi.fn>;
    waitForPendingIncomingRequests: ReturnType<typeof vi.fn>;
    sdkMcpController: {
      createSendSdkMcpMessage: ReturnType<typeof vi.fn>;
    };
  };
  // 【補足】各テストの前に、全モックを「何もしない・空ストリーム」の初期状態に戻す。
  // 個々のテストは mockInputReader.read や runNonInteractiveMock を上書きしてシナリオを作る。
  beforeEach(() => {
    mockMonitorRegistry = {
      setNotificationCallback: vi.fn(),
      setRegisterCallback: vi.fn(),
      get: vi.fn().mockReturnValue({ status: 'running' }),
      abortAll: vi.fn(),
    };
    mockBackgroundShellRegistry = {
      abortAll: vi.fn(),
    };
    mockBackgroundTaskRegistry = {
      abortAll: vi.fn(),
    };
    mockWorkflowRunRegistry = {
      list: vi.fn().mockReturnValue([]),
      getHandle: vi.fn(),
      abortAll: vi.fn(),
    };
    config = createConfig();
    runNonInteractiveMock.mockReset();

    // Setup mocks
    // モックを準備する
    mockOutputAdapter = {
      send: vi.fn(),
      emitResult: vi.fn(),
      emitMessage: vi.fn(),
      emitUserMessage: vi.fn(),
      emitSystemMessage: vi.fn(),
    } as {
      send: ReturnType<typeof vi.fn>;
      emitResult: ReturnType<typeof vi.fn>;
      emitMessage: ReturnType<typeof vi.fn>;
      emitUserMessage: ReturnType<typeof vi.fn>;
      emitSystemMessage: ReturnType<typeof vi.fn>;
      [key: string]: unknown;
    };
    (
      StreamJsonOutputAdapter as unknown as ReturnType<typeof vi.fn>
    ).mockImplementation(() => mockOutputAdapter);

    mockDispatcher = {
      dispatch: vi.fn().mockResolvedValue(undefined),
      handleControlResponse: vi.fn(),
      handleCancel: vi.fn(),
      shutdown: vi.fn(),
      markInputClosed: vi.fn(),
      getPendingIncomingRequestCount: vi.fn().mockReturnValue(0),
      waitForPendingIncomingRequests: vi.fn().mockResolvedValue(undefined),
      sdkMcpController: {
        createSendSdkMcpMessage: vi.fn().mockReturnValue(vi.fn()),
      },
    };
    (
      ControlDispatcher as unknown as ReturnType<typeof vi.fn>
    ).mockImplementation(() => mockDispatcher);
    (ControlContext as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      () => ({}),
    );
    (ControlService as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      () => ({}),
    );

    mockInputReader = {
      async *read() {
        // Default: empty stream
        // Override in tests as needed
        // 既定: 空のストリーム（すぐ EOF）
        // 必要に応じて各テストで上書きする
      },
    };
    (
      StreamJsonInputReader as unknown as ReturnType<typeof vi.fn>
    ).mockImplementation(() => mockInputReader);

    runNonInteractiveMock.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】session.ts が ControlContext のコンストラクタに渡すオプション（コールバック群）を捕まえておくための型。
  // これを使うと、テストから「SDK が continue_last_turn / interrupt を送ってきた」状況を直接再現できる。
  type CapturedControlContext = {
    onContinueLastTurn?: () => Promise<Record<string, unknown>>;
    onInterrupt?: () => void;
    abortSignal?: AbortSignal;
    getActiveTurnAbortSignal?: () => AbortSignal | undefined;
  };

  // 【補足】ControlDispatcher.dispatch の偽実装を設定するヘルパー。
  // 1. ControlContext 生成時のオプションを捕まえる（controlContext）
  // 2. interrupt → onInterrupt()、continue_last_turn → onContinueLastTurn() を呼び、結果を continueResults に記録
  // 3. 実行中の dispatch を pendingDispatches で追跡し、getPendingIncomingRequestCount / waitForPendingIncomingRequests に反映
  //    （3 が無いと、セッションが EOF 時に「処理中の制御リクエスト」を待たずに終了してしまい、テストが不安定になる）
  function installContinueDispatch(): {
    continueResults: Array<Record<string, unknown> | undefined>;
    getControlContext: () => CapturedControlContext | undefined;
  } {
    let controlContext: CapturedControlContext | undefined;
    const pendingDispatches = new Set<Promise<unknown>>();
    const continueResults: Array<Record<string, unknown> | undefined> = [];

    (ControlContext as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      (options: {
        onContinueLastTurn?: () => Promise<Record<string, unknown>>;
      }) => {
        controlContext = options;
        return {};
      },
    );
    mockDispatcher.dispatch.mockImplementation((request: CLIControlRequest) => {
      const work = (async () => {
        if (request.request.subtype === 'interrupt') {
          controlContext?.onInterrupt?.();
          return undefined;
        }
        if (request.request.subtype !== 'continue_last_turn') {
          return undefined;
        }
        const result = await controlContext?.onContinueLastTurn?.();
        continueResults.push(result);
        return result;
      })();
      pendingDispatches.add(work);
      void work.finally(() => pendingDispatches.delete(work));
      return work;
    });
    mockDispatcher.getPendingIncomingRequestCount.mockImplementation(
      () => pendingDispatches.size,
    );
    mockDispatcher.waitForPendingIncomingRequests.mockImplementation(
      async () => {
        await Promise.allSettled([...pendingDispatches]);
      },
    );

    return { continueResults, getControlContext: () => controlContext };
  }

  // 【補足】初期化済みの LLM クライアントの偽物を作り、config に組み込む。historyTail は会話履歴の末尾で、
  // continue_last_turn が「再開すべきターンか」（直前のターンが中断/失敗で終わっているか）を判定する材料になる。
  function createInitializedLlmClient(historyTail: Content[]) {
    const getHistoryTail = vi.fn().mockReturnValue(historyTail);
    const llmClient = {
      isInitialized: vi.fn().mockReturnValue(true),
      getChat: vi
        .fn<
          () => {
            getHistoryTail: ReturnType<typeof vi.fn>;
            getHistoryShallow: ReturnType<typeof vi.fn>;
          }
        >()
        .mockReturnValue({
          getHistoryTail,
          getHistoryShallow: vi.fn(() => historyTail),
        }),
      getPendingMemoryTaskPromises: vi.fn().mockReturnValue([]),
      removePendingMemoryTaskPromises: vi.fn(),
    };
    config = createConfig({
      getLlmClient: vi.fn().mockReturnValue(llmClient),
      getChatRecordingService: vi.fn().mockReturnValue({
        readActiveTranscriptChain: vi.fn().mockResolvedValue([]),
        flush: vi.fn().mockResolvedValue(undefined),
        finalize: vi.fn(),
      }),
    });
    return { llmClient, getHistoryTail };
  }

  // 【補足】EOF 後、残っているメモリタスクを待つことを検証する。終わり方は 2 通り:
  // - 'settlement': メモリタスクが完了 → 追跡リストが空になって終了
  // - 'SIGINT': Ctrl+C で待機を打ち切る → タスクは追跡リストに残ったまま終了
  // どちらでも、待機中だけ登録された SIGINT リスナーが外れ、dispatcher.shutdown() が 1 回呼ばれることを確認する。
  // runNonInteractive が 130（SIGINT 相当の終了コード）を返すのは、中断されたターンを模すため。
  it.each(['settlement', 'SIGINT'] as const)(
    'waits for retained memory at EOF and finishes on %s',
    async (completion) => {
      let finishMemory!: (count: number) => void;
      let rejectMemory!: (error: Error) => void;
      const memory = new Promise<number>((resolve, reject) => {
        finishMemory = resolve;
        rejectMemory = reject;
      });
      let tasks = [memory];
      config = createConfig({
        getLlmClient: () => ({
          getPendingMemoryTaskPromises: () => [...tasks],
          removePendingMemoryTaskPromises: (
            completed: ReadonlyArray<Promise<number>>,
          ) => {
            tasks = tasks.filter((task) => !completed.includes(task));
          },
        }),
      });
      runNonInteractiveMock.mockResolvedValueOnce(130);
      mockInputReader.read = async function* () {
        yield createControlRequest('initialize');
        yield createUserMessage('interrupted turn');
      };
      const signalListeners = process.listeners('SIGINT');
      let finished = false;
      const run = runNonInteractiveStreamJson(config, '').finally(() => {
        finished = true;
      });
      try {
        await vi.waitFor(() =>
          expect(mockDispatcher.markInputClosed).toHaveBeenCalledOnce(),
        );
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(runNonInteractiveMock).toHaveBeenCalledOnce();
        expect(finished).toBe(false);
        expect(process.listeners('SIGINT')).toHaveLength(
          signalListeners.length + 1,
        );
        if (completion === 'SIGINT') {
          process.emit('SIGINT');
        } else {
          finishMemory(1);
        }
        await run;
        expect(finished).toBe(true);
        expect(tasks).toEqual(completion === 'SIGINT' ? [memory] : []);
        expect(process.listeners('SIGINT')).toEqual(signalListeners);
        expect(mockDispatcher.shutdown).toHaveBeenCalledOnce();
        if (completion === 'SIGINT') {
          rejectMemory(new Error('Memory rejected after EOF cancellation'));
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      } finally {
        finishMemory(0);
        await run;
      }
    },
  );

  // 【補足】EOF 後のメモリタスク待機の期限（session.ts の EOF_MEMORY_WAIT_TIMEOUT_MS = 5,000ms）に関するテスト群。
  // 設計上のポイント:
  // - 期限が制限するのは「メモリタスクの待機」だけで、EOF 時点で実行中・キュー済みの前面の作業（ターン処理）は止めない
  // - 期限到達でもターンの AbortController は中断しない（memoryWaitStopSignal だけを発火させる）
  // - 終了時にはタイマー・SIGINT リスナーを必ず片付ける（vi.getTimerCount() が 0 であることを確認）
  describe('EOF memory deadline', () => {
    function deferred<T>() {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((resolvePromise) => {
        resolve = resolvePromise;
      });
      return { promise, resolve };
    }

    const flushPromises = () =>
      new Promise<void>((resolve) => setImmediate(resolve));

    // 【補足】完了しないメモリタスク 1 件を抱えた LLM クライアントを用意する。append() で後からタスクを追加できる。
    function memoryFixture() {
      const memory = deferred<number>();
      let tasks = [memory.promise];
      const { llmClient } = createInitializedLlmClient([
        { role: 'user', parts: [{ text: 'resume me' }] },
      ]);
      llmClient.getPendingMemoryTaskPromises.mockImplementation(() => [
        ...tasks,
      ]);
      llmClient.removePendingMemoryTaskPromises.mockImplementation(
        (completed: ReadonlyArray<Promise<number>>) => {
          tasks = tasks.filter((task) => !completed.includes(task));
        },
      );
      return {
        memory,
        llmClient,
        append: (task: Promise<number>) => tasks.push(task),
      };
    }

    // 【補足】session.ts が runNonInteractive の第 5 引数（args[4]）として渡すオプションのうち、テストで使う部分。
    // memoryWaitStopSignal は EOF 期限で発火するシグナル、onResultEmitted は result を出力したことを通知するコールバック。
    type MemoryRunOptions = {
      abortController: AbortController;
      memoryWaitStopSignal?: AbortSignal;
      onResultEmitted?: () => void;
    };

    // 【補足】setTimeout / clearTimeout だけを偽物にする。setImmediate などは本物のままなので flushPromises() が使える。
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    // 【補足】ターン内でメモリ待機中（user メッセージ / continue_last_turn / モニター通知の 3 種類の起点）に EOF が来た場合:
    // 1. EOF 前は 10 秒経っても終わらない（期限は EOF から数える）
    // 2. EOF から 4,999ms では終わらず、5,000ms で終了する
    // 3. ターンの abortController は中断されない（期限はメモリ待機だけを打ち切る）
    // 4. 未完了のメモリタスクは追跡リストに残り、continue_turn_failed の診断も出ない
    // 'monitor' では、1 ターン目の中でモニター通知を発生させ、2 ターン目（通知処理ターン）でメモリ待機に入らせる。
    it.each(['user', 'continue', 'monitor'] as const)(
      'releases an active %s memory wait at the EOF deadline without aborting the turn',
      async (kind) => {
        const { memory, llmClient } = memoryFixture();
        const closeInput = deferred<void>();
        const enteredMemory = deferred<void>();
        let turn: MemoryRunOptions | undefined;
        let monitorCallback:
          | ((
              display: string,
              model: string,
              meta: {
                monitorId: string;
                status: string;
              },
            ) => void)
          | undefined;
        mockMonitorRegistry.setNotificationCallback.mockImplementation((cb) => {
          monitorCallback = cb;
        });
        if (kind === 'continue') installContinueDispatch();
        if (kind === 'monitor') {
          runNonInteractiveMock.mockImplementationOnce(async () => {
            monitorCallback?.(
              'ready',
              '<task-notification>ready</task-notification>',
              {
                monitorId: 'deadline-monitor',
                status: 'running',
              },
            );
          });
        }
        runNonInteractiveMock.mockImplementationOnce(
          async (...args: unknown[]) => {
            turn = args[4] as MemoryRunOptions;
            turn.onResultEmitted?.();
            const wait = waitForPendingMemoryTasks(
              llmClient,
              turn.abortController.signal,
              turn.memoryWaitStopSignal,
            );
            enteredMemory.resolve();
            await wait;
            return 0;
          },
        );
        mockInputReader.read = async function* () {
          yield createControlRequest('initialize');
          yield kind === 'continue'
            ? createContinueRequest()
            : createUserMessage('work');
          await closeInput.promise;
        };
        const listeners = process.listeners('SIGINT');
        let finished = false;
        const run = runNonInteractiveStreamJson(config, '').finally(() => {
          finished = true;
        });
        try {
          await enteredMemory.promise;
          await vi.advanceTimersByTimeAsync(10_000);
          expect(finished).toBe(false);
          expect(turn?.abortController.signal.aborted).toBe(false);
          expect(mockDispatcher.markInputClosed).not.toHaveBeenCalled();
          closeInput.resolve();
          await flushPromises();
          expect(mockDispatcher.markInputClosed).toHaveBeenCalledOnce();
          await vi.advanceTimersByTimeAsync(4_999);
          expect(finished).toBe(false);
          await vi.advanceTimersByTimeAsync(1);
          await flushPromises();
          expect(finished).toBe(true);
          expect(turn?.abortController.signal.aborted).toBe(false);
          expect(llmClient.getPendingMemoryTaskPromises()).toEqual([
            memory.promise,
          ]);
          expect(mockDispatcher.shutdown).toHaveBeenCalledOnce();
          expect(mockOutputAdapter.emitSystemMessage).not.toHaveBeenCalledWith(
            'continue_turn_failed',
            expect.anything(),
          );
          expect(process.listeners('SIGINT')).toEqual(listeners);
          expect(vi.getTimerCount()).toBe(0);
        } finally {
          closeInput.resolve();
          memory.resolve(0);
          await run;
        }
      },
    );

    // 【補足】ターン自体は即終了し、EOF 後の最終待機（drainAndShutdown）だけでメモリを待つケース。
    // 5,000ms ちょうどで終了し、メモリタスクは完了しないまま残ることを確認する。
    it('releases retained memory at EOF after 5000 ms without settling it', async () => {
      const { memory, llmClient } = memoryFixture();
      runNonInteractiveMock.mockResolvedValueOnce(130);
      mockInputReader.read = async function* () {
        yield createControlRequest('initialize');
        yield createUserMessage('previously interrupted');
      };
      let finished = false;
      const run = runNonInteractiveStreamJson(config, '').finally(() => {
        finished = true;
      });
      try {
        await flushPromises();
        expect(mockDispatcher.markInputClosed).toHaveBeenCalledOnce();
        expect(llmClient.getPendingMemoryTaskPromises).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(4_999);
        expect(finished).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await flushPromises();
        expect(finished).toBe(true);
        expect(llmClient.getPendingMemoryTaskPromises()).toEqual([
          memory.promise,
        ]);
        expect(mockDispatcher.shutdown).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        memory.resolve(0);
        await run;
      }
    });

    // 【補足】ターン内のメモリ待機中に EOF → 後から追加されたタスク（laterMemory）は最終待機で待つが、
    // その最終待機も同じ EOF からの 5,000ms の範囲で打ち切られることを確認する。
    // getPendingMemoryTaskPromises が 2 回（ターン内 + 最終待機）呼ばれ、終了時には laterMemory だけが残る。
    it('releases the active memory wait at EOF and bounds the final retained wait with its own window', async () => {
      const { memory, llmClient, append } = memoryFixture();
      const laterMemory = deferred<number>();
      const closeInput = deferred<void>();
      const enteredMemory = deferred<void>();
      runNonInteractiveMock.mockImplementationOnce(
        async (...args: unknown[]) => {
          const options = args[4] as MemoryRunOptions;
          const wait = waitForPendingMemoryTasks(
            llmClient,
            options.abortController.signal,
            options.memoryWaitStopSignal,
          );
          enteredMemory.resolve();
          await wait;
          return 0;
        },
      );
      mockInputReader.read = async function* () {
        yield createControlRequest('initialize');
        yield createUserMessage('work');
        await closeInput.promise;
      };
      let finished = false;
      const run = runNonInteractiveStreamJson(config, '').finally(() => {
        finished = true;
      });
      try {
        await enteredMemory.promise;
        append(laterMemory.promise);
        closeInput.resolve();
        await flushPromises();
        await vi.advanceTimersByTimeAsync(4_999);
        memory.resolve(1);
        await flushPromises();
        expect(llmClient.getPendingMemoryTaskPromises).toHaveBeenCalledTimes(2);
        expect(finished).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await flushPromises();
        expect(finished).toBe(true);
        expect(llmClient.getPendingMemoryTaskPromises()).toEqual([
          laterMemory.promise,
        ]);
        expect(mockDispatcher.shutdown).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        closeInput.resolve();
        memory.resolve(0);
        laterMemory.resolve(0);
        await run;
      }
    });

    // 【補足】EOF 時点で前面のターンがまだ長時間（60 秒）実行中の場合:
    // - ターンは中断されず、キュー済みの 2 件目のメッセージもその後ちゃんと処理される
    // - EOF シグナル（memoryWaitStopSignal）は発火済みなので、ターン内のメモリ待機はスキップされる
    // - 全作業が終わってからの最終待機には「新たな 5,000ms の猶予」が与えられ、その間に完了したメモリは正しく反映される
    // 「EOF から絶対時刻で 5 秒」にしてしまうと、長いターンの後でメモリ書き込みの機会が無くなるのを防ぐ設計。
    it('preserves foreground work and gives its memory a fresh window when it outlasts EOF', async () => {
      const { memory, llmClient } = memoryFixture();
      const foreground = deferred<void>();
      const optionsSeen: MemoryRunOptions[] = [];
      runNonInteractiveMock.mockImplementation(async (...args: unknown[]) => {
        const options = args[4] as MemoryRunOptions;
        optionsSeen.push(options);
        if (optionsSeen.length === 1) {
          await foreground.promise;
        }
        // The in-turn memory wait begins only after the foreground work,
        // long past any absolute EOF deadline: the released EOF signal
        // makes it skip without waiting, keeping the task identity for
        // the final window.
        // ターン内のメモリ待機は前面の作業が終わってから始まるので、EOF からの絶対的な期限は
        // とうに過ぎている。発火済みの EOF シグナルにより待機はすぐスキップされるが、
        // タスク自体は追跡リストに残り、最終待機の猶予（window）で待たれる。
        await waitForPendingMemoryTasks(
          llmClient,
          options.abortController.signal,
          options.memoryWaitStopSignal,
        );
        return 0;
      });
      mockInputReader.read = async function* () {
        yield createControlRequest('initialize');
        yield createUserMessage('first');
        yield createUserMessage('already accepted second');
      };
      let finished = false;
      const run = runNonInteractiveStreamJson(config, '').finally(() => {
        finished = true;
      });
      try {
        await flushPromises();
        expect(mockDispatcher.markInputClosed).toHaveBeenCalledOnce();
        expect(optionsSeen).toHaveLength(1);
        // Any absolute EOF deadline is long spent; the foreground turn is
        // still running, un-aborted, and its queued successor still runs
        // (R7-1: the window must bound the memory wait, not this work).
        // EOF からの絶対的な期限はとうに過ぎているが、前面のターンは中断されずに実行中で、
        // キュー済みの後続ターンも実行される
        // （R7-1: 猶予が制限するのはメモリ待機であって、この作業ではない）。
        await vi.advanceTimersByTimeAsync(60_000);
        expect(finished).toBe(false);
        expect(optionsSeen[0].abortController.signal.aborted).toBe(false);
        expect(optionsSeen[0].memoryWaitStopSignal?.aborted).toBe(true);
        foreground.resolve();
        await flushPromises();
        expect(finished).toBe(false);
        expect(optionsSeen).toHaveLength(2);
        expect(
          optionsSeen.every(
            (options) => !options.abortController.signal.aborted,
          ),
        ).toBe(true);
        expect(optionsSeen[0].memoryWaitStopSignal).toBe(
          optionsSeen[1].memoryWaitStopSignal,
        );
        // The final retained-memory drain opened a fresh window and is
        // still holding for the memory task past the old absolute bound.
        // 最終のメモリ待機は新しい猶予期間を開始しており、古い絶対期限を過ぎてもメモリタスクを待ち続けている。
        await vi.advanceTimersByTimeAsync(4_999);
        expect(finished).toBe(false);
        memory.resolve(1);
        await vi.waitFor(() => expect(finished).toBe(true), { timeout: 500 });
        // The write landed: the settled task left the pending list.
        // 書き込みが完了した: 完了したタスクは保留リストから外れている。
        expect(llmClient.getPendingMemoryTaskPromises()).toEqual([]);
        expect(mockDispatcher.shutdown).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        foreground.resolve();
        memory.resolve(0);
        await run;
      }
    });

    // 【補足】期限より前にメモリ完了 or SIGINT で終わった場合、EOF タイマー（待機中は 1 個）と SIGINT リスナーが片付き、
    // その後 5,000ms 経ってもタイマー経由で二重にシャットダウンされないことを確認する。
    it.each(['settlement', 'SIGINT'] as const)(
      'clears the EOF timer and signal handlers after early %s',
      async (completion) => {
        const { memory } = memoryFixture();
        mockInputReader.read = async function* () {
          yield createControlRequest('initialize');
        };
        const listeners = process.listeners('SIGINT');
        const run = runNonInteractiveStreamJson(config, '');
        try {
          await flushPromises();
          expect(vi.getTimerCount()).toBe(1);
          if (completion === 'SIGINT') process.emit('SIGINT');
          else memory.resolve(1);
          await run;
          expect(mockDispatcher.shutdown).toHaveBeenCalledOnce();
          expect(vi.getTimerCount()).toBe(0);
          expect(process.listeners('SIGINT')).toEqual(listeners);
          await vi.advanceTimersByTimeAsync(5_000);
          expect(mockDispatcher.shutdown).toHaveBeenCalledOnce();
        } finally {
          memory.resolve(0);
          await run;
        }
      },
    );

    // 【補足】最終待機中に例外が起きても、例外はそのまま呼び出し元へ伝わり、タイマーと SIGINT リスナーは片付くことを確認する。
    it('clears the EOF timer when the retained-memory drain throws', async () => {
      const { memory, llmClient } = memoryFixture();
      const failure = new Error('could not snapshot retained memory');
      llmClient.getPendingMemoryTaskPromises.mockImplementation(() => {
        throw failure;
      });
      mockInputReader.read = async function* () {
        yield createControlRequest('initialize');
      };
      const listeners = process.listeners('SIGINT');
      try {
        await expect(runNonInteractiveStreamJson(config, '')).rejects.toBe(
          failure,
        );
        expect(mockDispatcher.markInputClosed).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
        expect(process.listeners('SIGINT')).toEqual(listeners);
      } finally {
        memory.resolve(0);
      }
    });
  });

  // 【補足】EOF 時、バックグラウンドのワークフロー実行は abortAll() で中断されるが、
  // セッションはその完了（completion Promise）を待ってから終了することを確認する（途中で終わると後処理が失われる）。
  it('waits for a cancelled workflow to settle when stdin closes', async () => {
    let settle!: () => void;
    const completion = new Promise<void>((resolve) => {
      settle = resolve;
    });
    mockWorkflowRunRegistry.list.mockReturnValue([{ runId: 'wf_bg' }]);
    mockWorkflowRunRegistry.getHandle.mockReturnValue({ completion });
    runNonInteractiveMock.mockResolvedValueOnce(130);
    mockInputReader.read = async function* () {
      yield createUserMessage('Start a background workflow');
    };
    const finished = vi.fn();
    const run = runNonInteractiveStreamJson(config, '').then(finished);
    try {
      await vi.waitFor(() => {
        expect(mockWorkflowRunRegistry.abortAll).toHaveBeenCalledOnce();
      });
      expect(runNonInteractiveMock).toHaveBeenCalledOnce();
      expect(finished).not.toHaveBeenCalled();
    } finally {
      settle();
      await run;
    }
  });

  // 【補足】最初の initialize 制御リクエストが dispatcher に渡ること。第 2 引数 true は
  // 「エラーを呼び出し元に伝播させる」指定で、初期化失敗をセッション側で検知するため。
  it('initializes session and processes initialize control request', async () => {
    const initRequest = createControlRequest('initialize');

    mockInputReader.read = async function* () {
      yield initRequest;
    };

    await runNonInteractiveStreamJson(config, '');

    expect(mockDispatcher.dispatch).toHaveBeenCalledWith(initRequest, true);
  });

  // 【補足】初期化完了を待つ制御リクエスト（get_workflow_mode）が処理中でも、読み取りループは止まらず、
  // 後続の control_response（SDK 側 MCP サーバーの初期化応答）を処理できることを検証する。
  // 初期化は MCP 応答が届くまで終わらない設定なので、ループが止まるとデッドロック（互いに待ち合って永遠に進まない）になる。
  it('keeps MCP responses flowing while a Workflow mode getter awaits readiness', async () => {
    let releaseInitialization!: () => void;
    const initialization = new Promise<void>((resolve) => {
      releaseInitialization = resolve;
    });
    config = createConfig({ initialize: vi.fn(() => initialization) });
    let waitForInitialization!: () => Promise<void>;
    vi.mocked(ControlContext).mockImplementation((options) => {
      waitForInitialization = options.waitForInitialization!;
      return {} as ControlContext;
    });
    let getter: Promise<void> | undefined;
    let getterComplete = false;
    mockDispatcher.dispatch.mockImplementation((request: CLIControlRequest) => {
      if (request.request.subtype === 'get_workflow_mode') {
        getter = waitForInitialization().then(() => {
          getterComplete = true;
        });
        return getter;
      }
      return Promise.resolve();
    });
    mockDispatcher.handleControlResponse.mockImplementation(() => {
      expect(getterComplete).toBe(false);
      releaseInitialization();
    });
    mockDispatcher.waitForPendingIncomingRequests.mockImplementation(
      () => getter,
    );
    mockInputReader.read = async function* () {
      yield createControlRequest();
      yield {
        type: 'control_request',
        request_id: 'workflow-get',
        request: { subtype: 'get_workflow_mode' },
      };
      yield createControlResponse('mcp-initialize');
    };
    await runNonInteractiveStreamJson(config, '');
    expect(mockDispatcher.handleControlResponse).toHaveBeenCalledOnce();
    expect(getterComplete).toBe(true);
  });

  // 【補足】initialize 処理（ワークフローモード設定を含む）が失敗したら、後続の user メッセージをモデルに送らず、
  // エラーの result を出して終わることを確認する。設定が不整合なまま LLM を動かさないための安全策。
  it('does not dispatch the first prompt after an initial Workflow mode staging failure', async () => {
    mockDispatcher.dispatch.mockRejectedValueOnce(
      new Error('Conflicting Workflow mode'),
    );
    mockInputReader.read = async function* () {
      yield createControlRequest();
      yield createUserMessage('must not reach the model');
    };
    await runNonInteractiveStreamJson(config, '');
    expect(config.initialize).not.toHaveBeenCalled();
    expect(runNonInteractiveMock).not.toHaveBeenCalled();
    expect(mockOutputAdapter.emitResult).toHaveBeenCalled();
  });

  // 【補足】初期化中に 2 つ目の initialize が来たら即座に「初期化中なので後で再試行して」というエラー応答を返し、
  // 実行しないこと（dispatch は 1 回だけ）、その後の取り消し通知も dispatcher に渡ることを確認する。
  it('rejects a pending duplicate initialize without executing it after cancellation', async () => {
    let release!: () => void;
    const initialization = new Promise<void>((resolve) => {
      release = resolve;
    });
    config = createConfig({ initialize: vi.fn(() => initialization) });
    const first = createControlRequest();
    const duplicate: CLIControlRequest = {
      type: 'control_request',
      request_id: 'pending-duplicate',
      request: { subtype: 'initialize', effort: 'low' },
    };
    let responseBeforeReady: unknown;
    mockInputReader.read = async function* () {
      try {
        yield first;
        await vi.waitFor(() =>
          expect(config.initialize).toHaveBeenCalledOnce(),
        );
        yield duplicate;
        await Promise.resolve();
        responseBeforeReady = mockOutputAdapter.send.mock.calls.find(
          ([frame]) => frame.response?.request_id === duplicate.request_id,
        )?.[0];
        yield {
          type: 'control_cancel_request',
          request_id: duplicate.request_id,
        } as ControlCancelRequest;
      } finally {
        release();
      }
    };

    await runNonInteractiveStreamJson(config, '');

    expect(responseBeforeReady).toEqual({
      type: 'control_response',
      response: {
        subtype: 'error',
        request_id: duplicate.request_id,
        error: 'Session initialization is in progress. Try again when ready.',
      },
    });
    expect(mockDispatcher.dispatch).toHaveBeenCalledExactlyOnceWith(
      first,
      true,
    );
    expect(mockDispatcher.handleCancel).toHaveBeenCalledWith(
      duplicate.request_id,
    );
    expect(config.initialize).toHaveBeenCalledOnce();
  });

  // 【補足】initialize のペイロード検証（例: 不正な effort 値）で失敗した後は、再度の initialize も
  // 「Session initialization failed: …」として拒否し、user メッセージもモデルへ送らず、エラー result を 1 回だけ出す。
  it('rejects another initialize after payload validation fails', async () => {
    const initialRequest = createControlRequest();
    const retryRequest = {
      ...createControlRequest(),
      request_id: 'initialize-retry',
    };
    const error = new Error(
      'Invalid effort value. Supported: low, medium, high, xhigh, max',
    );
    mockDispatcher.dispatch.mockImplementation(
      async (request: CLIControlRequest, propagateError = false) => {
        const failed = request.request_id === initialRequest.request_id;
        mockOutputAdapter.send({
          type: 'control_response',
          response: failed
            ? {
                subtype: 'error',
                request_id: request.request_id,
                error: error.message,
              }
            : {
                subtype: 'success',
                request_id: request.request_id,
                response: { subtype: 'initialize' },
              },
        });
        if (failed && propagateError) throw error;
      },
    );
    mockInputReader.read = async function* () {
      yield initialRequest;
      yield retryRequest;
      yield createUserMessage('must not reach the model');
    };

    await runNonInteractiveStreamJson(config, '');

    expect(mockDispatcher.dispatch).toHaveBeenCalledExactlyOnceWith(
      initialRequest,
      true,
    );
    expect(mockOutputAdapter.send.mock.calls.map(([frame]) => frame)).toEqual([
      {
        type: 'control_response',
        response: {
          subtype: 'error',
          request_id: initialRequest.request_id,
          error: error.message,
        },
      },
      {
        type: 'control_response',
        response: {
          subtype: 'error',
          request_id: retryRequest.request_id,
          error: `Session initialization failed: ${error.message}`,
        },
      },
    ]);
    expect(config.initialize).not.toHaveBeenCalled();
    expect(runNonInteractiveMock).not.toHaveBeenCalled();
    expect(mockOutputAdapter.emitResult).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        isError: true,
        errorMessage: error.message,
      }),
    );
  });

  // 【補足】config.initialize() が進行中の間の initialize 再送は「初期化中」エラーで拒否し、
  // 初期化が確定した後の initialize には、その確定結果（成功なら success、失敗なら failed エラー）をそのまま返す。
  // 成功時は user メッセージが処理され、失敗時はエラー result が出てモデルは呼ばれない。
  it.each([true, false])(
    'rejects a pending initialize and preserves the settled config outcome (success=%s)',
    async (succeeds) => {
      let resolveInitialization!: () => void;
      let rejectInitialization!: (error: Error) => void;
      const initialization = new Promise<void>((resolve, reject) => {
        resolveInitialization = resolve;
        rejectInitialization = reject;
      });
      let initializationStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        initializationStarted = resolve;
      });
      config = createConfig({
        initialize: vi.fn(() => {
          initializationStarted();
          return initialization;
        }),
      });
      const initialRequest = createControlRequest();
      const retryRequest = {
        ...createControlRequest(),
        request_id: 'initialize-retry',
      };
      const settledRequest = {
        ...createControlRequest(),
        request_id: 'initialize-settled',
      };
      const error = new Error('bad credentials');
      mockDispatcher.dispatch.mockImplementation(
        async (request: CLIControlRequest) => {
          mockOutputAdapter.send({
            type: 'control_response',
            response: {
              subtype: 'success',
              request_id: request.request_id,
              response: { subtype: 'initialize' },
            },
          });
        },
      );
      mockDispatcher.handleControlResponse.mockImplementation(() => {
        if (succeeds) resolveInitialization();
        else rejectInitialization(error);
      });
      let dispatchesWhileInitializing: number | undefined;
      mockInputReader.read = async function* () {
        yield initialRequest;
        await started;
        yield retryRequest;
        dispatchesWhileInitializing = mockDispatcher.dispatch.mock.calls.length;
        yield createControlResponse('mcp-initialize');
        yield createUserMessage('run only after successful initialization');
        await vi.waitFor(() => {
          if (succeeds) expect(runNonInteractiveMock).toHaveBeenCalledOnce();
          else expect(mockOutputAdapter.emitResult).toHaveBeenCalledOnce();
        });
        yield settledRequest;
      };

      await runNonInteractiveStreamJson(config, '');

      expect(dispatchesWhileInitializing).toBe(1);
      expect(
        mockDispatcher.handleControlResponse,
      ).toHaveBeenCalledExactlyOnceWith(
        createControlResponse('mcp-initialize'),
      );
      expect(config.initialize).toHaveBeenCalledOnce();
      expect(mockOutputAdapter.send).toHaveBeenCalledTimes(3);
      expect(mockOutputAdapter.send).toHaveBeenNthCalledWith(2, {
        type: 'control_response',
        response: {
          subtype: 'error',
          request_id: retryRequest.request_id,
          error: 'Session initialization is in progress. Try again when ready.',
        },
      });
      expect(mockOutputAdapter.send).toHaveBeenLastCalledWith({
        type: 'control_response',
        response: succeeds
          ? {
              subtype: 'success',
              request_id: settledRequest.request_id,
              response: { subtype: 'initialize' },
            }
          : {
              subtype: 'error',
              request_id: settledRequest.request_id,
              error: `Session initialization failed: ${error.message}`,
            },
      });
      expect(mockDispatcher.dispatch).toHaveBeenCalledTimes(succeeds ? 2 : 1);
      expect(runNonInteractiveMock).toHaveBeenCalledTimes(succeeds ? 1 : 0);
      expect(mockOutputAdapter.emitResult).toHaveBeenCalledTimes(
        succeeds ? 0 : 1,
      );
    },
  );

  // 【補足】起動前に既に表示済みの警告を二重に出さず、遅延初期化（initialize 時）で新たに増えた警告だけを stderr に出す。
  it('writes only warnings produced during deferred initialization to stderr', async () => {
    const warnings = ['Warning: already emitted before stream-json startup'];
    const stderrWrite = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    config = createConfig({
      getWarnings: () => warnings,
      initialize: vi.fn().mockImplementation(async () => {
        warnings.push('Warning: emitted during stream-json initialization');
      }),
    });

    mockInputReader.read = async function* () {
      yield createControlRequest('initialize');
    };

    await runNonInteractiveStreamJson(config, '');

    expect(stderrWrite).toHaveBeenCalledWith(
      'Warning: emitted during stream-json initialization\n',
    );
    expect(stderrWrite).not.toHaveBeenCalledWith(
      'Warning: already emitted before stream-json startup\n',
    );
  });

  // 【補足】initialize 無しでいきなり user メッセージが来る「ダイレクトモード」でも処理されることを確認する。
  // runNonInteractive の引数: [2] = 入力テキスト、[3] = promptId、[4] = オプション（abortController・出力アダプター等）。
  it('processes user message when received as first message', async () => {
    const userMessage = createUserMessage('Hello world');

    mockInputReader.read = async function* () {
      yield userMessage;
    };

    await runNonInteractiveStreamJson(config, '');

    expect(runNonInteractiveMock).toHaveBeenCalledTimes(1);
    const runCall = runNonInteractiveMock.mock.calls[0];
    expect(runCall[2]).toBe('Hello world'); // Direct text, not processed （加工されていない生のテキスト）
    expect(typeof runCall[3]).toBe('string'); // promptId （ターンの ID）
    expect(runCall[4]).toEqual(
      expect.objectContaining({
        abortController: expect.any(AbortController),
        adapter: mockOutputAdapter,
      }),
    );
  });

  // 【補足】再開でない新規セッションでは promptId が「セッション ID + ######## + 連番 1」から始まる。
  it('mints a fresh promptId chain when nothing was resumed', async () => {
    mockInputReader.read = async function* () {
      yield createUserMessage('Hello world');
    };

    await runNonInteractiveStreamJson(config, '');

    expect(runNonInteractiveMock.mock.calls[0][3]).toBe(
      'test-session########1',
    );
  });

  // 【補足】origin.kind = 'human' と明示されたメッセージだけ humanInput（ワークフロー意図判定に使う人間の入力）を渡し、
  // 前後の宣言なしメッセージには渡さない（メッセージごとの判定で、前の値を引き継がない）ことを確認する。
  // userMessage（元メッセージ全体）はオプションに含めない。
  it('forwards only per-message declared human input to the execution loop', async () => {
    const human = createUserMessage('workflow declared');
    human.origin = { kind: 'human' };
    mockInputReader.read = async function* () {
      yield createUserMessage('workflow unknown before');
      await vi.waitFor(() =>
        expect(runNonInteractiveMock).toHaveBeenCalledTimes(1),
      );
      yield human;
      await vi.waitFor(() =>
        expect(runNonInteractiveMock).toHaveBeenCalledTimes(2),
      );
      yield createUserMessage('workflow unknown after');
    };

    await runNonInteractiveStreamJson(config, '');

    expect(runNonInteractiveMock).toHaveBeenCalledTimes(3);
    expect(
      runNonInteractiveMock.mock.calls.map((call) => call[4].humanInput),
    ).toEqual([undefined, { text: 'workflow declared' }, undefined]);
    for (const call of runNonInteractiveMock.mock.calls) {
      expect(call[4]).not.toHaveProperty('userMessage');
    }
  });

  // 【補足】text とそれ以外（画像など）のブロックが混在するメッセージでは、入力テキスト（[2]）は全ブロックを連結したものだが、
  // 別途 promptParts として「text だけ」と「それ以外のブロック（JSON 文字列）」を分けて渡す。
  // text だけのメッセージでは promptParts を付けない。【推測】ワークフロー意図判定などで本文テキストだけを使うため。
  it('passes the text blocks apart from the others only when a message has both', async () => {
    const image = {
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: 'AAAA' },
    };
    const mixed = createUserMessage('');
    mixed.message.content = [
      { type: 'text', text: 'Describe' },
      image,
      { type: 'text', text: 'briefly' },
    ] as CLIUserMessage['message']['content'];
    const textOnly = createUserMessage('');
    textOnly.message.content = [{ type: 'text', text: 'Hello' }];
    mockInputReader.read = async function* () {
      yield mixed;
      await vi.waitFor(() =>
        expect(runNonInteractiveMock).toHaveBeenCalledTimes(1),
      );
      yield textOnly;
    };

    await runNonInteractiveStreamJson(config, '');

    expect(runNonInteractiveMock).toHaveBeenCalledTimes(2);
    const [first, second] = runNonInteractiveMock.mock.calls;
    expect(first[2]).toBe(`Describe\n${JSON.stringify(image)}\nbriefly`);
    expect(first[4].promptParts).toEqual({
      text: 'Describe\nbriefly',
      blocks: [JSON.stringify(image)],
    });
    expect(second[2]).toBe('Hello');
    expect(second[4]).not.toHaveProperty('promptParts');
  });

  // 【補足】tool_result を含むメッセージや parent_tool_use_id 付きメッセージ（ツール呼び出しへの応答）には
  // fromTool: true を付け、人間が打ったメッセージとは区別する。普通の入力には fromTool を付けない。
  it('marks a message that answers a tool call as one no person typed', async () => {
    const result = createUserMessage('');
    result.message.content = [
      { type: 'tool_result', tool_use_id: 't1', content: 'ok' },
    ] as CLIUserMessage['message']['content'];
    const scoped = createUserMessage('Go on');
    scoped.parent_tool_use_id = 't1';
    const typed = createUserMessage('Hello');
    mockInputReader.read = async function* () {
      for (const message of [result, scoped, typed]) {
        const calls = runNonInteractiveMock.mock.calls.length;
        yield message;
        await vi.waitFor(() =>
          expect(runNonInteractiveMock).toHaveBeenCalledTimes(calls + 1),
        );
      }
    };

    await runNonInteractiveStreamJson(config, '');

    const [first, second, third] = runNonInteractiveMock.mock.calls;
    expect(first[4].fromTool).toBe(true);
    expect(second[4].fromTool).toBe(true);
    expect(third[4]).not.toHaveProperty('fromTool');
  });

  it('seeds the promptId counter past turns the resumed transcript claims', async () => {
    // A resumed headless chain reuses the session id, so restarting the
    // counter at 1 would re-mint ids the previous run already persisted —
    // loadSession keeps only the last file-history snapshot per promptId,
    // silently dropping the earlier run's /rewind target for that turn.
    //
    // 日本語
    // 再開されたヘッドレスの会話チェーンは同じセッション ID を使い回すため、カウンターを 1 からやり直すと、
    // 前回の実行で保存済みの ID を再発行してしまう。loadSession は promptId ごとに最後のファイル履歴スナップショット
    // しか残さないので、前回のそのターンの /rewind（巻き戻し）先が黙って失われる。
    config = createConfig({
      getResumedSessionData: () => ({
        conversation: {
          sessionId: 'test-session',
          messages: [
            createResumedUserRecord('first turn'),
            createResumedUserRecord('second turn'),
            createResumedTelemetryRecord('test-session########5'),
          ],
        },
      }),
    });

    mockInputReader.read = async function* () {
      yield createUserMessage('third turn');
    };

    await runNonInteractiveStreamJson(config, '');

    // 5 is the highest turn the transcript claims (a ui_telemetry record from
    // the previous run), not the 2 user turns it happens to contain.
    // 基準になるのは、記録が主張する最大のターン番号 5（前回実行の ui_telemetry 記録）であって、
    // 含まれているユーザーターン数の 2 ではない。
    expect(runNonInteractiveMock.mock.calls[0][3]).toBe(
      'test-session########6',
    );
  });

  // 【補足】promptId を含む記録が無い場合は、再開した会話のユーザーターン数（3）を基準に次の 4 から採番する。
  it('falls back to the resumed user-turn count when no promptId is persisted', async () => {
    config = createConfig({
      getResumedSessionData: () => ({
        conversation: {
          sessionId: 'test-session',
          messages: [
            createResumedUserRecord('first turn'),
            createResumedUserRecord('second turn'),
            createResumedUserRecord('third turn'),
          ],
        },
      }),
    });

    mockInputReader.read = async function* () {
      yield createUserMessage('fourth turn');
    };

    await runNonInteractiveStreamJson(config, '');

    expect(runNonInteractiveMock.mock.calls[0][3]).toBe(
      'test-session########4',
    );
  });

  it('processes multiple user messages sequentially', async () => {
    // Initialize first to enable multi-query mode
    // まず initialize を送り、複数クエリ（マルチクエリ）モードを有効にする
    const initRequest = createControlRequest('initialize');
    const userMessage1 = createUserMessage('First message');
    const userMessage2 = createUserMessage('Second message');

    mockInputReader.read = async function* () {
      yield initRequest;
      yield userMessage1;
      yield userMessage2;
    };

    await runNonInteractiveStreamJson(config, '');

    expect(runNonInteractiveMock).toHaveBeenCalledTimes(2);
  });

  it('processes direct-mode startup messages in arrival order', async () => {
    // No `initialize` control request: the first frame is a user message, so
    // the session takes the direct-mode path.
    // initialize 制御リクエストは無し: 最初のフレームが user メッセージなので、セッションはダイレクトモードの経路を通る。
    // 【補足】設定の初期化（initialize）が終わる前に 2 件のメッセージが届いても、到着順に処理されることを確認する。
    let releaseInit: () => void = () => {};
    config = createConfig({
      initialize: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            releaseInit = resolve;
          }),
      ),
    });

    mockInputReader.read = async function* () {
      yield createUserMessage('First message');
      yield createUserMessage('Second message');
      // Both frames have already reached the read loop by the time the
      // generator resumes here, so config initialization is still pending
      // for both of them. No sleeps, no polling.
      // ジェネレーターがここで再開する時点で、両フレームはすでに読み取りループに届いており、
      // どちらについても設定の初期化はまだ保留中である。sleep もポーリングも使っていない。
      releaseInit();
    };

    await runNonInteractiveStreamJson(config, '');

    expect(runNonInteractiveMock.mock.calls.map((call) => call[2])).toEqual([
      'First message',
      'Second message',
    ]);
  });

  it('mints the first direct-mode promptId after initialization resolves', async () => {
    // Resumed data only becomes authoritative once initialize() re-reads the
    // session file, so a promptId minted before that await restarts the
    // counter at 1 and re-mints ids the previous run already persisted.
    //
    // 日本語
    // 再開データは initialize() がセッションファイルを読み直して初めて確定する。そのため、その await より前に
    // promptId を発行するとカウンターが 1 からやり直しになり、前回の実行で保存済みの ID を再発行してしまう。
    let releaseInit: () => void = () => {};
    let initResolved = false;
    config = createConfig({
      initialize: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            releaseInit = () => {
              initResolved = true;
              resolve();
            };
          }),
      ),
      getResumedSessionData: () =>
        initResolved
          ? {
              conversation: {
                sessionId: 'test-session',
                messages: [
                  createResumedUserRecord('first turn'),
                  createResumedTelemetryRecord('test-session########5'),
                ],
              },
            }
          : undefined,
    });

    mockInputReader.read = async function* () {
      yield createUserMessage('resumed turn');
      // The frame reaches the read loop while initialize() is still pending.
      // initialize() がまだ保留中の間に、フレームは読み取りループに届いている。
      releaseInit();
    };

    await runNonInteractiveStreamJson(config, '');

    expect(runNonInteractiveMock).toHaveBeenCalledTimes(1);
    expect(runNonInteractiveMock.mock.calls[0][3]).toBe(
      'test-session########6',
    );
  });

  it('reports one error result when direct-mode config initialization fails', async () => {
    // The first user message is enqueued before config initialization is
    // awaited, so a rejected initialize() reaches the queued message and
    // surfaces as a terminal result frame instead of leaving an SDK consumer
    // waiting on a frame that is never written.
    //
    // 日本語
    // 最初の user メッセージは設定の初期化を await する前にキューに積まれる。そのため initialize() が reject されると
    // その失敗はキュー済みメッセージに届き、終端の result フレームとして表に出る。
    // そうしないと SDK 利用者は、永遠に書かれないフレームを待ち続けることになる。
    config = createConfig({
      initialize: vi.fn().mockRejectedValue(new Error('bad credentials')),
    });

    mockInputReader.read = async function* () {
      yield createUserMessage('Only message');
    };

    await runNonInteractiveStreamJson(config, '');

    expect(runNonInteractiveMock).not.toHaveBeenCalled();
    expect(mockOutputAdapter.emitResult).toHaveBeenCalledTimes(1);
    expect(mockOutputAdapter.emitResult).toHaveBeenCalledWith(
      expect.objectContaining({
        isError: true,
        errorMessage: 'bad credentials',
      }),
    );
  });

  // 【補足】ここから continue_last_turn（直前の中断ターンの再開）のテスト群。
  // 応答 { accepted, interruption } の意味: accepted = 再開を受け付けたか、interruption = 直前ターンの中断種別
  // （'interrupted_prompt' = 応答途中で中断された、'none' = 再開すべき中断が無い）。
  // このテスト: LLM クライアントが未初期化なら再開できないので拒否し、ターンも実行しない。
  it('rejects continue_last_turn when the Gemini client is not initialized', async () => {
    const { continueResults } = installContinueDispatch();
    config = createConfig({
      getLlmClient: vi.fn().mockReturnValue(undefined),
    });
    const initRequest = createControlRequest('initialize');
    const continueRequest = createContinueRequest();

    mockInputReader.read = async function* () {
      yield initRequest;
      yield continueRequest;
    };

    await runNonInteractiveStreamJson(config, '');

    expect(continueResults).toEqual([
      { accepted: false, interruption: 'none' },
    ]);
    expect(runNonInteractiveMock).not.toHaveBeenCalled();
  });

  // 【補足】復旧用の履歴（getHistoryForRecovery、末尾 50 件）が「モデルの応答で正常に終わっている」なら、
  // 生の履歴末尾が user で終わっていても再開を拒否する。判定は履歴全体ではなく末尾 50 件に限定（bounded）して行う。
  it('rejects continuation using classifiable history before the bounded pre-check', async () => {
    const { continueResults } = installContinueDispatch();
    const { llmClient } = createInitializedLlmClient([
      { role: 'user', parts: [{ text: 'restored context' }] },
    ]);
    const getHistoryForRecovery = vi.fn(() => [
      { role: 'model', parts: [{ text: 'Done.' }] },
    ]);
    Object.assign(llmClient.getChat(), { getHistoryForRecovery });
    mockInputReader.read = async function* () {
      yield createControlRequest('initialize');
      yield createContinueRequest();
    };

    await runNonInteractiveStreamJson(config, '');

    expect(getHistoryForRecovery).toHaveBeenCalledWith(50);
    expect(continueResults).toEqual([
      { accepted: false, interruption: 'none' },
    ]);
    expect(runNonInteractiveMock).not.toHaveBeenCalled();
  });

  // 【補足】履歴末尾がモデルの応答（正常終了）なら再開対象が無いので拒否する。
  it('rejects continue_last_turn when the last turn ended cleanly', async () => {
    const { continueResults } = installContinueDispatch();
    const { getHistoryTail } = createInitializedLlmClient([
      { role: 'model', parts: [{ text: 'done' }] },
    ]);
    const initRequest = createControlRequest('initialize');
    const continueRequest = createContinueRequest();

    mockInputReader.read = async function* () {
      yield initRequest;
      yield continueRequest;
    };

    await runNonInteractiveStreamJson(config, '');

    expect(getHistoryTail).toHaveBeenCalledWith(50);
    expect(continueResults).toEqual([
      { accepted: false, interruption: 'none' },
    ]);
    expect(runNonInteractiveMock).not.toHaveBeenCalled();
  });

  // 【補足】会話記録に、どの種類の中断か判別できない古い形式（legacy）のキャンセル記録（turn_result: cancelled）がある場合、
  // 安全側に倒して再開を拒否する。中断の性質が不明なまま再開すると、二重実行などの危険があるため【推測】。
  it('refuses stream-json continuation of an unknown legacy cancellation', async () => {
    const { continueResults } = installContinueDispatch();
    createInitializedLlmClient([
      { role: 'user', parts: [{ text: 'resume me' }] },
    ]);
    vi.mocked(
      config.getChatRecordingService()!.readActiveTranscriptChain,
    ).mockResolvedValue([
      {
        ...createResumedTelemetryRecord('legacy-daemon'),
        subtype: 'turn_result',
        systemPayload: {
          promptId: 'legacy-daemon',
          state: 'cancelled',
          cancelledAt: 1,
          endedAt: 2,
        },
      },
    ]);
    mockInputReader.read = async function* () {
      yield createControlRequest('initialize');
      yield createContinueRequest();
    };
    await runNonInteractiveStreamJson(config, '');
    expect(continueResults).toEqual([
      { accepted: false, interruption: 'none' },
    ]);
    expect(runNonInteractiveMock).not.toHaveBeenCalled();
  });

  // 【補足】再開ターンの実行中に 2 回目の continue_last_turn が来ても受け付けない（accepted: false）。
  // 実行は 1 回だけで、runNonInteractive には continueInterrupted: true が渡される。
  // 重複実行すると同じ中断ターンを 2 回やり直し、ツールの二重実行などにつながる。
  it('deduplicates continue_last_turn while a continuation is pending or running', async () => {
    const { continueResults } = installContinueDispatch();
    createInitializedLlmClient([
      { role: 'user', parts: [{ text: 'resume me' }] },
    ]);
    const initRequest = createControlRequest('initialize');
    const firstContinue = createContinueRequest('req-continue-1');
    const secondContinue = createContinueRequest('req-continue-2');
    let releaseContinue!: () => void;
    let continueRunCount = 0;
    runNonInteractiveMock.mockImplementation(() => {
      continueRunCount++;
      if (continueRunCount === 1) {
        return new Promise<void>((resolve) => {
          releaseContinue = resolve;
        });
      }
      return Promise.resolve();
    });

    mockInputReader.read = async function* () {
      yield initRequest;
      yield firstContinue;
      await vi.waitFor(() => {
        expect(runNonInteractiveMock).toHaveBeenCalledTimes(1);
      });
      yield secondContinue;
      await vi.waitFor(() => {
        expect(continueResults).toHaveLength(2);
      });
      releaseContinue();
    };

    await runNonInteractiveStreamJson(config, '');

    expect(continueResults).toEqual([
      { accepted: true, interruption: 'interrupted_prompt' },
      { accepted: false, interruption: 'interrupted_prompt' },
    ]);
    expect(runNonInteractiveMock).toHaveBeenCalledTimes(1);
    expect(runNonInteractiveMock).toHaveBeenCalledWith(
      config,
      expect.objectContaining({ merged: expect.any(Object) }),
      '',
      expect.stringContaining('test-session'),
      expect.objectContaining({ continueInterrupted: true }),
    );
  });

  // 【補足】実行中のターンが無いときに interrupt が来ても、再開可能な状態は失われず、その後の continue_last_turn は受け付けられる。
  it('keeps continue_last_turn available after an interrupt with no active turn', async () => {
    const { continueResults, getControlContext } = installContinueDispatch();
    createInitializedLlmClient([
      { role: 'user', parts: [{ text: 'resume me' }] },
    ]);
    const initRequest = createControlRequest('initialize');

    mockInputReader.read = async function* () {
      yield initRequest;
      await vi.waitFor(() => {
        expect(getControlContext()).toBeDefined();
      });
      getControlContext()?.onInterrupt?.();
      continueResults.push(await getControlContext()?.onContinueLastTurn?.());
    };

    await runNonInteractiveStreamJson(config, '');

    expect(continueResults).toEqual([
      { accepted: true, interruption: 'interrupted_prompt' },
    ]);
    expect(runNonInteractiveMock).toHaveBeenCalledTimes(1);
  });

  // 【補足】interrupt はセッション全体ではなく「実行中のターン」の AbortController だけを中断する。
  // セッション全体のシグナル（abortSignal）は中断されず、次のプロンプトは新しい AbortController で正常に処理される。
  it('interrupts only the active turn and accepts a later prompt', async () => {
    let controlContext: CapturedControlContext | undefined;
    (ControlContext as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      (options: CapturedControlContext) => {
        controlContext = options;
        return {};
      },
    );

    const turnControllers: AbortController[] = [];
    runNonInteractiveMock.mockImplementation(
      (
        _config: Config,
        _settings: unknown,
        _input: string,
        _promptId: string,
        options: { abortController: AbortController },
      ) => {
        const turnController = options.abortController;
        turnControllers.push(turnController);
        if (turnControllers.length > 1) {
          return Promise.resolve();
        }
        return new Promise<void>((resolve) => {
          turnController.signal.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
      },
    );

    mockInputReader.read = async function* () {
      yield createControlRequest('initialize');
      yield createUserMessage('first prompt');
      await vi.waitFor(() => {
        expect(turnControllers).toHaveLength(1);
        expect(controlContext).toBeDefined();
      });

      expect(controlContext?.getActiveTurnAbortSignal?.()).toBe(
        turnControllers[0]?.signal,
      );
      controlContext?.onInterrupt?.();
      expect(turnControllers[0]?.signal.aborted).toBe(true);
      expect(controlContext?.abortSignal?.aborted).toBe(false);

      yield createUserMessage('second prompt');
    };

    await runNonInteractiveStreamJson(config, '');

    expect(runNonInteractiveMock).toHaveBeenCalledTimes(2);
    expect(turnControllers[1]).not.toBe(turnControllers[0]);
    expect(turnControllers[1]?.signal.aborted).toBe(false);
  });

  // 【補足】受け付け済みの再開ターンが、実行前にセッション終了（SIGTERM）で破棄された場合でも、
  // SDK 側が result を永遠に待たないよう、エラーの result を必ず 1 件出すことを確認する。
  it('emits a terminal error result when an accepted continuation is abandoned by shutdown', async () => {
    const { continueResults, getControlContext } = installContinueDispatch();
    createInitializedLlmClient([
      { role: 'user', parts: [{ text: 'resume me' }] },
    ]);
    const initRequest = createControlRequest('initialize');
    const userMessage = createUserMessage('first turn');

    // Block the in-flight user turn so the continuation accepted below stays
    // queued (pendingContinueTurn) instead of being picked up by the work loop.
    // 実行中の user ターンを止めておき、下で受け付ける再開ターンがワークループに拾われず
    // キュー（pendingContinueTurn）に残ったままになるようにする。
    let releaseFirstTurn!: () => void;
    runNonInteractiveMock.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseFirstTurn = resolve;
        }),
    );

    mockInputReader.read = async function* () {
      yield initRequest;
      yield userMessage;
      // Wait until the first (user-message) turn is actually running.
      // 最初の（user メッセージの）ターンが実際に実行中になるまで待つ。
      await vi.waitFor(() => {
        expect(runNonInteractiveMock).toHaveBeenCalledTimes(1);
        expect(getControlContext()).toBeDefined();
      });
      // Accept a continuation: an interrupted turn exists and no continuation is
      // pending yet, so pendingContinueTurn becomes true. ensureProcessingStarted
      // is a no-op because the user-message work loop is already running.
      // 再開を受け付ける: 中断されたターンがあり、保留中の再開はまだ無いので pendingContinueTurn が true になる。
      // user メッセージのワークループがすでに動いているため、ensureProcessingStarted は何もしない。
      continueResults.push(await getControlContext()?.onContinueLastTurn?.());
      // Begin a real session shutdown before the continuation can run, then
      // let the work loop unwind. Its abort guard skips the pending work.
      // 再開ターンが走る前に本物のセッション終了を開始し、ワークループを終わらせる。
      // ループの中断チェックにより保留中の作業はスキップされる。
      process.emit('SIGTERM', 'SIGTERM');
      releaseFirstTurn();
    };

    await runNonInteractiveStreamJson(config, '');

    expect(continueResults).toEqual([
      { accepted: true, interruption: 'interrupted_prompt' },
    ]);
    // The continuation itself never ran (only the first user turn did).
    // 再開ターン自体は一度も実行されていない（実行されたのは最初の user ターンだけ）。
    expect(runNonInteractiveMock).toHaveBeenCalledTimes(1);
    expect(mockOutputAdapter.emitResult).toHaveBeenCalledWith(
      expect.objectContaining({
        isError: true,
        errorMessage: 'Continuation abandoned: session shut down before it ran',
      }),
    );
  });

  // 【補足】受け付けた再開ターンが例外で失敗したら、'Continue turn failed: …' のエラー result を出す。
  it('emits an error result when a scheduled continue turn fails', async () => {
    const { continueResults } = installContinueDispatch();
    createInitializedLlmClient([
      { role: 'user', parts: [{ text: 'resume me' }] },
    ]);
    const initRequest = createControlRequest('initialize');
    const continueRequest = createContinueRequest();
    runNonInteractiveMock.mockRejectedValueOnce(new Error('continue failed'));

    mockInputReader.read = async function* () {
      yield initRequest;
      yield continueRequest;
      await vi.waitFor(() => {
        expect(continueResults).toHaveLength(1);
      });
    };

    await runNonInteractiveStreamJson(config, '');

    expect(continueResults).toEqual([
      { accepted: true, interruption: 'interrupted_prompt' },
    ]);
    expect(mockOutputAdapter.emitResult).toHaveBeenCalledWith(
      expect.objectContaining({
        isError: true,
        errorMessage: 'Continue turn failed: continue failed',
      }),
    );
  });

  // 【補足】会話記録（チャット記録）の書き込み失敗（例: ディスクフル）が起きた場合、
  // flush → 警告メッセージ（session_recording_degraded）→ エラー result の順で出力されることを確認する。
  // result が先に出ると SDK 側はセッション完了と判断し、記録が劣化した警告を受け取れない可能性がある。
  it('flushes recording failures before a session-level error result', async () => {
    const { continueResults } = installContinueDispatch();
    createInitializedLlmClient([
      { role: 'user', parts: [{ text: 'resume me' }] },
    ]);
    const order: string[] = [];
    let failureListener:
      | ((event: { sessionId: string; error: Error }) => void)
      | undefined;
    let flushCount = 0;
    config = createConfig({
      getLlmClient: vi.fn().mockReturnValue(config.getLlmClient()),
      onChatRecordingFailure: (
        listener: (event: { sessionId: string; error: Error }) => void,
      ) => {
        failureListener = listener;
        return vi.fn();
      },
      getChatRecordingService: () => ({
        readActiveTranscriptChain: vi.fn().mockResolvedValue([]),
        finalize: () => order.push('finalize'),
        flush: async () => {
          order.push('flush');
          if (flushCount++ === 0) {
            failureListener?.({
              sessionId: 'affected-session',
              error: new Error('disk full'),
            });
          }
        },
      }),
    });
    mockOutputAdapter.emitMessage.mockImplementation(() => {
      order.push('warning');
    });
    mockOutputAdapter.emitResult.mockImplementation(() => {
      order.push('result');
    });
    runNonInteractiveMock.mockRejectedValueOnce(new Error('continue failed'));
    const initRequest = createControlRequest('initialize');
    const continueRequest = createContinueRequest();
    mockInputReader.read = async function* () {
      yield initRequest;
      yield continueRequest;
      await vi.waitFor(() => {
        expect(continueResults).toHaveLength(1);
      });
    };

    await runNonInteractiveStreamJson(config, '');

    expect(order.slice(0, 3)).toEqual(['flush', 'warning', 'result']);
    expect(mockOutputAdapter.emitMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        subtype: 'session_recording_degraded',
        session_id: 'affected-session',
      }),
    );
  });

  // 【補足】「1 ターンにつき result は 1 件」という契約の検証。ターン内ですでにエラー result を出した後に例外になっても、
  // セッション側で 2 件目の result を出さない（onResultEmitted で出力済みを通知している）。
  it('does not emit a second result when a failed continue turn already reported one', async () => {
    const { continueResults } = installContinueDispatch();
    createInitializedLlmClient([
      { role: 'user', parts: [{ text: 'resume me' }] },
    ]);
    const initRequest = createControlRequest('initialize');
    const continueRequest = createContinueRequest();
    runNonInteractiveMock.mockImplementationOnce(async (...args: unknown[]) => {
      const options = args[4] as {
        adapter: StreamJsonOutputAdapter;
        onResultEmitted?: () => void;
      };
      options.onResultEmitted?.();
      options.adapter.emitResult({
        isError: true,
        errorMessage: 'raw continue failure',
        durationMs: 1,
        apiDurationMs: 1,
        numTurns: 0,
      });
      throw new Error('raw continue failure');
    });

    mockInputReader.read = async function* () {
      yield initRequest;
      yield continueRequest;
      await vi.waitFor(() => {
        expect(continueResults).toHaveLength(1);
      });
    };

    await runNonInteractiveStreamJson(config, '');

    expect(continueResults).toEqual([
      { accepted: true, interruption: 'interrupted_prompt' },
    ]);
    expect(mockOutputAdapter.emitResult).toHaveBeenCalledTimes(1);
    expect(mockOutputAdapter.emitResult).toHaveBeenCalledWith(
      expect.objectContaining({
        isError: true,
        errorMessage: 'raw continue failure',
      }),
    );
  });

  it('emits a continue_turn_failed diagnostic when a continue turn fails after a result', async () => {
    const { continueResults } = installContinueDispatch();
    createInitializedLlmClient([
      { role: 'user', parts: [{ text: 'resume me' }] },
    ]);
    const initRequest = createControlRequest('initialize');
    const continueRequest = createContinueRequest();
    // The continuation flushes a result (onResultEmitted) and then crashes mid
    // stream. Because the one-result contract is already spent, processContinueTurn
    // surfaces a structured diagnostic instead of a silent stop.
    // 再開ターンは result を出力（onResultEmitted）した後、ストリームの途中でクラッシュする。
    // 「result は 1 件」の契約はすでに使い切っているため、processContinueTurn は黙って止まる代わりに
    // 構造化された診断メッセージ（continue_turn_failed）を出す。
    runNonInteractiveMock.mockImplementationOnce(async (...args: unknown[]) => {
      const options = args[4] as {
        onResultEmitted?: () => void;
      };
      options.onResultEmitted?.();
      throw new Error('stream collapsed mid-turn');
    });

    mockInputReader.read = async function* () {
      yield initRequest;
      yield continueRequest;
      await vi.waitFor(() => {
        expect(continueResults).toHaveLength(1);
      });
    };

    await runNonInteractiveStreamJson(config, '');

    expect(continueResults).toEqual([
      { accepted: true, interruption: 'interrupted_prompt' },
    ]);
    expect(mockOutputAdapter.emitSystemMessage).toHaveBeenCalledWith(
      'continue_turn_failed',
      { error: 'stream collapsed mid-turn' },
    );
    // The diagnostic replaces a terminal error result, so no extra result is emitted.
    // 診断メッセージが終端のエラー result の代わりになるので、追加の result は出さない。
    expect(mockOutputAdapter.emitResult).not.toHaveBeenCalled();
  });

  // 【補足】モニター（バックグラウンドでログ等を監視するツール）の登録・通知の流れを検証する:
  // 1. 1 ターン目の中でモニターが登録される → system メッセージ 'task_started' を出力
  // 2. モニターがイベントを通知 → 表示用テキストを user メッセージとして出力し、'task_notification' を出力
  // 3. 通知はセッションのキューに積まれ、2 ターン目として runNonInteractive に渡される
  //    （入力は XML 形式の通知、sendMessageType は Notification、ターン内での再捕捉は無効）
  // 直接 LLM に送らずキューを経由させることで、実行中のターンと並行して走らないようにしている。
  it('routes monitor notifications through the session queue', async () => {
    const initRequest = createControlRequest('initialize');
    const userMessage = createUserMessage('Start a monitor');
    let closeInput: (() => void) | undefined;

    let registerCallback:
      | ((entry: {
          monitorId: string;
          toolUseId?: string;
          description: string;
        }) => void)
      | undefined;
    let monitorCallback:
      | ((
          displayText: string,
          modelText: string,
          meta: {
            monitorId: string;
            toolUseId?: string;
            status: string;
          },
        ) => void)
      | undefined;
    mockMonitorRegistry.setRegisterCallback.mockImplementation((cb) => {
      registerCallback = cb;
    });
    mockMonitorRegistry.setNotificationCallback.mockImplementation((cb) => {
      monitorCallback = cb;
    });

    const notificationXml =
      '<task-notification>\n' +
      '<task-id>mon_1</task-id>\n' +
      '<kind>monitor</kind>\n' +
      '<status>running</status>\n' +
      '<summary>Monitor emitted event #1.</summary>\n' +
      '<result>ready</result>\n' +
      '</task-notification>';

    runNonInteractiveMock
      .mockImplementationOnce(async () => {
        registerCallback?.({
          monitorId: 'mon_1',
          toolUseId: 'tool_mon_1',
          description: 'logs',
        });
        monitorCallback?.('Monitor "logs" event #1: ready', notificationXml, {
          monitorId: 'mon_1',
          toolUseId: 'tool_mon_1',
          status: 'running',
        });
      })
      .mockResolvedValueOnce(undefined);

    mockInputReader.read = async function* () {
      yield initRequest;
      yield userMessage;
      await new Promise<void>((resolve) => {
        closeInput = resolve;
      });
    };

    const sessionPromise = runNonInteractiveStreamJson(config, '');
    await vi.waitFor(() => {
      expect(runNonInteractiveMock).toHaveBeenCalledTimes(2);
    });
    closeInput?.();
    await sessionPromise;

    expect(runNonInteractiveMock).toHaveBeenCalledTimes(2);
    expect(mockOutputAdapter.emitSystemMessage).toHaveBeenCalledWith(
      'task_started',
      {
        task_id: 'mon_1',
        tool_use_id: 'tool_mon_1',
        description: 'logs',
      },
    );
    expect(mockOutputAdapter.emitUserMessage).toHaveBeenCalledWith([
      { text: 'Monitor "logs" event #1: ready' },
    ]);
    expect(mockOutputAdapter.emitSystemMessage).toHaveBeenCalledWith(
      'task_notification',
      {
        task_id: 'mon_1',
        tool_use_id: 'tool_mon_1',
        status: 'running',
      },
    );
    expect(runNonInteractiveMock).toHaveBeenNthCalledWith(
      2,
      config,
      expect.objectContaining({ merged: expect.any(Object) }),
      notificationXml,
      expect.stringContaining('test-session'),
      expect.objectContaining({
        adapter: mockOutputAdapter,
        sendMessageType: SendMessageType.Notification,
        notificationDisplayText: 'Monitor "logs" event #1: ready',
        captureMonitorNotifications: false,
        captureMonitorRegistrations: false,
      }),
    );
  });

  // 【補足】キューに積まれたモニター通知が処理される前にモニターがキャンセルされたら、その通知は破棄し、
  // 通知ターンを実行しない（止めたモニターの古いイベントで LLM を動かさない）ことを確認する。
  it('drops a queued running monitor event after cancellation', async () => {
    const initRequest = createControlRequest('initialize');
    const userMessage = createUserMessage('Start then stop a monitor');
    let closeInput: (() => void) | undefined;
    let monitorCallback:
      | ((
          displayText: string,
          modelText: string,
          meta: {
            monitorId: string;
            toolUseId?: string;
            status: string;
          },
        ) => void)
      | undefined;
    let monitorStatus = 'running';

    mockMonitorRegistry.get.mockImplementation(() => ({
      status: monitorStatus,
    }));
    mockMonitorRegistry.setNotificationCallback.mockImplementation((cb) => {
      monitorCallback = cb;
    });
    runNonInteractiveMock.mockImplementationOnce(async () => {
      monitorCallback?.(
        'Monitor "logs" event #1: ready',
        '<task-notification>running</task-notification>',
        {
          monitorId: 'mon_1',
          toolUseId: 'tool_mon_1',
          status: 'running',
        },
      );
      monitorStatus = 'cancelled';
    });

    mockInputReader.read = async function* () {
      yield initRequest;
      yield userMessage;
      await new Promise<void>((resolve) => {
        closeInput = resolve;
      });
    };

    const sessionPromise = runNonInteractiveStreamJson(config, '');
    await vi.waitFor(() => {
      expect(runNonInteractiveMock).toHaveBeenCalledTimes(1);
    });
    closeInput?.();
    await sessionPromise;

    expect(runNonInteractiveMock).toHaveBeenCalledTimes(1);
    expect(mockOutputAdapter.emitUserMessage).not.toHaveBeenCalled();
    expect(mockOutputAdapter.emitSystemMessage).not.toHaveBeenCalledWith(
      'task_notification',
      expect.anything(),
    );
  });

  // 【補足】EOF 後はモニターの登録・通知コールバックを外し（undefined を設定）、新しいモニターやイベントを受け付けない。
  // EOF 前に届いたもの（mon_before_eof）は出力され、EOF 後に届いたもの（mon_late）は出力されないことを確認する。
  // これが無いと、モニターが動き続ける限りセッションが終われなくなる。
  it('stops accepting new monitor events before EOF drain', async () => {
    const initRequest = createControlRequest('initialize');
    const userMessage = createUserMessage('Start a monitor');
    let closeInput: (() => void) | undefined;

    let registerCallback:
      | ((entry: {
          monitorId: string;
          toolUseId?: string;
          description: string;
        }) => void)
      | undefined;
    let notificationCallback:
      | ((
          displayText: string,
          modelText: string,
          meta: {
            monitorId: string;
            toolUseId?: string;
            status: string;
          },
        ) => void)
      | undefined;

    mockMonitorRegistry.setRegisterCallback.mockImplementation((cb) => {
      registerCallback = cb;
    });
    mockMonitorRegistry.setNotificationCallback.mockImplementation((cb) => {
      notificationCallback = cb;
    });

    let releaseFirstTurn: (() => void) | undefined;
    runNonInteractiveMock.mockImplementationOnce(async () => {
      registerCallback?.({
        monitorId: 'mon_before_eof',
        toolUseId: 'tool_mon_before_eof',
        description: 'before eof',
      });
      notificationCallback?.(
        'Monitor "before eof" event #1: ready',
        '<task-notification>before-eof</task-notification>',
        {
          monitorId: 'mon_before_eof',
          toolUseId: 'tool_mon_before_eof',
          status: 'running',
        },
      );
      await new Promise<void>((resolve) => {
        releaseFirstTurn = () => {
          registerCallback?.({
            monitorId: 'mon_late',
            toolUseId: 'tool_mon_late',
            description: 'late monitor',
          });
          notificationCallback?.(
            'Monitor "late monitor" event #1: ignored',
            '<task-notification>late</task-notification>',
            {
              monitorId: 'mon_late',
              toolUseId: 'tool_mon_late',
              status: 'running',
            },
          );
          resolve();
        };
      });
    });

    mockInputReader.read = async function* () {
      yield initRequest;
      yield userMessage;
      await new Promise<void>((resolve) => {
        closeInput = resolve;
      });
    };

    const sessionPromise = runNonInteractiveStreamJson(config, '');
    await vi.waitFor(() => {
      expect(runNonInteractiveMock).toHaveBeenCalledTimes(1);
    });

    closeInput?.();
    await vi.waitFor(() => {
      expect(
        mockMonitorRegistry.setNotificationCallback,
      ).toHaveBeenLastCalledWith(undefined);
      expect(mockMonitorRegistry.setRegisterCallback).toHaveBeenLastCalledWith(
        undefined,
      );
    });

    releaseFirstTurn?.();
    await sessionPromise;

    expect(mockOutputAdapter.emitSystemMessage).toHaveBeenCalledWith(
      'task_started',
      {
        task_id: 'mon_before_eof',
        tool_use_id: 'tool_mon_before_eof',
        description: 'before eof',
      },
    );
    expect(mockOutputAdapter.emitSystemMessage).not.toHaveBeenCalledWith(
      'task_started',
      expect.objectContaining({ task_id: 'mon_late' }),
    );
    expect(mockOutputAdapter.emitSystemMessage).toHaveBeenCalledWith(
      'task_notification',
      {
        task_id: 'mon_before_eof',
        tool_use_id: 'tool_mon_before_eof',
        status: 'running',
      },
    );
    expect(mockOutputAdapter.emitSystemMessage).not.toHaveBeenCalledWith(
      'task_notification',
      expect.objectContaining({ task_id: 'mon_late' }),
    );
    expect(runNonInteractiveMock).toHaveBeenCalledTimes(2);

    const clearCalls = mockMonitorRegistry.setNotificationCallback.mock.calls
      .map(([cb]) => cb)
      .filter((cb) => cb === undefined);
    expect(clearCalls).toHaveLength(1);
    expect(mockMonitorRegistry.setRegisterCallback).toHaveBeenLastCalledWith(
      undefined,
    );
  });

  // 【補足】ここからはメッセージ振り分けの基本動作。処理中（ターン実行中）に届いた user メッセージは捨てずにキューに積み、
  // 前のターンが終わってから順に処理される。
  it('enqueues user messages received during processing', async () => {
    const initRequest = createControlRequest('initialize');
    const userMessage1 = createUserMessage('First message');
    const userMessage2 = createUserMessage('Second message');

    // Make runNonInteractive take some time to simulate processing
    // runNonInteractive に少し時間をかけさせ、処理中の状態を再現する
    runNonInteractiveMock.mockImplementation(
      () => new Promise((resolve) => setTimeout(resolve, 10)),
    );

    mockInputReader.read = async function* () {
      yield initRequest;
      yield userMessage1;
      yield userMessage2;
    };

    await runNonInteractiveStreamJson(config, '');

    // Both messages should be processed
    // 両方のメッセージが処理されるはず
    expect(runNonInteractiveMock).toHaveBeenCalledTimes(2);
  });

  // 【補足】アイドル中・処理中のどちらでも、制御リクエスト / 制御応答 / 取り消しは即座に dispatcher に渡される
  // （ターンの完了を待たない）。例えばターン実行中の権限確認への応答が待たされるとデッドロックになるため。
  // initialize 以外の dispatch には第 2 引数（エラー伝播指定）が付かない。
  it('processes control request in idle state', async () => {
    const initRequest = createControlRequest('initialize');
    const controlRequest = createControlRequest('set_model');

    mockInputReader.read = async function* () {
      yield initRequest;
      yield controlRequest;
    };

    await runNonInteractiveStreamJson(config, '');

    expect(mockDispatcher.dispatch).toHaveBeenCalledTimes(2);
    expect(mockDispatcher.dispatch).toHaveBeenNthCalledWith(
      1,
      initRequest,
      true,
    );
    expect(mockDispatcher.dispatch).toHaveBeenNthCalledWith(2, controlRequest);
  });

  it('handles control response in idle state', async () => {
    const initRequest = createControlRequest('initialize');
    const controlResponse = createControlResponse('req-2');

    mockInputReader.read = async function* () {
      yield initRequest;
      yield controlResponse;
    };

    await runNonInteractiveStreamJson(config, '');

    expect(mockDispatcher.handleControlResponse).toHaveBeenCalledWith(
      controlResponse,
    );
  });

  it('handles control cancel in idle state', async () => {
    const initRequest = createControlRequest('initialize');
    const cancelRequest = createControlCancel('req-2');

    mockInputReader.read = async function* () {
      yield initRequest;
      yield cancelRequest;
    };

    await runNonInteractiveStreamJson(config, '');

    expect(mockDispatcher.handleCancel).toHaveBeenCalledWith('req-2');
  });

  it('handles control request during processing state', async () => {
    const initRequest = createControlRequest('initialize');
    const userMessage = createUserMessage('Process me');
    const controlRequest = createControlRequest('set_model');

    runNonInteractiveMock.mockImplementation(
      () => new Promise((resolve) => setTimeout(resolve, 10)),
    );

    mockInputReader.read = async function* () {
      yield initRequest;
      yield userMessage;
      yield controlRequest;
    };

    await runNonInteractiveStreamJson(config, '');

    expect(mockDispatcher.dispatch).toHaveBeenCalledWith(controlRequest);
  });

  it('handles control response during processing state', async () => {
    const initRequest = createControlRequest('initialize');
    const userMessage = createUserMessage('Process me');
    const controlResponse = createControlResponse('req-1');

    runNonInteractiveMock.mockImplementation(
      () => new Promise((resolve) => setTimeout(resolve, 10)),
    );

    mockInputReader.read = async function* () {
      yield initRequest;
      yield userMessage;
      yield controlResponse;
    };

    await runNonInteractiveStreamJson(config, '');

    expect(mockDispatcher.handleControlResponse).toHaveBeenCalledWith(
      controlResponse,
    );
  });

  // 【補足】user メッセージの content が文字列でも text ブロック配列でも、テキストとして runNonInteractive に渡される
  // （配列は改行で連結）。テキストが空なら処理しない。
  it('handles user message with text content', async () => {
    const userMessage = createUserMessage('Test message');

    mockInputReader.read = async function* () {
      yield userMessage;
    };

    await runNonInteractiveStreamJson(config, '');

    expect(runNonInteractiveMock).toHaveBeenCalledTimes(1);
    expect(runNonInteractiveMock).toHaveBeenCalledWith(
      config,
      expect.objectContaining({ merged: expect.any(Object) }),
      'Test message',
      expect.stringContaining('test-session'),
      expect.objectContaining({
        abortController: expect.any(AbortController),
        adapter: mockOutputAdapter,
      }),
    );
  });

  it('handles user message with array content blocks', async () => {
    const userMessage: CLIUserMessage = {
      type: 'user',
      session_id: 'test-session',
      message: {
        role: 'user',
        content: [
          { type: 'text', text: 'First part' },
          { type: 'text', text: 'Second part' },
        ],
      },
      parent_tool_use_id: null,
    };

    mockInputReader.read = async function* () {
      yield userMessage;
    };

    await runNonInteractiveStreamJson(config, '');

    expect(runNonInteractiveMock).toHaveBeenCalledTimes(1);
    expect(runNonInteractiveMock).toHaveBeenCalledWith(
      config,
      expect.objectContaining({ merged: expect.any(Object) }),
      'First part\nSecond part',
      expect.stringContaining('test-session'),
      expect.objectContaining({
        abortController: expect.any(AbortController),
        adapter: mockOutputAdapter,
      }),
    );
  });

  it('skips user message with no text content', async () => {
    const userMessage: CLIUserMessage = {
      type: 'user',
      session_id: 'test-session',
      message: {
        role: 'user',
        content: [],
      },
      parent_tool_use_id: null,
    };

    mockInputReader.read = async function* () {
      yield userMessage;
    };

    await runNonInteractiveStreamJson(config, '');

    expect(runNonInteractiveMock).not.toHaveBeenCalled();
  });

  // 【補足】ターン処理が例外で失敗しても、セッション全体は例外を投げずに終了することを確認する（await が reject しなければ合格）。
  it('handles error from processUserMessage', async () => {
    const userMessage = createUserMessage('Test message');

    const error = new Error('Processing error');
    runNonInteractiveMock.mockRejectedValue(error);

    mockInputReader.read = async function* () {
      yield userMessage;
    };

    await runNonInteractiveStreamJson(config, '');

    // Error should be caught and handled gracefully
    // エラーは捕捉され、穏当に処理されるはず
  });

  // 【補足】一方、stdin の読み取り自体が失敗した場合は、その例外を呼び出し元へ伝える（reject される）。
  it('handles stream error gracefully', async () => {
    const streamError = new Error('Stream error');
    // eslint-disable-next-line require-yield
    mockInputReader.read = async function* () {
      throw streamError;
    } as typeof mockInputReader.read;

    await expect(runNonInteractiveStreamJson(config, '')).rejects.toThrow(
      'Stream error',
    );
  });

  // 【補足】【注意: 実装との差異】テスト名は「中断シグナルで処理が止まる」だが、下のコメントのとおり実際には中断を発生させておらず、
  // 初期化が行われ、終了時に dispatcher.shutdown() が呼ばれることだけを確認している。
  it('stops processing when abort signal is triggered', async () => {
    const initRequest = createControlRequest('initialize');
    const userMessage = createUserMessage('Test message');

    // Capture abort signal from ControlContext
    // ControlContext に渡される中断シグナルを捕まえる
    let abortSignal: AbortSignal | null = null;
    (ControlContext as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      (options: { abortSignal?: AbortSignal }) => {
        abortSignal = options.abortSignal ?? null;
        return {};
      },
    );

    // Create input reader that aborts after first message
    // 最初のメッセージの後で中断する入力リーダーを作る
    mockInputReader.read = async function* () {
      yield initRequest;
      // Abort the signal after initialization
      // 初期化の後でシグナルを中断する
      if (abortSignal && !abortSignal.aborted) {
        // The signal doesn't have an abort method, but the controller does
        // Since we can't access the controller directly, we'll test by
        // verifying that cleanup happens properly
        // シグナル自体には abort メソッドが無く、持っているのはコントローラーの方。
        // コントローラーには直接アクセスできないので、後片付けが正しく行われることを確認する形でテストする。
      }
      // Yield second message - if abort works, it should be checked
      // 2 件目のメッセージを流す — 中断が効いていれば、ここでチェックされるはず
      yield userMessage;
    };

    await runNonInteractiveStreamJson(config, '');

    // Verify initialization happened
    // 初期化が行われたことを確認する
    expect(mockDispatcher.dispatch).toHaveBeenCalledWith(initRequest, true);
    expect(mockDispatcher.shutdown).toHaveBeenCalled();
  });

  // 【補足】メッセージごとに異なる promptId（セッション ID を含む）が採番されることを確認する。
  it('generates unique prompt IDs for each message', async () => {
    // Initialize first to enable multi-query mode
    // まず initialize を送り、複数クエリ（マルチクエリ）モードを有効にする
    const initRequest = createControlRequest('initialize');
    const userMessage1 = createUserMessage('First');
    const userMessage2 = createUserMessage('Second');

    mockInputReader.read = async function* () {
      yield initRequest;
      yield userMessage1;
      yield userMessage2;
    };

    await runNonInteractiveStreamJson(config, '');

    expect(runNonInteractiveMock).toHaveBeenCalledTimes(2);
    const promptId1 = runNonInteractiveMock.mock.calls[0][3] as string;
    const promptId2 = runNonInteractiveMock.mock.calls[1][3] as string;
    expect(promptId1).not.toBe(promptId2);
    expect(promptId1).toContain('test-session');
    expect(promptId2).toContain('test-session');
  });

  // 【補足】セッション開始直後（初期化前）の最初のフレームが initialize 以外の制御リクエストなら、dispatch せずに無視する。
  it('ignores non-initialize control request during initialization', async () => {
    const controlRequest = createControlRequest('set_model');

    mockInputReader.read = async function* () {
      yield controlRequest;
    };

    await runNonInteractiveStreamJson(config, '');

    // Should not transition to idle since it's not an initialize request
    // initialize リクエストではないので、アイドル状態へは遷移しないはず
    expect(mockDispatcher.dispatch).not.toHaveBeenCalled();
  });

  // 【補足】空のストリーム（即 EOF）でも例外なく終了することだけを確認するテスト（明示的な assert は無い）。
  it('cleans up console patcher on completion', async () => {
    mockInputReader.read = async function* () {
      // Empty stream - should complete immediately
      // 空のストリーム — すぐに完了するはず
    };

    await runNonInteractiveStreamJson(config, '');
  });

  it('cleans up output adapter on completion', async () => {
    mockInputReader.read = async function* () {
      // Empty stream
      // 空のストリーム
    };

    await runNonInteractiveStreamJson(config, '');
  });

  // 【補足】終了時に dispatcher.shutdown() が 1 回だけ呼ばれ、保留中の制御リクエストが片付けられることを確認する。
  it('calls dispatcher shutdown on completion', async () => {
    const initRequest = createControlRequest('initialize');

    mockInputReader.read = async function* () {
      yield initRequest;
    };

    await runNonInteractiveStreamJson(config, '');

    expect(mockDispatcher.shutdown).toHaveBeenCalledTimes(1);
  });

  // 【補足】終了時（正常終了・異常終了とも）にモニター・バックグラウンドシェル・バックグラウンドエージェントを abortAll() で止める。
  // 呼び出しが 2 回なのは、EOF 直後（新規受付停止）と、実行中の処理が終わった後の最終片付けの 2 段階で呼ばれるため
  // （次の 2 つのテストで順序を検証）。
  it('aborts background registries on stream completion shutdown', async () => {
    const initRequest = createControlRequest('initialize');

    mockInputReader.read = async function* () {
      yield initRequest;
    };

    await runNonInteractiveStreamJson(config, '');

    expect(mockMonitorRegistry.abortAll).toHaveBeenCalledTimes(2);
    expect(mockBackgroundShellRegistry.abortAll).toHaveBeenCalledTimes(2);
    expect(mockBackgroundTaskRegistry.abortAll).toHaveBeenCalledTimes(2);
  });

  it('aborts background registries on error shutdown', async () => {
    const streamError = new Error('Stream error');
    // eslint-disable-next-line require-yield
    mockInputReader.read = async function* () {
      throw streamError;
    } as typeof mockInputReader.read;

    await expect(runNonInteractiveStreamJson(config, '')).rejects.toThrow(
      'Stream error',
    );

    expect(mockMonitorRegistry.abortAll).toHaveBeenCalledTimes(2);
    expect(mockBackgroundShellRegistry.abortAll).toHaveBeenCalledTimes(2);
    expect(mockBackgroundTaskRegistry.abortAll).toHaveBeenCalledTimes(2);
  });

  // 【補足】EOF 時に 1 回目の abortAll が呼ばれた後、実行中のターン（run:start〜run:end）の完了を待ってから
  // 2 回目（最終）の abortAll が呼ばれることを callOrder の順序で検証する。
  // ターン実行中に新たに起動されたバックグラウンド処理も確実に止めるため、ターン終了後にもう一度片付ける必要がある。
  it('runs final background cleanup after in-flight processing drains', async () => {
    const initRequest = createControlRequest('initialize');
    const userMessage = createUserMessage('Start background work');
    let releaseProcessing: (() => void) | undefined;
    const callOrder: string[] = [];

    mockMonitorRegistry.abortAll.mockImplementation(() => {
      callOrder.push('monitor:abortAll');
    });
    mockBackgroundShellRegistry.abortAll.mockImplementation(() => {
      callOrder.push('background:abortAll');
    });
    mockBackgroundTaskRegistry.abortAll.mockImplementation(() => {
      callOrder.push('agent:abortAll');
    });

    runNonInteractiveMock.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          callOrder.push('run:start');
          releaseProcessing = () => {
            callOrder.push('run:end');
            resolve();
          };
        }),
    );

    mockInputReader.read = async function* () {
      yield initRequest;
      yield userMessage;
    };

    const sessionPromise = runNonInteractiveStreamJson(config, '');
    await vi.waitFor(() => {
      expect(releaseProcessing).toBeDefined();
    });

    expect(mockMonitorRegistry.abortAll).toHaveBeenCalledTimes(1);
    expect(mockBackgroundShellRegistry.abortAll).toHaveBeenCalledTimes(1);
    expect(mockBackgroundTaskRegistry.abortAll).toHaveBeenCalledTimes(1);
    expect(callOrder).toContain('run:start');
    expect(callOrder).toContain('monitor:abortAll');
    expect(callOrder).toContain('background:abortAll');
    expect(callOrder).toContain('agent:abortAll');

    releaseProcessing?.();
    await sessionPromise;

    expect(mockMonitorRegistry.abortAll).toHaveBeenCalledTimes(2);
    expect(mockBackgroundShellRegistry.abortAll).toHaveBeenCalledTimes(2);
    expect(mockBackgroundTaskRegistry.abortAll).toHaveBeenCalledTimes(2);
    expect(callOrder.slice(-4)).toEqual([
      'run:end',
      'monitor:abortAll',
      'background:abortAll',
      'agent:abortAll',
    ]);
  });

  // 【補足】stdin の読み取りエラーで異常終了する場合も同様。セッション全体とターンの中断シグナルが発火し、
  // ターンの終了を待ってから最終の abortAll が呼ばれ、最後に読み取りエラーが呼び出し元へ伝わる。
  it('runs final background cleanup after in-flight processing drains on error shutdown', async () => {
    const initRequest = createControlRequest('initialize');
    const userMessage = createUserMessage('Start background work');
    let releaseProcessing: (() => void) | undefined;
    const callOrder: string[] = [];
    const streamError = new Error('Stream error');
    let sessionSignal: AbortSignal | undefined;
    let turnSignal: AbortSignal | undefined;

    (ControlContext as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      (options: { abortSignal: AbortSignal }) => {
        sessionSignal = options.abortSignal;
        return {};
      },
    );

    mockMonitorRegistry.abortAll.mockImplementation(() => {
      callOrder.push('monitor:abortAll');
    });
    mockBackgroundShellRegistry.abortAll.mockImplementation(() => {
      callOrder.push('background:abortAll');
    });
    mockBackgroundTaskRegistry.abortAll.mockImplementation(() => {
      callOrder.push('agent:abortAll');
    });

    runNonInteractiveMock.mockImplementationOnce(
      (
        _config: Config,
        _settings: unknown,
        _input: string,
        _promptId: string,
        options: { abortController: AbortController },
      ) =>
        new Promise<void>((resolve) => {
          turnSignal = options.abortController.signal;
          callOrder.push('run:start');
          releaseProcessing = () => {
            callOrder.push('run:end');
            resolve();
          };
        }),
    );

    mockInputReader.read = async function* () {
      yield initRequest;
      yield userMessage;
      throw streamError;
    } as typeof mockInputReader.read;

    const sessionPromise = runNonInteractiveStreamJson(config, '');
    await vi.waitFor(() => {
      expect(releaseProcessing).toBeDefined();
      expect(sessionSignal?.aborted).toBe(true);
      expect(turnSignal?.aborted).toBe(true);
    });

    expect(mockMonitorRegistry.abortAll).toHaveBeenCalledTimes(1);
    expect(mockBackgroundShellRegistry.abortAll).toHaveBeenCalledTimes(1);
    expect(mockBackgroundTaskRegistry.abortAll).toHaveBeenCalledTimes(1);
    expect(callOrder).toContain('run:start');

    releaseProcessing?.();
    await expect(sessionPromise).rejects.toThrow('Stream error');

    expect(mockMonitorRegistry.abortAll).toHaveBeenCalledTimes(2);
    expect(mockBackgroundShellRegistry.abortAll).toHaveBeenCalledTimes(2);
    expect(mockBackgroundTaskRegistry.abortAll).toHaveBeenCalledTimes(2);
    expect(callOrder.slice(-4)).toEqual([
      'run:end',
      'monitor:abortAll',
      'background:abortAll',
      'agent:abortAll',
    ]);
  });

  // 【補足】空のストリームでも穏当に終了することを確認する（明示的な assert は無い）。
  it('handles empty stream gracefully', async () => {
    mockInputReader.read = async function* () {
      // Empty stream
      // 空のストリーム
    };

    await runNonInteractiveStreamJson(config, '');
  });
});
