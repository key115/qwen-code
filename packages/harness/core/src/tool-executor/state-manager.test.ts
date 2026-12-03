/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ToolCallStateManager（state-manager.ts）の単体テスト。
// ToolCallStateManager は、LLM が要求した 1 つ以上のツール呼び出し（tool call）の状態を管理するクラスで、
//   Validating（検証中）→ Scheduled（実行予定）→ Executing（実行中）→ Success / Error / Cancelled（終端状態）
// や AwaitingApproval（ユーザー承認待ち）への遷移を記録し、状態が変わるたびにスナップショットを
// ToolCallSnapshotPublisher 経由で通知する（UI の表示更新などに使われる）。
// 終端状態の呼び出しは finalizeCall() で「アクティブ」から「完了バッチ（completedBatch）」へ移される。
// 主な利用元: streaming/streaming-tool-executor.ts、codemode/scope.ts（どちらも new ToolCallStateManager(...)）。
// このテストでは、状態遷移・通知・並び順・経過時間計測などの契約が崩れていないことを確認する。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ToolCallStateManager } from './state-manager.js';
import {
  CoreToolCallStatus,
  ROOT_TOOL_CALL_SCOPE_ID,
  type ValidatingToolCall,
  type WaitingToolCall,
  type SuccessfulToolCall,
  type ErroredToolCall,
  type CancelledToolCall,
  type ExecutingToolCall,
  type ToolCallRequestInfo,
  type ToolCallResponseInfo,
} from './types.js';
import {
  ToolConfirmationOutcome,
  type AnyDeclarativeTool,
  type AnyToolInvocation,
  type FileDiff,
} from '../tools/tools.js';
import type { ToolCallSnapshotPublisher } from './tool-call-snapshot.js';

