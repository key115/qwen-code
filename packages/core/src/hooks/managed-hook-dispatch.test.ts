/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import type { MessageBus } from '../confirmation-bus/message-bus.js';
import { firePreToolUseHook } from '../core/toolHookTriggers.js';
import { HookSystem } from './hookSystem.js';
import { HookRegistry } from './hookRegistry.js';
import { HookRunner } from './hookRunner.js';
import type {
  HookEventHandler,
  ManagedHookDispatcher,
} from './hookEventHandler.js';
import {
  HookEventName,
  HookPhase,
  NotificationType,
  PermissionMode,
  PostCompactTrigger,
  PreCompactTrigger,
  SessionEndReason,
  SessionStartSource,
} from './types.js';

// 【補足】このファイルの役割: 管理フック配送（managed hook dispatch）の単体テスト。
// HookSystem（hookSystem.ts）のコンストラクタ第 2 引数に ManagedHookDispatcher（hookEventHandler.ts で定義）を
// 渡すと、フックはローカルの設定ファイルや HookRunner では実行されず、すべて dispatcher.execute() に委譲される。
// 実運用ではホスト型サーバー（packages/cli/src/serve/hosted-harness-model.ts）がこの dispatcher を渡す。
// ここでは次を検証する:
//   - 全イベント種別がネイティブと同じ入力形式で dispatcher に渡り、ローカルランナーは呼ばれない
//   - ローカルのフックカタログ（設定ファイル）を読み込まない
//   - updatedInput の扱いや失敗の伝播がローカルフックと同じ意味論になる

// 【補足】spyOn で書き換えたプロトタイプメソッドをテストごとに元へ戻す。
afterEach(() => vi.restoreAllMocks());

// 【補足】イベント名 → 「そのイベントを HookEventHandler の fire* メソッドで発火する関数」の対応表。
// Record<HookEventName, ...> 型なので、HookEventName に新しいイベントが追加されたのに表へ追加し忘れると
// 型エラーになり、全イベントの網羅が型レベルで保証される（Java の EnumMap + 網羅チェックに近い）。
const calls: Record<
  HookEventName,
  (handler: HookEventHandler) => Promise<unknown>
> = {
  PreToolUse: (h) =>
    h.firePreToolUseEvent('shell', {}, 'call-1', PermissionMode.Default),
  PostToolUse: (h) =>
    h.firePostToolUseEvent('shell', {}, {}, 'call-1', PermissionMode.Default),
  PostToolUseFailure: (h) =>
    h.firePostToolUseFailureEvent('call-1', 'shell', {}, 'failed'),
  PostToolBatch: (h) => h.firePostToolBatchEvent([]),
  Notification: (h) =>
    h.fireNotificationEvent('idle', NotificationType.IdlePrompt),
  UserPromptSubmit: (h) => h.fireUserPromptSubmitEvent('hello'),
  UserPromptExpansion: (h) =>
    h.fireUserPromptExpansionEvent('test', '', 'expanded'),
  SessionStart: (h) =>
    h.fireSessionStartEvent(
      SessionStartSource.Startup,
      'model-1',
      PermissionMode.Default,
    ),
  Stop: (h) => h.fireStopEvent(false, 'answer'),
  MessageDisplay: (h) => h.fireMessageDisplayEvent('message-1', 'answer', true),
  SubagentStart: (h) =>
    h.fireSubagentStartEvent('child-1', 'worker', PermissionMode.Default),
  SubagentStop: (h) =>
    h.fireSubagentStopEvent(
      'child-1',
      'worker',
      '',
      'answer',
      false,
      PermissionMode.Default,
    ),
  PreCompact: (h) => h.firePreCompactEvent(PreCompactTrigger.Auto, ''),
  PostCompact: (h) =>
    h.firePostCompactEvent(PostCompactTrigger.Auto, 'summary'),
  SessionEnd: (h) => h.fireSessionEndEvent(SessionEndReason.Other),
  SessionDelete: (h) => h.fireSessionDeleteEvent('session-1'),
  PermissionRequest: (h) =>
    h.firePermissionRequestEvent('shell', {}, PermissionMode.Default),
  PermissionDenied: (h) =>
    h.firePermissionDeniedEvent('shell', {}, 'call-1', 'classifier_blocked'),
  StopFailure: (h) => h.fireStopFailureEvent('server_error'),
  TodoCreated: (h) =>
    h.fireTodoCreatedEvent(
      'todo-1',
      'work',
      'pending',
      [],
      HookPhase.Validation,
    ),
  TodoCompleted: (h) =>
    h.fireTodoCompletedEvent(
      'todo-1',
      'work',
      'in_progress',
      [],
      HookPhase.PostWrite,
    ),
  InstructionsLoaded: (h) =>
    h.fireInstructionsLoadedEvent(
      '/workspace/AGENTS.md',
      'project',
      'session_start',
    ),
  FileChanged: (h) => h.fireFileChangedEvent('/workspace/notes.md', 'change'),
};

