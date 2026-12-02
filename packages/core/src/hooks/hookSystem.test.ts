/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: hookSystem.ts の HookSystem（フック機能全体のファサード）のユニットテスト。
// HookRegistry / HookRunner / HookAggregator / HookPlanner / HookEventHandler / FileChangedWatcher は
// vi.mock() で丸ごとモックし、HookSystem が「何をどの依存に委譲し、結果をどう包むか」だけを検証する。
// 主な検証対象:
//   1. FileChanged フック用のファイル監視（静的パス＝matcher のファイル名、動的パス＝フック出力の
//      watchPaths）の計算・セッション切り替え時の張り直し・終了時の後始末（競合状態を含む）
//   2. コンストラクタの依存組み立て、initialize/reload、設定警告の保持
//   3. fireXxxEvent() 群が引数をそのままハンドラーへ渡し、最終出力をイベント別の出力クラスで包む契約
//   4. Stop/Todo 系など「結果をそのまま返す」メソッドの契約、MessagesProvider の受け渡し
// HookSystem 自体は packages/core/src/config/config.ts で生成される。
import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  type Mock,
} from 'vitest';
import { HookSystem } from './hookSystem.js';
import { HookRegistry } from './hookRegistry.js';
import { HookRunner } from './hookRunner.js';
import { HookAggregator } from './hookAggregator.js';
import { HookPlanner } from './hookPlanner.js';
import { HookEventHandler } from './hookEventHandler.js';
import { SessionHooksManager } from './sessionHooksManager.js';
import {
  HookType,
  HooksConfigSource,
  HookEventName,
  SessionStartSource,
  SessionEndReason,
  PermissionMode,
  AgentType,
  PreCompactTrigger,
  NotificationType,
  type PermissionSuggestion,
  HookPhase,
  DefaultHookOutput,
  PreToolUseHookOutput,
  PostToolUseHookOutput,
  PostToolUseFailureHookOutput,
  UserPromptExpansionHookOutput,
  PostToolBatchHookOutput,
  StopHookOutput,
  PermissionRequestHookOutput,
} from './types.js';
import * as hookOutputs from './types.js';
import type { Config } from '../config/config.js';
import type { AggregatedHookResult } from './hookAggregator.js';
import type { HookOutput } from './types.js';
import path from 'node:path';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { FileChangedWatcher } from './file-changed-watcher.js';
import { applySkillHooks } from '../tools/skill-utils.js';
import { getHookExecutionOwner } from './hook-execution-context.js';
import {
  runWithInvocationContext,
  getInvocationContext,
} from '../utils/invocation-context.js';
import { promptIdContext } from '../utils/promptIdContext.js';

// 【補足】vi.mock('パス') だけを書くと、そのモジュールの export がすべて自動モック（中身の無い vi.fn()）
// になる。下の beforeEach で mockImplementation によりコンストラクタが返すオブジェクトを差し替える。
vi.mock('./hookRegistry.js');
vi.mock('./hookRunner.js');
vi.mock('./hookAggregator.js');
vi.mock('./hookPlanner.js');
vi.mock('./hookEventHandler.js');
vi.mock('./file-changed-watcher.js');

// 【補足】HookEventHandler が返す集約結果（AggregatedHookResult）を作るヘルパー。
// registryEntry はプロジェクト設定由来・有効なコマンドフックのレジストリエントリを作る。
const aggregated = (
  finalOutput?: HookOutput,
  totalDuration = 0,
  success = true,
): AggregatedHookResult => ({
  success,
  allOutputs: [],
  errors: [],
  totalDuration,
  finalOutput,
});
const registryEntry = (eventName: HookEventName) => ({
  config: {
    type: HookType.Command as const,
    command: 'echo test',
    source: HooksConfigSource.Project,
  },
  source: HooksConfigSource.Project,
  eventName,
  enabled: true,
});

/** `fire*` methods HookSystem delegates to the handler method of the same name. （HookSystem が同名のハンドラーメソッドへ委譲する `fire*` メソッド群） */
// 【補足】型レベルの計算: HookSystem と HookEventHandler の両方に存在するキーのうち、
// テンプレートリテラル型 `fire${string}`（"fire" で始まる文字列）に一致するものだけを Extract で取り出す。
// これにより下の fire() ヘルパーは実在するメソッド名しか受け付けず、引数型も自動でチェックされる。
type FireMethod = Extract<
  keyof HookSystem & keyof HookEventHandler,
  `fire${string}`
>;

