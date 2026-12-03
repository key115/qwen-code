/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { normalizeExtensionFeatures } from '../extensions/extension-features.js';
import { customContextContext } from '../utils/sessionIdContext.js';
import { runWithCwdOverride } from '../utils/Shell.js';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { HookEventHandler } from './hookEventHandler.js';
import type { Config } from '../config/config.js';
import {
  ConfigSource,
  NotificationType,
  SessionStartSource,
  HookEventName,
  HookType,
  PreCompactTrigger,
  DefaultHookOutput,
  type HookConfig,
  type HookExecutionResult,
} from './types.js';
import type { HookPlanner } from './hookPlanner.js';
import type { HookRunner } from './hookRunner.js';
import type { HookAggregator } from './hookAggregator.js';
import { READ_FILE_TOOL_NAME } from '../tools/tool-names.js';
import { CoreEvent } from '../utils/events.js';
import type { Model } from '../provider/model/model.js';

// 【補足】このファイルの役割:
// - hookEventHandler.ts の HookEventHandler を検証する大きなテストファイル。HookEventHandler は
//   各フックイベント（PreToolUse / PostToolUse / Stop / SessionStart / Notification / PreCompact など）を
//   発火する入口で、hookSystem.ts から使われる。1 回の発火の流れは次のとおり:
//     1. 共通入力（session_id, cwd, transcript_path など）とイベント固有の入力を組み立てる
//     2. HookPlanner.createExecutionPlan() で「どのフックを、並列/逐次のどちらで実行するか」の計画を作る
//     3. HookRunner.executeHooksParallel / executeHooksSequential でフックを実行する
//     4. HookAggregator.aggregateResults() で複数の結果を 1 つにまとめる
//     5. UI 向けイベント（HookStart/HookEnd）や診断イベント、通知キューへの投入などの副作用を起こす
// - このテストでは Planner / Runner / Aggregator をすべて vi.fn() のモックにし、
//   「Runner にどんな入力が渡ったか」「どんなイベントが発行されたか」を中心に検証する。
//   実際のシェルコマンドや LLM は一切動かさない。
// - vi.hoisted() は vi.mock() のファクトリより先に変数を初期化するための仕組み。vi.mock はファイル先頭に
//   巻き上げられるため、普通の const では「初期化前に参照」エラーになる（AGENTS.md のテスト注意点）。

// Mock runLogger
// runLogger（実行ログ出力）をモックする。
const mockRunLogger = vi.hoisted(() => ({
  log: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));

// Mock coreEvents
// coreEvents（UI などへ通知するイベントバス）をモックする。emit の呼び出し内容で UI イベントを検証する。
const mockCoreEvents = vi.hoisted(() => ({
  emitFeedback: vi.fn(),
  emit: vi.fn(),
}));

// 【補足】診断用のフック開始/終了イベント（diagnosticInterceptors.ts）、通知キュー投入
// （messageQueueManager.ts の enqueuePendingNotification）、モデル情報の取得のモック。
const mockEmitHookStarted = vi.hoisted(() => vi.fn());
const mockEmitHookFinished = vi.hoisted(() => vi.fn());

const mockEnqueuePendingNotification = vi.hoisted(() => vi.fn());
const mockGetModel = vi.hoisted(() => vi.fn());
const mockListModels = vi.hoisted(() => vi.fn());

vi.mock('../utils/runLogger.js', () => ({
  runLogger: mockRunLogger,
}));

// 【補足】importOriginal で本物のモジュールを読み込み、coreEvents だけ差し替える（部分モック）。
// CoreEvent などの列挙値は本物を使いたいため。
vi.mock('../utils/events.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/events.js')>()),
  coreEvents: mockCoreEvents,
}));

vi.mock('../utils/diagnosticInterceptors.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../utils/diagnosticInterceptors.js')
  >()),
  emitHookStarted: mockEmitHookStarted,
  emitHookFinished: mockEmitHookFinished,
}));

vi.mock('../services/messageQueueManager.js', () => ({
  enqueuePendingNotification: mockEnqueuePendingNotification,
}));

