/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { makeFakeConfig } from '@qwen-code/qwen-code-core/test-utils/config.js';
import { MockTool } from '@qwen-code/qwen-code-core/test-utils/mock-tool.js';
import { ExecTool } from '@qwen-code/qwen-code-core/tools/exec.js';
import { ToolRegistry } from '@qwen-code/qwen-code-core/tools/tool-registry.js';
import {
  Kind,
  ToolConfirmationOutcome,
} from '@qwen-code/qwen-code-core/tools/tools.js';
import type { ModToolCall } from '@qwen-code/qwen-code-core/mods/tool-events.js';
import {
  InteractiveModToolScheduler,
  type InteractiveToolCall,
  type InteractiveCompletedToolCall,
} from './interactive-mod-tool-scheduler.js';
// 【補足】このファイルの役割: InteractiveModToolScheduler（./interactive-mod-tool-scheduler.ts）を、偽物ではなく
// 本物の CoreToolScheduler・ToolRegistry・承認フローと組み合わせて動かす統合寄りのテスト（.native.test.ts）。
// 隣の interactive-mod-tool-scheduler.test.ts は CoreToolScheduler をモックして順序制御を細かく見るのに対し、
// こちらは「承認（approval）」「引数検証」「Code Mode のネストしたツール呼び出し」という、本物の
// スケジューラが持つ振る舞いが Mod 経由でも壊れないことを確かめる。
// モックするのは Mod セッションの取得（getInteractiveModSession）だけで、Mod のミドルウェアはテスト内で定義する。
const mocks = vi.hoisted(() => ({ session: vi.fn() }));
vi.mock('./interactive-mod-session.js', () => ({
  getInteractiveModSession: mocks.session,
}));
afterEach(() => vi.restoreAllMocks());

