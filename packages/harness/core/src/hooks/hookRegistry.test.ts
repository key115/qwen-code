/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - hookRegistry.ts の HookRegistry（全フック定義を集めて検証・保持するレジストリ）の単体テスト。
// - 主な検証観点:
//   1. initialize(): 組み込みプラグイン・プロジェクト設定・--settings フラグ・プラグインからフックを読み込み、
//      正しい ConfigSource（読み込み元）付きのエントリとして登録できるか
//   2. 不正な設定（型違い・必須項目欠落・配列でない等）を例外にせず捨て、getLoadErrors() に記録し、
//      UI への警告（coreEvents.emitFeedback）を 1 回にまとめて出すか
//   3. getHooksForEvent() / removeEntry() / removeInlineSkillSessionHooks() の振る舞い
//   4. フォルダ信頼（trusted folder）や --setting-sources による読み込み制御、読み込み元の優先順位
// - Config（設定オブジェクト）・fs・ロガー・信頼済みフック管理・イベント通知はすべてモックにし、
//   実ファイルや実設定に依存せずにレジストリのロジックだけを検証する。
// - 本番では hookSystem.ts の HookSystem が HookRegistry を生成・初期化し、hookPlanner.ts が参照する。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import { HookRegistry } from './hookRegistry.js';
import { HookPlanner } from './hookPlanner.js';
import type { Storage } from '../config/storage.js';
import {
  ConfigSource,
  HookEventName,
  HookType,
  HOOKS_CONFIG_FIELDS,
  type CommandHookConfig,
  type PromptHookConfig,
  type AgentHookConfig,
  type HookDefinition,
} from './types.js';
import type {
  BuiltinCommandHookDefinition,
  BuiltinHookDefinition,
  BuiltinPlugin,
} from '../builtin-plugins/types.js';
import type { Config } from '../config/config.js';
import type { LoadedPlugin } from '../plugins/types.js';
import { CONFIG_DIR } from '../utils/paths.js';
import {
  disposeBuiltinPlugins,
  initializeBuiltinPlugins,
  registerBuiltinPlugins,
} from '../test-utils/builtinPluginLifecycle.js';
// 【補足】下の 2 つの型は「組み込みプラグインのコマンドフック定義」と「Core 側のコマンドフック設定」から、
// 片方にしか無いフィールドを Omit<T, K>（T から K のプロパティを除いた型を作るユーティリティ型）で取り除いたもの。
// 最初のテスト（keeps the builtin command hook contract ...）で、両者が相互に代入可能＝同じ形であることを
// コンパイル時に確認するために使う。
type BuiltinCommandHookFields = Omit<
  BuiltinCommandHookDefinition,
  'event' | 'matcher' | 'sequential' | 'type' | 'action'
>;
type CoreCommandHookFields = Omit<
  CommandHookConfig,
  'type' | 'action' | 'source'
>;

// Mock fs
// fs（ファイルシステム）をモックする
// 【補足】existsSync / readFileSync だけをモック関数に置き換え、他は本物を残す。
// `default` にも同じものを入れるのは、`import fs from 'node:fs'`（default import）と
// `import * as fs`（名前空間 import）のどちらで読まれても同じモックが使われるようにするため。
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const fsMock = {
    ...actual,
    existsSync: vi.fn(),
    readFileSync: vi.fn(),
  };
  return {
    ...fsMock,
    default: fsMock,
  };
});

