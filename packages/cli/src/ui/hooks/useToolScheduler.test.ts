/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

// 【補足】このファイルの役割: useReactToolScheduler.ts（LLM が要求したツール呼び出し（Tool Calling）を
// core の CoreToolScheduler に登録・実行させ、その進行状況を React の状態として UI に渡すフック）の
// 単体テスト。呼び出し元は ui/hooks/use-llm-stream.ts で、全ツール完了時に onComplete が呼ばれ、
// その結果が LLM への関数応答（functionResponse）として次のリクエストに使われる。
// 主な検証内容:
//   - YOLO モード（全ツール自動承認）での確認スキップ、バッチ単位の完了コールバック
//   - 「ターン全体用モデル」（schedule の第 3 引数が '\0' で終わる文字列）のランタイム解決と、
//     解決・登録失敗時に「実行しない」側へ倒す fail-closed 動作
//   - キュー待ち中の中断（Esc）をエラーではなく「キャンセル」として扱う分類
//   - ツール未登録・権限判定エラー・実行エラー・複数ツール・ライブ出力・承認フロー
//   - mapToDisplay（内部のツール呼び出し状態を画面表示用の形へ変換する関数）
// 時間に依存する非同期処理は vi.useFakeTimers() と vi.runAllTimersAsync() で段階的に進めている。
/* eslint-disable @typescript-eslint/no-explicit-any */
import type { Mock } from 'vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import {
  useReactToolScheduler,
  mapToDisplay,
} from './useReactToolScheduler.js';
import type { PartUnion, FunctionResponse } from '@google/genai';
import type {
  Config,
  ToolCallRequestInfo,
  ToolRegistry,
  ToolResult,
  ToolCallConfirmationDetails,
  ToolCallResponseInfo,
  ToolCall, // Import from core （core からインポート）
  Status as ToolCallStatusType,
  AnyDeclarativeTool,
  AnyToolInvocation,
} from '@qwen-code/qwen-code-core';
import {
  DEFAULT_TRUNCATE_TOOL_OUTPUT_LINES,
  DEFAULT_TRUNCATE_TOOL_OUTPUT_THRESHOLD,
  MAX_RETAINED_TOOL_RESULT_DISPLAY_CHARS,
  ApprovalMode,
  CoreToolScheduler,
  getRuntimeContentGenerator,
  MockTool,
  ToolErrorType,
} from '@qwen-code/qwen-code-core';
import { ToolCallStatus } from '../types.js';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import {
  DEFERRED_TOOL_CALL_REFUSAL_PREFIX,
  DEFERRED_TOOL_CALL_CANCELLATION_PREFIX,
} from '@qwen-code/qwen-code-core/tools/tool-call.js';

// Mocks （モック定義）
// 【補足】debugLoggerErrors: デバッグロガーの error 出力を蓄積する配列。vi.mock のファクトリより先に
// 用意する必要があるので vi.hoisted() で作る。
const { debugLoggerErrors } = vi.hoisted(() => ({
  debugLoggerErrors: [] as string[],
}));

// 【補足】core を部分モック化する。実物を importActual で読み込んだうえで、
// ToolRegistry / Config のコンストラクタを空のモックに、createDebugLogger をエラー記録付きの版に置き換える。
vi.mock('@qwen-code/qwen-code-core', async () => {
  const actual = await vi.importActual('@qwen-code/qwen-code-core');
  const realCreateDebugLogger = (
    actual as {
      createDebugLogger: (tag?: string) => { error: (...a: unknown[]) => void };
    }
  ).createDebugLogger;
  return {
    ...actual,
    ToolRegistry: vi.fn(),
    Config: vi.fn(),
    // Delegates to the real logger and records `error` lines, so tests can
    // assert a contained failure was reported. The real logger is a no-op
    // without an active debug session, which would make it unobservable.
    // 本物のロガーへ委譲しつつ `error` の行を記録するので、テストで「抑え込んだ失敗がログに
    // 報告されたか」を検証できる。本物のロガーはデバッグセッションが無いと何もしないため、
    // そのままでは観測できない。
    createDebugLogger: (tag?: string) => {
      const real = realCreateDebugLogger(tag);
      return {
        ...real,
        error: (...args: unknown[]) => {
          debugLoggerErrors.push(args.map(String).join(' '));
          real.error(...args);
        },
      };
    },
  };
});

// 【補足】ツールレジストリ（利用可能なツールの一覧）のモック。getTool の戻り値を各テストで差し替えて、
// どのツールが呼ばれるかを制御する。getAllToolNames は「ツールが見つからないときの候補提示」に使われる。
const mockToolRegistry = {
  getTool: vi.fn(),
  ensureTool: vi.fn(async (name: string) => mockToolRegistry.getTool(name)),
  getAllToolNames: vi.fn(() => ['mockTool', 'anotherTool']),
};

