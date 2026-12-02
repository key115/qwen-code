/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: SubAgentTracker（./SubAgentTracker.ts）の単体テスト。
// SubAgentTracker は、Agent ツールで起動されたサブエージェント（子エージェント）が発行する
// イベント（AgentEventEmitter 上の START / TOOL_CALL / TOOL_RESULT / TOOL_OUTPUT_UPDATE /
// TOOL_WAITING_APPROVAL / USAGE_METADATA / STREAM_TEXT）を購読し、ACP クライアント向けの
// sessionUpdate（tool_call / tool_call_update / agent_message_chunk 等）や権限確認要求
// （requestPermission）に変換して転送するクラス。
// 主な生成元: Session.ts（ネストしたサブエージェント）と acp-tool-batch.ts。
// テストでは Node の EventEmitter を AgentEventEmitter として使い、emit() でイベントを直接流し込み、
// ctx.sendUpdate（クライアントへの通知）と client.requestPermission をスパイして出力を検証する。
// 【補足】転送処理の多くは `void promise.catch(...)` の「投げっぱなし（fire-and-forget）」なので、
// アサーション前に vi.waitFor() や setTimeout で非同期処理の完了を待っている。

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SubAgentTracker } from './SubAgentTracker.js';
import type { SessionContext } from './types.js';
import type {
  AgentEventEmitter,
  Config,
  ToolRegistry,
  AgentStartEvent,
  AgentToolCallEvent,
  AgentToolResultEvent,
  AgentApprovalRequestEvent,
  AgentStreamTextEvent,
  AgentUsageEvent,
  ToolEditConfirmationDetails,
  ToolInfoConfirmationDetails,
} from '@qwen-code/qwen-code-core';
import {
  AgentEventType,
  ToolConfirmationOutcome,
  ToolNames,
} from '@qwen-code/qwen-code-core';
import type { AgentSideConnection } from '@agentclientprotocol/sdk';
import { EventEmitter } from 'node:events';

// Helper to create a mock AgentToolCallEvent with required fields
// 必須フィールドを埋めたモックの AgentToolCallEvent を作るヘルパー
// 【補足】`Partial<T> & { name: string; callId: string }` は「T の全プロパティを任意にした型」と
// 「name・callId は必須」の交差型（intersection type）。既定値の後ろに `...overrides` を展開して上書きする。
function createToolCallEvent(
  overrides: Partial<AgentToolCallEvent> & { name: string; callId: string },
): AgentToolCallEvent {
  return {
    subagentId: 'test-subagent',
    round: 1,
    timestamp: Date.now(),
    description: `Calling ${overrides.name}`,
    args: {},
    ...overrides,
  };
}

// Helper to create a mock AgentToolResultEvent with required fields
// 必須フィールドを埋めたモックの AgentToolResultEvent を作るヘルパー
function createToolResultEvent(
  overrides: Partial<AgentToolResultEvent> & {
    name: string;
    callId: string;
    success: boolean;
  },
): AgentToolResultEvent {
  return {
    subagentId: 'test-subagent',
    round: 1,
    timestamp: Date.now(),
    ...overrides,
  };
}

// Helper to create a mock AgentApprovalRequestEvent with required fields
// 必須フィールドを埋めたモックの AgentApprovalRequestEvent（ツール実行の承認待ちイベント）を作るヘルパー
// 【補足】respond はサブエージェント側に承認結果（ToolConfirmationOutcome）を返すコールバック。
// テストではスパイを渡し、どの結果で呼ばれたかを検証する。
function createApprovalEvent(
  overrides: Partial<AgentApprovalRequestEvent> & {
    name: string;
    callId: string;
    confirmationDetails: AgentApprovalRequestEvent['confirmationDetails'];
    respond: AgentApprovalRequestEvent['respond'];
  },
): AgentApprovalRequestEvent {
  return {
    subagentId: 'test-subagent',
    round: 1,
    timestamp: Date.now(),
    description: `Awaiting approval for ${overrides.name}`,
    args: {},
    ...overrides,
  };
}

// Helper to create edit confirmation details
// 編集（edit）用の確認詳細を作るヘルパー
// 【補足】`Omit<T, 'onConfirm'>` は T から onConfirm プロパティを除いた型。イベントに載る確認詳細には
// コールバックが含まれないため、それに合わせている。
function createEditConfirmation(
  overrides: Partial<Omit<ToolEditConfirmationDetails, 'onConfirm' | 'type'>>,
): Omit<ToolEditConfirmationDetails, 'onConfirm'> {
  return {
    type: 'edit',
    title: 'Edit file',
    fileName: '/test.ts',
    filePath: '/test.ts',
    fileDiff: '',
    originalContent: '',
    newContent: '',
    ...overrides,
  };
}

// Helper to create info confirmation details
// 情報（info）タイプの確認詳細を作るヘルパー
function createInfoConfirmation(
  overrides?: Partial<Omit<ToolInfoConfirmationDetails, 'onConfirm' | 'type'>>,
): Omit<ToolInfoConfirmationDetails, 'onConfirm'> {
  return {
    type: 'info',
    title: 'Tool requires approval',
    prompt: 'Allow this action?',
    ...overrides,
  };
}

// Helper to create a mock AgentStreamTextEvent with required fields
// 必須フィールドを埋めたモックの AgentStreamTextEvent（サブエージェントのモデル出力テキスト）を作るヘルパー
function createStreamTextEvent(
  overrides: Partial<AgentStreamTextEvent> & { text: string },
): AgentStreamTextEvent {
  return {
    subagentId: 'test-subagent',
    round: 1,
    timestamp: Date.now(),
    ...overrides,
  };
}

