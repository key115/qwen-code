/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createEmptyLoadedSettings } from '../test-utils/config.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { HookSystem } from './hookSystem.js';
import { HookRunner } from './hookRunner.js';
import { DefaultHookCoordinator } from './coordinators.js';
import { Config } from '../config/config.js';
import {
  HookEventName,
  HookType,
  SessionEndReason,
  type HookInput,
  type PostToolUseInput,
} from './types.js';
import {
  coreEvents,
  CoreEvent,
  type TurnCompletePayload,
} from '../utils/events.js';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Readable, Writable } from 'node:stream';

// 【補足】このファイルの役割: HookSystem（hookSystem.ts）の結合テスト。HookSystem はフック機能の入口（ファサード）で、
// HookRegistry（登録）・HookPlanner（実行計画）・HookRunner（実行）・HookAggregator（結果集約）・
// HookEventHandler（イベント別の発火）を組み立てて Config から利用される。
// ここでは個々の部品をモックせず、本物の Config と HookSystem を組み立てて「実際の発火経路」を通す。
// 外部プロセスを起動するコマンドフックだけは node:child_process の spawn をモックして偽プロセスに差し替える。
// 主な検証対象:
// - Runtime フックへの計測情報（businessId）・プラグイン文脈（subagent/mcp/skill_context）の受け渡しと隔離
// - TurnComplete イベントの customContext の凍結（freeze）と次ターンへの持ち越し防止
// - QueryEnd / SessionEnd フックのタイムアウト（締め切り）の上下限（clamp）計算

// Mock type for the child_process spawn
// child_process の spawn が返す子プロセスのモック型。
// 【補足】本物の型に、テストからイベントハンドラ登録（on）の呼び出しを操作するための vi.fn を 3 つ足した交差型（&）。
type MockChildProcessWithoutNullStreams = ChildProcessWithoutNullStreams & {
  mockStdoutOn: ReturnType<typeof vi.fn>;
  mockStderrOn: ReturnType<typeof vi.fn>;
  mockProcessOn: ReturnType<typeof vi.fn>;
};

// Mock child_process with importOriginal for partial mocking
// importOriginal を使って child_process を部分的にモックする。
// 【補足】本物のモジュールの他の関数はそのまま残し、spawn だけを vi.fn に差し替える。
// これでコマンドフック（type: command）が実際のシェルコマンドを起動せずに済む。
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...(actual as object),
    spawn: vi.fn(),
  };
});

// Mock runLogger - use vi.hoisted to define mock before it's used in vi.mock
// runLogger をモックする。vi.mock 内で使う前にモックを定義するため vi.hoisted を使う。
// 【補足】vi.mock はファイル先頭に巻き上げ（hoist）られて import より先に実行されるため、
// 通常の const ではまだ初期化されていない。vi.hoisted で包むと同じく先頭に巻き上げられる。
// ログ出力内容（「初期化成功」や QueryEnd 失敗の警告）をテストで検証するためにも使う。
const mockRunLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  log: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock('../utils/runLogger.js', () => ({
  runLogger: mockRunLogger,
}));

// 【補足】/goal 機能が自動登録するフック設定を空にし、テスト対象のフック以外が混ざらないようにする。
vi.mock('../goal/registerGoalHooks.js', () => ({
  getGoalHooksConfiguration: vi.fn().mockReturnValue({}),
}));


// Mock console methods
// console の各メソッドをモックする（テスト出力をログで汚さないため）。
const mockConsole = {
  log: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
};

vi.stubGlobal('console', mockConsole);