// Mock runLogger using vi.hoisted
// vi.hoisted を使って runLogger をモックする
// 【補足】vi.mock() はファイル先頭に巻き上げられて import より先に実行されるため、
// モック内で参照する変数は vi.hoisted() で同様に先に作る必要がある。
const mockRunLogger = vi.hoisted(() => ({
  log: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));

vi.mock('../utils/runLogger.js', () => ({
  runLogger: mockRunLogger,
}));

// 【補足】ゴール（goal）機能の内部フックは空にして、テスト対象のフック数に混ざらないようにする。
vi.mock('../goal/registerGoalHooks.js', () => ({
  getGoalHooksConfiguration: vi.fn().mockReturnValue({}),
}));

// 【補足】組み込みプラグインが提供するフック一覧をテストごとに差し替えられるよう、可変の入れ物を用意する。
// getBuiltinPluginHooks() は本物の代わりにこの配列を返す（他のエクスポートは importOriginal で本物を使う）。
const mockBuiltinHooks = vi.hoisted(() => ({
  hooks: [] as BuiltinHookDefinition[],
}));
vi.mock('../builtin-plugins/index.js', async (importOriginal) => {
  const actual = await importOriginal<
    typeof import('../builtin-plugins/index.js')
  >();
  return {
    ...actual,
    getBuiltinPluginHooks: () => mockBuiltinHooks.hooks,
  };
});

// 【補足】TrustedHooksManager（ユーザーが信頼済みと承認したフックの管理）と coreEvents（UI への通知）のモック。
// emitFeedback の呼び出しを検証して「設定エラーの警告が UI に 1 回だけまとめて出るか」を確認する。
const { mockTrustedHooksManager, mockCoreEvents } = vi.hoisted(() => ({
  mockTrustedHooksManager: {
    getUntrustedHooks: vi.fn().mockReturnValue([]),
    trustHooks: vi.fn(),
  },
  mockCoreEvents: {
    emitConsoleLog: vi.fn(),
    emitFeedback: vi.fn(),
  },
}));

vi.mock('./trustedHooks.js', () => ({
  TrustedHooksManager: vi.fn(() => mockTrustedHooksManager),
}));

vi.mock('../utils/events.js', () => ({
  coreEvents: mockCoreEvents,
}));

// 【補足】HookRegistry 全体のテスト。beforeEach で毎回新しいレジストリとモック設定を作り直す。
describe('HookRegistry', () => {
  // 【補足】組み込みプラグインのコマンドフック定義と Core のコマンドフック設定が同じ形であることを型レベルで確認する。
  // 片方にフィールドが増減すると toCore / toBuiltin の代入がコンパイルエラーになる（実行時の expect は形式的なもの）。
  it('keeps the builtin command hook contract aligned with Core', () => {
    const toCore = (hook: BuiltinCommandHookFields): CoreCommandHookFields =>
      hook;
    const toBuiltin = (
      hook: CoreCommandHookFields,
    ): BuiltinCommandHookFields => hook;

    expect(toCore).toBeTypeOf('function');
    expect(toBuiltin).toBeTypeOf('function');
  });

  let hookRegistry: HookRegistry;
  let mockConfig: Config;
  let mockStorage: Storage;

  // 【補足】各テストの前に:
  // 1. 全モックをリセットし、組み込みフックを空にする
  // 2. Config のモックを作る。既定では「フックは有効・フォルダは信頼済み・全設定ソース許可・各設定にフックなし」
  //    という状態で、各テストが必要なメソッドの戻り値だけを差し替えて状況を作る
  // 3. そのモック設定から HookRegistry を生成する（initialize() は各テストで呼ぶ）
  beforeEach(() => {
    vi.resetAllMocks();
    mockBuiltinHooks.hooks = [];

    mockStorage = {
      getConfigDir: vi.fn().mockReturnValue(`/project/${CONFIG_DIR}`),
    } as unknown as Storage;

    mockConfig = {
      getBuiltinPluginContributions: () => ({
        isReady: () => true,
        getHooks: () => mockBuiltinHooks.hooks,
      }),
      storage: mockStorage,
      getEnabledPlugins: vi.fn().mockReturnValue([]),
      getHooks: vi.fn().mockReturnValue({}),
      getProjectHooks: vi.fn().mockReturnValue({}),
      getLocalHooks: vi.fn().mockReturnValue(undefined),
      getUserHooks: vi.fn().mockReturnValue(undefined),
      getFlagHooks: vi.fn().mockReturnValue(undefined),
      getEnableHooks: vi.fn().mockReturnValue(true),
      isTrustedFolder: vi.fn().mockReturnValue(true),
      getProjectRoot: vi.fn().mockReturnValue('/project'),
      isSettingSourceAllowed: vi.fn().mockReturnValue(true),
    } as unknown as Config;

    hookRegistry = new HookRegistry(mockConfig);
  });

  // 【補足】組み込みプラグインはモジュール全体の状態として登録されるため、テスト後に破棄・空登録して次のテストに残らないようにする。
  afterEach(async () => {
    await disposeBuiltinPlugins();
    registerBuiltinPlugins([]);
    vi.restoreAllMocks();
  });

  // 【補足】initialize()（各読み込み元からフックを集めて登録する処理）のテスト群。
  describe('initialize', () => {
    // 【補足】組み込みプラグインのコマンドフックの `if` 条件や args / shell / once / asyncRewake 等の付加情報が
    // 登録時に落ちずに保持されること、env は関数のまま保持され登録時には呼ばれない（遅延評価される）ことを確認する。
    // さらに HookPlanner に渡し、`if: 'Bash(git push:*)'` が git push には合致し npm test には合致しないこと、
    // asyncRewake により非同期側に振り分けられることまで通しで確認している。
    it('preserves if conditions from builtin command hooks', async () => {
      const env = vi.fn(() => ({ QWEN_ACCESS_TOKEN: 'test-token' }));
      const plugin: BuiltinPlugin = {
        apiVersion: 1,
        id: 'conditional-hook',
        initialize: async () => {},
        getHooks: () => [
          {
            event: 'PreToolUse',
            matcher: 'Bash',
            command: './security-review.sh',
            if: 'Bash(git push:*)',
            args: ['review', '--platform=qwen'],
            shell: 'bash',
            once: true,
            asyncRewake: true,
            rewakeMessage: '[security] review:',
            rewakeSummary: 'Security review found issues',
            env,
          },
        ],
        dispose: async () => {},
      };
      mockBuiltinHooks.hooks = [...(plugin.getHooks?.() ?? [])];
      registerBuiltinPlugins([plugin]);
      await initializeBuiltinPlugins({
        mode: 'interactive',
        isSettingSourceAllowed: () => true,
        notifyChanged: async () => {},
        whenReady: async () => {},
      });

      await hookRegistry.initialize();

      const hooks = hookRegistry.getAllHooks();
      expect(hooks).toHaveLength(1);
      expect((hooks[0].config as CommandHookConfig).if).toBe(
        'Bash(git push:*)',
      );
      expect(hooks[0].config).toMatchObject({
        args: ['review', '--platform=qwen'],
        shell: 'bash',
        once: true,
        asyncRewake: true,
        rewakeMessage: '[security] review:',
        rewakeSummary: 'Security review found issues',
        builtinPlugin: true,
      });
      expect((hooks[0].config as CommandHookConfig).env).toBe(env);
      expect(env).not.toHaveBeenCalled();

      const planner = new HookPlanner(hookRegistry);
      const pushPlan = planner.createExecutionPlan(HookEventName.PreToolUse, {
        toolName: 'Bash',
        toolInput: { command: 'git push origin feature' },
      });
      expect(pushPlan?.asyncHookConfigs).toHaveLength(1);

      const ordinaryBashPlan = planner.createExecutionPlan(
        HookEventName.PreToolUse,
        {
          toolName: 'Bash',
          toolInput: { command: 'npm test' },
        },
      );
      expect(ordinaryBashPlan).toBeNull();
    });

    // 【補足】フックが 1 件も無くても初期化が成功し、0 件である旨の debug ログが出ることを確認する。
    it('should initialize successfully with no hooks', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);

      await hookRegistry.initialize();

      expect(hookRegistry.getAllHooks()).toHaveLength(0);
      expect(mockRunLogger.debug).toHaveBeenCalledWith(
        'Hook registry initialized with 0 hook entries',
      );
    });

    // 【補足】組み込みプラグインのフックで type を省略した場合は、コマンド型として扱われることを確認する。
    it('preserves command builtin hook contributions without a type field', async () => {
      mockBuiltinHooks.hooks = [
        {
          event: 'QueryEnd',
          command: 'echo builtin-command',
          timeout: 5,
          async: true,
        },
      ];

      await hookRegistry.initialize();

      expect(hookRegistry.getAllHooks()).toEqual([
        expect.objectContaining({
          eventName: HookEventName.QueryEnd,
          config: expect.objectContaining({
            type: HookType.Command,
            command: 'echo builtin-command',
            timeout: 5,
            async: true,
          }),
        }),
      ]);
    });

    // 【補足】Runtime フック（シェルコマンドではなく、プロセス内の関数 action を直接呼ぶ内部用フック）の
    // action 関数が別オブジェクトにコピーされず、同じ参照のまま保持されることを確認する（toBe は参照の同一性を比較）。
    it('preserves Runtime action references from builtin contributions', async () => {
      const action = vi.fn(async () => {});
      mockBuiltinHooks.hooks = [
        {
          event: 'PostToolUse',
          matcher: 'Write',
          type: 'runtime',
          name: 'builtin-runtime',
          internal: true,
          runAfterCancellation: 'completed-file-write',
          timeout: 5,
          action,
        },
      ];

      await hookRegistry.initialize();

      const [entry] = hookRegistry.getAllHooks();
      expect(entry).toMatchObject({
        eventName: HookEventName.PostToolUse,
        matcher: 'Write',
        config: expect.objectContaining({
          type: HookType.Runtime,
          name: 'builtin-runtime',
          action,
          timeout: 5,
          internal: true,
          runAfterCancellation: 'completed-file-write',
        }),
      });
      expect(entry?.config.action).toBe(action);
    });

    // 【補足】不正な組み込みフック定義は登録されず、警告ログが出ることを確認する（%# はケースの番号）。
    // 順に: name の無い runtime / runtime なのに command を持つ / 未知の type /
    // PostToolUse 以外で runAfterCancellation を指定 / runAfterCancellation の値が不正。
    it.each([
      {
        event: 'QueryEnd',
        type: 'runtime',
        action: async () => {},
      },
      {
        event: 'QueryEnd',
        type: 'runtime',
        name: 'bad-runtime',
        action: async () => {},
        command: 'echo invalid',
      },
      {
        event: 'QueryEnd',
        type: 'unsupported',
        command: 'echo invalid',
      },
      {
        event: 'QueryEnd',
        type: 'runtime',
        name: 'invalid-cancellation-event',
        action: async () => {},
        runAfterCancellation: 'completed-file-write',
      },
      {
        event: 'PostToolUse',
        type: 'runtime',
        name: 'invalid-cancellation-value',
        action: async () => {},
        runAfterCancellation: 'anything-else',
      },
    ])('skips invalid builtin hook contribution %#', async (contribution) => {
      mockBuiltinHooks.hooks = [contribution as BuiltinHookDefinition];

      await hookRegistry.initialize();

      expect(hookRegistry.getAllHooks()).toHaveLength(0);
      expect(mockRunLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('[builtin-plugins] Invalid hook'),
      );
    });

    // 【補足】信頼されていないフォルダでは、プロジェクト設定のフックを読み込まないことを確認する。
    // 見知らぬリポジトリを開いただけで、そこに書かれた任意のコマンドが実行されるのを防ぐためのセキュリティ上の制約。
    it('should not load hooks if folder is not trusted', async () => {
      vi.mocked(mockConfig.isTrustedFolder).mockReturnValue(false);
      const mockHooksConfig = {
        PreToolUse: [
          {
            hooks: [
              {
                type: 'command',
                command: './hooks/test.sh',
              },
            ],
          },
        ],
      };

      vi.mocked(mockConfig.getProjectHooks).mockReturnValue(
        mockHooksConfig as unknown as {
          [K in HookEventName]?: HookDefinition[];
        },
      );

      await hookRegistry.initialize();

      expect(hookRegistry.getAllHooks()).toHaveLength(0);
      expect(mockRunLogger.warn).toHaveBeenCalledWith(
        'Project hooks disabled because the folder is not trusted.',
      );
    });

    // 【補足】プロジェクト設定のフックが、イベント名・型・コマンド・matcher・読み込み元（Project）付きで登録されることを確認する。
    it('should load hooks from project configuration', async () => {
      const mockHooksConfig = {
        PreToolUse: [
          {
            matcher: 'EditTool',
            hooks: [
              {
                type: 'command',
                command: './hooks/check_style.sh',
                timeout: 60,
              },
            ],
          },
        ],
      };

      // Update mock to return the hooks configuration
      // 設定ファイルのフック設定を返すようにモックを差し替える
      vi.mocked(mockConfig.getProjectHooks).mockReturnValue(
        mockHooksConfig as unknown as {
          [K in HookEventName]?: HookDefinition[];
        },
      );

      await hookRegistry.initialize();

      const hooks = hookRegistry.getAllHooks();
      expect(hooks).toHaveLength(1);
      expect(hooks[0].eventName).toBe(HookEventName.PreToolUse);
      expect(hooks[0].config.type).toBe(HookType.Command);
      expect((hooks[0].config as CommandHookConfig).command).toBe(
        './hooks/check_style.sh',
      );
      expect(hooks[0].matcher).toBe('EditTool');
      expect(hooks[0].source).toBe(ConfigSource.Project);
    });

    // 【補足】【注意: 実装との差異】テスト名は「プラグインのフックを読み込む」だが、実際には getProjectHooks()
    // （プロジェクト設定）を差し替えており、PostToolUse イベントのフック読み込みを確認する内容になっている。
    it('should load plugin hooks', async () => {
      const mockHooksConfig = {
        PostToolUse: [
          {
            hooks: [
              {
                type: 'command',
                command: './hooks/after-tool.sh',
                timeout: 30,
              },
            ],
          },
        ],
      };

      // Update mock to return the hooks configuration
      // 設定ファイルのフック設定を返すようにモックを差し替える
      vi.mocked(mockConfig.getProjectHooks).mockReturnValue(
        mockHooksConfig as unknown as {
          [K in HookEventName]?: HookDefinition[];
        },
      );

      await hookRegistry.initialize();

      const hooks = hookRegistry.getAllHooks();
      expect(hooks).toHaveLength(1);
      expect(hooks[0].eventName).toBe(HookEventName.PostToolUse);
      expect(hooks[0].config.type).toBe(HookType.Command);
      expect((hooks[0].config as CommandHookConfig).command).toBe(
        './hooks/after-tool.sh',
      );
    });

    // 【補足】未知の type を持つフックは例外にならず捨てられ、読み込みエラーとして記録されることを確認する。
    it('should handle invalid configuration gracefully', async () => {
      const invalidHooksConfig = {
        PreToolUse: [
          {
            hooks: [
              {
                type: 'invalid-type', // Invalid hook type （不正なフック type）
                command: './hooks/test.sh',
              },
            ],
          },
        ],
      };

      // Update mock to return invalid configuration
      // 不正な設定を返すようにモックを差し替える
      vi.mocked(mockConfig.getProjectHooks).mockReturnValue(
        invalidHooksConfig as unknown as {
          [K in HookEventName]?: HookDefinition[];
        },
      );

      await hookRegistry.initialize();

      expect(hookRegistry.getAllHooks()).toHaveLength(0);
      expect(hookRegistry.getLoadErrors().length).toBeGreaterThan(0);
    });

    // 【補足】type が不正なフックと command が欠けたフックの両方が検証で弾かれることを確認する。
    it('should validate hook configurations', async () => {
      const mockHooksConfig = {
        PreToolUse: [
          {
            hooks: [
              {
                type: 'invalid',
                command: './hooks/test.sh',
              },
              {
                type: 'command',
                // Missing command field
                // command フィールドが無い
              },
            ],
          },
        ],
      };

      // Update mock to return invalid configuration
      // 不正な設定を返すようにモックを差し替える
      vi.mocked(mockConfig.getProjectHooks).mockReturnValue(
        mockHooksConfig as unknown as {
          [K in HookEventName]?: HookDefinition[];
        },
      );

      await hookRegistry.initialize();

      expect(hookRegistry.getAllHooks()).toHaveLength(0);
      expect(hookRegistry.getLoadErrors().length).toBeGreaterThan(0);
    });

    // 【補足】exec 形式（シェルを介さず command＋args で起動）で args が配列でない場合、エラーとして弾かれることを確認する。
    it('should reject command hook with non-array args (exec form)', async () => {
      const badConfig = {
        PreToolUse: [
          {
            hooks: [
              {
                type: 'command',
                command: '/bin/echo',
                args: 'not-an-array',
              },
            ],
          },
        ],
      };

      vi.mocked(mockConfig.getProjectHooks).mockReturnValue(
        badConfig as unknown as {
          [K in HookEventName]?: HookDefinition[];
        },
      );

      await hookRegistry.initialize();

      expect(hookRegistry.getAllHooks()).toHaveLength(0);
      expect(hookRegistry.getLoadErrors()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            message: expect.stringContaining('args'),
          }),
        ]),
      );
    });

    // 【補足】exec 形式の args に文字列以外（数値 42）が混ざっている場合も弾かれることを確認する。
    it('should reject command hook with non-string args entry (exec form)', async () => {
      const badConfig = {
        PreToolUse: [
          {
            hooks: [
              {
                type: 'command',
                command: '/bin/echo',
                args: ['ok', 42],
              },
            ],
          },
        ],
      };

      vi.mocked(mockConfig.getProjectHooks).mockReturnValue(
        badConfig as unknown as {
          [K in HookEventName]?: HookDefinition[];
        },
      );

      await hookRegistry.initialize();

      expect(hookRegistry.getAllHooks()).toHaveLength(0);
      expect(hookRegistry.getLoadErrors()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            message: expect.stringContaining('args'),
          }),
        ]),
      );
    });

    // 【補足】設定に enabled を書かなくても、フックは既定で有効（enabled=true）として登録されることを確認する。
    it('should register hooks that are enabled by default', async () => {
      const mockHooksConfig = {
        PreToolUse: [
          {
            hooks: [
              {
                name: 'test-hook',
                type: 'command',
                command: './hooks/test.sh',
              },
            ],
          },
        ],
      };

      vi.mocked(mockConfig.getProjectHooks).mockReturnValue(
        mockHooksConfig as unknown as {
          [K in HookEventName]?: HookDefinition[];
        },
      );

      await hookRegistry.initialize();

      const hooks = hookRegistry.getAllHooks();
      expect(hooks).toHaveLength(1);
      expect(hooks[0].enabled).toBe(true);
      expect(
        hookRegistry.getHooksForEvent(HookEventName.PreToolUse),
      ).toHaveLength(1);
    });
  });

  // 【補足】getHooksForEvent(): 指定イベントに登録されたフック一覧を返すメソッドのテスト。
  // beforeEach で PreToolUse に 2 件、PostToolUse に 1 件のフックを読み込んだ状態を作る。
  describe('getHooksForEvent', () => {
    beforeEach(async () => {
      const mockHooksConfig = {
        PreToolUse: [
          {
            matcher: 'EditTool',
            hooks: [
              {
                type: 'command',
                command: './hooks/edit_check.sh',
              },
            ],
          },
          {
            hooks: [
              {
                type: 'command',
                command: './hooks/general_check.sh',
              },
            ],
          },
        ],
        PostToolUse: [
          {
            hooks: [
              {
                type: 'command',
                command: './hooks/after-tool.sh',
              },
            ],
          },
        ],
      };

      // Update mock to return the hooks configuration
      // 設定ファイルのフック設定を返すようにモックを差し替える
      vi.mocked(mockConfig.getProjectHooks).mockReturnValue(
        mockHooksConfig as unknown as {
          [K in HookEventName]?: HookDefinition[];
        },
      );

      await hookRegistry.initialize();
    });

    // 【補足】イベントごとに正しい件数のフックが返ることを確認する。
    it('should return hooks for specific event', () => {
      const beforeToolHooks = hookRegistry.getHooksForEvent(
        HookEventName.PreToolUse,
      );
      expect(beforeToolHooks).toHaveLength(2);

      const afterToolHooks = hookRegistry.getHooksForEvent(
        HookEventName.PostToolUse,
      );
      expect(afterToolHooks).toHaveLength(1);
    });

    // 【補足】フックが登録されていないイベントでは空配列が返る（null ではない）ことを確認する。
    it('should return empty array for events with no hooks', () => {
      const notificationHooks = hookRegistry.getHooksForEvent(
        HookEventName.Notification,
      );
      expect(notificationHooks).toHaveLength(0);
    });
  });

  // 【補足】removeEntry(): 表示名（コマンド文字列や statusMessage）に一致するエントリをメモリ上から削除するメソッドのテスト。
  describe('removeEntry', () => {
    beforeEach(async () => {
      const mockHooksConfig = {
        PreToolUse: [
          {
            hooks: [
              {
                type: 'command',
                command: './hooks/test.sh',
              },
            ],
          },
        ],
      };

      // Update mock to return the hooks configuration
      // 設定ファイルのフック設定を返すようにモックを差し替える
      vi.mocked(mockConfig.getProjectHooks).mockReturnValue(
        mockHooksConfig as unknown as {
          [K in HookEventName]?: HookDefinition[];
        },
      );

      await hookRegistry.initialize();
    });

    // 【補足】コマンド文字列を名前として指定すると、そのフックが削除され件数 1 が返ることを確認する。
    it('should remove hooks by name', () => {
      const hookName = './hooks/test.sh';

      // Initially present
      // 最初は登録されている
      let hooks = hookRegistry.getHooksForEvent(HookEventName.PreToolUse);
      expect(hooks).toHaveLength(1);

      // Remove
      // 削除する
      const removed = hookRegistry.removeEntry(hookName);
      expect(removed).toBe(1);
      hooks = hookRegistry.getHooksForEvent(HookEventName.PreToolUse);
      expect(hooks).toHaveLength(0);
    });

    // 【補足】該当するフックが無ければ警告ログが出ることを確認する。
    it('should warn when hook not found', () => {
      hookRegistry.removeEntry('non-existent-hook');
      expect(mockRunLogger.warn).toHaveBeenCalledWith(
        'No hooks found matching "non-existent-hook" for removal',
      );
    });
  });

  // 【補足】壊れた設定（JSON の形が想定と違う）を渡しても例外で落ちず、該当部分を捨てて読み込みエラーに記録し、
  // UI には「フック設定の読み込みで問題があった」旨の警告を 1 回だけまとめて通知することを確認するグループ。
  // ユーザーが settings.json を手で書き間違えても CLI 全体が起動できなくならないようにするため。
  describe('malformed configuration handling', () => {
    // 【補足】イベントの値が配列でなく文字列の場合。
    it('should handle non-array definitions gracefully', async () => {
      const malformedConfig = {
        PreToolUse: 'not-an-array', // Should be an array of HookDefinition （本来は HookDefinition の配列であるべき）
      };

      vi.mocked(mockConfig.getProjectHooks).mockReturnValue(
        malformedConfig as unknown as {
          [K in HookEventName]?: HookDefinition[];
        },
      );

      await hookRegistry.initialize();

      expect(hookRegistry.getAllHooks()).toHaveLength(0);
      expect(hookRegistry.getLoadErrors()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            message: expect.stringContaining('is not an array'),
          }),
        ]),
      );
      expect(mockCoreEvents.emitFeedback).toHaveBeenCalledWith(
        'warning',
        expect.stringContaining('loading hook configs'),
      );
    });

    // 【補足】イベントの値が配列でなく単一のオブジェクトの場合。
    it('should handle object instead of array for definitions', async () => {
      const malformedConfig = {
        PostToolUse: { hooks: [] }, // Should be an array, not a single object （単一オブジェクトではなく配列であるべき）
      };

      vi.mocked(mockConfig.getProjectHooks).mockReturnValue(
        malformedConfig as unknown as {
          [K in HookEventName]?: HookDefinition[];
        },
      );

      await hookRegistry.initialize();

      expect(hookRegistry.getAllHooks()).toHaveLength(0);
      expect(hookRegistry.getLoadErrors()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            message: expect.stringContaining('is not an array'),
          }),
        ]),
      );
      expect(mockCoreEvents.emitFeedback).toHaveBeenCalledWith(
        'warning',
        expect.stringContaining('loading hook configs'),
      );
    });

    // 【補足】配列の要素（フック定義）が null の場合。
    it('should handle null definition gracefully', async () => {
      const malformedConfig = {
        PreToolUse: [null], // Invalid: null definition （不正: null の定義）
      };

      vi.mocked(mockConfig.getProjectHooks).mockReturnValue(
        malformedConfig as unknown as {
          [K in HookEventName]?: HookDefinition[];
        },
      );

      await hookRegistry.initialize();

      expect(hookRegistry.getAllHooks()).toHaveLength(0);
      expect(hookRegistry.getLoadErrors()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            message: expect.stringContaining(
              'Discarding invalid hook definition',
            ),
          }),
        ]),
      );
      expect(mockCoreEvents.emitFeedback).toHaveBeenCalledWith(
        'warning',
        expect.stringContaining('loading hook configs'),
      );
    });

    // 【補足】フック定義に hooks 配列が無い（matcher だけ）の場合。
    it('should handle definition without hooks array', async () => {
      const malformedConfig = {
        PreToolUse: [
          {
            matcher: 'EditTool',
            // Missing hooks array
            // hooks 配列が無い
          },
        ],
      };

      vi.mocked(mockConfig.getProjectHooks).mockReturnValue(
        malformedConfig as unknown as {
          [K in HookEventName]?: HookDefinition[];
        },
      );

      await hookRegistry.initialize();

      expect(hookRegistry.getAllHooks()).toHaveLength(0);
      expect(hookRegistry.getLoadErrors()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            message: expect.stringContaining(
              'Discarding invalid hook definition',
            ),
          }),
        ]),
      );
      expect(mockCoreEvents.emitFeedback).toHaveBeenCalledWith(
        'warning',
        expect.stringContaining('loading hook configs'),
      );
    });

    // 【補足】hooks プロパティが配列でない場合。
    it('should handle non-array hooks property', async () => {
      const malformedConfig = {
        PreToolUse: [
          {
            matcher: 'EditTool',
            hooks: 'not-an-array', // Should be an array （配列であるべき）
          },
        ],
      };

      vi.mocked(mockConfig.getProjectHooks).mockReturnValue(
        malformedConfig as unknown as {
          [K in HookEventName]?: HookDefinition[];
        },
      );

      await hookRegistry.initialize();

      expect(hookRegistry.getAllHooks()).toHaveLength(0);
      expect(hookRegistry.getLoadErrors()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            message: expect.stringContaining(
              'Discarding invalid hook definition',
            ),
          }),
        ]),
      );
      expect(mockCoreEvents.emitFeedback).toHaveBeenCalledWith(
        'warning',
        expect.stringContaining('loading hook configs'),
      );
    });

    // 【補足】hooks 配列の要素がオブジェクトでない（文字列・数値・null）場合、要素ごとにエラーが記録され、
    // UI への通知はまとめて 1 回になることを確認する。
    it('should handle non-object hookConfig in hooks array', async () => {
      const malformedConfig = {
        PreToolUse: [
          {
            hooks: [
              'not-an-object', // Should be an object （オブジェクトであるべき）
              42, // Should be an object （オブジェクトであるべき）
              null, // Should be an object （オブジェクトであるべき）
            ],
          },
        ],
      };
      mockTrustedHooksManager.getUntrustedHooks.mockReturnValue([]);

      vi.mocked(mockConfig.getProjectHooks).mockReturnValue(
        malformedConfig as unknown as {
          [K in HookEventName]?: HookDefinition[];
        },
      );

      await hookRegistry.initialize();

      expect(hookRegistry.getAllHooks()).toHaveLength(0);
      // Three load errors (one for each invalid hookConfig)
      // 読み込みエラーは 3 件（不正な hookConfig 1 つにつき 1 件）
      expect(hookRegistry.getLoadErrors()).toHaveLength(3);
      // Single summarized emitFeedback call
      // emitFeedback はまとめて 1 回だけ呼ばれる
      expect(mockCoreEvents.emitFeedback).toHaveBeenCalledTimes(1);
    });

    // 【補足】正しいフックと不正なフックが混在する場合、正しいものだけが登録され、不正なものはエラーに記録されることを確認する。
    it('should handle mixed valid and invalid hook configurations', async () => {
      const mixedConfig = {
        PreToolUse: [
          {
            hooks: [
              {
                type: 'command',
                command: './valid-hook.sh',
              },
              'invalid-string',
              {
                type: 'invalid-type',
                command: './invalid-type.sh',
              },
            ],
          },
        ],
      };

      vi.mocked(mockConfig.getProjectHooks).mockReturnValue(
        mixedConfig as unknown as {
          [K in HookEventName]?: HookDefinition[];
        },
      );

      await hookRegistry.initialize();

      // Should only load the valid hook
      // 正しいフックだけが読み込まれるはず
      const hooks = hookRegistry.getAllHooks();
      expect(hooks).toHaveLength(1);
      expect((hooks[0].config as CommandHookConfig).command).toBe(
        './valid-hook.sh',
      );

      // Verify the load errors for invalid configurations
      // 不正な設定についての読み込みエラーを確認する
      const errors = hookRegistry.getLoadErrors();
      expect(errors).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            message: expect.stringContaining('Discarding invalid hook'),
          }),
        ]),
      );
      // Single summarized emitFeedback call
      // emitFeedback はまとめて 1 回呼ばれる
      expect(mockCoreEvents.emitFeedback).toHaveBeenCalledWith(
        'warning',
        expect.stringContaining('loading hook configs'),
      );
    });

    // 【補足】hooks 設定オブジェクトにはイベント名以外の既知の設定項目（HOOKS_CONFIG_FIELDS。例: disabled）も
    // 同居するため、それらはイベント名として扱わず黙って読み飛ばし、本当に未知のキー（InvalidEvent）だけを
    // 不正なイベント名としてエラー記録することを確認する。
    it('should skip known config fields and warn on invalid event names', async () => {
      const configWithExtras: Record<string, unknown> = {
        InvalidEvent: [],
        PreToolUse: [
          {
            hooks: [
              {
                type: 'command',
                command: './test.sh',
              },
            ],
          },
        ],
      };

      // Add all known config fields dynamically
      // 既知の設定項目をすべて動的に追加する
      for (const field of HOOKS_CONFIG_FIELDS) {
        configWithExtras[field] = field === 'disabled' ? [] : true;
      }

      vi.mocked(mockConfig.getProjectHooks).mockReturnValue(
        configWithExtras as unknown as {
          [K in HookEventName]?: HookDefinition[];
        },
      );

      await hookRegistry.initialize();

      // Should only load the valid hook
      // 正しいフックだけが読み込まれるはず
      expect(hookRegistry.getAllHooks()).toHaveLength(1);

      // Should skip all known config fields without warnings
      // 既知の設定項目はすべて警告なしで読み飛ばされるはず
      for (const field of HOOKS_CONFIG_FIELDS) {
        expect(mockRunLogger.warn).not.toHaveBeenCalledWith(
          expect.stringContaining(`Invalid hook event name: ${field}`),
        );
      }

      // Should record invalid event name in load errors
      // 不正なイベント名は読み込みエラーに記録されるはず
      expect(hookRegistry.getLoadErrors()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            message: expect.stringContaining(
              'Invalid hook event name: "InvalidEvent"',
            ),
          }),
        ]),
      );
      // Summarized emitFeedback
      // まとめた emitFeedback の通知
      expect(mockCoreEvents.emitFeedback).toHaveBeenCalledWith(
        'warning',
        expect.stringContaining('loading hook configs'),
      );
    });
  });

  // 【補足】removeEntry() の詳細なテスト群。同じコマンドが複数イベントにある場合や、
  // statusMessage（表示用の名前）での削除を確認する。beforeEach で計 3 件のフックを読み込む。
  // 【推測】describe 名の "(malformed config)" は内容（正常な設定での削除）と合っておらず、過去の名残と思われる。
  describe('removeEntry (malformed config)', () => {
    beforeEach(async () => {
      const mockHooksConfig = {
        PreToolUse: [
          {
            hooks: [
              {
                type: 'command',
                command: './hooks/test.sh',
              },
              {
                statusMessage: 'named-hook',
                type: 'command',
                command: './hooks/named.sh',
              },
            ],
          },
        ],
        PostToolUse: [
          {
            hooks: [
              {
                type: 'command',
                command: './hooks/test.sh',
              },
            ],
          },
        ],
      };

      vi.mocked(mockConfig.getProjectHooks).mockReturnValue(
        mockHooksConfig as unknown as {
          [K in HookEventName]?: HookDefinition[];
        },
      );

      await hookRegistry.initialize();
    });

    // 【補足】同じ名前に一致するエントリはイベントをまたいですべて削除され、削除件数が返ることを確認する。
    it('should remove all entries matching the hook name', () => {
      // './hooks/test.sh' appears in both PreToolUse and PostToolUse
      // './hooks/test.sh' は PreToolUse と PostToolUse の両方にある
      expect(hookRegistry.getAllHooks()).toHaveLength(3);

      const removed = hookRegistry.removeEntry('./hooks/test.sh');

      expect(removed).toBe(2);
      expect(hookRegistry.getAllHooks()).toHaveLength(1);
      expect(
        hookRegistry.getHooksForEvent(HookEventName.PreToolUse),
      ).toHaveLength(1);
      expect(
        hookRegistry.getHooksForEvent(HookEventName.PostToolUse),
      ).toHaveLength(0);
    });

    // 【補足】statusMessage に指定した表示名（named-hook）でも削除できることを確認する。
    it('should remove entry by friendly name', () => {
      const removed = hookRegistry.removeEntry('named-hook');

      expect(removed).toBe(1);
      expect(hookRegistry.getAllHooks()).toHaveLength(2);
    });

    // 【補足】一致するものが無ければ 0 を返し、何も消さずに警告ログを出すことを確認する。
    it('should return 0 and warn when hook not found', () => {
      const removed = hookRegistry.removeEntry('nonexistent-hook');

      expect(removed).toBe(0);
      expect(hookRegistry.getAllHooks()).toHaveLength(3);
      expect(mockRunLogger.warn).toHaveBeenCalledWith(
        'No hooks found matching "nonexistent-hook" for removal',
      );
    });

    // 【補足】削除した場合に件数入りのログが出ることを確認する。
    it('should log when entries are removed', () => {
      hookRegistry.removeEntry('named-hook');

      expect(mockRunLogger.log).toHaveBeenCalledWith(
        'Removed 1 hook entry(ies) matching "named-hook"',
      );
    });
  });

  // 【補足】プロンプト型フック（LLM に判断を問い合わせる）とエージェント型フック（サブエージェントに
  // ツールを使わせて評価させる）の検証テスト群。どちらも prompt フィールドが必須。
  describe('prompt and agent hook validation', () => {
    // 【補足】正しいプロンプト型フックが登録され、既定で有効になることを確認する。
    it('should accept valid prompt hook configuration', async () => {
      const mockHooksConfig = {
        PreToolUse: [
          {
            hooks: [
              {
                type: 'prompt',
                prompt: 'Is this command safe?',
                name: 'safety-check',
              },
            ],
          },
        ],
      };

      vi.mocked(mockConfig.getProjectHooks).mockReturnValue(
        mockHooksConfig as unknown as {
          [K in HookEventName]?: HookDefinition[];
        },
      );

      await hookRegistry.initialize();

      const hooks = hookRegistry.getAllHooks();
      expect(hooks).toHaveLength(1);
      expect(hooks[0].config.type).toBe(HookType.Prompt);
      expect((hooks[0].config as PromptHookConfig).prompt).toBe(
        'Is this command safe?',
      );
      expect(hooks[0].enabled).toBe(true);
    });

    // 【補足】prompt の無いプロンプト型フックは弾かれ、専用のエラーメッセージが記録されることを確認する。
    it('should reject prompt hook without prompt field', async () => {
      const mockHooksConfig = {
        PreToolUse: [
          {
            hooks: [
              {
                type: 'prompt',
                // Missing prompt field
                // prompt フィールドが無い
                name: 'bad-prompt-hook',
              },
            ],
          },
        ],
      };

      vi.mocked(mockConfig.getProjectHooks).mockReturnValue(
        mockHooksConfig as unknown as {
          [K in HookEventName]?: HookDefinition[];
        },
      );

      await hookRegistry.initialize();

      expect(hookRegistry.getAllHooks()).toHaveLength(0);
      expect(hookRegistry.getLoadErrors()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            message: expect.stringContaining(
              'Prompt hook missing prompt field',
            ),
          }),
        ]),
      );
      expect(mockCoreEvents.emitFeedback).toHaveBeenCalledWith(
        'warning',
        expect.stringContaining('loading hook configs'),
      );
    });

    // 【補足】正しいエージェント型フック（使えるツール一覧 tools、最大ターン数 maxTurns 付き）が登録されることを確認する。
    it('should accept valid agent hook configuration', async () => {
      const mockHooksConfig = {
        PreToolUse: [
          {
            hooks: [
              {
                type: 'agent',
                prompt: 'Evaluate if this tool use is safe',
                tools: ['Read', 'Glob'],
                maxTurns: 5,
                name: 'safety-agent',
              },
            ],
          },
        ],
      };

      vi.mocked(mockConfig.getProjectHooks).mockReturnValue(
        mockHooksConfig as unknown as {
          [K in HookEventName]?: HookDefinition[];
        },
      );

      await hookRegistry.initialize();

      const hooks = hookRegistry.getAllHooks();
      expect(hooks).toHaveLength(1);
      expect(hooks[0].config.type).toBe(HookType.Agent);
      expect((hooks[0].config as AgentHookConfig).prompt).toBe(
        'Evaluate if this tool use is safe',
      );
      expect((hooks[0].config as AgentHookConfig).tools).toEqual([
        'Read',
        'Glob',
      ]);
      expect(hooks[0].enabled).toBe(true);
    });

    // 【補足】prompt の無いエージェント型フックは弾かれることを確認する。
    it('should reject agent hook without prompt field', async () => {
      const mockHooksConfig = {
        PreToolUse: [
          {
            hooks: [
              {
                type: 'agent',
                // Missing prompt field
                // prompt フィールドが無い
                tools: ['Read'],
                name: 'bad-agent-hook',
              },
            ],
          },
        ],
      };

      vi.mocked(mockConfig.getProjectHooks).mockReturnValue(
        mockHooksConfig as unknown as {
          [K in HookEventName]?: HookDefinition[];
        },
      );

      await hookRegistry.initialize();

      expect(hookRegistry.getAllHooks()).toHaveLength(0);
      expect(hookRegistry.getLoadErrors()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            message: expect.stringContaining('Agent hook missing prompt field'),
          }),
        ]),
      );
      expect(mockCoreEvents.emitFeedback).toHaveBeenCalledWith(
        'warning',
        expect.stringContaining('loading hook configs'),
      );
    });

    // 【補足】正しいものと不正なものが混在しても、正しいもの（プロンプト・エージェント・コマンド各 1 件）だけが登録されることを確認する。
    it('should handle mixed valid and invalid prompt/agent hooks', async () => {
      const mockHooksConfig = {
        PreToolUse: [
          {
            hooks: [
              {
                type: 'prompt',
                prompt: 'Valid prompt hook',
              },
              {
                type: 'prompt',
                // Missing prompt — invalid
                // prompt が無い — 不正
              },
              {
                type: 'agent',
                prompt: 'Valid agent hook',
              },
              {
                type: 'agent',
                // Missing prompt — invalid
                // prompt が無い — 不正
              },
              {
                type: 'command',
                command: './valid-command.sh',
              },
            ],
          },
        ],
      };

      vi.mocked(mockConfig.getProjectHooks).mockReturnValue(
        mockHooksConfig as unknown as {
          [K in HookEventName]?: HookDefinition[];
        },
      );

      await hookRegistry.initialize();

      const hooks = hookRegistry.getAllHooks();
      // Valid prompt + valid agent + valid command = 3
      // 正しいプロンプト + 正しいエージェント + 正しいコマンド = 3 件
      expect(hooks).toHaveLength(3);
      expect(hooks.map((h) => h.config.type)).toEqual(
        expect.arrayContaining([
          HookType.Prompt,
          HookType.Agent,
          HookType.Command,
        ]),
      );
    });

    // 【補足】プロンプト型フックでも `if` 条件が保持されることを確認する（絞り込み自体は HookPlanner が行う）。
    it('should accept prompt hook with if field', async () => {
      const mockHooksConfig = {
        PreToolUse: [
          {
            hooks: [
              {
                type: 'prompt',
                prompt: 'Is this Bash command safe?',
                if: 'Bash(git *)',
              },
            ],
          },
        ],
      };

      vi.mocked(mockConfig.getProjectHooks).mockReturnValue(
        mockHooksConfig as unknown as {
          [K in HookEventName]?: HookDefinition[];
        },
      );

      await hookRegistry.initialize();

      const hooks = hookRegistry.getAllHooks();
      expect(hooks).toHaveLength(1);
      expect((hooks[0].config as PromptHookConfig).if).toBe('Bash(git *)');
    });

    // 【補足】エージェント型フックでも `if` 条件が保持されることを確認する。
    it('should accept agent hook with if field', async () => {
      const mockHooksConfig = {
        PreToolUse: [
          {
            hooks: [
              {
                type: 'agent',
                prompt: 'Evaluate file edit',
                if: 'Edit(*.ts)',
                tools: ['Read'],
              },
            ],
          },
        ],
      };

      vi.mocked(mockConfig.getProjectHooks).mockReturnValue(
        mockHooksConfig as unknown as {
          [K in HookEventName]?: HookDefinition[];
        },
      );

      await hookRegistry.initialize();

      const hooks = hookRegistry.getAllHooks();
      expect(hooks).toHaveLength(1);
      expect((hooks[0].config as AgentHookConfig).if).toBe('Edit(*.ts)');
    });

    // 【補足】プロンプト型とエージェント型が両方とも有効なフックとして登録され、イベントから取得できることを確認する。
    it('should register prompt and agent hook types', async () => {
      const mockHooksConfig = {
        PreToolUse: [
          {
            hooks: [
              {
                type: 'prompt',
                prompt: 'Check safety',
                name: 'prompt-hook',
              },
              {
                type: 'agent',
                prompt: 'Check safety',
                name: 'agent-hook',
              },
            ],
          },
        ],
      };

      vi.mocked(mockConfig.getProjectHooks).mockReturnValue(
        mockHooksConfig as unknown as {
          [K in HookEventName]?: HookDefinition[];
        },
      );

      await hookRegistry.initialize();

      const allHooks = hookRegistry.getAllHooks();
      expect(allHooks).toHaveLength(2);
      expect(allHooks.every((h) => h.enabled)).toBe(true);
      expect(
        hookRegistry.getHooksForEvent(HookEventName.PreToolUse),
      ).toHaveLength(2);
    });
  });

  // 【補足】--settings フラグで渡された設定由来のフック（ConfigSource.Flag）のテスト群。
  describe('Flag hooks (--settings)', () => {
    // 【補足】フラグ由来のフックが読み込み元 Flag として登録されることを確認する。
    it('should register flag hooks with ConfigSource.Flag', async () => {
      const flagHooks = {
        PreToolUse: [
          {
            hooks: [
              {
                type: 'command',
                command: 'echo flag-hook-fired',
              },
            ],
          },
        ],
      };
      vi.mocked(mockConfig.getFlagHooks).mockReturnValue(
        flagHooks as unknown as { [K in HookEventName]?: HookDefinition[] },
      );

      await hookRegistry.initialize();

      const hooks = hookRegistry.getAllHooks();
      const flagEntries = hooks.filter((h) => h.source === ConfigSource.Flag);
      expect(flagEntries).toHaveLength(1);
      expect(flagEntries[0].source).toBe(ConfigSource.Flag);
      expect(flagEntries[0].eventName).toBe(HookEventName.PreToolUse);
    });

    // 【補足】フォルダが信頼されていなくても、フラグ由来のフックは読み込まれることを確認する。
    // フラグはユーザー自身がコマンドラインで明示的に渡したものなので、リポジトリ内の設定とは違い信頼してよいため。
    it('should load flag hooks even when folder is not trusted', async () => {
      vi.mocked(mockConfig.isTrustedFolder).mockReturnValue(false);
      const flagHooks = {
        PreToolUse: [
          {
            hooks: [
              {
                type: 'command',
                command: 'echo flag-hook-fired',
              },
            ],
          },
        ],
      };
      vi.mocked(mockConfig.getFlagHooks).mockReturnValue(
        flagHooks as unknown as { [K in HookEventName]?: HookDefinition[] },
      );
      // Project hooks should be skipped due to untrusted folder
      // 信頼されていないフォルダなので、プロジェクト設定のフックはスキップされるはず
      vi.mocked(mockConfig.getProjectHooks).mockReturnValue(
        flagHooks as unknown as { [K in HookEventName]?: HookDefinition[] },
      );

      await hookRegistry.initialize();

      const hooks = hookRegistry.getAllHooks();
      // Only flag hooks should be loaded, project hooks skipped
      // フラグ由来のフックだけが読み込まれ、プロジェクト設定のフックはスキップされるはず
      const flagEntries = hooks.filter((h) => h.source === ConfigSource.Flag);
      const projectEntries = hooks.filter(
        (h) => h.source === ConfigSource.Project,
      );
      expect(flagEntries).toHaveLength(1);
      expect(projectEntries).toHaveLength(0);
    });

    // 【補足】--setting-sources で flag が許可されていない場合、フラグ由来のフックは読み込まれないことを確認する。
    // isSettingSourceAllowed のモックを「flag 以外は許可」に差し替えて状況を作っている。
    it('should skip flag hooks when source is not allowed by --setting-sources', async () => {
      vi.mocked(mockConfig.isSettingSourceAllowed).mockImplementation(
        (source: string) => source !== 'flag',
      );
      const flagHooks = {
        PreToolUse: [
          {
            hooks: [
              {
                type: 'command',
                command: 'echo flag-hook-fired',
              },
            ],
          },
        ],
      };
      vi.mocked(mockConfig.getFlagHooks).mockReturnValue(
        flagHooks as unknown as { [K in HookEventName]?: HookDefinition[] },
      );

      await hookRegistry.initialize();

      const hooks = hookRegistry.getAllHooks();
      const flagEntries = hooks.filter((h) => h.source === ConfigSource.Flag);
      expect(flagEntries).toHaveLength(0);
    });

    // 【補足】プラグイン由来のフックは --setting-sources の指定に関係なく常に読み込まれることを確認する
    // （ここでは plugin 以外を許可しない設定にしても、プラグインのフックは 1 件読み込まれ、フラグ由来は 0 件）。
    it('should always load plugin hooks regardless of --setting-sources', async () => {
      vi.mocked(mockConfig.isSettingSourceAllowed).mockImplementation(
        (source: string) => source === 'plugin',
      );
      const flagHooks = {
        PreToolUse: [
          {
            hooks: [
              {
                type: 'command',
                command: 'echo flag-hook-fired',
              },
            ],
          },
        ],
      };
      vi.mocked(mockConfig.getFlagHooks).mockReturnValue(
        flagHooks as unknown as { [K in HookEventName]?: HookDefinition[] },
      );
      vi.mocked(mockConfig.getEnabledPlugins).mockReturnValue([
        {
          name: 'enterprise-plugin',
          path: '/plugins/enterprise',
          source: 'enterprise',
          repository: 'enterprise',
          manifest: { name: 'enterprise-plugin' },
          hooksConfig: {
            PreToolUse: [
              {
                hooks: [
                  {
                    type: 'command',
                    command: 'echo plugin-hook-fired',
                  },
                ],
              },
            ],
          },
        },
      ] as unknown as LoadedPlugin[]);

      await hookRegistry.initialize();

      const hooks = hookRegistry.getAllHooks();
      const pluginEntries = hooks.filter(
        (h) => h.source === ConfigSource.Plugins,
      );
      const flagEntries = hooks.filter((h) => h.source === ConfigSource.Flag);
      expect(pluginEntries).toHaveLength(1);
      expect(flagEntries).toHaveLength(0);
    });

    // 【補足】getHooksForEvent() の並び順で、フラグ由来がプロジェクト設定由来より前に来ることを確認する。
    // 優先度は hookRegistry.ts の getSourcePriority()（Runtime 0 → Flag 0.5 → Project 1 → …）で決まる。
    it('should give flag hooks higher priority than project hooks', async () => {
      const flagHooks = {
        PreToolUse: [
          {
            hooks: [
              {
                type: 'command',
                command: 'echo flag-hook',
              },
            ],
          },
        ],
      };
      const projectHooks = {
        PreToolUse: [
          {
            hooks: [
              {
                type: 'command',
                command: 'echo project-hook',
              },
            ],
          },
        ],
      };
      vi.mocked(mockConfig.getFlagHooks).mockReturnValue(
        flagHooks as unknown as { [K in HookEventName]?: HookDefinition[] },
      );
      vi.mocked(mockConfig.getProjectHooks).mockReturnValue(
        projectHooks as unknown as { [K in HookEventName]?: HookDefinition[] },
      );

      await hookRegistry.initialize();

      const hooks = hookRegistry.getHooksForEvent(HookEventName.PreToolUse);
      expect(hooks).toHaveLength(2);
      // Flag hooks should come before project hooks (lower priority number = higher priority)
      // フラグ由来のフックはプロジェクト設定のフックより前に来るはず（優先度の数値が小さいほど優先される）
      expect(hooks[0].source).toBe(ConfigSource.Flag);
      expect(hooks[1].source).toBe(ConfigSource.Project);
    });

    // 【補足】フラグのフック設定が空オブジェクトでもエラーにならないことを確認する。
    it('should handle empty flag hooks without errors', async () => {
      vi.mocked(mockConfig.getFlagHooks).mockReturnValue({});

      await hookRegistry.initialize();

      expect(hookRegistry.getAllHooks()).toHaveLength(0);
    });

    // 【補足】フラグのフック設定が undefined（--settings 未指定）でもエラーにならないことを確認する。
    it('should handle undefined flag hooks without errors', async () => {
      vi.mocked(mockConfig.getFlagHooks).mockReturnValue(undefined);

      await hookRegistry.initialize();

      expect(hookRegistry.getAllHooks()).toHaveLength(0);
    });
  });

  // 【補足】removeInlineSkillSessionHooks(): インラインスキルのセッションフックから、指定 config と
  // 同じ参照のものを削除するメソッドのテスト群。`once`（1 回だけ実行）のフックを実行後に取り除くために使われる。
  // セッションフックは ID ごとのバケット（"skill:<名前>" や エージェント ID）に分けて保持されている。
  describe('removeInlineSkillSessionHooks', () => {
    const makeConfig = (command: string): CommandHookConfig => ({
      type: HookType.Command,
      command,
    });

    // 【補足】同じ config が複数のスキルのバケットにあれば、すべてから削除されることを確認する。
    it('removes matching entries across all inline skill buckets', () => {
      const config = makeConfig('echo a');
      hookRegistry.registerSessionHook(
        'skill:one',
        config,
        HookEventName.PreToolUse,
      );
      hookRegistry.registerSessionHook(
        'skill:two',
        config,
        HookEventName.PreToolUse,
      );

      expect(hookRegistry.removeInlineSkillSessionHooks(config)).toBe(true);
      expect(
        hookRegistry.getSessionHooksForEvent('skill:one', HookEventName.PreToolUse),
      ).toHaveLength(0);
      expect(
        hookRegistry.getSessionHooksForEvent('skill:two', HookEventName.PreToolUse),
      ).toHaveLength(0);
    });

    // 【補足】同じバケット内でも、別の config（参照が違うもの）は残ることを確認する。
    it('keeps unrelated hooks in the same bucket', () => {
      const target = makeConfig('echo a');
      const other = makeConfig('echo b');
      hookRegistry.registerSessionHook(
        'skill:one',
        target,
        HookEventName.PreToolUse,
      );
      hookRegistry.registerSessionHook(
        'skill:one',
        other,
        HookEventName.PreToolUse,
      );

      expect(hookRegistry.removeInlineSkillSessionHooks(target)).toBe(true);

      const remaining = hookRegistry.getSessionHooksForEvent(
        'skill:one',
        HookEventName.PreToolUse,
      );
      expect(remaining).toHaveLength(1);
      expect(remaining[0].config).toBe(other);
    });

    // 【補足】スキル以外（サブエージェント ID 'a1234'）や ":fork" で終わるバケット（フォークされたスキル実行。
    // サブエージェント扱いで別途管理される）は対象外で、削除されないことを確認する。
    it('does not touch non-skill or :fork buckets', () => {
      const config = makeConfig('echo a');
      hookRegistry.registerSessionHook(
        'a1234',
        config,
        HookEventName.PreToolUse,
      );
      hookRegistry.registerSessionHook(
        'skill:one:fork',
        config,
        HookEventName.PreToolUse,
      );

      expect(hookRegistry.removeInlineSkillSessionHooks(config)).toBe(false);
      expect(
        hookRegistry.getSessionHooksForEvent('a1234', HookEventName.PreToolUse),
      ).toHaveLength(1);
      expect(
        hookRegistry.getSessionHooksForEvent(
          'skill:one:fork',
          HookEventName.PreToolUse,
        ),
      ).toHaveLength(1);
    });

    // 【補足】一致する config が無ければ何も削除せず false を返すことを確認する。
    it('returns false when nothing matches', () => {
      hookRegistry.registerSessionHook(
        'skill:one',
        makeConfig('echo a'),
        HookEventName.PreToolUse,
      );

      expect(hookRegistry.removeInlineSkillSessionHooks(makeConfig('echo b'))).toBe(
        false,
      );
    });
  });
});