describe('ToolCallStateManager', () => {
  // 【補足】テスト全体で使う共通のツール呼び出し要求（LLM から届いた「test-tool を {foo:'bar'} で呼べ」という要求に相当）。
  const mockRequest: ToolCallRequestInfo = {
    callId: 'call-1',
    name: 'test-tool',
    args: { foo: 'bar' },
    prompt_id: 'prompt-1',
  };

  // 【補足】ツール定義とツール実行オブジェクト（invocation）の最小限のフェイク。
  // `as unknown as 型` は必要なプロパティだけを持つオブジェクトを型チェックを通して渡すための二段キャスト。
  const mockTool = {
    name: 'test-tool',
    displayName: 'Test Tool',
  } as AnyDeclarativeTool;

  const mockInvocation = {
    execute: vi.fn(),
    getDescription: vi.fn(),
  } as unknown as AnyToolInvocation;

  // 【補足】初期状態（Validating）のツール呼び出しを作るファクトリ。id を変えれば複数の呼び出しを作れる。
  const createValidatingCall = (
    id = 'call-1',
    planModeActive = false,
  ): ValidatingToolCall => ({
    status: CoreToolCallStatus.Validating,
    request: { ...mockRequest, callId: id },
    tool: mockTool,
    invocation: mockInvocation,
    startTime: Date.now(),
    planModeActive,
  });

  // 【補足】成功時のツール応答（ToolCallResponseInfo）のフェイクを作るファクトリ。
  const createMockResponse = (id: string): ToolCallResponseInfo => ({
    callId: id,
    responseParts: [],
    resultDisplay: 'Success',
    error: undefined,
    errorType: undefined,
  });

  let stateManager: ToolCallStateManager;
  let mockToolCallSnapshots: ToolCallSnapshotPublisher;
  let onUpdate: (calls: unknown[]) => void;

  // 【補足】各テストの前に新しい StateManager を作る。スナップショット公開のたびに onUpdate モックへ
  // toolCalls を渡すようにしており、「通知が何回・どんな内容で行われたか」を onUpdate で検証できる。
  beforeEach(() => {
    onUpdate = vi.fn();
    mockToolCallSnapshots = {
      publishToolCallSnapshot: vi.fn((snapshot) => {
        onUpdate(snapshot.toolCalls);
      }),
    };

    stateManager = new ToolCallStateManager(mockToolCallSnapshots);
  });

  // 【補足】終端状態になったときに呼ばれるコールバック（onTerminalCall）と、オブザーバーが例外を
  // 投げた場合の頑健性を検証する。
  describe('Observer Callback', () => {
    it('should trigger onTerminalCall when finalizing a call', () => {
      const onTerminalCall = vi.fn();
      const manager = new ToolCallStateManager(
        mockToolCallSnapshots,
        ROOT_TOOL_CALL_SCOPE_ID,
        onTerminalCall,
      );
      const call = createValidatingCall();
      manager.addActiveCall(call);
      manager.updateStatus(
        call.request.callId,
        CoreToolCallStatus.Success,
        createMockResponse(call.request.callId),
      );
      manager.finalizeCall(call.request.callId);

      expect(onTerminalCall).toHaveBeenCalledTimes(1);
      expect(onTerminalCall).toHaveBeenCalledWith(
        expect.objectContaining({
          status: CoreToolCallStatus.Success,
          request: expect.objectContaining({ callId: call.request.callId }),
        }),
      );
    });

    // 【補足】スナップショット公開側と終端コールバックの両方が例外を投げても、状態管理自体は壊れず
    // 呼び出しが正常に完了バッチへ移ることを確認する（監視側の不具合でツール実行が止まらないようにするため）。
    it('finalizes the call when terminal and snapshot observers throw', () => {
      const publisher = {
        publishToolCallSnapshot: vi.fn(() => {
          throw new Error('snapshot observer failed');
        }),
      };
      const manager = new ToolCallStateManager(
        publisher,
        ROOT_TOOL_CALL_SCOPE_ID,
        () => {
          throw new Error('terminal observer failed');
        },
      );
      const call = createValidatingCall();

      expect(() => manager.addActiveCall(call)).not.toThrow();
      expect(() =>
        manager.updateStatus(
          call.request.callId,
          CoreToolCallStatus.Success,
          createMockResponse(call.request.callId),
        ),
      ).not.toThrow();
      expect(() => manager.finalizeCall(call.request.callId)).not.toThrow();

      expect(manager.isActive).toBe(false);
      expect(manager.completedBatch).toHaveLength(1);
    });
  });

  // 【補足】生成直後はアクティブな呼び出しがなく、スナップショットも空であることを確認する。
  describe('Initialization', () => {
    it('should start with empty state', () => {
      expect(stateManager.isActive).toBe(false);
      expect(stateManager.activeCallCount).toBe(0);
      expect(stateManager.getSnapshot()).toEqual([]);
    });
  });

  // 【補足】getToolCall() がアクティブ中・完了済みのどちらからも呼び出しを検索でき、存在しない ID には undefined を返すことを確認する。
  describe('Lookup Operations', () => {
    it('should find tool calls in active calls', () => {
      const call = createValidatingCall('active-1');
      stateManager.addActiveCall(call);
      expect(stateManager.getToolCall('active-1')).toEqual(call);
    });

    it('should find tool calls in the completed batch', () => {
      const call = createValidatingCall('completed-1');
      stateManager.addActiveCall(call);
      stateManager.updateStatus(
        'completed-1',
        CoreToolCallStatus.Success,
        createMockResponse('completed-1'),
      );
      stateManager.finalizeCall('completed-1');
      expect(stateManager.getToolCall('completed-1')).toBeDefined();
    });

    it('should return undefined for non-existent callIds', () => {
      expect(stateManager.getToolCall('void')).toBeUndefined();
    });
  });

  // 【補足】アクティブな呼び出しの追加と、その際の通知を検証する。
  describe('addActiveCall', () => {
    it('should add a call to active calls and notify', () => {
      const call = createValidatingCall();
      stateManager.addActiveCall(call);

      expect(stateManager.activeCallCount).toBe(1);
      expect(stateManager.isActive).toBe(true);
      expect(onUpdate).toHaveBeenCalledWith([call]);
    });

    it('should support adding multiple calls', () => {
      stateManager.addActiveCall(createValidatingCall('1'));
      stateManager.addActiveCall(createValidatingCall('2'));

      expect(stateManager.activeCallCount).toBe(2);
    });

    // 【補足】後から追加した呼び出しが先に完了しても、スナップショット上は「投入順」が保たれることを確認する。
    // UI 上でツール呼び出しの表示順が入れ替わらないようにするため。
    it('keeps submission order when a later call is finalized first', () => {
      stateManager.addActiveCall(createValidatingCall('slow-first'));
      stateManager.addActiveCall(createValidatingCall('fast-second'));

      stateManager.updateStatus(
        'fast-second',
        CoreToolCallStatus.Success,
        createMockResponse('fast-second'),
      );
      stateManager.finalizeCall('fast-second');

      expect(
        stateManager.getSnapshot().map((call) => call.request.callId),
      ).toEqual(['slow-first', 'fast-second']);
    });
  });

  // 【補足】ツール呼び出しの状態遷移（updateStatus）の各パターンを検証する。
  describe('Status Transitions', () => {
    it('should transition validating to scheduled', () => {
      const call = createValidatingCall('call-1', false);
      stateManager.addActiveCall(call);

      stateManager.updateStatus(
        call.request.callId,
        CoreToolCallStatus.Scheduled,
      );

      const snapshot = stateManager.getSnapshot();
      expect(snapshot[0].status).toBe(CoreToolCallStatus.Scheduled);
      expect(snapshot[0].request.callId).toBe(call.request.callId);
      expect(snapshot[0].planModeActive).toBe(false);
    });

    it('should transition scheduled to executing', () => {
      const call = createValidatingCall();
      stateManager.addActiveCall(call);
      stateManager.updateStatus(
        call.request.callId,
        CoreToolCallStatus.Scheduled,
      );

      stateManager.updateStatus(
        call.request.callId,
        CoreToolCallStatus.Executing,
      );

      expect(stateManager.firstActiveCall?.status).toBe(
        CoreToolCallStatus.Executing,
      );
    });

    // 【補足】Success に遷移したときと finalizeCall で完了バッチへ移ったときに、それぞれ 1 回ずつ通知されること、
    // 完了後の呼び出しに応答・所要時間（durationMs）が記録されることを確認する。
    it('should transition to success and move to completed batch', () => {
      const call = createValidatingCall('call-1', false);
      stateManager.addActiveCall(call);

      const response: ToolCallResponseInfo = {
        callId: call.request.callId,
        responseParts: [],
        resultDisplay: 'Success',
        error: undefined,
        errorType: undefined,
      };

      vi.mocked(onUpdate).mockClear();
      stateManager.updateStatus(
        call.request.callId,
        CoreToolCallStatus.Success,
        response,
      );
      expect(onUpdate).toHaveBeenCalledTimes(1);

      vi.mocked(onUpdate).mockClear();
      stateManager.finalizeCall(call.request.callId);
      expect(onUpdate).toHaveBeenCalledTimes(1);

      expect(stateManager.isActive).toBe(false);
      expect(stateManager.completedBatch).toHaveLength(1);
      const completed = stateManager.completedBatch[0] as SuccessfulToolCall;
      expect(completed.status).toBe(CoreToolCallStatus.Success);
      expect(completed.response).toEqual(response);
      expect(completed.durationMs).toBeDefined();
      expect(completed.planModeActive).toBe(false);
    });

    it('should transition to error and move to completed batch', () => {
      const call = createValidatingCall();
      stateManager.addActiveCall(call);

      const response: ToolCallResponseInfo = {
        callId: call.request.callId,
        responseParts: [],
        resultDisplay: 'Error',
        error: new Error('Failed'),
        errorType: undefined,
      };

      stateManager.updateStatus(
        call.request.callId,
        CoreToolCallStatus.Error,
        response,
      );
      stateManager.finalizeCall(call.request.callId);

      expect(stateManager.isActive).toBe(false);
      expect(stateManager.completedBatch).toHaveLength(1);
      const completed = stateManager.completedBatch[0] as ErroredToolCall;
      expect(completed.status).toBe(CoreToolCallStatus.Error);
      expect(completed.response).toEqual(response);
    });

    // 【補足】ユーザー承認待ち（AwaitingApproval）に遷移したとき、確認ダイアログ用の詳細（confirmationDetails）が保持されることを確認する。
    it('should transition to awaiting_approval with details', () => {
      const call = createValidatingCall();
      stateManager.addActiveCall(call);

      const details = {
        type: 'info' as const,
        title: 'Confirm',
        prompt: 'Proceed?',
      };

      stateManager.updateStatus(
        call.request.callId,
        CoreToolCallStatus.AwaitingApproval,
        { correlationId: 'corr-1', confirmationDetails: details },
      );

      const active = stateManager.firstActiveCall as WaitingToolCall;
      expect(active.status).toBe(CoreToolCallStatus.AwaitingApproval);
      expect(active.confirmationDetails).toEqual(details);
    });

    // 【補足】イベント駆動形式（correlationId 付き）でも承認待ち情報が保持されることを確認する。
    // correlationId は承認要求と後から届くユーザーの回答を突き合わせるための ID。
    it('should transition to awaiting_approval with event-driven format', () => {
      const call = createValidatingCall();
      stateManager.addActiveCall(call);

      const details = {
        type: 'info' as const,
        title: 'Confirm',
        prompt: 'Proceed?',
      };
      const eventDrivenData = {
        correlationId: 'corr-123',
        confirmationDetails: details,
      };

      stateManager.updateStatus(
        call.request.callId,
        CoreToolCallStatus.AwaitingApproval,
        eventDrivenData,
      );

      const active = stateManager.firstActiveCall as WaitingToolCall;
      expect(active.status).toBe(CoreToolCallStatus.AwaitingApproval);
      expect(active.correlationId).toBe('corr-123');
      expect(active.confirmationDetails).toEqual(details);
    });

    // 【補足】ファイル編集ツールの承認待ち中にユーザーが拒否（キャンセル）した場合でも、
    // 提示していた差分（fileDiff）を結果に残し、追加・削除行数の統計（diffStat）を算出することを確認する。
    // 「何が提案され却下されたか」を後から記録・表示できるようにするため。
    it('should preserve diff and derive stats when cancelling an edit tool call', () => {
      const call = createValidatingCall();
      stateManager.addActiveCall(call);

      const details = {
        type: 'edit' as const,
        title: 'Edit',
        fileName: 'test.txt',
        filePath: '/path/to/test.txt',
        fileDiff: '@@ -1,1 +1,1 @@\n-old line\n+new line',
        originalContent: 'old line',
        newContent: 'new line',
      };

      stateManager.updateStatus(
        call.request.callId,
        CoreToolCallStatus.AwaitingApproval,
        { correlationId: 'corr-edit', confirmationDetails: details },
      );
      stateManager.updateStatus(
        call.request.callId,
        CoreToolCallStatus.Cancelled,
        'User said no',
      );
      stateManager.finalizeCall(call.request.callId);

      const completed = stateManager.completedBatch[0] as CancelledToolCall;
      expect(completed.status).toBe(CoreToolCallStatus.Cancelled);
      const result = completed.response.toolUseResult as FileDiff;
      expect(result.fileDiff).toBe(details.fileDiff);
      expect(result.diffStat).toEqual(
        expect.objectContaining({
          model_added_lines: 1,
          model_removed_lines: 1,
        }),
      );
    });

    // 【補足】引数検証の段階で、まだ invocation が作られていない呼び出しをキャンセル（Esc 押下など）しても
    // 例外にならず、標準的な「ユーザーがキャンセルした」結果が作られることを確認する。
    it('should cancel a validating call that has no invocation yet', () => {
      const call: ValidatingToolCall = {
        status: CoreToolCallStatus.Validating,
        request: { ...mockRequest, callId: 'call-no-inv' },
        tool: mockTool,
        invocation: undefined as unknown as AnyToolInvocation,
        startTime: Date.now(),
        planModeActive: false,
      };
      stateManager.addActiveCall(call);

      // Should not throw even though invocation is undefined
      // invocation が undefined でも例外を投げないこと
      stateManager.updateStatus(
        call.request.callId,
        CoreToolCallStatus.Cancelled,
        'User pressed Esc',
      );
      stateManager.finalizeCall(call.request.callId);

      expect(stateManager.completedBatch).toHaveLength(1);
      const completed = stateManager.completedBatch[0] as CancelledToolCall;
      expect(completed.status).toBe(CoreToolCallStatus.Cancelled);
      expect(completed.tool).toBe(mockTool);
      expect(completed.invocation).toBeUndefined();
      expect(completed.response.toolUseResult).toEqual({
        kind: 'tool-status',
        status: 'cancelled',
        summary: 'User cancelled.',
      });
    });

    // 【補足】存在しない ID や既に終端状態の呼び出しに対する状態更新は無視され、通知も発生しないことを確認する。
    it('should ignore status updates for non-existent callIds', () => {
      stateManager.updateStatus('unknown', CoreToolCallStatus.Scheduled);
      expect(onUpdate).not.toHaveBeenCalled();
    });

    it('should ignore status updates for terminal calls', () => {
      const call = createValidatingCall();
      stateManager.addActiveCall(call);
      stateManager.updateStatus(
        call.request.callId,
        CoreToolCallStatus.Success,
        createMockResponse(call.request.callId),
      );
      stateManager.finalizeCall(call.request.callId);

      vi.mocked(onUpdate).mockClear();
      stateManager.updateStatus(
        call.request.callId,
        CoreToolCallStatus.Scheduled,
      );
      expect(onUpdate).not.toHaveBeenCalled();
    });

    // 【補足】finalizeCall は終端状態の呼び出しにしか効かない（実行中のものは完了バッチに移らない）ことを確認する。
    it('should only finalize terminal calls', () => {
      const call = createValidatingCall();
      stateManager.addActiveCall(call);

      stateManager.updateStatus(
        call.request.callId,
        CoreToolCallStatus.Executing,
      );
      stateManager.finalizeCall(call.request.callId);

      expect(stateManager.isActive).toBe(true);
      expect(stateManager.completedBatch).toHaveLength(0);

      stateManager.updateStatus(
        call.request.callId,
        CoreToolCallStatus.Success,
        createMockResponse(call.request.callId),
      );
      stateManager.finalizeCall(call.request.callId);

      expect(stateManager.isActive).toBe(false);
      expect(stateManager.completedBatch).toHaveLength(1);
    });

    // 【補足】Executing 中の追加更新（liveOutput: 逐次出力、pid: 実行プロセス ID）は上書きではなく
    // マージされ、実行開始時刻（executionStartedAt）も維持されることを確認する。シェル実行中の UI 表示に使われる情報。
    it('should merge liveOutput and pid during executing updates', () => {
      const call = createValidatingCall();
      stateManager.addActiveCall(call);

      // Start executing
      // 実行を開始する
      stateManager.updateStatus(
        call.request.callId,
        CoreToolCallStatus.Executing,
      );
      let active = stateManager.firstActiveCall as ExecutingToolCall;
      expect(active.status).toBe(CoreToolCallStatus.Executing);
      expect(active.liveOutput).toBeUndefined();
      expect(active.executionStartedAt).toEqual(expect.any(Number));
      const executionStartedAt = active.executionStartedAt;

      // Update with live output
      // 逐次出力（live output）で更新する
      stateManager.updateStatus(
        call.request.callId,
        CoreToolCallStatus.Executing,
        {
          liveOutput: 'chunk 1',
        },
      );
      active = stateManager.firstActiveCall as ExecutingToolCall;
      expect(active.liveOutput).toBe('chunk 1');
      expect(active.executionStartedAt).toBe(executionStartedAt);

      // Update with pid (should preserve liveOutput)
      // pid で更新する（liveOutput は保持されるはず）
      stateManager.updateStatus(
        call.request.callId,
        CoreToolCallStatus.Executing,
        {
          pid: 1234,
        },
      );
      active = stateManager.firstActiveCall as ExecutingToolCall;
      expect(active.liveOutput).toBe('chunk 1');
      expect(active.pid).toBe(1234);
      expect(active.executionStartedAt).toBe(executionStartedAt);

      // Update live output again (should preserve pid)
      // 再び逐次出力を更新する（pid は保持されるはず）
      stateManager.updateStatus(
        call.request.callId,
        CoreToolCallStatus.Executing,
        {
          liveOutput: 'chunk 2',
        },
      );
      active = stateManager.firstActiveCall as ExecutingToolCall;
      expect(active.liveOutput).toBe('chunk 2');
      expect(active.pid).toBe(1234);
    });

    // 【補足】進捗メッセージと進捗率（%）が Executing 中の更新で書き換わることを確認する。
    it('should update progressMessage and progressPercent during executing updates', () => {
      const call = createValidatingCall();
      stateManager.addActiveCall(call);

      // Update with progress
      // 進捗情報で更新する
      stateManager.updateStatus(
        call.request.callId,
        CoreToolCallStatus.Executing,
        {
          progressMessage: 'Starting...',
          progressPercent: 10,
        },
      );
      let active = stateManager.firstActiveCall as ExecutingToolCall;
      expect(active.progressMessage).toBe('Starting...');
      expect(active.progressPercent).toBe(10);

      // Update progress further
      // さらに進捗を更新する
      stateManager.updateStatus(
        call.request.callId,
        CoreToolCallStatus.Executing,
        {
          progressMessage: 'Halfway!',
          progressPercent: 50,
        },
      );
      active = stateManager.firstActiveCall as ExecutingToolCall;
      expect(active.progressMessage).toBe('Halfway!');
      expect(active.progressPercent).toBe(50);
    });
  });

  // 【補足】updateArgs() による引数・invocation の差し替え（実行前に引数が修正されるケース）を検証する。
  describe('Argument Updates', () => {
    it('should update args and invocation', () => {
      const call = createValidatingCall();
      stateManager.addActiveCall(call);

      const newArgs = { foo: 'updated' };
      const newInvocation = { ...mockInvocation } as AnyToolInvocation;

      stateManager.updateArgs(call.request.callId, newArgs, newInvocation);

      const active = stateManager.firstActiveCall;
      if (active && 'invocation' in active) {
        expect(active.invocation).toEqual(newInvocation);
      } else {
        throw new Error('Active call should have invocation');
      }
    });

    // 【補足】既にエラーで完了した呼び出しの引数は変更されないことを確認する。
    it('should ignore arg updates for errored calls', () => {
      const call = createValidatingCall();
      stateManager.addActiveCall(call);
      stateManager.updateStatus(
        call.request.callId,
        CoreToolCallStatus.Error,
        createMockResponse(call.request.callId),
      );
      stateManager.finalizeCall(call.request.callId);

      stateManager.updateArgs(
        call.request.callId,
        { foo: 'new' },
        mockInvocation,
      );

      const completed = stateManager.completedBatch[0];
      expect(completed.request.args).toEqual(mockRequest.args);
    });
  });

  // 【補足】ユーザーの承認結果（例: ProceedSession =「このセッション中は常に許可」）が記録され通知されることを確認する。
  describe('Outcome Tracking', () => {
    it('should set outcome and notify', () => {
      const call = createValidatingCall();
      stateManager.addActiveCall(call);

      stateManager.setOutcome(
        call.request.callId,
        ToolConfirmationOutcome.ProceedSession,
      );

      const active = stateManager.firstActiveCall;
      expect(active?.outcome).toBe(ToolConfirmationOutcome.ProceedSession);
      expect(onUpdate).toHaveBeenCalled();
    });
  });

  // 【補足】複数の呼び出しをまとめて扱う操作（削除・クリア・完了バッチの取得）を検証する。
  describe('Batch Operations', () => {
    // 【補足】removeCalls() は指定 ID の呼び出しを（完了済み・アクティブを問わず）単に取り除くだけで、
    // キャンセル等の終端状態を新たに作らないこと、通知は 1 回にまとめられることを確認する。
    it('removes only retired call ids without creating terminal states', () => {
      const completed = createValidatingCall('completed-retired');
      stateManager.addActiveCall(completed);
      stateManager.updateStatus(
        completed.request.callId,
        CoreToolCallStatus.Success,
        createMockResponse(completed.request.callId),
      );
      stateManager.finalizeCall(completed.request.callId);
      stateManager.addActiveCall(createValidatingCall('active-retired'));
      stateManager.addActiveCall(createValidatingCall('active-kept'));
      vi.mocked(onUpdate).mockClear();

      stateManager.removeCalls(
        new Set(['completed-retired', 'active-retired']),
      );

      expect(onUpdate).toHaveBeenCalledTimes(1);
      expect(stateManager.completedBatch).toEqual([]);
      expect(
        stateManager.getSnapshot().map((call) => call.request.callId),
      ).toEqual(['active-kept']);
    });

    it('should clear batch and notify', () => {
      const call = createValidatingCall();
      stateManager.addActiveCall(call);
      stateManager.updateStatus(
        call.request.callId,
        CoreToolCallStatus.Success,
        createMockResponse(call.request.callId),
      );
      stateManager.finalizeCall(call.request.callId);

      stateManager.clearBatch();

      expect(stateManager.completedBatch).toHaveLength(0);
      expect(onUpdate).toHaveBeenCalledWith([]);
    });

    // 【補足】completedBatch は内部配列のコピーを返す（防御的コピー）ため、呼び出し側が変更しても内部状態は変わらないことを確認する。
    // Java でいう Collections.unmodifiableList や new ArrayList<>(list) を返すのと同じ意図。
    it('should return a copy of the completed batch (defensive)', () => {
      const call = createValidatingCall();
      stateManager.addActiveCall(call);
      stateManager.updateStatus(
        call.request.callId,
        CoreToolCallStatus.Success,
        createMockResponse(call.request.callId),
      );
      stateManager.finalizeCall(call.request.callId);

      const batch = stateManager.completedBatch;
      expect(batch).toHaveLength(1);

      // Mutate the returned array
      // 返された配列を変更する
      batch.pop();
      expect(batch).toHaveLength(0);

      // Verify internal state is unchanged
      // 内部状態が変わっていないことを確認する
      expect(stateManager.completedBatch).toHaveLength(1);
    });
  });

  // 【補足】スナップショットが「完了済み → アクティブ」の順に並ぶことを検証する。
  describe('Snapshot and Ordering', () => {
    it('should return snapshot in order: completed, active', () => {
      // 1. Completed
      // 1. 完了済みの呼び出し
      const call1 = createValidatingCall('1');
      stateManager.addActiveCall(call1);
      stateManager.updateStatus(
        '1',
        CoreToolCallStatus.Success,
        createMockResponse('1'),
      );
      stateManager.finalizeCall('1');

      // 2. Active
      // 2. アクティブな呼び出し
      const call2 = createValidatingCall('2');
      stateManager.addActiveCall(call2);

      const snapshot = stateManager.getSnapshot();
      expect(snapshot).toHaveLength(2);
      expect(snapshot[0].request.callId).toBe('1');
      expect(snapshot[1].request.callId).toBe('2');
    });
  });

  // 【補足】進捗フィールド（progress / progressTotal 等）が、他のフィールドだけを更新したときにも失われないことを検証する。
  // MCP ツールの進捗通知などで、出力と進捗が別々のイベントとして届くため。
  describe('progress field preservation', () => {
    it('should preserve progress and progressTotal in toExecuting', () => {
      const call = createValidatingCall('progress-1');
      stateManager.addActiveCall(call);

      stateManager.updateStatus(
        call.request.callId,
        CoreToolCallStatus.Executing,
        {
          progress: 5,
          progressTotal: 10,
          progressMessage: 'Working',
          progressPercent: 50,
        },
      );

      const active = stateManager.firstActiveCall as ExecutingToolCall;
      expect(active.status).toBe(CoreToolCallStatus.Executing);
      expect(active.progress).toBe(5);
      expect(active.progressTotal).toBe(10);
      expect(active.progressMessage).toBe('Working');
      expect(active.progressPercent).toBe(50);
    });

    it('should preserve progress fields after a liveOutput update', () => {
      const call = createValidatingCall('progress-2');
      stateManager.addActiveCall(call);

      stateManager.updateStatus(
        call.request.callId,
        CoreToolCallStatus.Executing,
        {
          progress: 5,
          progressTotal: 10,
          progressMessage: 'Working',
          progressPercent: 50,
        },
      );

      stateManager.updateStatus(
        call.request.callId,
        CoreToolCallStatus.Executing,
        {
          liveOutput: 'some output',
        },
      );

      const active = stateManager.firstActiveCall as ExecutingToolCall;
      expect(active.status).toBe(CoreToolCallStatus.Executing);
      expect(active.liveOutput).toBe('some output');
      expect(active.progress).toBe(5);
      expect(active.progressTotal).toBe(10);
      expect(active.progressMessage).toBe('Working');
      expect(active.progressPercent).toBe(50);
    });
  });

  // Regression: the terminal-state constructors used to read `startTime` only
  // to compute `durationMs` and never put `startTime`/`endTime` on the returned
  // call, so `tool_invoked.start_time_ms` / `end_time_ms` were always empty.
  //
  // 日本語
  // 回帰テスト: 以前は終端状態を作るコンストラクタが `startTime` を `durationMs` の計算にだけ使い、
  // 返す呼び出しオブジェクトに `startTime`/`endTime` を載せていなかったため、
  // テレメトリの `tool_invoked.start_time_ms` / `end_time_ms` が常に空になっていた。
  describe('terminal timing fields', () => {
    // `updateStatus` is overloaded per status, so each row drives its own call.
    // `updateStatus` はステータスごとにオーバーロードされている（引数の型が異なる）ため、各行で個別に呼び出しを行う。
    // 【補足】Success / Error / Cancelled の 3 つの終端遷移を同じテストで回すためのテーブル（パラメータ化テスト用データ）。
    const terminalTransitions: Array<{
      label: string;
      transition: (callId: string) => void;
    }> = [
      {
        label: 'successful',
        transition: (callId) =>
          stateManager.updateStatus(
            callId,
            CoreToolCallStatus.Success,
            createMockResponse(callId),
          ),
      },
      {
        label: 'errored',
        transition: (callId) =>
          stateManager.updateStatus(callId, CoreToolCallStatus.Error, {
            ...createMockResponse(callId),
            error: new Error('Failed'),
          }),
      },
      {
        label: 'cancelled',
        transition: (callId) =>
          stateManager.updateStatus(
            callId,
            CoreToolCallStatus.Cancelled,
            'user cancelled',
          ),
      },
    ];

    // 【補足】壁時計（Date.now）が途中で大きく進んだり戻ったり（NTP 補正・タイムゾーン変更など）しても、
    // 所要時間 durationMs は単調増加時計（performance.now）の差分で計算されることを確認する。
    // ここでは performance.now を 0 → 150 と進め、Date.now は ±数時間ジャンプさせているが、durationMs は 150 になるべき。
    // 一方 startTime / endTime は壁時計の値（ログやテレメトリ表示用）がそのまま記録される。
    // describe.each / it.each は JUnit の @ParameterizedTest に相当する。
    describe.each([6.5 * 3600_000, -8 * 3600_000])('wall-clock jump %s ms', (jump) => {
      it.each(terminalTransitions)('keeps monotonic elapsed time for $label', ({ transition }) => {
        const wall = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
        const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
        try {
          const call = createValidatingCall();
          stateManager.addActiveCall(call);
          clock.mockReturnValue(25);
          stateManager.updateStatus(call.request.callId, CoreToolCallStatus.Scheduled);
          wall.mockReturnValue(1_800_000_000_000 + jump);
          clock.mockReturnValue(150);
          transition(call.request.callId);
          stateManager.finalizeCall(call.request.callId);
          expect(stateManager.completedBatch[0]).toMatchObject({
            startTime: 1_800_000_000_000,
            endTime: 1_800_000_000_000 + jump,
            durationMs: 150,
          });
        } finally {
          wall.mockRestore();
          clock.mockRestore();
        }
      });
    });

    // 【補足】実時間で動かした場合にも、終端状態の呼び出しに startTime / endTime / durationMs が載ることを確認する。
    it.each(terminalTransitions)(
      'should carry startTime/endTime into a $label call',
      ({ transition }) => {
        const call = createValidatingCall();
        stateManager.addActiveCall(call);

        transition(call.request.callId);
        stateManager.finalizeCall(call.request.callId);

        const completed = stateManager.completedBatch[0] as
          | SuccessfulToolCall
          | ErroredToolCall
          | CancelledToolCall;
        expect(completed.startTime).toBe(call.startTime);
        expect(completed.endTime).toBeGreaterThanOrEqual(call.startTime!);
        expect(completed.durationMs).toBeGreaterThanOrEqual(0);
      },
    );
  });
});