describe('HookSystem', () => {
  let mockConfig: Config;
  let mockHookRegistry: HookRegistry;
  let mockHookRunner: HookRunner;
  let mockHookAggregator: HookAggregator;
  let mockHookPlanner: HookPlanner;
  let mockHookEventHandler: HookEventHandler;
  let hookSystem: HookSystem;

  // 【補足】各テストの前に、Config と各依存のモックを作り直し、モック化したクラスのコンストラクタが
  // それらを返すよう設定してから HookSystem を生成する。テスト間で状態が漏れないようにするため。
  beforeEach(() => {
    mockConfig = {
      getSessionId: vi.fn().mockReturnValue('test-session-id'),
      isTrustedFolder: vi.fn().mockReturnValue(true),
      isExplicitlyTrustedFolder: vi.fn().mockReturnValue(false),
      getTranscriptPath: vi.fn().mockReturnValue('/test/transcript'),
      getApprovalMode: vi.fn().mockReturnValue('default'),
      getWorkingDir: vi.fn().mockReturnValue('/test/cwd'),
      getAllowedHttpHookUrls: vi.fn().mockReturnValue([]),
      getAllowPrivateNetworkHooks: vi.fn().mockReturnValue(false),
    } as unknown as Config;

    mockHookRegistry = {
      initialize: vi.fn().mockResolvedValue(undefined),
      reloadConfiguredHooks: vi.fn().mockResolvedValue(undefined),
      setHookEnabled: vi.fn(),
      getAllHooks: vi.fn().mockReturnValue([]),
      getHooksForEvent: vi.fn().mockReturnValue([]),
    } as unknown as HookRegistry;

    mockHookRunner = {
      executeHooksSequential: vi.fn(),
      executeHooksParallel: vi.fn(),
    } as unknown as HookRunner;

    mockHookAggregator = {
      aggregateResults: vi.fn(),
    } as unknown as HookAggregator;

    mockHookPlanner = {
      createExecutionPlan: vi.fn(),
    } as unknown as HookPlanner;

    mockHookEventHandler = {
      fireUserPromptSubmitEvent: vi.fn(),
      fireInstructionsLoadedEvent: vi.fn(),
      fireFileChangedEvent: vi.fn(),
      fireUserPromptExpansionEvent: vi.fn(),
      fireStopEvent: vi.fn(),
      fireMessageDisplayEvent: vi.fn(),
      fireSessionStartEvent: vi.fn(),
      fireSessionEndEvent: vi.fn(),
      fireSessionDeleteEvent: vi.fn(),
      firePreToolUseEvent: vi.fn(),
      firePostToolUseEvent: vi.fn(),
      firePostToolUseFailureEvent: vi.fn(),
      firePostToolBatchEvent: vi.fn(),
      firePreCompactEvent: vi.fn(),
      fireNotificationEvent: vi.fn(),
      firePermissionRequestEvent: vi.fn(),
      firePermissionDeniedEvent: vi.fn(),
      fireSubagentStartEvent: vi.fn(),
      fireSubagentStopEvent: vi.fn(),
      fireTodoCreatedEvent: vi.fn(),
      fireTodoCompletedEvent: vi.fn(),
      setMessagesProvider: vi.fn(),
    } as unknown as HookEventHandler;

    vi.mocked(HookRegistry).mockImplementation(() => mockHookRegistry);
    vi.mocked(HookRunner).mockImplementation(() => mockHookRunner);
    vi.mocked(HookAggregator).mockImplementation(() => mockHookAggregator);
    vi.mocked(HookPlanner).mockImplementation(() => mockHookPlanner);
    vi.mocked(HookEventHandler).mockImplementation(() => mockHookEventHandler);
    vi.mocked(FileChangedWatcher).mockImplementation(
      () =>
        ({
          setPaths: vi.fn().mockResolvedValue(undefined),
          close: vi.fn().mockResolvedValue(undefined),
        }) as unknown as FileChangedWatcher,
    );

    hookSystem = new HookSystem(mockConfig);
  });

  /** Resolve the handler's `method` with `result`, then call the same method on the HookSystem. （ハンドラーの `method` が `result` を解決値として返すよう設定し、HookSystem の同名メソッドを呼ぶ） */
  // 【補足】ジェネリクス <M extends FireMethod> で、メソッド名に応じて args と戻り値の型が決まる。
  // Reflect.apply(関数, this, 引数配列) は Java の Method.invoke に近い動的呼び出し。
  const fire = <M extends FireMethod>(
    method: M,
    args: Parameters<HookSystem[M]>,
    result = aggregated(),
  ): ReturnType<HookSystem[M]> => {
    (mockHookEventHandler[method] as Mock).mockResolvedValue(result);
    return Reflect.apply(hookSystem[method], hookSystem, args);
  };
  afterEach(() => vi.restoreAllMocks());

  // 【補足】FileChanged フックのファイル監視の登録・更新・停止を検証するグループ。
  // setPaths(全監視パス, 静的ファイル) の第 1 引数は「動的パス（フック出力の watchPaths）＋静的パス」、
  // 第 2 引数は matcher から導いた静的ファイル（動的パスと重なるものは除く）。
  // ヘルパー: watchOutput = watchPaths を返す SessionStart 出力、start = SessionStart を発火、
  // watcher = 最後に生成された FileChangedWatcher のモックインスタンス。
  // 既定では matcher '.env|.envrc' の FileChanged フックが 1 件登録されている。
  describe('FileChanged registration', () => {
    const watchOutput = (watchPaths: unknown): HookOutput => ({
      hookSpecificOutput: { hookEventName: 'SessionStart', watchPaths },
    });
    const start = (allOutputs: HookOutput[] = []) =>
      fire('fireSessionStartEvent', [SessionStartSource.Startup, 'model'], {
        ...aggregated(),
        allOutputs,
      });
    const watcher = () =>
      vi.mocked(FileChangedWatcher).mock.results.at(-1)!
        .value as FileChangedWatcher;

    beforeEach(() => {
      vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue([
        { ...registryEntry(HookEventName.FileChanged), matcher: '.env|.envrc' },
      ]);
    });

    // 【補足】matcher に既存ディレクトリ名（node_modules）があっても、ディレクトリを再帰監視せず、
    // ファイル（存在しない future.md を含む）だけを静的監視対象にすること。巨大ディレクトリの監視を防ぐ。
    it('does not derive recursive directory watches from static matchers', async () => {
      const directory = mkdtempSync(path.join(tmpdir(), 'hook-static-'));
      try {
        mkdirSync(path.join(directory, 'node_modules'));
        vi.mocked(mockConfig.getWorkingDir).mockReturnValue(directory);
        vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue([
          {
            ...registryEntry(HookEventName.FileChanged),
            matcher: 'node_modules|future.md',
          },
        ]);
        await hookSystem.initialize();
        expect(watcher().setPaths).toHaveBeenCalledWith(
          [path.join(directory, 'future.md')],
          [path.join(directory, 'future.md')],
        );
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });

    it.each([
      '(notes|todo|other)\\.md',
      '^notes|todo.md',
      '(notes)|todo.md',
      '**.md',
      '[abc].env',
      'notes\\|todo\\.md',
    ])('does not derive static paths from regex %s', async (matcher) => {
      // 【補足】正規表現・グロブらしい matcher（括弧・^・*・[]・エスケープ等）からはファイル名を推測せず、
      // 監視インスタンス自体を作らないこと。
      vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue([
        { ...registryEntry(HookEventName.FileChanged), matcher },
      ]);
      await hookSystem.initialize();
      expect(FileChangedWatcher).not.toHaveBeenCalled();
    });

    // 【補足】作業ディレクトリが変わったら静的パスは新しい cwd 基準で解決し直し、フックが明示した
    // 動的パス（/explicit/root）は保持されること。
    it('relocates static paths without losing explicit dynamic roots', async () => {
      await hookSystem.initialize();
      await start([watchOutput(['/explicit/root'])]);
      vi.mocked(mockConfig.getWorkingDir).mockReturnValue('/new/cwd');
      await hookSystem.refreshFileWatchingForWorkingDirectory();
      expect(watcher().setPaths).toHaveBeenLastCalledWith(
        [
          '/explicit/root',
          path.resolve('/new/cwd', '.env'),
          path.resolve('/new/cwd', '.envrc'),
        ],
        [path.resolve('/new/cwd', '.env'), path.resolve('/new/cwd', '.envrc')],
      );
    });

    // 【補足】動的パス（正規化すると /test/cwd/.env）と静的パスが重なる場合、そのファイルは静的ファイル
    // 扱い（第 2 引数）から外れ、動的パスとして扱われること。
    it('gives normalized dynamic paths precedence over static file roles', async () => {
      await start([watchOutput(['/test/cwd/sub/../.env'])]);
      expect(watcher().setPaths).toHaveBeenLastCalledWith(
        [
          '/test/cwd/sub/../.env',
          path.resolve('/test/cwd', '.env'),
          path.resolve('/test/cwd', '.envrc'),
        ],
        [path.resolve('/test/cwd', '.envrc')],
      );
    });

    // 【補足】initialize({ skipFileWatching: true })（起動直後のブートストラップで監視を保留する指定）の後は、
    // cwd 変更の再計算でも監視を開始しないこと。
    it('does not start bootstrap watching during cwd refresh', async () => {
      await hookSystem.initialize({ skipFileWatching: true });
      vi.mocked(mockConfig.getWorkingDir).mockReturnValue('/new/cwd');
      await hookSystem.refreshFileWatchingForWorkingDirectory();
      expect(FileChangedWatcher).not.toHaveBeenCalled();
    });

    // 【補足】通常の initialize() では、SessionStart を待たずに静的パスの監視を開始すること。
    it('starts static paths during initialization without any SessionStart hook', async () => {
      await hookSystem.initialize();
      expect(watcher().setPaths).toHaveBeenCalledWith(
        [
          path.resolve('/test/cwd', '.env'),
          path.resolve('/test/cwd', '.envrc'),
        ],
        [
          path.resolve('/test/cwd', '.env'),
          path.resolve('/test/cwd', '.envrc'),
        ],
      );
      expect(mockHookEventHandler.fireSessionStartEvent).not.toHaveBeenCalled();
    });

    // 【補足】skipFileWatching 時はフックの読み込みだけ行い、reload 後も監視は始めない。
    // その後 SessionStart が発火した時点で初めて監視を開始すること。
    it('loads bootstrap hooks without starting watches, including after reload', async () => {
      await hookSystem.initialize({ skipFileWatching: true });
      await hookSystem.reload();
      expect(mockHookRegistry.initialize).toHaveBeenCalledOnce();
      expect(FileChangedWatcher).not.toHaveBeenCalled();
      await start();
      expect(watcher().setPaths).toHaveBeenCalledWith(
        [
          path.resolve('/test/cwd', '.env'),
          path.resolve('/test/cwd', '.envrc'),
        ],
        [
          path.resolve('/test/cwd', '.env'),
          path.resolve('/test/cwd', '.envrc'),
        ],
      );
    });

    // 【補足】スキル（applySkillHooks）が SessionHooksManager に直接 FileChanged フックを登録・削除したときも、
    // HookSystem が変更を検知して監視パスを更新すること（vi.waitFor で非同期の反映を待つ）。
    it('refreshes static paths when a skill registers directly with the session manager', async () => {
      vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue([]);
      await hookSystem.initialize();
      applySkillHooks(
        {
          getHookSystem: () => hookSystem,
          getSessionId: () => 'test-session-id',
        },
        {
          name: 'watch-topic',
          description: 'Watch topic',
          level: 'user',
          filePath: '/skills/watch-topic/SKILL.md',
          skillRoot: '/skills/watch-topic',
          body: '',
          hooks: {
            FileChanged: [
              {
                matcher: 'topic.md',
                hooks: [{ type: HookType.Command, command: 'echo changed' }],
              },
            ],
          },
        },
      );
      await vi.waitFor(() => {
        expect(watcher().setPaths).toHaveBeenLastCalledWith(
          [path.resolve('/test/cwd', 'topic.md')],
          [path.resolve('/test/cwd', 'topic.md')],
        );
      });
      const manager = hookSystem.getSessionHooksManager();
      const [entry] = manager.getHooksForEvent(
        'test-session-id',
        HookEventName.FileChanged,
      );
      manager.removeHook('test-session-id', entry.hookId);
      await vi.waitFor(() =>
        expect(watcher().setPaths).toHaveBeenLastCalledWith([], []),
      );
    });

    // 【補足】複数フックの出力（allOutputs）のうち、後のフックが watchPaths を持たなくても、
    // 先のフックの watchPaths が採用されること（最終出力 finalOutput だけを見ていないことの確認）。
    it('keeps watchPaths from an earlier output when a later hook only adds context', async () => {
      const context = {
        hookSpecificOutput: {
          hookEventName: 'SessionStart',
          additionalContext: 'context',
        },
      };
      const output = await fire(
        'fireSessionStartEvent',
        [SessionStartSource.Startup, 'model'],
        {
          ...aggregated(context),
          allOutputs: [watchOutput(['/memory']), context],
        },
      );
      expect(output?.hookSpecificOutput?.['additionalContext']).toBe('context');
      expect(watcher().setPaths).toHaveBeenCalledWith(
        [
          '/memory',
          path.resolve('/test/cwd', '.env'),
          path.resolve('/test/cwd', '.envrc'),
        ],
        [
          path.resolve('/test/cwd', '.env'),
          path.resolve('/test/cwd', '.envrc'),
        ],
      );
    });

    // 【補足】有効なリストが複数あれば最後のものを採用し、相対パスを 1 つでも含むリストは丸ごと無視すること。
    it('uses the last valid list and rejects an entire invalid list', async () => {
      await start([
        watchOutput(['/first']),
        watchOutput(['/second']),
        watchOutput(['/partial', 'relative']),
      ]);
      expect(watcher().setPaths).toHaveBeenLastCalledWith(
        [
          '/second',
          path.resolve('/test/cwd', '.env'),
          path.resolve('/test/cwd', '.envrc'),
        ],
        [
          path.resolve('/test/cwd', '.env'),
          path.resolve('/test/cwd', '.envrc'),
        ],
      );
    });

    // 【補足】FileChanged フックが watchPaths: [] を返すと動的パスはクリアされ、静的パスは残ること。
    it('clears dynamic paths with [] while retaining static paths', async () => {
      await start([watchOutput(['/memory'])]);
      await fire('fireFileChangedEvent', ['/memory/topic.md', 'change'], {
        ...aggregated(),
        allOutputs: [
          {
            hookSpecificOutput: {
              hookEventName: 'FileChanged',
              watchPaths: [],
            },
          },
        ],
      });
      expect(watcher().setPaths).toHaveBeenLastCalledWith(
        [
          path.resolve('/test/cwd', '.env'),
          path.resolve('/test/cwd', '.envrc'),
        ],
        [
          path.resolve('/test/cwd', '.env'),
          path.resolve('/test/cwd', '.envrc'),
        ],
      );
    });

    // 【補足】空・'*'・'.*'・'../secret'・'.'・'..' のような全一致やパス指定の matcher を、
    // ワークスペース全体の監視やディレクトリ外の監視として解釈しないこと（セキュリティ・負荷対策）。
    it('does not interpret match-all or path matchers as a workspace scan', async () => {
      vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue(
        ['', '*', '.*', '../secret', '.', '..'].map((matcher) => ({
          ...registryEntry(HookEventName.FileChanged),
          matcher,
        })),
      );
      await start();
      expect(FileChangedWatcher).not.toHaveBeenCalled();
    });

    it.each([
      'remote',
      'sandbox',
      'managed',
      'managed-engine',
      'disabled',
    ] as const)(
      'does not create a local watcher for %s sessions',
      async (kind) => {
        // 【補足】リモート実行環境・シェルサンドボックス・管理フック配送（managedDispatcher）・
        // 管理実行エンジン・全フック無効の各セッションでは、ローカルのファイル監視を作らないこと。
        // Object.assign で mockConfig に後からメソッドを足し、kind に応じた値を返させている。
        Object.assign(mockConfig, {
          getExecutionEnvironment: () => (kind === 'remote' ? {} : undefined),
          getSessionExecutionEngine: () =>
            kind === 'managed-engine' ? 'managed' : undefined,
          getShellExecutionSandbox: () => (kind === 'sandbox' ? {} : undefined),
          getDisableAllHooks: () => kind === 'disabled',
        });
        if (kind === 'managed')
          hookSystem = new HookSystem(mockConfig, {
            hasHooksForEvent: () => true,
            execute: async () => aggregated(),
          });
        await start([watchOutput(['/memory'])]);
        expect(FileChangedWatcher).not.toHaveBeenCalled();
      },
    );

    // 【補足】監視コールバックは、呼び出し時の非同期コンテキスト（AsyncLocalStorage による
    // invocation context / promptId）を引き継がず、監視を張ったセッションを所有者として FileChanged を
    // 発火すること。別セッション・古いプロンプトの文脈を持ったまま呼んでも、ハンドラー内では
    // 所有者 = このセッション、invocation/promptId = undefined になることを確認する。
    it('binds observed changes to the listening session without a stale prompt or invocation', async () => {
      await start([watchOutput(['/memory'])]);
      const observations: unknown[] = [];
      vi.mocked(mockHookEventHandler.fireFileChangedEvent).mockImplementation(
        async () => {
          observations.push(
            getHookExecutionOwner(),
            getInvocationContext(),
            promptIdContext.getStore(),
          );
          return aggregated();
        },
      );
      const callback = vi.mocked(FileChangedWatcher).mock.calls[0][0];
      await runWithInvocationContext(
        { version: 1, sessionId: 'other', promptId: 'old' },
        () =>
          promptIdContext.run('old', () =>
            callback('/memory/topic.md', 'add', new AbortController().signal),
          ),
      );
      expect(observations).toEqual([
        {
          runtimeId: hookSystem.runtimeId,
          sessionId: 'test-session-id',
          agentId: null,
        },
        undefined,
        undefined,
      ]);
    });

    // 【補足】close() 後は監視を破棄し、その後に SessionStart が来ても新しい監視を作らないこと。
    it('disposes the watcher and does not restart after shutdown', async () => {
      await start([watchOutput(['/memory'])]);
      const active = watcher();
      await hookSystem.close();
      await start([watchOutput(['/later'])]);
      expect(active.close).toHaveBeenCalledOnce();
      expect(FileChangedWatcher).toHaveBeenCalledOnce();
    });

    // 【補足】フックを無効化（setHookEnabled false）または reload して FileChanged フックが無くなったら、
    // 監視パスを空にすること。
    it('drops static registrations on disable and reload', async () => {
      await start();
      vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue([]);
      hookSystem.setHookEnabled('test-hook', false);
      await vi.waitFor(() =>
        expect(watcher().setPaths).toHaveBeenLastCalledWith([], []),
      );
      await hookSystem.reload();
      expect(watcher().setPaths).toHaveBeenLastCalledWith([], []);
    });

    // 【補足】セッション ID が変わった（/clear 等によるセッション切り替え）ら古い監視を閉じて新しく作り直し、
    // 旧セッションの動的パス（/old-memory）は引き継がないこと。
    it('rebinds the watcher on session rotation and discards outgoing dynamic paths', async () => {
      await start([watchOutput(['/old-memory'])]);
      const oldWatcher = watcher();
      vi.mocked(mockConfig.getSessionId).mockReturnValue('new-session');
      await start();
      expect(oldWatcher.close).toHaveBeenCalledOnce();
      expect(FileChangedWatcher).toHaveBeenCalledTimes(2);
      expect(watcher().setPaths).toHaveBeenCalledWith(
        [
          path.resolve('/test/cwd', '.env'),
          path.resolve('/test/cwd', '.envrc'),
        ],
        [
          path.resolve('/test/cwd', '.env'),
          path.resolve('/test/cwd', '.envrc'),
        ],
      );
    });

    it.each(['reload', 'skill', 'enable', 'cwd'] as const)(
      'starts later FileChanged hooks after session rotation through %s',
      async (refresh) => {
        // 【補足】SessionEnd → 新セッションへ切り替わった後、FileChanged フックが reload / スキル登録 /
        // 有効化 / cwd 変更のいずれの経路で追加されても、SessionStart を待たずに監視が始まること。
        vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue([]);
        await hookSystem.initialize();
        await fire('fireSessionEndEvent', [SessionEndReason.Clear]);
        vi.mocked(mockConfig.getSessionId).mockReturnValue('new-session');

        if (refresh === 'skill') {
          hookSystem
            .getSessionHooksManager()
            .addSessionHook(
              'new-session',
              HookEventName.FileChanged,
              'notes.md',
              { type: HookType.Command, command: 'echo changed' },
            );
        } else {
          vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue([
            {
              ...registryEntry(HookEventName.FileChanged),
              matcher: 'notes.md',
            },
          ]);
          if (refresh === 'reload') await hookSystem.reload();
          if (refresh === 'enable')
            hookSystem.setHookEnabled('test-hook', true);
          if (refresh === 'cwd')
            await hookSystem.refreshFileWatchingForWorkingDirectory();
        }

        await vi.waitFor(() => {
          expect(FileChangedWatcher).toHaveBeenCalledOnce();
          expect(watcher().setPaths).toHaveBeenCalledWith(
            [path.resolve('/test/cwd', 'notes.md')],
            [path.resolve('/test/cwd', 'notes.md')],
          );
        });
        expect(
          mockHookEventHandler.fireSessionStartEvent,
        ).not.toHaveBeenCalled();
      },
    );

    // 【補足】競合状態のテスト。旧セッションの FileChanged 実行中（Promise を未解決のまま保持）に
    // セッションが切り替わって reload された場合、遅れて返ってきた旧結果の watchPaths を新しい監視に
    // 反映しないこと。`let finish!:` の `!` は「後で必ず代入される」と型検査に伝える明確な代入アサーション。
    it('rebinds on reload without SessionEnd and ignores outgoing FileChanged results', async () => {
      await start([watchOutput(['/old-memory'])]);
      const outgoing = watcher();
      let finish!: (result: AggregatedHookResult) => void;
      vi.mocked(mockHookEventHandler.fireFileChangedEvent).mockReturnValue(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      const changed = hookSystem.fireFileChangedEvent(
        '/old-memory/topic.md',
        'change',
      );
      vi.mocked(mockConfig.getSessionId).mockReturnValue('new-session');
      await hookSystem.reload();
      finish({
        ...aggregated(),
        allOutputs: [
          {
            hookSpecificOutput: {
              hookEventName: 'FileChanged',
              watchPaths: ['/outgoing-result'],
            },
          },
        ],
      });
      await changed;

      expect(outgoing.close).toHaveBeenCalledOnce();
      expect(outgoing.setPaths).toHaveBeenCalledOnce();
      expect(FileChangedWatcher).toHaveBeenCalledTimes(2);
      expect(watcher().setPaths).toHaveBeenCalledOnce();
      expect(watcher().setPaths).toHaveBeenLastCalledWith(
        [
          path.resolve('/test/cwd', '.env'),
          path.resolve('/test/cwd', '.envrc'),
        ],
        [
          path.resolve('/test/cwd', '.env'),
          path.resolve('/test/cwd', '.envrc'),
        ],
      );
    });

    // 【補足】SessionEnd 後、セッション ID が切り替わる前にフック構成が変わっても（reload・cwd 変更・
    // 有効化・セッションフック追加）、終了済みセッションの監視を再開しないこと。
    // setImmediate を待つのは、バックグラウンドの再計算が走り切るのを 1 ティック待つため。
    it('keeps the ended session stopped when hooks change before rotation', async () => {
      await start();
      const outgoing = watcher();
      await fire('fireSessionEndEvent', [SessionEndReason.Clear]);
      await hookSystem.reload();
      await hookSystem.refreshFileWatchingForWorkingDirectory();
      hookSystem.setHookEnabled('test-hook', true);
      hookSystem
        .getSessionHooksManager()
        .addSessionHook(
          'test-session-id',
          HookEventName.FileChanged,
          'notes.md',
          { type: HookType.Command, command: 'echo changed' },
        );
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(outgoing.close).toHaveBeenCalledOnce();
      expect(outgoing.setPaths).toHaveBeenCalledOnce();
      expect(FileChangedWatcher).toHaveBeenCalledOnce();
    });

    // 【補足】skipFileWatching の指定は、セッション切り替えや reload を経ても解除されないこと。
    it('keeps bootstrap optout across session rotation and later hook reload', async () => {
      await hookSystem.initialize({ skipFileWatching: true });
      await fire('fireSessionEndEvent', [SessionEndReason.Clear]);
      vi.mocked(mockConfig.getSessionId).mockReturnValue('new-session');
      await hookSystem.reload();
      expect(FileChangedWatcher).not.toHaveBeenCalled();
    });

    // 【補足】競合状態のテスト。旧監視の close() 完了待ちの間に新セッションが SessionEnd した場合、
    // close 完了後にその終了済みセッション用の監視を作らないこと。
    it('does not arm a session ended while its outgoing watcher is closing', async () => {
      await start();
      let finish!: () => void;
      vi.mocked(watcher().close).mockReturnValue(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      vi.mocked(mockConfig.getSessionId).mockReturnValue('new-session');
      const reloaded = hookSystem.reload();
      await vi.waitFor(() => expect(watcher().close).toHaveBeenCalledOnce());
      const ended = fire('fireSessionEndEvent', [SessionEndReason.Clear]);
      finish();
      await Promise.all([reloaded, ended]);
      expect(FileChangedWatcher).toHaveBeenCalledOnce();
    });

    // 【補足】競合状態のテスト。SessionStart の実行中に SessionEnd が来て、その後 SessionStart が
    // watchPaths 付きで完了しても、終了済みセッションの監視を再開しないこと（reload 後も同様）。
    it('does not rearm a session when its pending SessionStart finishes after SessionEnd', async () => {
      vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue([]);
      await hookSystem.initialize();
      let finish!: (result: AggregatedHookResult) => void;
      vi.mocked(mockHookEventHandler.fireSessionStartEvent).mockReturnValue(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      const started = hookSystem.fireSessionStartEvent(
        SessionStartSource.Startup,
        'model',
      );
      await vi.waitFor(() =>
        expect(
          mockHookEventHandler.fireSessionStartEvent,
        ).toHaveBeenCalledOnce(),
      );
      await fire('fireSessionEndEvent', [SessionEndReason.Clear]);
      vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue([
        { ...registryEntry(HookEventName.FileChanged), matcher: 'notes.md' },
      ]);
      finish({ ...aggregated(), allOutputs: [watchOutput(['/ended-memory'])] });
      await started;
      await hookSystem.reload();
      expect(FileChangedWatcher).not.toHaveBeenCalled();
    });

    // 【補足】中断済みの AbortSignal 付きで SessionStart を発火しても、終了済みの監視は再開しないこと。
    it('does not resume ended watching after an aborted SessionStart', async () => {
      await start();
      await fire('fireSessionEndEvent', [SessionEndReason.Clear]);
      const controller = new AbortController();
      controller.abort();
      await fire('fireSessionStartEvent', [
        SessionStartSource.Clear,
        'model',
        undefined,
        undefined,
        controller.signal,
      ]);
      await hookSystem.reload();
      expect(FileChangedWatcher).toHaveBeenCalledOnce();
    });

    // 【補足】競合状態のテスト。旧セッションの SessionStart が新セッションの開始後に完了しても、
    // 新しい監視を閉じたり旧 watchPaths で上書きしたりしないこと。
    it('ignores an outgoing SessionStart that finishes after the replacement starts', async () => {
      await start();
      let finish!: (result: AggregatedHookResult) => void;
      vi.mocked(mockHookEventHandler.fireSessionStartEvent).mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      const outgoing = hookSystem.fireSessionStartEvent(
        SessionStartSource.Clear,
        'model',
      );
      await vi.waitFor(() =>
        expect(
          mockHookEventHandler.fireSessionStartEvent,
        ).toHaveBeenCalledTimes(2),
      );
      vi.mocked(mockConfig.getSessionId).mockReturnValue('new-session');
      await start();
      const replacement = watcher();
      finish({
        ...aggregated(),
        allOutputs: [watchOutput(['/outgoing-memory'])],
      });
      await outgoing;

      expect(FileChangedWatcher).toHaveBeenCalledTimes(2);
      expect(replacement.close).not.toHaveBeenCalled();
      expect(replacement.setPaths).toHaveBeenCalledOnce();
    });

    // 【補足】競合状態のテスト。旧セッションの SessionEnd が新セッション開始後に遅れて完了しても、
    // 閉じるのは旧監視だけで、新しい監視は閉じないこと。
    it('does not close the replacement watcher when an outgoing SessionEnd completes late', async () => {
      await start();
      const oldWatcher = watcher();
      let finish!: (value: AggregatedHookResult) => void;
      vi.mocked(mockHookEventHandler.fireSessionEndEvent).mockReturnValue(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      const ended = hookSystem.fireSessionEndEvent(SessionEndReason.Clear);
      vi.mocked(mockConfig.getSessionId).mockReturnValue('new-session');
      await start();
      const replacement = watcher();
      finish(aggregated());
      await ended;
      expect(oldWatcher.close).toHaveBeenCalledOnce();
      expect(replacement.close).not.toHaveBeenCalled();
    });

    // 【補足】SessionEnd が始めた監視の close() が未完了のまま HookSystem.close() が呼ばれた場合、
    // close() はその後始末の完了まで待つこと（プロセス終了時に監視が残らないようにするため）。
    it('awaits watcher cleanup already started by SessionEnd when closed again', async () => {
      await start();
      let finish!: () => void;
      vi.mocked(watcher().close).mockReturnValue(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      vi.mocked(mockHookEventHandler.fireSessionEndEvent).mockResolvedValue(
        aggregated(),
      );
      const ended = hookSystem.fireSessionEndEvent(SessionEndReason.Clear);
      let closed = false;
      const shutdown = hookSystem.close().then(() => {
        closed = true;
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(closed).toBe(false);
      finish();
      await Promise.all([ended, shutdown]);
      expect(closed).toBe(true);
    });
  });

  // 【補足】コンストラクタが各依存を正しい引数で生成すること（HookEventHandler へは
  // SessionHooksManager・runtimeId などを渡す）を検証する。
  describe('constructor', () => {
    it('should create instance with all dependencies', () => {
      expect(HookRegistry).toHaveBeenCalledWith(mockConfig, {
        emitFeedback: expect.any(Function),
      });
      expect(HookRunner).toHaveBeenCalled();
      expect(HookAggregator).toHaveBeenCalled();
      expect(HookPlanner).toHaveBeenCalledWith(mockHookRegistry);
      expect(HookEventHandler).toHaveBeenCalledWith(
        mockConfig,
        mockHookPlanner,
        mockHookRunner,
        mockHookAggregator,
        expect.any(SessionHooksManager),
        undefined,
        hookSystem.runtimeId,
        undefined,
      );
    });
  });

  describe('initialize', () => {
    it('should initialize hook registry', async () => {
      await hookSystem.initialize();
      expect(mockHookRegistry.initialize).toHaveBeenCalled();
    });
  });

  describe('reload', () => {
    it('should reload configured hooks', async () => {
      await hookSystem.reload();
      expect(mockHookRegistry.reloadConfiguredHooks).toHaveBeenCalled();
    });

    // 【補足】設定警告は最新の読み込み分だけを保持し（前回分は捨てる）、同一メッセージは重複排除されること。
    // HookRegistry のコンストラクタ第 2 引数（emitFeedback を持つオブジェクト）をモックの呼び出し履歴から取り出して使う。
    it('keeps only the configuration warnings of the latest load', async () => {
      const emitter = vi.mocked(HookRegistry).mock.calls.at(-1)![1]!;
      vi.mocked(mockHookRegistry.initialize).mockImplementation(async () => {
        emitter.emitFeedback('warning', 'old');
        emitter.emitFeedback('warning', 'old');
      });
      vi.mocked(mockHookRegistry.reloadConfiguredHooks).mockImplementation(
        async () => emitter.emitFeedback('warning', 'new'),
      );

      await hookSystem.initialize();
      expect(hookSystem.getConfigWarnings()).toEqual(['old']);
      await hookSystem.reload();
      expect(hookSystem.getConfigWarnings()).toEqual(['new']);
    });
  });

  describe('getEventHandler', () => {
    it('should return the hook event handler', () => {
      expect(hookSystem.getEventHandler()).toBe(mockHookEventHandler);
    });
  });

  describe('getRegistry', () => {
    it('should return the hook registry', () => {
      expect(hookSystem.getRegistry()).toBe(mockHookRegistry);
    });
  });

  describe('setHookEnabled', () => {
    it('should enable a hook', () => {
      hookSystem.setHookEnabled('test-hook', true);
      expect(mockHookRegistry.setHookEnabled).toHaveBeenCalledWith(
        'test-hook',
        true,
      );
    });

    it('should disable a hook', () => {
      hookSystem.setHookEnabled('test-hook', false);
      expect(mockHookRegistry.setHookEnabled).toHaveBeenCalledWith(
        'test-hook',
        false,
      );
    });
  });

  describe('getAllHooks', () => {
    it('should return all registered hooks', () => {
      const mockHooks = [registryEntry(HookEventName.PreToolUse)];
      vi.mocked(mockHookRegistry.getAllHooks).mockReturnValue(mockHooks);

      expect(hookSystem.getAllHooks()).toEqual(mockHooks);
      expect(mockHookRegistry.getAllHooks).toHaveBeenCalled();
    });
  });

  // 【補足】信頼ゲート付き（trustGated）のスキルフックは、フォルダーが明示的に信頼されているときだけ
  // hasHooksMatchingTool() で一致とみなされること。
  it('matches project skill hooks only while explicitly trusted', () => {
    hookSystem
      .getSessionHooksManager()
      .addSessionHook(
        'test-session-id',
        HookEventName.PreToolUse,
        'Bash',
        { type: HookType.Command, command: 'echo check' },
        { trustGated: true },
      );
    expect(
      hookSystem.hasHooksMatchingTool(HookEventName.PreToolUse, 'Bash'),
    ).toBe(false);
    vi.mocked(mockConfig.isExplicitlyTrustedFolder).mockReturnValue(true);
    expect(
      hookSystem.hasHooksMatchingTool(HookEventName.PreToolUse, 'Bash'),
    ).toBe(true);
  });

  describe('hasHooksForEvent', () => {
    it('should return false when no hooks are registered for the event', () => {
      vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue([]);

      expect(hookSystem.hasHooksForEvent('Stop')).toBe(false);
      expect(mockHookRegistry.getHooksForEvent).toHaveBeenCalledWith('Stop');
    });

    it('should return true when hooks are registered for the event', () => {
      vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue([
        registryEntry(HookEventName.Stop),
      ]);

      expect(hookSystem.hasHooksForEvent('Stop')).toBe(true);
    });

    it.each([
      ['UserPromptSubmit'],
      ['UserPromptExpansion'],
      ['SessionEnd'],
      ['SessionDelete'],
    ])('should check the correct event name for %s', (eventName) => {
      vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue([]);

      hookSystem.hasHooksForEvent(eventName);

      expect(mockHookRegistry.getHooksForEvent).toHaveBeenCalledWith(eventName);
    });

    it('returns true when only a session function hook is registered', () => {
      vi.mocked(mockHookRegistry.getHooksForEvent).mockReturnValue([]);
      const sessionId = 'sess-1';
      hookSystem.addFunctionHook(
        sessionId,
        HookEventName.Stop,
        '',
        async () => ({ continue: true }),
        'error',
      );
      // Without a sessionId, hasHooksForEvent still finds it across any session.
      // sessionId を指定しなくても、hasHooksForEvent はどのセッションのフックでも見つける。
      expect(hookSystem.hasHooksForEvent('Stop')).toBe(true);
      // With the correct sessionId.
      // 正しい sessionId を指定した場合。
      expect(hookSystem.hasHooksForEvent('Stop', sessionId)).toBe(true);
      // With a different sessionId.
      // 別の sessionId を指定した場合（見つからない）。
      expect(hookSystem.hasHooksForEvent('Stop', 'other-session')).toBe(false);
    });
  });

  // 【補足】ここから下は fireXxxEvent() の「契約（contract）」をテーブル駆動で検証する。
  // OutputMethod = 最終出力を createHookOutput() でイベント別出力クラスに包んで返すメソッド群
  // （結果をそのまま返す Stop/MessageDisplay/Todo 系などを Exclude で除外）。
  // OutputContract はマップ型 `{ [M in X]: {...} }[X]` で「メソッドごとに args の型が異なる
  // オブジェクト」のユニオン型を作る書き方。各要素は:
  //   method/event/outputType = メソッド名・対応イベント・期待する出力クラス
  //   args = 全引数を指定した呼び出し、required = 必須引数のみの呼び出し、
  //   defaults = required で省略した引数がハンドラーへ渡るときの既定値
  // `satisfies OutputContract[]` は配列の推論型を保ったまま型適合だけを検査する構文。
  const signal = new AbortController().signal;
  const input = { command: 'ls -la' };
  const response = { output: 'file1.txt\nfile2.txt' };
  const suggestions: PermissionSuggestion[] = [
    { type: 'toolAlwaysAllow', tool: 'Bash' },
  ];
  const toolCalls = [
    {
      tool_name: 'read_file',
      tool_input: { path: 'README.md' },
      tool_use_id: 'call-1',
      status: 'success' as const,
      tool_response: { output: 'contents' },
    },
  ];
  type OutputMethod = Exclude<
    FireMethod,
    | 'fireStopEvent'
    | 'fireMessageDisplayEvent'
    | 'fireTodoCreatedEvent'
    | 'fireTodoCompletedEvent'
    | 'fireStopFailureEvent'
    | 'firePostCompactEvent'
  >;
  type OutputContract = {
    [M in OutputMethod]: {
      method: M;
      event: HookEventName;
      outputType: typeof DefaultHookOutput;
      args: Parameters<HookSystem[M]>;
      required: Parameters<HookSystem[M]>;
      defaults: unknown[];
    };
  }[OutputMethod];
  const outputContracts = [
    {
      method: 'fireUserPromptSubmitEvent',
      event: HookEventName.UserPromptSubmit,
      outputType: DefaultHookOutput,
      args: [
        'model prompt',
        signal,
        'submitted prompt',
        { session_id: 'sender', cwd: '/workspace/a' },
      ],
      required: ['test prompt'],
      defaults: [undefined, undefined, undefined],
    },
    {
      method: 'fireInstructionsLoadedEvent',
      event: HookEventName.InstructionsLoaded,
      outputType: DefaultHookOutput,
      args: [
        '/repo/QWEN.md',
        'local',
        'include',
        {
          triggerFilePath: '/repo/src/app.ts',
          parentFilePath: '/repo/QWEN.md',
        },
        signal,
      ],
      required: ['/repo/QWEN.md', 'project', 'session_start'],
      defaults: [{}, undefined],
    },
    {
      method: 'fireUserPromptExpansionEvent',
      event: HookEventName.UserPromptExpansion,
      outputType: UserPromptExpansionHookOutput,
      args: ['goal', 'write tests', 'expanded prompt', signal],
      required: ['goal', '', 'expanded prompt'],
      defaults: [undefined],
    },
    {
      method: 'fireSessionStartEvent',
      event: HookEventName.SessionStart,
      outputType: DefaultHookOutput,
      args: [
        SessionStartSource.Clear,
        'claude-3',
        PermissionMode.AutoEdit,
        AgentType.Custom,
        signal,
      ],
      required: [SessionStartSource.Startup, 'gpt-4'],
      defaults: [undefined, undefined, undefined],
    },
    {
      method: 'fireSessionEndEvent',
      event: HookEventName.SessionEnd,
      outputType: DefaultHookOutput,
      args: [SessionEndReason.Other, signal],
      required: [SessionEndReason.Other],
      defaults: [undefined],
    },
    {
      method: 'fireSessionDeleteEvent',
      event: HookEventName.SessionDelete,
      outputType: DefaultHookOutput,
      args: ['deleted-id', signal],
      required: ['deleted-id'],
      defaults: [undefined],
    },
    {
      method: 'firePreToolUseEvent',
      event: HookEventName.PreToolUse,
      outputType: PreToolUseHookOutput,
      args: [
        'Bash',
        input,
        'toolu-pre',
        PermissionMode.Yolo,
        signal,
        'call-pre',
      ],
      required: ['Bash', input, 'toolu-default', PermissionMode.Default],
      defaults: [undefined, undefined],
    },
    {
      method: 'firePostToolUseEvent',
      event: HookEventName.PostToolUse,
      outputType: PostToolUseHookOutput,
      args: [
        'Bash',
        input,
        response,
        'toolu-post',
        PermissionMode.Plan,
        signal,
        'call-post',
        57,
      ],
      required: [
        'Bash',
        input,
        response,
        'toolu-default',
        PermissionMode.Default,
      ],
      defaults: [undefined, undefined, undefined],
    },
    {
      method: 'firePostToolUseFailureEvent',
      event: HookEventName.PostToolUseFailure,
      outputType: PostToolUseFailureHookOutput,
      args: [
        'toolu-failed',
        'Bash',
        input,
        'Permission denied',
        true,
        PermissionMode.Yolo,
        signal,
        'call-failed',
        83,
      ],
      required: ['toolu-default', 'Bash', input, 'Error occurred'],
      defaults: [undefined, undefined, undefined, undefined, undefined],
    },
    {
      method: 'firePostToolBatchEvent',
      event: HookEventName.PostToolBatch,
      outputType: PostToolBatchHookOutput,
      args: [toolCalls, PermissionMode.AutoEdit, signal],
      required: [toolCalls],
      defaults: [PermissionMode.Default, undefined],
    },
    {
      method: 'firePreCompactEvent',
      event: HookEventName.PreCompact,
      outputType: DefaultHookOutput,
      args: [
        PreCompactTrigger.Manual,
        'Custom compression instructions',
        signal,
      ],
      required: [PreCompactTrigger.Auto],
      defaults: ['', undefined],
    },
    {
      method: 'fireNotificationEvent',
      event: HookEventName.Notification,
      outputType: DefaultHookOutput,
      args: [
        'Dialog shown to user',
        NotificationType.ElicitationDialog,
        'Dialog',
        signal,
      ],
      required: ['Authentication successful', NotificationType.AuthSuccess],
      defaults: [undefined, undefined],
    },
    {
      method: 'firePermissionRequestEvent',
      event: HookEventName.PermissionRequest,
      outputType: PermissionRequestHookOutput,
      args: ['Bash', input, PermissionMode.Yolo, suggestions, signal],
      required: ['ReadFile', { file_path: '/test.txt' }, PermissionMode.Plan],
      defaults: [undefined, undefined],
    },
    {
      method: 'firePermissionDeniedEvent',
      event: HookEventName.PermissionDenied,
      outputType: DefaultHookOutput,
      args: [
        'Bash',
        input,
        'toolu-denied',
        'classifier_blocked',
        signal,
        'call-denied',
      ],
      required: [
        'ReadFile',
        { path: '/secret.txt' },
        'toolu-default',
        'classifier_unavailable',
      ],
      defaults: [undefined, undefined],
    },
    {
      method: 'fireSubagentStartEvent',
      event: HookEventName.SubagentStart,
      outputType: DefaultHookOutput,
      args: ['agent-456', AgentType.Bash, PermissionMode.Yolo, signal],
      required: ['agent-123', 'code-reviewer', PermissionMode.Default],
      defaults: [undefined],
    },
    {
      method: 'fireSubagentStopEvent',
      event: HookEventName.SubagentStop,
      outputType: StopHookOutput,
      args: [
        'agent-456',
        'qwen-tester',
        '/transcript/path.jsonl',
        'last message from agent',
        true,
        PermissionMode.Plan,
        signal,
      ],
      required: [
        'agent-123',
        'code-reviewer',
        '/path/transcript.jsonl',
        'Final output from subagent',
        false,
        PermissionMode.Default,
      ],
      defaults: [undefined],
    },
  ] satisfies OutputContract[];

  describe.each(outputContracts)(
    '$method',
    ({ method, event, outputType, args, required, defaults }) => {
      // 【補足】全引数がそのままハンドラーへ渡り、最終出力が createHookOutput(event, ...) で
      // イベント別の出力クラスに包まれること。additionalContext は HTML エスケープされて返る
      // （'<context>' → '&lt;context&gt;'。プロンプトへの注入でタグとして解釈されないようにするため）。
      it('forwards every argument and wraps the final output for this event', async () => {
        const factory = vi.spyOn(hookOutputs, 'createHookOutput');
        const finalOutput: HookOutput = {
          continue: true,
          decision: 'block',
          reason: 'Blocked by policy',
          systemMessage: 'Hook status',
          hookSpecificOutput: {
            hookEventName: event,
            additionalContext: '<context>',
          },
        };
        const result = await fire(method, args, aggregated(finalOutput, 50));
        expect(mockHookEventHandler[method]).toHaveBeenCalledExactlyOnceWith(
          ...args,
        );
        expect(factory).toHaveBeenCalledExactlyOnceWith(event, finalOutput);
        expect(result?.constructor).toBe(outputType);
        expect(result).toMatchObject(finalOutput);
        expect(result?.hookSpecificOutput).toBe(finalOutput.hookSpecificOutput);
        expect(result?.isBlockingDecision()).toBe(true);
        expect(result?.getEffectiveReason()).toBe('Blocked by policy');
        expect(result?.getAdditionalContext()).toBe('&lt;context&gt;');
      });

      // 【補足】省略した引数は既定値（defaults）で補ってハンドラーに渡し、最終出力が無ければ undefined を返すこと。
      it('forwards omitted-argument defaults and returns undefined without final output', async () => {
        const result = await fire(method, required);
        expect(mockHookEventHandler[method]).toHaveBeenCalledExactlyOnceWith(
          ...required,
          ...defaults,
        );
        expect(result).toBeUndefined();
      });
    },
  );

  // 【補足】イベント別出力クラスが持つ意味づけ（deny 判定、既定値、エスケープ、停止判定など）を個別に検証する。
  describe('output semantics', () => {
    it('preserves deny decisions and additional context for PreToolUse', async () => {
      const result = await fire(
        'firePreToolUseEvent',
        ['Bash', input, 'toolu-deny', PermissionMode.Default],
        aggregated({
          decision: 'deny',
          reason: 'Permission denied by policy',
          hookSpecificOutput: {
            additionalContext: 'Tool execution monitored for security',
          },
        }),
      );
      expect(result?.isBlockingDecision()).toBe(true);
      expect(result?.getEffectiveReason()).toBe('Permission denied by policy');
      expect((result as PreToolUseHookOutput).getPermissionDecision()).toBe(
        'deny',
      );
      expect(result?.getAdditionalContext()).toBe(
        'Tool execution monitored for security',
      );
    });

    // 【補足】PostToolUse 出力は decision/reason が未指定なら 'allow' / 'No reason provided' を補うこと。
    it('preserves the system message and supplies PostToolUse defaults', async () => {
      const result = await fire(
        'firePostToolUseEvent',
        ['Bash', input, response, 'toolu-post', PermissionMode.Default],
        aggregated({ systemMessage: 'Tool executed successfully' }),
      );
      expect(result?.systemMessage).toBe('Tool executed successfully');
      expect(result?.decision).toBe('allow');
      expect(result?.reason).toBe('No reason provided');
    });

    it('escapes ampersands in UserPromptExpansion context', async () => {
      const result = await fire(
        'fireUserPromptExpansionEvent',
        ['goal', '', 'prompt'],
        aggregated({ hookSpecificOutput: { additionalContext: 'A & <B>' } }),
      );
      expect(result?.getAdditionalContext()).toBe('A &amp; &lt;B&gt;');
    });

    // 【補足】PostToolBatch は continue: true でも decision: 'block' なら実行を止める（shouldStopExecution）こと。
    it('stops PostToolBatch when its decision blocks despite continue being true', async () => {
      const result = await fire(
        'firePostToolBatchEvent',
        [toolCalls],
        aggregated({ continue: true, decision: 'block' }),
      );
      expect(result?.shouldStopExecution()).toBe(true);
    });

    // 【補足】PermissionRequest の decision オブジェクトは同一参照のまま取り出せること。最終出力が無い場合や
    // フックがエラーを返した場合は undefined（＝フックによる判断なし）になること。
    it('preserves permission decisions, absent outputs and hook errors', async () => {
      const args: Parameters<HookSystem['firePermissionRequestEvent']> = [
        'Bash',
        input,
        PermissionMode.Default,
      ];
      const decision = { behavior: 'allow' as const };
      const result = await fire(
        'firePermissionRequestEvent',
        args,
        aggregated({ hookSpecificOutput: { decision } }),
      );
      expect(
        (result as PermissionRequestHookOutput).getPermissionDecision(),
      ).toBe(decision);
      expect(
        await fire(
          'firePermissionRequestEvent',
          args,
          aggregated(undefined, 100, false),
        ),
      ).toBeUndefined();
      expect(
        await fire('firePermissionRequestEvent', args, {
          ...aggregated(undefined, 100, false),
          errors: [new Error('PermissionRequest hook error')],
        }),
      ).toBeUndefined();
    });

    // 【補足】PermissionDenied の出力は汎用の DefaultHookOutput で包み、permissionDecision を
    // PreToolUse のように decision へ変換しないこと。
    it('preserves PermissionDenied fields without interpreting them as PreToolUse', async () => {
      const finalOutput = {
        hookSpecificOutput: {
          hookEventName: 'PermissionDenied',
          permissionDecision: 'deny',
          permissionDecisionReason: 'policy denied',
        },
      };
      const result = await fire(
        'firePermissionDeniedEvent',
        ['Bash', input, 'toolu-denied', 'classifier_blocked'],
        aggregated(finalOutput),
      );
      expect(result?.constructor).toBe(DefaultHookOutput);
      expect(result?.hookSpecificOutput).toEqual({
        hookEventName: 'PermissionDenied',
        permissionDecision: 'deny',
        permissionDecisionReason: 'policy denied',
      });
      expect(result?.decision).toBeUndefined();
    });

    // 【補足】SubagentStop は StopHookOutput で包まれ、allow なら非ブロック、stopReason には
    // "Stop hook feedback:\n" の接頭辞が付くこと。
    it('allows SubagentStop and exposes its stop-specific reason', async () => {
      const result = await fire(
        'fireSubagentStopEvent',
        [
          'agent-222',
          'code-reviewer',
          '/path/transcript.jsonl',
          'A comprehensive review of the code...',
          false,
          PermissionMode.Default,
        ],
        aggregated({ decision: 'allow', stopReason: 'Output looks good' }),
      );
      expect(result?.isBlockingDecision()).toBe(false);
      expect((result as StopHookOutput).getStopReason()).toBe(
        'Stop hook feedback:\nOutput looks good',
      );
    });
  });

  // 【補足】PassthroughMethod = ハンドラーの集約結果（AggregatedHookResult）を包まずにそのまま返すメソッド群。
  // forwarded は required だけで呼んだときに、ハンドラーへ実際に渡る引数列（既定値で補完済み）。
  type PassthroughMethod =
    | 'fireStopEvent'
    | 'fireMessageDisplayEvent'
    | 'fireTodoCreatedEvent'
    | 'fireTodoCompletedEvent';
  type PassthroughContract = {
    [M in PassthroughMethod]: {
      method: M;
      args: Parameters<HookSystem[M]>;
      required: Parameters<HookSystem[M]>;
      forwarded: Parameters<HookEventHandler[M]>;
    };
  }[PassthroughMethod];
  const pending = [{ id: '1', content: 'Task', status: 'pending' as const }];
  const completed = [
    { id: '1', content: 'Task', status: 'completed' as const },
  ];
  describe.each([
    {
      method: 'fireStopEvent',
      args: [
        true,
        'last message',
        { context_usage: 0.75, context_limit: 200000, input_tokens: 150000 },
        signal,
      ],
      required: [],
      forwarded: [false, '', undefined, undefined],
    },
    {
      method: 'fireMessageDisplayEvent',
      args: ['msg-1', 'Hello', false, signal],
      required: ['msg-1', 'Hello, world.', true],
      forwarded: ['msg-1', 'Hello, world.', true, undefined],
    },
    {
      method: 'fireTodoCreatedEvent',
      args: ['1', 'Task', 'pending', pending, HookPhase.Validation, signal],
      required: ['1', 'Task', 'pending', pending, HookPhase.Validation],
      forwarded: [
        '1',
        'Task',
        'pending',
        pending,
        HookPhase.Validation,
        undefined,
      ],
    },
    {
      method: 'fireTodoCompletedEvent',
      args: [
        '1',
        'Task',
        'in_progress',
        completed,
        HookPhase.Validation,
        signal,
      ],
      required: ['1', 'Task', 'pending', completed, HookPhase.Validation],
      forwarded: [
        '1',
        'Task',
        'pending',
        completed,
        HookPhase.Validation,
        undefined,
      ],
    },
  ] satisfies PassthroughContract[])(
    '$method',
    ({ method, args, required, forwarded }) => {
      // 【補足】ブロック結果やエラーを含む集約結果を、加工せず同一オブジェクト（toBe）で返すこと。
      it('forwards every argument and preserves the complete blocking result by identity', async () => {
        const handlerResult = {
          ...aggregated(
            {
              continue: false,
              decision: 'block',
              reason: 'Blocked',
              stopReason: 'user_stop',
            },
            50,
            false,
          ),
          errors: [new Error('Hook error')],
        };
        const result = await fire(method, args, handlerResult);
        expect(mockHookEventHandler[method]).toHaveBeenCalledExactlyOnceWith(
          ...args,
        );
        expect(result).toBe(handlerResult);
      });

      it('forwards defaults and preserves the result without final output by identity', async () => {
        const handlerResult = aggregated();
        const result = await fire(method, required, handlerResult);
        expect(mockHookEventHandler[method]).toHaveBeenCalledExactlyOnceWith(
          ...forwarded,
        );
        expect(result).toBe(handlerResult);
        expect(result.finalOutput).toBeUndefined();
      });
    },
  );

  // 【補足】会話メッセージ取得関数（MessagesProvider）を保持し、HookEventHandler にも転送することを検証する。
  describe('MessagesProvider', () => {
    it('should set messagesProvider and forward to eventHandler', () => {
      const provider = vi
        .fn()
        .mockReturnValue([{ role: 'user', content: 'test' }]);

      hookSystem.setMessagesProvider(provider);

      expect(mockHookEventHandler.setMessagesProvider).toHaveBeenCalledWith(
        provider,
      );
      expect(hookSystem.getMessagesProvider()).toBe(provider);
    });

    it('should return undefined when no provider is set', () => {
      expect(hookSystem.getMessagesProvider()).toBeUndefined();
    });
  });
});
