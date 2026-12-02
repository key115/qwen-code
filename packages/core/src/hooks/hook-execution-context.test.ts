/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { MessageBus } from '../confirmation-bus/message-bus.js';
import {
  MessageBusType,
  type HookProgress,
} from '../confirmation-bus/types.js';
import {
  runOutsideAgentContext,
  runWithAgentContext,
} from '../agents/runtime/agent-context.js';
import { HookSystem } from './hookSystem.js';
import {
  HookEventName,
  HookType,
  PermissionMode,
  type HookInput,
  type HookDefinition,
} from './types.js';
import {
  assertHookExecutionOwner,
  captureHookExecutionOwner,
  getHookExecutionOwner,
  runWithHookExecutionOwner,
} from './hook-execution-context.js';

// 【補足】このファイルの役割: hook-execution-context.ts（フック実行の「所有者」＝ランタイム・セッション・エージェントを
// AsyncLocalStorage で非同期処理に沿って受け渡す仕組み）を、本物の HookSystem・レジストリ・関数フックランナーと組み合わせて検証する結合テスト。
// 検証内容: 中断済みバッチは数えない／履歴ターンの所有者でライフサイクル記録（started/ended）を対にする／
// 並行・入れ子の所有者が混ざらず親が復元される／SubagentStart/Stop は対象エージェントのフックを使う／
// 別ランタイムや古いセッションの所有者を拒否する／信頼状態の再確認とセッション専用フックの継承／
// エージェントコンテキストの外で実行する通知／不正な所有者の拒否。
//
// 【補足】テレメトリのログ出力をモックして、外部への記録が起きないようにする。
vi.mock('../telemetry/loggers.js', () => ({ logHookCall: vi.fn() }));

// 【補足】テスト用のフックランタイムを組み立てるヘルパー。
// - 最小限の Config 偽オブジェクト（必要なメソッドだけを持つ）と本物の MessageBus・HookSystem を用意する。
// - ユーザー設定に PreToolUse の関数フック 'global' を 1 つ登録し、発火したら label と入力を events に記録する。
// - register(agentId) でエージェント専用フック（PreToolUse / SubagentStart / SubagentStop）を所有者付きで追加する。
// - fire() で read_file ツールの PreToolUse イベントを発火する。progress には HOOK_PROGRESS メッセージが溜まる。
// sequential はフック定義を逐次実行にするかどうか（並列/逐次の両方の経路を試すため）。
async function runtime(sequential = false) {
  let sessionId = 'session';
  const events: Array<{ label: string; input: HookInput }> = [];
  const progress: HookProgress[] = [];
  const bus = new MessageBus();
  bus.subscribe<HookProgress>(MessageBusType.HOOK_PROGRESS, (event) =>
    progress.push(event),
  );
  const hook = (label: string): HookDefinition[] => [
    {
      sequential,
      hooks: [
        {
          type: HookType.Function,
          id: label,
          errorMessage: 'fixture hook failed',
          callback: async (input) => {
            events.push({ label, input });
            return undefined;
          },
        },
      ],
    },
  ];
  // 【補足】`as unknown as Config` で、巨大な Config クラスの代わりに必要なメソッドだけのオブジェクトを渡している（型アサーション）。
  const config = {
    getSessionId: () => sessionId,
    getAllowedHttpHookUrls: () => [],
    getAllowPrivateNetworkHooks: () => false,
    getSystemHooks: () => undefined,
    getUserHooks: () => ({ [HookEventName.PreToolUse]: hook('global') }),
    getProjectHooks: () => undefined,
    getExtensions: () => [],
    getSessionSourceType: () => undefined,
    getSessionSourceId: () => undefined,
    getTranscriptPath: () => '/tmp/transcript',
    getWorkingDir: () => '/tmp',
    getProjectRoot: () => '/tmp',
    getApprovalMode: () => 'default',
    getMessageBus: () => bus,
    getHookSystem: (): HookSystem => system,
    isTrustedFolder: () => true,
  } as unknown as Config;
  const system = new HookSystem(config);
  await system.initialize();
  const register = (agentId: string, isSourceTrusted?: () => boolean) =>
    system.getRegistry().addAgentHooks(
      {
        [HookEventName.PreToolUse]: hook(agentId),
        [HookEventName.SubagentStart]: hook(agentId),
        [HookEventName.SubagentStop]: hook(agentId),
      },
      `registration:${agentId}`,
      { owner: { sessionId, agentId }, isSourceTrusted },
    );
  const fire = (signal?: AbortSignal) =>
    system.firePreToolUseEvent(
      'read_file',
      {},
      'tool-id',
      PermissionMode.Default,
      signal,
    );
  return {
    config,
    system,
    register,
    events,
    progress,
    fire,
    setSession: (value: string) => {
      sessionId = value;
    },
  };
}