// 【補足】makeFakeConfig は core のテスト用ユーティリティで、最小限の本物の Config を作る。
// ApprovalMode.DEFAULT は「危険なツールは毎回ユーザーに承認を求める」通常モード。
describe('interactive Mod adapter with the real native scheduler', () => {
  // 【補足】Mod が next() を 2 回呼ぶと、実試行ごとに新しく承認を求めること（1 回目の承認を 2 回目に流用しない）。
  // さらに、1 回目の承認ダイアログの onConfirm を後から（「プロジェクトで常に許可」で）呼んでも、
  // それは古い試行のものなので無視され、2 回目の実行は始まらないことを確認する。
  // これが無いと、Mod が 1 回の承認で任意回数ツールを実行できてしまう（権限のすり抜け）。
  it('requires a fresh approval for every next and rejects an earlier attempt callback', async () => {
    const config = makeFakeConfig({
      approvalMode: ApprovalMode.DEFAULT,
      interactive: true,
      chatRecording: false,
    });
    const registry = new ToolRegistry(config);
    vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
    const execute = vi.fn(async () => ({
      llmContent: 'approved',
      returnDisplay: 'approved',
    }));
    registry.registerTool(
      new MockTool({
        name: 'repeat_approval',
        kind: Kind.Other,
        params: { type: 'object' },
        getDefaultPermission: async () => 'ask',
        getConfirmationDetails: async () => ({
          type: 'info',
          title: 'Approve current attempt',
          prompt: 'Continue?',
          onConfirm: async () => {},
        }),
        execute,
      }),
    );
    // 【補足】同じ入力で next() を 2 回呼び、1 回目の結果を返す Mod のミドルウェア。
    const middleware: ModToolCall = async (input, next, signal) => {
      const first = await next(
        input,
        signal,
        async (_input, verdict) => verdict,
      );
      await next(input, signal, async (_input, verdict) => verdict);
      return first;
    };
    const controller = new AbortController();
    mocks.session.mockReturnValue({
      ready: Promise.resolve(),
      toolCall: () => middleware,
      captureToolSignal: () => controller.signal,
    });
    let current: InteractiveToolCall[] = [];
    const complete = vi.fn(
      async (_calls: InteractiveCompletedToolCall[]) => {},
    );
    const scheduler = new InteractiveModToolScheduler({
      config,
      getPreferredEditor: () => undefined,
      onEditorClose: () => {},
      onToolCallsUpdate: (calls) => {
        current = calls;
      },
      onAllToolCallsComplete: complete,
    });
    const run = scheduler.schedule(
      {
        callId: 'same-model-id',
        prompt_id: 'turn',
        name: 'repeat_approval',
        args: {},
        isClientInitiated: false,
      },
      controller.signal,
    );
    // 【補足】最新の表示一覧から「承認待ち」の呼び出しを探す。承認ダイアログの確定は
    // confirmationDetails.onConfirm(結果) を呼ぶことで、UI でユーザーがボタンを押したのと同じになる。
    const waiting = () =>
      current.find((call) => call.status === 'awaiting_approval');
    try {
      await vi.waitFor(() => expect(waiting()).toBeDefined());
      const first = waiting();
      if (first?.status !== 'awaiting_approval')
        throw new Error('missing first approval');
      expect(execute).not.toHaveBeenCalled();
      await first.confirmationDetails.onConfirm(
        ToolConfirmationOutcome.ProceedOnce,
      );
      await vi.waitFor(() => expect(waiting()).toBeDefined());
      const second = waiting();
      if (second?.status !== 'awaiting_approval')
        throw new Error('missing second approval');
      expect(second.confirmationDetails).not.toBe(first.confirmationDetails);
      expect(execute).toHaveBeenCalledOnce();
      await first.confirmationDetails.onConfirm(
        ToolConfirmationOutcome.ProceedAlwaysProject,
      );
      expect(execute).toHaveBeenCalledOnce();
      expect(waiting()).toBe(second);
      await second.confirmationDetails.onConfirm(
        ToolConfirmationOutcome.ProceedOnce,
      );
      await run;
      expect(execute).toHaveBeenCalledTimes(2);
      expect(complete).toHaveBeenCalledOnce();
    } finally {
      controller.abort();
      await run;
    }
  });

  it.each([false, true])(
    // 【補足】必須引数 required が無い不正な呼び出しを 3 回行ったときの検証エラーの扱いを、Mods あり/なしで比較する。
    // - どちらもツールは実行されず、毎回 status: 'error'、executionStatus: 'not_started' になる
    // - Mods なし: 本物のスケジューラは同じ不正呼び出しの繰り返しを検出し、3 回目に「RETRY LOOP DETECTED」という
    //   診断をエラーに含める（モデルが同じ間違いを繰り返すのを止めるため）
    // - Mods あり: 3 回の実試行は 1 つの論理呼び出しの中の試行なので、その診断は付かない
    //   （実試行ごとに使い捨てのスケジューラを使うため、繰り返し検出の範囲外）
    // Mods ありの場合は観察コールバック（onNativeAttempt）で、なしの場合は完了通知で 3 件を集める。
    'rejects each invalid attempt with the documented validation diagnostic scope (Mods=%s)',
    async (mods) => {
      const config = makeFakeConfig({
        approvalMode: ApprovalMode.DEFAULT,
        interactive: true,
        chatRecording: false,
      });
      const registry = new ToolRegistry(config);
      vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
      const execute = vi.fn(async () => ({
        llmContent: 'unexpected',
        returnDisplay: 'unexpected',
      }));
      registry.registerTool(
        new MockTool({
          name: 'validation_probe',
          params: {
            type: 'object',
            properties: { required: { type: 'string' } },
            required: ['required'],
          },
          execute,
        }),
      );
      const middleware: ModToolCall = async (input, next, signal) => {
        let result = await next(
          input,
          signal,
          async (_input, verdict) => verdict,
        );
        for (let attempt = 1; attempt < 3; attempt++)
          result = await next(
            input,
            signal,
            async (_input, verdict) => verdict,
          );
        return result;
      };
      const generation = new AbortController();
      mocks.session.mockReturnValue(
        mods
          ? {
              ready: Promise.resolve(),
              toolCall: () => middleware,
              captureToolSignal: () => generation.signal,
            }
          : undefined,
      );
      const native: InteractiveCompletedToolCall[] = [];
      const complete = vi.fn(
        async (_calls: InteractiveCompletedToolCall[]) => {},
      );
      const scheduler = new InteractiveModToolScheduler({
        config,
        getPreferredEditor: () => undefined,
        onEditorClose: () => {},
        onAllToolCallsComplete: complete,
        onNativeAttempt: async (call) => {
          native.push(call);
        },
      });
      const request = {
        callId: 'invalid',
        name: 'validation_probe',
        args: {},
        isClientInitiated: false,
        prompt_id: 'validation-turn',
      };
      if (mods) await scheduler.schedule(request, generation.signal);
      else
        for (let attempt = 0; attempt < 3; attempt++) {
          await scheduler.schedule(
            { ...request, callId: `invalid-${attempt}` },
            generation.signal,
          );
          await vi.waitFor(() =>
            expect(complete).toHaveBeenCalledTimes(attempt + 1),
          );
        }
      expect(execute).not.toHaveBeenCalled();
      const observed = mods
        ? native
        : complete.mock.calls.map(([calls]) => calls[0]);
      expect(observed).toHaveLength(3);
      expect(
        observed.every(
          (call) =>
            call.status === 'error' &&
            call.response.executionStatus === 'not_started',
        ),
      ).toBe(true);
      expect(
        observed[2].response.error?.message.includes('RETRY LOOP DETECTED'),
      ).toBe(!mods);
    },
  );

  it.each([false, true])(
    // 【補足】Code Mode（codeModeOnly）では、モデルは exec ツールで JavaScript を実行し、その中から
    // `tools.approval_probe({})` のように他のツールを呼ぶ（ネストした呼び出し）。
    // ネストしたツールが承認を必要とするとき、外側の exec が 'executing' のまま、内側の承認待ちも
    // 同じ表示一覧に出ること（ユーザーが承認できること）を Mods あり/なしの両方で確認する。
    // 承認後は内側のツールが 1 回実行され、モデルへの完了通知は外側の 'outer' 1 件だけ（成功）になる。
    // 本物の exec（JavaScript 実行環境）を起動するため、タイムアウトを長め（30 秒 / 40 秒）にしている。
    'keeps nested Code Mode approval visible (Mods=%s)',
    async (mods) => {
      const config = makeFakeConfig({
        codeModeOnly: true,
        approvalMode: ApprovalMode.DEFAULT,
        interactive: true,
        chatRecording: false,
        targetDir: '/tmp',
        cwd: '/tmp',
      });
      const registry = new ToolRegistry(config);
      vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
      const execute = vi.fn(async () => ({
        llmContent: 'approved',
        returnDisplay: 'approved',
      }));
      registry.registerTool(new ExecTool(config));
      registry.registerTool(
        new MockTool({
          name: 'approval_probe',
          kind: Kind.Other,
          params: { type: 'object' },
          getDefaultPermission: async () => 'ask',
          getConfirmationDetails: async () => ({
            type: 'info',
            title: 'Approve nested tool',
            prompt: 'Continue?',
            onConfirm: async () => {},
          }),
          execute,
        }),
      );
      const middleware: ModToolCall = (input, next, signal) =>
        next(input, signal, async (_input, verdict) => verdict);
      mocks.session.mockReturnValue(
        mods
          ? {
              ready: Promise.resolve(),
              toolCall: () => middleware,
              captureToolSignal: () => new AbortController().signal,
            }
          : undefined,
      );
      const updates: InteractiveToolCall[][] = [];
      const complete = vi.fn(
        async (_calls: InteractiveCompletedToolCall[]) => {},
      );
      const scheduler = new InteractiveModToolScheduler({
        config,
        getPreferredEditor: () => undefined,
        onEditorClose: () => {},
        onToolCallsUpdate: (calls) => updates.push(calls),
        onAllToolCallsComplete: complete,
      });
      const controller = new AbortController();
      const run = scheduler.schedule(
        {
          callId: 'outer',
          prompt_id: 'turn',
          name: 'exec',
          args: { source: 'await tools.approval_probe({})' },
          isClientInitiated: false,
        },
        controller.signal,
      );
      const waiting = () =>
        updates
          .flat()
          .find(
            (call) =>
              call.request.name === 'approval_probe' &&
              call.status === 'awaiting_approval',
          );
      try {
        await vi.waitFor(() => expect(waiting()).toBeDefined(), {
          timeout: 30000,
        });
        expect(execute).not.toHaveBeenCalled();
        expect(
          updates.some(
            (calls) =>
              calls.some(
                (call) =>
                  call.request.callId === 'outer' &&
                  call.status === 'executing',
              ) &&
              calls.some(
                (call) =>
                  call.request.name === 'approval_probe' &&
                  call.status === 'awaiting_approval',
              ),
          ),
        ).toBe(true);
        const approval = waiting();
        if (approval?.status !== 'awaiting_approval')
          throw new Error('missing nested approval');
        await approval.confirmationDetails.onConfirm(
          ToolConfirmationOutcome.ProceedOnce,
        );
        await run;
        await vi.waitFor(() => expect(complete).toHaveBeenCalledOnce());
        expect(execute).toHaveBeenCalledOnce();
        expect(complete.mock.calls[0][0]).toHaveLength(1);
        expect(complete.mock.calls[0][0][0].request.callId).toBe('outer');
        expect(complete.mock.calls[0][0][0].status).toBe('success');
      } finally {
        controller.abort();
        await run;
      }
    },
    40000,
  );
});