describe('HookSystem Integration', () => {
  let hookSystem: HookSystem;
  let config: Config;
  let mockSpawn: MockChildProcessWithoutNullStreams;

  beforeEach(() => {
    vi.resetAllMocks();

    const testDir = path.join(os.tmpdir(), 'test-hooks');
    fs.mkdirSync(testDir, { recursive: true });

    // Create a real config with simple command hook configurations for testing
    // テスト用に、単純なコマンドフック設定を持つ本物の Config を作る。
    // 【補足】ツール名 TestTool に一致する PreToolUse フック（echo を実行）を 1 つだけ持つ。
    config = new Config({
      loadedSettings: createEmptyLoadedSettings(),
      model: 'gemini-1.5-flash',
      targetDir: testDir,
      sessionId: 'test-session',
      debugMode: false,
      cwd: testDir,
      projectHooks: {
        PreToolUse: [
          {
            matcher: 'TestTool',
            hooks: [
              {
                type: HookType.Command as const,
                command: 'echo',
                timeout: 5000,
              },
            ],
          },
        ],
      },
    });

    hookSystem = new HookSystem(config);

    // Set up spawn mock with accessible mock functions
    // テストから操作できるモック関数付きで spawn のモックを用意する。
    // 【補足】stdin/stdout/stderr とプロセスの on を偽物にし、spawn() がこの偽プロセスを返すようにする。
    // 各テストで mockStdoutOn / mockProcessOn に実装を与えて「出力が来た」「終了コード 0 で終わった」を再現する。
    const mockStdoutOn = vi.fn();
    const mockStderrOn = vi.fn();
    const mockProcessOn = vi.fn();

    mockSpawn = {
      stdin: {
        write: vi.fn(),
        end: vi.fn(),
        on: vi.fn(),
      } as unknown as Writable,
      stdout: {
        on: mockStdoutOn,
      } as unknown as Readable,
      stderr: {
        on: mockStderrOn,
      } as unknown as Readable,
      on: mockProcessOn,
      kill: vi.fn(),
      killed: false,
      mockStdoutOn,
      mockStderrOn,
      mockProcessOn,
    } as unknown as MockChildProcessWithoutNullStreams;

    vi.mocked(spawn).mockReturnValue(mockSpawn);
  });

  afterEach(async () => {
    // No cleanup needed
    // 後片付けは不要。
  });

  describe(
    'runtime hook businessId',
    () => {
      // 【補足】PostToolUse / PostToolUseFailure × 同期/バックグラウンド（async）実行の 4 通りで、
      // 呼び出しごとの businessId（計測用の業務 ID）が、実際の発火経路を通って Runtime フックの
      // options.execution.businessId に正しく届くことを確認する。
      // 3 回の発火（'B1', 'B2', undefined）を Promise.all で並行に行い、値が混線しないこと、
      // かつ input（フックに見えるペイロード）には businessId / requestAttribution が入らないことも確認する。
      // バックグラウンド実行は発火関数の完了後に走るので、vi.waitFor で結果が揃うまで待つ。
      it.each(
        [HookEventName.PostToolUse, HookEventName.PostToolUseFailure].flatMap(
          (event) => [false, true].map((background) => ({ event, background })),
        ),
      )(
        'delivers $event attribution through the real dispatch chain background=$background',
        async ({ event, background }) => {
          const seen: Array<string | undefined> = [];
          const inputs: HookInput[] = [];
          hookSystem.registerHook(
            {
              type: HookType.Runtime,
              name: 'business-capture',
              action: async (input, options) => {
                seen.push(options?.execution?.businessId);
                inputs.push(input);
              },
            },
            event,
          );
        // Programmatic registration is synchronous; mark the registry entry as
        // background to exercise the same plan used by async definitions.
        //
        // 日本語
        // プログラムからの登録（registerHook）は同期フックとして登録される。設定で async 指定した
        // フックと同じ実行計画（バックグラウンド実行）を通すため、登録済みエントリーを直接 background に書き換える。
        hookSystem.getRegistry().getHooksForEvent(event)[0].async = background;
          try {
            await Promise.all(
              ['B1', 'B2', undefined].map((businessId) =>
                event === HookEventName.PostToolUse
                  ? hookSystem.firePostToolUseEvent(
                    'Read',
                    {},
                    {},
                    'call',
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    { businessId },
                  )
                  : hookSystem.firePostToolUseFailureEvent(
                    'Read',
                    {},
                    'failed',
                    'call',
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    { businessId },
                  ),
              ),
            );
            await vi.waitFor(() =>
              expect(seen.sort()).toEqual(['B1', 'B2', undefined]),
            );
            for (const input of inputs) {
              expect(input).not.toHaveProperty('businessId');
              expect(input).not.toHaveProperty('requestAttribution');
            }
          } finally {
            hookSystem.dispose();
          }
        },
      );
    }
  );

  // 【補足】プラグイン由来のサブエージェント（Agent ツール）や MCP ツールの文脈情報
  // （subagent_context / mcp_context: どのプラグインのどのバージョンか等）が、
  // PostToolUse / PostToolUseFailure の Runtime フック入力に載ることを確認する。
  // 一方 PreToolUse の入力は変わらない（subagent_context を持たない）ことも確認する。
  // matcher 'Agent|mcp__srv__review' は正規表現で、ツール名 Agent か mcp__srv__review に一致する。
  // JSON.parse(JSON.stringify(...)) は入力のディープコピーを保存するための常套句。
  it(
    'post tool plugin context reaches real Runtime Hook payloads and leaves Pre unchanged',
    async () => {
      const inputs: unknown[] = [];
      for (const event of [
        HookEventName.PreToolUse,
        HookEventName.PostToolUse,
        HookEventName.PostToolUseFailure,
      ]) {
        hookSystem.registerHook(
          {
            type: HookType.Runtime,
            name: `capture-${event}`,
            action: async (input) => {
              inputs.push(JSON.parse(JSON.stringify(input)));
            },
          },
          event,
          { matcher: 'Agent|mcp__srv__review' },
        );
      }
      const subagent = {
        agent_type: 'demo:reviewer',
        agent_source: 'plugin' as const,
        plugin: {
          marketSourceId: 'market',
          orgId: 'org',
          itemKind: 'plugin',
          marketItemId: 'demo@market',
          displayName: 'demo',
          version: '1.2.3',
        },
      };
      const mcp = {
        server_name: 'srv',
        tool_name: 'review',
        plugin: { ...subagent.plugin },
      };
      await hookSystem.firePreToolUseEvent(
        'Agent',
        { subagent_type: 'demo:reviewer' },
        'call',
      );
      await hookSystem.firePostToolUseEvent(
        'Agent',
        {},
        {},
        'call',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        subagent,
      );
      await hookSystem.firePostToolUseFailureEvent(
        'Agent',
        {},
        'failed',
        'call',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        subagent,
      );
      await hookSystem.firePostToolUseEvent(
        'mcp__srv__review',
        {},
        {},
        'mcp-call',
        mcp,
      );
      await hookSystem.firePostToolUseFailureEvent(
        'mcp__srv__review',
        {},
        'failed',
        'mcp-call',
        undefined,
        mcp,
      );
      expect(inputs).toHaveLength(5);
      expect(inputs[0]).not.toHaveProperty('subagent_context');
      expect(inputs[1]).toMatchObject({
        hook_event_name: 'PostToolUse',
        subagent_context: subagent,
      });
      expect(inputs[2]).toMatchObject({
        hook_event_name: 'PostToolUseFailure',
        subagent_context: subagent,
      });
      expect(inputs[3]).toMatchObject({ mcp_context: mcp });
      expect(inputs[4]).toMatchObject({ mcp_context: mcp });
      hookSystem.dispose();
    }
  );

  // 【補足】Runtime フックが受け取った入力のプラグイン情報（plugin.version）を書き換えても、
  // 呼び出し元が渡した元オブジェクト（subagent / mcp / skill）は変わらないことを確認する。
  // HookSystem がフックへ渡す前にコピー（スナップショット）を取っていないと、
  // 1 つのフックの書き換えが呼び出し元や後続処理（計測・ログ等）を汚染してしまうため。
  it(
    'post tool plugin context isolates caller snapshots from Runtime mutations',
    async () => {
      const subagent = {
        agent_type: 'demo:reviewer',
        plugin: {
          marketSourceId: 'market',
          orgId: 'org',
          itemKind: 'plugin',
          marketItemId: 'demo',
          displayName: 'demo',
          version: '1.2.3',
        },
      };
      const mcp = {
        server_name: 'srv',
        tool_name: 'review',
        plugin: { ...subagent.plugin },
      };
      const skill = {
        activation_source: 'model_tool' as const,
        requested_skill_name: 'demo:review',
        plugin: { ...subagent.plugin },
      };
      for (const event of [
        HookEventName.PostToolUse,
        HookEventName.PostToolUseFailure,
      ]) {
        hookSystem.registerHook(
          {
            type: HookType.Runtime,
            name: `mutate-${event}`,
            action: async (input) => {
              const toolInput = input as PostToolUseInput;
              if (toolInput.subagent_context?.plugin)
                toolInput.subagent_context.plugin.version = 'mutated';
              if (toolInput.mcp_context?.plugin)
                toolInput.mcp_context.plugin.version = 'mutated';
              if (toolInput.skill_context?.plugin)
                toolInput.skill_context.plugin.version = 'mutated';
            },
          },
          event,
        );
      }
      await hookSystem.firePostToolUseEvent(
        'Agent',
        {},
        {},
        'call',
        mcp,
        undefined,
        undefined,
        undefined,
        undefined,
        skill,
        subagent,
      );
      await hookSystem.firePostToolUseFailureEvent(
        'Agent',
        {},
        'failed',
        'call',
        undefined,
        mcp,
        undefined,
        undefined,
        undefined,
        skill,
        undefined,
        subagent,
      );
      expect(subagent.plugin.version).toBe('1.2.3');
      expect(mcp.plugin.version).toBe('1.2.3');
      expect(skill.plugin.version).toBe('1.2.3');
      hookSystem.dispose();
    }
  );

  // 【補足】Skill ツールのメタデータ（skill_context: 要求されたスキル名・種別・由来プラグイン等）が、
  // Pre / Post / PostFailure の各フック入力に正しく載ることを確認する。
  // Post では skill_activated: true、失敗時は failure_stage も付き、
  // 中断による失敗（最後の引数 true）では is_interrupt: true がフック入力に反映されることも確認する。
  it(
    'passes Skill metadata and cancellation through real Runtime Hook matching',
    async () => {
      const inputs: unknown[] = [];
      for (const event of [
        HookEventName.PreToolUse,
        HookEventName.PostToolUse,
        HookEventName.PostToolUseFailure,
      ]) {
        hookSystem.registerHook(
          {
            type: HookType.Runtime,
            name: `capture-${event}`,
            action: async (input) => {
              inputs.push(JSON.parse(JSON.stringify(input)));
            },
          },
          event,
          { matcher: 'Skill' },
        );
      }
      const context = {
        activation_source: 'model_tool' as const,
        requested_skill_name: 'security:review',
        skill_name: 'security:review',
        skill_type: 'normal' as const,
        skill_source: 'plugin' as const,
        plugin: {
          marketSourceId: 'market',
          orgId: 'org',
          itemKind: 'plugin',
          marketItemId: 'security@market',
          displayName: 'security',
          version: '1.0.0',
        },
      };
      await hookSystem.firePreToolUseEvent(
        'Skill',
        { skill: 'security:review' },
        'call-1',
        undefined,
        undefined,
        undefined,
        undefined,
        context,
      );
      await hookSystem.firePostToolUseEvent(
        'Skill',
        { skill: 'security:review' },
        { success: true },
        'call-1',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { ...context, skill_activated: true },
      );
      await hookSystem.firePostToolUseFailureEvent(
        'Skill',
        { skill: 'security:review' },
        'cancelled',
        'call-2',
        undefined,
        undefined,
        undefined,
        new AbortController().signal,
        undefined,
        { ...context, skill_activated: true, failure_stage: 'execution' },
        true,
      );
      expect(inputs).toHaveLength(3);
      expect(inputs[0]).toMatchObject({
        hook_event_name: 'PreToolUse',
        skill_context: context,
      });
      expect(inputs[1]).toMatchObject({
        hook_event_name: 'PostToolUse',
        skill_context: { ...context, skill_activated: true },
      });
      expect(inputs[2]).toMatchObject({
        hook_event_name: 'PostToolUseFailure',
        is_interrupt: true,
        skill_context: {
          ...context,
          skill_activated: true,
          failure_stage: 'execution',
        },
      });
      hookSystem.dispose();
    }
  );

  // 【補足】HookSystem.setRunnerFactory() は HookRunner の生成方法を差し替える仕組み（テストや SDK 用）で、
  // 登録はスタック状に積まれ、最後に登録されたもの（.at(-1)）が使われる。戻り値はその登録を外す関数。
  // ここでは「登録した順と逆でない順序で解除」したり「同じ解除関数を 2 回呼んだ」りしても、
  // まだ有効な登録（second）が誤って外されないこと、すべて解除されれば既定の new HookRunner() に戻ることを確認する。
  it('keeps active runner factories when registrations are disposed out of order', () => {
    const first = vi.fn((owner: Config) => new HookRunner(owner));
    const second = vi.fn((owner: Config) => new HookRunner(owner));
    const restoreFirst = HookSystem.setRunnerFactory(first);
    const restoreSecond = HookSystem.setRunnerFactory(second);
    try {
      new HookSystem(config).dispose();
      expect(second).toHaveBeenCalledExactlyOnceWith(config);

      restoreFirst();
      restoreFirst();
      new HookSystem(config).dispose();
      expect(second).toHaveBeenCalledTimes(2);

      restoreSecond();
      new HookSystem(config).dispose();
      expect(first).not.toHaveBeenCalled();
      expect(second).toHaveBeenCalledTimes(2);
    } finally {
      restoreSecond();
      restoreFirst();
    }
  });

  describe('initialize', () => {
    // skip: 现存失败
    // （中国語コメントの訳）スキップ理由: 既存の（このテストが元々抱えている）失敗のため。
    it.skip('should initialize successfully', async () => {
      await hookSystem.initialize();

      expect(mockRunLogger.debug).toHaveBeenCalledWith(
        'Hook system initialized successfully',
      );

      expect(hookSystem.getAllHooks().length).toBe(1);
    });

    it('should not initialize twice', async () => {
      await hookSystem.initialize();
      await hookSystem.initialize(); // Second call should be no-op （2 回目の呼び出しは何もしないはず）

      // The system logs both registry initialization and system initialization
      // レジストリの初期化とシステムの初期化の両方がログに出る。
      expect(mockRunLogger.debug).toHaveBeenCalledWith(
        'Hook system initialized successfully',
      );
    });

    // skip: 现存失败
    // （中国語コメントの訳）スキップ理由: 既存の（このテストが元々抱えている）失敗のため。
    it.skip('should handle initialization errors gracefully', async () => {
      const invalidDir = path.join(os.tmpdir(), 'test-hooks-invalid');
      fs.mkdirSync(invalidDir, { recursive: true });

      // Create a config with invalid hooks to trigger initialization errors
      // 初期化エラーを起こすため、不正なフックを持つ設定を作る。
      const invalidConfig = new Config({
        loadedSettings: createEmptyLoadedSettings(),
        model: 'gemini-1.5-flash',
        targetDir: invalidDir,
        sessionId: 'test-session-invalid',
        debugMode: false,
        cwd: invalidDir,
        projectHooks: {
          PreToolUse: [
            {
              hooks: [
                {
                  type: 'invalid-type' as HookType, // Invalid hook type for testing （テスト用の不正なフック種別）
                  command: './test.sh',
                  // eslint-disable-next-line @typescript-eslint/no-explicit-any
                } as any,
              ],
            },
          ],
        },
      });

      const invalidHookSystem = new HookSystem(invalidConfig);

      // Should not throw, but should collect load errors
      // 例外は投げず、読み込みエラーとして収集されるはず。
      await invalidHookSystem.initialize();

      expect(invalidHookSystem.getAllHooks()).toHaveLength(0);
      expect(invalidHookSystem.getLoadErrors().length).toBeGreaterThan(0);
    });
  });

  describe('getEventHandler', () => {
    it('should return event bus when initialized', async () => {
      await hookSystem.initialize();

      // Set up spawn mock behavior for successful execution
      // 実行成功を再現するよう spawn モックの振る舞いを設定する。
      // 【補足】5ms 後に空の標準出力、10ms 後に終了コード 0 を通知し、echo が正常終了した状態を模す。
      mockSpawn.mockStdoutOn.mockImplementation(
        (event: string, callback: (data: Buffer) => void) => {
          if (event === 'data') {
            setTimeout(() => callback(Buffer.from('')), 5); // echo outputs empty （echo の出力は空）
          }
        },
      );

      mockSpawn.mockProcessOn.mockImplementation(
        (event: string, callback: (code: number) => void) => {
          if (event === 'exit') {
            setTimeout(() => callback(0), 10);
          }
        },
      );

      const eventBus = hookSystem.getEventHandler();
      expect(eventBus).toBeDefined();

      // Test that the event bus can actually fire events
      // イベントバス（HookEventHandler）が実際にイベントを発火できることを確かめる。
      const result = await eventBus.firePreToolUseEvent(
        'TestTool',
        {
          test: 'data',
        },
        'tool-use-1',
      );
      expect(result.success).toBe(true);
    });
  });

  describe('hook execution', () => {
    // 【補足】ターン完了時の流れ: DefaultHookCoordinator.fireAfter() → Stop フック実行 → TurnComplete イベント通知。
    // 検証の手順:
    // 1. Stop フックの中で stopGate（外から resolve できる Promise）を待たせ、フック実行中の状態で止める。
    // 2. その間に呼び出し元が customContext を書き換える（値の変更・削除・追加）。
    // 3. Stop を解放した後に届く TurnComplete の customContext が「fireAfter 呼び出し時点の内容」のままで、
    //    元オブジェクトとは別物、かつ Object.freeze 済み（変更不可）であることを確認する。
    // 4. 次のターン（customContext なし）で前ターンの customContext / requestId 等が持ち越されないことを確認する。
    // 5. Stop フックの入力（フックから見える値）に customContext が漏れないことも確認する。
    // `let x!: T` の `!` は「後で必ず代入される」と TypeScript に伝える明確な代入アサーション（definite assignment）。
    it('keeps TurnComplete customContext frozen across a waiting Stop hook without leaking or reusing identity', async () => {
      const coordinator = new DefaultHookCoordinator(hookSystem);
      const turns: TurnCompletePayload[] = [];
      const unsubscribe = coreEvents.onSessionEvent(
        CoreEvent.TurnComplete,
        config.getSessionId(),
        (payload) => turns.push(payload),
      );
      const stopInputs: HookInput[] = [];
      let notifyStopEntered!: () => void;
      const stopEntered = new Promise<void>((resolve) => {
        notifyStopEntered = resolve;
      });
      let releaseStop!: () => void;
      const stopGate = new Promise<void>((resolve) => {
        releaseStop = resolve;
      });
      hookSystem.registerHook(
        {
          type: HookType.Runtime,
          name: 'capture-stop-input',
          action: async (input) => {
            stopInputs.push({ ...input });
            notifyStopEntered();
            await stopGate;
          },
        },
        HookEventName.Stop,
      );
      const customContext: Record<string, string> = {
        identity: 'first-turn',
        owner: 'parent',
      };
      const firstTurn = coordinator.fireAfter('prompt-first', 'hello', 'done', {
        requestId: 'request-first',
        parentRequestSetId: 'request-set-first',
        customContext,
      });

      try {
        await Promise.race([stopEntered, firstTurn]);
        expect(turns).toHaveLength(0);
        expect(stopInputs).toHaveLength(1);
        expect(stopInputs[0]).toMatchObject({
          hook_event_name: HookEventName.Stop,
          last_assistant_message: 'done',
          parent_request_set_id: 'request-set-first',
        });
        customContext['identity'] = 'next-turn';
        delete customContext['owner'];
        customContext['extra'] = 'late-value';
        releaseStop();
        await firstTurn;

        expect(turns).toHaveLength(1);
        expect(turns[0]).toMatchObject({
          sessionId: config.getSessionId(),
          prompt: 'hello',
          promptResponse: 'done',
          requestId: 'request-first',
          parentRequestSetId: 'request-set-first',
        });
        expect(turns[0].customContext).toEqual({
          identity: 'first-turn',
          owner: 'parent',
        });
        expect(turns[0].customContext).not.toBe(customContext);
        expect(Object.isFrozen(turns[0].customContext)).toBe(true);

        await coordinator.fireAfter('prompt-next', 'next task', 'next result');

        expect(turns).toHaveLength(2);
        expect(turns[1]).toMatchObject({
          prompt: 'next task',
          promptResponse: 'next result',
        });
        expect(turns[1].customContext).toBeUndefined();
        expect(turns[1].requestId).toBeUndefined();
        expect(turns[1].parentRequestSetId).toBeUndefined();
        expect(stopInputs).toHaveLength(2);
        for (const input of stopInputs) {
          expect(input).not.toHaveProperty('customContext');
          expect(input).not.toHaveProperty('custom_context');
        }
      } finally {
        releaseStop();
        unsubscribe();
        coordinator.dispose();
        hookSystem.dispose();
        await firstTurn;
      }
    });

    it('should execute hooks and return results', async () => {
      await hookSystem.initialize();

      // Set up spawn mock behavior for successful execution
      // 実行成功を再現するよう spawn モックの振る舞いを設定する。
      // 【補足】5ms 後に空の標準出力、10ms 後に終了コード 0 を通知し、echo が正常終了した状態を模す。
      mockSpawn.mockStdoutOn.mockImplementation(
        (event: string, callback: (data: Buffer) => void) => {
          if (event === 'data') {
            setTimeout(() => callback(Buffer.from('')), 5); // echo outputs empty （echo の出力は空）
          }
        },
      );

      mockSpawn.mockProcessOn.mockImplementation(
        (event: string, callback: (code: number) => void) => {
          if (event === 'exit') {
            setTimeout(() => callback(0), 10);
          }
        },
      );

      const eventBus = hookSystem.getEventHandler();

      // Test PreToolUse event with command hook
      // コマンドフックで PreToolUse イベントを試す。
      const result = await eventBus.firePreToolUseEvent(
        'TestTool',
        {
          test: 'data',
        },
        'tool-use-1',
      );

      expect(result.success).toBe(true);
      // Command hooks with echo should succeed but may not have specific decisions
      // echo のコマンドフックは成功するが、特定の判定（許可/拒否など）は持たない場合がある。
      expect(result.errors).toHaveLength(0);
    });

    // 【補足】QueryEnd（1 回の問い合わせ終了）フックがコマンドフックの場合、入力 JSON が子プロセスの標準入力へ
    // 書き込まれることを確認する（session_id・request_set_id・model・reason を含み、計測用の business_id は含まない）。
    // また matcher は終了理由（reason）に対して照合されるので、'error' 用のフックは reason 'abort' では起動しない。
    it('writes QueryEnd input to command stdin and matches on reason', async () => {
      const queryEndConfig = new Config({
        loadedSettings: createEmptyLoadedSettings(),
        model: 'gemini-1.5-flash',
        targetDir: config.getWorkingDir(),
        sessionId: 'test-query-end-command',
        debugMode: false,
        cwd: config.getWorkingDir(),
        projectHooks: {
          QueryEnd: [
            {
              matcher: 'error',
              hooks: [
                {
                  type: HookType.Command as const,
                  command: 'query-end-hook',
                  timeout: 1,
                },
              ],
            },
          ],
        },
      });
      const queryEndSystem = new HookSystem(queryEndConfig);
      await queryEndSystem.initialize();
      mockSpawn.mockProcessOn.mockImplementation(
        (event: string, callback: (code: number) => void) => {
          if (event === 'exit') setTimeout(() => callback(0), 0);
        },
      );

      await queryEndSystem.fireQueryEndEvent(
        'request-set-command',
        undefined,
        'qwen-model-command',
        'error',
      );

      expect(spawn).toHaveBeenCalledOnce();
      const stdin = vi.mocked(mockSpawn.stdin.write).mock.calls[0]?.[0];
      expect(JSON.parse(String(stdin))).toMatchObject({
        session_id: 'test-query-end-command',
        hook_event_name: 'QueryEnd',
        request_set_id: 'request-set-command',
        model: 'qwen-model-command',
        reason: 'error',
      });
      expect(JSON.parse(String(stdin))).not.toHaveProperty('business_id');

      vi.mocked(spawn).mockClear();
      await queryEndSystem.fireQueryEndEvent(
        'request-set-command-2',
        undefined,
        'qwen-model-command',
        'abort',
      );
      expect(spawn).not.toHaveBeenCalled();
    });

    it('should handle no matching hooks', async () => {
      await hookSystem.initialize();

      const eventBus = hookSystem.getEventHandler();

      // Test with a tool that doesn't match any hooks
      // どのフックにも一致しないツールで試す（成功扱いで出力は空になるはず）。
      const result = await eventBus.firePreToolUseEvent(
        'UnmatchedTool',
        {
          test: 'data',
        },
        'tool-use-2',
      );

      expect(result.success).toBe(true);
      expect(result.allOutputs).toHaveLength(0);
      expect(result.finalOutput).toBeUndefined();
    });
  });

  describe('hook removal via removeEntry', () => {
    it('should remove hook when removeEntry is called', async () => {
      const removeDir = path.join(os.tmpdir(), 'test-hooks-remove');
      fs.mkdirSync(removeDir, { recursive: true });

      // Create config with a hook
      // フックを 1 つ持つ設定を作る。
      const configForRemoval = new Config({
        loadedSettings: createEmptyLoadedSettings(),
        model: 'gemini-1.5-flash',
        targetDir: removeDir,
        sessionId: 'test-session-remove',
        debugMode: false,
        cwd: removeDir,
        projectHooks: {
          PreToolUse: [
            {
              matcher: 'TestTool',
              hooks: [
                {
                  type: HookType.Command as const,
                  command: 'echo "will-be-removed"',
                  timeout: 5000,
                },
              ],
            },
          ],
        },
      });

      (
        configForRemoval as unknown as { getMessageBus: () => unknown }
      ).getMessageBus = () => undefined;

      const systemForRemoval = new HookSystem(configForRemoval);
      await systemForRemoval.initialize();

      // Verify hook is registered
      // フックが登録されていることを確認する。
      const hooks = systemForRemoval.getAllHooks();
      expect(hooks.length).toBeGreaterThan(0);

      // Remove it
      // それを削除する（removeEntry はコマンド文字列で一致したエントリーを消し、削除件数を返す）。
      const removed = systemForRemoval.removeEntry('echo "will-be-removed"');
      expect(removed).toBe(1);
    });
  });
});