// 【補足】CoreToolScheduler が参照する Config のメソッドだけを用意した最小モック。
// 承認モード（getApprovalMode）や出力切り詰めの閾値、フック無効化などを固定値で返す。
const mockConfig = {
  getToolRegistry: vi.fn(() => mockToolRegistry as unknown as ToolRegistry),
  getApprovalMode: vi.fn(() => ApprovalMode.DEFAULT),
  getSessionId: () => 'test-session-id',
  getUsageStatisticsEnabled: () => true,
  getDebugMode: () => false,
  storage: {
    getProjectTempDir: () => '/tmp',
  },
  getTruncateToolOutputThreshold: () => DEFAULT_TRUNCATE_TOOL_OUTPUT_THRESHOLD,
  getTruncateToolOutputLines: () => DEFAULT_TRUNCATE_TOOL_OUTPUT_LINES,
  getPermissionsAllow: vi.fn(() => []),
  getContentGeneratorConfig: () => ({
    model: 'test-model',
    authType: 'gemini',
  }),
  getBaseLlmClient: vi.fn(),
  getUseModelRouter: () => false,
  getLlmClient: () => null, // No client needed for these tests （このテスト群では LLM クライアントは不要）
  getShellExecutionConfig: () => ({ terminalWidth: 80, terminalHeight: 24 }),
  getChatRecordingService: vi.fn(() => undefined),
  getMessageBus: vi.fn().mockReturnValue(undefined),
  getDisableAllHooks: vi.fn().mockReturnValue(true),
  getHookSystem: vi.fn().mockReturnValue(undefined),
  getDebugLogger: vi.fn().mockReturnValue({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
} as unknown as Config;

// 【補足】確認不要で即実行される普通のツール（MockTool は core が提供するテスト用ツール実装）。
const mockTool = new MockTool({
  name: 'mockTool',
  displayName: 'Mock Tool',
  execute: vi.fn(),
});
let mockOnUserConfirmForToolConfirmation: Mock;
// 【補足】既定の権限が 'ask'（ユーザー確認が必要）になるツール。getConfirmationDetails で
// 確認ダイアログの内容（ここでは編集差分）を返す。
const mockToolRequiresConfirmation = new MockTool({
  name: 'mockToolRequiresConfirmation',
  displayName: 'Mock Tool Requires Confirmation',
  execute: vi.fn(),
  getDefaultPermission: () => Promise.resolve('ask' as any),
  getConfirmationDetails: vi.fn(),
});

// 【補足】YOLO モード（ApprovalMode.YOLO: すべてのツールを確認なしで実行するモード）用のテスト群。
describe('useReactToolScheduler in YOLO Mode', () => {
  let onComplete: Mock;
  let setPendingHistoryItem: Mock;

  beforeEach(() => {
    onComplete = vi.fn();
    setPendingHistoryItem = vi.fn();
    mockToolRegistry.getTool.mockClear();
    mockToolRegistry.ensureTool.mockClear();
    (mockConfig.getBaseLlmClient as Mock).mockReset();
    (mockConfig.getChatRecordingService as Mock).mockReturnValue(undefined);
    (mockToolRequiresConfirmation.execute as Mock).mockClear();
    (mockToolRequiresConfirmation.getConfirmationDetails as Mock).mockClear();

    // IMPORTANT: Enable YOLO mode for this test suite （重要: このテスト群では YOLO モードを有効にする）
    (mockConfig.getApprovalMode as Mock).mockReturnValue(ApprovalMode.YOLO);

    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    // IMPORTANT: Disable YOLO mode after this test suite （重要: このテスト群の後で YOLO モードを無効に戻す）
    (mockConfig.getApprovalMode as Mock).mockReturnValue(ApprovalMode.DEFAULT);
  });

  // 【補足】フックを描画するヘルパー。戻り値 result.current は [ツール呼び出し一覧, schedule 関数, ...] のタプル。
  const renderSchedulerInYoloMode = () =>
    renderHook(() =>
      useReactToolScheduler(
        onComplete,
        mockConfig as unknown as Config,
        setPendingHistoryItem,
        () => {},
      ),
    );

  // 【補足】本来確認が必要なツールでも、YOLO モードなら確認 UI を出さずに即実行され、
  // 成功結果が LLM 向けの functionResponse 形式で onComplete に渡ることを確認する。
  it('should skip confirmation and execute tool directly when yoloMode is true', async () => {
    mockToolRegistry.getTool.mockReturnValue(mockToolRequiresConfirmation);
    const expectedOutput = 'YOLO Confirmed output';
    (mockToolRequiresConfirmation.execute as Mock).mockResolvedValue({
      llmContent: expectedOutput,
      returnDisplay: 'YOLO Formatted tool output',
    } as ToolResult);

    const { result } = renderSchedulerInYoloMode();
    const schedule = result.current[1];
    const request: ToolCallRequestInfo = {
      callId: 'yoloCall',
      name: 'mockToolRequiresConfirmation',
      args: { data: 'any data' },
    } as any;

    act(() => {
      schedule(request, new AbortController().signal);
    });

    await act(async () => {
      await vi.runAllTimersAsync(); // Process validation （検証フェーズを処理）
    });
    await act(async () => {
      await vi.runAllTimersAsync(); // Process scheduling （スケジューリングフェーズを処理）
    });
    await act(async () => {
      await vi.runAllTimersAsync(); // Process execution （実行フェーズを処理）
    });

    // Check that execute WAS called （execute が呼ばれたことを確認）
    expect(mockToolRequiresConfirmation.execute).toHaveBeenCalledWith(
      request.args,
    );

    // Check that onComplete was called with success （onComplete が成功ステータスで呼ばれたことを確認）
    expect(onComplete).toHaveBeenCalledWith([
      expect.objectContaining({
        status: 'success',
        request,
        response: expect.objectContaining({
          resultDisplay: 'YOLO Formatted tool output',
          responseParts: [
            expect.objectContaining({
              functionResponse: {
                id: 'yoloCall',
                name: 'mockToolRequiresConfirmation',
                response: { output: expectedOutput },
              },
            }),
          ],
        }),
      }),
    ]);

    // Ensure no confirmation UI was triggered (setPendingHistoryItem should not have been called with confirmation details) （確認 UI が出ていないこと（setPendingHistoryItem が確認情報付きで呼ばれていないこと）を確認）
    const setPendingHistoryItemCalls = setPendingHistoryItem.mock.calls;
    const confirmationCall = setPendingHistoryItemCalls.find((call) => {
      const item = typeof call[0] === 'function' ? call[0]({}) : call[0];
      return item?.tools?.[0]?.confirmationDetails;
    });
    expect(confirmationCall).toBeUndefined();
  });

  // 【補足】schedule() の第 4 引数でバッチ専用の完了コールバックを渡すと、onComplete ではなくそちらが呼ばれる。
  // 次に専用コールバックなしで登録したバッチは、通常どおり onComplete に戻ることも確認する。
  it("hands a batch's completion to its own callback instead of onComplete", async () => {
    mockToolRegistry.getTool.mockReturnValue(mockToolRequiresConfirmation);
    (mockToolRequiresConfirmation.execute as Mock).mockResolvedValue({
      llmContent: 'awaited output',
      returnDisplay: 'awaited output',
    } as ToolResult);
    const onBatchComplete = vi.fn(async () => {});

    const { result } = renderSchedulerInYoloMode();
    const schedule = result.current[1];
    const request: ToolCallRequestInfo = {
      callId: 'awaitedCall',
      name: 'mockToolRequiresConfirmation',
      args: { data: 'any data' },
    } as any;

    act(() => {
      schedule(
        request,
        new AbortController().signal,
        undefined,
        onBatchComplete,
      );
    });
    for (let step = 0; step < 3; step++) {
      await act(async () => {
        await vi.runAllTimersAsync();
      });
    }

    expect(onBatchComplete).toHaveBeenCalledWith([
      expect.objectContaining({ status: 'success', request }),
    ]);
    expect(onComplete).not.toHaveBeenCalled();

    // A later batch without its own callback goes back to onComplete. （専用コールバックを持たない後続バッチは onComplete に戻る）
    act(() => {
      schedule(
        { ...request, callId: 'laterCall' },
        new AbortController().signal,
      );
    });
    for (let step = 0; step < 3; step++) {
      await act(async () => {
        await vi.runAllTimersAsync();
      });
    }
    expect(onBatchComplete).toHaveBeenCalledOnce();
    expect(onComplete).toHaveBeenCalledWith([
      expect.objectContaining({
        status: 'success',
        request: expect.objectContaining({ callId: 'laterCall' }),
      }),
    ]);
  });

  // 【補足】core の schedule() が失敗（'already running'）してバッチが完了しなかった場合も、専用コールバックが
  // 空配列で 1 回呼ばれて解放されること。解放されないと呼び出し側が永遠に待ち続け、さらに同じ callId を
  // 再利用した後続バッチが古いコールバックへ誤配送されてしまう。
  it("releases a batch's callback when scheduling fails without completing it", async () => {
    mockToolRegistry.getTool.mockReturnValue(mockTool);
    (mockTool.execute as Mock).mockResolvedValue({
      llmContent: 'later output',
      returnDisplay: 'later output',
    } as ToolResult);
    const scheduleSpy = vi
      .spyOn(CoreToolScheduler.prototype, 'schedule')
      .mockRejectedValueOnce(new Error('already running'));
    const onBatchComplete = vi.fn(async () => {});
    const { result } = renderSchedulerInYoloMode();
    const request = {
      callId: 'reusedCall',
      name: 'mockTool',
      args: {},
    } as ToolCallRequestInfo;

    act(() => {
      result.current[1](
        request,
        new AbortController().signal,
        undefined,
        onBatchComplete,
      );
    });
    await act(async () => {
      await vi.runAllTimersAsync();
    });

    // The caller stops waiting, with no calls. （呼び出し側は、ツール呼び出し無しの結果を受け取って待機をやめる）
    expect(onBatchComplete).toHaveBeenCalledOnce();
    expect(onBatchComplete).toHaveBeenCalledWith([]);
    scheduleSpy.mockRestore();

    // A later batch reusing the call id goes to onComplete, not the old one. （同じ call id を再利用した後続バッチは、古いコールバックではなく onComplete へ届く）
    act(() => {
      result.current[1](request, new AbortController().signal);
    });
    for (let step = 0; step < 3; step++) {
      await act(async () => {
        await vi.runAllTimersAsync();
      });
    }
    expect(onBatchComplete).toHaveBeenCalledOnce();
    expect(onComplete).toHaveBeenCalledWith([
      expect.objectContaining({ status: 'success', request }),
    ]);
  });

  // 【補足】シェル実行中に届く「経過時間だけを知らせる心拍（heartbeat）」更新（type: 'shell_progress'）は
  // 表示用の出力（liveOutput）を上書きしないこと。上書きされると、直前に表示していたコマンド出力が消えてしまう。
  it('keeps shell heartbeats out of liveOutput while retaining display chunks', async () => {
    let resolveExecute: (result: ToolResult) => void;
    let emitUpdate: ((output: unknown) => void) | undefined;
    const streamingTool = new MockTool({
      name: 'streamingTool',
      displayName: 'Streaming Tool',
      canUpdateOutput: true,
      execute: vi.fn(
        (_params: unknown, _signal?: AbortSignal, updateOutput?: unknown) => {
          emitUpdate = updateOutput as (output: unknown) => void;
          return new Promise<ToolResult>((resolve) => {
            resolveExecute = resolve;
          });
        },
      ) as any,
    });
    mockToolRegistry.getTool.mockReturnValue(streamingTool);

    const { result } = renderSchedulerInYoloMode();
    const schedule = result.current[1];

    act(() => {
      schedule(
        {
          callId: 'hbCall',
          name: 'streamingTool',
          args: {},
        } as any,
        new AbortController().signal,
      );
    });
    await act(async () => {
      await vi.runAllTimersAsync();
    });
    await act(async () => {
      await vi.runAllTimersAsync();
    });

    act(() => {
      emitUpdate!('streamed text');
      emitUpdate!({ type: 'shell_progress', elapsedMs: 10_000 });
    });

    const executing = result.current[0].find(
      (tc) => tc.request.callId === 'hbCall',
    ) as { liveOutput?: unknown };
    // The display chunk is retained; the later heartbeat did not replace it. （表示用のチャンクは保持され、後から来た心拍で置き換えられていない）
    expect(executing?.liveOutput).toBe('streamed text');

    act(() => {
      resolveExecute!({
        llmContent: 'done',
        returnDisplay: 'done',
      } as ToolResult);
    });
    await act(async () => {
      await vi.runAllTimersAsync();
    });
  });
});

// 【補足】承認モードが DEFAULT（確認が必要なツールはユーザーに尋ねる）の通常モードのテスト群。
describe('useReactToolScheduler', () => {
  // TODO(ntaylormullen): The following tests are skipped due to difficulties in
  // reliably testing the asynchronous state updates and interactions with timers.
  // These tests involve complex sequences of events, including confirmations,
  // live output updates, and cancellations, which are challenging to assert
  // correctly with the current testing setup. Further investigation is needed
  // to find a robust way to test these scenarios.
  //
  // 日本語
  // TODO(ntaylormullen): 以下のテストは、非同期の状態更新とタイマーとの相互作用を安定して検証するのが
  // 難しいためスキップされている。確認・ライブ出力の更新・キャンセルなど複雑なイベントの連続を含み、
  // 現在のテスト環境では正しく検証しにくい。堅牢な検証方法を見つけるにはさらなる調査が必要。
  // 【注意: 実装との差異】このファイルには it.skip は存在せず、以下のテストはすべて実行される
  // （【推測】過去にスキップされていたテストが修正・再有効化された後もコメントだけ残っている）。
  let onComplete: Mock;
  let setPendingHistoryItem: Mock;

  beforeEach(() => {
    onComplete = vi.fn();
    setPendingHistoryItem = vi.fn();
    debugLoggerErrors.length = 0;

    mockToolRegistry.getTool.mockClear();
    mockToolRegistry.ensureTool.mockClear();
    (mockTool.execute as Mock).mockClear();
    (mockToolRequiresConfirmation.execute as Mock).mockClear();
    (mockToolRequiresConfirmation.getConfirmationDetails as Mock).mockClear();
    (mockConfig.getChatRecordingService as Mock).mockReturnValue(undefined);

    mockOnUserConfirmForToolConfirmation = vi.fn();
    (
      mockToolRequiresConfirmation.getConfirmationDetails as Mock
    ).mockImplementation(
      async (): Promise<ToolCallConfirmationDetails> =>
        ({
          onConfirm: mockOnUserConfirmForToolConfirmation,
          fileName: 'mockToolRequiresConfirmation.ts',
          fileDiff: 'Mock tool requires confirmation',
          type: 'edit',
          title: 'Mock Tool Requires Confirmation',
        }) as any,
    );

    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  const renderScheduler = () =>
    renderHook(() =>
      useReactToolScheduler(
        onComplete,
        mockConfig as unknown as Config,
        setPendingHistoryItem,
        () => {},
      ),
    );

  // 【補足】フック生成直後はツール呼び出しが 1 件も無い。
  it('initial state should be empty', () => {
    const { result } = renderScheduler();
    expect(result.current[0]).toEqual([]);
  });

  // 【補足】通常ツールが登録 → 実行 → 成功し、結果が onComplete に渡り、完了後は表示中の一覧が空に戻ること。
  it('should schedule and execute a tool call successfully', async () => {
    mockToolRegistry.getTool.mockReturnValue(mockTool);
    (mockTool.execute as Mock).mockResolvedValue({
      llmContent: 'Tool output',
      returnDisplay: 'Formatted tool output',
    } as ToolResult);

    const { result } = renderScheduler();
    const schedule = result.current[1];
    const request: ToolCallRequestInfo = {
      callId: 'call1',
      name: 'mockTool',
      args: { param: 'value' },
    } as any;

    act(() => {
      schedule(request, new AbortController().signal);
    });
    await act(async () => {
      await vi.runAllTimersAsync();
    });
    await act(async () => {
      await vi.runAllTimersAsync();
    });
    await act(async () => {
      await vi.runAllTimersAsync();
    });

    expect(mockTool.execute).toHaveBeenCalledWith(request.args);
    expect(onComplete).toHaveBeenCalledWith([
      expect.objectContaining({
        status: 'success',
        request,
        response: expect.objectContaining({
          resultDisplay: 'Formatted tool output',
          responseParts: [
            expect.objectContaining({
              functionResponse: {
                id: 'call1',
                name: 'mockTool',
                response: { output: 'Tool output' },
              },
            }),
          ],
        }),
      }),
    ]);
    expect(result.current[0]).toEqual([]);
  });

  // 【補足】「ターン全体用モデル」の指定（第 3 引数: 'プロバイダ:モデル\0ベースURL\0' のように '\0' 区切りで、
  // 末尾の '\0' がターン全体用の印）がある場合、末尾の印を取り除いたキーで resolveForModel を
  // failClosed（解決できなければ失敗させる）で呼び、ツール実行中は getRuntimeContentGenerator() が
  // そのモデルのランタイムを返すこと。ツール（サブエージェント等）が正しいモデルで LLM を呼ぶために必要。
  it('resolves full-turn tool calls against the exact model runtime', async () => {
    mockToolRegistry.getTool.mockReturnValue(mockTool);
    const runtimeView = {
      contentGenerator: {},
      contentGeneratorConfig: {
        model: 'vision-agent',
        authType: 'openai',
      },
      model: 'vision-agent',
    };
    (mockTool.execute as Mock).mockImplementation(async () => {
      expect(getRuntimeContentGenerator()).toBe(runtimeView);
      return {
        llmContent: 'Tool output',
        returnDisplay: 'Tool output',
      } as ToolResult;
    });
    const resolveForModel = vi.fn().mockResolvedValue(runtimeView);
    (mockConfig.getBaseLlmClient as Mock).mockReturnValue({
      resolveForModel,
    });
    const { result } = renderScheduler();
    const request = {
      callId: 'full-turn-call',
      name: 'mockTool',
      args: {},
    } as ToolCallRequestInfo;

    act(() => {
      result.current[1](
        [request],
        new AbortController().signal,
        'openai:vision-agent\0https://vision.example.com/v1\0',
      );
    });
    await act(async () => {
      await vi.runAllTimersAsync();
    });

    expect(resolveForModel).toHaveBeenCalledWith(
      'openai:vision-agent\0https://vision.example.com/v1',
      { failClosed: true },
    );
    expect(mockTool.execute).toHaveBeenCalled();
  });

  // 【補足】ターン全体用モデルのランタイムが解決できない場合は、ツールを実行せず（fail-closed）エラーとして完了し、
  // LLM には「実行されなかった」旨のエラー応答（遅延ツール呼び出し TOOL_CALL 用の接頭辞付き）を返すこと。
  // 会話記録（recordToolResult）には書かれない。間違ったモデルで実行するより安全側に倒す設計。
  it('fails closed when the full-turn tool runtime cannot be resolved', async () => {
    mockToolRegistry.getTool.mockReturnValue(mockTool);
    const recordToolResult = vi.fn();
    (mockConfig.getChatRecordingService as Mock).mockReturnValue({
      recordToolResult,
    });
    (mockConfig.getBaseLlmClient as Mock).mockReturnValue({
      resolveForModel: vi.fn().mockRejectedValue(new Error('missing route')),
    });
    const { result } = renderScheduler();
    const request = {
      callId: 'unresolved-full-turn-call',
      name: ToolNames.TOOL_CALL,
      args: { name: ToolNames.AGENT, arguments: {} },
      isClientInitiated: false,
      prompt_id: 'unresolved-full-turn-prompt',
    } as ToolCallRequestInfo;

    act(() => {
      result.current[1](
        [request],
        new AbortController().signal,
        'vision-agent\0',
      );
    });
    await act(async () => {
      await vi.runAllTimersAsync();
    });

    const message =
      'Full-turn tool scheduling failed. The tool was not executed.';
    const modelFacingMessage = `${DEFERRED_TOOL_CALL_REFUSAL_PREFIX}${message}`;
    expect(mockTool.execute).not.toHaveBeenCalled();
    expect(recordToolResult).not.toHaveBeenCalled();
    expect(onComplete).toHaveBeenCalledWith([
      expect.objectContaining({
        status: 'error',
        request,
        response: expect.objectContaining({
          error: expect.objectContaining({
            message: expect.stringContaining('tool was not executed'),
          }),
          executionStatus: 'not_started',
          errorType: ToolErrorType.UNHANDLED_EXCEPTION,
          resultDisplay: message,
          contentLength: modelFacingMessage.length,
          responseParts: [
            expect.objectContaining({
              functionResponse: {
                id: request.callId,
                name: ToolNames.TOOL_CALL,
                response: { error: modelFacingMessage },
              },
            }),
          ],
        }),
      }),
    ]);
  });

  // 【補足】ランタイム解決は成功したが core の schedule() 自体が失敗した場合も、同様に未実行エラーとして完了する。
  it('fails closed when full-turn tool scheduling rejects', async () => {
    mockToolRegistry.getTool.mockReturnValue(mockTool);
    const runtimeView = {
      contentGenerator: {},
      contentGeneratorConfig: {
        model: 'vision-agent',
        authType: 'openai',
      },
      model: 'vision-agent',
    };
    (mockConfig.getBaseLlmClient as Mock).mockReturnValue({
      resolveForModel: vi.fn().mockResolvedValue(runtimeView),
    });
    const scheduleSpy = vi
      .spyOn(CoreToolScheduler.prototype, 'schedule')
      .mockRejectedValueOnce(new Error('already running'));
    const { result } = renderScheduler();
    const request = {
      callId: 'rejected-full-turn-call',
      name: 'mockTool',
      args: {},
    } as ToolCallRequestInfo;

    act(() => {
      result.current[1](
        [request],
        new AbortController().signal,
        'vision-agent\0',
      );
    });
    await act(async () => {
      await vi.runAllTimersAsync();
    });

    expect(mockTool.execute).not.toHaveBeenCalled();
    expect(onComplete).toHaveBeenCalledWith([
      expect.objectContaining({
        status: 'error',
        request,
        response: expect.objectContaining({
          error: expect.objectContaining({
            message: expect.stringContaining('tool was not executed'),
          }),
          executionStatus: 'not_started',
          errorType: ToolErrorType.UNHANDLED_EXCEPTION,
        }),
      }),
    ]);
    scheduleSpy.mockRestore();
  });

  // 【補足】キュー待ち中に中断（ユーザーの Esc など）された場合は、エラーではなく「キャンセル」として
  // 1 回だけ完了させること。キャンセルでも完了経路を通すのは、呼び出し側がバッチの登録を解放するため。
  it('keeps a full-turn cancellation when the signal aborts while the request is queued', async () => {
    mockToolRegistry.getTool.mockReturnValue(mockTool);
    const runtimeView = {
      contentGenerator: {},
      contentGeneratorConfig: {
        model: 'vision-agent',
        authType: 'openai',
      },
      model: 'vision-agent',
    };
    (mockConfig.getBaseLlmClient as Mock).mockReturnValue({
      resolveForModel: vi.fn().mockResolvedValue(runtimeView),
    });
    // Mirrors the busy-scheduler branch of CoreToolScheduler.schedule: the
    // request parks in the queue and its abort listener rejects with the
    // core の CoreToolScheduler.schedule の「実行中で忙しい」分岐を模している: リクエストはキューに
    // 留まり、その abort リスナーがキューキャンセルのエラーで reject する。
    // queue-cancellation error.
    const scheduleSpy = vi
      .spyOn(CoreToolScheduler.prototype, 'schedule')
      .mockImplementation(
        (_request, signal) =>
          new Promise<void>((_resolve, reject) => {
            signal.addEventListener(
              'abort',
              () => reject(new Error('Tool call cancelled while in queue.')),
              { once: true },
            );
          }),
      );
    try {
      const { result } = renderScheduler();
      const request = {
        callId: 'queued-full-turn-call',
        name: ToolNames.TOOL_CALL,
        args: { name: ToolNames.AGENT, arguments: {} },
        isClientInitiated: false,
        prompt_id: 'queued-full-turn-prompt',
      } as ToolCallRequestInfo;
      const abortController = new AbortController();

      act(() => {
        result.current[1]([request], abortController.signal, 'vision-agent\0');
      });
      // Let resolveForModel settle so the request is queued before the abort. （resolveForModel を完了させ、中断より前にリクエストがキューに入った状態にする）
      await act(async () => {
        await vi.runAllTimersAsync();
      });
      expect(scheduleSpy).toHaveBeenCalled();

      act(() => {
        abortController.abort();
      });
      await act(async () => {
        await vi.runAllTimersAsync();
      });

      expect(mockTool.execute).not.toHaveBeenCalled();
      expect(result.current[0]).toEqual([]);
      expect(
        onComplete.mock.calls
          .flat(Infinity)
          .filter(
            (toolCall: any) =>
              toolCall?.status === 'error' ||
              toolCall?.response?.errorType ===
                ToolErrorType.UNHANDLED_EXCEPTION,
          ),
      ).toEqual([]);
      // The cancelled call still travels the completion path so the caller
      // releases the batch and continuation ownership it registered.
      // キャンセルされた呼び出しも完了経路を通るので、呼び出し側は登録したバッチと
      // 継続処理の所有権を解放できる。
      expect(onComplete).toHaveBeenCalledTimes(1);
      expect(onComplete).toHaveBeenCalledWith([
        expect.objectContaining({
          status: 'cancelled',
          request,
          response: expect.objectContaining({
            callId: request.callId,
            errorType: undefined,
            executionStatus: 'not_started',
            responseParts: [
              expect.objectContaining({
                functionResponse: {
                  id: request.callId,
                  name: ToolNames.TOOL_CALL,
                  response: {
                    error: `${DEFERRED_TOOL_CALL_CANCELLATION_PREFIX}[Operation Cancelled] Reason: Tool call cancelled before execution.`,
                  },
                },
              }),
            ],
          }),
        }),
      ]);
    } finally {
      scheduleSpy.mockRestore();
    }
  });

  // 【補足】schedule 前からすでに中断済みのシグナルでも、キャンセルとして扱われること。
  // 2 件のリクエストを 1 バッチで渡し、キャンセル応答が各 callId につきちょうど 1 件ずつ作られることも確認する。
  // 通常ツール名（mockTool）なので遅延ツール用の接頭辞は付かない。
  it('keeps a full-turn cancellation when the signal is already aborted before scheduling', async () => {
    mockToolRegistry.getTool.mockReturnValue(mockTool);
    const runtimeView = {
      contentGenerator: {},
      contentGeneratorConfig: {
        model: 'vision-agent',
        authType: 'openai',
      },
      model: 'vision-agent',
    };
    (mockConfig.getBaseLlmClient as Mock).mockReturnValue({
      resolveForModel: vi.fn().mockResolvedValue(runtimeView),
    });
    const scheduleSpy = vi
      .spyOn(CoreToolScheduler.prototype, 'schedule')
      .mockRejectedValueOnce(new Error('Tool call cancelled while in queue.'));
    const { result } = renderScheduler();
    // Two requests in one batch pin the arity of the completion: every
    // queued callId must be completed exactly once.
    // 1 バッチに 2 件のリクエストを入れて完了時の件数を固定する: キューに入った各 callId は
    // ちょうど 1 回だけ完了しなければならない。
    const request = {
      callId: 'pre-aborted-full-turn-call',
      name: 'mockTool',
      args: {},
    } as ToolCallRequestInfo;
    const secondRequest = {
      callId: 'pre-aborted-full-turn-call-2',
      name: 'mockTool',
      args: {},
    } as ToolCallRequestInfo;
    const abortController = new AbortController();
    abortController.abort();

    act(() => {
      result.current[1](
        [request, secondRequest],
        abortController.signal,
        'vision-agent\0',
      );
    });
    await act(async () => {
      await vi.runAllTimersAsync();
    });

    expect(mockTool.execute).not.toHaveBeenCalled();
    expect(result.current[0]).toEqual([]);
    expect(
      onComplete.mock.calls
        .flat(Infinity)
        .filter(
          (toolCall: any) =>
            toolCall?.status === 'error' ||
            toolCall?.response?.errorType === ToolErrorType.UNHANDLED_EXCEPTION,
        ),
    ).toEqual([]);
    const cancelledPart = (toolRequest: ToolCallRequestInfo) => ({
      functionResponse: {
        id: toolRequest.callId,
        name: 'mockTool',
        response: {
          error:
            '[Operation Cancelled] Reason: Tool call cancelled before execution.',
        },
      },
    });
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete).toHaveBeenCalledWith([
      expect.objectContaining({
        status: 'cancelled',
        request,
        response: expect.objectContaining({
          callId: request.callId,
          errorType: undefined,
          executionStatus: 'not_started',
          responseParts: [expect.objectContaining(cancelledPart(request))],
        }),
      }),
      expect.objectContaining({
        status: 'cancelled',
        request: secondRequest,
        response: expect.objectContaining({
          callId: secondRequest.callId,
          errorType: undefined,
          executionStatus: 'not_started',
          responseParts: [
            expect.objectContaining(cancelledPart(secondRequest)),
          ],
        }),
      }),
    ]);
    scheduleSpy.mockRestore();
  });

  // 【補足】シグナルが中断済みでも、ランタイム解決の失敗（fail-closed）は「キャンセル」ではなく「エラー」として報告し、
  // エラーログも 1 行だけ出ること。中断状態に引きずられて失敗が隠れてしまうのを防ぐ。
  it('reports a fail-closed resolution failure as an error even when the signal is aborted', async () => {
    mockToolRegistry.getTool.mockReturnValue(mockTool);
    (mockConfig.getBaseLlmClient as Mock).mockReturnValue({
      resolveForModel: vi.fn().mockRejectedValue(new Error('missing route')),
    });
    const scheduleSpy = vi.spyOn(CoreToolScheduler.prototype, 'schedule');
    try {
      const { result } = renderScheduler();
      const request = {
        callId: 'aborted-resolution-full-turn-call',
        name: 'mockTool',
        args: {},
      } as ToolCallRequestInfo;
      const abortController = new AbortController();
      abortController.abort();

      act(() => {
        result.current[1]([request], abortController.signal, 'vision-agent\0');
      });
      await act(async () => {
        await vi.runAllTimersAsync();
      });

      // The signal aborted, but a fail-closed resolution rejection is a
      // scheduling failure, not a cancellation: it must stay on the error
      // path (and its log line) instead of vanishing into the cancellation
      // branch, and the request must never reach the scheduler.
      // シグナルは中断されているが、fail-closed の解決失敗はスケジューリングの失敗であってキャンセルではない。
      // キャンセル分岐に吸い込まれて消えるのではなく、エラー経路（とそのログ行）に残らなければならず、
      // リクエストがスケジューラに届いてもいけない。
      expect(mockTool.execute).not.toHaveBeenCalled();
      expect(scheduleSpy).not.toHaveBeenCalled();
      // The production comment promises the error path *and its log line*;
      // the user-visible message alone would survive deleting the
      // `debugLogger.error` call in `completeAsSchedulingError`, so pin it.
      // 本番コードのコメントは「エラー経路 *とそのログ行*」を約束している。ユーザー向けメッセージだけを
      // 見ていると、`completeAsSchedulingError` 内の `debugLogger.error` 呼び出しを消しても
      // テストが通ってしまうので、ログ行も固定して検証する。
      expect(
        debugLoggerErrors.filter((line) =>
          line.includes('Full-turn tool scheduling failed: missing route'),
        ),
      ).toHaveLength(1);
      expect(onComplete).toHaveBeenCalledTimes(1);
      expect(onComplete).toHaveBeenCalledWith([
        expect.objectContaining({
          status: 'error',
          request,
          response: expect.objectContaining({
            error: expect.objectContaining({
              message: expect.stringContaining('tool was not executed'),
            }),
            executionStatus: 'not_started',
            errorType: ToolErrorType.UNHANDLED_EXCEPTION,
          }),
        }),
      ]);
    } finally {
      scheduleSpy.mockRestore();
    }
  });

  // 【補足】シグナルが中断済みでも、core のキュー由来ではない reject（'already running'）はキャンセル扱いにせず
  // エラーとして報告すること。判定は signal.aborted だけでなくエラーメッセージの一致で行っている。
  it('reports a non-queue scheduler rejection as an error even when the signal is aborted', async () => {
    mockToolRegistry.getTool.mockReturnValue(mockTool);
    const runtimeView = {
      contentGenerator: {},
      contentGeneratorConfig: {
        model: 'vision-agent',
        authType: 'openai',
      },
      model: 'vision-agent',
    };
    (mockConfig.getBaseLlmClient as Mock).mockReturnValue({
      resolveForModel: vi.fn().mockResolvedValue(runtimeView),
    });
    // Runtime resolution succeeds, so the rejection comes from the scheduler
    // itself — but it is *not* the Core queue rejection. An aborted signal
    // alone must not reclassify it as a user cancellation.
    // ランタイム解決は成功しているので、reject はスケジューラ自身から来ている。ただし core の
    // キューによる reject *ではない*。シグナルが中断されているというだけで、ユーザーによるキャンセルに
    // 分類し直してはならない。
    const scheduleSpy = vi
      .spyOn(CoreToolScheduler.prototype, 'schedule')
      .mockRejectedValueOnce(new Error('already running'));
    try {
      const { result } = renderScheduler();
      const request = {
        callId: 'aborted-non-queue-full-turn-call',
        name: 'mockTool',
        args: {},
      } as ToolCallRequestInfo;
      const abortController = new AbortController();
      abortController.abort();

      act(() => {
        result.current[1]([request], abortController.signal, 'vision-agent\0');
      });
      await act(async () => {
        await vi.runAllTimersAsync();
      });

      expect(mockTool.execute).not.toHaveBeenCalled();
      expect(scheduleSpy).toHaveBeenCalledTimes(1);
      expect(onComplete).toHaveBeenCalledTimes(1);
      expect(
        onComplete.mock.calls
          .flat(Infinity)
          .filter((toolCall: any) => toolCall?.status === 'cancelled'),
      ).toEqual([]);
      expect(onComplete).toHaveBeenCalledWith([
        expect.objectContaining({
          status: 'error',
          request,
          response: expect.objectContaining({
            error: expect.objectContaining({
              message: expect.stringContaining('tool was not executed'),
            }),
            executionStatus: 'not_started',
            errorType: ToolErrorType.UNHANDLED_EXCEPTION,
          }),
        }),
      ]);
    } finally {
      scheduleSpy.mockRestore();
    }
  });

  // 【補足】フック側は core が投げるエラーメッセージ文字列（'Tool call cancelled while in queue.'）との完全一致で
  // キャンセルを判定している。他のテストはその文字列を自前でコピーしたスタブを使うため、core 側の文言が
  // 変わっても気づけない。このテストは本物の CoreToolScheduler を使い、文言の契約を固定する。
  it('classifies the queue rejections real Core produces as cancellations', async () => {
    // Contract pin for the cancellation classifier. Every other test here
    // stubs `schedule()` with its own copy of Core's queue-rejection text, so
    // all of them stay green if Core rewords that string and the hook's
    // `error.message === …` comparison silently stops matching — which would
    // send a user's Esc back down the error path (#11148). This one makes the
    // real scheduler busy by parking a batch on a tool that never settles, so
    // both reject sites in `CoreToolScheduler.schedule` are reached through
    // public behaviour: one for a signal already aborted at schedule time,
    // and one for an abort that lands while the request sits in the queue —
    // the #11148 path.
    //
    // 日本語
    // キャンセル分類器の契約を固定するテスト。ここ以外のテストはどれも `schedule()` を、core の
    // キュー reject 文言を自前でコピーしたスタブで置き換えている。そのため core がその文言を変えて
    // フックの `error.message === …` 比較が黙って一致しなくなっても、全部緑のままになる。そうなると
    // ユーザーの Esc がエラー経路へ流れてしまう（#11148）。このテストは決して完了しないツールでバッチを
    // 停留させて本物のスケジューラを「実行中」にし、`CoreToolScheduler.schedule` 内の 2 か所の reject を
    // 公開された振る舞いだけで到達させる: 1 つは schedule 時点ですでに中断済みのシグナル、もう 1 つは
    // リクエストがキューにいる間に中断が届くケース（#11148 の経路）。
    let releaseParked: ((result: ToolResult) => void) | undefined;
    const parkedTool = new MockTool({
      name: 'mockTool',
      displayName: 'Mock Tool',
      execute: vi.fn(
        () =>
          new Promise<ToolResult>((resolve) => {
            releaseParked = resolve;
          }),
      ) as any,
    });
    mockToolRegistry.getTool.mockReturnValue(parkedTool);
    const runtimeView = {
      contentGenerator: {},
      contentGeneratorConfig: {
        model: 'vision-agent',
        authType: 'openai',
      },
      model: 'vision-agent',
    };
    (mockConfig.getBaseLlmClient as Mock).mockReturnValue({
      resolveForModel: vi.fn().mockResolvedValue(runtimeView),
    });
    const realSchedule = CoreToolScheduler.prototype.schedule;
    // Record what Core's own `schedule()` rejected with, so the assertions
    // below pin Core's half of the contract and not only the hook's.
    // core 自身の `schedule()` が何で reject したかを記録し、以下の検証でフック側だけでなく
    // core 側の契約も固定する。
    const coreRejections: string[] = [];
    const scheduleSpy = vi
      .spyOn(CoreToolScheduler.prototype, 'schedule')
      .mockImplementation(function (
        this: CoreToolScheduler,
        ...args: Parameters<typeof realSchedule>
      ) {
        return realSchedule.apply(this, args).catch((error: unknown) => {
          coreRejections.push(
            error instanceof Error ? error.message : String(error),
          );
          throw error;
        });
      });
    try {
      // Rendered directly rather than through `renderScheduler()`: that
      // helper passes an inline arrow as `onEditorClose`, which is a
      // `useMemo` dependency of the scheduler, so the display update from the
      // parked batch below would swap in a fresh `CoreToolScheduler` and
      // strand the batch that is supposed to keep it busy.
      // `renderScheduler()` を使わず直接描画する: あのヘルパーは `onEditorClose` にインラインのアロー関数を
      // 渡しており、それはスケジューラの `useMemo` の依存値である。そのため下の停留バッチによる表示更新で
      // 新しい `CoreToolScheduler` に差し替わり、スケジューラを忙しく保つはずのバッチが取り残されてしまう。
      const onEditorClose = () => {};
      const { result } = renderHook(() =>
        useReactToolScheduler(
          onComplete,
          mockConfig as unknown as Config,
          setPendingHistoryItem,
          onEditorClose,
        ),
      );
      // 【補足】flush: 偽タイマーと保留中の Promise をすべて進めて状態を落ち着かせる。
      // scheduleFullTurn: ターン全体用モデル指定付きで 1 件登録する。
      // cancelledCallsFor / expectCancelledOnce: 指定 callId がちょうど 1 回キャンセル完了したことを検証する。
      const flush = async () => {
        await act(async () => {
          await vi.runAllTimersAsync();
        });
      };
      const scheduleFullTurn = (callId: string, signal: AbortSignal) => {
        const request = {
          callId,
          name: 'mockTool',
          args: {},
        } as ToolCallRequestInfo;
        act(() => {
          result.current[1]([request], signal, 'vision-agent\0');
        });
        return request;
      };
      const cancelledCallsFor = (callId: string) =>
        onComplete.mock.calls
          .flat(Infinity)
          .filter(
            (toolCall: any) =>
              toolCall?.request?.callId === callId &&
              toolCall?.status === 'cancelled',
          );
      const expectCancelledOnce = (
        callId: string,
        request: ToolCallRequestInfo,
      ) => {
        expect(cancelledCallsFor(callId)).toHaveLength(1);
        // Core's own rejection was read as a user cancellation: no error
        // history item, no UNHANDLED_EXCEPTION reported back to the model.
        // core 自身の reject がユーザーキャンセルとして解釈された: エラー履歴項目は無く、
        // モデルにも UNHANDLED_EXCEPTION は報告されない。
        expect(onComplete).toHaveBeenCalledWith([
          expect.objectContaining({
            status: 'cancelled',
            request,
            response: expect.objectContaining({
              callId,
              error: undefined,
              errorType: undefined,
              executionStatus: 'not_started',
            }),
          }),
        ]);
      };

      // Busy for real: the parked batch reaches `execute` and stays there, so
      // `isRunning()` holds without touching any private scheduler field.
      // 本当に忙しい状態: 停留バッチは `execute` まで到達してそこで止まるので、スケジューラの
      // private フィールドに触れずに `isRunning()` が真のままになる。
      act(() => {
        result.current[1](
          [
            {
              callId: 'parked-call',
              name: 'mockTool',
              args: {},
            } as ToolCallRequestInfo,
          ],
          new AbortController().signal,
        );
      });
      await flush();
      expect(releaseParked).toBeDefined();
      expect(coreRejections).toHaveLength(0);

      // Site 1: the signal is already aborted when Core is asked to schedule. （箇所 1: core に schedule を頼んだ時点でシグナルがすでに中断済み）
      const preAbortedController = new AbortController();
      preAbortedController.abort();
      const preAbortedRequest = scheduleFullTurn(
        'real-core-pre-aborted-call',
        preAbortedController.signal,
      );
      await flush();
      expect(coreRejections).toHaveLength(1);
      expectCancelledOnce('real-core-pre-aborted-call', preAbortedRequest);

      // Site 2: a live signal parks in `requestQueue` behind the busy batch
      // and only the later abort rejects it. Site 1 rejects synchronously at
      // schedule time, so a rejection that appears only after the abort
      // cannot have come from it.
      // 箇所 2: 生きているシグナルは忙しいバッチの後ろで `requestQueue` に停留し、後の中断でのみ reject される。
      // 箇所 1 は schedule 時点で同期的に reject するので、中断の後に初めて現れた reject は箇所 1 由来ではあり得ない。
      const queuedController = new AbortController();
      const queuedRequest = scheduleFullTurn(
        'real-core-queued-call',
        queuedController.signal,
      );
      await flush();
      expect(coreRejections).toHaveLength(1);

      act(() => {
        queuedController.abort();
      });
      await flush();
      expect(coreRejections).toHaveLength(2);
      expectCancelledOnce('real-core-queued-call', queuedRequest);

      // Only the parked tool ever ran; neither full-turn batch executed, and
      // neither was reported to the model as an unhandled failure.
      // 実行されたのは停留ツールだけ。ターン全体用のバッチはどちらも実行されず、
      // どちらも未処理の失敗としてモデルに報告されていない。
      expect(parkedTool.execute).toHaveBeenCalledTimes(1);
      expect(
        onComplete.mock.calls
          .flat(Infinity)
          .filter(
            (toolCall: any) =>
              toolCall?.response?.errorType ===
              ToolErrorType.UNHANDLED_EXCEPTION,
          ),
      ).toEqual([]);
    } finally {
      scheduleSpy.mockRestore();
      act(() => {
        releaseParked?.({
          llmContent: 'done',
          returnDisplay: 'done',
        } as ToolResult);
      });
      await act(async () => {
        await vi.runAllTimersAsync();
      });
    }
  });

  // 【補足】キャンセル完了を通知する onComplete 自体が reject した場合でも、その失敗はログに記録して抑え込み、
  // 完了を 2 度呼ばず、未処理の Promise reject（unhandledRejection）も発生させないこと。
  // unhandledRejection はプロセス全体の警告・異常終了の原因になるため、process.on で監視して確かめる。
  it('contains a rejected full-turn cancellation completion without a second completion', async () => {
    mockToolRegistry.getTool.mockReturnValue(mockTool);
    const runtimeView = {
      contentGenerator: {},
      contentGeneratorConfig: {
        model: 'vision-agent',
        authType: 'openai',
      },
      model: 'vision-agent',
    };
    (mockConfig.getBaseLlmClient as Mock).mockReturnValue({
      resolveForModel: vi.fn().mockResolvedValue(runtimeView),
    });
    const scheduleSpy = vi
      .spyOn(CoreToolScheduler.prototype, 'schedule')
      .mockRejectedValueOnce(new Error('Tool call cancelled while in queue.'));
    // The caller's completion callback rejects while releasing the batch. （呼び出し側の完了コールバックが、バッチ解放中に reject する）
    onComplete.mockRejectedValue(new Error('cleanup failed'));

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const { result } = renderScheduler();
      const request = {
        callId: 'rejected-completion-full-turn-call',
        name: 'mockTool',
        args: {},
      } as ToolCallRequestInfo;
      const abortController = new AbortController();
      abortController.abort();

      act(() => {
        result.current[1]([request], abortController.signal, 'vision-agent\0');
      });
      await act(async () => {
        await vi.runAllTimersAsync();
      });

      // Give the detached task a real turn boundary so a rejection left
      // unhandled would surface.
      // 切り離されたタスクに本物のイベントループの区切りを与え、もし未処理の reject が残っていれば表に出るようにする。
      vi.useRealTimers();
      await new Promise((resolve) => setTimeout(resolve, 0));

      // The terminal handler logs the failure instead of letting it escape… （終端のハンドラーは失敗を外へ漏らさずログに書く…）
      const completionFailures = debugLoggerErrors.filter((line) =>
        line.includes('Full-turn tool completion failed'),
      );
      expect(completionFailures).toHaveLength(1);
      // …naming the batch it failed to complete… （…完了に失敗したバッチ名を含め…）
      expect(completionFailures[0]).toContain(
        'callIds rejected-completion-full-turn-call',
      );
      // …and keeping the stack, not just the message, so the throw site is
      // recoverable from the line alone.
      // …メッセージだけでなくスタックトレースも残すので、ログ 1 行だけで throw 箇所を追える…
      expect(completionFailures[0]).toContain('Error: cleanup failed');
      expect(completionFailures[0]).toMatch(/\n\s+at /);
      // …without retrying the completion a second time… （…完了を 2 回目に再試行することなく…）
      expect(onComplete).toHaveBeenCalledTimes(1);
      // …and without an unhandled rejection. （…未処理の reject も起こさない）
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      scheduleSpy.mockRestore();
    }
  });

  // 【補足】存在しないツール名を要求されたらエラー完了し、メッセージに「もしかして」の候補
  // （登録済みツール名）が含まれること。LLM が次の試行で正しい名前を選べるようにするため。
  it('should handle tool not found', async () => {
    mockToolRegistry.getTool.mockReturnValue(undefined);
    const { result } = renderScheduler();
    const schedule = result.current[1];
    const request: ToolCallRequestInfo = {
      callId: 'call1',
      name: 'nonexistentTool',
      args: {},
    } as any;

    act(() => {
      schedule(request, new AbortController().signal);
    });
    await act(async () => {
      await vi.runAllTimersAsync();
    });
    await act(async () => {
      await vi.runAllTimersAsync();
    });

    expect(onComplete).toHaveBeenCalledWith([
      expect.objectContaining({
        status: 'error',
        request,
        response: expect.objectContaining({
          error: expect.objectContaining({
            message: expect.stringMatching(
              /Tool "nonexistentTool" not found in registry/,
            ),
          }),
        }),
      }),
    ]);
    const errorMessage = onComplete.mock.calls[0][0][0].response.error.message;
    expect(errorMessage).toContain('Did you mean one of:');
    expect(errorMessage).toContain('"mockTool"');
    expect(errorMessage).toContain('"anotherTool"');
    expect(result.current[0]).toEqual([]);
  });

  // 【補足】権限判定（getDefaultPermission）が例外を投げたら、そのエラーで完了すること。
  // 書き換えた mockTool のメソッドは最後に元へ戻している（他テストへの影響防止）。
  it('should handle error during getDefaultPermission', async () => {
    mockToolRegistry.getTool.mockReturnValue(mockTool);
    const confirmError = new Error('Confirmation check failed');
    const originalGetDefaultPermission = mockTool.getDefaultPermission;
    mockTool.getDefaultPermission = () => Promise.reject(confirmError);

    const { result } = renderScheduler();
    const schedule = result.current[1];
    const request: ToolCallRequestInfo = {
      callId: 'call1',
      name: 'mockTool',
      args: {},
    } as any;

    act(() => {
      schedule(request, new AbortController().signal);
    });
    await act(async () => {
      await vi.runAllTimersAsync();
    });
    await act(async () => {
      await vi.runAllTimersAsync();
    });

    expect(onComplete).toHaveBeenCalledWith([
      expect.objectContaining({
        status: 'error',
        request,
        response: expect.objectContaining({
          error: confirmError,
        }),
      }),
    ]);
    expect(result.current[0]).toEqual([]);
    mockTool.getDefaultPermission = originalGetDefaultPermission;
  });

  // 【補足】ツールの execute が reject したら、そのエラーで完了すること。
  it('should handle error during execute', async () => {
    mockToolRegistry.getTool.mockReturnValue(mockTool);
    const execError = new Error('Execution failed');
    (mockTool.execute as Mock).mockRejectedValue(execError);

    const { result } = renderScheduler();
    const schedule = result.current[1];
    const request: ToolCallRequestInfo = {
      callId: 'call1',
      name: 'mockTool',
      args: {},
    } as any;

    act(() => {
      schedule(request, new AbortController().signal);
    });
    await act(async () => {
      await vi.runAllTimersAsync();
    });
    await act(async () => {
      await vi.runAllTimersAsync();
    });
    await act(async () => {
      await vi.runAllTimersAsync();
    });

    expect(onComplete).toHaveBeenCalledWith([
      expect.objectContaining({
        status: 'error',
        request,
        response: expect.objectContaining({
          error: execError,
        }),
      }),
    ]);
    expect(result.current[0]).toEqual([]);
  });

  // 【補足】1 回の schedule() に 2 つのツールを渡すと両方実行され、onComplete は 1 回だけ、
  // 2 件分の結果をまとめて受け取ること（LLM への応答は 1 ターン分まとめて返すため）。
  it('should schedule and execute multiple tool calls', async () => {
    const tool1 = new MockTool({
      name: 'tool1',
      displayName: 'Tool 1',
      execute: vi.fn().mockResolvedValue({
        llmContent: 'Output 1',
        returnDisplay: 'Display 1',
      } as ToolResult),
    });

    const tool2 = new MockTool({
      name: 'tool2',
      displayName: 'Tool 2',
      execute: vi.fn().mockResolvedValue({
        llmContent: 'Output 2',
        returnDisplay: 'Display 2',
      } as ToolResult),
    });

    mockToolRegistry.getTool.mockImplementation((name) => {
      if (name === 'tool1') return tool1;
      if (name === 'tool2') return tool2;
      return undefined;
    });

    const { result } = renderScheduler();
    const schedule = result.current[1];
    const requests: ToolCallRequestInfo[] = [
      { callId: 'multi1', name: 'tool1', args: { p: 1 } } as any,
      { callId: 'multi2', name: 'tool2', args: { p: 2 } } as any,
    ];

    act(() => {
      schedule(requests, new AbortController().signal);
    });
    await act(async () => {
      await vi.runAllTimersAsync();
    });
    await act(async () => {
      await vi.runAllTimersAsync();
    });
    await act(async () => {
      await vi.runAllTimersAsync();
    });
    await act(async () => {
      await vi.runAllTimersAsync();
    });

    expect(onComplete).toHaveBeenCalledTimes(1);
    const completedCalls = onComplete.mock.calls[0][0] as ToolCall[];
    expect(completedCalls.length).toBe(2);

    const call1Result = completedCalls.find(
      (c) => c.request.callId === 'multi1',
    );
    const call2Result = completedCalls.find(
      (c) => c.request.callId === 'multi2',
    );

    expect(call1Result).toMatchObject({
      status: 'success',
      request: requests[0],
      response: expect.objectContaining({
        resultDisplay: 'Display 1',
        responseParts: [
          expect.objectContaining({
            functionResponse: {
              id: 'multi1',
              name: 'tool1',
              response: { output: 'Output 1' },
            },
          }),
        ],
      }),
    });
    expect(call2Result).toMatchObject({
      status: 'success',
      request: requests[1],
      response: expect.objectContaining({
        resultDisplay: 'Display 2',
        responseParts: [
          expect.objectContaining({
            functionResponse: {
              id: 'multi2',
              name: 'tool2',
              response: { output: 'Output 2' },
            },
          }),
        ],
      }),
    });
    expect(result.current[0]).toEqual([]);
  });

  // 【補足】ツールが途中経過として非常に長い出力を流してきても、React の状態に保存する前に
  // MAX_RETAINED_TOOL_RESULT_DISPLAY_CHARS 以内へ圧縮（先頭と末尾を残し「truncated from ...」を挟む）されること。
  // 巨大な文字列を状態に抱え続けるとメモリ使用量と再描画コストが膨らむため。
  // このテストは本物のタイマーを使い、waitFor で executing 状態になるのを待つ。
  it('compacts live output before storing it in React state', async () => {
    vi.useRealTimers();
    const longOutput = `head-${'x'.repeat(
      MAX_RETAINED_TOOL_RESULT_DISPLAY_CHARS,
    )}-tail`;
    let resolveExecution!: (result: ToolResult) => void;
    const streamingTool = new MockTool({
      name: 'streamTool',
      displayName: 'Stream Tool',
      canUpdateOutput: true,
      execute: vi.fn((_params, _signal, updateOutput) => {
        updateOutput?.(longOutput);
        return new Promise<ToolResult>((resolve) => {
          resolveExecution = resolve;
        });
      }),
    });

    mockToolRegistry.getTool.mockReturnValue(streamingTool);

    const { result } = renderScheduler();
    const request: ToolCallRequestInfo = {
      callId: 'stream-call',
      name: 'streamTool',
      args: { param: 'value' },
    } as any;

    act(() => {
      result.current[1](request, new AbortController().signal);
    });

    await waitFor(() => {
      expect(
        result.current[0].some((call) => call.status === 'executing'),
      ).toBe(true);
    });

    const executingCall = result.current[0].find(
      (call) => call.status === 'executing',
    ) as { liveOutput?: string } | undefined;
    expect(executingCall?.liveOutput).not.toBe(longOutput);
    expect(executingCall?.liveOutput?.length).toBeLessThanOrEqual(
      MAX_RETAINED_TOOL_RESULT_DISPLAY_CHARS,
    );
    expect(executingCall?.liveOutput).toContain('head-');
    expect(executingCall?.liveOutput).toContain('-tail');
    expect(executingCall?.liveOutput).toContain('truncated from');

    await act(async () => {
      resolveExecution({
        llmContent: 'done',
        returnDisplay: 'done',
      } as ToolResult);
    });

    await waitFor(() => {
      expect(onComplete).toHaveBeenCalled();
    });
  });
});

// 【補足】mapToDisplay: core のツール呼び出し状態（ToolCall）を、画面の履歴に表示する
// 'tool_group' 項目（ツール名・説明・状態・結果表示・確認ダイアログ情報）へ変換する関数のテスト群。
describe('mapToDisplay', () => {
  const baseRequest: ToolCallRequestInfo = {
    callId: 'testCallId',
    name: 'testTool',
    args: { foo: 'bar' },
  } as any;

  const baseTool = new MockTool({
    name: 'testTool',
    displayName: 'Test Tool Display',
    execute: vi.fn(),
  });

  const baseResponse: ToolCallResponseInfo = {
    callId: 'testCallId',
    responseParts: [
      {
        functionResponse: {
          name: 'testTool',
          id: 'testCallId',
          response: { output: 'Test output' },
        } as FunctionResponse,
      } as PartUnion,
    ],
    resultDisplay: 'Test display output',
    error: undefined,
  } as any;

  // Define a more specific type for extraProps for these tests （これらのテスト用に、extraProps のより具体的な型を定義する）
  // This helps ensure that tool and confirmationDetails are only accessed when they are expected to exist. （tool や confirmationDetails が存在するはずの場面でだけアクセスされることを保証しやすくする）
  // 【補足】`|` でつないだユニオン型（union type）。Java の継承階層とは違い、「このどれかの形をしたオブジェクト」
  // という構造の候補を列挙している。
  type MapToDisplayExtraProps =
    | {
        tool?: AnyDeclarativeTool;
        invocation?: AnyToolInvocation;
        liveOutput?: string;
        response?: ToolCallResponseInfo;
        confirmationDetails?: ToolCallConfirmationDetails;
      }
    | {
        tool: AnyDeclarativeTool;
        invocation?: AnyToolInvocation;
        response?: ToolCallResponseInfo;
        confirmationDetails?: ToolCallConfirmationDetails;
      }
    | {
        response: ToolCallResponseInfo;
        tool?: undefined;
        confirmationDetails?: ToolCallConfirmationDetails;
      }
    | {
        confirmationDetails: ToolCallConfirmationDetails;
        tool?: AnyDeclarativeTool;
        invocation?: AnyToolInvocation;
        response?: ToolCallResponseInfo;
      };

  // 【補足】テーブル駆動テスト（table-driven test）の入力。core の状態（validating, awaiting_approval, scheduled,
  // executing, success, error, cancelled）ごとに、期待する表示用ステータス・結果表示・名前・説明を並べる。
  // 例: core の 'validating' と 'executing' はどちらも UI 上は Executing、'scheduled' は Pending、
  // 'awaiting_approval' は Confirming（確認ダイアログ表示）になる。
  // ツール本体が解決できなかった（tool なし）エラー/キャンセルでは、名前は要求されたツール名、
  // 説明は引数の JSON 文字列になる。
  const baseInvocation = baseTool.build(baseRequest.args);
  const testCases: Array<{
    name: string;
    status: ToolCallStatusType;
    extraProps?: MapToDisplayExtraProps;
    expectedStatus: ToolCallStatus;
    expectedResultDisplay?: string;
    expectedName?: string;
    expectedDescription?: string;
  }> = [
    {
      name: 'validating',
      status: 'validating',
      extraProps: { tool: baseTool, invocation: baseInvocation },
      expectedStatus: ToolCallStatus.Executing,
      expectedName: baseTool.displayName,
      expectedDescription: baseInvocation.getDescription(),
    },
    {
      name: 'awaiting_approval',
      status: 'awaiting_approval',
      extraProps: {
        tool: baseTool,
        invocation: baseInvocation,
        confirmationDetails: {
          onConfirm: vi.fn(),
          type: 'edit',
          title: 'Test Tool Display',
          serverName: 'testTool',
          toolName: 'testTool',
          toolDisplayName: 'Test Tool Display',
          filePath: 'mock',
          fileName: 'test.ts',
          fileDiff: 'Test diff',
          originalContent: 'Original content',
          newContent: 'New content',
        } as ToolCallConfirmationDetails,
      },
      expectedStatus: ToolCallStatus.Confirming,
      expectedName: baseTool.displayName,
      expectedDescription: baseInvocation.getDescription(),
    },
    {
      name: 'scheduled',
      status: 'scheduled',
      extraProps: { tool: baseTool, invocation: baseInvocation },
      expectedStatus: ToolCallStatus.Pending,
      expectedName: baseTool.displayName,
      expectedDescription: baseInvocation.getDescription(),
    },
    {
      name: 'executing no live output',
      status: 'executing',
      extraProps: { tool: baseTool, invocation: baseInvocation },
      expectedStatus: ToolCallStatus.Executing,
      expectedName: baseTool.displayName,
      expectedDescription: baseInvocation.getDescription(),
    },
    {
      name: 'executing with live output',
      status: 'executing',
      extraProps: {
        tool: baseTool,
        invocation: baseInvocation,
        liveOutput: 'Live test output',
      },
      expectedStatus: ToolCallStatus.Executing,
      expectedResultDisplay: 'Live test output',
      expectedName: baseTool.displayName,
      expectedDescription: baseInvocation.getDescription(),
    },
    {
      name: 'success',
      status: 'success',
      extraProps: {
        tool: baseTool,
        invocation: baseInvocation,
        response: baseResponse,
      },
      expectedStatus: ToolCallStatus.Success,
      expectedResultDisplay: baseResponse.resultDisplay as any,
      expectedName: baseTool.displayName,
      expectedDescription: baseInvocation.getDescription(),
    },
    {
      name: 'error tool not found',
      status: 'error',
      extraProps: {
        response: {
          ...baseResponse,
          error: new Error('Test error tool not found'),
          resultDisplay: 'Error display tool not found',
        },
      },
      expectedStatus: ToolCallStatus.Error,
      expectedResultDisplay: 'Error display tool not found',
      expectedName: baseRequest.name,
      expectedDescription: JSON.stringify(baseRequest.args),
    },
    {
      name: 'error tool execution failed',
      status: 'error',
      extraProps: {
        tool: baseTool,
        response: {
          ...baseResponse,
          error: new Error('Tool execution failed'),
          resultDisplay: 'Execution failed display',
        },
      },
      expectedStatus: ToolCallStatus.Error,
      expectedResultDisplay: 'Execution failed display',
      expectedName: baseTool.displayName, // Changed from baseTool.name （baseTool.name から変更）
      expectedDescription: JSON.stringify(baseRequest.args),
    },
    {
      name: 'cancelled',
      status: 'cancelled',
      extraProps: {
        tool: baseTool,
        invocation: baseInvocation,
        response: {
          ...baseResponse,
          resultDisplay: 'Cancelled display',
        },
      },
      expectedStatus: ToolCallStatus.Canceled,
      expectedResultDisplay: 'Cancelled display',
      expectedName: baseTool.displayName,
      expectedDescription: baseInvocation.getDescription(),
    },
    {
      name: 'cancelled before tool resolution',
      status: 'cancelled',
      extraProps: {
        response: {
          ...baseResponse,
          resultDisplay: 'Cancelled before resolution',
        },
      },
      expectedStatus: ToolCallStatus.Canceled,
      expectedResultDisplay: 'Cancelled before resolution',
      expectedName: baseRequest.name,
      expectedDescription: JSON.stringify(baseRequest.args),
    },
  ];

  // 【補足】各ケースについて 1 つの it を生成し、変換結果が期待どおりかを検証する。
  // 確認ダイアログ情報（confirmationDetails）は awaiting_approval のときだけ渡され、それ以外では undefined。
  testCases.forEach(
    ({
      name: testName,
      status,
      extraProps,
      expectedStatus,
      expectedResultDisplay,
      expectedName,
      expectedDescription,
    }) => {
      it(`should map ToolCall with status '${status}' (${testName}) correctly`, () => {
        const toolCall: ToolCall = {
          request: baseRequest,
          status,
          ...(extraProps || {}),
        } as ToolCall;

        const display = mapToDisplay(toolCall);
        expect(display.type).toBe('tool_group');
        expect(display.tools.length).toBe(1);
        const toolDisplay = display.tools[0];

        expect(toolDisplay.callId).toBe(baseRequest.callId);
        expect(toolDisplay.status).toBe(expectedStatus);
        expect(toolDisplay.resultDisplay).toBe(expectedResultDisplay);

        expect(toolDisplay.name).toBe(expectedName);
        expect(toolDisplay.description).toBe(expectedDescription);

        expect(toolDisplay.renderOutputAsMarkdown).toBe(
          extraProps?.tool?.isOutputMarkdown ?? false,
        );
        if (status === 'awaiting_approval') {
          expect(toolDisplay.confirmationDetails).toBe(
            extraProps!.confirmationDetails,
          );
        } else {
          expect(toolDisplay.confirmationDetails).toBeUndefined();
        }
      });
    },
  );

  // 【補足】配列を渡すと 1 つの tool_group に複数ツールがまとめられること。Markdown 出力フラグや
  // 実行開始時刻（executionStartTime: executing のときだけ表示用に渡す）がツールごとに正しく引き継がれるかも確認する。
  it('should map an array of ToolCalls correctly', () => {
    const toolCall1: ToolCall = {
      request: { ...baseRequest, callId: 'call1' },
      status: 'success',
      tool: baseTool,
      invocation: baseTool.build(baseRequest.args),
      response: { ...baseResponse, callId: 'call1' },
    } as ToolCall;
    const toolForCall2 = new MockTool({
      name: baseTool.name,
      displayName: baseTool.displayName,
      isOutputMarkdown: true,
      execute: vi.fn(),
    });
    const toolCall2: ToolCall = {
      request: { ...baseRequest, callId: 'call2' },
      status: 'executing',
      tool: toolForCall2,
      invocation: toolForCall2.build(baseRequest.args),
      liveOutput: 'markdown output',
      startTime: 1000000000,
      executionStartTime: 1234567890,
    } as ToolCall;

    const display = mapToDisplay([toolCall1, toolCall2]);
    expect(display.tools.length).toBe(2);
    expect(display.tools[0].callId).toBe('call1');
    expect(display.tools[0].status).toBe(ToolCallStatus.Success);
    expect(display.tools[0].renderOutputAsMarkdown).toBe(false);
    expect(display.tools[1].callId).toBe('call2');
    expect(display.tools[1].status).toBe(ToolCallStatus.Executing);
    expect(display.tools[1].resultDisplay).toBe('markdown output');
    expect(display.tools[1].renderOutputAsMarkdown).toBe(true);
    expect(display.tools[1].executionStartTime).toBe(1234567890);
    expect(display.tools[0].executionStartTime).toBeUndefined();
  });

  // 【補足】完了済みツールの巨大な結果表示（resultDisplay）も、表示履歴に保存する前に上限文字数へ圧縮されること。
  it('compacts large resultDisplay values before storing display history', () => {
    const longDisplay = `head-${'x'.repeat(
      MAX_RETAINED_TOOL_RESULT_DISPLAY_CHARS,
    )}-tail`;
    const toolCall: ToolCall = {
      request: { ...baseRequest, callId: 'large-output-call' },
      status: 'success',
      tool: baseTool,
      invocation: baseTool.build(baseRequest.args),
      response: {
        ...baseResponse,
        callId: 'large-output-call',
        resultDisplay: longDisplay,
      },
    } as ToolCall;

    const display = mapToDisplay(toolCall);
    const resultDisplay = display.tools[0].resultDisplay;

    expect(typeof resultDisplay).toBe('string');
    expect((resultDisplay as string).length).toBeLessThanOrEqual(
      MAX_RETAINED_TOOL_RESULT_DISPLAY_CHARS,
    );
    expect(resultDisplay).toContain('head-');
    expect(resultDisplay).toContain('-tail');
    expect(resultDisplay).toContain('truncated from');
  });
});
