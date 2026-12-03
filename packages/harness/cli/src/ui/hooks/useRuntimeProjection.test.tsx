/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CoreToolCallStatus,
  Kind,
  type AnyDeclarativeTool,
  type ModelStreamEvent,
  type Config,
  type ExecutingToolCall,
  type SubagentProgress,
  type SuccessfulToolCall,
} from '@qwen-code/core';
import { renderHook } from '../../test-utils/render.js';
import { waitFor } from '../../test-utils/async.js';
import { createMockSettings } from '../../test-utils/settings.js';
import { useRuntimeProjection } from './useRuntimeProjection.js';
import { useToolScheduler } from './useToolScheduler.js';
import {
  MessageType,
  StreamingState,
  type HistoryItemToolGroup,
} from '../types.js';

// 【補足】このファイルの役割: useRuntimeProjection.ts（AppContainer.tsx から呼ばれる）の単体テスト。
// useRuntimeProjection は、エージェントの 1 ターン（モデルのストリーミング応答・ツール呼び出し・取り消し）を
// TUI 表示用のデータへ「投影（projection）」するフック。出力は主に 2 種類:
//   - 確定履歴: addItem() で会話履歴に追加される項目（アシスタント本文 'gemini'、思考 'thinking'、ツール結果 'tool_group' など）
//   - 未確定表示: pendingHistoryItems（ストリーミング中の本文や実行中のツール）
// 返される controller（startTurn / handleRequestStart / handleStreamEvent / handleAssistantBlock /
// finishTurn / cancelTurn など）は useLocalTuiSessionOrchestrator.ts から呼ばれる。
// 主な検証観点:
//   1. 取り消し（cancelTurn）時に実行中ツールを「取り消し済み」として履歴に残し、重複追加しないこと
//   2. 取り消し後に遅れて届いた出力（late output）で履歴を汚さないこと
//   3. ストリーム差分をフレーム間隔でまとめて描画回数を減らす「バッチ処理」の正しさ
// テスト内の中国語文字列は、長文・マルチバイト出力を想定したテストデータ。

// 【補足】ツールの状態管理を担う useToolScheduler をモックにし、各テストで「現在のツール呼び出し一覧」を自由に与える。
// 戻り値は配列（タプル）で、[0] がツール呼び出し一覧、[2] が表示用の setter、[5] がツール呼び出しの破棄（retire）関数
// として使われている（他の要素はこのテストでは使わないためダミー）。
vi.mock('./useToolScheduler.js', () => ({
  useToolScheduler: vi.fn(),
}));

const mockedUseToolScheduler = vi.mocked(useToolScheduler);

// 【補足】以下はテスト用のツール定義とツール呼び出しの生成関数。
// - createAgentTool: サブエージェント起動ツール（Kind.Agent）
// - createExecuteTool: シェル実行ツール（Kind.Execute）
// - createTaskTool: タスク作成ツール（Kind.Edit）
// - createRunning*Call: 実行中（Executing）状態のツール呼び出し
// - createSuccessfulExecuteCall: 成功（Success）して結果を持つツール呼び出し
// `as unknown as 型` は必要なプロパティだけを持つ偽オブジェクトを型に合わせるための二段キャスト。
function createAgentTool(): AnyDeclarativeTool {
  return {
    name: 'invoke_subagent',
    displayName: 'Agent',
    description: 'Run a subagent',
    kind: Kind.Agent,
    parameterSchema: {},
    isOutputMarkdown: false,
    build: vi.fn(),
  } as unknown as AnyDeclarativeTool;
}

function createExecuteTool(): AnyDeclarativeTool {
  return {
    name: 'shell',
    displayName: 'Shell',
    description: 'Run a shell command',
    kind: Kind.Execute,
    parameterSchema: {},
    isOutputMarkdown: false,
    build: vi.fn(),
  } as unknown as AnyDeclarativeTool;
}

function createTaskTool(): AnyDeclarativeTool {
  return {
    name: 'TaskCreate',
    displayName: 'Create Task',
    description: 'Create a persistent task',
    kind: Kind.Edit,
    parameterSchema: {},
    isOutputMarkdown: false,
    build: vi.fn(),
  } as unknown as AnyDeclarativeTool;
}

function createRunningTaskCall(callId: string): ExecutingToolCall {
  return {
    status: CoreToolCallStatus.Executing,
    request: {
      callId,
      name: 'TaskCreate',
      args: {
        subject: 'Implement the task module',
        description: 'Implement and test the persistent task module.',
      },
      isClientInitiated: false,
      prompt_id: 'prompt-1',
    },
    tool: createTaskTool(),
    invocation: {
      getDescription: () => 'Implement the task module',
      execute: vi.fn(),
      params: {},
      toolLocations: [],
    },
  } as unknown as ExecutingToolCall;
}

function createRunningExecuteCall(callId: string): ExecutingToolCall {
  return {
    status: CoreToolCallStatus.Executing,
    request: {
      callId,
      name: 'shell',
      args: { command: 'npm test' },
      isClientInitiated: false,
      prompt_id: 'prompt-1',
    },
    tool: createExecuteTool(),
    invocation: {
      getDescription: () => 'npm test',
      execute: vi.fn(),
      params: {},
      toolLocations: [],
    },
  } as unknown as ExecutingToolCall;
}