describe('SubAgentTracker', () => {
  let mockContext: SessionContext;
  let mockClient: AgentSideConnection;
  let sendUpdateSpy: ReturnType<typeof vi.fn>;
  let requestPermissionSpy: ReturnType<typeof vi.fn>;
  let tracker: SubAgentTracker;
  let eventEmitter: AgentEventEmitter;
  let abortController: AbortController;

  // 【補足】毎テスト共通の準備:
  //   - requestPermission は既定で「今回だけ許可（ProceedOnce）」を返す
  //   - ツールレジストリの getTool は null（未登録ツール扱い → 表示名はツール名そのまま）
  //   - 親ツール呼び出し ID 'parent-call-123'、サブエージェント種別 'test-subagent' で tracker を作る
  //   - 中断用に AbortController（Java の割り込みフラグに近い、キャンセル伝搬の仕組み）を用意
  beforeEach(() => {
    sendUpdateSpy = vi.fn().mockResolvedValue(undefined);
    requestPermissionSpy = vi.fn().mockResolvedValue({
      outcome: { optionId: ToolConfirmationOutcome.ProceedOnce },
    });

    const mockToolRegistry = {
      getTool: vi.fn().mockReturnValue(null),
    } as unknown as ToolRegistry;

    mockContext = {
      sessionId: 'test-session-id',
      config: {
        getToolRegistry: () => mockToolRegistry,
      } as unknown as Config,
      sendUpdate: sendUpdateSpy,
    };

    mockClient = {
      requestPermission: requestPermissionSpy,
    } as unknown as AgentSideConnection;

    tracker = new SubAgentTracker(
      mockContext,
      mockClient,
      'parent-call-123',
      'test-subagent',
    );
    eventEmitter = new EventEmitter() as unknown as AgentEventEmitter;
    abortController = new AbortController();
  });

  // 【補足】中断（abort）とクリーンアップの後でも、既に開始（started）していたツールの
  // ライフサイクル情報（ended）だけは転送されることを検証する。
  // 手順: TOOL_CALL → started のライフサイクル → abort → cleanup（closing 状態に入り、
  // 未終了の executionId があるので購読は残る）→ ended を含む TOOL_RESULT。
  // 期待: started と ended の 2 フレームが _meta.toolLifecycle として送られ、
  // content/status は持たない（既存の出力表示を上書きしない）。全実行が終われば
  // TOOL_OUTPUT_UPDATE の購読も外れる（listenerCount が 0）。
  it('forwards lifecycle metadata after cancellation for an admitted tool without replacing output', async () => {
    const cleanups = tracker.setup(eventEmitter, abortController.signal);
    const call = createToolCallEvent({ name: 'shell', callId: 'same' });
    eventEmitter.emit(AgentEventType.TOOL_CALL, call);
    const lifecycle = {
      v: 1 as const,
      kind: 'tool' as const,
      sessionId: 'original',
      executionId: 'execution',
      callId: 'same',
      toolName: 'shell',
      subagentId: call.subagentId,
      phase: 'started' as const,
      executionStatus: 'running' as const,
      startedAt: 100,
    };
    eventEmitter.emit(AgentEventType.TOOL_OUTPUT_UPDATE, {
      subagentId: call.subagentId,
      round: 1,
      callId: 'same',
      outputChunk: '',
      timestamp: 100,
      lifecycle,
    });
    abortController.abort();
    cleanups[0]();
    const ended = {
      ...lifecycle,
      phase: 'ended' as const,
      executionStatus: 'cancelled' as const,
      outcome: 'cancelled' as const,
      endedAt: 120,
      executionDurationMs: 20,
    };
    eventEmitter.emit(
      AgentEventType.TOOL_RESULT,
      createToolResultEvent({
        name: 'shell',
        callId: 'same',
        success: false,
        lifecycle: ended,
      }),
    );
    await Promise.resolve();
    const frames = sendUpdateSpy.mock.calls
      .map(([update]) => update)
      .filter((update) => update._meta?.toolLifecycle);
    expect(frames.map((update) => update._meta.toolLifecycle)).toEqual([
      lifecycle,
      ended,
    ]);
    expect(
      frames.every(
        (update) => update.content === undefined && update.status === undefined,
      ),
    ).toBe(true);
    cleanups[0]();
    expect(
      (eventEmitter as unknown as EventEmitter).listenerCount(
        AgentEventType.TOOL_OUTPUT_UPDATE,
      ),
    ).toBe(0);
  });

  // 【補足】setup(): イベント購読の登録と、解除用クリーンアップ関数の返却を検証する。
  describe('setup', () => {
    // 【補足】コンストラクタに渡された生の種別名（大文字混じり等）ではなく、START イベントで届いた
    // 正規のエージェント定義名を、以降のストリーム/ツールフレームの subagentType と
    // エージェント識別情報（agentName・depth・kind）に使うことを検証する。
    // 親が '/root/reviewer'（depth 1）なので、子は '/root/reviewer/<name>'（depth 2, kind 'subagent'）。
    // 送られるフレームは順に: ストリームテキスト、親への進捗更新、ツール開始、ツール結果の 4 つ。
    // クリーンアップ後は START の購読が外れ、後から届いた START で識別情報が変わらないことも確認する。
    it.each([
      ['GENERAL-PURPOSE', 'general-purpose'],
      ['mixed-casereviewer', 'Mixed-CaseReviewer'],
    ])(
      'uses START definition %s → %s for stream and tool frames',
      async (raw, name) => {
        tracker = new SubAgentTracker(
          mockContext,
          mockClient,
          'parent-call-123',
          raw,
          undefined,
          undefined,
          undefined,
          { agentName: '/root/reviewer', depth: 1, kind: 'teammate' },
        );
        const cleanups = tracker.setup(eventEmitter, abortController.signal);
        const start = {
          subagentId: 'test-subagent',
          name,
          tools: ['read_file'],
          timestamp: Date.now(),
        } satisfies AgentStartEvent;
        eventEmitter.emit(AgentEventType.START, start);
        eventEmitter.emit(
          AgentEventType.STREAM_TEXT,
          createStreamTextEvent({ text: 'Resolved definition output' }),
        );
        eventEmitter.emit(
          AgentEventType.TOOL_CALL,
          createToolCallEvent({ name: 'read_file', callId: 'canonical-call' }),
        );
        eventEmitter.emit(
          AgentEventType.TOOL_RESULT,
          createToolResultEvent({
            name: 'read_file',
            callId: 'canonical-call',
            success: true,
          }),
        );

        await vi.waitFor(() => expect(sendUpdateSpy).toHaveBeenCalledTimes(4));
        const agent = {
          agentName: `/root/reviewer/${name}`,
          depth: 2,
          kind: 'subagent',
        };
        expect(tracker.agentIdentity).toEqual(agent);
        expect(
          sendUpdateSpy.mock.calls.map(([update]) => update.sessionUpdate),
        ).toEqual([
          'agent_message_chunk',
          'tool_call_update',
          'tool_call',
          'tool_call_update',
        ]);
        for (const [update] of sendUpdateSpy.mock.calls) {
          expect(update._meta).toEqual(
            expect.objectContaining({ subagentType: name, agent }),
          );
        }

        cleanups[0]();
        expect(
          (eventEmitter as unknown as EventEmitter).listenerCount(
            AgentEventType.START,
          ),
        ).toBe(0);
        eventEmitter.emit(AgentEventType.START, { ...start, name: 'detached' });
        expect(tracker.agentIdentity).toEqual(agent);
      },
    );

    it('should return cleanup function', () => {
      const cleanups = tracker.setup(eventEmitter, abortController.signal);

      expect(cleanups).toHaveLength(1);
      expect(typeof cleanups[0]).toBe('function');
    });

    it('should register event listeners', () => {
      const onSpy = vi.spyOn(eventEmitter, 'on');

      tracker.setup(eventEmitter, abortController.signal);

      expect(onSpy).toHaveBeenCalledWith(
        AgentEventType.TOOL_CALL,
        expect.any(Function),
      );
      expect(onSpy).toHaveBeenCalledWith(
        AgentEventType.TOOL_RESULT,
        expect.any(Function),
      );
      expect(onSpy).toHaveBeenCalledWith(
        AgentEventType.TOOL_WAITING_APPROVAL,
        expect.any(Function),
      );
      expect(onSpy).toHaveBeenCalledWith(
        AgentEventType.STREAM_TEXT,
        expect.any(Function),
      );
    });

    it('should remove event listeners on cleanup', () => {
      const offSpy = vi.spyOn(eventEmitter, 'off');
      const cleanups = tracker.setup(eventEmitter, abortController.signal);

      cleanups[0]();

      expect(offSpy).toHaveBeenCalledWith(
        AgentEventType.TOOL_CALL,
        expect.any(Function),
      );
      expect(offSpy).toHaveBeenCalledWith(
        AgentEventType.TOOL_RESULT,
        expect.any(Function),
      );
      expect(offSpy).toHaveBeenCalledWith(
        AgentEventType.TOOL_WAITING_APPROVAL,
        expect.any(Function),
      );
      expect(offSpy).toHaveBeenCalledWith(
        AgentEventType.STREAM_TEXT,
        expect.any(Function),
      );
    });
  });

  // 【補足】TOOL_CALL イベント（サブエージェントがツールを呼んだ）の処理を検証する。
  // tracker は (1) 子ツール自身の tool_call フレームと (2) 親ツール呼び出しへの進捗更新
  // （tool_call_update, in_progress）の 2 種類を送る。
  describe('tool call handling', () => {
    it('should emit tool_call on TOOL_CALL event', async () => {
      tracker.setup(eventEmitter, abortController.signal);

      const event = createToolCallEvent({
        name: 'read_file',
        callId: 'call-123',
        args: { path: '/test.ts' },
        description: 'Reading file',
      });

      eventEmitter.emit(AgentEventType.TOOL_CALL, event);

      // Allow async operations to complete
      // 非同期処理の完了を待つ
      // 【補足】vi.waitFor() はコールバックが例外を投げなくなるまで短い間隔で再試行する。
      await vi.waitFor(() => {
        expect(sendUpdateSpy).toHaveBeenCalled();
      });

      // ToolCallEmitter resolves metadata from registry - uses toolName when tool not found
      // ToolCallEmitter はレジストリからメタデータを解決する — ツールが見つからなければ toolName を使う
      expect(sendUpdateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionUpdate: 'tool_call',
          toolCallId: 'call-123',
          status: 'pending',
          title: 'read_file',
          content: [],
          locations: [],
          kind: 'other',
          rawInput: { path: '/test.ts' },
          _meta: expect.objectContaining({
            toolName: 'read_file',
            parentToolCallId: 'parent-call-123',
            subagentType: 'test-subagent',
          }),
        }),
      );
    });

    // 【補足】TodoWrite ツールは tool_call フレームを出さない（ToolCallEmitter 内部でスキップ）。
    // 進捗更新も含め何も送られないことを、10ms 待ってから確認する。
    it('should skip tool_call for TodoWriteTool', async () => {
      tracker.setup(eventEmitter, abortController.signal);

      const event = createToolCallEvent({
        name: ToolNames.TODO_WRITE,
        callId: 'call-todo',
        args: { todos: [] },
      });

      eventEmitter.emit(AgentEventType.TOOL_CALL, event);

      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(sendUpdateSpy).not.toHaveBeenCalled();
    });

    // 【補足】親（Agent ツール呼び出し 'parent-call-123'）の tool_call_update に、
    // サブエージェントが今何をしているかのテキストを載せ、ACP クライアントで実行状況が見えるようにする。
    // _meta.subagentProgress / provenance: 'subagent' で進捗フレームであることを示す。
    it('should emit progress update to parent on TOOL_CALL event', async () => {
      tracker.setup(eventEmitter, abortController.signal);

      const event = createToolCallEvent({
        name: 'read_file',
        callId: 'call-123',
        args: { path: 'test.ts' },
        description: 'Reading file',
      });

      eventEmitter.emit(AgentEventType.TOOL_CALL, event);

      await vi.waitFor(() => {
        expect(sendUpdateSpy).toHaveBeenCalled();
      });

      expect(sendUpdateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'parent-call-123',
          status: 'in_progress',
          content: [
            {
              type: 'content',
              content: {
                type: 'text',
                text: expect.stringContaining('read_file'),
              },
            },
          ],
          _meta: expect.objectContaining({
            subagentType: 'test-subagent',
            subagentProgress: true,
            provenance: 'subagent',
          }),
        }),
      );
    });

    // 【補足】親が中断（abort）された後の TOOL_CALL は無視される。
    it('should not emit when aborted', async () => {
      tracker.setup(eventEmitter, abortController.signal);
      abortController.abort();

      const event = createToolCallEvent({
        name: 'read_file',
        callId: 'call-123',
        args: {},
      });

      eventEmitter.emit(AgentEventType.TOOL_CALL, event);

      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(sendUpdateSpy).not.toHaveBeenCalled();
    });

    // 【補足】進捗テキストは「<表示名>: <説明>」の形になる。表示名はレジストリのツールの displayName。
    // 【注意: 実装との差異】テスト名は「ツールの説明（description）が取得できる場合」だが、
    // SubAgentTracker.ts の実装はモックの getDescription() を呼ばず、イベントの event.description を使う。
    it('uses enriched message when tool description is available', async () => {
      tracker.setup(eventEmitter, abortController.signal);
      const mockToolRegistry =
        mockContext.config.getToolRegistry() as unknown as {
          getTool: ReturnType<typeof vi.fn>;
        };
      mockToolRegistry.getTool = vi.fn().mockReturnValue({
        displayName: 'ReadFile',
        getDescription: () => 'Reading file',
      });
      eventEmitter.emit(
        AgentEventType.TOOL_CALL,
        createToolCallEvent({
          name: 'read_file',
          callId: 'call-enriched',
          args: { path: 'test.ts' },
          description: 'Reading file',
        }),
      );
      await vi.waitFor(() => {
        expect(sendUpdateSpy).toHaveBeenCalled();
      });
      const text = sendUpdateSpy.mock.calls[0][0].content[0].content.text;
      expect(text).toBe('ReadFile: Reading file');
    });

    // 【補足】説明が無い場合は「Running tool: <表示名>」にフォールバックする。
    // 【注意: 実装との差異】テスト名は「getDescription が例外を投げる場合」だが、実装は getDescription を
    // 呼ばないため、実際にフォールバックを起こしているのは event.description が undefined であること。
    it('falls back to Running tool: <name> when tool description throws', async () => {
      tracker.setup(eventEmitter, abortController.signal);
      const mockToolRegistry =
        mockContext.config.getToolRegistry() as unknown as {
          getTool: ReturnType<typeof vi.fn>;
        };
      mockToolRegistry.getTool = vi.fn().mockReturnValue({
        displayName: 'ReadFile',
        getDescription: () => {
          throw new Error('boom');
        },
      });
      eventEmitter.emit(
        AgentEventType.TOOL_CALL,
        createToolCallEvent({
          name: 'read_file',
          callId: 'call-fallback',
          args: { path: 'test.ts' },
          description: undefined, // force fallback path （フォールバック経路を強制する）
        }),
      );
      await vi.waitFor(() => {
        expect(sendUpdateSpy).toHaveBeenCalled();
      });
      const text = sendUpdateSpy.mock.calls[0][0].content[0].content.text;
      expect(text).toBe('Running tool: ReadFile');
    });
  });

  // 【補足】TOOL_RESULT イベント（サブエージェントのツール実行完了）の処理を検証する。
  // 成功なら status 'completed'、失敗なら 'failed' の tool_call_update が送られる。
  describe('tool result handling', () => {
    it('should emit tool_call_update on TOOL_RESULT event', async () => {
      tracker.setup(eventEmitter, abortController.signal);

      // First emit tool call to store state
      // 先にツール呼び出しを emit して状態（ツール・引数）を保存させる
      eventEmitter.emit(
        AgentEventType.TOOL_CALL,
        createToolCallEvent({
          name: 'read_file',
          callId: 'call-123',
          args: { path: '/test.ts' },
        }),
      );

      // Then emit result
      // 次に結果を emit する
      const resultEvent = createToolResultEvent({
        name: 'read_file',
        callId: 'call-123',
        success: true,
        resultDisplay: 'File contents',
      });

      eventEmitter.emit(AgentEventType.TOOL_RESULT, resultEvent);

      await vi.waitFor(() => {
        expect(sendUpdateSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            sessionUpdate: 'tool_call_update',
            toolCallId: 'call-123',
            status: 'completed',
            _meta: expect.objectContaining({
              toolName: 'read_file',
              parentToolCallId: 'parent-call-123',
              subagentType: 'test-subagent',
            }),
          }),
        );
      });
    });

    it('should emit failed status on unsuccessful result', async () => {
      tracker.setup(eventEmitter, abortController.signal);

      const resultEvent = createToolResultEvent({
        name: 'read_file',
        callId: 'call-fail',
        success: false,
        resultDisplay: undefined,
      });

      eventEmitter.emit(AgentEventType.TOOL_RESULT, resultEvent);

      await vi.waitFor(() => {
        expect(sendUpdateSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            sessionUpdate: 'tool_call_update',
            status: 'failed',
            _meta: expect.objectContaining({
              toolName: 'read_file',
              parentToolCallId: 'parent-call-123',
              subagentType: 'test-subagent',
            }),
          }),
        );
      });
    });

    // 【補足】クライアントへの送信（sendUpdate）が reject しても、未処理の Promise 拒否
    // （unhandled rejection）にならず処理が続くこと（ベストエフォート）を検証する。
    // 送信は 3 回（親への進捗、tool_call、tool_call_update）試みられる。
    it('treats rejected nested tool updates as best-effort', async () => {
      sendUpdateSpy.mockRejectedValue(new Error('client unavailable'));
      tracker.setup(eventEmitter, abortController.signal);

      eventEmitter.emit(
        AgentEventType.TOOL_CALL,
        createToolCallEvent({
          name: 'read_file',
          callId: 'call-best-effort',
          args: { path: '/test.ts' },
        }),
      );
      eventEmitter.emit(
        AgentEventType.TOOL_RESULT,
        createToolResultEvent({
          name: 'read_file',
          callId: 'call-best-effort',
          success: true,
          resultDisplay: 'contents',
        }),
      );

      await vi.waitFor(() => {
        expect(sendUpdateSpy).toHaveBeenCalledTimes(3);
      });
      await Promise.resolve();
    });

    // Subagent todo state is isolated from the parent session plan: a
    // subagent's TodoWrite result must not promote into a session-level
    // plan update. The guard lives in ToolCallEmitter.emitResult, keyed on
    // the subagentMeta this tracker stamps onto every emit.
    // サブエージェントの todo 状態は親セッションの計画（plan）から切り離されている。
    // サブエージェントの TodoWrite 結果を、セッションレベルの plan 更新に昇格させてはならない。
    // このガードは ToolCallEmitter.emitResult にあり、この tracker が毎回の送信に付ける
    // subagentMeta の有無で判定している。

    it('does not promote a subagent TodoWrite as the session plan', async () => {
      tracker.setup(eventEmitter, abortController.signal);

      eventEmitter.emit(
        AgentEventType.TOOL_CALL,
        createToolCallEvent({
          name: ToolNames.TODO_WRITE,
          callId: 'call-todo',
          args: {
            todos: [{ id: '1', content: 'Task 1', status: 'pending' }],
          },
        }),
      );

      const resultEvent = createToolResultEvent({
        name: ToolNames.TODO_WRITE,
        callId: 'call-todo',
        success: true,
        resultDisplay: JSON.stringify({
          type: 'todo_list',
          todos: [{ id: '1', content: 'Task 1', status: 'completed' }],
        }),
      });

      eventEmitter.emit(AgentEventType.TOOL_RESULT, resultEvent);

      // emitResult is fire-and-forget; flush the microtask queue before
      // asserting so a regression that re-enables plan emission is caught.
      // emitResult は投げっぱなし（fire-and-forget）なので、アサーション前にマイクロタスクキューを
      // 流しておき、plan の送信が復活するような退行（regression）を確実に検出できるようにする。
      // 【補足】setTimeout(0) はマクロタスクなので、その前に溜まったマイクロタスク（Promise の続き）は全部実行済みになる。
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(sendUpdateSpy).not.toHaveBeenCalledWith(
        expect.objectContaining({ sessionUpdate: 'plan' }),
      );
    });

    // 【補足】結果処理の後、callId ごとの保存状態（toolStates）が削除されることを意図したテスト。
    it('should clean up state after result', async () => {
      tracker.setup(eventEmitter, abortController.signal);

      eventEmitter.emit(
        AgentEventType.TOOL_CALL,
        createToolCallEvent({
          name: 'test_tool',
          callId: 'call-cleanup',
          args: { test: true },
        }),
      );

      eventEmitter.emit(
        AgentEventType.TOOL_RESULT,
        createToolResultEvent({
          name: 'test_tool',
          callId: 'call-cleanup',
          success: true,
        }),
      );

      // Emit another result for same callId - should not have stored args
      // 同じ callId の結果をもう一度 emit する — 保存済みの引数は残っていないはず
      sendUpdateSpy.mockClear();
      eventEmitter.emit(
        AgentEventType.TOOL_RESULT,
        createToolResultEvent({
          name: 'test_tool',
          callId: 'call-cleanup',
          success: true,
        }),
      );

      await vi.waitFor(() => {
        expect(sendUpdateSpy).toHaveBeenCalled();
      });

      // Second call should not have args from first call
      // (state was cleaned up)
      // 2 回目の呼び出しは 1 回目の引数を持たないはず（状態がクリーンアップされたため）
      // 【注意: 実装との差異】上のコメントが述べる「引数を持たない」ことを確かめるアサーションは無く、
      // 実際に検証しているのは 2 回目でも sendUpdate が呼ばれることだけ。
    });
  });

  // 【補足】TOOL_WAITING_APPROVAL（サブエージェントのツールがユーザー承認待ち）の処理を検証する。
  // tracker は ACP クライアントに requestPermission を送り、返ってきた選択結果を
  // ToolConfirmationOutcome に変換して event.respond() でサブエージェントへ返す。
  // 失敗・未提示の選択肢・キャンセル時は「安全側に倒して（fail closed）」Cancel を返す。
  describe('approval handling', () => {
    // 【補足】edit 確認は diff 形式のコンテンツ（path・oldText・newText）で権限要求に載る。
    it('should request permission from client', async () => {
      tracker.setup(eventEmitter, abortController.signal);

      const respondSpy = vi.fn().mockResolvedValue(undefined);
      const event = createApprovalEvent({
        name: 'edit_file',
        callId: 'call-edit',
        description: 'Editing file',
        confirmationDetails: createEditConfirmation({
          fileName: '/test.ts',
          originalContent: 'old',
          newContent: 'new',
        }),
        respond: respondSpy,
      });

      eventEmitter.emit(AgentEventType.TOOL_WAITING_APPROVAL, event);

      await vi.waitFor(() => {
        expect(requestPermissionSpy).toHaveBeenCalled();
      });

      expect(requestPermissionSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 'test-session-id',
          toolCall: expect.objectContaining({
            toolCallId: 'call-edit',
            status: 'pending',
            content: [
              {
                type: 'diff',
                path: '/test.ts',
                oldText: 'old',
                newText: 'new',
              },
            ],
            // Second producer path must mirror the tool name onto _meta so
            // consumers (e.g. the Agent prompt) get the same identity the
            // primary path in Session.ts provides.
            // 2 つ目の生成経路（ネストしたサブエージェント）でも _meta にツール名を写す必要がある。
            // そうすれば利用側（例: Agent のプロンプト UI）は Session.ts の主経路と同じ識別情報を得られる。
            _meta: expect.objectContaining({ toolName: 'edit_file' }),
          }),
        }),
      );
    });

    // 【補足】承認待ちになったことを親の進捗（「Waiting for permission: …」）として表示する。
    it('should emit progress update to parent on TOOL_WAITING_APPROVAL Event', async () => {
      tracker.setup(eventEmitter, abortController.signal);

      const respondSpy = vi.fn().mockResolvedValue(undefined);
      const event = createApprovalEvent({
        name: 'edit_file',
        callId: 'call-edit',
        description: 'Editing file',
        confirmationDetails: createEditConfirmation({
          fileName: '/test.ts',
          originalContent: 'old',
          newContent: 'new',
        }),
        respond: respondSpy,
      });

      eventEmitter.emit(AgentEventType.TOOL_WAITING_APPROVAL, event);

      await vi.waitFor(() => {
        expect(sendUpdateSpy).toHaveBeenCalled();
      });

      expect(sendUpdateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'parent-call-123',
          status: 'in_progress',
          content: [
            {
              type: 'content',
              content: {
                type: 'text',
                text: expect.stringContaining(
                  'Waiting for permission: edit_file',
                ),
              },
            },
          ],
          _meta: expect.objectContaining({
            subagentType: 'test-subagent',
            subagentProgress: true,
            provenance: 'subagent',
          }),
        }),
      );
    });

    // 【補足】同じ callId の承認待ちイベントが 2 回来ても、進捗更新は 1 回だけ（approvalNotified で重複排除）。
    it('should deduplicate progress updates for the same approval callId', async () => {
      tracker.setup(eventEmitter, abortController.signal);
      const respondSpy = vi.fn().mockResolvedValue(undefined);
      const event = createApprovalEvent({
        name: 'edit_file',
        callId: 'call-eidt-dedup',
        description: 'Editing file',
        confirmationDetails: createEditConfirmation({
          fileName: '/test.ts',
          originalContent: 'old',
          newContent: 'new',
        }),
        respond: respondSpy,
      });

      eventEmitter.emit(AgentEventType.TOOL_WAITING_APPROVAL, event);
      eventEmitter.emit(AgentEventType.TOOL_WAITING_APPROVAL, event);

      await vi.waitFor(() => {
        expect(sendUpdateSpy).toHaveBeenCalled();
      });

      const progressCalls = sendUpdateSpy.mock.calls.filter(
        (call) => call[0]?._meta?.subagentProgress === true,
      );
      expect(progressCalls).toHaveLength(1);
    });

    // 【補足】クライアントが選んだ ProceedOnce がそのままサブエージェントへ返る（answers は無し）。
    it('should respond to subagent with permission outcome', async () => {
      tracker.setup(eventEmitter, abortController.signal);

      const respondSpy = vi.fn().mockResolvedValue(undefined);
      const event = createApprovalEvent({
        name: 'test_tool',
        callId: 'call-123',
        confirmationDetails: createInfoConfirmation(),
        respond: respondSpy,
      });

      eventEmitter.emit(AgentEventType.TOOL_WAITING_APPROVAL, event);

      await vi.waitFor(() => {
        expect(respondSpy).toHaveBeenCalledWith(
          ToolConfirmationOutcome.ProceedOnce,
          {
            answers: undefined,
          },
        );
      });
    });

    // 【補足】権限要求自体が失敗（例: 通信エラー）したら、ツール呼び出しを Cancel で終わらせる（catch 経路）。
    it('should cancel on permission request failure', async () => {
      requestPermissionSpy.mockRejectedValue(new Error('Network error'));
      tracker.setup(eventEmitter, abortController.signal);

      const respondSpy = vi.fn().mockResolvedValue(undefined);
      const event = createApprovalEvent({
        name: 'test_tool',
        callId: 'call-123',
        confirmationDetails: createInfoConfirmation(),
        respond: respondSpy,
      });

      eventEmitter.emit(AgentEventType.TOOL_WAITING_APPROVAL, event);

      await vi.waitFor(() => {
        expect(respondSpy).toHaveBeenCalledWith(ToolConfirmationOutcome.Cancel);
      });
    });

    // 【補足】クライアントがダイアログ自体をキャンセル（outcome: 'cancelled'）した場合も Cancel を返す。
    it('should handle cancelled outcome from client', async () => {
      requestPermissionSpy.mockResolvedValue({
        outcome: { outcome: 'cancelled' },
      });
      tracker.setup(eventEmitter, abortController.signal);

      const respondSpy = vi.fn().mockResolvedValue(undefined);
      const event = createApprovalEvent({
        name: 'test_tool',
        callId: 'call-123',
        confirmationDetails: createInfoConfirmation(),
        respond: respondSpy,
      });

      eventEmitter.emit(AgentEventType.TOOL_WAITING_APPROVAL, event);

      await vi.waitFor(() => {
        expect(respondSpy).toHaveBeenCalledWith(
          ToolConfirmationOutcome.Cancel,
          {
            answers: undefined,
          },
        );
      });
    });

    // 【補足】hideAlwaysAllow の exec 確認では「常に許可（プロジェクト）」は選択肢に出さない。
    // それでもクライアントが提示していない選択肢を返してきたら、resolvePermissionOutcome
    // （permissionUtils.ts）が例外を投げ、catch 経路で Cancel になる（勝手な恒久許可を防ぐセキュリティ上の検証）。
    it('cancels outcomes that were not offered to the ACP host', async () => {
      requestPermissionSpy.mockResolvedValue({
        outcome: {
          outcome: 'selected',
          optionId: ToolConfirmationOutcome.ProceedAlwaysProject,
        },
      });
      tracker.setup(eventEmitter, abortController.signal);
      const respondSpy = vi.fn().mockResolvedValue(undefined);
      eventEmitter.emit(
        AgentEventType.TOOL_WAITING_APPROVAL,
        createApprovalEvent({
          name: 'shell',
          callId: 'call-exact-shell',
          confirmationDetails: {
            type: 'exec',
            title: 'Confirm shell',
            command: "python -c 'print(1)'",
            rootCommand: 'python',
            hideAlwaysAllow: true,
            warnings: ['Exact one-off approval required'],
          } as AgentApprovalRequestEvent['confirmationDetails'],
          respond: respondSpy,
        }),
      );

      await vi.waitFor(() => {
        expect(respondSpy).toHaveBeenCalledWith(ToolConfirmationOutcome.Cancel);
      });
    });

    // 【補足】コンストラクタ第 7 引数の永続化ポリシー（PermissionPersistencePolicy）で
    // allowProjectPersistence: false の場合、「常に許可（プロジェクト）」は選択肢から外れ、
    // 「常に許可（ユーザー）」は残ることを検証する。外した選択肢が返ってきても Cancel になる。
    // 第 6 引数は権限要求の送信関数（PermissionRequester）の差し替え。
    it('hides project persistence for a standalone nested permission', async () => {
      requestPermissionSpy.mockResolvedValue({
        outcome: {
          outcome: 'selected',
          optionId: ToolConfirmationOutcome.ProceedAlwaysProject,
        },
      });
      tracker = new SubAgentTracker(
        mockContext,
        mockClient,
        'parent-call-123',
        'test-subagent',
        undefined,
        (params, signal) => requestPermissionSpy(params, signal),
        {
          allowProjectPersistence: false,
          allowUserPersistence: true,
        },
      );
      tracker.setup(eventEmitter, abortController.signal);
      const respondSpy = vi.fn().mockResolvedValue(undefined);

      eventEmitter.emit(
        AgentEventType.TOOL_WAITING_APPROVAL,
        createApprovalEvent({
          name: 'shell',
          callId: 'call-standalone-shell',
          confirmationDetails: {
            type: 'exec',
            title: 'Confirm shell',
            command: 'git status',
            rootCommand: 'git',
            permissionRules: ['Bash(git status)'],
          } as AgentApprovalRequestEvent['confirmationDetails'],
          respond: respondSpy,
        }),
      );

      await vi.waitFor(() => {
        expect(respondSpy).toHaveBeenCalledWith(ToolConfirmationOutcome.Cancel);
      });
      const request = requestPermissionSpy.mock.calls[0]?.[0] as {
        options: Array<{ optionId: string }>;
      };
      expect(request.options.map((option) => option.optionId)).not.toContain(
        ToolConfirmationOutcome.ProceedAlwaysProject,
      );
      expect(request.options.map((option) => option.optionId)).toContain(
        ToolConfirmationOutcome.ProceedAlwaysUser,
      );
      expect(respondSpy).not.toHaveBeenCalledWith(
        ToolConfirmationOutcome.ProceedAlwaysProject,
        expect.anything(),
      );
    });

    // 【補足】以下の一連のテストは onPermissionCancel コールバック（コンストラクタ第 5 引数）の検証。
    // ユーザーがネストした権限要求をキャンセルしたら、親ターンも止めるために呼ばれる。
    //   - 明示的なキャンセル: respond(Cancel) の「後」に onPermissionCancel
    //   - 要求の失敗: onPermissionCancel の「後」に respond(Cancel)（fail closed を先に通知）
    //   - 親の abort による終了: onPermissionCancel は呼ばない（ユーザーの明示的キャンセルではないため）
    // invocationCallOrder は呼び出しの通し番号で、呼ばれた順序の比較に使う。
    it('notifies when nested ask_user_question is cancelled', async () => {
      requestPermissionSpy.mockResolvedValue({
        outcome: { outcome: 'cancelled' },
      });
      const onPermissionCancel = vi.fn();
      tracker = new SubAgentTracker(
        mockContext,
        mockClient,
        'parent-call-123',
        'test-subagent',
        onPermissionCancel,
      );
      tracker.setup(eventEmitter, abortController.signal);

      const respondSpy = vi.fn().mockResolvedValue(undefined);
      const event = createApprovalEvent({
        name: ToolNames.ASK_USER_QUESTION,
        callId: 'call-ask',
        confirmationDetails: {
          type: 'ask_user_question',
          title: 'Question',
          questions: [{ question: 'Continue?', header: 'Question' }],
        } as AgentApprovalRequestEvent['confirmationDetails'],
        respond: respondSpy,
      });

      eventEmitter.emit(AgentEventType.TOOL_WAITING_APPROVAL, event);

      await vi.waitFor(() => {
        expect(respondSpy).toHaveBeenCalledWith(
          ToolConfirmationOutcome.Cancel,
          {
            answers: undefined,
          },
        );
      });
      expect(onPermissionCancel).toHaveBeenCalledOnce();
      expect(respondSpy.mock.invocationCallOrder[0]).toBeLessThan(
        onPermissionCancel.mock.invocationCallOrder[0],
      );
    });

    it('notifies when a non-question subagent tool is cancelled', async () => {
      requestPermissionSpy.mockResolvedValue({
        outcome: { outcome: 'cancelled' },
      });
      const onPermissionCancel = vi.fn();
      tracker = new SubAgentTracker(
        mockContext,
        mockClient,
        'parent-call-123',
        'test-subagent',
        onPermissionCancel,
      );
      tracker.setup(eventEmitter, abortController.signal);

      const respondSpy = vi.fn().mockResolvedValue(undefined);
      const event = createApprovalEvent({
        name: 'shell',
        callId: 'call-shell',
        confirmationDetails: createInfoConfirmation(),
        respond: respondSpy,
      });

      eventEmitter.emit(AgentEventType.TOOL_WAITING_APPROVAL, event);

      await vi.waitFor(() => {
        expect(respondSpy).toHaveBeenCalledWith(
          ToolConfirmationOutcome.Cancel,
          {
            answers: undefined,
          },
        );
      });
      expect(onPermissionCancel).toHaveBeenCalledOnce();
      expect(respondSpy.mock.invocationCallOrder[0]).toBeLessThan(
        onPermissionCancel.mock.invocationCallOrder[0],
      );
    });

    it('notifies when nested permission request fails', async () => {
      requestPermissionSpy.mockRejectedValue(new Error('Network error'));
      const onPermissionCancel = vi.fn();
      tracker = new SubAgentTracker(
        mockContext,
        mockClient,
        'parent-call-123',
        'test-subagent',
        onPermissionCancel,
      );
      tracker.setup(eventEmitter, abortController.signal);

      const respondSpy = vi.fn().mockResolvedValue(undefined);
      const event = createApprovalEvent({
        name: 'shell',
        callId: 'call-shell',
        confirmationDetails: createInfoConfirmation(),
        respond: respondSpy,
      });

      eventEmitter.emit(AgentEventType.TOOL_WAITING_APPROVAL, event);

      await vi.waitFor(() => {
        expect(respondSpy).toHaveBeenCalledWith(ToolConfirmationOutcome.Cancel);
      });
      expect(onPermissionCancel).toHaveBeenCalledOnce();
      expect(onPermissionCancel.mock.invocationCallOrder[0]).toBeLessThan(
        respondSpy.mock.invocationCallOrder[0],
      );
    });

    // 【補足】権限要求が永遠に解決しない Promise のまま親が abort した場合、
    // requestPermissionWithAbort が中断で失敗して respond(Cancel) は行うが、
    // abortSignal.aborted なので onPermissionCancel は呼ばれない。
    it('does not report parent abort as an explicit nested permission cancellation', async () => {
      requestPermissionSpy.mockReturnValue(new Promise<never>(() => {}));
      const onPermissionCancel = vi.fn();
      tracker = new SubAgentTracker(
        mockContext,
        mockClient,
        'parent-call-123',
        'test-subagent',
        onPermissionCancel,
      );
      tracker.setup(eventEmitter, abortController.signal);

      const respondSpy = vi.fn().mockResolvedValue(undefined);
      eventEmitter.emit(
        AgentEventType.TOOL_WAITING_APPROVAL,
        createApprovalEvent({
          name: 'shell',
          callId: 'call-shell',
          confirmationDetails: createInfoConfirmation(),
          respond: respondSpy,
        }),
      );

      await vi.waitFor(() => {
        expect(requestPermissionSpy).toHaveBeenCalledOnce();
      });
      abortController.abort();
      await vi.waitFor(() => {
        expect(respondSpy).toHaveBeenCalledWith(ToolConfirmationOutcome.Cancel);
      });

      expect(onPermissionCancel).not.toHaveBeenCalled();
    });

    // 【補足】要求失敗後の respond(Cancel) 自体も失敗（サブエージェント側が既に閉じている）しても、
    // onPermissionCancel は呼ばれ、例外は外に漏れない。
    it('notifies when nested permission failure cannot respond', async () => {
      requestPermissionSpy.mockRejectedValue(new Error('Network error'));
      const onPermissionCancel = vi.fn();
      tracker = new SubAgentTracker(
        mockContext,
        mockClient,
        'parent-call-123',
        'test-subagent',
        onPermissionCancel,
      );
      tracker.setup(eventEmitter, abortController.signal);

      const respondSpy = vi.fn().mockRejectedValue(new Error('Already closed'));
      const event = createApprovalEvent({
        name: 'shell',
        callId: 'call-shell',
        confirmationDetails: createInfoConfirmation(),
        respond: respondSpy,
      });

      eventEmitter.emit(AgentEventType.TOOL_WAITING_APPROVAL, event);

      await vi.waitFor(() => {
        expect(onPermissionCancel).toHaveBeenCalledOnce();
      });
      expect(respondSpy).toHaveBeenCalledWith(ToolConfirmationOutcome.Cancel);
    });

    // 【補足】ask_user_question（モデルがユーザーに質問するツール）では、ACP の権限応答に含まれる
    // answers（ユーザーの回答）をそのままサブエージェントへ渡す。
    it('should forward answers payload from ACP permission responses', async () => {
      requestPermissionSpy.mockResolvedValue({
        outcome: {
          outcome: 'selected',
          optionId: ToolConfirmationOutcome.ProceedOnce,
        },
        answers: {
          answer: 'yes',
        },
      });
      tracker.setup(eventEmitter, abortController.signal);

      const respondSpy = vi.fn().mockResolvedValue(undefined);
      const confirmationDetails = {
        type: 'ask_user_question',
        title: 'Question',
        questions: [
          {
            question: 'Continue?',
            header: 'Question',
            options: [],
            multiSelect: false,
          },
        ],
      } as unknown as AgentApprovalRequestEvent['confirmationDetails'];
      const event = createApprovalEvent({
        name: 'ask_user_question',
        callId: 'call-ask',
        confirmationDetails,
        respond: respondSpy,
      });

      eventEmitter.emit(AgentEventType.TOOL_WAITING_APPROVAL, event);

      await vi.waitFor(() => {
        expect(respondSpy).toHaveBeenCalledWith(
          ToolConfirmationOutcome.ProceedOnce,
          {
            answers: {
              answer: 'yes',
            },
          },
        );
      });
    });

    // 【補足】diff の path には絶対パスの filePath を優先し、無ければ fileName を使う（次のテスト）。
    it('should use filePath over fileName for diff content path', async () => {
      tracker.setup(eventEmitter, abortController.signal);

      const respondSpy = vi.fn().mockResolvedValue(undefined);
      const event = createApprovalEvent({
        name: 'edit_file',
        callId: 'call-path-test',
        description: 'Editing file',
        confirmationDetails: createEditConfirmation({
          fileName: 'test.ts',
          filePath: '/workspace/src/test.ts',
          originalContent: 'old content',
          newContent: 'new content',
        }),
        respond: respondSpy,
      });

      eventEmitter.emit(AgentEventType.TOOL_WAITING_APPROVAL, event);

      await vi.waitFor(() => {
        expect(requestPermissionSpy).toHaveBeenCalled();
      });

      expect(requestPermissionSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          toolCall: expect.objectContaining({
            content: [
              {
                type: 'diff',
                path: '/workspace/src/test.ts',
                oldText: 'old content',
                newText: 'new content',
              },
            ],
          }),
        }),
      );
    });

    it('should fall back to fileName when filePath is not available', async () => {
      tracker.setup(eventEmitter, abortController.signal);

      const respondSpy = vi.fn().mockResolvedValue(undefined);
      const event = createApprovalEvent({
        name: 'edit_file',
        callId: 'call-fallback-test',
        description: 'Editing file',
        confirmationDetails: {
          type: 'edit' as const,
          title: 'Edit file',
          fileName: 'fallback.ts',
          fileDiff: '',
          originalContent: 'old',
          newContent: 'new',
        } as Omit<ToolEditConfirmationDetails, 'onConfirm'>,
        respond: respondSpy,
      });

      eventEmitter.emit(AgentEventType.TOOL_WAITING_APPROVAL, event);

      await vi.waitFor(() => {
        expect(requestPermissionSpy).toHaveBeenCalled();
      });

      expect(requestPermissionSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          toolCall: expect.objectContaining({
            content: [
              {
                type: 'diff',
                path: 'fallback.ts',
                oldText: 'old',
                newText: 'new',
              },
            ],
          }),
        }),
      );
    });
  });

  // 【補足】権限要求に並ぶ選択肢の検証。edit タイプには「Allow All Edits」（ProceedAlways）が含まれる。
  describe('permission options', () => {
    it('should include "Allow All Edits" for edit type', async () => {
      tracker.setup(eventEmitter, abortController.signal);

      const event = createApprovalEvent({
        name: 'edit_file',
        callId: 'call-123',
        confirmationDetails: createEditConfirmation({
          fileName: '/test.ts',
          originalContent: '',
          newContent: 'new',
        }),
        respond: vi.fn(),
      });

      eventEmitter.emit(AgentEventType.TOOL_WAITING_APPROVAL, event);

      await vi.waitFor(() => {
        expect(requestPermissionSpy).toHaveBeenCalled();
      });

      const call = requestPermissionSpy.mock.calls[0][0];
      expect(call.options).toContainEqual(
        expect.objectContaining({
          optionId: ToolConfirmationOutcome.ProceedAlways,
          name: 'Allow All Edits',
        }),
      );
    });
  });

  // 【補足】STREAM_TEXT（サブエージェントのモデル出力）を agent_message_chunk、思考（thought）なら
  // agent_thought_chunk として転送することを検証する。USAGE_METADATA（トークン使用量）の転送も含む。
  describe('stream text handling', () => {
    // 【補足】ストリームテキストと使用量メタデータの送信が reject しても、ベストエフォートとして
    // 1 回試みるだけで例外が漏れないこと。`satisfies AgentUsageEvent` は型を広げずに型適合だけを
    // コンパイル時にチェックする TypeScript の構文。
    it.each([
      [
        'stream text',
        AgentEventType.STREAM_TEXT,
        () =>
          createStreamTextEvent({
            text: 'best-effort stream text',
          }),
      ],
      [
        'usage metadata',
        AgentEventType.USAGE_METADATA,
        () =>
          ({
            subagentId: 'test-subagent',
            round: 1,
            timestamp: Date.now(),
            usage: { promptTokenCount: 1 },
            durationMs: 5,
          }) satisfies AgentUsageEvent,
      ],
    ])('treats rejected %s updates as best-effort', async (_, type, event) => {
      sendUpdateSpy.mockRejectedValue(new Error('client unavailable'));
      tracker.setup(eventEmitter, abortController.signal);

      eventEmitter.emit(type, event());

      await vi.waitFor(() => {
        expect(sendUpdateSpy).toHaveBeenCalledOnce();
      });
      await Promise.resolve();
    });

    it('should emit agent_message_chunk on STREAM_TEXT event', async () => {
      tracker.setup(eventEmitter, abortController.signal);

      const event = createStreamTextEvent({
        text: 'Hello, this is a response from the model.',
      });

      eventEmitter.emit(AgentEventType.STREAM_TEXT, event);

      await vi.waitFor(() => {
        expect(sendUpdateSpy).toHaveBeenCalled();
      });

      expect(sendUpdateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: 'Hello, this is a response from the model.',
          },
          _meta: expect.objectContaining({
            parentToolCallId: 'parent-call-123',
            subagentType: 'test-subagent',
          }),
        }),
      );
    });

    it('should emit multiple chunks for multiple STREAM_TEXT events', async () => {
      tracker.setup(eventEmitter, abortController.signal);

      eventEmitter.emit(
        AgentEventType.STREAM_TEXT,
        createStreamTextEvent({ text: 'First chunk ' }),
      );
      eventEmitter.emit(
        AgentEventType.STREAM_TEXT,
        createStreamTextEvent({ text: 'Second chunk ' }),
      );
      eventEmitter.emit(
        AgentEventType.STREAM_TEXT,
        createStreamTextEvent({ text: 'Third chunk' }),
      );

      await vi.waitFor(() => {
        expect(sendUpdateSpy).toHaveBeenCalledTimes(3);
      });

      expect(sendUpdateSpy).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'First chunk ' },
        }),
      );
      expect(sendUpdateSpy).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Second chunk ' },
        }),
      );
      expect(sendUpdateSpy).toHaveBeenNthCalledWith(
        3,
        expect.objectContaining({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Third chunk' },
        }),
      );
    });

    it('should not emit when aborted', async () => {
      tracker.setup(eventEmitter, abortController.signal);
      abortController.abort();

      const event = createStreamTextEvent({
        text: 'This should not be emitted',
      });

      eventEmitter.emit(AgentEventType.STREAM_TEXT, event);

      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(sendUpdateSpy).not.toHaveBeenCalled();
    });

    it('should emit agent_thought_chunk when thought flag is true', async () => {
      tracker.setup(eventEmitter, abortController.signal);

      const event = createStreamTextEvent({
        text: 'Let me think about this...',
        thought: true,
      });

      eventEmitter.emit(AgentEventType.STREAM_TEXT, event);

      await vi.waitFor(() => {
        expect(sendUpdateSpy).toHaveBeenCalled();
      });

      expect(sendUpdateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionUpdate: 'agent_thought_chunk',
          content: {
            type: 'text',
            text: 'Let me think about this...',
          },
        }),
      );
    });

    it('should emit agent_message_chunk when thought flag is false', async () => {
      tracker.setup(eventEmitter, abortController.signal);

      const event = createStreamTextEvent({
        text: 'Here is the answer.',
        thought: false,
      });

      eventEmitter.emit(AgentEventType.STREAM_TEXT, event);

      await vi.waitFor(() => {
        expect(sendUpdateSpy).toHaveBeenCalled();
      });

      expect(sendUpdateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: 'Here is the answer.',
          },
        }),
      );
    });

    it('should emit agent_message_chunk when thought flag is undefined', async () => {
      tracker.setup(eventEmitter, abortController.signal);

      // Event without thought flag (undefined)
      // thought フラグの無い（undefined の）イベント → 既定で通常メッセージ扱い（`event.thought ?? false`）
      const event = createStreamTextEvent({
        text: 'Default behavior text.',
      });

      eventEmitter.emit(AgentEventType.STREAM_TEXT, event);

      await vi.waitFor(() => {
        expect(sendUpdateSpy).toHaveBeenCalled();
      });

      expect(sendUpdateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: 'Default behavior text.',
          },
        }),
      );
    });
  });
});