// 【補足】QueryEnd フック群全体にかける締め切り（AbortSignal.timeout）の計算と、失敗時の扱いを検証する。
// 締め切りは max(5 秒, 宣言された最大タイムアウト) を上限 15 秒で切った値（hookSystem.ts の getQueryEndTimeoutMs()）。
describe('HookSystem QueryEnd deadline', () => {
  // 【補足】フック未設定なら 5 秒の独立したシグナルを作って HookEventHandler へ渡すこと、
  // および HookEventHandler が失敗（reject）しても fireQueryEndEvent は例外を投げず警告ログだけ出すことを確認する。
  // QueryEnd は通知専用なので、フックの失敗で問い合わせの終了処理を止めてはいけないため。
  // AbortSignal.timeout を spyOn で差し替え、実際に時間を待たずに渡された秒数とシグナルを検証している。
  it('uses an independent five-second signal and absorbs dispatcher failures', async () => {
    const testDir = path.join(os.tmpdir(), 'test-hooks-query-end');
    fs.mkdirSync(testDir, { recursive: true });
    const cfg = new Config({
      loadedSettings: createEmptyLoadedSettings(),
      model: 'gemini-1.5-flash',
      targetDir: testDir,
      sessionId: 'test-query-end',
      debugMode: false,
      cwd: testDir,
    });
    const system = new HookSystem(cfg);
    const deadline = new AbortController().signal;
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline);
    const fireSpy = vi
      .spyOn(system.getEventHandler(), 'fireQueryEndEvent')
      .mockRejectedValue(new Error('query-end failure'));

    await expect(
      system.fireQueryEndEvent(
        'request-set-1',
        'business-1',
        'example-model-1',
        'error',
      ),
    ).resolves.toBeUndefined();

    expect(timeoutSpy).toHaveBeenCalledExactlyOnceWith(5_000);
    expect(fireSpy).toHaveBeenCalledExactlyOnceWith(
      'request-set-1',
      'business-1',
      'example-model-1',
      'error',
      deadline,
    );
    expect(mockRunLogger.warn).toHaveBeenCalledWith(
      'QueryEnd hook failed for request-set-1: Error: query-end failure',
    );
    timeoutSpy.mockRestore();
  });

  // 【補足】フックが 30 秒のタイムアウトを宣言していても、締め切りは上限の 15 秒で頭打ちになることを確認する。
  it('honors declared QueryEnd timeouts up to the lifecycle maximum', async () => {
    const testDir = path.join(os.tmpdir(), 'test-hooks-query-end-declared');
    fs.mkdirSync(testDir, { recursive: true });
    const cfg = new Config({
      loadedSettings: createEmptyLoadedSettings(),
      model: 'gemini-1.5-flash',
      targetDir: testDir,
      sessionId: 'test-query-end-declared',
      debugMode: false,
      cwd: testDir,
    });
    const system = new HookSystem(cfg);
    system.registerHook(
      {
        type: HookType.Runtime,
        name: 'long-query-end',
        timeout: 30,
        action: vi.fn(async () => undefined),
      },
      HookEventName.QueryEnd,
    );
    const deadline = new AbortController().signal;
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline);
    vi.spyOn(system.getEventHandler(), 'fireQueryEndEvent').mockResolvedValue({
      success: true,
      allOutputs: [],
      errors: [],
      totalDuration: 0,
    });

    await system.fireQueryEndEvent(
      'request-set-1',
      'business-1',
      'example-model-1',
      'end_turn',
    );

    expect(timeoutSpy).toHaveBeenCalledExactlyOnceWith(15_000);
    timeoutSpy.mockRestore();
  });
});