function createSuccessfulExecuteCall(callId: string): SuccessfulToolCall {
  return {
    status: CoreToolCallStatus.Success,
    request: {
      callId,
      name: 'shell',
      args: { command: 'echo done' },
      isClientInitiated: false,
      prompt_id: 'prompt-1',
    },
    tool: createExecuteTool(),
    invocation: {
      getDescription: () => 'echo done',
      execute: vi.fn(),
      params: {},
      toolLocations: [],
    },
    response: {
      callId,
      responseParts: [{ text: 'done' }],
      resultDisplay: 'done',
      error: undefined,
      errorType: undefined,
    },
  } as unknown as SuccessfulToolCall;
}

describe('useRuntimeProjection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】cancelTurn を 2 回呼んでも「Request cancelled.」の通知は 1 回だけ履歴に追加されること（冪等性）。
  // Ctrl+C の連打などで同じ通知が並ぶのを防ぐ。
  it('does not append duplicate cancellation notices when cancelTurn is called twice', async () => {
    const addItem = vi.fn();
    const setToolCallsForDisplay = vi.fn();

    mockedUseToolScheduler.mockReturnValue([
      [],
      vi.fn(),
      setToolCallsForDisplay,
      vi.fn(),
      0,
      vi.fn(),
    ]);

    const { result } = await renderHook(() =>
      useRuntimeProjection({
        config: {} as Config,
        settings: createMockSettings(),
        addItem,
        getPreferredEditor: () => undefined,
      }),
    );

    act(() => {
      result.current.controller.cancelTurn();
      result.current.controller.cancelTurn();
    });

    expect(addItem).toHaveBeenCalledTimes(1);
    expect(addItem).toHaveBeenCalledWith({
      type: MessageType.INFO,
      text: 'Request cancelled.',
    });
  });

  // 【補足】実行中のサブエージェント呼び出しがあるときに取り消すと、それが消えずに「取り消し済み」として履歴に残ること。
  it('keeps running subagent tool calls as cancelled history items when the turn is cancelled', async () => {
    const addItem = vi.fn();
    const setToolCallsForDisplay = vi.fn();
    const runningAgentCall = {
      status: CoreToolCallStatus.Executing,
      request: {
        callId: 'agent-call-1',
        name: 'invoke_subagent',
        args: { subagent_name: 'researcher' },
        isClientInitiated: false,
        prompt_id: 'prompt-1',
      },
      tool: createAgentTool(),
      invocation: {
        getDescription: () => 'Running subagent',
        execute: vi.fn(),
        params: {},
        toolLocations: [],
      },
    } as unknown as ExecutingToolCall;

    mockedUseToolScheduler.mockReturnValue([
      [runningAgentCall],
      vi.fn(),
      setToolCallsForDisplay,
      vi.fn(),
      0,
      vi.fn(),
    ]);

    const { result } = await renderHook(() =>
      useRuntimeProjection({
        config: {} as Config,
        settings: createMockSettings(),
        addItem,
        getPreferredEditor: () => undefined,
      }),
    );

    act(() => {
      result.current.controller.cancelTurn();
    });

    expect(setToolCallsForDisplay).toHaveBeenCalledWith([]);
    expect(addItem).toHaveBeenCalledTimes(1);
    const item = addItem.mock.calls[0]?.[0] as HistoryItemToolGroup;
    expect(item.type).toBe('tool_group');
    expect(item.tools).toHaveLength(1);
    expect(item.tools[0].status).toBe(CoreToolCallStatus.Error);
    expect(item.tools[0].resultDisplay).toMatchObject({
      isSubagentProgress: true,
      agentName: 'researcher',
      state: 'cancelled',
      result: 'User cancelled.',
    });
  });

  // 【補足】サブエージェント自体は完了済みだが親ツール呼び出しはまだ実行中、という状態で取り消した場合、
  // サブエージェントの進捗表示（liveOutput）が失われず resultDisplay に引き継がれること。
  it('preserves completed subagent live output in cancelled history items', async () => {
    const addItem = vi.fn();
    const setToolCallsForDisplay = vi.fn();
    const completedProgress: SubagentProgress = {
      isSubagentProgress: true,
      agentName: 'Explore',
      state: 'completed',
      result: 'finished before parent cancellation',
      recentActivity: [
        {
          id: 'read-done',
          type: 'tool_call',
          status: 'completed',
          content: 'Read',
          displayName: 'Read',
          args: '{"file_path":"package.json"}',
          toolResult: {
            content: '',
            isError: false,
          },
        },
      ],
    };
    const runningAgentCall = {
      status: CoreToolCallStatus.Executing,
      request: {
        callId: 'agent-call-completed-before-cancel',
        name: 'invoke_subagent',
        args: { subagent_name: 'Explore' },
        isClientInitiated: false,
        prompt_id: 'prompt-1',
      },
      tool: createAgentTool(),
      invocation: {
        getDescription: () => 'Completed subagent',
        execute: vi.fn(),
        params: {},
        toolLocations: [],
      },
      liveOutput: completedProgress,
    } as unknown as ExecutingToolCall;

    mockedUseToolScheduler.mockReturnValue([
      [runningAgentCall],
      vi.fn(),
      setToolCallsForDisplay,
      vi.fn(),
      0,
      vi.fn(),
    ]);

    const { result } = await renderHook(() =>
      useRuntimeProjection({
        config: {} as Config,
        settings: createMockSettings(),
        addItem,
        getPreferredEditor: () => undefined,
      }),
    );

    act(() => {
      result.current.controller.cancelTurn();
    });

    const item = addItem.mock.calls[0]?.[0] as HistoryItemToolGroup;
    expect(item.tools[0].status).toBe(CoreToolCallStatus.Error);
    expect(item.tools[0].resultDisplay).toMatchObject({
      isSubagentProgress: true,
      agentName: 'Explore',
      state: 'completed',
      result: 'finished before parent cancellation',
    });
  });

  // 【補足】サブエージェント以外のツール（シェル等）は、単純に 'User cancelled.' という結果で取り消し済み表示になること。
  it('keeps running non-agent tools as plain cancelled history items', async () => {
    const addItem = vi.fn();
    const setToolCallsForDisplay = vi.fn();
    const runningToolCall = createRunningExecuteCall('shell-call-1');

    mockedUseToolScheduler.mockReturnValue([
      [runningToolCall],
      vi.fn(),
      setToolCallsForDisplay,
      vi.fn(),
      0,
      vi.fn(),
    ]);

    const { result } = await renderHook(() =>
      useRuntimeProjection({
        config: {} as Config,
        settings: createMockSettings(),
        addItem,
        getPreferredEditor: () => undefined,
      }),
    );

    act(() => {
      result.current.controller.cancelTurn();
    });

    const item = addItem.mock.calls[0]?.[0] as HistoryItemToolGroup;
    expect(item.tools[0].status).toBe(CoreToolCallStatus.Cancelled);
    expect(item.tools[0].resultDisplay).toBe('User cancelled.');
  });

  // 【補足】完了済みツールは既に履歴に追加済み（1 回目の addItem）なので、取り消し時には実行中のものだけを追加し、
  // 完了済みのものを二重に書かないこと。
  it('does not write already-pushed tool calls again when the turn is cancelled', async () => {
    const addItem = vi.fn();
    const setToolCallsForDisplay = vi.fn();
    const completedToolCall = createSuccessfulExecuteCall('shell-call-done');
    const runningToolCall = createRunningExecuteCall('shell-call-running');

    mockedUseToolScheduler.mockReturnValue([
      [completedToolCall, runningToolCall],
      vi.fn(),
      setToolCallsForDisplay,
      vi.fn(),
      0,
      vi.fn(),
    ]);

    const { result } = await renderHook(() =>
      useRuntimeProjection({
        config: {} as Config,
        settings: createMockSettings(),
        addItem,
        getPreferredEditor: () => undefined,
      }),
    );

    await waitFor(() => {
      expect(addItem).toHaveBeenCalledTimes(1);
    });
    const completedItem = addItem.mock.calls[0]?.[0] as HistoryItemToolGroup;
    expect(completedItem.tools.map((tool) => tool.callId)).toEqual([
      'shell-call-done',
    ]);

    act(() => {
      result.current.controller.cancelTurn();
    });

    expect(addItem).toHaveBeenCalledTimes(2);
    const cancelledItem = addItem.mock.calls[1]?.[0] as HistoryItemToolGroup;
    expect(cancelledItem.tools.map((tool) => tool.callId)).toEqual([
      'shell-call-running',
    ]);
    expect(cancelledItem.tools[0].status).toBe(CoreToolCallStatus.Cancelled);
  });

  // 【補足】取り消し後に遅れてツール状態の更新（新しい実行中ツール）が来ても、表示上の状態は Idle（入力待ち）のままであること。
  // これが崩れると、取り消したのに「応答中」表示が残りユーザーが入力できなくなる。
  it('keeps the projected streaming state idle after cancellation even if a late tool update arrives', async () => {
    const addItem = vi.fn();
    const setToolCallsForDisplay = vi.fn();
    let toolCalls = [createRunningExecuteCall('shell-call-running')];

    mockedUseToolScheduler.mockImplementation(() => [
      toolCalls,
      vi.fn(),
      setToolCallsForDisplay,
      vi.fn(),
      0,
      vi.fn(),
    ]);

    const { result, rerender } = await renderHook(() =>
      useRuntimeProjection({
        config: {} as Config,
        settings: createMockSettings(),
        addItem,
        getPreferredEditor: () => undefined,
      }),
    );

    expect(result.current.streamingState).toBe(StreamingState.Responding);

    act(() => {
      result.current.controller.cancelTurn();
    });

    toolCalls = [createRunningExecuteCall('shell-call-late')];
    rerender();

    expect(result.current.streamingState).toBe(StreamingState.Idle);
    expect(result.current.controller.getStreamingState()).toBe(
      StreamingState.Idle,
    );
  });

  // 【補足】isModelTurnActive（今モデルのターン中か）の遷移を検証する:
  // 1. ツール実行中でも startTurn だけでは false、handleRequestStart（モデルへのリクエスト開始）で true
  // 2. message_stop（1 回のモデル応答の終了）では true のまま。ツール実行後に次のリクエストが続くため
  // 3. finishTurn / cancelTurn で false に戻る
  // また getSnapshot() が返すスナップショットは不変（古いスナップショットの値は変わらない）ことも確認している。
  it('keeps model turn ownership while tools execute between requests', async () => {
    mockedUseToolScheduler.mockReturnValue([
      [createRunningExecuteCall('shell-call-running')],
      vi.fn(),
      vi.fn(),
      vi.fn(),
      0,
      vi.fn(),
    ]);

    const { result } = await renderHook(() =>
      useRuntimeProjection({
        config: {} as Config,
        settings: createMockSettings(),
        addItem: vi.fn(),
        getPreferredEditor: () => undefined,
      }),
    );

    expect(result.current.streamingState).toBe(StreamingState.Responding);
    expect(result.current.isModelTurnActive).toBe(false);
    const initialSnapshot = result.current.controller.getSnapshot();
    expect(initialSnapshot.pendingHistoryItems).toBe(
      result.current.pendingHistoryItems,
    );
    expect(initialSnapshot.isModelTurnActive).toBe(false);

    act(() => {
      result.current.controller.startTurn();
    });
    expect(result.current.isModelTurnActive).toBe(false);

    act(() => {
      result.current.controller.handleRequestStart();
    });
    expect(result.current.isModelTurnActive).toBe(true);
    expect(result.current.controller.getSnapshot().isModelTurnActive).toBe(
      true,
    );
    expect(initialSnapshot.isModelTurnActive).toBe(false);

    act(() => {
      result.current.controller.handleStreamEvent({ type: 'message_stop' });
    });
    expect(result.current.isModelTurnActive).toBe(true);
    expect(result.current.streamingState).toBe(StreamingState.Responding);

    act(() => {
      result.current.controller.handleRequestStart();
      result.current.controller.finishTurn();
    });
    expect(result.current.isModelTurnActive).toBe(false);

    act(() => {
      result.current.controller.startTurn();
      result.current.controller.handleRequestStart();
      result.current.controller.cancelTurn();
    });
    expect(result.current.isModelTurnActive).toBe(false);
    expect(result.current.controller.getSnapshot().isModelTurnActive).toBe(
      false,
    );
  });

  // 【補足】startTurn({ modelTurnActive: true }) で、リクエスト開始前からモデルのターン扱いにできること。
  // handleInputResolved(false/true) は、入力（スラッシュコマンド等）がモデルに送られるかどうか確定した時点で状態を切り替える【推測】。
  it('uses input resolution to expose model ownership before request_start', async () => {
    mockedUseToolScheduler.mockReturnValue([
      [],
      vi.fn(),
      vi.fn(),
      vi.fn(),
      0,
      vi.fn(),
    ]);

    const { result } = await renderHook(() =>
      useRuntimeProjection({
        config: {} as Config,
        settings: createMockSettings(),
        addItem: vi.fn(),
        getPreferredEditor: () => undefined,
      }),
    );

    act(() => {
      result.current.controller.startTurn({ modelTurnActive: true });
    });
    expect(result.current.streamingState).toBe(StreamingState.Responding);
    expect(result.current.isModelTurnActive).toBe(true);

    act(() => {
      result.current.controller.handleInputResolved(false);
    });
    expect(result.current.isModelTurnActive).toBe(false);

    act(() => {
      result.current.controller.handleInputResolved(true);
    });
    expect(result.current.isModelTurnActive).toBe(true);
  });

  // 【補足】思考（thinking_delta）の表示 thought は、本文（text_delta）が始まるか新しいリクエストが始まった時点で消えること。
  it('projects active reasoning only until assistant text starts', async () => {
    mockedUseToolScheduler.mockReturnValue([
      [],
      vi.fn(),
      vi.fn(),
      vi.fn(),
      0,
      vi.fn(),
    ]);

    const { result } = await renderHook(() =>
      useRuntimeProjection({
        config: {} as Config,
        settings: createMockSettings(),
        addItem: vi.fn(),
        getPreferredEditor: () => undefined,
      }),
    );

    act(() => {
      result.current.controller.startTurn();
      result.current.controller.handleRequestStart();
    });
    expect(result.current.thought).toBeNull();

    act(() => {
      result.current.controller.handleStreamEvent({
        type: 'content_block_delta',
        index: 0,
        delta: {
          type: 'thinking_delta',
          thinking: 'Inspecting the workspace',
        },
      });
    });
    expect(result.current.thought).toEqual({
      subject: '',
      description: 'Inspecting the workspace',
    });

    act(() => {
      result.current.controller.handleRequestStart();
    });
    expect(result.current.thought).toBeNull();

    act(() => {
      result.current.controller.handleStreamEvent({
        type: 'content_block_delta',
        index: 0,
        delta: {
          type: 'thinking_delta',
          thinking: 'Preparing the response',
        },
      });
    });
    expect(result.current.thought).toEqual({
      subject: '',
      description: 'Preparing the response',
    });

    act(() => {
      result.current.controller.handleStreamEvent({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'Done' },
      });
    });
    expect(result.current.thought).toBeNull();
  });

  describe('stream delta batching', () => {
    // 【補足】ストリームイベントを作るヘルパー。text_delta は本文の差分、thinking_delta は思考（推論過程）の差分。
    const textDelta = (text: string): ModelStreamEvent => ({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text },
    });
    const thinkingDelta = (thinking: string): ModelStreamEvent => ({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'thinking_delta', thinking },
    });
    // Must match FRAME_INTERVAL_MS / 2 in useRuntimeProjection.ts.
    // useRuntimeProjection.ts の FRAME_INTERVAL_MS / 2 に合わせる必要があります。
    const WINDOW_MS = 16;

    // 【補足】各テスト共通の準備: フックを描画し、フェイクタイマーを有効化し、ターンとリクエストを開始した状態にする。
    async function setup(toolCalls: ExecutingToolCall[] = []) {
      const addItem = vi.fn();
      mockedUseToolScheduler.mockReturnValue([
        toolCalls,
        vi.fn(),
        vi.fn(),
        vi.fn(),
        0,
        vi.fn(),
      ]);
      const rendered = await renderHook(() =>
        useRuntimeProjection({
          config: {} as Config,
          settings: createMockSettings(),
          addItem,
          getPreferredEditor: () => undefined,
        }),
      );
      // Fake timers go on after mount: renderHook itself must run on real
      // timers, while the batcher resolves Date.now/setTimeout late. Only
      // the primitives the batcher uses are faked — faking setImmediate or
      // queueMicrotask would hijack React's scheduler and produce spurious
      // act() warnings.
      // 偽タイマーはマウント後に有効にします。
      // renderHook 自体は実際のタイマーで動かし、バッチ処理は Date.now と setTimeout を実行時に参照します。
      // 置き換えるのはバッチ処理が使う関数だけです。
      // setImmediate や queueMicrotask まで置き換えると React のスケジューラーに影響して、無関係な act() 警告が出ます。
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      act(() => {
        rendered.result.current.controller.startTurn();
        rendered.result.current.controller.handleRequestStart();
      });
      return { ...rendered, addItem };
    }

    afterEach(() => {
      vi.useRealTimers();
    });

    // 【補足】スロットリング（throttling）の基本動作:
    // 最初の差分は即座に表示（leading edge）、同じ 16 ミリ秒の期間内に来た差分は溜めておき、期間の終わり（trailing edge）でまとめて反映する。
    // トークンごとに再描画すると端末描画が重くなるため。
    it('coalesces same-window text deltas into one update and flushes on the trailing edge', async () => {
      const { result } = await setup();

      act(() => {
        result.current.controller.handleStreamEvent(textDelta('Hello'));
      });
      expect(result.current.pendingHistoryItems[0]).toMatchObject({
        type: 'gemini',
        text: 'Hello',
      });

      act(() => {
        result.current.controller.handleStreamEvent(textDelta(' wor'));
        result.current.controller.handleStreamEvent(textDelta('ld'));
      });
      // Buffered: still the leading-edge text.
      // バッファリング中なので、表示はまだ周期の先頭で反映したテキストのままです。
      expect(result.current.pendingHistoryItems[0]).toMatchObject({
        text: 'Hello',
      });

      act(() => {
        vi.advanceTimersByTime(WINDOW_MS);
      });
      expect(result.current.pendingHistoryItems[0]).toMatchObject({
        text: 'Hello world',
      });
    });

    // 【補足】思考→本文のように種類が切り替わるときは待たずに即反映し、前の思考（"A"）が次の思考ブロックに混ざらないこと。
    // 思考は "**見出し**\n本文" 形式で、subject と description に分けて表示される。
    it('keeps kind transitions synchronous and does not leak stale thinking across a text block', async () => {
      const { result, addItem } = await setup();

      act(() => {
        result.current.controller.handleStreamEvent(
          thinkingDelta('**A**\nstale'),
        );
      });
      expect(result.current.thought).toEqual({
        subject: 'A',
        description: 'stale',
      });

      act(() => {
        result.current.controller.handleStreamEvent(textDelta('ok'));
      });
      // Text start clears the thought synchronously (kind-switch bypass).
      // テキストの開始は同期的に思考表示を消去します。
      // 種類が切り替わるため、通常の更新間隔を待ちません。
      expect(result.current.thought).toBeNull();
      expect(result.current.pendingHistoryItems[0]).toMatchObject({
        type: 'gemini',
        text: 'ok',
      });

      act(() => {
        result.current.controller.handleStreamEvent(
          thinkingDelta('**B**\nfresh'),
        );
      });
      // Accumulated thinking was reset by the text apply: no "A" residue.
      // テキストを反映した時点で思考の蓄積はリセットされ、以前の "A" は残りません。
      expect(result.current.thought).toEqual({
        subject: 'B',
        description: 'fresh',
      });
      expect(addItem).toHaveBeenCalledWith({ type: 'gemini', text: 'ok' });
    });

    // 【補足】assistant_block（ブロック確定）が来たら溜めた差分を即座に履歴へ確定し、
    // 保留中のタイマーが後から未確定表示を復活させないこと。
    it('flushes buffered deltas on assistant_block and cancels the trailing timer', async () => {
      const { result, addItem } = await setup();

      act(() => {
        result.current.controller.handleStreamEvent(textDelta('Hello'));
        result.current.controller.handleStreamEvent(textDelta(' world'));
      });
      act(() => {
        result.current.controller.handleAssistantBlock(
          {
            messageId: 'text-message',
            model: 'test-model',
            blocks: [{ type: 'text', text: 'Hello world' }],
          },
          0,
        );
      });
      expect(addItem).toHaveBeenCalledWith({
        type: 'gemini',
        text: 'Hello world',
      });
      expect(result.current.pendingHistoryItems).toHaveLength(0);

      act(() => {
        vi.advanceTimersByTime(WINDOW_MS * 4);
      });
      // The trailing timer must not resurrect the pending item.
      // 周期末のタイマーで保留項目が復活しないことを確認します。
      expect(result.current.pendingHistoryItems).toHaveLength(0);
    });

    // 【補足】取り消し時は溜まっていた末尾の差分も履歴に残し（ユーザーが見ていた途中までの出力を失わない）、
    // 取り消し後に来た差分は無視すること。
    it('lands the buffered tail in history on cancelTurn and ignores post-cancel deltas', async () => {
      const { result, addItem } = await setup();

      act(() => {
        result.current.controller.handleStreamEvent(textDelta('partial'));
        result.current.controller.handleStreamEvent(textDelta(' tail'));
      });
      act(() => {
        result.current.controller.cancelTurn();
      });
      expect(addItem).toHaveBeenCalledWith({
        type: 'gemini',
        text: 'partial tail',
      });

      act(() => {
        result.current.controller.handleStreamEvent(textDelta('late'));
        vi.advanceTimersByTime(WINDOW_MS * 4);
      });
      expect(result.current.pendingHistoryItems).toHaveLength(0);
    });

    // 【補足】長い出力の途中で取り消した後に、遅れて確定ブロック／完成メッセージが届くケース。
    // 取り消し通知が履歴の最後のままであること（遅れた本文が通知の後ろに重複追加されないこと）、
    // さらに次のターンは通常どおり 1 回だけ本文が追加されることを確認する。%s には各パラメータが入る。
    it.each(['assistant_block', 'assistant'] as const)(
      'keeps the cancellation notice last when a late %s arrives after long output',
      async (eventType) => {
        const { result, addItem, unmount } = await setup();
        const text = '归档师在城市中寻找失落的记忆。'.repeat(150);

        act(() => {
          result.current.controller.handleStreamEvent(
            thinkingDelta('构思一篇长篇科幻小说。'),
          );
          result.current.controller.handleStreamEvent(textDelta(text));
          result.current.controller.handleStreamEvent(textDelta('故事未完。'));
          result.current.controller.cancelTurn();
        });

        const historyAtCancellation = addItem.mock.calls.map(([item]) => item);
        expect(historyAtCancellation).toContainEqual(
          expect.objectContaining({ type: 'thinking' }),
        );
        expect(historyAtCancellation.slice(-2)).toEqual([
          { type: 'gemini', text: text + '故事未完。' },
          { type: MessageType.INFO, text: 'Request cancelled.' },
        ]);

        act(() => {
          const blocks = [{ type: 'text' as const, text: text + '故事未完。' }];
          if (eventType === 'assistant_block') {
            result.current.controller.handleAssistantBlock(
              { messageId: 'cancelled-message', model: 'test-model', blocks },
              0,
            );
          } else {
            result.current.controller.handleAssistantMessage({
              content: blocks,
            });
          }
          result.current.controller.handleStreamEvent(
            textDelta('迟到的增量。'),
          );
          result.current.controller.flushPendingToHistory();
          result.current.controller.finishTurn();
          vi.advanceTimersByTime(WINDOW_MS * 4);
        });

        expect(addItem.mock.calls.map(([item]) => item)).toEqual(
          historyAtCancellation,
        );
        expect(result.current.pendingHistoryItems).toHaveLength(0);
        expect(result.current.streamingState).toBe(StreamingState.Idle);

        act(() => {
          result.current.controller.startTurn();
          result.current.controller.handleRequestStart();
          result.current.controller.handleStreamEvent(
            textDelta('下一轮正常输出。'),
          );
          result.current.controller.handleAssistantBlock(
            {
              messageId: 'next-message',
              model: 'test-model',
              blocks: [{ type: 'text', text: '下一轮正常输出。' }],
            },
            0,
          );
          result.current.controller.handleAssistantMessage({
            content: [{ type: 'text', text: '下一轮正常输出。' }],
          });
        });

        expect(addItem.mock.calls.map(([item]) => item)).toEqual([
          ...historyAtCancellation,
          { type: 'gemini', text: '下一轮正常输出。' },
        ]);
        unmount();
      },
    );

    // 【補足】出力前・思考中・ブロック確定後のそれぞれの段階で取り消した場合に、
    // その後（finishTurn 後も含む）に届いた遅延出力が履歴・表示に一切反映されないこと。lastTurnEnd は 'cancelled'。
    it.each(['before-output', 'thinking', 'committed-block'] as const)(
      'ignores late assistant output after cancellation during %s, including after finishTurn',
      async (phase) => {
        const { result, addItem, unmount } = await setup();
        act(() => {
          if (phase === 'thinking') {
            result.current.controller.handleStreamEvent(
              thinkingDelta('正在构思。'),
            );
          } else if (phase === 'committed-block') {
            result.current.controller.handleAssistantBlock(
              {
                messageId: 'committed-before-cancel',
                model: 'test-model',
                blocks: [{ type: 'text', text: '已经完成的一段。' }],
              },
              0,
            );
          }
          result.current.controller.cancelTurn();
          result.current.controller.cancelTurn();
          result.current.controller.finishTurn();
        });
        const historyAtCancellation = [...addItem.mock.calls];
        expect(
          historyAtCancellation.filter(
            ([item]) => item.text === 'Request cancelled.',
          ),
        ).toHaveLength(1);

        act(() => {
          result.current.controller.handleAssistantBlock(
            {
              messageId: 'late-block',
              model: 'test-model',
              blocks: [{ type: 'text', text: '取消后的正文。' }],
            },
            0,
          );
          result.current.controller.handleAssistantMessage({
            content: [{ type: 'text', text: '取消后的正文。' }],
          });
          result.current.controller.handleStreamEvent(
            thinkingDelta('迟到的思考。'),
          );
          result.current.controller.handleStreamEvent(
            textDelta('迟到的正文。'),
          );
          result.current.controller.flushPendingToHistory({
            skipEmptyAssistant: true,
          });
          vi.advanceTimersByTime(WINDOW_MS * 4);
        });

        expect(addItem.mock.calls).toEqual(historyAtCancellation);
        expect(result.current.pendingHistoryItems).toHaveLength(0);
        expect(result.current.thought).toBeNull();
        expect(result.current.lastTurnEnd).toBe('cancelled');
        expect(result.current.streamingState).toBe(StreamingState.Idle);
        unmount();
      },
    );

    // 【補足】取り消しの無い通常完了では、ストリーミングの有無やブロック確定の有無にかかわらず、
    // 本文がちょうど 1 回だけ履歴に追加されること（重複防止の仕組みが正常系を壊していないかの確認）。
    it.each(['unstreamed', 'streamed', 'committed-block'] as const)(
      'preserves normal %s completion without duplicating text',
      async (mode) => {
        const { result, addItem, unmount } = await setup();
        act(() => {
          if (mode !== 'unstreamed') {
            result.current.controller.handleStreamEvent(textDelta('正常'));
            result.current.controller.handleStreamEvent(textDelta('回答。'));
          }
          if (mode === 'committed-block') {
            result.current.controller.handleAssistantBlock(
              {
                messageId: 'normal-message',
                model: 'test-model',
                blocks: [{ type: 'text', text: '正常回答。' }],
              },
              0,
            );
          }
          result.current.controller.handleAssistantMessage({
            content: [{ type: 'text', text: '正常回答。' }],
          });
          result.current.controller.flushPendingToHistory({
            skipEmptyAssistant: true,
          });
          result.current.controller.finishTurn();
          vi.advanceTimersByTime(WINDOW_MS * 4);
        });

        expect(addItem.mock.calls).toEqual([
          [{ type: 'gemini', text: '正常回答。' }],
        ]);
        expect(result.current.pendingHistoryItems).toHaveLength(0);
        expect(result.current.lastTurnEnd).toBe('completed');
        expect(result.current.streamingState).toBe(StreamingState.Idle);
        unmount();
      },
    );

    // 【補足】ツール実行中に取り消した後、遅れてアシスタントメッセージが届いても、
    // 既に履歴にある「本文」と「取り消し済みツールグループ」が変更・重複されないこと。
    it('preserves a cancelled tool group when late assistant messages arrive', async () => {
      const { result, addItem, unmount } = await setup([
        createRunningExecuteCall('cancelled-shell'),
      ]);
      act(() => {
        result.current.controller.handleStreamEvent(
          textDelta('调用工具前的正文。'),
        );
        result.current.controller.cancelTurn();
      });
      const historyAtCancellation = [...addItem.mock.calls];
      expect(historyAtCancellation.map(([item]) => item.type)).toEqual([
        'gemini',
        'tool_group',
      ]);
      expect(historyAtCancellation[1][0].tools[0]).toMatchObject({
        callId: 'cancelled-shell',
        status: CoreToolCallStatus.Cancelled,
        resultDisplay: 'User cancelled.',
      });
      act(() => {
        result.current.controller.handleAssistantBlock(
          {
            messageId: 'cancelled-tool-message',
            model: 'test-model',
            blocks: [{ type: 'text', text: '调用工具前的正文。' }],
          },
          0,
        );
        result.current.controller.handleAssistantMessage({
          content: [{ type: 'text', text: '调用工具前的正文。' }],
        });
        result.current.controller.finishTurn();
      });
      expect(addItem.mock.calls).toEqual(historyAtCancellation);
      expect(result.current.lastTurnEnd).toBe('cancelled');
      unmount();
    });

    // 【補足】新しいリクエストが始まったら、スロットリング期間中でも最初の差分は即座に表示されること。
    it('gives the first delta after a request boundary the leading edge', async () => {
      const { result } = await setup();

      act(() => {
        result.current.controller.handleStreamEvent(textDelta('first'));
      });
      // New request starts inside the same throttle window.
      // 同じスロットリング期間内に新しいリクエストが始まります。
      act(() => {
        result.current.controller.handleRequestStart();
      });
      act(() => {
        result.current.controller.handleStreamEvent(textDelta('second'));
      });
      expect(result.current.pendingHistoryItems[0]).toMatchObject({
        type: 'gemini',
        text: 'second',
      });
    });

    // 【補足】finishTurn 前に flushPendingToHistory で溜めた差分が履歴へ移ること、
    // アンマウント後にタイマーが残らないこと（vi.getTimerCount() が 0）を確認する。
    it('discards buffered deltas on finishTurn and leaves no timer on unmount', async () => {
      const { result, unmount, addItem } = await setup();

      act(() => {
        result.current.controller.handleStreamEvent(textDelta('shown'));
        result.current.controller.handleStreamEvent(textDelta(' dropped'));
      });
      act(() => {
        result.current.controller.flushPendingToHistory();
        result.current.controller.finishTurn();
      });
      // flushPendingToHistory drained the buffer into history first.
      // flushPendingToHistory が先にバッファーの内容を履歴へ移しました。
      expect(addItem).toHaveBeenCalledWith({
        type: 'gemini',
        text: 'shown dropped',
      });

      act(() => {
        result.current.controller.handleStreamEvent(textDelta('a'));
        result.current.controller.handleStreamEvent(textDelta('b'));
      });
      unmount();
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  // 【補足】タスク作成ツールの実行中に、中身が空で下枠線（borderBottom）だけのツールグループを表示しないこと（表示崩れ防止）。
  it('does not project an empty closing border for a running task tool', async () => {
    mockedUseToolScheduler.mockReturnValue([
      [createRunningTaskCall('task-create-running')],
      vi.fn(),
      vi.fn(),
      vi.fn(),
      0,
      vi.fn(),
    ]);

    const { result } = await renderHook(() =>
      useRuntimeProjection({
        config: {} as Config,
        settings: createMockSettings(),
        addItem: vi.fn(),
        getPreferredEditor: () => undefined,
      }),
    );

    expect(result.current.pendingHistoryItems).not.toContainEqual(
      expect.objectContaining({
        type: 'tool_group',
        tools: [],
        borderBottom: true,
      }),
    );
  });

  // 【補足】モデル応答が拒否（refusal）で終わり、ツールが実行されたか不明な場合の「状態不明」結果の扱い:
  // 同じ結果メッセージが 2 回届いても履歴への追加は 1 回だけで、ターン終了後も残ること。
  // また、そのツール呼び出しは retireToolCalls で 1 回だけスケジューラーから破棄されること。
  // `as never` はテスト用に型チェックを完全に回避するキャスト。
  it('renders a durable unknown tool result once and keeps it after the turn finishes', async () => {
    const addItem = vi.fn();
    const retireToolCalls = vi.fn();
    mockedUseToolScheduler.mockReturnValue([
      [],
      vi.fn(),
      vi.fn(),
      vi.fn(),
      0,
      retireToolCalls,
    ]);
    const { result } = await renderHook(() =>
      useRuntimeProjection({
        config: {} as Config,
        settings: createMockSettings(),
        addItem,
        getPreferredEditor: () => undefined,
      }),
    );
    const unknownDisplay = {
      summary: 'Tool execution status unknown',
      payload:
        'The model response ended in refusal before the tool result could be confirmed. ' +
        'The tool may not have run, may have partially completed, or may have completed. ' +
        'Inspect the current state before retrying or continuing.',
    };

    act(() => {
      result.current.controller.startTurn();
      result.current.controller.handleAssistantBlock(
        {
          messageId: 'refused-message',
          model: 'test-model',
          blocks: [
            {
              type: 'tool_use',
              id: 'tool-refused',
              name: 'shell',
              input: { command: 'deploy' },
            },
          ],
        },
        0,
      );
      const durableResult = {
        type: 'user',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tool-refused',
              content: 'model-only recovery guidance',
              is_error: true,
            },
          ],
        },
        toolUseResult: unknownDisplay,
      } as never;
      result.current.controller.handleToolResultMessage(durableResult);
      result.current.controller.handleToolResultMessage(durableResult);
      result.current.controller.finishTurn();
    });

    expect(addItem).toHaveBeenCalledTimes(1);
    const item = addItem.mock.calls[0]?.[0] as HistoryItemToolGroup;
    expect(item.type).toBe('tool_group');
    expect(item.tools).toHaveLength(1);
    expect(item.tools[0]).toMatchObject({
      callId: 'tool-refused',
      status: CoreToolCallStatus.Error,
      resultDisplay: unknownDisplay,
    });
    expect(retireToolCalls).toHaveBeenCalledExactlyOnceWith(['tool-refused']);
  });
});