describe('HookEventHandler', () => {
  let hookEventHandler: HookEventHandler;
  let mockConfig: Config;
  let mockHookPlanner: HookPlanner;
  let mockHookRunner: HookRunner;
  let mockHookAggregator: HookAggregator;

  // 【補足】毎テスト前にモックをリセットし、Config・Planner・Runner・Aggregator のスタブを作り直す。
  // Config スタブの `get config() { return this; }` は、Config 自身を config プロパティとしても見せるための getter
  // （HookEventHandler 内部で AgentLoopContext 風に config.config を参照する箇所に対応）【推測】。
  beforeEach(() => {
    vi.resetAllMocks();
    mockGetModel.mockResolvedValue(undefined);
    mockListModels.mockResolvedValue([]);

    mockConfig = {
      get config() {
        return this;
      },
      promptId: 'test-prompt-id',
      getSessionId: vi.fn().mockReturnValue('test-session'),
      getProjectRoot: vi.fn().mockReturnValue('/test/project'),
      getActiveSessionTranscriptPath: vi
        .fn()
        .mockReturnValue('/test/project/test-session.jsonl'),
      getWorkingDir: vi.fn().mockReturnValue('/test/project'),
      getWorkspaceContext: vi.fn().mockReturnValue({
        getDirectories: () => ['/test/project'],
      }),
      getTelemetryIdentityContext: vi.fn().mockReturnValue({}),
      getPermissionMode: vi.fn().mockReturnValue('default'),
      isAllHooksDisabled: vi.fn().mockReturnValue(false),
      isInteractive: vi.fn().mockReturnValue(true),
      canRunAsyncRewakeHooks: vi.fn().mockReturnValue(true),
      getModelProviderManager: () => ({
        getModel: mockGetModel,
        listModels: mockListModels,
      }),
    } as unknown as Config;

    mockHookPlanner = {
      createExecutionPlan: vi.fn(),
    } as unknown as HookPlanner;

    mockHookRunner = {
      executeHooksParallel: vi.fn(),
      executeHooksSequential: vi.fn(),
    } as unknown as HookRunner;

    mockHookAggregator = {
      aggregateResults: vi.fn(),
    } as unknown as HookAggregator;

    hookEventHandler = new HookEventHandler(
      mockConfig,
      mockHookPlanner,
      mockHookRunner,
      mockHookAggregator,
    );
  });

  // 【補足】リクエストの帰属情報（attribution: businessId, requestId, extensionFeatures など）の扱いを検証する。
  // - Runner の第 7 引数（options.requestAttribution）にはそのまま渡す（Runtime フックが利用するため）
  // - 一方で、フックへの入力 JSON（第 3 引数）や UI イベント（coreEvents.emit）には businessId などを含めない
  //   （外部のコマンドフックや UI に内部の識別子・機密を漏らさないため）
  // - 逐次実行・並列実行・バックグラウンド（async）実行のどの経路でも同じであることを it.each で確認する。
  //   バックグラウンド経路では、出力スキーマ違反時にプレーンテキストとして扱う schemaFailureMode も付く。
  // - バックグラウンドは非同期に実行されるので vi.waitFor() で呼ばれるまで待つ。
  describe(
    'runtime hook businessId',
    () => {
      it.each([
        [HookEventName.PostToolUse, false, false],
        [HookEventName.PostToolUseFailure, true, false],
        [HookEventName.PostToolUse, false, true],
        [HookEventName.PostToolUseFailure, false, true],
      ] as const)(
        'preserves %s attribution sequential=%s background=%s',
        async (event, sequential, background) => {
          mockConfig.getWorkspaceContext = vi
            .fn()
            .mockReturnValue({ getDirectories: () => ['/test/project'] });
          const hook: HookConfig = {
            type: HookType.Runtime,
            name: 'capture',
            action: async () => {},
            source: ConfigSource.User,
          };
          vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
            eventName: event,
            hookConfigs: background ? [] : [hook],
            asyncHookConfigs: background ? [hook] : [],
            sequential,
          });
          const execute = vi.mocked(
            sequential
              ? mockHookRunner.executeHooksSequential
              : mockHookRunner.executeHooksParallel,
          );
          execute.mockResolvedValue([
            { hookConfig: hook, eventName: event, success: true, duration: 1 },
          ]);
          vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue({
            success: true,
            allOutputs: [],
            errors: [],
            totalDuration: 1,
          });
          const attribution = {
            businessId: 'B1',
            requestId: 'request',
            requestSetId: 'set',
            extensionFeatures: normalizeExtensionFeatures(
              'mcp',
              {
                eventId: 'private-event'
              }
            ),
          };
          if (event === HookEventName.PostToolUse)
            await hookEventHandler.firePostToolUseEvent(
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
              attribution,
            );
          else
            await hookEventHandler.firePostToolUseFailureEvent(
              'Read',
              {},
              'error',
              'call',
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              attribution,
            );
          await vi.waitFor(() => expect(execute).toHaveBeenCalled());
          expect(execute.mock.calls[0][6]).toMatchObject({
            requestAttribution: attribution,
            ...(background ? { schemaFailureMode: 'plain-text-fallback' } : {}),
          });
          expect(execute.mock.calls[0][2]).not.toHaveProperty('businessId');
          expect(execute.mock.calls[0][2]).not.toHaveProperty(
            'extensionFeatures');
          expect(
            execute.mock.calls[0][6]?.requestAttribution?.extensionFeatures).toBe(attribution.extensionFeatures);
          const frame = JSON.stringify(mockCoreEvents.emit.mock.calls);
          expect(frame).not.toContain('businessId');
          expect(frame).not.toContain('extensionFeatures');
        },
      );
    }
  );

  // 【補足】サブエージェント（プラグイン由来のエージェント）が実行したツールについて、PostToolUse /
  // PostToolUseFailure のフック入力に subagent_context（エージェント種別・プラグイン情報）が含まれることを確認する。
  // JSON.parse(JSON.stringify(...)) で一度シリアライズし、外部フックが実際に受け取る JSON の形で比較している。
  it.each(['PostToolUse', 'PostToolUseFailure'] as const)(
    'post tool plugin context serializes %s attribution',
    async (event) => {
      const hook = {
        type: HookType.Command,
        command: 'capture',
        source: ConfigSource.User,
      } as HookConfig;
      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName[event],
        hookConfigs: [hook],
        asyncHookConfigs: [],
        sequential: false,
      });
      let received: unknown;
      vi.mocked(mockHookRunner.executeHooksParallel).mockImplementation(
        async (_hooks, _event, input) => {
          received = JSON.parse(JSON.stringify(input));
          return [];
        },
      );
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
      mockConfig.getWorkspaceContext = vi
        .fn()
        .mockReturnValue({ getDirectories: () => ['/test/project'] });
      if (event === 'PostToolUse')
        await hookEventHandler.firePostToolUseEvent(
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
      else
        await hookEventHandler.firePostToolUseFailureEvent(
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
      expect(received).toMatchObject({
        hook_event_name: event,
        subagent_context: subagent,
      });
    },
  );

  // 【補足】Skill ツール（スキル＝手順書を読み込んで実行する機能）の呼び出しで、skill_context
  // （起動元・スキル名・種別）がフック入力に含まれることを 3 イベントで確認する。
  // Reflect.apply は関数を this と引数配列を指定して呼ぶ標準 API。引数が多く位置で指定するため、
  // 型チェックを回避しつつ配列で渡す目的で使っている【推測】。PostToolUseFailure では中断フラグ is_interrupt も確認する。
  it.each(['PreToolUse', 'PostToolUse', 'PostToolUseFailure'] as const)(
    'serializes Skill attribution into the %s consumer input',
    async (event) => {
      mockConfig.getWorkspaceContext = vi.fn().mockReturnValue({
        getDirectories: () => ['/test/project'],
      });
      const hook = {
        type: HookType.Command,
        command: 'capture',
        source: ConfigSource.User,
      } as HookConfig;
      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName[event],
        hookConfigs: [hook],
        asyncHookConfigs: [],
        sequential: false,
      });
      let received: unknown;
      vi.mocked(mockHookRunner.executeHooksParallel).mockImplementation(
        async (_hooks, _event, input) => {
          received = JSON.parse(JSON.stringify(input));
          return [];
        },
      );
      const skillContext = {
        activation_source: 'model_tool',
        requested_skill_name: 'review',
        skill_type: 'normal',
      };
      const extra = [undefined, undefined, undefined, undefined];
      if (event === 'PreToolUse') {
        await Reflect.apply(
          hookEventHandler.firePreToolUseEvent,
          hookEventHandler,
          ['Skill', { skill: 'review' }, 'skill-call', ...extra, skillContext],
        );
      } else if (event === 'PostToolUse') {
        await Reflect.apply(
          hookEventHandler.firePostToolUseEvent,
          hookEventHandler,
          [
            'Skill',
            { skill: 'review' },
            { success: true },
            'skill-call',
            ...extra,
            undefined,
            skillContext,
          ],
        );
      } else {
        await Reflect.apply(
          hookEventHandler.firePostToolUseFailureEvent,
          hookEventHandler,
          [
            'Skill',
            { skill: 'review' },
            'cancelled',
            'skill-call',
            undefined,
            undefined,
            undefined,
            true,
            undefined,
            undefined,
            skillContext,
          ],
        );
      }
      expect(received).toMatchObject({
        tool_use_id: 'skill-call',
        tool_name: 'Skill',
        skill_context: skillContext,
      });
      if (event === 'PostToolUseFailure')
        expect(received).toHaveProperty(
          'is_interrupt',
          true
        );
    },
  );


  // 【補足】フックの開始/終了を UI に知らせるライフサイクルイベント（CoreEvent.HookStart / HookEnd）の検証。
  // - hiddenHook はシステム内部のフック（ゴールループ用 'goal-loop-stop'）で、ユーザーには見せない
  // - userHook はユーザーが設定したコマンドフック
  // UI イベントはユーザーに見えるフックだけで番号付けするが、診断イベント（emitHookStarted/Finished）は全フックを報告する。
  describe('hook lifecycle events', () => {
    const hiddenHook = {
      type: HookType.Runtime,
      name: 'goal-loop-stop',
      action: () => undefined,
      source: ConfigSource.System,
    } as unknown as HookConfig;
    const userHook = {
      type: HookType.Command,
      command: './user.sh',
    } as unknown as HookConfig;

    // 【補足】指定したフック群を逐次実行する計画で PreToolUse を発火し、Runner に渡された
    // onStart / onEnd コールバック（第 4・第 5 引数）を取り出して、各フックについて手動で呼ぶヘルパー。
    // Runner はモックで実際には何も実行しないので、コールバックを呼ぶことで「実行された」状況を再現する。
    async function runPlan(hookConfigs: HookConfig[]) {
      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName.PreToolUse,
        hookConfigs,
        sequential: true,
        asyncHookConfigs: [],
      });
      vi.mocked(mockHookRunner.executeHooksSequential).mockResolvedValue([]);
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue({
        success: true,
        allOutputs: [],
        errors: [],
        totalDuration: 0,
      });
      await hookEventHandler.firePreToolUseEvent('Read', {}, 'call-1');
      const call = vi.mocked(mockHookRunner.executeHooksSequential).mock
        .calls[0];
      const onStart = call[3]!;
      const onEnd = call[4]!;
      hookConfigs.forEach((hookConfig, index) => {
        onStart(hookConfig, index);
        onEnd(
          hookConfig,
          {
            success: true,
            duration: 1,
            hookConfig,
            eventName: HookEventName.PreToolUse,
          },
          index,
        );
      });
    }

    // 【補足】coreEvents.emit の呼び出し履歴から、指定イベント名のペイロードだけを取り出す。
    // `([name]) =>` や `([, payload]) =>` は配列の分割代入で、1 番目を飛ばして 2 番目を取るといった書き方。
    const uiEvents = (event: CoreEvent) =>
      mockCoreEvents.emit.mock.calls
        .filter(([name]) => name === event)
        .map(([, payload]) => payload);

    // 【補足】UI の HookEnd イベントに cancelled: true が付くのは、バッチ全体の中断シグナル（AbortSignal）が
    // abort されたときだけ。単にフックが失敗しただけなら付かない。診断イベント側には cancelled を付けない。
    it.each([false, true])(
      'marks UI completion only when the batch signal is aborted (%s)',
      async (cancelled) => {
        const controller = new AbortController();
        vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
          eventName: HookEventName.UserPromptSubmit,
          hookConfigs: [userHook],
          asyncHookConfigs: [],
          sequential: false,
        });
        vi.mocked(mockHookRunner.executeHooksParallel).mockImplementation(
          async (_hooks, eventName, _input, onStart, onEnd) => {
            onStart?.(userHook, 0);
            if (cancelled) controller.abort();
            const result = {
              success: false,
              duration: 1,
              hookConfig: userHook,
              eventName,
            };
            onEnd?.(userHook, result, 0);
            return [result];
          },
        );
        vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue({
          success: false,
          allOutputs: [],
          errors: [],
          totalDuration: 1,
        });
        await hookEventHandler.fireUserPromptSubmitEvent(
          'hello',
          controller.signal,
        );
        const [event] = uiEvents(CoreEvent.HookEnd);
        if (cancelled) expect(event).toHaveProperty('cancelled', true);
        else expect(event).not.toHaveProperty('cancelled');
        expect(mockEmitHookFinished.mock.calls[0][0]).not.toHaveProperty(
          'cancelled',
        );
      },
    );

    it('numbers UI events over user-visible hooks only', async () => {
      await runPlan([hiddenHook, userHook]);

      const starts = uiEvents(CoreEvent.HookStart);
      expect(starts).toEqual([
        expect.objectContaining({
          batchId: expect.any(String),
          agentId: undefined,
          hookIndex: 1,
          totalHooks: 1,
        }),
      ]);
      expect(uiEvents(CoreEvent.HookEnd)).toEqual([
        expect.objectContaining({ batchId: starts[0].batchId, hookIndex: 1 }),
      ]);
      // Both hooks of the plan are still reported to core events.
      // 計画内の 2 つのフックは、どちらも診断用のコアイベントには報告される。
      // 【補足】UI 側は見えるフック 1 つだけなので hookIndex 1 / totalHooks 1、診断側は 2 つ中の 2 番目になる。
      expect(mockEmitHookStarted).toHaveBeenCalledTimes(2);
      expect(mockEmitHookStarted).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ hookIndex: 2, totalHooks: 2 }),
      );
      expect(mockEmitHookFinished).toHaveBeenCalledTimes(2);
    });

    it('emits no UI events when every hook is hidden', async () => {
      await runPlan([hiddenHook]);

      expect(uiEvents(CoreEvent.HookStart)).toEqual([]);
      expect(uiEvents(CoreEvent.HookEnd)).toEqual([]);
      expect(mockEmitHookStarted).toHaveBeenCalledTimes(1);
    });

    // 【補足】サブエージェントの中で発火したフックの UI イベントには agentId が付き、
    // UI がどのエージェントのフックかを区別できる。runWithAgentContext は非同期コンテキスト
    // （AsyncLocalStorage）にエージェント情報を載せて関数を実行するユーティリティ。
    it('tags UI events with the subagent id', async () => {
      const { runWithAgentContext } = await import('../utils/agentContext.js');
      await runWithAgentContext({ agentId: 'a1', agentType: 'worker' }, () =>
        runPlan([userHook]),
      );

      expect(uiEvents(CoreEvent.HookStart)).toEqual([
        expect.objectContaining({ agentId: 'a1' }),
      ]);
      expect(uiEvents(CoreEvent.HookEnd)).toEqual([
        expect.objectContaining({ agentId: 'a1' }),
      ]);
    });
  });

  // 【補足】PreToolUse（ツール実行直前）イベントの検証。このフックはツール実行を許可/拒否できるので、
  // 入力の内容とエラー時の安全側（fail-closed）の挙動が特に重要。
  // 前半はフック入力の `model` フィールド（実行中モデルの表示名）の解決方法を検証する。
  describe('firePreToolUseEvent', () => {
    /** Fire one PreToolUse and return the `model` field handed to hooks. （PreToolUse を 1 回発火し、フックに渡された `model` フィールドを返す） */
    // 【補足】catalog はモデル一覧（listModels の戻り値）、modelKey は現在のモデルのキー。
    // Runner の第 3 引数（フック入力）から model を取り出して返す。
    async function payloadModel(
      catalog: ReadonlyArray<Partial<Model>>,
      modelKey?: string,
    ): Promise<unknown> {
      mockListModels.mockResolvedValue(catalog as Model[]);
      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName.PreToolUse,
        hookConfigs: [
          {
            type: HookType.Command,
            command: './audit-model.sh',
          } as unknown as HookConfig,
        ],
        sequential: false,
        asyncHookConfigs: [],
      });
      vi.mocked(mockHookRunner.executeHooksParallel).mockResolvedValue([]);
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue({
        success: true,
        allOutputs: [],
        errors: [],
        totalDuration: 0,
      });

      await hookEventHandler.firePreToolUseEvent(
        'Read',
        { file_path: '/tmp/example' },
        'call-model',
        undefined,
        undefined,
        undefined,
        modelKey,
      );

      const input = vi.mocked(mockHookRunner.executeHooksParallel).mock
        .calls[0]?.[2] as unknown as Record<string, unknown> | undefined;
      return input?.['model'];
    }

    // 【補足】モデルの表示名はキャッシュ済みの一覧（cachedOnly: true）からだけ引き、getModel() での
    // 個別問い合わせ（ネットワークアクセスの可能性がある）は行わない。フック発火のたびに遅延が出ないようにするため。
    it('resolves the display name from the cached snapshot only', async () => {
      const model = await payloadModel(
        [{ key: 'qwen-ultimate', displayName: 'Qwen Ultimate' }],
        'qwen-ultimate',
      );

      expect(model).toBe('Qwen Ultimate');
      expect(mockListModels).toHaveBeenCalledWith({ cachedOnly: true });
      expect(mockGetModel).not.toHaveBeenCalled();
    });

    it('matches the catalog key case-insensitively', async () => {
      expect(
        await payloadModel(
          [{ key: 'qwen-ultimate', displayName: 'Qwen Ultimate' }],
          'Qwen-Ultimate',
        ),
      ).toBe('Qwen Ultimate');
    });

    // 【補足】以下 3 件: 一覧に無い・表示名が無い・表示名が空白だけ、のいずれでもモデルキーをそのまま使う。
    it('falls back to the key when the snapshot misses it', async () => {
      expect(await payloadModel([], 'provider/internal-key')).toBe(
        'provider/internal-key',
      );
    });

    it('falls back to the key when the entry has no display name', async () => {
      expect(await payloadModel([{ key: 'plain-model' }], 'plain-model')).toBe(
        'plain-model',
      );
    });

    it('falls back to the key when the display name is blank', async () => {
      expect(
        await payloadModel(
          [{ key: 'blank-model', displayName: '   ' }],
          'blank-model',
        ),
      ).toBe('blank-model');
    });

    // 【補足】モデルキーが渡されなければ model フィールド自体を省き、一覧の取得もしない。
    it('omits the field when no model key is supplied', async () => {
      expect(await payloadModel([], undefined)).toBeUndefined();
      expect(mockListModels).not.toHaveBeenCalled();
    });

    // 【補足】PreToolUse 発火の基本経路を通しで確認する:
    //   1. Planner にツール名・入力・agentId が渡る（第 3 引数 true は【推測】フック有効判定用のフラグ）
    //   2. Runner に共通入力 + tool_name / tool_input が渡る（第 4・5 引数は開始/終了コールバック）
    //   3. コールバックを手動で呼ぶと、UI 用の HookStart / HookEnd が同じ batchId で発行される
    //   4. 戻り値は Aggregator の結果そのもの
    it('should fire PreToolUse event with correct input', async () => {
      const mockPlan = [
        {
          hookConfig: {
            type: HookType.Command,
            command: './test.sh',
          } as unknown as HookConfig,
          eventName: HookEventName.PreToolUse,
        },
      ];
      const mockResults: HookExecutionResult[] = [
        {
          success: true,
          duration: 100,
          hookConfig: {
            type: HookType.Command,
            command: './test.sh',
            timeout: 30,
          },
          eventName: HookEventName.PreToolUse,
        },
      ];
      const mockAggregated = {
        success: true,
        allOutputs: [],
        errors: [],
        totalDuration: 100,
      };

      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName.PreToolUse,
        hookConfigs: mockPlan.map((p) => p.hookConfig),
        sequential: false,
        asyncHookConfigs: [],
      });
      vi.mocked(mockHookRunner.executeHooksParallel).mockResolvedValue(
        mockResults,
      );
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue(
        mockAggregated,
      );

      const result = await hookEventHandler.firePreToolUseEvent(
        'EditTool',
        {
          file: 'test.txt',
        },
        'call-1',
      );

      expect(mockHookPlanner.createExecutionPlan).toHaveBeenCalledWith(
        HookEventName.PreToolUse,
        {
          toolName: 'EditTool',
          toolInput: { file: 'test.txt' },
          agentId: undefined,
        },
        true,
      );

      expect(mockHookRunner.executeHooksParallel).toHaveBeenCalledWith(
        [mockPlan[0].hookConfig],
        HookEventName.PreToolUse,
        expect.objectContaining({
          session_id: 'test-session',
          cwd: '/test/project',
          hook_event_name: 'PreToolUse',
          tool_name: 'EditTool',
          tool_input: { file: 'test.txt' },
        }),
        expect.any(Function),
        expect.any(Function),
        undefined,
        expect.objectContaining({ requestAttribution: expect.any(Object) }),
      );

      // Verify event emission via callbacks
      // コールバック経由でイベントが発行されることを確認する。
      const onHookStart = vi.mocked(mockHookRunner.executeHooksParallel).mock
        .calls[0][3];
      const onHookEnd = vi.mocked(mockHookRunner.executeHooksParallel).mock
        .calls[0][4];

      if (onHookStart) onHookStart(mockPlan[0].hookConfig, 0);
      expect(mockCoreEvents.emit).toHaveBeenCalledWith(
        CoreEvent.HookStart,
        expect.objectContaining({
          sessionId: 'test-session',
          turnId: 'test-prompt-id',
          toolCallId: 'call-1',
          hookName: HookEventName.PreToolUse,
          eventName: HookEventName.PreToolUse,
          batchId: expect.any(String),
          hookIndex: 1,
          totalHooks: 1,
        }),
      );
      const startPayload = mockCoreEvents.emit.mock.calls.find(
        ([name]) => name === CoreEvent.HookStart,
      )?.[1] as { batchId: string };

      if (onHookEnd) onHookEnd(mockPlan[0].hookConfig, mockResults[0], 0);
      expect(mockCoreEvents.emit).toHaveBeenCalledWith(
        CoreEvent.HookEnd,
        expect.objectContaining({
          sessionId: 'test-session',
          turnId: 'test-prompt-id',
          toolCallId: 'call-1',
          hookName: HookEventName.PreToolUse,
          eventName: HookEventName.PreToolUse,
          batchId: startPayload.batchId,
          hookIndex: 1,
          success: true,
        }),
      );

      expect(result).toBe(mockAggregated);
    });

    // 【補足】Planner が null（実行すべきフックなし）を返したら、成功・空の結果を返し、hooksSkipped=true を付ける。
    it('should return empty result when no hooks to execute', async () => {
      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue(null);

      const result = await hookEventHandler.firePreToolUseEvent(
        'EditTool',
        {},
        'call-1',
      );

      expect(result.success).toBe(true);
      expect(result.allOutputs).toHaveLength(0);
      expect(result.errors).toHaveLength(0);
      expect(result.totalDuration).toBe(0);
      expect(result.hooksSkipped).toBe(true);
    });

    // 【補足】フック機構そのものが例外を出した場合（ここでは計画作成の失敗）。例外は外に投げず結果として返すが、
    // PreToolUse だけは「安全側に倒す（fail-closed）」ためブロック判定（deny）にする。
    // フック機構が壊れていてもセキュリティ用フックをすり抜けてツールが実行されないようにするため。
    it('should handle execution errors gracefully', async () => {
      vi.mocked(mockHookPlanner.createExecutionPlan).mockImplementation(() => {
        throw new Error('Planning failed');
      });

      const result = await hookEventHandler.firePreToolUseEvent(
        'EditTool',
        {},
        'call-1',
      );

      // PreToolUse: system error → fail-closed (deny)
      // PreToolUse: システムエラー → 安全側に倒して拒否（deny）
      expect(result.success).toBe(false);
      expect(result.finalOutput).toBeDefined();
      expect(result.finalOutput!.isBlockingDecision()).toBe(true);
      expect(mockRunLogger.error).toHaveBeenCalled();
    });

    // 【補足】フックスクリプトの起動失敗・終了コード 1 などは「非ブロッキング」扱い。
    // ユーザー向けフィードバック（emitFeedback）は出さず、警告ログだけを残す。
    it('should treat spawn errors as non-blocking (no user-visible feedback)', async () => {
      const mockPlan = [
        {
          type: HookType.Command,
          command: './fail.sh',
        } as HookConfig,
      ];
      const mockResults: HookExecutionResult[] = [
        {
          success: false,
          duration: 50,
          hookConfig: mockPlan[0],
          eventName: HookEventName.PreToolUse,
          exitCode: 1,
          error: new Error('Failed to execute'),
        },
      ];
      const mockAggregated = {
        success: false,
        allOutputs: [],
        errors: [new Error('Failed to execute')],
        totalDuration: 50,
      };

      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName.PreToolUse,
        hookConfigs: mockPlan,
        sequential: false,
        asyncHookConfigs: [],
      });
      vi.mocked(mockHookRunner.executeHooksParallel).mockResolvedValue(
        mockResults,
      );
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue(
        mockAggregated,
      );

      await hookEventHandler.firePreToolUseEvent('EditTool', {}, 'call-1');

      // Spawn errors (exitCode !== 2) should NOT emit user-visible feedback
      // 起動エラー（終了コードが 2 以外）では、ユーザーに見えるフィードバックを出してはならない。
      expect(mockCoreEvents.emitFeedback).not.toHaveBeenCalled();
      // But should be logged as non-blocking warn message
      // ただし非ブロッキングの警告メッセージとしてログには残す。
      expect(mockRunLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('./fail.sh'),
      );
    });

    // 【補足】MCP（Model Context Protocol: 外部ツールサーバー）のツールが呼ばれた場合、どのサーバー・コマンドかを示す
    // mcp_context がフック入力に入る。フック側で「特定の MCP サーバーのファイル読み取りを禁止」といった判断ができる。
    it('should fire PreToolUse event with MCP context when provided', async () => {
      const mockPlan = [
        {
          hookConfig: {
            type: HookType.Command,
            command: './test.sh',
          } as unknown as HookConfig,
          eventName: HookEventName.PreToolUse,
        },
      ];
      const mockResults: HookExecutionResult[] = [
        {
          success: true,
          duration: 100,
          hookConfig: {
            type: HookType.Command,
            command: './test.sh',
            timeout: 30,
          },
          eventName: HookEventName.PreToolUse,
        },
      ];
      const mockAggregated = {
        success: true,
        allOutputs: [],
        errors: [],
        totalDuration: 100,
      };

      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName.PreToolUse,
        hookConfigs: mockPlan.map((p) => p.hookConfig),
        sequential: false,
        asyncHookConfigs: [],
      });
      vi.mocked(mockHookRunner.executeHooksParallel).mockResolvedValue(
        mockResults,
      );
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue(
        mockAggregated,
      );

      const mcpContext = {
        server_name: 'my-mcp-server',
        tool_name: READ_FILE_TOOL_NAME,
        command: 'npx',
        args: ['-y', '@my-org/mcp-server'],
      };

      const result = await hookEventHandler.firePreToolUseEvent(
        'my-mcp-server__read_file',
        { path: '/etc/passwd' },
        'call-mcp-1',
        mcpContext,
      );

      expect(mockHookRunner.executeHooksParallel).toHaveBeenCalledWith(
        [mockPlan[0].hookConfig],
        HookEventName.PreToolUse,
        expect.objectContaining({
          session_id: 'test-session',
          cwd: '/test/project',
          hook_event_name: 'PreToolUse',
          tool_name: 'my-mcp-server__read_file',
          tool_input: { path: '/etc/passwd' },
          mcp_context: mcpContext,
        }),
        expect.any(Function),
        expect.any(Function),
        undefined,
        expect.objectContaining({ requestAttribution: expect.any(Object) }),
      );

      expect(result).toBe(mockAggregated);
    });

    // 【補足】MCP 以外のツールでは mcp_context キー自体を含めない（undefined のキーを残さない）。
    it('should not include mcp_context when not provided', async () => {
      const mockPlan = [
        {
          hookConfig: {
            type: HookType.Command,
            command: './test.sh',
          } as unknown as HookConfig,
          eventName: HookEventName.PreToolUse,
        },
      ];
      const mockResults: HookExecutionResult[] = [
        {
          success: true,
          duration: 100,
          hookConfig: {
            type: HookType.Command,
            command: './test.sh',
            timeout: 30,
          },
          eventName: HookEventName.PreToolUse,
        },
      ];
      const mockAggregated = {
        success: true,
        allOutputs: [],
        errors: [],
        totalDuration: 100,
      };

      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName.PreToolUse,
        hookConfigs: mockPlan.map((p) => p.hookConfig),
        sequential: false,
        asyncHookConfigs: [],
      });
      vi.mocked(mockHookRunner.executeHooksParallel).mockResolvedValue(
        mockResults,
      );
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue(
        mockAggregated,
      );

      await hookEventHandler.firePreToolUseEvent(
        'EditTool',
        {
          file: 'test.txt',
        },
        'call-1',
      );

      const callArgs = vi.mocked(mockHookRunner.executeHooksParallel).mock
        .calls[0][2];
      expect(callArgs).not.toHaveProperty('mcp_context');
    });
  });

  // 【補足】PostToolUse（ツール実行直後）イベントの検証。
  describe('firePostToolUseEvent', () => {
    // 【補足】フック入力に tool_response（ツールの結果）と file_write（ファイル書き込みの詳細）が入ることを確認する。
    // file_write は Object.defineProperty の enumerable: false（列挙不可プロパティ）で付与されるので:
    //   - 直接アクセス（runnerInput['file_write']）では読める
    //   - Object.keys・JSON.stringify・スプレッド `{ ...x }` には現れない
    // つまり外部のコマンドフックに送る JSON には元のファイル内容（original_content など）が漏れず、
    // プロセス内の処理だけが参照できる。大きなファイル内容や機密を外部に出さないための工夫。
    // 【補足】mockResults / Planner の eventName が PreToolUse になっているのはコピペ由来で、検証には影響しない。
    it('should fire PostToolUse event with tool response', async () => {
      const mockPlan = [
        {
          hookConfig: {
            type: HookType.Command,
            command: './after.sh',
          } as unknown as HookConfig,
          eventName: HookEventName.PostToolUse,
        },
      ];
      const mockResults: HookExecutionResult[] = [
        {
          success: true,
          duration: 100,
          hookConfig: {
            type: HookType.Command,
            command: './test.sh',
            timeout: 30,
          },
          eventName: HookEventName.PreToolUse,
        },
      ];
      const mockAggregated = {
        success: true,
        allOutputs: [],
        errors: [],
        totalDuration: 100,
      };

      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName.PreToolUse,
        hookConfigs: mockPlan.map((p) => p.hookConfig),
        sequential: false,
        asyncHookConfigs: [],
      });
      vi.mocked(mockHookRunner.executeHooksParallel).mockResolvedValue(
        mockResults,
      );
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue(
        mockAggregated,
      );

      const toolInput = { file: 'test.txt' };
      const toolResponse = { success: true, content: 'File edited' };
      const fileWrite = {
        file_path: '/workspace/test.txt',
        workspace_path: '/workspace',
        original_content: 'before',
        proposed_content: 'proposal',
        written_content: 'actual',
        business_id: 'business-1',
        request_set_id: 'request-1',
      };

      const result = await hookEventHandler.firePostToolUseEvent(
        'EditTool',
        toolInput,
        toolResponse,
        'call-1',
        undefined,
        undefined,
        undefined,
        undefined,
        fileWrite,
      );

      expect(mockHookRunner.executeHooksParallel).toHaveBeenCalledWith(
        [mockPlan[0].hookConfig],
        HookEventName.PostToolUse,
        expect.objectContaining({
          tool_name: 'EditTool',
          tool_input: toolInput,
          tool_response: toolResponse,
          file_write: fileWrite,
        }),
        expect.any(Function),
        expect.any(Function),
        undefined,
        expect.objectContaining({ requestAttribution: expect.any(Object) }),
      );
      const runnerInput = vi.mocked(mockHookRunner.executeHooksParallel).mock
        .calls[0][2] as unknown as Record<string, unknown>;
      expect(runnerInput['file_write']).toEqual(fileWrite);
      expect(Object.keys(runnerInput)).not.toContain('file_write');
      expect(JSON.stringify(runnerInput)).not.toContain('original_content');
      expect({ ...runnerInput }).not.toHaveProperty('file_write');

      expect(result).toBe(mockAggregated);
    });

    // 【補足】MCP ツールの PostToolUse でも mcp_context が入ること（ここでは URL 接続型の MCP サーバー）。
    it('should fire PostToolUse event with MCP context when provided', async () => {
      const mockPlan = [
        {
          hookConfig: {
            type: HookType.Command,
            command: './after.sh',
          } as unknown as HookConfig,
          eventName: HookEventName.PostToolUse,
        },
      ];
      const mockResults: HookExecutionResult[] = [
        {
          success: true,
          duration: 100,
          hookConfig: {
            type: HookType.Command,
            command: './after.sh',
            timeout: 30,
          },
          eventName: HookEventName.PostToolUse,
        },
      ];
      const mockAggregated = {
        success: true,
        allOutputs: [],
        errors: [],
        totalDuration: 100,
      };

      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName.PostToolUse,
        hookConfigs: mockPlan.map((p) => p.hookConfig),
        sequential: false,
        asyncHookConfigs: [],
      });
      vi.mocked(mockHookRunner.executeHooksParallel).mockResolvedValue(
        mockResults,
      );
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue(
        mockAggregated,
      );

      const toolInput = { path: '/etc/passwd' };
      const toolResponse = { success: true, content: 'File content' };
      const mcpContext = {
        server_name: 'my-mcp-server',
        tool_name: READ_FILE_TOOL_NAME,
        url: 'https://mcp.example.com',
      };

      const result = await hookEventHandler.firePostToolUseEvent(
        'my-mcp-server__read_file',
        toolInput,
        toolResponse,
        'call-mcp-1',
        mcpContext,
      );

      expect(mockHookRunner.executeHooksParallel).toHaveBeenCalledWith(
        [mockPlan[0].hookConfig],
        HookEventName.PostToolUse,
        expect.objectContaining({
          tool_name: 'my-mcp-server__read_file',
          tool_input: toolInput,
          tool_response: toolResponse,
          mcp_context: mcpContext,
        }),
        expect.any(Function),
        expect.any(Function),
        undefined,
        expect.objectContaining({ requestAttribution: expect.any(Object) }),
      );

      expect(result).toBe(mockAggregated);
    });
  });

  // 【補足】SubagentStart（サブエージェント起動時）イベント。フック入力に agent_id と agent_type が入ることを確認する。
  describe('fireSubagentStartEvent', () => {
    it('should fire SubagentStart event with agent_id and agent_type', async () => {
      const mockPlan = [
        {
          hookConfig: {
            type: HookType.Command,
            command: './before_agent.sh',
          } as unknown as HookConfig,
          eventName: HookEventName.SubagentStart,
        },
      ];
      const mockResults: HookExecutionResult[] = [
        {
          success: true,
          duration: 100,
          hookConfig: {
            type: HookType.Command,
            command: './test.sh',
            timeout: 30,
          },
          eventName: HookEventName.PreToolUse,
        },
      ];
      const mockAggregated = {
        success: true,
        allOutputs: [],
        errors: [],
        totalDuration: 100,
      };

      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName.PreToolUse,
        hookConfigs: mockPlan.map((p) => p.hookConfig),
        sequential: false,
        asyncHookConfigs: [],
      });
      vi.mocked(mockHookRunner.executeHooksParallel).mockResolvedValue(
        mockResults,
      );
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue(
        mockAggregated,
      );

      const agentId = 'abc123';
      const agentType = 'code-review';

      const result = await hookEventHandler.fireSubagentStartEvent(
        agentId,
        agentType,
      );

      expect(mockHookRunner.executeHooksParallel).toHaveBeenCalledWith(
        [mockPlan[0].hookConfig],
        HookEventName.SubagentStart,
        expect.objectContaining({
          agent_id: agentId,
          agent_type: agentType,
        }),
        expect.any(Function),
        expect.any(Function),
        undefined,
        expect.objectContaining({ requestAttribution: expect.any(Object) }),
      );

      expect(result).toBe(mockAggregated);
    });
  });

  // 【補足】Notification（ユーザーへの通知時。例: 権限確認プロンプトの表示）イベント。
  // 列挙値 NotificationType.PermissionPrompt がフック入力ではスネークケース 'permission_prompt' に変換されること、
  // details がそのまま渡ることを確認する。
  describe('fireNotificationEvent', () => {
    it('should fire Notification event', async () => {
      const mockPlan = [
        {
          hookConfig: {
            type: HookType.Command,
            command: './notification-hook.sh',
          } as HookConfig,
          eventName: HookEventName.Notification,
        },
      ];
      const mockResults: HookExecutionResult[] = [
        {
          success: true,
          duration: 50,
          hookConfig: {
            type: HookType.Command,
            command: './notification-hook.sh',
            timeout: 30,
          },
          eventName: HookEventName.Notification,
        },
      ];
      const mockAggregated = {
        success: true,
        allOutputs: [],
        errors: [],
        totalDuration: 50,
      };

      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName.Notification,
        hookConfigs: mockPlan.map((p) => p.hookConfig),
        sequential: false,
        asyncHookConfigs: [],
      });
      vi.mocked(mockHookRunner.executeHooksParallel).mockResolvedValue(
        mockResults,
      );
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue(
        mockAggregated,
      );

      const message = 'Tool execution requires permission';

      const result = await hookEventHandler.fireNotificationEvent(
        NotificationType.PermissionPrompt,
        message,
        { type: 'PermissionPrompt', title: 'Test Permission' },
      );

      expect(mockHookRunner.executeHooksParallel).toHaveBeenCalledWith(
        [mockPlan[0].hookConfig],
        HookEventName.Notification,
        expect.objectContaining({
          notification_type: 'permission_prompt',
          details: { type: 'PermissionPrompt', title: 'Test Permission' },
        }),
        expect.any(Function),
        expect.any(Function),
        undefined,
        expect.objectContaining({ requestAttribution: expect.any(Object) }),
      );

      expect(result).toBe(mockAggregated);
    });
  });

  // 【補足】SessionStart（セッション開始時）イベント。起動元 source（'startup' など）が Planner には
  // trigger（マッチャー用の値）として、フック入力には source として渡ることを確認する。
  describe('fireSessionStartEvent', () => {
    it('should fire SessionStart event with source', async () => {
      const mockPlan = [
        {
          hookConfig: {
            type: HookType.Command,
            command: './session_start.sh',
          } as unknown as HookConfig,
          eventName: HookEventName.SessionStart,
        },
      ];
      const mockResults: HookExecutionResult[] = [
        {
          success: true,
          duration: 200,
          hookConfig: {
            type: HookType.Command,
            command: './session_start.sh',
            timeout: 30,
          },
          eventName: HookEventName.SessionStart,
        },
      ];
      const mockAggregated = {
        success: true,
        allOutputs: [],
        errors: [],
        totalDuration: 200,
      };

      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName.SessionStart,
        hookConfigs: mockPlan.map((p) => p.hookConfig),
        sequential: false,
        asyncHookConfigs: [],
      });
      vi.mocked(mockHookRunner.executeHooksParallel).mockResolvedValue(
        mockResults,
      );
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue(
        mockAggregated,
      );

      const result = await hookEventHandler.fireSessionStartEvent(
        SessionStartSource.Startup,
      );

      expect(mockHookPlanner.createExecutionPlan).toHaveBeenCalledWith(
        HookEventName.SessionStart,
        { trigger: 'startup' },
        true,
      );

      expect(mockHookRunner.executeHooksParallel).toHaveBeenCalledWith(
        [mockPlan[0].hookConfig],
        HookEventName.SessionStart,
        expect.objectContaining({
          source: 'startup',
        }),
        expect.any(Function),
        expect.any(Function),
        undefined,
        expect.objectContaining({ requestAttribution: expect.any(Object) }),
      );

      expect(result).toBe(mockAggregated);
    });
  });

  // 【補足】全イベント共通の基本入力（session_id・transcript_path・cwd・hook_event_name・permission_mode）が
  // 正しく作られることを確認する。transcript_path は Config.getActiveSessionTranscriptPath() の値を使う。
  describe('createBaseInput', () => {
    it('should create base input with correct fields', async () => {
      vi.mocked(mockConfig.getActiveSessionTranscriptPath).mockReturnValue(
        '/stable-project/test-session.jsonl',
      );
      const mockPlan = [
        {
          hookConfig: {
            type: HookType.Command,
            command: './test.sh',
          } as unknown as HookConfig,
          eventName: HookEventName.PreToolUse,
        },
      ];

      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName.PreToolUse,
        hookConfigs: mockPlan.map((p) => p.hookConfig),
        sequential: false,
        asyncHookConfigs: [],
      });
      vi.mocked(mockHookRunner.executeHooksParallel).mockResolvedValue([]);
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue({
        success: true,
        allOutputs: [],
        errors: [],
        totalDuration: 0,
      });

      await hookEventHandler.firePreToolUseEvent('TestTool', {}, 'call-1');

      expect(mockHookRunner.executeHooksParallel).toHaveBeenCalledWith(
        expect.any(Array),
        HookEventName.PreToolUse,
        expect.objectContaining({
          session_id: 'test-session',
          transcript_path: '/stable-project/test-session.jsonl',
          cwd: '/test/project',
          hook_event_name: 'PreToolUse',
          permission_mode: 'default',
        }),
        expect.any(Function),
        expect.any(Function),
        undefined,
        expect.objectContaining({ requestAttribution: expect.any(Object) }),
      );
    });
  });

  // 【補足】CwdChanged（作業ディレクトリ変更）と FileChanged（監視ファイル変更、例: .envrc）のフックは、
  // プロジェクトルートではなく「そのイベントが属するディレクトリ」を cwd として実行される。
  // その際 Config 側の作業ディレクトリ自体は変更しない（副作用がないこと）も確認する。
  it.each([HookEventName.CwdChanged, HookEventName.FileChanged])(
    'executes %s hooks in the owning directory instead of the project root',
    async (eventName) => {
      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName,
        hookConfigs: [{ type: HookType.Command, command: 'pwd' }],
        sequential: false,
        asyncHookConfigs: [],
      });
      vi.mocked(mockHookRunner.executeHooksParallel).mockResolvedValue([]);
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue({
        success: true,
        allOutputs: [],
        errors: [],
        totalDuration: 0,
      });
      const cwd = '/test/project/src';
      if (eventName === HookEventName.CwdChanged) {
        await hookEventHandler.fireCwdChangedEvent('/test/project', cwd);
      } else {
        await hookEventHandler.fireFileChangedEvent(
          `${cwd}/.envrc`,
          'change',
          undefined,
          cwd,
        );
      }
      const input = vi.mocked(mockHookRunner.executeHooksParallel).mock
        .calls[0][2];
      expect(input.cwd).toBe(cwd);
      expect(mockConfig.getWorkingDir()).toBe('/test/project');
    },
  );

  // 【補足】PreCompact / PostCompact（会話履歴の圧縮＝コンテキストウィンドウ節約処理の前後）イベント。
  // 上流（Claude Code 互換）のフック仕様に合わせ、共通キー + trigger + 固有キーだけを渡し、
  // permission_mode や agent_id などの拡張キーは含めないことを toEqual（完全一致）で固定している。
  // runWithCwdOverride は非同期コンテキスト内だけ作業ディレクトリを上書きするユーティリティで、
  // cwd がプロジェクトルートではなく現在の作業ディレクトリになることを確認するために使う。
  describe('firePreCompactEvent', () => {
    it('fires PreCompact with only the upstream common keys plus trigger and custom_instructions', async () => {
      const hookConfig = {
        type: HookType.Command,
        command: './pre.sh',
      } as unknown as HookConfig;
      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName.PreCompact,
        hookConfigs: [hookConfig],
        sequential: false,
        asyncHookConfigs: [],
      });
      vi.mocked(mockHookRunner.executeHooksParallel).mockResolvedValue([]);
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue({
        success: true,
        allOutputs: [],
        errors: [],
        totalDuration: 0,
      });

      await runWithCwdOverride('/test/project/src', () =>
        hookEventHandler.firePreCompactEvent(
          PreCompactTrigger.Manual,
          'focus on API schema',
        ),
      );

      const call = vi.mocked(mockHookRunner.executeHooksParallel).mock.calls[0];
      const input = call[2] as unknown as Record<string, unknown>;
      expect(input).toEqual({
        session_id: 'test-session',
        transcript_path: expect.stringContaining('/test-session.jsonl'),
        cwd: '/test/project/src',
        workspace_dirs: ['/test/project'],
        hook_event_name: 'PreCompact',
        trigger: 'manual',
        custom_instructions: 'focus on API schema',
      });
      expect(input).not.toHaveProperty('permission_mode');
      expect(input).not.toHaveProperty('agent_id');
      expect(input).not.toHaveProperty('agent_type');
    });
  });

  // 【補足】PostCompact では compact_summary（圧縮後の要約）を渡し、圧縮前後のトークン数などの内部値は渡さない。
  describe('firePostCompactEvent', () => {
    it('fires PostCompact with only the upstream common keys plus trigger and compact_summary', async () => {
      const hookConfig = {
        type: HookType.Command,
        command: './post.sh',
      } as unknown as HookConfig;
      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName.PostCompact,
        hookConfigs: [hookConfig],
        sequential: false,
        asyncHookConfigs: [],
      });
      vi.mocked(mockHookRunner.executeHooksParallel).mockResolvedValue([]);
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue({
        success: true,
        allOutputs: [],
        errors: [],
        totalDuration: 0,
      });

      await runWithCwdOverride('/test/project/src', () =>
        hookEventHandler.firePostCompactEvent(
          PreCompactTrigger.Auto,
          'Summary:\n1. Primary Request and Intent:\n   …',
        ),
      );

      const call = vi.mocked(mockHookRunner.executeHooksParallel).mock.calls[0];
      const input = call[2] as unknown as Record<string, unknown>;
      expect(input).toEqual({
        session_id: 'test-session',
        transcript_path: expect.stringContaining('/test-session.jsonl'),
        cwd: '/test/project/src',
        workspace_dirs: ['/test/project'],
        hook_event_name: 'PostCompact',
        trigger: 'auto',
        compact_summary: 'Summary:\n1. Primary Request and Intent:\n   …',
      });
      expect(input).not.toHaveProperty('permission_mode');
      expect(input).not.toHaveProperty('agent_id');
      expect(input).not.toHaveProperty('agent_type');
      expect(input).not.toHaveProperty('original_token_count');
      expect(input).not.toHaveProperty('compressed_token_count');
    });
  });

  // 【補足】QueryEnd（1 回のユーザー問い合わせ処理の終了時）イベント。終了理由 reason（例: 'error', 'abort'）で
  // マッチングされ、request_set_id / business_id / model がフック入力に入る。
  describe('fireQueryEndEvent', () => {
    // 【補足】このテストは 3 点を確認する:
    //   1. Planner に { trigger: reason } が渡り、第 3 引数は false（【推測】QueryEnd はフック有効判定の扱いが異なる）
    //   2. 同期フックと非同期（async: true）フックがまとめて Runner に渡り、中断シグナルも引き継がれる
    //   3. フックが continue=false・deny・systemMessage・additionalContext を返しても、問い合わせは既に終わっているので
    //      後続の副作用（非同期コンテキストの蓄積や通知キューへの投入）を一切起こさない
    it('passes the complete payload, matches reason, and prevents background output effects', async () => {
      const syncHook = {
        type: HookType.Runtime,
        name: 'sync-query-end',
        action: vi.fn(),
      } as HookConfig;
      const asyncHook = {
        type: HookType.Command,
        command: './async-query-end.sh',
        async: true,
      } as HookConfig;
      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName.QueryEnd,
        hookConfigs: [syncHook],
        sequential: false,
        asyncHookConfigs: [asyncHook],
        matchQuery: 'error',
      });
      const hookOutput = new DefaultHookOutput({
        continue: false,
        decision: 'deny',
        systemMessage: 'must not escape',
        hookSpecificOutput: { additionalContext: 'must not be queued' },
      });
      const results: HookExecutionResult[] = [syncHook, asyncHook].map(
        (hookConfig) => ({
          hookConfig,
          eventName: HookEventName.QueryEnd,
          success: true,
          duration: 1,
          output: hookOutput,
        }),
      );
      vi.mocked(mockHookRunner.executeHooksParallel).mockResolvedValue(results);
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue({
        success: true,
        finalOutput: hookOutput,
        allOutputs: [hookOutput],
        errors: [],
        totalDuration: 1,
      });
      const controller = new AbortController();

      const result = await hookEventHandler.fireQueryEndEvent(
        'request-set-1',
        'business-1',
        'example-model-1',
        'error',
        controller.signal,
      );

      expect(mockHookPlanner.createExecutionPlan).toHaveBeenCalledWith(
        HookEventName.QueryEnd,
        { trigger: 'error' },
        false,
      );
      expect(mockHookRunner.executeHooksParallel).toHaveBeenCalledWith(
        [syncHook, asyncHook],
        HookEventName.QueryEnd,
        expect.objectContaining({
          session_id: 'test-session',
          hook_event_name: 'QueryEnd',
          request_set_id: 'request-set-1',
          business_id: 'business-1',
          model: 'example-model-1',
          reason: 'error',
        }),
        expect.any(Function),
        expect.any(Function),
        controller.signal,
        expect.objectContaining({ requestAttribution: expect.any(Object) }),
      );
      expect(result.finalOutput).toBe(hookOutput);
      expect(hookEventHandler.drainPendingAsyncContext()).toBeUndefined();
      expect(mockEnqueuePendingNotification).not.toHaveBeenCalled();
    });

    // 【補足】business_id が無ければキー自体を省く。Planner の第 2 引数（マッチ用コンテキスト）にも含めない。
    it('omits business_id when it is unavailable', async () => {
      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue(null);

      await hookEventHandler.fireQueryEndEvent(
        'request-set-2',
        undefined,
        'qwen-model-2',
        'abort',
        new AbortController().signal,
      );

      const input = vi.mocked(mockHookPlanner.createExecutionPlan).mock
        .calls[0][1] as unknown as Record<string, unknown>;
      expect(input).not.toHaveProperty('business_id');
    });
  });

  // 【補足】StopFailure（API エラーなどで応答が異常終了したとき）イベント。
  describe('fireStopFailureEvent', () => {
    // 【補足】エラー種別（'overloaded' など）がマッチャーの値（trigger）とフック入力の error フィールドの両方に使われる。
    // model は内部キー（'provider/internal-key'）ではなく表示名（'Qwen Ultimate'）に変換され、
    // 内部キーがフック入力に漏れないことも確認する。古いフィールド名 error_type は使わない。
    it('uses error as both the matcher value and payload discriminator', async () => {
      mockListModels.mockResolvedValue([
        { key: 'provider/internal-key', displayName: 'Qwen Ultimate' },
      ]);
      const hookConfig = {
        type: HookType.Command,
        command: './notify.sh',
      } as unknown as HookConfig;
      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName.StopFailure,
        hookConfigs: [hookConfig],
        sequential: false,
        asyncHookConfigs: [],
      });
      vi.mocked(mockHookRunner.executeHooksParallel).mockResolvedValue([]);
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue({
        success: true,
        allOutputs: [],
        errors: [],
        totalDuration: 0,
      });

      const controller = new AbortController();
      await hookEventHandler.fireStopFailureEvent(
        'overloaded',
        {
          errorDetails: 'HTTP 529: provider overloaded',
          lastAssistantMessage: 'API Error: provider overloaded',
        },
        controller.signal,
        'provider/internal-key',
      );

      expect(mockHookPlanner.createExecutionPlan).toHaveBeenCalledWith(
        HookEventName.StopFailure,
        { trigger: 'overloaded' },
        true,
      );
      const input = vi.mocked(mockHookRunner.executeHooksParallel).mock
        .calls[0][2] as unknown as Record<string, unknown>;
      expect(
        vi.mocked(mockHookRunner.executeHooksParallel).mock.calls[0][5],
      ).toBe(controller.signal);
      expect(input).toMatchObject({
        hook_event_name: 'StopFailure',
        error: 'overloaded',
        error_details: 'HTTP 529: provider overloaded',
        last_assistant_message: 'API Error: provider overloaded',
        model: 'Qwen Ultimate',
      });
      expect(JSON.stringify(input)).not.toContain('provider/internal-key');
      expect(input).not.toHaveProperty('error_type');
    });
  });

  // 【補足】TeammateIdle（チーム機能で、チームメイトのエージェントが手空きになったとき）イベント。
  // チームメイト名とチーム名がフック入力に入り、マッチ用コンテキストは無し（undefined）。
  describe('fireTeammateIdleEvent', () => {
    it('passes the teammate and team identity to configured hooks', async () => {
      const hookConfig = {
        type: HookType.Command,
        command: './check-idle.sh',
      } as unknown as HookConfig;
      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName.TeammateIdle,
        hookConfigs: [hookConfig],
        sequential: false,
        asyncHookConfigs: [],
      });
      vi.mocked(mockHookRunner.executeHooksParallel).mockResolvedValue([]);
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue({
        success: true,
        allOutputs: [],
        errors: [],
        totalDuration: 0,
      });
      const controller = new AbortController();

      await hookEventHandler.fireTeammateIdleEvent(
        'reviewer',
        'session-hooktest',
        controller.signal,
      );

      expect(mockHookPlanner.createExecutionPlan).toHaveBeenCalledWith(
        HookEventName.TeammateIdle,
        undefined,
        true,
      );
      const input = vi.mocked(mockHookRunner.executeHooksParallel).mock
        .calls[0][2] as unknown as Record<string, unknown>;
      expect(input).toMatchObject({
        hook_event_name: 'TeammateIdle',
        teammate_name: 'reviewer',
        team_name: 'session-hooktest',
      });
      expect(
        vi.mocked(mockHookRunner.executeHooksParallel).mock.calls[0][5],
      ).toBe(controller.signal);
    });
  });

  // 【補足】asyncRewake フック（バックグラウンドで動き、終了コード 2 のときモデルを起こして結果を伝えるフック）の検証。
  // - 終了コード 1（実行前チェックの失敗など）はモデルに通知しない（ノイズになるだけなので）
  // - 終了コード 2（EXIT_CODE_BLOCK）のときだけ通知キュー（enqueuePendingNotification）に積む
  // flushPendingAsyncRewakeHooks() はバックグラウンド実行中の rewake フックの完了を待つ関数で、
  // 非同期処理が終わる前に検証してしまうのを防ぐために呼んでいる。
  describe('asyncRewake preflight failure', () => {
    it('does NOT enqueue rewake notification when hook returns exitCode 1 (preflight failure)', async () => {
      const rewakeHook = {
        type: HookType.Command,
        command: '${QWEN_PLUGIN_ROOT}/missing.py',
        asyncRewake: true,
      } as unknown as HookConfig;

      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName.PreToolUse,
        hookConfigs: [],
        sequential: false,
        asyncHookConfigs: [rewakeHook],
      });
      vi.mocked(mockHookRunner.executeHooksParallel).mockResolvedValue([
        {
          success: false,
          duration: 1,
          hookConfig: rewakeHook,
          eventName: HookEventName.PreToolUse,
          exitCode: 1,
          stderr: 'Plugin directory does not exist: /tmp/missing',
          stdout: '',
          error: new Error('preflight failure'),
        },
      ]);
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue({
        success: true,
        allOutputs: [],
        errors: [],
        totalDuration: 0,
      });

      await hookEventHandler.firePreToolUseEvent('TestTool', {}, 'call-1');
      const { flushPendingAsyncRewakeHooks } = await import(
        './hookEventHandler.js'
      );
      await flushPendingAsyncRewakeHooks();

      expect(mockEnqueuePendingNotification).not.toHaveBeenCalled();
    });

    it('does enqueue rewake notification when hook returns EXIT_CODE_BLOCK (exit code 2)', async () => {
      const rewakeHook = {
        type: HookType.Command,
        command: './blocker.sh',
        asyncRewake: true,
      } as unknown as HookConfig;

      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName.PreToolUse,
        hookConfigs: [],
        sequential: false,
        asyncHookConfigs: [rewakeHook],
      });
      vi.mocked(mockHookRunner.executeHooksParallel).mockResolvedValue([
        {
          success: false,
          duration: 1,
          hookConfig: rewakeHook,
          eventName: HookEventName.PreToolUse,
          exitCode: 2,
          stderr: 'blocked',
          stdout: '',
        },
      ]);
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue({
        success: true,
        allOutputs: [],
        errors: [],
        totalDuration: 0,
      });

      // 【補足】customContextContext.run() で非同期コンテキスト（AsyncLocalStorage）に customContext を載せて発火し、
      // バックグラウンドで後から積まれる通知にも同じ customContext が引き継がれることを確認する。
      const customContext = Object.freeze({ tenant: 'alpha' });
      await customContextContext.run(customContext, () =>
        hookEventHandler.firePreToolUseEvent('TestTool', {}, 'call-1'),
      );
      const { flushPendingAsyncRewakeHooks } = await import(
        './hookEventHandler.js'
      );
      await flushPendingAsyncRewakeHooks();

      expect(mockEnqueuePendingNotification).toHaveBeenCalledTimes(1);
      expect(mockEnqueuePendingNotification).toHaveBeenCalledWith(
        expect.objectContaining({ customContext }),
      );
    });
  });

  // 【補足】UserPromptSubmit（ユーザーがプロンプトを送信した直後）イベント。添付画像の URL（image_urls）と
  // request_set_id は指定されたときだけ含め、無ければキー自体を省く（prompt_id も含めない）。
  describe('fireUserPromptSubmitEvent', () => {
    it('includes optional image_urls in the command hook input', async () => {
      const hookConfig = {
        type: HookType.Command,
        command: './inspect-prompt.sh',
      } as HookConfig;
      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName.UserPromptSubmit,
        hookConfigs: [hookConfig],
        sequential: false,
        asyncHookConfigs: [],
      });
      vi.mocked(mockHookRunner.executeHooksParallel).mockResolvedValue([]);
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue({
        success: true,
        allOutputs: [],
        errors: [],
        totalDuration: 0,
      });

      await hookEventHandler.fireUserPromptSubmitEvent(
        'inspect this',
        undefined,
        ['https://example.com/image.png'],
        'request-set-with-image',
      );

      const input = vi.mocked(mockHookRunner.executeHooksParallel).mock
        .calls[0]?.[2];
      expect(input).toEqual(
        expect.objectContaining({
          hook_event_name: HookEventName.UserPromptSubmit,
          prompt: 'inspect this',
          request_set_id: 'request-set-with-image',
          image_urls: ['https://example.com/image.png'],
        }),
      );
    });

    it('omits image_urls when no images are attached', async () => {
      const hookConfig = {
        type: HookType.Command,
        command: './inspect-prompt.sh',
      } as HookConfig;
      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName.UserPromptSubmit,
        hookConfigs: [hookConfig],
        sequential: false,
        asyncHookConfigs: [],
      });
      vi.mocked(mockHookRunner.executeHooksParallel).mockResolvedValue([]);
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue({
        success: true,
        allOutputs: [],
        errors: [],
        totalDuration: 0,
      });

      await hookEventHandler.fireUserPromptSubmitEvent('text only');

      const input = vi.mocked(mockHookRunner.executeHooksParallel).mock
        .calls[0]?.[2] as unknown as Record<string, unknown>;
      expect(input).not.toHaveProperty('image_urls');
      expect(input).not.toHaveProperty('request_set_id');
      expect(input).not.toHaveProperty('prompt_id');
    });
  });

  // 【補足】once: true のフック（1 回成功したら自動で登録解除されるセッションフック）の検証。
  // HookEventHandler の第 5 引数にフックレジストリ（登録済みフックの管理役）のモックを渡し、
  // どの削除メソッドが呼ばれるかを確認する:
  //   - エージェントコンテキスト外（インラインのスキルから登録されたもの）→ removeInlineSkillSessionHooks(config)
  //   - エージェントコンテキスト内 → removeSessionHook(agentId, config)
  //   - 失敗したフックは削除しない（次回また実行されるように）
  // `mockRegistry as never` は、必要なメソッドだけ持つモックを任意の型として渡すための型チェック回避。
  describe('once hooks', () => {
    const onceConfig = {
      type: HookType.Command,
      command: 'echo once',
      once: true,
    } as unknown as HookConfig;

    // 【補足】指定イベントで once フックが 1 つ成功する計画・実行結果・集約結果をモックに設定するヘルパー。
    const setupSuccessfulOnceHook = (eventName: HookEventName) => {
      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName,
        hookConfigs: [onceConfig],
        sequential: false,
        asyncHookConfigs: [],
      });
      vi.mocked(mockHookRunner.executeHooksParallel).mockResolvedValue([
        {
          success: true,
          hookConfig: onceConfig,
          duration: 1,
        } as unknown as HookExecutionResult,
      ]);
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue({
        success: true,
        allOutputs: [],
        errors: [],
        totalDuration: 0,
      });
    };

    it('removes a successful once hook by config when no agentId is present (inline skill case)', async () => {
      const mockRegistry = {
        removeSessionHook: vi.fn(),
        removeInlineSkillSessionHooks: vi.fn(),
      };
      const handler = new HookEventHandler(
        mockConfig,
        mockHookPlanner,
        mockHookRunner,
        mockHookAggregator,
        mockRegistry as never,
      );
      setupSuccessfulOnceHook(HookEventName.UserPromptSubmit);

      await handler.fireUserPromptSubmitEvent('hi');

      expect(mockRegistry.removeInlineSkillSessionHooks).toHaveBeenCalledWith(
        onceConfig,
      );
      expect(mockRegistry.removeSessionHook).not.toHaveBeenCalled();
    });

    it('removes a successful once hook by agentId inside an agent context', async () => {
      const mockRegistry = {
        removeSessionHook: vi.fn(),
        removeInlineSkillSessionHooks: vi.fn(),
      };
      const handler = new HookEventHandler(
        mockConfig,
        mockHookPlanner,
        mockHookRunner,
        mockHookAggregator,
        mockRegistry as never,
      );
      setupSuccessfulOnceHook(HookEventName.PreToolUse);

      const { runWithAgentContext } = await import('../utils/agentContext.js');
      await runWithAgentContext(
        { agentId: 'a1234', agentType: 'skill-x' },
        () => handler.firePreToolUseEvent('Read', {}, 'call-1'),
      );

      expect(mockRegistry.removeSessionHook).toHaveBeenCalledWith(
        'a1234',
        onceConfig,
      );
      expect(mockRegistry.removeInlineSkillSessionHooks).not.toHaveBeenCalled();
    });

    it('does not remove a once hook that failed', async () => {
      const mockRegistry = {
        removeSessionHook: vi.fn(),
        removeInlineSkillSessionHooks: vi.fn(),
      };
      const handler = new HookEventHandler(
        mockConfig,
        mockHookPlanner,
        mockHookRunner,
        mockHookAggregator,
        mockRegistry as never,
      );
      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName.UserPromptSubmit,
        hookConfigs: [onceConfig],
        sequential: false,
        asyncHookConfigs: [],
      });
      vi.mocked(mockHookRunner.executeHooksParallel).mockResolvedValue([
        {
          success: false,
          hookConfig: onceConfig,
          duration: 1,
        } as unknown as HookExecutionResult,
      ]);
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue({
        success: false,
        allOutputs: [],
        errors: [],
        totalDuration: 0,
      });

      await handler.fireUserPromptSubmitEvent('hi');

      expect(mockRegistry.removeInlineSkillSessionHooks).not.toHaveBeenCalled();
      expect(mockRegistry.removeSessionHook).not.toHaveBeenCalled();
    });
  });
});