describe('hook execution ownership through real registry and runners', () => {
  // 【補足】既に中断済みのシグナル（AbortSignal.abort()）で発火した場合、フックは実行されず、
  // UI テレメトリの記録やライフサイクル（hookLifecycle）付きの進捗も出ないことを、並列・逐次の両方で確認する。
  it.each([false, true])(
    'does not count an already cancelled batch (sequential=%s)',
    async (sequential) => {
      const r = await runtime(sequential);
      const recordUiTelemetryEvent = vi.fn();
      r.config.getChatRecordingService = () =>
        ({ recordUiTelemetryEvent }) as unknown as ReturnType<
          Config['getChatRecordingService']
        >;
      const owner = {
        ...captureHookExecutionOwner(r.config)!,
        historyPromptId: 'turn',
      };
      await runWithHookExecutionOwner(owner, () => r.fire(AbortSignal.abort()));
      expect(r.events).toEqual([]);
      expect(recordUiTelemetryEvent).not.toHaveBeenCalled();
      expect(
        r.progress.every((event) => event.hookLifecycle === undefined),
      ).toBe(true);
    },
  );
  // 【補足】所有者に historyPromptId（履歴上のターン ID）がある場合、フック実行の開始/終了がライフサイクル記録として対になって出る
  // （同じ executionId、同じ promptId、source: 'user'）。チャット記録サービスにも 2 件記録される。
  // サブエージェント（agentId: 'A'）が所有者の場合はライフサイクル記録を出さず、記録件数も増えないことを確認する。
  it('pairs safe lifecycle records under immutable history turn ownership', async () => {
    const r = await runtime();
    const recordUiTelemetryEvent = vi.fn();
    r.config.getChatRecordingService = () =>
      ({ recordUiTelemetryEvent }) as unknown as ReturnType<
        Config['getChatRecordingService']
      >;
    const owner = {
      ...captureHookExecutionOwner(r.config)!,
      historyPromptId: 'original-history-turn',
    };
    await runWithHookExecutionOwner(owner, r.fire);
    const events = r.progress.map((event) => event.hookLifecycle);
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      phase: 'started',
      sessionId: 'session',
      promptId: 'original-history-turn',
      source: 'user',
      name: 'function #1',
    });
    expect(events[1]).toMatchObject({
      phase: 'ended',
      executionId: events[0]?.executionId,
      promptId: 'original-history-turn',
      outcome: 'success',
    });
    expect(recordUiTelemetryEvent).toHaveBeenCalledTimes(2);
    await runWithHookExecutionOwner({ ...owner, agentId: 'A' }, r.fire);
    expect(
      r.progress.slice(2).every((event) => event.hookLifecycle === undefined),
    ).toBe(true);
    expect(recordUiTelemetryEvent).toHaveBeenCalledTimes(2);
  });

  // 【補足】AsyncLocalStorage により、並行して走る 3 つの発火（A・B・所有者なし）がそれぞれ自分のエージェントのフックと
  // agent_id を持つことを確認する。入れ子で C を実行した後は親の所有者 a に戻り、外側では所有者が無くなる。
  // フック入力に内部情報（runtimeId や owner）が漏れないことも確認する。
  it('keeps concurrent and nested owners separate and restores the parent', async () => {
    const r = await runtime();
    for (const id of ['A', 'B', 'C']) r.register(id);
    const a = captureHookExecutionOwner(r.config, 'A');
    const b = captureHookExecutionOwner(r.config, 'B');
    await Promise.all([
      runWithHookExecutionOwner(a, async () => {
        await Promise.resolve();
        await r.fire();
      }),
      runWithHookExecutionOwner(b, r.fire),
      r.fire(),
    ]);
    expect(
      r.events
        .map(({ label, input }) => `${label}:${input.agent_id ?? 'parent'}`)
        .sort(),
    ).toEqual(['A:A', 'B:B', 'global:A', 'global:B', 'global:parent']);
    r.events.length = 0;
    await runWithHookExecutionOwner(a, async () => {
      await runWithHookExecutionOwner(
        captureHookExecutionOwner(r.config, 'C'),
        r.fire,
      );
      expect(getHookExecutionOwner()).toBe(a);
      await r.fire();
    });
    expect(
      r.events.map(({ label, input }) => `${label}:${input.agent_id}`).sort(),
    ).toEqual(['A:A', 'C:C', 'global:A', 'global:C']);
    expect(getHookExecutionOwner()).toBeUndefined();
    for (const event of r.events) {
      expect(event.input.session_id).toBe('session');
      expect(event.input).not.toHaveProperty('runtimeId');
      expect(event.input).not.toHaveProperty('owner');
    }
  });

  // 【補足】SubagentStart / SubagentStop は、発火した側（ここではエージェント A）ではなく、対象のエージェント（B）の
  // フックと agent_id で実行される。進捗メッセージの agentId もすべて B になる。
  it('uses the lifecycle target even when the parent or another agent emits it', async () => {
    const r = await runtime();
    r.register('A');
    r.register('B');
    await runWithHookExecutionOwner(
      captureHookExecutionOwner(r.config, 'A'),
      async () => {
        await r.system.fireSubagentStartEvent(
          'B',
          'same-type',
          PermissionMode.Default,
        );
        await r.system.fireSubagentStopEvent(
          'B',
          'same-type',
          '/tmp/b',
          'done',
          false,
          PermissionMode.Default,
        );
      },
    );
    expect(r.events.map(({ label, input }) => [label, input.agent_id])).toEqual(
      [
        ['B', 'B'],
        ['B', 'B'],
      ],
    );
    expect(r.progress).toHaveLength(4);
    expect(r.progress.every((event) => event.agentId === 'B')).toBe(true);
  });

  // 【補足】別のランタイム（別の HookSystem）で捕捉した所有者や、セッションが切り替わった後の古い所有者で発火すると、
  // 'owner' を含むエラーで拒否され、グローバルフックもエージェントフックも一切実行されない。所有者なしの通常発火は動く。
  it('rejects foreign runtimes and old sessions without running global or local hooks', async () => {
    const a = await runtime();
    const b = await runtime();
    a.register('A');
    b.register('A');
    const owner = captureHookExecutionOwner(a.config, 'A');
    expect(() =>
      assertHookExecutionOwner(owner, b.system.runtimeId, 'session'),
    ).toThrow(/owner/);
    await expect(runWithHookExecutionOwner(owner, b.fire)).rejects.toThrow(
      /owner/,
    );
    expect(b.events).toEqual([]);
    a.setSession('new-session');
    await expect(runWithHookExecutionOwner(owner, a.fire)).rejects.toThrow(
      /owner/,
    );
    expect(a.events).toEqual([]);
    await a.fire();
    expect(a.events.map(({ label }) => label)).toEqual(['global']);
  });

  // 【補足】エージェントフックの登録元が信頼されているか（isSourceTrusted）は発火のたびに再確認され、
  // 信頼されていない間はそのエージェントのフックだけが実行されない（A は 3 回中 2 回、global は 3 回）。
  // セッションフックは所有者のセッション（'session'）のものだけが継承され、別セッションのフック（throw する）は呼ばれない。
  // MessageDisplay のようなエージェント文脈外のイベントでも、セッションフックが登録・実行されることを確認する。
  it('rechecks source trust and preserves session-only inheritance', async () => {
    const r = await runtime();
    let trusted = true;
    r.register('A', () => trusted);
    const callback = vi.fn(async () => undefined);
    r.system
      .getSessionHooksManager()
      .addFunctionHook(
        'session',
        HookEventName.PreToolUse,
        '*',
        callback,
        'failed',
      );
    r.system.getSessionHooksManager().addFunctionHook(
      'other-session',
      HookEventName.PreToolUse,
      '*',
      async () => {
        throw new Error('wrong session');
      },
      'failed',
    );
    await runWithHookExecutionOwner(
      captureHookExecutionOwner(r.config, 'A'),
      async () => {
        await r.fire();
        trusted = false;
        await r.fire();
        trusted = true;
        await r.fire();
      },
    );
    expect(r.events.filter(({ label }) => label === 'A')).toHaveLength(2);
    expect(r.events.filter(({ label }) => label === 'global')).toHaveLength(3);
    expect(callback).toHaveBeenCalledTimes(3);
    r.system
      .getSessionHooksManager()
      .addFunctionHook(
        'session',
        HookEventName.MessageDisplay,
        '*',
        callback,
        'failed',
      );
    expect(
      r.system.hasHooksForEvent(HookEventName.MessageDisplay, 'session'),
    ).toBe(true);
    await r.system.fireMessageDisplayEvent('message', 'text', true);
    expect(callback).toHaveBeenCalledTimes(4);
  });

  // 【補足】runOutsideAgentContext() の中で発火すると、フック所有者とエージェント文脈の両方が外れ、
  // メインセッション扱い（global フックのみ、agent_id なし）で実行されることを確認する。
  it('clears both hook and agent context for main-session-owned notifications', async () => {
    const r = await runtime();
    r.register('A');
    await runWithAgentContext('A', () =>
      runWithHookExecutionOwner(captureHookExecutionOwner(r.config, 'A'), () =>
        runOutsideAgentContext(r.fire),
      ),
    );
    expect(r.events.map(({ label, input }) => [label, input.agent_id])).toEqual(
      [['global', undefined]],
    );
  });

  // 【補足】所有者が無い、runtimeId が空、agentId が空文字などの不正な所有者は assertHookExecutionOwner() で拒否される。
  it.each([
    undefined,
    { runtimeId: '', sessionId: 'session', agentId: null },
    { runtimeId: 'runtime', sessionId: 'session', agentId: '' },
  ])('rejects invalid ownership %j', (owner) => {
    expect(() => assertHookExecutionOwner(owner, 'runtime', 'session')).toThrow(
      /owner/,
    );
  });
});