// 【補足】テスト用の HookSystem を組み立てる。Config は必要なゲッターだけを持つスタブ、
// dispatcher の execute は固定の集約結果 output（continue: false）を返すモック、
// hasHooksForEvent は既定で true（全イベントにフックがある扱い）。
function fixture() {
  const config = {
    getSessionId: () => 'session-1',
    getSessionSourceType: () => undefined,
    getSessionSourceId: () => undefined,
    getTranscriptPath: () => '/workspace/session.jsonl',
    getWorkingDir: () => '/workspace',
    getApprovalMode: () => 'default',
    getAllowedHttpHookUrls: () => [],
    getAllowPrivateNetworkHooks: () => false,
  } as unknown as Config;
  const output = {
    success: true,
    allOutputs: [],
    errors: [],
    totalDuration: 1,
    finalOutput: { continue: false, stopReason: 'managed decision' },
  };
  const execute = vi
    .fn<ManagedHookDispatcher['execute']>()
    .mockResolvedValue(output);
  const hasHooksForEvent = vi.fn(() => true);
  const system = new HookSystem(config, { hasHooksForEvent, execute });
  return { system, execute, hasHooksForEvent, output };
}

describe('Managed native Hook dispatch', () => {
  // 【補足】メッセージプロバイダーが返す会話履歴が、dispatcher へ渡す時点のスナップショット（複製）として
  // 入力に含まれることを検証。後で元の配列を書き換えても、既に渡した入力には影響しない（参照共有しない）。
  it('preserves the native function messages provider as an immutable dispatch snapshot', async () => {
    const { system, execute } = fixture();
    const messages = [{ role: 'user', parts: [{ text: 'this Session only' }] }];
    system.setMessagesProvider(() => messages);
    await system.fireNotificationEvent('idle', NotificationType.IdlePrompt);
    expect(execute.mock.calls[0][1]).toMatchObject({ messages });
    messages[0].parts[0].text = 'later';
    expect(execute.mock.calls[0][1]).toMatchObject({
      messages: [{ role: 'user', parts: [{ text: 'this Session only' }] }],
    });
  });

  // 【補足】全イベント種別について、共通フィールド（session_id / cwd / hook_event_name）付きの入力で
  // dispatcher.execute が呼ばれ、その結果がそのまま返り、ローカルの HookRunner（並列/逐次実行）は
  // 一切呼ばれないことを検証する。
  it.each(Object.values(HookEventName))(
    'forwards %s with native inputs and never invokes local runners',
    async (event) => {
      const { system, execute, output } = fixture();
      const parallel = vi.spyOn(HookRunner.prototype, 'executeHooksParallel');
      const sequential = vi.spyOn(
        HookRunner.prototype,
        'executeHooksSequential',
      );
      await expect(calls[event](system.getEventHandler())).resolves.toBe(
        output,
      );
      expect(execute).toHaveBeenCalledWith(
        event,
        expect.objectContaining({
          session_id: 'session-1',
          cwd: '/workspace',
          hook_event_name: event,
        }),
        undefined,
      );
      expect(parallel).not.toHaveBeenCalled();
      expect(sequential).not.toHaveBeenCalled();
    },
  );

  // 【補足】管理モードでは initialize()/reload() してもローカル設定のフック登録（HookRegistry）を読み込まないこと、
  // および dispatcher がフック無しと答えたイベントは発火自体を抑止することを検証。
  it('never loads ambient catalogs and suppresses unmanaged event producers', async () => {
    const initialize = vi.spyOn(HookRegistry.prototype, 'initialize');
    const reload = vi.spyOn(HookRegistry.prototype, 'reloadConfiguredHooks');
    const { system, execute, hasHooksForEvent } = fixture();
    await system.initialize();
    await system.reload();
    expect(initialize).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    hasHooksForEvent.mockReturnValue(false);
    expect(system.hasHooksForEvent(HookEventName.Stop)).toBe(false);
    await system.fireStopEvent();
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([
    [
      'replaces the tool input with a managed updatedInput',
      { file_path: 'b' },
      { shouldProceed: true, updatedInput: { file_path: 'b' } },
    ],
    [
      'denies a managed updatedInput that is not an object',
      ['b'],
      expect.objectContaining({ shouldProceed: false, blockType: 'denied' }),
    ],
  ])('%s like a local hook', async (_label, updatedInput, expected) => {
    // 【補足】PreToolUse の updatedInput（ツール入力の書き換え）が、ローカルフックと同じ規則で処理されることを検証。
    // オブジェクトなら入力を置き換えて続行、配列などオブジェクト以外なら拒否（denied）になる。
    // firePreToolUseHook（core/toolHookTriggers.ts）は MessageBus 経由でフックを呼ぶため、
    // bus.request のモック内で実際に system.firePreToolUseEvent を呼んで結果を返している。
    const { system, execute } = fixture();
    execute.mockResolvedValue({
      success: true,
      allOutputs: [],
      errors: [],
      totalDuration: 1,
      finalOutput: {
        hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput },
      },
    });
    const bus = {
      request: vi.fn(async () => ({
        success: true,
        output: await system.firePreToolUseEvent(
          'read_file',
          { file_path: 'a' },
          'call-1',
          PermissionMode.Default,
        ),
      })),
    } as unknown as MessageBus;

    expect(
      await firePreToolUseHook(
        bus,
        'read_file',
        { file_path: 'a' },
        'call-1',
        'default',
      ),
    ).toEqual(expected);
  });

  // 【補足】dispatcher の失敗（復旧が必要な状態など）を成功扱いに変換して握りつぶさず、例外として伝播することを検証。
  // 管理側の判断が権威（authoritative）なので、黙って続行すると管理ポリシーを迂回できてしまうため。
  it('propagates authoritative recovery failures instead of converting them into success', async () => {
    const { system, execute } = fixture();
    execute.mockRejectedValue(new Error('Hook recovery required'));
    await expect(system.fireStopEvent()).rejects.toThrow(
      'Hook recovery required',
    );
  });
});