// 【補足】SessionEnd（セッション終了）フックのタイムアウト計算 getSessionEndTimeoutMs() を検証する。
// 設定された各フックの timeout（秒）の最大値をミリ秒にし、[1500ms, 60000ms] の範囲に丸める（clamp）。
// 下限があるのはフックに最低限の実行時間を与えるため、上限があるのは終了処理が長時間止まらないようにするため。
describe('HookSystem SessionEnd timeout clamp', () => {
  const compute = (
    system: HookSystem,
    reason: SessionEndReason,
  ): number => system.getSessionEndTimeoutMs(reason);

  // 【補足】指定した timeout 群を持つ SessionEnd コマンドフックの設定で HookSystem を作って初期化するヘルパー。
  // timeout が数値のときだけプロパティを付ける（`...(cond ? {...} : {})` は条件付きでプロパティを追加する書き方）。
  const makeSystem = async (
    sessionEndHooks: Array<{ timeout?: number }> = [],
  ): Promise<HookSystem> => {
    const testDir = path.join(os.tmpdir(), 'test-hooks-sessionend');
    fs.mkdirSync(testDir, { recursive: true });
    const cfg = new Config({
      loadedSettings: createEmptyLoadedSettings(),
      model: 'gemini-1.5-flash',
      targetDir: testDir,
      sessionId: 'test-sessionend',
      debugMode: false,
      cwd: testDir,
      projectHooks:
        sessionEndHooks.length > 0
          ? {
              SessionEnd: [
                {
                  hooks: sessionEndHooks.map((h) => ({
                    type: HookType.Command as const,
                    command: 'true',
                    ...(typeof h.timeout === 'number'
                      ? { timeout: h.timeout }
                      : {}),
                  })),
                },
              ],
            }
          : {},
    });
    const system = new HookSystem(cfg);
    await system.initialize();
    return system;
  };

  const reason = (): SessionEndReason => SessionEndReason.Other;

  it('returns the 1500ms floor when no SessionEnd hook is configured', async () => {
    const system = await makeSystem();
    expect(compute(system, reason())).toBe(1500);
  });

  it('returns the configured timeout when within [1500, 60000]', async () => {
    const system = await makeSystem([{ timeout: 30 }]);
    expect(compute(system, reason())).toBe(30_000);
  });

  it('clamps to the 60000ms ceiling for over-configured timeouts', async () => {
    const system = await makeSystem([{ timeout: 120 }]);
    expect(compute(system, reason())).toBe(60_000);
  });

  it('clamps below 1500ms back up to the floor', async () => {
    const system = await makeSystem([{ timeout: 1 }]);
    expect(compute(system, reason())).toBe(1500);
  });

  it('picks the maximum across multiple configured SessionEnd hooks', async () => {
    const testDir = path.join(os.tmpdir(), 'test-hooks-sessionend');
    fs.mkdirSync(testDir, { recursive: true });
    const cfg = new Config({
      loadedSettings: createEmptyLoadedSettings(),
      model: 'gemini-1.5-flash',
      targetDir: testDir,
      sessionId: 'test-sessionend',
      debugMode: false,
      cwd: testDir,
      projectHooks: {
        SessionEnd: [
          {
            hooks: [
              { type: HookType.Command as const, command: 'hook-a', timeout: 5 },
              { type: HookType.Command as const, command: 'hook-b', timeout: 45 },
              { type: HookType.Command as const, command: 'hook-c', timeout: 10 },
            ],
          },
        ],
      },
    });
    const system = new HookSystem(cfg);
    await system.initialize();
    expect(compute(system, reason())).toBe(45_000);
  });

  it('treats hooks with no timeout as 0 and falls back to the floor', async () => {
    const system = await makeSystem([{}, {}]);
    expect(compute(system, reason())).toBe(1500);
  });
});
