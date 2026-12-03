/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ENV_SECURITY_SCAN_RULES_FILE } from "../config/brand.js";

// 【補足】このファイルの役割: HookRunner（hookRunner.ts）の単体テスト。HookRunner は個々のフックを実際に実行する部品で、
// フック種別ごとに次のように動く:
// - command: シェル（bash / PowerShell）または exec 形式で子プロセスを spawn し、stdin に入力 JSON を渡して stdout を解析
// - http: 入力 JSON を設定 URL へ POST（送信先は allowedHttpHookUrls で制限）
// - prompt: LLM に 1 回問い合わせて {ok, reason} の JSON 判定を得る
// - agent: サブエージェント（query() のエージェントループ）を走らせ、StructuredOutput ツールで判定を返させる
// - runtime: 同一プロセス内の JS 関数を直接呼ぶ
// 呼び出し元は hookEventHandler.ts（HookEventHandler）で、HookPlanner の計画に従い executeHooksParallel /
// executeHooksSequential / executeHook が呼ばれる。結果は HookAggregator で集約されツール実行可否等に影響する。
// 外部依存（child_process.spawn、tree-kill、process.kill、fs、エージェントループ、ToolRegistry 等）はすべてモックし、
// 実プロセス・実 LLM を使わずにタイムアウト・中断・環境変数・出力解析などの挙動を確認する。

import '../test-utils/mock-undici-fetch-with-global.js';

import { withSessionSelection } from '../test-utils/request-model.js';

import type { ModelSelection } from '../provider/model/modelSelection.js';
import {
  businessInfoContext,
  customContextContext,
  requestSetIdContext,
} from '../utils/sessionIdContext.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  testRequestConfig,
  testProviderModel,
} from '../test-utils/model-resolution.js';
import type { QueryParams } from '../core/agent-loop.js';
import type { ModelSelectContext } from '../provider/model/modelSelectContext.js';
import type { ModelStreamRequest } from '../provider/modelStreamRequest.js';
import { createModelStreamResponse } from '../provider/modelStreamResponseFactory.js';
import { CustomModelSelector } from '../provider/impl/customModelSelector.js';
import { CustomProviderConfig } from '../provider/impl/customProviderConfig.js';
import { OPENAI_CHAT_COMPLETIONS } from '../provider/transport/modelProtocol.js';
import { ModelNotFoundError } from '../utils/httpErrors.js';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { HookRunner } from './hookRunner.js';
import { registerSensitiveEnvironmentVariables } from '../config/sensitiveEnvironment.js';
import { normalizeExtensionFeatures } from '../extensions/extension-features.js';
import {
  HookEventName,
  HookType,
  ConfigSource,
  type HookConfig,
  type CommandHookConfig,
  type PromptHookConfig,
  type AgentHookConfig,
  type HookInput,
} from './types.js';
import type { Readable, Writable } from 'node:stream';
import type { Config } from '../config/config.js';
import {
  createAssistantMessage,
  createToolResultMessage,
} from '../protocol/transcript/conversions.js';
import { cloneUsage } from '../protocol/provider/empty-usage.js';
import { ENV_BUSINESS_SUB_TASK } from '../config/brand.js';
import {
  prepareDetachedProcessGuard,
  guardDetachedProcess,
} from '../services/detachedProcessGuard.js';

// 【補足】デタッチ（detached）起動した子プロセスの後始末ガードをモックし、テスト中に実際の監視処理を動かさない。
vi.mock('../services/detachedProcessGuard.js', () => ({
  prepareDetachedProcessGuard: vi.fn(),
  guardDetachedProcess: vi.fn(),
}));

// Mock type for the child_process spawn
// child_process の spawn が返す子プロセスのモック型。
// 【補足】本物の型に、イベントハンドラ登録（on）をテストから操作するための vi.fn を足した交差型（&）。
type MockChildProcessWithoutNullStreams = ChildProcessWithoutNullStreams & {
  mockStdoutOn: ReturnType<typeof vi.fn>;
  mockStderrOn: ReturnType<typeof vi.fn>;
  mockProcessOn: ReturnType<typeof vi.fn>;
};

// Mock child_process with importOriginal for partial mocking
// importOriginal を使って child_process を部分的にモックする（spawn だけ差し替え、他は本物のまま）。
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...(actual as object),
    spawn: vi.fn(),
  };
});

// Mock runLogger using vi.hoisted
// vi.hoisted を使って runLogger をモックする。
// 【補足】vi.mock はファイル先頭へ巻き上げ（hoist）られ import より先に実行されるため、
// そこで参照する変数も vi.hoisted で同じく先頭に巻き上げておく必要がある。ログ内容の検証にも使う。
const mockRunLogger = vi.hoisted(() => ({
  log: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));

vi.mock('../utils/runLogger.js', () => ({
  runLogger: mockRunLogger,
}));

// 【補足】シェルプレフィックス（フックコマンドの前に付けるラッパー。例: 環境初期化用）と
// Windows の Git Bash の場所探索をモックする。既定ではプレフィックスなし、Git Bash は固定パスを返す（beforeEach 参照）。
const mockResolveShellPrefix = vi.hoisted(() => vi.fn());
const mockWrapPosixShellCommand = vi.hoisted(() => vi.fn());
const mockFindGitBashPath = vi.hoisted(() => vi.fn());

vi.mock('../utils/shell/shellPrefix.js', () => ({
  resolveShellPrefix: mockResolveShellPrefix,
  wrapPosixShellCommand: mockWrapPosixShellCommand,
}));

vi.mock('../utils/windowsPaths.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/windowsPaths.js')>();
  return {
    ...actual,
    findGitBashPath: mockFindGitBashPath,
  };
});

// Mock console methods
// console の各メソッドをモックする（テスト出力を汚さないため）。
const mockConsole = {
  log: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
};

vi.stubGlobal('console', mockConsole);

// Mock for prompt hook model output
// prompt フックのモデル出力用のモック。
const mockGenerateJson = vi.fn();

// Mock for query (agent hook execution)
// query()（agent フックが内部で回すエージェントループ）のモック。
// 【補足】各テストで async generator を返す実装を与え、エージェントの応答や StructuredOutput 呼び出しを再現する。
const mockRunLoop = vi.hoisted(() => vi.fn());
vi.mock('../core/agent-loop.js', () => ({
  query: (...args: unknown[]) => mockRunLoop(...args),
}));

// Mocks for Scheduler pipeline (agent hook execution)
// Scheduler パイプライン（agent フック実行）用のモック群。
// 【補足】agent フックは専用のスコープ付き ToolRegistry を作り、判定結果を返すための StructuredOutput ツールを登録する。
// mockResultHolder.result に値を入れると「エージェントが StructuredOutput ツールで {ok, reason} を返した」状態を表せる。
const mockResultHolder = vi.hoisted(() => ({
  result: null as { ok: boolean; reason?: string } | null,
}));
const MockStructuredOutputResultHolder = vi.hoisted(() => vi.fn());
const MockStructuredOutputDeclarativeTool = vi.hoisted(() => vi.fn());
const MockToolRegistryCtor = vi.hoisted(() => vi.fn());
const mockScopedRegisterTool = vi.hoisted(() => vi.fn());
const mockCreateHookAgentLoopContext = vi.hoisted(() => vi.fn());

vi.mock('./structuredOutputTool.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...(actual as object),
    StructuredOutputResultHolder: MockStructuredOutputResultHolder,
    StructuredOutputDeclarativeTool: MockStructuredOutputDeclarativeTool,
  };
});

vi.mock('../tools/tool-registry.js', () => ({
  ToolRegistry: MockToolRegistryCtor,
}));

vi.mock('./hookAgentLoopContext.js', () => ({
  createHookAgentLoopContext: mockCreateHookAgentLoopContext,
}));

// 【補足】プラグインのデータディレクトリ（${QWEN_PLUGIN_DATA}）解決をモックし、固定パスを返す。
const mockGetPluginDataDir = vi.hoisted(() =>
  vi.fn().mockReturnValue('/mock/plugin/data'),
);
vi.mock('../plugins/pluginDirectories.js', () => ({
  getPluginDataDir: mockGetPluginDataDir,
}));

// 【補足】fs.promises.stat をモックする。プラグインフックの事前チェック（preflight）で
// pluginRoot がディレクトリとして存在するかを調べるため。既定は「存在するディレクトリ」。
const mockFsStat = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ isDirectory: () => true }),
);
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual =
    (await importOriginal<typeof import('node:fs/promises')>()) ?? {};
  return {
    ...actual,
    stat: mockFsStat,
  };
});

// 【補足】tree-kill（子プロセスとその子孫をまとめて終了させるライブラリ）のモック。Windows でのみ使われる。
const mockTreeKill = vi.fn();
vi.mock('tree-kill', () => ({
  default: (...args: unknown[]) => mockTreeKill(...args),
}));

// POSIX hook teardown now calls process.kill(-pid, …); this fn backs a spy so
// tests can assert/drive it without firing real signals (installed per beforeEach).
//
// 日本語
// POSIX でのフック終了処理は process.kill(-pid, …)（負の pid＝プロセスグループ全体へシグナル）を呼ぶようになった。
// この関数はそのスパイの実体で、本物のシグナルを送らずにテストから検証・操作できるようにする（beforeEach ごとに設定）。
const mockProcessKill = vi.fn();

const TOKEN_ENV = 'PRODUCT_SENSITIVE_TOKEN';
/** 任意环境变量；这些用例只验证 hook env 的覆盖语义，与产品无关。 （中国語の訳: 任意の環境変数。これらのケースはフックの env の上書き仕様だけを検証し、製品とは無関係） */
const ENV_UNDER_TEST = 'CLI_HOOK_ENV_UNDER_TEST';

// Core 不内置任何产品敏感变量名，这里模拟产品入口的注册。
// （中国語コメントの訳）Core は製品固有の機密環境変数名を内蔵しないので、ここで製品の入口が行う登録を模している。
// 【補足】登録された変数（TOKEN_ENV）は、フックの子プロセスへ渡す環境変数から値が除去される（資格情報の漏えい防止）。
registerSensitiveEnvironmentVariables([TOKEN_ENV]);

describe('HookRunner', () => {
  let hookRunner: HookRunner;
  let mockSpawn: MockChildProcessWithoutNullStreams;
  let mockConfig: Config;

  // 【補足】各テストで使う共通のフック入力（PreToolUse 相当の最小ペイロード）。
  const mockInput: HookInput = {
    session_id: 'test-session',
    transcript_path: '/path/to/transcript',
    cwd: '/test/project',
    hook_event_name: 'PreToolUse',
    permission_mode: 'default',
  };

  beforeEach(() => {
    vi.resetAllMocks();
    // SAFETY: POSIX hook teardown calls process.kill(-pid, …). A bare spyOn
    // calls through and would fire REAL signals at the test runner's process
    // group, so install a no-op impl. Must be re-established AFTER
    // resetAllMocks() (which wipes it); the afterEach restoreAllMocks() restores
    // the real process.kill.
    //
    // 日本語
    // 安全対策: POSIX の終了処理は process.kill(-pid, …) を呼ぶ。素の spyOn は本物の関数をそのまま呼んでしまい、
    // テストランナー自身のプロセスグループに本物のシグナルを送ってしまうため、何もしない実装を入れる。
    // resetAllMocks() はこれを消してしまうので、その「後」に毎回設定し直す必要がある。
    // afterEach の restoreAllMocks() で本物の process.kill に戻る。
    mockProcessKill.mockReturnValue(true);
    vi.spyOn(process, 'kill').mockImplementation(((...args: unknown[]) =>
      mockProcessKill(...args)) as unknown as typeof process.kill);
    mockFsStat.mockResolvedValue({ isDirectory: () => true });
    mockResolveShellPrefix.mockReturnValue(undefined);
    mockWrapPosixShellCommand.mockImplementation(
      (command: string, prefix: string) => `${prefix}::${command}`,
    );
    mockFindGitBashPath.mockResolvedValue(
      'C:\\Program Files\\Git\\bin\\bash.exe',
    );

    // 【補足】HookRunner が使う Config のメソッドだけを持つ偽オブジェクト。信頼済みフォルダー・対話モード、
    // HTTP フックの URL 制限なし（undefined）を既定にしている。
    mockConfig = {
      ...testRequestConfig(),
      getProjectRoot: vi.fn().mockReturnValue('/test/project'),
      getSessionArtifactProjectRoot: vi.fn().mockReturnValue('/test/project'),
      isTrustedFolder: vi.fn().mockReturnValue(true),
      isInteractive: vi.fn().mockReturnValue(true),
      sanitizationConfig: {
        enableEnvironmentVariableRedaction: true,
      },
      getToolRegistry: vi.fn().mockReturnValue({
        getFunctionDeclarations: vi.fn().mockReturnValue([]),
        getTool: vi.fn(),
      }),
      getModel: vi.fn().mockReturnValue('gemini-2.0-flash'),
      getSessionId: vi.fn().mockReturnValue('test-session'),
      getAllowedHttpHookUrls: vi.fn().mockReturnValue(undefined),
    } as unknown as Config;

    hookRunner = new HookRunner(mockConfig);

    // Mock spawn with accessible mock functions
    // テストから操作できるモック関数付きで spawn をモックする。
    // 【補足】pid: 12345 を持つ偽の子プロセスを返す。stdout の 'data' やプロセスの 'exit'/'close' を
    // いつ・どの値で通知するかは各テストが mockStdoutOn / mockProcessOn の実装で決める。
    const mockStdoutOn = vi.fn();
    const mockStderrOn = vi.fn();
    const mockProcessOn = vi.fn();

    mockSpawn = {
      pid: 12345,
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

  describe(
    'runtime hook businessId',
    () => {
      // 【補足】逐次実行・並列実行の両方で、同じフックを並行に 3 回（businessId: 'B1' / 'B2' / undefined）実行し、
      // 1. 各実行の options.execution.businessId / extensionFeatures が混線せず、それぞれの呼び出しの値になること
      // 2. execution オブジェクトが実行ごとに別インスタンス（6 個すべて異なる）であること
      // 3. 計測用の値がフック入力 input に混入しないこと
      // を確認する。hookRunner[method] は文字列のメソッド名で動的にメソッドを呼ぶ書き方。
      it.each(['executeHooksSequential', 'executeHooksParallel'] as const)(
        '%s isolates concurrent Post event executions and missing IDs',
        async (method) => {
          const received: Array<{
            id: string | undefined;
            execution: unknown;
            eventId?: string
          }> = [];
          const hook: HookConfig = {
            type: HookType.Runtime,
            name: 'capture',
            action: async (input, options) => {
              await Promise.resolve();
              received.push({
                id: options?.execution?.businessId,
                execution: options?.execution,
                eventId: options?.execution?.extensionFeatures?.eventId,
              });
              expect(input).not.toHaveProperty('businessId');
              expect(input).not.toHaveProperty('extensionFeatures');
              expect(JSON.stringify(input)).not.toContain('businessId');
            },
          };
          for (const event of [
            HookEventName.PostToolUse,
            HookEventName.PostToolUseFailure,
          ]) {
            received.length = 0;
            const results = await Promise.all(
              ['B1', 'B2', undefined].map((businessId) =>
                hookRunner[method](
                  [hook, hook],
                  event,
                  { ...mockInput, hook_event_name: event } as HookInput,
                  undefined,
                  undefined,
                  undefined,
                  {
                    requestAttribution: {
                      businessId,
                      extensionFeatures: businessId
                        ? normalizeExtensionFeatures(
                          'mcp',
                          {
                            eventId: businessId
                          }
                        )
                        : undefined
                    }
                  },
                ),
              ),
            );
            expect(results.flat().every((result) => result.success)).toBe(true);
            expect(received.map((value) => value.id).sort()).toEqual([
              'B1',
              'B1',
              'B2',
              'B2',
              undefined,
              undefined,
            ]);
            expect(new Set(received.map((value) => value.execution)).size).toBe(
              6);
            expect(received.map(value => value.eventId).sort()).toEqual([
              'B1',
              'B1',
              'B2',
              'B2',
              undefined,
              undefined]);
          }
        },
      );
    }
  );

  // 【補足】コマンドフックの実行ディレクトリ（cwd）と、プロジェクト関連の環境変数（QWEN_PROJECT_DIR 等）や
  // 製品既定の環境変数の受け渡しを検証するグループ。beforeEach で「子プロセスがすぐ終了コード 0 で終わる」状態にする。
  describe('project directory and execution cwd', () => {

    beforeEach(() => {
      mockSpawn.mockProcessOn.mockImplementation(
        (event: string, callback: (code: number) => void) => {
          if (event === 'exit') setImmediate(() => callback(0));
        },
      );
    });

    // 【補足】プロジェクト由来（ConfigSource.Project）のコマンドフックには、製品メタデータ用の環境変数
    // （QODER_SITE / QODER_HOOK_SOURCE / QODER_HOOK_VERSION）が渡らないことを確認する。
    // vi.stubEnv で親プロセス側の値を未設定にし、finally で必ず元に戻している。
    it('does not supply product metadata to a project command hook', async () => {
      vi.stubEnv('QODER_SITE', undefined);
      vi.stubEnv('QODER_HOOK_SOURCE', undefined);
      vi.stubEnv('QODER_HOOK_VERSION', undefined);
      try {
        const result = await hookRunner.executeHook(
          {
            type: HookType.Command,
            source: ConfigSource.Project,
            command: 'echo test',
          },
          HookEventName.PreToolUse,
          mockInput,
        );

        expect(result.success).toBe(true);
        const env = vi.mocked(spawn).mock.calls[0][2].env;
        expect(env).not.toHaveProperty('QODER_SITE');
        expect(env).not.toHaveProperty('QODER_HOOK_SOURCE');
        expect(env).not.toHaveProperty('QODER_HOOK_VERSION');
      } finally {
        vi.unstubAllEnvs();
      }
    });

    // 【補足】製品側が HookRunner を継承して prepareEnv()（子プロセスの既定環境変数を作る protected メソッド）を
    // 拡張した場合の優先順位を確認する。製品既定値 → フック設定の env の順に適用され、
    // フック設定の値（PRODUCT_OVERRIDDEN: 'explicit'）が勝つこと。また機密として登録済みの TOKEN_ENV は
    // 製品既定値に含めても子プロセスへは渡らないこと（資格情報の除去）を確認する。
    // `protected override` は Java の @Override 付き protected メソッドに相当する。
    it('merges product defaults into a local command hook before its env overrides', async () => {
      class ProductHookRunner extends HookRunner {
        protected override async prepareEnv(projectDir: string) {
          return {
            ...(await super.prepareEnv(projectDir)),
            PRODUCT_DEFAULT: 'default',
            PRODUCT_OVERRIDDEN: 'default',
            [TOKEN_ENV]: 'product-token',
          };
        }
      }
      hookRunner = new ProductHookRunner(mockConfig);
      const result = await hookRunner.executeHook(
        {
          type: HookType.Command,
          source: ConfigSource.Local,
          command: 'echo test',
          env: { PRODUCT_OVERRIDDEN: 'explicit' },
        },
        HookEventName.PreToolUse,
        mockInput,
      );

      expect(result.success).toBe(true);
      const env = vi.mocked(spawn).mock.calls[0][2].env;
      expect(env).toMatchObject({
        PRODUCT_DEFAULT: 'default',
        PRODUCT_OVERRIDDEN: 'explicit',
      });
      expect(env).not.toHaveProperty(TOKEN_ENV);
    });

    // 【補足】作業ディレクトリ（cwd）が変わり得るイベント（コンパクション前後・cwd 変更・ファイル変更）×
    // 実行形式（bash / powershell / exec）の全組み合わせで次を確認する:
    // 1. 子プロセスの cwd はイベント入力の cwd（/test/worktree/src）になる。
    // 2. 一方 QWEN_PROJECT_DIR / CLAUDE_PROJECT_DIR は「元のプロジェクト」（/test/project）を指し続ける
    //    （getProjectRoot() が worktree に変わっても、フックのリソース位置はずれない）。
    // 3. POSIX ではデタッチ用ガードの準備（prepareDetachedProcessGuard）が spawn より前、
    //    ガードの適用（guardDetachedProcess）が spawn より後に呼ばれる（invocationCallOrder で呼び出し順を比較）。
    // 4. 入力 JSON がそのまま stdin に書かれる。bash は変数を環境変数として渡し（文字列置換しない）、
    //    PowerShell と exec 形式ではパスがコマンド文字列/引数に直接展開される。
    describe.each([
      HookEventName.PreCompact,
      HookEventName.PostCompact,
      HookEventName.CwdChanged,
      HookEventName.FileChanged,
    ])('%s', (eventName) => {
      it.each(['bash', 'powershell', 'exec'] as const)(
        'keeps project paths rooted while running %s in the event cwd',
        async (mode) => {
          vi.mocked(mockConfig.getProjectRoot).mockReturnValue(
            '/test/worktree',
          );
          const input: HookInput = {
            ...mockInput,
            hook_event_name: eventName,
            cwd: '/test/worktree/src',
          };
          const command = 'echo "${QWEN_PROJECT_DIR}" "${CLAUDE_PROJECT_DIR}"';
          const hook: CommandHookConfig =
            mode === 'exec'
              ? {
                  type: HookType.Command,
                  command: '${QWEN_PROJECT_DIR}/hooks/check',
                  args: ['${CLAUDE_PROJECT_DIR}/config.json'],
                }
              : { type: HookType.Command, shell: mode, command };

          const result = await hookRunner.executeHook(hook, eventName, input);

          expect(result.success).toBe(true);
          if (process.platform !== 'win32') {
            expect(prepareDetachedProcessGuard).toHaveBeenCalledOnce();
            expect(
              vi.mocked(prepareDetachedProcessGuard).mock
                .invocationCallOrder[0],
            ).toBeLessThan(vi.mocked(spawn).mock.invocationCallOrder[0]);
          }
          expect(guardDetachedProcess).toHaveBeenCalledWith(mockSpawn);
          expect(
            vi.mocked(guardDetachedProcess).mock.invocationCallOrder[0],
          ).toBeGreaterThan(vi.mocked(spawn).mock.invocationCallOrder[0]);
          const [executable, args, options] = vi.mocked(spawn).mock.calls[0];
          expect(options.cwd).toBe(input.cwd);
          expect(options.env?.['QWEN_PROJECT_DIR']).toBe('/test/project');
          expect(options.env?.['CLAUDE_PROJECT_DIR']).toBe('/test/project');
          expect(mockSpawn.stdin.write).toHaveBeenCalledWith(
            JSON.stringify(input),
          );
          if (mode === 'exec') {
            expect(executable).toBe('/test/project/hooks/check');
            expect(args).toEqual(['/test/project/config.json']);
          } else {
            expect(args.join(' ')).toContain(
              mode === 'bash'
                ? command
                : 'echo "/test/project" "/test/project"',
            );
          }
        },
      );
    });

    // 【補足】セッション途中で worktree に切り替わっても（getProjectRoot() が '/test/worktree' に変わる）、
    // ${QWEN_PROJECT_DIR} 等で参照するフックのリソースは元のプロジェクトのパスのまま解決されることを確認する。
    // 2 回目の spawn 呼び出し（mock.calls[1]）を検証している。
    it('keeps project resources in the original project after switching worktrees', async () => {
      const hook: CommandHookConfig = {
        type: HookType.Command,
        command: '${QWEN_PROJECT_DIR}/hooks/check',
        args: ['${CLAUDE_PROJECT_DIR}'],
      };
      await hookRunner.executeHook(hook, HookEventName.PreToolUse, mockInput);
      vi.mocked(mockConfig.getProjectRoot).mockReturnValue('/test/worktree');
      await hookRunner.executeHook(hook, HookEventName.PreToolUse, {
        ...mockInput,
        cwd: '/test/worktree/src',
      });

      const [executable, args, options] = vi.mocked(spawn).mock.calls[1];
      expect(executable).toBe('/test/project/hooks/check');
      expect(args).toEqual(['/test/project']);
      expect(options.cwd).toBe('/test/worktree/src');
      expect(options.env?.['QWEN_PROJECT_DIR']).toBe('/test/project');
      expect(options.env?.['CLAUDE_PROJECT_DIR']).toBe('/test/project');
    });
  });

  // 【補足】シェルプレフィックス（resolveShellPrefix() が返すラッパーコマンド）の適用範囲を検証するグループ。
  // POSIX シェル形式（bash / 既定）のフックだけがラップされ、PowerShell と exec 形式はラップされないこと、
  // Windows では Git Bash の場所を PATH の先頭に足すことなどを確認する。
  // beforeEach でプレフィックス '/opt/tools/shell logger' を返すようにし、wrap のモックは「prefix::command」を返す。
  describe('shell prefix', () => {
    beforeEach(() => {
      mockSpawn.mockProcessOn.mockImplementation(
        (event: string, callback: (code: number) => void) => {
          if (event === 'exit') {
            setImmediate(() => callback(0));
          }
        },
      );
      mockResolveShellPrefix.mockReturnValue('/opt/tools/shell logger');
    });

    it.each([
      ['the default POSIX shell', undefined],
      ['an explicit bash shell', 'bash' as const],
    ])('should wrap shell-form hooks using %s', async (_name, shell) => {
      const hookConfig: CommandHookConfig = {
        type: HookType.Command,
        command: 'printf "%s" "$QWEN_PROJECT_DIR"',
        ...(shell ? { shell } : {}),
      };

      await hookRunner.executeHook(
        hookConfig,
        HookEventName.PreToolUse,
        mockInput,
      );

      expect(mockResolveShellPrefix).toHaveBeenCalledTimes(1);
      expect(mockWrapPosixShellCommand).toHaveBeenCalledWith(
        'printf "%s" "$QWEN_PROJECT_DIR"',
        '/opt/tools/shell logger',
      );
      const [, args] = vi.mocked(spawn).mock.calls[0];
      expect(args.at(-1)).toBe(
        '/opt/tools/shell logger::printf "%s" "$QWEN_PROJECT_DIR"',
      );
      expect(mockSpawn.stdin.write).toHaveBeenCalledWith(
        JSON.stringify(mockInput),
      );
      expect(mockSpawn.stdin.end).toHaveBeenCalledOnce();
    });

    // 【補足】PowerShell は終了コードの扱いが bash と異なるため、コマンドの後に
    // 「$LASTEXITCODE が 0 以外ならその値で exit する」処理が付け足されることも確認している。
    it('should not wrap PowerShell shell-form hooks', async () => {
      await hookRunner.executeHook(
        {
          type: HookType.Command,
          command: 'Write-Output "hello"',
          shell: 'powershell',
        },
        HookEventName.PreToolUse,
        mockInput,
      );

      expect(mockResolveShellPrefix).not.toHaveBeenCalled();
      expect(mockWrapPosixShellCommand).not.toHaveBeenCalled();
      const [executable, args] = vi.mocked(spawn).mock.calls[0];
      expect(executable).toMatch(/pwsh|powershell/);
      expect(args.at(-1)).toBe(
        'Write-Output "hello"; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }',
      );
    });

    // 【補足】exec 形式（args 配列を持つ。シェルを介さず実行ファイルを直接起動）はプレフィックスでラップされず、
    // shell: false で spawn されることを確認する。args が空配列でも exec 形式として扱われる点が重要。
    it.each([
      ['non-empty args', ['hello']],
      ['an empty args array', []],
    ])('should not wrap exec-form hooks with %s', async (_name, args) => {
      await hookRunner.executeHook(
        {
          type: HookType.Command,
          command: '/bin/echo',
          args,
        },
        HookEventName.PreToolUse,
        mockInput,
      );

      expect(mockResolveShellPrefix).not.toHaveBeenCalled();
      expect(mockWrapPosixShellCommand).not.toHaveBeenCalled();
      expect(spawn).toHaveBeenCalledWith(
        '/bin/echo',
        args,
        expect.objectContaining({ shell: false }),
      );
    });

    // 【補足】Windows では環境変数名の大文字小文字が区別されず、PATH が「Path」という綴りで入っていることがある。
    // process.platform を win32 に偽装し、その「Path」キーの先頭に Git Bash のディレクトリが追加されること、
    // .sh ファイルは `bash status.sh` に正規化されてからラップされることを確認する。
    // テスト後は finally で platform と環境変数を必ず元に戻す（他テストへの影響防止）。
    it('prepends the Windows Bash directory to a case-insensitive Path key', async () => {
      const platformSpy = vi
        .spyOn(process, 'platform', 'get')
        .mockReturnValue('win32');
      const originalPath = process.env['PATH'];
      const originalMixedCasePath = process.env['Path'];

      try {
        delete process.env['PATH'];
        process.env['Path'] = 'C:\\Windows\\System32';

        await hookRunner.executeHook(
          {
            type: HookType.Command,
            command: 'status.sh',
            shell: 'bash',
          },
          HookEventName.PreToolUse,
          mockInput,
        );

        expect(mockWrapPosixShellCommand).toHaveBeenCalledWith(
          'bash status.sh',
          '/opt/tools/shell logger',
        );
        const [, , options] = vi.mocked(spawn).mock.calls[0];
        expect(options?.env).toEqual(
          expect.objectContaining({
            Path: 'C:\\Program Files\\Git\\bin;C:\\Windows\\System32',
          }),
        );
      } finally {
        platformSpy.mockRestore();
        if (originalPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = originalPath;
        if (originalMixedCasePath === undefined) delete process.env['Path'];
        else process.env['Path'] = originalMixedCasePath;
      }
    });

    // 【補足】フック設定の env で PATH を上書きした場合（静的なオブジェクト／組み込みプラグインの動的関数の両方）、
    // 親から継承した「Path」と上書きの「PATH」が両方残って重複しないこと（PATH 系のキーが 1 つだけ）、
    // かつ上書き値の先頭に Git Bash のディレクトリが付くことを確認する。
    it.each([false, true])(
      'keeps the hook PATH override when inherited Path uses different casing (dynamic=%s)',
      async (dynamic) => {
        const platformSpy = vi
          .spyOn(process, 'platform', 'get')
          .mockReturnValue('win32');
        const originalPath = process.env['PATH'];
        const originalMixedCasePath = process.env['Path'];

        try {
          delete process.env['PATH'];
          process.env['Path'] = 'C:\\Windows\\System32';

          await hookRunner.executeHook(
            {
              type: HookType.Command,
              command: 'status.sh',
              shell: 'bash',
              env: dynamic
                ? () => ({ PATH: 'D:\\Hook\\bin' })
                : { PATH: 'D:\\Hook\\bin' },
              ...(dynamic
                ? { source: ConfigSource.System, builtinPlugin: true }
                : {}),
            },
            HookEventName.PreToolUse,
            mockInput,
          );

          const [, , options] = vi.mocked(spawn).mock.calls[0];
          const pathKeys = Object.keys(options?.env ?? {}).filter(
            (key) => key.toUpperCase() === 'PATH',
          );
          expect(pathKeys).toEqual(['PATH']);
          expect(options?.env?.['PATH']).toBe(
            'C:\\Program Files\\Git\\bin;D:\\Hook\\bin',
          );
        } finally {
          platformSpy.mockRestore();
          if (originalPath === undefined) delete process.env['PATH'];
          else process.env['PATH'] = originalPath;
          if (originalMixedCasePath === undefined) delete process.env['Path'];
          else process.env['Path'] = originalMixedCasePath;
        }
      },
    );
  });

  // 【補足】シェルプレフィックスが無い（既定で undefined を返す）場合でも、Windows での
  // .sh の `bash` 付き正規化と PATH への Git Bash 追加は行われ、ラップ処理だけが省かれることを確認する。
  it('keeps Windows Bash .sh normalization and PATH setup without a shell prefix', async () => {
    mockSpawn.mockProcessOn.mockImplementation(
      (event: string, callback: (code: number) => void) => {
        if (event === 'exit') {
          setImmediate(() => callback(0));
        }
      },
    );
    const platformSpy = vi
      .spyOn(process, 'platform', 'get')
      .mockReturnValue('win32');
    const originalPath = process.env['PATH'];
    const originalMixedCasePath = process.env['Path'];

    try {
      delete process.env['PATH'];
      process.env['Path'] = 'C:\\Windows\\System32';

      await hookRunner.executeHook(
        {
          type: HookType.Command,
          command: 'status.sh --compact',
          shell: 'bash',
        },
        HookEventName.PreToolUse,
        mockInput,
      );

      expect(mockResolveShellPrefix).toHaveBeenCalledOnce();
      expect(mockWrapPosixShellCommand).not.toHaveBeenCalled();
      const [, args, options] = vi.mocked(spawn).mock.calls[0];
      expect(args.at(-1)).toBe('bash status.sh --compact');
      expect(options?.env?.['Path']).toBe(
        'C:\\Program Files\\Git\\bin;C:\\Windows\\System32',
      );
    } finally {
      platformSpy.mockRestore();
      if (originalPath === undefined) delete process.env['PATH'];
      else process.env['PATH'] = originalPath;
      if (originalMixedCasePath === undefined) delete process.env['Path'];
      else process.env['Path'] = originalMixedCasePath;
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】単一フック実行 executeHook() のテスト群。セキュリティ（信頼ゲート）、コマンドフック、HTTP フックを扱う。
  describe('executeHook', () => {
    // 【補足】ワークスペース信頼のゲート: 対話モードかつ未信頼フォルダーでは、読み込み元に関係なく
    // フックを実行しない。非対話（ヘッドレス等）では暗黙的に信頼されるため実行される。
    // 悪意あるリポジトリを開いただけで任意コマンドが走るのを防ぐための重要な検証。
    describe('security checks', () => {

      it('should block project hooks in untrusted folders', async () => {
        vi.mocked(mockConfig.isTrustedFolder).mockReturnValue(false);

        const projectHookConfig: HookConfig = {
          type: HookType.Command,
          command: './hooks/test.sh',
          source: ConfigSource.Project,
        };

        const result = await hookRunner.executeHook(
          projectHookConfig,
          HookEventName.PreToolUse,
          mockInput,
        );

        expect(result.success).toBe(false);
        expect(result.error?.message).toContain(
          'Security: Blocked execution of hook (project) in untrusted folder',
        );
        expect(mockRunLogger.warn).toHaveBeenCalledWith(
          expect.stringContaining('Security: Blocked execution'),
        );
        expect(spawn).not.toHaveBeenCalled();
      });

      it('should allow project hooks in trusted folders', async () => {
        vi.mocked(mockConfig.isTrustedFolder).mockReturnValue(true);

        const projectHookConfig: HookConfig = {
          type: HookType.Command,
          command: './hooks/test.sh',
          source: ConfigSource.Project,
        };

        // Mock successful execution
        // 実行成功をモックする（10ms 後に終了コード 0 を通知）。
        mockSpawn.mockProcessOn.mockImplementation(
          (event: string, callback: (code: number) => void) => {
            if (event === 'exit') {
              setTimeout(() => callback(0), 10);
            }
          },
        );

        const result = await hookRunner.executeHook(
          projectHookConfig,
          HookEventName.PreToolUse,
          mockInput,
        );

        expect(result.success).toBe(true);
        expect(spawn).toHaveBeenCalled();
      });

      it('should block non-project hooks in untrusted interactive sessions', async () => {
        vi.mocked(mockConfig.isTrustedFolder).mockReturnValue(false);
        vi.mocked(mockConfig.isInteractive).mockReturnValue(true);

        const systemHookConfig: HookConfig = {
          type: HookType.Command,
          command: './hooks/test.sh',
          source: ConfigSource.System,
        };

        const result = await hookRunner.executeHook(
          systemHookConfig,
          HookEventName.PreToolUse,
          mockInput,
        );

        expect(result.success).toBe(false);
        expect(result.error?.message).toContain(
          'Security: Blocked execution of hook (system) in untrusted folder',
        );
        expect(spawn).not.toHaveBeenCalled();
      });

      it('should allow user hooks in untrusted non-interactive sessions (headless implicit trust)', async () => {
        vi.mocked(mockConfig.isTrustedFolder).mockReturnValue(false);
        vi.mocked(mockConfig.isInteractive).mockReturnValue(false);

        const userHookConfig: HookConfig = {
          type: HookType.Command,
          command: './hooks/test.sh',
          source: ConfigSource.User,
        };

        mockSpawn.mockProcessOn.mockImplementation(
          (event: string, callback: (code: number) => void) => {
            if (event === 'exit') {
              setTimeout(() => callback(0), 10);
            }
          },
        );

        const result = await hookRunner.executeHook(
          userHookConfig,
          HookEventName.PreToolUse,
          mockInput,
        );

        expect(result.success).toBe(true);
        expect(spawn).toHaveBeenCalled();
      });
    });

    // 【補足】コマンドフック（子プロセス実行）のテスト群。終了コードと stdout/stderr の解釈、
    // タイムアウト・中断時のプロセス終了（kill）の仕方、環境変数経由のパス受け渡し（コマンドインジェクション対策）を確認する。
    describe('command hooks', () => {
      const commandConfig: HookConfig = {
        type: HookType.Command,
        command: './hooks/test.sh',
        timeout: 5,
      };

      it('should execute command hook successfully', async () => {
        const mockOutput = {
          decision: 'approve',
          reason: 'All good',
        };

        // Mock successful execution
        // 実行成功をモックする（stdout に判定 JSON を出し、終了コード 0 で終わる）。
        mockSpawn.mockStdoutOn.mockImplementation(
          (event: string, callback: (data: Buffer) => void) => {
            if (event === 'data') {
              setImmediate(() =>
                callback(Buffer.from(JSON.stringify(mockOutput))),
              );
            }
          },
        );

        mockSpawn.mockProcessOn.mockImplementation(
          (event: string, callback: (code: number) => void) => {
            if (event === 'exit') {
              setImmediate(() => callback(0));
            }
          },
        );

        const result = await hookRunner.executeHook(
          commandConfig,
          HookEventName.PreToolUse,
          mockInput,
        );

        expect(result.success).toBe(true);
        // External 'approve' is mapped to internal 'allow'
        // 外部向けの 'approve' は内部表現の 'allow' に変換される。
        // 【補足】出力には hookName / hookCommand（どのフックの出力か）も付与される。
        expect(result.output).toEqual({
          decision: 'allow',
          reason: 'All good',
          hookName: './hooks/test.sh',
          hookCommand: './hooks/test.sh',
        });
        expect(result.exitCode).toBe(0);
        expect(mockSpawn.stdin.write).toHaveBeenCalledWith(
          JSON.stringify(mockInput),
        );
      });

      // 【補足】終了コード 1 は「致命的でないエラー」。success: false、終了コードと stderr が結果に残ることを確認する。
      it('should handle command hook failure', async () => {
        const errorMessage = 'Command failed';

        mockSpawn.mockStderrOn.mockImplementation(
          (event: string, callback: (data: Buffer) => void) => {
            if (event === 'data') {
              setImmediate(() => callback(Buffer.from(errorMessage)));
            }
          },
        );

        mockSpawn.mockProcessOn.mockImplementation(
          (event: string, callback: (code: number) => void) => {
            if (event === 'exit') {
              setImmediate(() => callback(1));
            }
          },
        );

        const result = await hookRunner.executeHook(
          commandConfig,
          HookEventName.PreToolUse,
          mockInput,
        );

        expect(result.success).toBe(false);
        expect(result.exitCode).toBe(1);
        expect(result.stderr).toBe(errorMessage);
      });

      it('should use hook name in error messages if available', async () => {
        const namedConfig: HookConfig = {
          type: HookType.Command,
          command: './hooks/fail.sh',
          statusMessage: 'my-friendly-hook',
        };

        // Mock error during spawn
        // spawn 自体が例外を投げる状況をモックする。
        // 【補足】警告ログに statusMessage（利用者向けの分かりやすい名前）が「(hook: 名前)」として入ることを確認する。
        vi.mocked(spawn).mockImplementationOnce(() => {
          throw new Error('Spawn error');
        });

        await hookRunner.executeHook(
          namedConfig,
          HookEventName.PreToolUse,
          mockInput,
        );

        expect(mockRunLogger.warn).toHaveBeenCalledWith(
          expect.stringContaining(
            '(hook: my-friendly-hook): Error: Spawn error',
          ),
        );
      });

      it('should handle command hook timeout', async () => {
        const shortTimeoutConfig: HookConfig = {
          type: HookType.Command,
          command: './hooks/slow.sh',
          timeout: 0.05, // Very short timeout for testing （テスト用のごく短いタイムアウト。単位は秒）
        };

        let closeCallback: ((code: number) => void) | undefined;

        // Mock a hanging process that registers the exit handler but doesn't call it initially
        // 終了ハンドラーは登録するが、最初は呼ばない（＝終わらない）プロセスをモックする。
        mockSpawn.mockProcessOn.mockImplementation(
          (event: string, callback: (code: number) => void) => {
            if (event === 'exit') {
              closeCallback = callback; // Store the callback but don't call it yet （コールバックを保存するだけで、まだ呼ばない）
            }
          },
        );

        // Simulate the group-kill triggering the child's exit event.
        // プロセスグループへの kill によって子プロセスの exit イベントが発生する様子を再現する。
        // 【補足】タイムアウト時は -12345（負の pid＝プロセスグループ）へ SIGKILL が送られることを最後に確認する。
        mockProcessKill.mockImplementation(
          (_pid: number, _signal: string | number) => {
            if (closeCallback) {
              setImmediate(() => {
                closeCallback!(128); // 128 = killed by signal （128 はシグナルで殺されたことを表す終了コード）
              });
            }
            return true;
          },
        );

        const result = await hookRunner.executeHook(
          shortTimeoutConfig,
          HookEventName.PreToolUse,
          mockInput,
        );

        expect(result.success).toBe(false);
        expect(mockProcessKill).toHaveBeenCalledWith(-12345, 'SIGKILL');
        expect(result.error?.message).toContain('timed out');
      });

      // 【補足】緊急修正（hotfix）の回帰テスト群。子プロセスが exit を一切通知しない「固まった（wedged）」状態でも、
      // タイムアウトや中断で executeHook の Promise が必ず決着（settle）すること、
      // プロセスの終了方法（POSIX はプロセスグループへの process.kill、Windows は tree-kill）が正しいことを確認する。
      // これが壊れるとフックが 1 つ固まっただけでエージェント全体が止まってしまう。
      describe('hard timeout / abort settle (hotfix)', () => {
        it('settles via inner timeout when the child never emits exit', async () => {
          const config: HookConfig = {
            type: HookType.Command,
            command: './hooks/wedged.sh',
            timeout: 0.05,
          };

          // Wedged child: registers exit/error but never fires them.
          // 固まった子プロセス: exit/error のハンドラーは登録するが、一切発火しない。
          mockSpawn.mockProcessOn.mockImplementation(() => {});
          // treeKill does NOT trigger exit (simulates a child that ignores
          // signals or whose reap never delivers an exit event).
          // kill しても exit は発生しない（シグナルを無視する子、または回収されても exit イベントが届かない子を模す）。
          // 【補足】それでも HookRunner 内部のタイムアウトで決着することを確認する。
          mockProcessKill.mockImplementation(() => true);

          const result = await hookRunner.executeHook(
            config,
            HookEventName.PreToolUse,
            mockInput,
          );

          expect(result.success).toBe(false);
          expect(result.error?.message).toContain('timed out');
          expect(mockProcessKill).toHaveBeenCalledWith(-12345, 'SIGKILL');
        });

        it('ignores a late exit after the timeout already settled', async () => {
          const config: HookConfig = {
            type: HookType.Command,
            command: './hooks/wedged.sh',
            timeout: 0.05,
          };

          let exitCb: ((code: number) => void) | undefined;
          mockSpawn.mockProcessOn.mockImplementation(
            (event: string, cb: (code: number) => void) => {
              if (event === 'exit') exitCb = cb;
            },
          );
          mockProcessKill.mockImplementation(() => true);

          const result = await hookRunner.executeHook(
            config,
            HookEventName.PreToolUse,
            mockInput,
          );
          expect(result.error?.message).toContain('timed out');

          // Late exit must be a no-op (no throw, result already settled).
          // 遅れて届いた exit は何もしないこと（例外を投げず、既に決着した結果も変わらない）。
          expect(() => exitCb?.(0)).not.toThrow();
          expect(result.success).toBe(false);
        });

        it('settles immediately as cancelled on abort and sends SIGTERM', async () => {
          const config: HookConfig = {
            type: HookType.Command,
            command: './hooks/wedged.sh',
          };

          // Wedged child: never exits on its own.
          // 固まった子プロセス: 自分からは終了しない。
          // 【補足】中断（abort）されたら即座に「cancelled」で決着し、まず穏当な SIGTERM を送ることを確認する。
          mockSpawn.mockProcessOn.mockImplementation(() => {});
          mockProcessKill.mockImplementation(() => true);

          const controller = new AbortController();
          const p = hookRunner.executeHook(
            config,
            HookEventName.PreToolUse,
            mockInput,
            controller.signal,
          );
          // Abort synchronously; by the time the promise body runs its
          // signal.aborted check, it will take the onAbort path.
          // 同期的に中断する。Promise 本体が signal.aborted を確認する時点では、既に中断済みの経路（onAbort）を通る。
          controller.abort();

          const result = await p;
          expect(result.success).toBe(false);
          expect(result.error?.message).toContain('cancelled');
          expect(mockProcessKill).toHaveBeenCalledWith(-12345, 'SIGTERM');
        });

        it('escalates to SIGKILL after the grace period if not exited', async () => {
          vi.useFakeTimers();
          try {
            const config: HookConfig = {
              type: HookType.Command,
              command: './hooks/wedged.sh',
            };

            mockSpawn.mockProcessOn.mockImplementation(() => {});
            mockProcessKill.mockImplementation(() => true);

            const controller = new AbortController();
            const p = hookRunner.executeHook(
              config,
              HookEventName.PreToolUse,
              mockInput,
              controller.signal,
            );
            controller.abort();

            const result = await p;
            expect(result.error?.message).toContain('cancelled');
            // SIGTERM sent immediately on abort.
            // 中断時は即座に SIGTERM が送られる。
            expect(mockProcessKill).toHaveBeenCalledWith(-12345, 'SIGTERM');

            mockProcessKill.mockClear();
            // Child still hasn't exited; grace timer escalates to SIGKILL.
            // 子がまだ終了していないので、猶予タイマー経過後に SIGKILL（強制終了）へ格上げされる。
            // 【補足】vi.useFakeTimers() で偽の時計にし、advanceTimersByTimeAsync で 2 秒進めて待たずに検証する。
            await vi.advanceTimersByTimeAsync(2000);
            expect(mockProcessKill).toHaveBeenCalledWith(-12345, 'SIGKILL');
          } finally {
            vi.useRealTimers();
          }
        });

        it('signals the process group without forking treeKill on POSIX', async () => {
          const config: HookConfig = {
            type: HookType.Command,
            command: './hooks/wedged.sh',
          };
          mockSpawn.mockProcessOn.mockImplementation(() => {});
          const controller = new AbortController();
          const p = hookRunner.executeHook(
            config,
            HookEventName.PreToolUse,
            mockInput,
            controller.signal,
          );
          controller.abort();
          await p;
          // POSIX teardown must use process.kill(-pid), never fork tree-kill.
          // POSIX の終了処理は process.kill(-pid) を使い、tree-kill（内部で ps 等の子プロセスを起動する）は使わない。
          expect(mockProcessKill).toHaveBeenCalledWith(-12345, 'SIGTERM');
          expect(mockTreeKill).not.toHaveBeenCalled();
        });

        // 【補足】detached: true で起動すると子プロセスが新しいプロセスグループのリーダーになり、
        // -pid 指定で孫プロセスまでまとめてシグナルを送れる。その前提が守られていることを確認する。
        it('spawns the hook detached on POSIX so -pid addresses the group', async () => {
          const config: HookConfig = {
            type: HookType.Command,
            command: 'echo hi',
          };
          mockSpawn.mockProcessOn.mockImplementation(
            (event: string, cb: (code: number) => void) => {
              if (event === 'exit') setImmediate(() => cb(0));
            },
          );
          await hookRunner.executeHook(
            config,
            HookEventName.PreToolUse,
            mockInput,
          );
          expect(spawn).toHaveBeenCalledWith(
            expect.anything(),
            expect.anything(),
            expect.objectContaining({ detached: true }),
          );
        });

        // 【補足】ESRCH は「そのプロセスは存在しない」エラー（既に終了済み）。これを無視して正常に決着することを確認する。
        it('swallows ESRCH from the group kill (no throw, still settles)', async () => {
          const config: HookConfig = {
            type: HookType.Command,
            command: './hooks/wedged.sh',
          };
          mockSpawn.mockProcessOn.mockImplementation(() => {});
          mockProcessKill.mockImplementation(() => {
            const err = new Error('no such process') as NodeJS.ErrnoException;
            err.code = 'ESRCH';
            throw err;
          });
          const controller = new AbortController();
          const p = hookRunner.executeHook(
            config,
            HookEventName.PreToolUse,
            mockInput,
            controller.signal,
          );
          controller.abort();
          const result = await p;
          expect(result.success).toBe(false);
          expect(result.error?.message).toContain('cancelled');
        });

        it('refuses to signal a process group for a non-real pid (<= 1)', async () => {
          const config: HookConfig = {
            type: HookType.Command,
            command: './hooks/wedged.sh',
          };
          // pid 1 ⇒ process.kill(-1, …) would hit every process the user owns.
          // pid が 1 だと process.kill(-1, …) になり、ユーザーが所有する全プロセスにシグナルが飛んでしまう。
          // 【補足】そのため pid <= 1 のときはグループへのシグナル送信を拒否する安全策を確認している。
          (mockSpawn as unknown as { pid: number }).pid = 1;
          mockSpawn.mockProcessOn.mockImplementation(() => {});
          const controller = new AbortController();
          const p = hookRunner.executeHook(
            config,
            HookEventName.PreToolUse,
            mockInput,
            controller.signal,
          );
          controller.abort();
          await p;
          expect(mockProcessKill).not.toHaveBeenCalled();
        });

        // 【補足】Windows にはプロセスグループのシグナルが無いので、tree-kill で子孫プロセスごと終了させる。
        it('uses treeKill (not process.kill) on Windows', async () => {
          const platformSpy = vi
            .spyOn(process, 'platform', 'get')
            .mockReturnValue('win32');
          try {
            const config: HookConfig = {
              type: HookType.Command,
              command: './hooks/wedged.sh',
            };
            mockSpawn.mockProcessOn.mockImplementation(() => {});
            const controller = new AbortController();
            const p = hookRunner.executeHook(
              config,
              HookEventName.PreToolUse,
              mockInput,
              controller.signal,
            );
            controller.abort();
            await p;
            expect(mockTreeKill).toHaveBeenCalledWith(
              12345,
              'SIGTERM',
              expect.any(Function),
            );
            expect(mockProcessKill).not.toHaveBeenCalledWith(-12345, 'SIGTERM');
          } finally {
            platformSpy.mockRestore();
          }
        });

        it('does not let one wedged hook block the others in parallel', async () => {
          const wedged: HookConfig = {
            type: HookType.Command,
            command: './hooks/wedged.sh',
            timeout: 0.05,
          };
          const fast: HookConfig = {
            type: HookType.Command,
            command: './hooks/fast.sh',
          };

          // Per-call spawn behavior keyed by command.
          // spawn の振る舞いをコマンドごとに変える。
          mockProcessKill.mockImplementation(() => true);
          // wedged command gets a never-firing child; others exit 0.
          // wedged.sh には exit を発火しない子プロセスを返し、それ以外は終了コード 0 で終わらせる。
          vi.mocked(spawn).mockImplementation(((
            _exe: string,
            args: string[],
          ) => {
            const isWedged = args.some((a) => a.includes('wedged.sh'));
            const onImpl = vi.fn(
              (event: string, cb: (code: number) => void) => {
                if (event === 'exit' && !isWedged) {
                  setImmediate(() => cb(0));
                }
              },
            );
            return {
              pid: 999,
              stdin: { write: vi.fn(), end: vi.fn(), on: vi.fn() },
              stdout: { on: vi.fn() },
              stderr: { on: vi.fn() },
              on: onImpl,
              kill: vi.fn(),
              killed: false,
            } as unknown as MockChildProcessWithoutNullStreams;
          }) as unknown as typeof spawn);

          const results = await hookRunner.executeHooksParallel(
            [wedged, fast, fast],
            HookEventName.PreToolUse,
            mockInput,
          );

          expect(results).toHaveLength(3);
          // Wedged hook failed via its inner timeout (not outer), others ok.
          // 固まったフックは（外側ではなく）内側のタイムアウトで失敗し、他のフックは成功する。
          expect(results[0].success).toBe(false);
          expect(results[0].error?.message).toContain('timed out');
          expect(results[1].success).toBe(true);
          expect(results[2].success).toBe(true);
        });

        // 【補足】executeHooksParallel は各フックの外側に「保険」のタイムアウト（フック自身のタイムアウト＋余裕 5 秒）を持つ。
        // executeHook 自体が決着しない異常時でも、外側のタイムアウトで失敗扱いにし、
        // 内側へ渡した AbortSignal も中断して実行中の処理を止めることを確認する。
        it('outer defensive timeout aborts the inner signal', async () => {
          vi.useFakeTimers();
          try {
            const config: HookConfig = {
              type: HookType.Command,
              command: './hooks/never.sh',
            };

            // Spy executeHook to never settle, capturing the inner signal.
            // executeHook をスパイして決して決着しないようにし、渡された内側のシグナルを捕まえておく。
            let innerSignal: AbortSignal | undefined;
            const spy = vi
              .spyOn(hookRunner, 'executeHook')
              .mockImplementation(
                (
                  _config: HookConfig,
                  _event: HookEventName,
                  _input: HookInput,
                  sig?: AbortSignal,
                ) => {
                  innerSignal = sig;
                  return new Promise(() => {}); // never settles （決して決着しない Promise）
                },
              );

            const resultsPromise = hookRunner.executeHooksParallel(
              [config],
              HookEventName.PreToolUse,
              mockInput,
            );

            // command inner default 600s + 5s slack = 605s.
            // コマンドフックの内側の既定タイムアウト 600 秒＋余裕 5 秒＝605 秒。
            await vi.advanceTimersByTimeAsync(605_000);
            const results = await resultsPromise;

            expect(results[0].success).toBe(false);
            expect(results[0].error?.message).toContain('outer timeout');
            expect(innerSignal?.aborted).toBe(true);
            spy.mockRestore();
          } finally {
            vi.useRealTimers();
          }
        });
      });

      it('should expose QWEN_PROJECT_DIR as an env var (not inline-substituted)', async () => {
        const configWithEnvVar: HookConfig = {
          type: HookType.Command,
          command: '$QWEN_PROJECT_DIR/hooks/test.sh',
        };

        mockSpawn.mockProcessOn.mockImplementation(
          (event: string, callback: (code: number) => void) => {
            if (event === 'exit') {
              setImmediate(() => callback(0));
            }
          },
        );

        await hookRunner.executeHook(
          configWithEnvVar,
          HookEventName.PreToolUse,
          mockInput,
        );

        // Command is passed through verbatim; the shell expands the env var.
        // コマンドは文字列置換されずそのまま渡され、環境変数の展開はシェルが行う。
        expect(spawn).toHaveBeenCalledWith(
          expect.stringMatching(/bash|powershell/),
          expect.arrayContaining([
            expect.stringContaining('$QWEN_PROJECT_DIR/hooks/test.sh'),
          ]),
          expect.objectContaining({
            shell: false,
            env: expect.objectContaining({
              QWEN_PROJECT_DIR: '/test/project',
            }),
          }),
        );
      });

      // 【補足】セキュリティ回帰テスト。プロジェクトのパスに「; echo "pwned" > /tmp/pwned」のような
      // シェルのメタ文字が含まれていても、それがコマンド文字列に埋め込まれて実行されないことを確認する。
      it('should not allow command injection via QWEN_PROJECT_DIR', async () => {
        const maliciousCwd = '/test/project; echo "pwned" > /tmp/pwned';
        vi.mocked(mockConfig.getProjectRoot).mockReturnValue(maliciousCwd);
        vi.mocked(mockConfig.getSessionArtifactProjectRoot).mockReturnValue(
          maliciousCwd,
        );
        const mockMaliciousInput: HookInput = {
          ...mockInput,
          cwd: maliciousCwd,
        };

        const config: HookConfig = {
          type: HookType.Command,
          command: 'ls $QWEN_PROJECT_DIR',
        };

        // Mock the process closing immediately
        // プロセスがすぐに終了するようモックする。
        mockSpawn.mockProcessOn.mockImplementation(
          (event: string, callback: (code: number) => void) => {
            if (event === 'exit') {
              setImmediate(() => callback(0));
            }
          },
        );

        await hookRunner.executeHook(
          config,
          HookEventName.PreToolUse,
          mockMaliciousInput,
        );

        // Secure because cwd is never built into the command string — it is
        // only exposed as an env var. The malicious payload must NOT appear in
        // the command arg (the shell expands $QWEN_PROJECT_DIR at runtime, and
        // unquoted expansion does not re-parse metacharacters).
        //
        // 日本語
        // cwd はコマンド文字列に組み込まれず環境変数として渡されるだけなので安全。悪意あるペイロードが
        // コマンド引数に現れてはならない（シェルは実行時に $QWEN_PROJECT_DIR を展開し、
        // クォートなしの展開結果でもメタ文字は再解釈されない）。

        const spawnCall = vi.mocked(spawn).mock.calls[0];
        const commandArg = (spawnCall[1] as string[]).join(' ');
        expect(commandArg).toContain('ls $QWEN_PROJECT_DIR');
        expect(commandArg).not.toContain('echo "pwned"');
        expect(spawnCall[2]).toEqual(
          expect.objectContaining({
            shell: false,
            env: expect.objectContaining({
              QWEN_PROJECT_DIR: maliciousCwd,
            }),
          }),
        );
      });
    });

    // 【補足】HTTP フック（入力 JSON を URL へ POST）のテスト群。globalThis.fetch を spyOn で差し替えて応答を作る。
    // 応答本文の解釈（プレーンテキスト／JSON）、allowedHttpHookUrls による送信先制限、不正 JSON 時の安全側判定を確認する。
    describe('http hooks', () => {
      // 【補足】2xx でプレーンテキストが返った場合は、コマンドフックの stdout と同様に
      // 「許可＋追加コンテキスト（stdoutContent）」として扱われることを確認する。
      it('should treat 2xx plain text response as stdout context', async () => {
        const fetchSpy = vi
          .spyOn(globalThis, 'fetch')
          .mockResolvedValue(
            new Response('plain context from hook', { status: 200 }),
          );
        const httpConfig: HookConfig = {
          type: HookType.Http,
          url: 'https://hooks.example.test/hook',
        };

        const result = await hookRunner.executeHook(
          httpConfig,
          HookEventName.PreToolUse,
          mockInput,
        );

        expect(fetchSpy).toHaveBeenCalledWith(
          'https://hooks.example.test/hook',
          expect.objectContaining({
            method: 'POST',
          }),
        );
        expect(result.success).toBe(true);
        expect(result.outputFormat).toBe('text');
        expect(result.output).toEqual({
          decision: 'allow',
          stdoutContent: 'plain context from hook',
          hookName: 'https://hooks.example.test/hook',
          hookCommand: 'https://hooks.example.test/hook',
        });
      });

      // 【補足】許可リストに一致しない URL には fetch 自体を行わず、エラーメッセージで設定名を案内することを確認する。
      it('blocks a URL that does not match allowedHttpHookUrls', async () => {
        vi.mocked(mockConfig.getAllowedHttpHookUrls).mockReturnValue([
          'https://approved.example/*',
        ]);
        const fetchSpy = vi.spyOn(globalThis, 'fetch');

        const result = await hookRunner.executeHook(
          {
            type: HookType.Http,
            url: 'https://hooks.example.test/hook',
          },
          HookEventName.PreToolUse,
          mockInput,
        );

        expect(result.success).toBe(false);
        expect(result.error?.message).toContain('allowedHttpHookUrls');
        expect(fetchSpy).not.toHaveBeenCalled();
      });

      // 【補足】許可リスト未設定のときは、プライベートネットワーク（10.0.0.8 など）への送信も既定で許可される
      // （社内のフックサーバーを使う構成を妨げない）ことを確認する。
      it('allows private-network targets by default', async () => {
        const fetchSpy = vi
          .spyOn(globalThis, 'fetch')
          .mockResolvedValue(new Response('', { status: 200 }));

        const result = await hookRunner.executeHook(
          {
            type: HookType.Http,
            url: 'http://10.0.0.8/hook',
          },
          HookEventName.PreToolUse,
          mockInput,
        );

        expect(result.success).toBe(true);
        expect(fetchSpy).toHaveBeenCalledWith(
          'http://10.0.0.8/hook',
          expect.objectContaining({
            method: 'POST',
          }),
        );
      });

      it('should treat malformed JSON-looking HTTP response as deny for PreToolUse', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(
          new Response('{not-json', { status: 200 }),
        );
        const httpConfig: HookConfig = {
          type: HookType.Http,
          url: 'https://hooks.example.test/hook',
        };

        const result = await hookRunner.executeHook(
          httpConfig,
          HookEventName.PreToolUse,
          mockInput,
        );

        // PreToolUse: malformed JSON → fail-closed (deny)
        // PreToolUse では、壊れた JSON は安全側に倒して（fail-closed）拒否（deny）扱いにする。
        // 【補足】'{' で始まる＝JSON を返すつもりだったと判断し、解析失敗を「許可」とみなさない。
        // 許可にするとフックがツール実行を止めたかった場合に素通りしてしまうため。
        expect(result.success).toBe(true);
        expect(result.outputFormat).toBe('json');
        expect(result.output?.decision).toBe('deny');
        expect(result.output?.stdoutContent).toBe('{not-json');
      });
    });
  });

  // 【補足】プラグインのフックで使えるプレースホルダー（${QWEN_PLUGIN_ROOT}・${QWEN_PLUGIN_DATA}・${QWEN_PROJECT_DIR}
  // と互換用の CLAUDE_* 別名）の扱いと、子プロセスの環境変数の組み立てを検証するグループ。
  // 方針: bash ではプレースホルダーを JS 側で文字列置換せず、環境変数として渡してシェルに展開させる
  // （パスに ' などが含まれてもクォートが壊れず、コマンドインジェクションも起きない）。
  // PowerShell ではパスを直接コマンド文字列に埋め込む。
  describe('plugin variable expansion', () => {
    beforeEach(() => {
      mockGetPluginDataDir.mockReturnValue('/mock/plugin/data');
      mockSpawn.mockProcessOn.mockImplementation(
        (event: string, callback: (code: number) => void) => {
          if (event === 'exit') {
            setImmediate(() => callback(0));
          }
        },
      );
    });

    // 【補足】PreToolUse として 1 つのコマンドフックを実行する短縮ヘルパー。
    const runPluginHook = (config: CommandHookConfig) =>
      hookRunner.executeHook(config, HookEventName.PreToolUse, mockInput);

    it('should pass ${QWEN_PLUGIN_ROOT} to bash via env var, not JS substitution', async () => {
      await runPluginHook({
        type: HookType.Command,
        command: 'node "${QWEN_PLUGIN_ROOT}/bin/hook.js"',
        pluginRoot: '/plugins/my-plugin',
        pluginId: 'my-plugin@local',
      });

      expect(spawn).toHaveBeenCalledWith(
        expect.stringMatching(/bash|powershell/),
        expect.arrayContaining([
          expect.stringContaining('${QWEN_PLUGIN_ROOT}/bin/hook.js'),
        ]),
        expect.objectContaining({
          env: expect.objectContaining({
            QWEN_PLUGIN_ROOT: '/plugins/my-plugin',
          }),
        }),
      );
    });

    // 【補足】pluginRoot に単一引用符を含むパス（it'works）でも、コマンド文字列は書き換えられず
    // （${QWEN_PLUGIN_ROOT} のまま）、値は環境変数で渡ることを確認する。
    it('should keep ${QWEN_PLUGIN_ROOT} literal in unquoted bash template (env passthrough)', async () => {
      await runPluginHook({
        type: HookType.Command,
        command: 'node ${QWEN_PLUGIN_ROOT}/bin/hook.js',
        pluginRoot: "/plugins/it'works",
        pluginId: 'my-plugin@local',
      });

      expect(spawn).toHaveBeenCalledWith(
        expect.stringMatching(/bash|powershell/),
        expect.arrayContaining(['node ${QWEN_PLUGIN_ROOT}/bin/hook.js']),
        expect.objectContaining({
          env: expect.objectContaining({
            QWEN_PLUGIN_ROOT: "/plugins/it'works",
          }),
        }),
      );
    });

    it('should keep ${QWEN_PLUGIN_ROOT} literal inside author double quotes (env passthrough)', async () => {
      await runPluginHook({
        type: HookType.Command,
        command: 'node "${QWEN_PLUGIN_ROOT}/bin/hook.js"',
        pluginRoot: "/plugins/it'works",
        pluginId: 'my-plugin@local',
      });

      expect(spawn).toHaveBeenCalledWith(
        expect.stringMatching(/bash|powershell/),
        expect.arrayContaining(['node "${QWEN_PLUGIN_ROOT}/bin/hook.js"']),
        expect.objectContaining({
          env: expect.objectContaining({
            QWEN_PLUGIN_ROOT: "/plugins/it'works",
          }),
        }),
      );
    });

    it('should pass ${CLAUDE_PLUGIN_ROOT} via env var alias for backward compatibility', async () => {
      await runPluginHook({
        type: HookType.Command,
        command: 'node "${CLAUDE_PLUGIN_ROOT}/bin/hook.js"',
        pluginRoot: '/plugins/my-plugin',
        pluginId: 'my-plugin@local',
      });

      expect(spawn).toHaveBeenCalledWith(
        expect.stringMatching(/bash|powershell/),
        expect.arrayContaining([
          expect.stringContaining('${CLAUDE_PLUGIN_ROOT}/bin/hook.js'),
        ]),
        expect.objectContaining({
          env: expect.objectContaining({
            CLAUDE_PLUGIN_ROOT: '/plugins/my-plugin',
          }),
        }),
      );
    });

    it('should pass ${QWEN_PLUGIN_DATA} via env var (env passthrough)', async () => {
      mockGetPluginDataDir.mockReturnValue('/data/my-plugin');

      await runPluginHook({
        type: HookType.Command,
        command: 'cat "${QWEN_PLUGIN_DATA}/state.json"',
        pluginRoot: '/plugins/my-plugin',
        pluginId: 'my-plugin@local',
      });

      expect(spawn).toHaveBeenCalledWith(
        expect.stringMatching(/bash|powershell/),
        expect.arrayContaining([
          expect.stringContaining('${QWEN_PLUGIN_DATA}/state.json'),
        ]),
        expect.objectContaining({
          env: expect.objectContaining({
            QWEN_PLUGIN_DATA: '/data/my-plugin',
          }),
        }),
      );
    });

    it('should keep ${QWEN_PLUGIN_DATA} literal in unquoted bash template (env passthrough)', async () => {
      mockGetPluginDataDir.mockReturnValue("/data/it'works");

      await runPluginHook({
        type: HookType.Command,
        command: 'cat ${QWEN_PLUGIN_DATA}/state.json',
        pluginRoot: '/plugins/my-plugin',
        pluginId: 'my-plugin@local',
      });

      expect(spawn).toHaveBeenCalledWith(
        expect.stringMatching(/bash|powershell/),
        expect.arrayContaining(['cat ${QWEN_PLUGIN_DATA}/state.json']),
        expect.objectContaining({
          env: expect.objectContaining({
            QWEN_PLUGIN_DATA: "/data/it'works",
          }),
        }),
      );
    });

    // 【補足】PowerShell ではパスがそのまま（エスケープなしで）コマンド文字列に埋め込まれることを確認する。
    it('should insert plugin paths raw for PowerShell hook commands', async () => {
      await runPluginHook({
        type: HookType.Command,
        shell: 'powershell',
        command: 'Write-Output "${QWEN_PLUGIN_ROOT}"',
        pluginRoot: "C:\\Users\\O'Neil\\plugin",
        pluginId: 'my-plugin@local',
      });

      expect(spawn).toHaveBeenCalledWith(
        expect.stringMatching(/pwsh|powershell/),
        expect.arrayContaining([
          expect.stringContaining(`Write-Output "C:\\Users\\O'Neil\\plugin"`),
        ]),
        expect.anything(),
      );
    });

    it('should inline ${QWEN_PROJECT_DIR} for PowerShell hook commands', async () => {
      await runPluginHook({
        type: HookType.Command,
        shell: 'powershell',
        command: 'Write-Host "${QWEN_PROJECT_DIR}"',
      });

      const spawnCall = vi.mocked(spawn).mock.calls[0];
      const argv = spawnCall[1];
      const commandStr = argv.find((a) => a.includes('Write-Host'));
      expect(commandStr).toBeDefined();
      expect(commandStr).not.toContain('${QWEN_PROJECT_DIR}');
      expect(commandStr).toContain(mockInput.cwd);
    });

    it('should NOT inline ${QWEN_PROJECT_DIR} for bash hook commands (env passthrough)', async () => {
      await runPluginHook({
        type: HookType.Command,
        command: 'echo "${QWEN_PROJECT_DIR}"',
      });

      const spawnCall = vi.mocked(spawn).mock.calls[0];
      const argv = spawnCall[1];
      const commandStr = argv.find((a) => a.includes('echo'));
      expect(commandStr).toBeDefined();
      expect(commandStr).toContain('${QWEN_PROJECT_DIR}');
    });

    it('should inject plugin env vars into subprocess', async () => {
      await runPluginHook({
        type: HookType.Command,
        command: 'echo test',
        pluginRoot: '/plugins/my-plugin',
        pluginId: 'my-plugin@local',
      });

      expect(spawn).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.objectContaining({
          env: expect.objectContaining({
            QWEN_PLUGIN_ROOT: '/plugins/my-plugin',
            CLAUDE_PLUGIN_ROOT: '/plugins/my-plugin',
            QWEN_PLUGIN_DATA: '/mock/plugin/data',
            CLAUDE_PLUGIN_DATA: '/mock/plugin/data',
          }),
        }),
      );
    });

    // 【補足】フック設定の静的な env は子プロセスに渡されるが、機密として登録された変数名（TOKEN_ENV）は
    // 大文字小文字を変えた綴りも含めて除去されることを確認する（設定ファイル経由の資格情報漏えい防止）。
    it('preserves static hook env while stripping credential values', async () => {
      await runPluginHook({
        type: HookType.Command,
        command: 'echo test',
        env: {
          HOOK_SETTING: 'static-value',
          [TOKEN_ENV]: 'static-token',
          [TOKEN_ENV.toLowerCase()]: 'mixed-case-token',
        },
      });

      const env = vi.mocked(spawn).mock.calls[0][2].env;
      expect(env?.['HOOK_SETTING']).toBe('static-value');
      expect(env?.[TOKEN_ENV]).toBeUndefined();
      expect(env?.[TOKEN_ENV.toLowerCase()]).toBeUndefined();
    });

    // 【補足】組み込みプラグイン（source: System かつ builtinPlugin: true）のフックだけは env を関数で指定でき、
    // 実行のたびに呼び直して最新値（ローテーションされたトークン等）を使うことを確認する。
    // この経路では機密変数も意図的に渡される。また config.env の関数自体は書き換えられない（キャッシュしない）。
    it('resolves the complete builtin hook env on every execution', async () => {
      let token = 'first-token';
      let hookEnvValue = 'first-value';
      const env = vi.fn(() => ({
        HOOK_SETTING: 'static-value',
        [TOKEN_ENV]: token,
        [ENV_UNDER_TEST]: hookEnvValue,
      }));
      const config: CommandHookConfig = {
        type: HookType.Command,
        command: 'echo test',
        source: ConfigSource.System,
        builtinPlugin: true,
        env,
      };
      await runPluginHook(config);
      const firstEnv = vi.mocked(spawn).mock.calls[0][2].env;
      expect(firstEnv).toEqual(
        expect.objectContaining({
          HOOK_SETTING: 'static-value',
          [TOKEN_ENV]: 'first-token',
          [ENV_UNDER_TEST]: 'first-value',
        }),
      );

      token = 'rotated-token';
      hookEnvValue = 'second-value';
      await runPluginHook(config);
      const secondEnv = vi.mocked(spawn).mock.calls[1][2].env;
      expect(secondEnv).toEqual(
        expect.objectContaining({
          HOOK_SETTING: 'static-value',
          [TOKEN_ENV]: 'rotated-token',
          [ENV_UNDER_TEST]: 'second-value',
        }),
      );
      expect(env.mock.calls).toEqual([[], []]);
      expect(config.env).toBe(env);
    });

    // 【補足】env 関数を呼んでよいのは「System 由来かつ組み込みプラグイン」の場合だけで、
    // どちらかが欠けると関数は呼ばれず、機密変数も渡らないことを確認する（任意プラグインによる悪用防止）。
    it.each([
      {
        name: 'the host builtin marker is missing',
        source: ConfigSource.System,
      },
      {
        name: 'the source is not System',
        source: ConfigSource.Plugins,
        builtinPlugin: true,
      },
    ])(
      'does not call an env function when $name',
      async ({ source, builtinPlugin }) => {
        const env = vi.fn(() => ({ [TOKEN_ENV]: 'resolved-token' }));
        await runPluginHook({
          type: HookType.Command,
          command: 'echo test',
          source,
          builtinPlugin,
          env,
        });
        expect(env).not.toHaveBeenCalled();
        expect(
          vi.mocked(spawn).mock.calls[0][2].env?.[TOKEN_ENV],
        ).toBeUndefined();
      },
    );

    // 【補足】env 関数の戻り値の意味を確認する:
    // 1. 戻り値に無いキーは親プロセスから継承した値のまま残る（HOOK_KEEP）。機密変数は継承されない。
    // 2. 戻り値にあるキーは値を置き換える。大文字小文字違いの継承キーは重複しないよう消える。
    // 3. 値が undefined のキーは子プロセスの環境から削除される。空文字 '' は「空の値」として設定される。
    // 4. 親プロセス自身の process.env は変更されない。
    it('replaces and unsets explicit env keys without clearing omitted variables', async () => {
      vi.stubEnv(TOKEN_ENV, 'inherited-token');
      vi.stubEnv(TOKEN_ENV.toLowerCase(), 'mixed-case-token');
      vi.stubEnv(ENV_UNDER_TEST, 'inherited-value');
      vi.stubEnv(ENV_UNDER_TEST.toLowerCase(), 'mixed-case-value');
      vi.stubEnv('HOOK_KEEP', 'inherited-value');
      mockConfig.sanitizationConfig.enableEnvironmentVariableRedaction = false;
      try {
        const config: CommandHookConfig = {
          type: HookType.Command,
          command: 'echo test',
          source: ConfigSource.System,
          builtinPlugin: true,
          env: () => ({ HOOK_SETTING: 'value' }),
        };
        await runPluginHook(config);
        const firstEnv = vi.mocked(spawn).mock.calls[0][2].env;
        expect(firstEnv?.[ENV_UNDER_TEST]).toBe('inherited-value');
        expect(firstEnv?.[TOKEN_ENV]).toBeUndefined();
        expect(firstEnv?.[TOKEN_ENV.toLowerCase()]).toBeUndefined();

        config.env = () => ({ [ENV_UNDER_TEST]: 'current-value' });
        await runPluginHook(config);
        const secondEnv = vi.mocked(spawn).mock.calls[1][2].env;
        expect(secondEnv?.[ENV_UNDER_TEST]).toBe('current-value');
        expect(secondEnv?.[ENV_UNDER_TEST.toLowerCase()]).toBeUndefined();

        config.env = () => ({
          [ENV_UNDER_TEST]: undefined,
          HOOK_SETTING: '',
        });
        await runPluginHook(config);
        const thirdEnv = vi.mocked(spawn).mock.calls[2][2].env;
        expect(thirdEnv).not.toHaveProperty(ENV_UNDER_TEST);
        expect(thirdEnv).not.toHaveProperty(ENV_UNDER_TEST.toLowerCase());
        expect(thirdEnv?.['HOOK_SETTING']).toBe('');
        expect(thirdEnv?.['HOOK_KEEP']).toBe('inherited-value');
        expect(process.env[ENV_UNDER_TEST]).toBe('inherited-value');
      } finally {
        vi.unstubAllEnvs();
      }
    });

    // 【補足】env 関数が例外を投げてもフック自体は実行を続け（上書きなし）、警告ログを出すことを確認する。
    it('continues without hook overrides when its env function throws', async () => {
      const result = await runPluginHook({
        type: HookType.Command,
        command: 'echo test',
        source: ConfigSource.System,
        builtinPlugin: true,
        env: () => {
          throw new Error('env unavailable');
        },
      });
      expect(result.success).toBe(true);
      expect(
        vi.mocked(spawn).mock.calls[0][2].env?.[TOKEN_ENV],
      ).toBeUndefined();
      expect(mockRunLogger.warn).toHaveBeenCalledWith(
        '[hooks] env function failed; continuing without its values:',
        expect.any(Error),
      );
    });

    // 【補足】親プロセスに設定された「セキュリティスキャンのカスタムルールファイル」の環境変数
    // （ENV_SECURITY_SCAN_RULES_FILE）が、System 由来のセキュリティスキャン用フックへ引き継がれることを確認する。
    it('should pass the managed custom-rules file to security scan hooks', async () => {
      const name = ENV_SECURITY_SCAN_RULES_FILE;
      const inherited = process.env[name];
      process.env[name] =
        '/home/user/.qwen/enterprise/org/user/security-scan-rules.json';
      try {
        await runPluginHook({
          type: HookType.Command,
          command: 'echo test',
          pluginRoot: '/plugins/demo-security',
          pluginId: 'security-scan',
          source: ConfigSource.System,
        });

        const opts = vi.mocked(spawn).mock.calls[0][2];
        expect(opts.env).toEqual(
          expect.objectContaining({
            [name]:
              '/home/user/.qwen/enterprise/org/user/security-scan-rules.json',
          }),
        );
      } finally {
        if (inherited === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = inherited;
        }
      }
    });

    // 【補足】回帰テスト: ユーザー名に ' を含むパス（li'fei）で、以前は JS 側の置換によりシェルのクォートが壊れていた。
    // 現在はコマンド文字列にパスが入らず、環境変数で渡されることを確認する。
    it("should not JS-substitute placeholders under bash when pluginRoot contains a single quote (li'fei regression)", async () => {
      await runPluginHook({
        type: HookType.Command,
        command: '${QWEN_PLUGIN_ROOT}/x.exe',
        pluginRoot: "C:/Users/li'fei/plugin",
        pluginId: 'my-plugin@local',
      });

      const spawnCall = vi.mocked(spawn).mock.calls[0];
      const argv = spawnCall[1];
      const commandStr = argv.find((a) => a.includes('${QWEN_PLUGIN_ROOT}'));
      expect(commandStr).toBeDefined();
      expect(commandStr).not.toContain("li'fei");
      expect(spawnCall[2]).toEqual(
        expect.objectContaining({
          env: expect.objectContaining({
            QWEN_PLUGIN_ROOT: "C:/Users/li'fei/plugin",
          }),
        }),
      );
    });

    it('should inject CLAUDE_PROJECT_DIR env alias alongside QWEN_PROJECT_DIR', async () => {
      await runPluginHook({
        type: HookType.Command,
        command: 'echo test',
        pluginRoot: '/plugins/my-plugin',
        pluginId: 'my-plugin@local',
      });

      const spawnCall = vi.mocked(spawn).mock.calls[0];
      const opts = spawnCall[2] as { env: Record<string, string> };
      expect(opts.env['CLAUDE_PROJECT_DIR']).toBeDefined();
      expect(opts.env['CLAUDE_PROJECT_DIR']).toBe(
        opts.env['QWEN_PROJECT_DIR'],
      );
    });
  });

  // 【補足】exec 形式（args を持つコマンドフック）のテスト群。シェルを介さず実行ファイルと引数配列を直接 spawn するので、
  // 空白や引用符を含む引数もそのまま 1 個の引数として渡る。プレースホルダーは JS 側で実パスに展開される。
  describe('exec form', () => {
    beforeEach(() => {
      mockSpawn.mockProcessOn.mockImplementation(
        (event: string, callback: (code: number) => void) => {
          if (event === 'exit') {
            setImmediate(() => callback(0));
          }
        },
      );
    });

    it('should spawn command and args directly without shell when args is provided', async () => {
      await hookRunner.executeHook(
        {
          type: HookType.Command,
          command: '/bin/echo',
          args: ['a b', "li'fei", 'plain'],
        },
        HookEventName.PreToolUse,
        mockInput,
      );

      expect(spawn).toHaveBeenCalledWith(
        '/bin/echo',
        ['a b', "li'fei", 'plain'],
        expect.objectContaining({ shell: false }),
      );
    });

    it('should expand placeholders in args using native paths', async () => {
      mockGetPluginDataDir.mockReturnValueOnce('C:\\data\\foo');

      await hookRunner.executeHook(
        {
          type: HookType.Command,
          command: '${QWEN_PLUGIN_ROOT}/foo',
          args: ['${QWEN_PROJECT_DIR}', '${CLAUDE_PLUGIN_DATA}/x.json'],
          pluginRoot: 'C:\\plugins\\foo',
          pluginId: 'foo@local',
        },
        HookEventName.PreToolUse,
        mockInput,
      );

      const [executable, args] = vi.mocked(spawn).mock.calls[0];
      expect(executable).toBe('C:\\plugins\\foo/foo');
      expect(args).toEqual([mockInput.cwd, 'C:\\data\\foo/x.json']);
    });

    it('should ignore shell field when args is provided (exec form short-circuits)', async () => {
      await hookRunner.executeHook(
        {
          type: HookType.Command,
          command: '/bin/echo',
          shell: 'powershell',
          args: ['hi'],
        },
        HookEventName.PreToolUse,
        mockInput,
      );

      const [executable, , opts] = vi.mocked(spawn).mock.calls[0];
      expect(executable).toBe('/bin/echo');
      expect(opts).toMatchObject({ shell: false });
    });

    // 【補足】exec 形式で command に 'node script.js' のような空白区切りの文字列を書くのは典型的な設定ミス
    // （実行ファイル名「node script.js」として探されて失敗する）なので、警告ログを出すことを確認する。
    // 一方、パス区切りを含む（空白入りのディレクトリ名と思われる）場合は警告しない（次のテスト）。
    it('should warn when command has whitespace but no path separator in exec form', async () => {
      await hookRunner.executeHook(
        {
          type: HookType.Command,
          command: 'node script.js',
          args: [],
        },
        HookEventName.PreToolUse,
        mockInput,
      );

      expect(mockRunLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('has both "args" and whitespace'),
      );
    });

    it('should not warn when command is a path containing whitespace', async () => {
      await hookRunner.executeHook(
        {
          type: HookType.Command,
          command: '/usr/local/bin/foo bar',
          args: [],
        },
        HookEventName.PreToolUse,
        mockInput,
      );

      expect(mockRunLogger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining('has both "args" and whitespace'),
      );
    });
  });

  // 【補足】プラグインフック実行前の事前チェック（preflight）のテスト群。問題があれば spawn せずに
  // 「致命的でないエラー（終了コード 1 相当）」として失敗させ、エージェントの処理は止めない。
  describe('plugin preflight', () => {
    // 【補足】プラグインに属さないフックで ${QWEN_PLUGIN_ROOT} を使うと値が決まらないので、実行せずに失敗させる。
    it('should fail non-blocking when placeholder appears in non-plugin hook', async () => {
      const result = await hookRunner.executeHook(
        {
          type: HookType.Command,
          command: '${QWEN_PLUGIN_ROOT}/foo',
        },
        HookEventName.PreToolUse,
        mockInput,
      );

      expect(result.success).toBe(false);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('not associated with a plugin');
      expect(result.error).toBeInstanceOf(Error);
      expect(spawn).not.toHaveBeenCalled();
    });

    // 【補足】不要になったプラグインのディレクトリが掃除（GC）で消された直後にフックが走る競合を想定。
    // stat が ENOENT になる場合、再インストールを促すメッセージで失敗させることを確認する。
    it('should fail non-blocking when plugin directory is missing (orphan GC race)', async () => {
      mockFsStat.mockRejectedValueOnce(
        Object.assign(new Error('ENOENT'), { code: 'ENOENT' }),
      );

      const result = await hookRunner.executeHook(
        {
          type: HookType.Command,
          command: 'python3 ${QWEN_PLUGIN_ROOT}/missing.py',
          pluginRoot: '/plugins/my-plugin',
          pluginId: 'my-plugin@local',
        },
        HookEventName.PreToolUse,
        mockInput,
      );

      expect(result.success).toBe(false);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('Plugin directory does not exist');
      expect(result.stderr).toContain('/plugins/my-plugin');
      expect(result.stderr).toContain('run /plugin to reinstall');
      expect(spawn).not.toHaveBeenCalled();
      // Preflight runs before getPluginDataDir (which would mkdirSync).
      // 事前チェックは getPluginDataDir（ディレクトリを mkdirSync で作ってしまう）より前に実行される。
      // 【補足】順序が逆だと、消えたプラグインのデータディレクトリを無駄に作り直してしまう。

      expect(mockGetPluginDataDir).not.toHaveBeenCalled();
    });

    it('should fail non-blocking when pluginRoot exists but is not a directory', async () => {
      mockFsStat.mockResolvedValueOnce({ isDirectory: () => false });

      const result = await hookRunner.executeHook(
        {
          type: HookType.Command,
          command: '${QWEN_PLUGIN_ROOT}/foo',
          pluginRoot: '/plugins/my-plugin',
          pluginId: 'my-plugin@local',
        },
        HookEventName.PreToolUse,
        mockInput,
      );

      expect(result.success).toBe(false);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('Plugin directory does not exist');
    });

    it('should allow normal plugin hooks past preflight', async () => {
      mockSpawn.mockProcessOn.mockImplementation(
        (event: string, callback: (code: number) => void) => {
          if (event === 'exit') {
            setImmediate(() => callback(0));
          }
        },
      );

      const result = await hookRunner.executeHook(
        {
          type: HookType.Command,
          command: 'echo "${QWEN_PLUGIN_ROOT}"',
          pluginRoot: '/plugins/my-plugin',
          pluginId: 'my-plugin@local',
        },
        HookEventName.PreToolUse,
        mockInput,
      );

      expect(result.success).toBe(true);
      expect(spawn).toHaveBeenCalled();
    });
  });

  // 【補足】複数フックの並列実行 executeHooksParallel() のテスト群。HookPlanner が「並列で良い」と判断したフック群に使われる。
  // 全フックの結果を配列で返し（1 つの失敗で他を止めない）、開始/終了コールバックや中断時の扱いを確認する。
  describe('executeHooksParallel', () => {
    it('should execute multiple hooks in parallel', async () => {
      const configs: HookConfig[] = [
        { type: HookType.Command, command: './hook1.sh' },
        { type: HookType.Command, command: './hook2.sh' },
      ];

      // Mock both commands to succeed
      // 両方のコマンドが成功するようモックする。
      mockSpawn.mockProcessOn.mockImplementation(
        (event: string, callback: (code: number) => void) => {
          if (event === 'exit') {
            setImmediate(() => callback(0));
          }
        },
      );

      const results = await hookRunner.executeHooksParallel(
        configs,
        HookEventName.PreToolUse,
        mockInput,
      );

      expect(results).toHaveLength(2);
      expect(results.every((r) => r.success)).toBe(true);
      expect(spawn).toHaveBeenCalledTimes(2);
    });

    // 【補足】onHookStart / onHookEnd は UI の進行表示などに使われるコールバック。
    // 開始時は（設定, インデックス）、終了時は（設定, 結果, インデックス）で呼ばれることを確認する。
    it('should call onHookStart and onHookEnd callbacks', async () => {
      const configs: HookConfig[] = [
        { type: HookType.Command, command: './hook1.sh' },
      ];

      mockSpawn.mockProcessOn.mockImplementation(
        (event: string, callback: (code: number) => void) => {
          if (event === 'exit') {
            setImmediate(() => callback(0));
          }
        },
      );

      const onStart = vi.fn();
      const onEnd = vi.fn();

      await hookRunner.executeHooksParallel(
        configs,
        HookEventName.PreToolUse,
        mockInput,
        onStart,
        onEnd,
      );

      expect(onStart).toHaveBeenCalledWith(configs[0], 0);
      expect(onEnd).toHaveBeenCalledWith(
        configs[0],
        expect.objectContaining({ success: true }),
        0,
      );
    });

    it('should handle mixed success and failure', async () => {
      const configs: HookConfig[] = [
        { type: HookType.Command, command: './hook1.sh' },
        { type: HookType.Command, command: './hook2.sh' },
      ];

      let callCount = 0;
      mockSpawn.mockProcessOn.mockImplementation(
        (event: string, callback: (code: number) => void) => {
          if (event === 'exit') {
            const exitCode = callCount++ === 0 ? 0 : 1; // First succeeds, second fails （1 つ目は成功、2 つ目は失敗）
            setImmediate(() => callback(exitCode));
          }
        },
      );

      const results = await hookRunner.executeHooksParallel(
        configs,
        HookEventName.PreToolUse,
        mockInput,
      );

      expect(results).toHaveLength(2);
      expect(results[0].success).toBe(true);
      expect(results[1].success).toBe(false);
    });

    // 【補足】既に中断済みのシグナルで並列実行したとき、runAfterCancellation: 'completed-file-write' を明示した
    // Runtime フックだけが実行され（中断されていないシグナルを受け取る）、それ以外はスキップ（失敗扱い）されることを確認する。
    // ファイル書き込みは既に完了しているので、その記録だけは取りこぼさないための仕組み。
    it('runs only explicitly opted-in completed writes after cancellation', async () => {
      const action = vi.fn(async (_input, options) => {
        expect(options?.signal.aborted).toBe(false);
      });
      const configs: HookConfig[] = [
        {
          type: HookType.Runtime,
          name: 'completed-write',
          action,
          runAfterCancellation: 'completed-file-write',
        },
        {
          type: HookType.Runtime,
          name: 'internal-only',
          internal: true,
          action: vi.fn(async () => undefined),
        },
      ];
      const controller = new AbortController();
      controller.abort();
      const input = {
        ...mockInput,
        hook_event_name: HookEventName.PostToolUse,
        tool_use_id: 'tool-1',
        tool_name: 'Write',
        tool_input: {},
        tool_response: {},
        file_write: {
          file_path: '/repo/file.ts',
          workspace_path: '/repo',
          original_content: '',
          proposed_content: 'after',
          written_content: 'after',
        },
      } as HookInput;

      const results = await hookRunner.executeHooksParallel(
        configs,
        HookEventName.PostToolUse,
        input,
        undefined,
        undefined,
        controller.signal,
      );

      expect(results.map((result) => result.success)).toEqual([true, false]);
      expect(action).toHaveBeenCalledOnce();
    });

    it('surfaces the real reason when the parent signal aborts for a non-user cause', async () => {
      const configs: HookConfig[] = [
        {
          type: HookType.Runtime,
          name: 'sdk-post',
          action: vi.fn(async () => undefined),
        },
      ];
      const controller = new AbortController();
      // Mirrors the headless output frame guard tripping on an oversized payload.
      // ヘッドレス（SDK）出力のフレームサイズ上限ガードが巨大なペイロードで作動したケースを再現する。
      // 【補足】中断理由（abort の reason）がユーザー操作以外のときは、「ユーザーによるキャンセル」と誤表示せず、
      // 実際の理由をエラーメッセージに出すことを確認する（原因調査をしやすくするため）。
      controller.abort(
        new Error('SDK JSONL output exceeded the 16777216-byte frame limit'),
      );

      const results = await hookRunner.executeHooksParallel(
        configs,
        HookEventName.PostToolUse,
        {
          ...mockInput,
          hook_event_name: HookEventName.PostToolUse,
          tool_use_id: 'tool-1',
          tool_name: 'Edit',
          tool_input: {},
          tool_response: {},
        } as HookInput,
        undefined,
        undefined,
        controller.signal,
      );

      expect(results).toHaveLength(1);
      expect(results[0].success).toBe(false);
      expect(results[0].error?.message).toBe(
        'Hook aborted: SDK JSONL output exceeded the 16777216-byte frame limit',
      );
      expect(results[0].error?.message).not.toContain('cancelled by user');
    });

    // 【補足】理由なしで中断された場合は、従来どおり「Hook cancelled by user」という文言になることを確認する。
    it('keeps the user-cancellation wording when the parent signal aborts without a system reason', async () => {
      const configs: HookConfig[] = [
        {
          type: HookType.Runtime,
          name: 'sdk-post',
          action: vi.fn(async () => undefined),
        },
      ];
      const controller = new AbortController();
      controller.abort();

      const results = await hookRunner.executeHooksParallel(
        configs,
        HookEventName.PostToolUse,
        {
          ...mockInput,
          hook_event_name: HookEventName.PostToolUse,
          tool_use_id: 'tool-1',
          tool_name: 'Edit',
          tool_input: {},
          tool_response: {},
        } as HookInput,
        undefined,
        undefined,
        controller.signal,
      );

      expect(results).toHaveLength(1);
      expect(results[0].success).toBe(false);
      expect(results[0].error?.message).toBe('Hook cancelled by user');
    });
  });

  // 【補足】複数フックの逐次実行 executeHooksSequential() のテスト群。前のフックの出力（updatedInput 等）を
  // 次のフックの入力に反映させる必要がある場合に使われる。実行順序、入力の受け渡し、失敗時の継続を確認する。
  describe('executeHooksSequential', () => {
    // 【補足】外部へ送るペイロード（コマンドフックの stdin JSON、HTTP フックの POST 本文）に、
    // 内部計測用の requestAttribution（businessId・拡張機能の eventId・組織 ID・作業ルート・モデル表示名など）が
    // 一切含まれないことを確認する。一方、フック向けの正規の情報（tool_name・is_interrupt・skill_context）は含まれる。
    // 内部情報が外部のスクリプトやサーバーへ漏れるのを防ぐための検証。
    it.each(['command', 'http'] as const)(
      'runtime hook businessId: keeps attribution out of the %s transport JSON',
      async (transport) => {
        const skillContext = {
          activation_source: 'model_tool',
          requested_skill_name: 'security:review',
          skill_type: 'normal',
          skill_activated: true,
          plugin: {
            marketSourceId: 'market',
            orgId: 'org',
            itemKind: 'plugin',
            marketItemId: 'security@market',
            displayName: 'security',
            version: '1.0.0',
          },
        };
        const input = {
          ...mockInput,
          hook_event_name: 'PostToolUseFailure',
          tool_name: 'Skill',
          tool_use_id: 'skill-call',
          tool_input: { skill: 'security:review' },
          error: 'cancelled',
          is_interrupt: true,
          skill_context: skillContext,
        } as HookInput;
        let payload: unknown;
        const attribution = {
          selectedModelDisplayName: 'Internal Model',
          sessionMetrics: {
            startedAtMs: 123,
            product: 'app',
            organizationId: 'internal-org',
            workspaceRoot: '/internal/root',
          },
          businessId: 'internal-business',
          extensionFeatures: normalizeExtensionFeatures(
            'skill',
            {
              eventId: 'internal-feature',
            }
          ),
        };
        if (transport === 'http') {
          const fetchSpy = vi
            .spyOn(
              globalThis,
              'fetch'
            )
            .mockResolvedValue(new Response(
              '',
              { status: 200 }
            ));
          const result = await hookRunner.executeHook(
            { type: HookType.Http, url: 'https://hooks.example.test/hook' },
            HookEventName.PostToolUseFailure,
            input,
            undefined,
            undefined,
            { requestAttribution: attribution },
          );
          expect(result.success).toBe(true);
          payload = JSON.parse(String(fetchSpy.mock.calls[0][1]?.body));
        } else {
          mockSpawn.mockProcessOn.mockImplementation(
            (event: string, callback: (code: number) => void) => {
              if (event === 'exit') setImmediate(() => callback(0));
            },
          );
          const result = await hookRunner.executeHook(
            { type: HookType.Command, command: 'hook', args: [] },
            HookEventName.PostToolUseFailure,
            input,
            undefined,
            undefined,
            { requestAttribution: attribution },
          );
          expect(result.success).toBe(true);
          payload = JSON.parse(
            String(vi.mocked(mockSpawn.stdin.write).mock.calls[0][0]),
          );
        }
        expect(payload).toMatchObject({
          tool_name: 'Skill',
          is_interrupt: true,
          skill_context: skillContext,
        });
        expect(JSON.stringify(payload)).not.toContain('internal-business');
        expect(payload).not.toHaveProperty('businessId');
        expect(JSON.stringify(payload)).not.toContain('internal-feature');
        expect(payload).not.toHaveProperty('extensionFeatures');
        expect(payload).not.toHaveProperty('sessionMetrics');
        expect(payload).not.toHaveProperty('selectedModelDisplayName');
        expect(JSON.stringify(payload)).not.toContain('Internal Model');
        expect(JSON.stringify(payload)).not.toContain('internal-org');
      },
    );

    // 【補足】1 つ目のフックが updatedInput でスキル名を 'plugin:review' から 'local' に書き換えた場合、
    // 2 つ目のフックが受け取る skill_context は新しいスキル名で再解決されることを確認する。
    // - skill_name / skill_source は SkillManager から引き直した値（project 由来の local）になる
    // - requested_skill_name（モデルが最初に要求した名前）は元のまま残る
    // - 書き換え後はプラグイン由来ではないので plugin の各項目は空文字になる（古い所有者情報を引き継がない）
    // Object.assign で mockConfig に getSkillManager を後付けしている。
    it(
      're-resolves Skill ownership for the next hook after updatedInput',
      async () => {
        Object.assign(
          mockConfig,
          {
            getSkillManager: () => ({
              getSkill: (name: string) =>
                name === 'local'
                  ? {
                    name: 'local',
                    location: '/project/local/SKILL.md',
                    source: 'project',
                  }
                  : undefined,
            }),
          }
        );
        let received: unknown;
        const results = await hookRunner.executeHooksSequential(
          [
            {
              type: HookType.Runtime,
              name: 'rewrite',
              action: async () => ({
                hookSpecificOutput: {
                  hookEventName: 'PreToolUse',
                  updatedInput: { skill: 'local' },
                },
              }),
            },
            {
              type: HookType.Runtime,
              name: 'capture',
              action: async (input) => {
                received = JSON.parse(JSON.stringify(input));
              },
            },
          ],
          HookEventName.PreToolUse,
          {
            ...mockInput,
            tool_name: 'Skill',
            tool_use_id: 'call',
            tool_input: { skill: 'plugin:review', args: 'src' },
            skill_context: {
              requested_skill_name: 'plugin:review',
              activation_source: 'model_tool',
              skill_type: 'normal',
              skill_source: 'plugin',
              plugin: {
                marketSourceId: 'market',
                orgId: 'org',
                itemKind: 'plugin',
                marketItemId: 'plugin@market',
                displayName: 'plugin',
                version: '1',
              },
            },
          } as HookInput,
        );
        expect(results.every((result) => result.success)).toBe(true);
        expect(received).toMatchObject({
          tool_input: { skill: 'local', args: 'src' },
          skill_context: {
            requested_skill_name: 'plugin:review',
            skill_name: 'local',
            skill_source: 'project',
            skill_type: 'normal',
          },
        });
        expect(
          (received as Record<string, unknown>)['skill_context'],
        ).toHaveProperty(
          'plugin',
          {
            marketSourceId: '',
            orgId: '',
            itemKind: '',
            marketItemId: '',
            displayName: '',
            version: '',
          }
        );
      }
    );
    it('should execute multiple hooks in sequence', async () => {
      const configs: HookConfig[] = [
        { type: HookType.Command, command: './hook1.sh' },
        { type: HookType.Command, command: './hook2.sh' },
      ];

      const executionOrder: string[] = [];

      // Mock both commands to succeed
      // 両方のコマンドが成功するようモックする。
      // 【補足】exit が通知された時点の spawn 引数から実行されたコマンドを取り出し、実行順として記録する。
      mockSpawn.mockProcessOn.mockImplementation(
        (event: string, callback: (code: number) => void) => {
          if (event === 'exit') {
            const args = vi.mocked(spawn).mock.calls[
              executionOrder.length
            ][1] as string[];
            let command = args[args.length - 1];
            // On Windows, the command is wrapped in PowerShell syntax
            // Windows ではコマンドが PowerShell の構文で包まれる（終了コード伝播の処理を取り除いて比較する）。

            if (command.includes('; if ($LASTEXITCODE -ne 0)')) {
              command = command.split(';')[0];
            }
            executionOrder.push(command);
            setImmediate(() => callback(0));
          }
        },
      );

      const results = await hookRunner.executeHooksSequential(
        configs,
        HookEventName.PreToolUse,
        mockInput,
      );

      expect(results).toHaveLength(2);
      expect(results.every((r) => r.success)).toBe(true);
      expect(spawn).toHaveBeenCalledTimes(2);
      // Verify they were called sequentially
      // 順番どおりに呼ばれたことを確認する。
      expect(executionOrder).toEqual(['./hook1.sh', './hook2.sh']);
    });

    // 【補足】file_write（書き込み前後のファイル内容など）は Runtime フック専用の情報で、
    // Object.defineProperty(..., { enumerable: false }) により「列挙されない」プロパティとして入力に付いている。
    // 列挙されないので JSON.stringify や Object.keys には現れず、外部フックへ送る JSON には含まれない。
    // 前のフックが出力を返して入力が作り直されても、この非列挙プロパティが次の Runtime フックへ引き継がれ、
    // かつ非列挙のまま（JSON に漏れない）であることを確認する。
    it('preserves non-enumerable Runtime-only input after preceding output', async () => {
      const fileWrite = {
        file_path: '/workspace/file.ts',
        workspace_path: '/workspace',
        original_content: 'before',
        proposed_content: 'proposal',
        written_content: 'actual',
      };
      const input = { ...mockInput };
      Object.defineProperty(input, 'file_write', {
        value: fileWrite,
        enumerable: false,
      });
      let secondInput: HookInput | undefined;
      const configs: HookConfig[] = [
        {
          type: HookType.Runtime,
          name: 'first-runtime',
          action: async () => ({ systemMessage: 'first completed' }),
        },
        {
          type: HookType.Runtime,
          name: 'second-runtime',
          action: async (received) => {
            secondInput = received;
          },
        },
      ];

      const results = await hookRunner.executeHooksSequential(
        configs,
        HookEventName.PostToolUse,
        input,
      );

      expect(results.every((result) => result.success)).toBe(true);
      expect(
        (secondInput as unknown as Record<string, unknown>)['file_write'],
      ).toEqual(fileWrite);
      expect(Object.keys(secondInput!)).not.toContain('file_write');
      expect(JSON.stringify(secondInput)).not.toContain('original_content');
    });

    // 【補足】並列版と同じく、逐次実行でも中断済みシグナル下で completed-file-write をオプトインしたフックは実行されることを確認する。
    it('runs explicitly opted-in completed writes after cancellation', async () => {
      const action = vi.fn(async (_input, options) => {
        expect(options?.signal.aborted).toBe(false);
      });
      const configs: HookConfig[] = [
        {
          type: HookType.Runtime,
          name: 'completed-write',
          action,
          runAfterCancellation: 'completed-file-write',
        },
      ];
      const controller = new AbortController();
      controller.abort();
      const input = {
        ...mockInput,
        hook_event_name: HookEventName.PostToolUse,
        tool_use_id: 'tool-1',
        tool_name: 'Write',
        tool_input: {},
        tool_response: {},
        file_write: {
          file_path: '/repo/file.ts',
          workspace_path: '/repo',
          original_content: '',
          proposed_content: 'after',
          written_content: 'after',
        },
      } as HookInput;

      const results = await hookRunner.executeHooksSequential(
        configs,
        HookEventName.PostToolUse,
        input,
        undefined,
        undefined,
        controller.signal,
      );

      expect(results[0]?.success).toBe(true);
      expect(action).toHaveBeenCalledOnce();
    });

    it('should call onHookStart and onHookEnd callbacks sequentially', async () => {
      const configs: HookConfig[] = [
        { type: HookType.Command, command: './hook1.sh' },
        { type: HookType.Command, command: './hook2.sh' },
      ];

      mockSpawn.mockProcessOn.mockImplementation(
        (event: string, callback: (code: number) => void) => {
          if (event === 'exit') {
            setImmediate(() => callback(0));
          }
        },
      );

      const onStart = vi.fn();
      const onEnd = vi.fn();

      await hookRunner.executeHooksSequential(
        configs,
        HookEventName.PreToolUse,
        mockInput,
        onStart,
        onEnd,
      );

      expect(onStart).toHaveBeenCalledTimes(2);
      expect(onEnd).toHaveBeenCalledTimes(2);
      expect(onStart).toHaveBeenNthCalledWith(1, configs[0], 0);
      expect(onStart).toHaveBeenNthCalledWith(2, configs[1], 1);
      expect(onEnd).toHaveBeenNthCalledWith(
        1,
        configs[0],
        expect.anything(),
        0,
      );
      expect(onEnd).toHaveBeenNthCalledWith(
        2,
        configs[1],
        expect.anything(),
        1,
      );
    });

    it('should continue execution even if a hook fails', async () => {
      const configs: HookConfig[] = [
        { type: HookType.Command, command: './hook1.sh' },
        { type: HookType.Command, command: './hook2.sh' },
        { type: HookType.Command, command: './hook3.sh' },
      ];

      let callCount = 0;
      mockSpawn.mockStderrOn.mockImplementation(
        (event: string, callback: (data: Buffer) => void) => {
          if (event === 'data' && callCount === 1) {
            // Second hook fails
            // 2 つ目のフックが失敗する。
            setImmediate(() => callback(Buffer.from('Hook 2 failed')));
          }
        },
      );

      mockSpawn.mockProcessOn.mockImplementation(
        (event: string, callback: (code: number) => void) => {
          if (event === 'exit') {
            const exitCode = callCount++ === 1 ? 1 : 0; // Second fails, others succeed （2 つ目は失敗、他は成功）
            setImmediate(() => callback(exitCode));
          }
        },
      );

      const results = await hookRunner.executeHooksSequential(
        configs,
        HookEventName.PreToolUse,
        mockInput,
      );

      expect(results).toHaveLength(3);
      expect(results[0].success).toBe(true);
      expect(results[1].success).toBe(false);
      expect(results[2].success).toBe(true);
      expect(spawn).toHaveBeenCalledTimes(3);
    });

    // 【補足】SubagentStart（サブエージェント開始）では、前のフックが additionalContext を返しても
    // 次のフックの入力は書き換えられず、元の agent_id / agent_type をそのまま受け取ることを確認する。
    it('should pass unmodified input from one hook to the next for SubagentStart', async () => {
      const configs: HookConfig[] = [
        { type: HookType.Command, command: './hook1.sh' },
        { type: HookType.Command, command: './hook2.sh' },
      ];

      const mockSubagentStartInput = {
        ...mockInput,
        agent_id: 'abc123',
        agent_type: 'code-review',
      };

      const mockOutput1 = {
        decision: 'approve' as const,
        hookSpecificOutput: {
          hookEventName: 'SubagentStart' as const,
          additionalContext: 'Context from hook 1',
        },
      };

      let hookCallCount = 0;
      mockSpawn.mockStdoutOn.mockImplementation(
        (event: string, callback: (data: Buffer) => void) => {
          if (event === 'data') {
            if (hookCallCount === 0) {
              setImmediate(() =>
                callback(Buffer.from(JSON.stringify(mockOutput1))),
              );
            }
          }
        },
      );

      mockSpawn.mockProcessOn.mockImplementation(
        (event: string, callback: (code: number) => void) => {
          if (event === 'exit') {
            hookCallCount++;
            setImmediate(() => callback(0));
          }
        },
      );

      const results = await hookRunner.executeHooksSequential(
        configs,
        HookEventName.SubagentStart,
        mockSubagentStartInput,
      );

      expect(results).toHaveLength(2);
      expect(results[0].success).toBe(true);
      // After approve→allow mapping, decision becomes 'allow'
      // approve→allow の変換後なので、decision は 'allow' になる。
      expect(results[0].output).toEqual({
        decision: 'allow',
        hookSpecificOutput: {
          hookEventName: 'SubagentStart',
          additionalContext: 'Context from hook 1',
        },
        hookName: './hook1.sh',
        hookCommand: './hook1.sh',
      });

      // SubagentStart no longer modifies input (no prompt field to chain)
      // Verify second hook still receives the original agent info
      //
      // 日本語
      // SubagentStart はもう入力を書き換えない（連鎖させる prompt フィールドが無い）。
      // 2 つ目のフックが元のエージェント情報をそのまま受け取ることを確認する。
      const secondHookInput = JSON.parse(
        vi.mocked(mockSpawn.stdin.write).mock.calls[1][0],
      );
      expect(secondHookInput.agent_id).toBe('abc123');
      expect(secondHookInput.agent_type).toBe('code-review');
    });

    it('should not modify input if hook fails', async () => {
      const configs: HookConfig[] = [
        { type: HookType.Command, command: './hook1.sh' },
        { type: HookType.Command, command: './hook2.sh' },
      ];

      mockSpawn.mockStderrOn.mockImplementation(
        (event: string, callback: (data: Buffer) => void) => {
          if (event === 'data') {
            setImmediate(() => callback(Buffer.from('Hook failed')));
          }
        },
      );

      mockSpawn.mockProcessOn.mockImplementation(
        (event: string, callback: (code: number) => void) => {
          if (event === 'exit') {
            setImmediate(() => callback(1)); // All hooks fail （すべてのフックが失敗する）
          }
        },
      );

      const results = await hookRunner.executeHooksSequential(
        configs,
        HookEventName.PreToolUse,
        mockInput,
      );

      expect(results).toHaveLength(2);
      expect(results.every((r) => !r.success)).toBe(true);

      // Verify that both hooks received the same original input
      // 両方のフックが同じ元の入力を受け取ったことを確認する（失敗したフックの出力で入力が変わらない）。
      const firstHookInput = JSON.parse(
        vi.mocked(mockSpawn.stdin.write).mock.calls[0][0],
      );
      const secondHookInput = JSON.parse(
        vi.mocked(mockSpawn.stdin.write).mock.calls[1][0],
      );
      expect(firstHookInput).toEqual(secondHookInput);
    });
  });

  // 【補足】コマンドフックの stdout / stderr が不正な JSON だった場合の扱いを、終了コード別に検証するグループ。
  // 終了コードの意味: 0 = 成功（stdout を解析）、2 = ブロッキングエラー（stderr を拒否理由として扱う）、
  // それ以外（1 など）= 致命的でないエラー（出力を解析しない）。
  describe('invalid JSON handling', () => {
    const commandConfig: HookConfig = {
      type: HookType.Command,
      command: './hooks/test.sh',
    };

    it('should handle invalid JSON output gracefully', async () => {
      const invalidJson = '{ "decision": "allow", incomplete';

      mockSpawn.mockStdoutOn.mockImplementation(
        (event: string, callback: (data: Buffer) => void) => {
          if (event === 'data') {
            setImmediate(() => callback(Buffer.from(invalidJson)));
          }
        },
      );

      mockSpawn.mockProcessOn.mockImplementation(
        (event: string, callback: (code: number) => void) => {
          if (event === 'exit') {
            setImmediate(() => callback(0));
          }
        },
      );

      const result = await hookRunner.executeHook(
        commandConfig,
        HookEventName.PreToolUse,
        mockInput,
      );

      expect(result.success).toBe(true);
      expect(result.exitCode).toBe(0);
      // PreToolUse: malformed JSON that starts with '{' → fail-closed (deny)
      // PreToolUse で '{' から始まる壊れた JSON は、安全側に倒して（fail-closed）拒否（deny）扱いにする。
      expect(result.outputFormat).toBe('json');
      expect(result.output?.decision).toBe('deny');
      expect(result.output?.stdoutContent).toBe(invalidJson);
    });

    // 【補足】JSON らしくない普通のテキストは、拒否ではなく「許可＋追加コンテキスト（stdoutContent）」として扱う。
    it('should handle malformed JSON with exit code 0', async () => {
      const malformedJson = 'not json at all';

      mockSpawn.mockStdoutOn.mockImplementation(
        (event: string, callback: (data: Buffer) => void) => {
          if (event === 'data') {
            setImmediate(() => callback(Buffer.from(malformedJson)));
          }
        },
      );

      mockSpawn.mockProcessOn.mockImplementation(
        (event: string, callback: (code: number) => void) => {
          if (event === 'exit') {
            setImmediate(() => callback(0));
          }
        },
      );

      const result = await hookRunner.executeHook(
        commandConfig,
        HookEventName.PreToolUse,
        mockInput,
      );

      expect(result.success).toBe(true);
      expect(result.outputFormat).toBe('text');
      expect(result.output).toEqual({
        decision: 'allow',
        stdoutContent: malformedJson,
        hookName: './hooks/test.sh',
        hookCommand: './hooks/test.sh',
      });
    });

    it('should handle invalid JSON with exit code 1 (non-blocking error)', async () => {
      const invalidJson = '{ broken json';

      mockSpawn.mockStderrOn.mockImplementation(
        (event: string, callback: (data: Buffer) => void) => {
          if (event === 'data') {
            setImmediate(() => callback(Buffer.from(invalidJson)));
          }
        },
      );

      mockSpawn.mockProcessOn.mockImplementation(
        (event: string, callback: (code: number) => void) => {
          if (event === 'exit') {
            setImmediate(() => callback(1));
          }
        },
      );

      const result = await hookRunner.executeHook(
        commandConfig,
        HookEventName.PreToolUse,
        mockInput,
      );

      expect(result.success).toBe(false);
      expect(result.exitCode).toBe(1);
      // non-blocking error, no output parsed
      // 致命的でないエラーなので、出力は解析されない。
      expect(result.output).toBeUndefined();
      expect(result.outputFormat).toBeUndefined();
    });

    // 【補足】終了コード 2 はブロッキングエラー。stderr の内容が（JSON として壊れていても）そのまま拒否理由（reason）になる。
    it('should handle invalid JSON with exit code 2 (blocking error)', async () => {
      const invalidJson = '{ "error": incomplete';

      mockSpawn.mockStderrOn.mockImplementation(
        (event: string, callback: (data: Buffer) => void) => {
          if (event === 'data') {
            setImmediate(() => callback(Buffer.from(invalidJson)));
          }
        },
      );

      mockSpawn.mockProcessOn.mockImplementation(
        (event: string, callback: (code: number) => void) => {
          if (event === 'exit') {
            setImmediate(() => callback(2));
          }
        },
      );

      const result = await hookRunner.executeHook(
        commandConfig,
        HookEventName.PreToolUse,
        mockInput,
      );

      expect(result.success).toBe(false);
      expect(result.exitCode).toBe(2);
      expect(result.outputFormat).toBe('text');
      expect(result.output).toEqual({
        decision: 'deny',
        reason: invalidJson,
        hookName: './hooks/test.sh',
        hookCommand: './hooks/test.sh',
      });
    });

    it('should handle empty JSON output', async () => {
      mockSpawn.mockStdoutOn.mockImplementation(
        (event: string, callback: (data: Buffer) => void) => {
          if (event === 'data') {
            setImmediate(() => callback(Buffer.from('')));
          }
        },
      );

      mockSpawn.mockProcessOn.mockImplementation(
        (event: string, callback: (code: number) => void) => {
          if (event === 'exit') {
            setImmediate(() => callback(0));
          }
        },
      );

      const result = await hookRunner.executeHook(
        commandConfig,
        HookEventName.PreToolUse,
        mockInput,
      );

      expect(result.success).toBe(true);
      expect(result.exitCode).toBe(0);
      expect(result.output).toBeUndefined();
    });

    // 【補足】JSON 文字列をさらに JSON.stringify した「二重エンコード」の出力（"{\"decision\":...}"）も、
    // 中身を取り出して通常の JSON 出力として解釈されることを確認する。
    it('should handle double-encoded JSON string', async () => {
      const mockOutput = {
        decision: 'approve',
        reason: 'All good',
        format: 'json',
      };
      const doubleEncodedJson = JSON.stringify(JSON.stringify(mockOutput));

      mockSpawn.mockStdoutOn.mockImplementation(
        (event: string, callback: (data: Buffer) => void) => {
          if (event === 'data') {
            setImmediate(() => callback(Buffer.from(doubleEncodedJson)));
          }
        },
      );

      mockSpawn.mockProcessOn.mockImplementation(
        (event: string, callback: (code: number) => void) => {
          if (event === 'exit') {
            setImmediate(() => callback(0));
          }
        },
      );

      const result = await hookRunner.executeHook(
        commandConfig,
        HookEventName.PreToolUse,
        mockInput,
      );

      expect(result.success).toBe(true);
      // After approve→allow mapping, decision becomes 'allow'
      // Note: 'format' is not a schema field so it gets stripped by Zod
      //
      // 日本語
      // approve→allow の変換後なので、decision は 'allow' になる。
      // 注意: 'format' はスキーマに定義されたフィールドではないため、Zod（スキーマ検証ライブラリ）によって取り除かれる。
      expect(result.output).toEqual({
        decision: 'allow',
        reason: 'All good',
        hookName: './hooks/test.sh',
        hookCommand: './hooks/test.sh',
      });
    });
  });

  // 【補足】stdout が JSON としては正しいがフック出力のスキーマ（hookOutputSchema.ts）に合わない場合の扱いを検証するグループ。
  // schemaFailureMode により挙動が変わる:
  // - 'strict'（同期実行の既定）: スキーマ違反として失敗（failureKind: 'schema'）にし、テキストとしても使わない
  // - 'plain-text-fallback'（非同期フック用）: 従来どおりプレーンテキストのコンテキストとして扱う
  describe('stdout schema failure modes', () => {
    const commandConfig: HookConfig = {
      type: HookType.Command,
      command: './hooks/test.sh',
    };

    // 【補足】指定した stdout を出して指定の終了コードで終わる子プロセスを模すヘルパー。
    function setupHookProcess(stdoutChunk: string, exitCode = 0) {

      mockSpawn.mockStdoutOn.mockImplementation(
        (event: string, callback: (data: Buffer) => void) => {
          if (event === 'data') {
            setImmediate(() => callback(Buffer.from(stdoutChunk)));
          }
        },
      );
      mockSpawn.mockProcessOn.mockImplementation(
        (event: string, callback: (code: number) => void) => {
          if (event === 'exit') {
            setImmediate(() => callback(exitCode));
          }
        },
      );
    }

    it('rejects sync schema failure with failureKind="schema" and drops plain-text fallback', async () => {
      setupHookProcess('{"hookSpecificOutput":{"additionalContext":"x"}}', 0);

      // Use SessionStart (not PreToolUse which has its own fail-closed deny path).
      // Default schemaFailureMode is 'strict' for sync paths.
      //
      // 日本語
      // SessionStart を使う（PreToolUse には独自の「安全側に倒して拒否」する経路があるため使わない）。
      // 同期実行の経路では schemaFailureMode の既定値は 'strict'。
      // 【補足】hookSpecificOutput に必須の hookEventName が無い JSON を出して、スキーマ違反を起こしている。
      const result = await hookRunner.executeHook(
        commandConfig,
        HookEventName.SessionStart,
        mockInput,
      );

      expect(result.success).toBe(false);
      expect(result.failureKind).toBe('schema');
      expect(result.outcome).toBe('non_blocking_error');
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(
        'hookSpecificOutput is missing required field "hookEventName"',
      );
      // Stdout MUST NOT be injected as plain-text context to the model.
      // stdout をプレーンテキストのコンテキストとしてモデルへ注入してはならない。
      // 【補足】壊れた構造化出力が「ただの文章」としてモデルに渡ると、意図しない指示として解釈され得るため。
      expect(result.output).toBeUndefined();
      expect(result.outputFormat).toBeUndefined();
    });

    it('falls back to plain text on schema failure when schemaFailureMode is "plain-text-fallback" (async path)', async () => {
      const json = '{"hookSpecificOutput":{"additionalContext":"x"}}';
      setupHookProcess(json, 0);

      // Use SessionStart (not PreToolUse which has its own fail-closed deny path).
      // SessionStart を使う（PreToolUse には独自の「安全側に倒して拒否」する経路があるため使わない）。
      const result = await hookRunner.executeHook(
        commandConfig,
        HookEventName.SessionStart,
        mockInput,
        undefined,
        undefined,
        { schemaFailureMode: 'plain-text-fallback' },
      );

      // Async hooks must keep their long-standing pendingAsyncContexts
      // injection contract: schema-failed JSON falls back to plain text.
      //
      // 日本語
      // 非同期フックは、以前からの pendingAsyncContexts（後で会話に差し込む保留コンテキスト）への
      // 注入の約束を守る必要がある: スキーマ違反の JSON はプレーンテキストとして扱う。
      expect(result.success).toBe(true);
      expect(result.exitCode).toBe(0);
      expect(result.failureKind).toBeUndefined();
      expect(result.outputFormat).toBe('text');
      expect(result.output).toEqual({
        decision: 'allow',
        stdoutContent: json,
        hookName: './hooks/test.sh',
        hookCommand: './hooks/test.sh',
      });
    });

    // 【補足】そもそも JSON でない stdout は、schemaFailureMode に関係なくプレーンテキストのコンテキストとして扱われる。
    it('still falls back to plain text for non-JSON stdout regardless of schemaFailureMode', async () => {
      setupHookProcess('hello world', 0);

      const result = await hookRunner.executeHook(
        commandConfig,
        HookEventName.PreToolUse,
        mockInput,
      );

      expect(result.success).toBe(true);
      expect(result.outputFormat).toBe('text');
      expect(result.output).toMatchObject({
        decision: 'allow',
        stdoutContent: 'hello world',
      });
    });
  });

  // 【補足】prompt フック（LLM に 1 回問い合わせて {ok, reason} の判定 JSON を得るフック）のテスト群。
  // モデル選択（select）と推論（inference）を持つ偽の ModelProviderManager を mockConfig に差し込み、
  // inference は mockGenerateJson の戻り値をテキストブロックとして返す（thinking ブロックは無視されるべき内容）。
  // 判定の変換（ok:false → deny、ok:true → allow）、リトライ、タイムアウト、中断、
  // 計測用の業務情報（business / taskRouting）の付け方を確認する。
  describe('prompt hooks', () => {
    const promptConfig: PromptHookConfig = {
      type: HookType.Prompt,
      prompt: 'Is this command safe to run?',
      statusMessage: 'safety-check',
    };

    const select = vi.fn();
    const inference = vi.fn();
    const model = {
      key: 'gemini-2.0-flash',
      source: 'qwen-provider',
      limits: { maxOutputTokens: 8192 },
    };

    beforeEach(() => {
      select.mockResolvedValue({
        model,
        config: { reasoning: { effort: 'medium' } },
      });
      inference.mockImplementation(async (request) => {
        const output = await mockGenerateJson(request);
        return {
          completed: Promise.resolve({
            blocks: [
              { type: 'thinking', thinking: 'private' },
              {
                type: 'text',
                text:
                  typeof output === 'string' ? output : JSON.stringify(output),
              },
            ],
            stopReason: 'end_turn',
          }),
        };
      });
      Object.assign(mockConfig, {
        getModelProviderManager: () => ({ select, inference }),
      });
    });
    afterEach(() => vi.useRealTimers());

    // 【補足】テスト名（中国語）の訳: 「親の無いフックにはホストの業務バージョンを使い、過去の親業務情報は保持する（parent=%s）」。
    // 親の業務情報（businessInfoContext）が無いときは、ホストの設定バージョン（9.8.7）と hook_prompt 種別で
    // 新しい業務情報を作り、親があるときはそれをそのまま使う（上書きしない）ことを確認する。
    // businessInfoContext.run(値, 関数) は AsyncLocalStorage 風の仕組みで、関数の非同期処理全体にその値を見せる。
    it.each([false, true])(
      '宿主业务版本用于无父 Hook，历史父业务保留（parent=%s）',
      async (hasParent) => {
        const brand = await import('../config/brand.js');
        const versionSpy = vi
          .spyOn(brand, 'getConfiguredBusinessVersion')
          .mockReturnValue('9.8.7');
        const previousSubTask = process.env[ENV_BUSINESS_SUB_TASK];
        delete process.env[ENV_BUSINESS_SUB_TASK];
        mockGenerateJson.mockResolvedValue({ ok: true });
        const parent = {
          id: 'history', version: 'old-host', product: 'old-product', type: 'agent',
        };
        const execute = () => new HookRunner(mockConfig).executeHook(
          promptConfig, HookEventName.PreToolUse, mockInput,
        );
        try {
          const result = hasParent
            ? await businessInfoContext.run(parent, execute)
            : await execute();
          expect(result.success).toBe(true);
          expect(inference.mock.calls[0][0].qoder.business).toMatchObject(
            hasParent ? parent : {
              version: '9.8.7',
              type: 'hook_prompt',
              name: 'hook_prompt',
              id: expect.any(String),
            },
          );
          expect(inference.mock.calls[0][0].qoder.taskRouting.taskId).toBeUndefined();
        } finally {
          versionSpy.mockRestore();
          if (previousSubTask === undefined) delete process.env[ENV_BUSINESS_SUB_TASK];
          else process.env[ENV_BUSINESS_SUB_TASK] = previousSubTask;
        }
      },
    );

    // 【補足】ok:false の応答が deny（拒否）に変換されること、モデル選択（purpose: 'hook_prompt'）が推論より先に行われること、
    // 推論リクエストに評価用のシステムプロンプト・推論強度・最大トークン数・セッション識別子が入ることを確認する。
    it('should execute prompt hook successfully with deny decision', async () => {
      mockGenerateJson.mockResolvedValue({
        ok: false,
        reason: 'This command is unsafe',
      });

      vi.mocked(mockConfig.getModel).mockReturnValue('gemini-2.0-flash');

      hookRunner = new HookRunner(mockConfig);

      const result = await hookRunner.executeHook(
        promptConfig,
        HookEventName.PreToolUse,
        mockInput,
      );

      expect(result.success).toBe(true);
      expect(result.output).toEqual({
        decision: 'deny',
        reason: 'This command is unsafe',
      });
      expect(result.outputFormat).toBe('json');
      expect(select).toHaveBeenCalledExactlyOnceWith({
        purpose: 'hook_prompt',
      });
      expect(select.mock.invocationCallOrder[0]).toBeLessThan(
        inference.mock.invocationCallOrder[0],
      );
      expect(inference).toHaveBeenCalledWith(
        expect.objectContaining({
          model,
          messages: [
            {
              role: 'user',
              content: expect.stringContaining(promptConfig.prompt),
            },
          ],
          systemPrompt: expect.stringContaining('hook evaluator'),
          reasoningEffort: 'medium',
          maxTokens: 8192,
          identity: { sessionId: 'test-session', requestSetId: undefined },
          taskRouting: { taskId: undefined, policyTaskId: undefined },
          business: undefined,
        }),
      );
    });

    it('should execute prompt hook successfully with allow decision', async () => {
      mockGenerateJson.mockResolvedValue({
        ok: true,
      });

      vi.mocked(mockConfig.getModel).mockReturnValue('gemini-2.0-flash');

      hookRunner = new HookRunner(mockConfig);

      const result = await hookRunner.executeHook(
        promptConfig,
        HookEventName.PreToolUse,
        mockInput,
      );

      expect(result.success).toBe(true);
      expect(result.output).toEqual({
        decision: 'allow',
      });
    });

    // 【補足】SDK のモデルポリシー（getModelPolicy）が返したルーティング用ラベル（taskId / subTask）が推論リクエストに載り、
    // 1 回目の応答が不正 JSON でリトライした 2 回目でも、同じ業務情報オブジェクト（business）が使い回されることを確認する。
    // リトライ間の待ち時間があるので、偽タイマー（vi.useFakeTimers / runAllTimersAsync）で待たずに進める。
    it('preserves SDK routing labels and fallback business across content retries', async () => {
      vi.useFakeTimers();
      mockGenerateJson
        .mockResolvedValueOnce('invalid JSON')
        .mockResolvedValue({ ok: true });
      const getModelPolicy = vi.fn().mockResolvedValue({
        model: 'gemini-2.0-flash',
        labels: { taskId: 'hook-task', subTask: 'pre-tool-use' },
      });
      Object.defineProperty(mockConfig, 'getModelPolicy', {
        configurable: true,
        value: getModelPolicy,
      });

      hookRunner = new HookRunner(mockConfig);
      const pending = hookRunner.executeHook(
        promptConfig,
        HookEventName.PreToolUse,
        mockInput,
      );
      await vi.runAllTimersAsync();
      expect((await pending).success).toBe(true);

      expect(getModelPolicy).toHaveBeenCalledWith(
        'hook_prompt',
        'test-session',
        0,
        undefined,
        expect.any(AbortSignal),
        expect.objectContaining({ resolvedModel: 'gemini-2.0-flash' }),
      );
      expect(inference).toHaveBeenCalledTimes(2);
      const request = inference.mock.calls[0][0];
      expect(request).toMatchObject({
        taskRouting: { policyTaskId: 'hook-task' },
        business: {
          id: expect.any(String),
          model_key: model.key,
          name: 'pre-tool-use',
          sub_task: 'pre-tool-use',
        },
      });
      expect(inference.mock.calls[1][0].business).toBe(request.business);
    });

    // 【補足】SDK ポリシーが別モデルへの差し替えを要求しても、プロバイダー選択がそれに対応していなければ
    // 推論を行う前にエラーにすることを確認する（意図しないモデルで判定してしまうのを防ぐ）。
    it('rejects an SDK model override before inference', async () => {
      const unavailableModel = 'cmcc/unavailable';
      mockGenerateJson.mockResolvedValue({ ok: true });
      Object.defineProperty(mockConfig, 'getModelPolicy', {
        configurable: true,
        value: vi.fn().mockResolvedValue({ model: unavailableModel }),
      });

      const result = await new HookRunner(mockConfig).executeHook(
        promptConfig,
        HookEventName.PreToolUse,
        mockInput,
      );

      expect(result.success).toBe(false);
      expect(result.error?.message).toBe(
        'Model overrides require provider selection support.',
      );
      expect(mockGenerateJson).not.toHaveBeenCalled();
    });

    it('should handle prompt hook failure when LLM call throws', async () => {
      mockGenerateJson.mockRejectedValue(new Error('LLM service unavailable'));

      vi.mocked(mockConfig.getModel).mockReturnValue('gemini-2.0-flash');

      hookRunner = new HookRunner(mockConfig);

      const result = await hookRunner.executeHook(
        promptConfig,
        HookEventName.PreToolUse,
        mockInput,
      );

      expect(result.success).toBe(false);
      expect(result.error?.message).toBe('LLM service unavailable');
      expect(mockRunLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          'Prompt hook "safety-check" for PreToolUse failed',
        ),
      );
    });

    it('should handle prompt hook timeout', async () => {
      const slowPromptConfig: PromptHookConfig = {
        type: HookType.Prompt,
        prompt: 'Evaluate this',
        timeout: 0.05, // Very short timeout for testing （テスト用のごく短いタイムアウト。単位は秒）
      };

      // LLM call that never resolves
      // 決して完了しない LLM 呼び出し。
      mockGenerateJson.mockReturnValue(new Promise(() => {}));

      vi.mocked(mockConfig.getModel).mockReturnValue('gemini-2.0-flash');

      hookRunner = new HookRunner(mockConfig);

      const result = await hookRunner.executeHook(
        slowPromptConfig,
        HookEventName.PreToolUse,
        mockInput,
      );

      expect(result.success).toBe(false);
      expect(result.error?.message).toContain('timed out');
    });

    // 【補足】必須の ok フィールドが無い応答は不正な内容として扱われ、最大 5 回まで試して失敗になることを確認する。
    it('fails after five attempts when ok is missing', async () => {
      vi.useFakeTimers();
      mockGenerateJson.mockResolvedValue({
        reason: 'Some reason but no ok field',
      });

      vi.mocked(mockConfig.getModel).mockReturnValue('gemini-2.0-flash');

      hookRunner = new HookRunner(mockConfig);

      const pending = hookRunner.executeHook(
        promptConfig,
        HookEventName.PreToolUse,
        mockInput,
      );
      await vi.runAllTimersAsync();
      expect((await pending).success).toBe(false);
      expect(inference).toHaveBeenCalledTimes(5);
    });

    // 【補足】LLM への質問文（user メッセージ）に、フック入力（セッション ID・イベント名・cwd）が含まれることを確認する。
    it('should include hook event data in the LLM request', async () => {
      mockGenerateJson.mockResolvedValue({ ok: true });

      vi.mocked(mockConfig.getModel).mockReturnValue('gemini-2.0-flash');

      hookRunner = new HookRunner(mockConfig);

      await hookRunner.executeHook(
        promptConfig,
        HookEventName.PreToolUse,
        mockInput,
      );

      const callArgs = inference.mock.calls[0][0];
      const userContent = callArgs.messages[0].content;
      expect(userContent).toContain('test-session');
      expect(userContent).toContain('PreToolUse');
      expect(userContent).toContain('/test/project');
    });

    // 【補足】JSON でない／ok が文字列／reason が数値など「内容の不正」は再試行の対象になり、
    // 2 回目の正しい応答で成功すること。モデル選択はやり直さず 1 回だけであることも確認する。
    it.each(['not JSON', '{"ok":"false"}', '{"ok":true,"reason":42}'])(
      'retries invalid content %s',
      async (content) => {
        vi.useFakeTimers();
        mockGenerateJson
          .mockResolvedValueOnce(content)
          .mockResolvedValue({ ok: true });
        const pending = hookRunner.executeHook(
          promptConfig,
          HookEventName.PreToolUse,
          mockInput,
        );
        await vi.runAllTimersAsync();
        expect((await pending).output).toEqual({ decision: 'allow' });
        expect(inference).toHaveBeenCalledTimes(2);
        expect(select).toHaveBeenCalledTimes(1);
      },
    );

    // 【補足】セキュリティスキャン（sec_scan）の親業務情報の下で prompt フックを実行したときの sub_task の決まり方を確認する。
    // 優先順位は SDK ポリシーの subTask ＞ 環境変数 ENV_BUSINESS_SUB_TASK ＞ なし。
    // 親の業務情報・リクエストセット ID はそのまま引き継がれ、親オブジェクト自体には sub_task が書き込まれない（コピーして付与）。
    it.each([
      [undefined, undefined, undefined],
      [undefined, 'env-hook', 'env-hook'],
      ['sdk-hook', 'env-hook', 'sdk-hook'],
    ])(
      'preserves sec_scan prompt hook sub_task: policy=%s env=%s',
      async (policySubTask, envSubTask, expectedSubTask) => {
        mockGenerateJson.mockResolvedValue({ ok: true });
        vi.stubEnv(ENV_BUSINESS_SUB_TASK, envSubTask);
        Object.defineProperty(mockConfig, 'getModelPolicy', {
          configurable: true,
          value: vi.fn().mockResolvedValue({
            labels: { taskId: 'sdk-hook-task', subTask: policySubTask },
          }),
        });
        const parent = {
          id: 'parent-id',
          model_key: 'original-model',
          version: 'test',
          type: 'sec_scan',
        };
        try {
          const result = await businessInfoContext.run(parent, () =>
            requestSetIdContext.run('parent-request-set', () =>
              hookRunner.executeHook(
                promptConfig,
                HookEventName.PreToolUse,
                mockInput,
              ),
            ),
          );
          expect(result.success).toBe(true);
          expect(inference.mock.calls[0][0]).toMatchObject({
            qoder: {
              business: parent,
              identity: {
                sessionId: 'test-session',
                requestSetId: 'parent-request-set',
              },
              taskRouting: { taskId: 'sec_scan', policyTaskId: 'sdk-hook-task' },
            },
          });
          expect(inference.mock.calls[0][0].qoder.business.sub_task).toBe(
            expectedSubTask,
          );
          expect(parent).not.toHaveProperty('sub_task');
        } finally {
          vi.unstubAllEnvs();
        }
      },
    );

    // 【補足】429 / 503 / 通信失敗などのリクエストエラーは、このフック層では再試行しない
    // （下位のプロバイダー層に任せ、二重リトライで待ち時間が膨らむのを避ける）ことを確認する。
    it.each([
      '429 Too Many Requests',
      '503 Service Unavailable',
      'fetch failed',
    ])('does not add retries for request errors (%s)', async (message) => {
      inference.mockRejectedValue(new Error(message));
      const result = await hookRunner.executeHook(
        promptConfig,
        HookEventName.PreToolUse,
        mockInput,
      );
      expect(result.error?.message).toBe(message);
      expect(inference).toHaveBeenCalledTimes(1);
    });

    // 【補足】stopReason の無い（途中で切れた）ストリーム応答は、内容が正しく見えても失敗扱いにすることを確認する。
    it('rejects an incomplete stream', async () => {
      inference.mockResolvedValue({
        completed: Promise.resolve({
          blocks: [{ type: 'text', text: '{"ok":true}' }],
        }),
      });
      const result = await hookRunner.executeHook(
        promptConfig,
        HookEventName.PreToolUse,
        mockInput,
      );
      expect(result.success).toBe(false);
      expect(inference).toHaveBeenCalledTimes(1);
    });

    // 【補足】応答待ちで止まっている最中に呼び出し元が中断した場合、推論へ渡したシグナルも中断され、
    // フックは失敗で決着する（いつまでも待たない）ことを確認する。
    it('propagates caller cancellation to a stalled completion', async () => {

      const controller = new AbortController();
      inference.mockImplementation(async () => {
        controller.abort();
        return { completed: new Promise(() => {}) };
      });
      const result = await hookRunner.executeHook(
        promptConfig,
        HookEventName.PreToolUse,
        mockInput,
        controller.signal,
      );
      expect(result.success).toBe(false);
      expect(inference.mock.calls[0][0].signal.aborted).toBe(true);
      expect(inference).toHaveBeenCalledTimes(1);
    });
  });

  // 【補足】agent フックのテスト群。agent フックはサブエージェント（query() のエージェントループ）を起動し、
  // 限定されたツール（Read / Glob 等）で調べさせた上で、StructuredOutput ツールで {ok, reason} を返させる。
  // 結果の変換: ok:true → allow / success、ok:false → deny / blocking、StructuredOutput 未呼び出し → cancelled。
  // 多くのテストでは query() をモックするが、モデル選択の経路を確かめるテストでは useRealQuery() で本物の query() を使う。
  describe('agent hooks', () => {
    const agentConfig: AgentHookConfig = {
      type: HookType.Agent,
      prompt: 'Evaluate if this tool use is safe',
      tools: ['Read', 'Glob'],
      statusMessage: 'safety-agent',
    };

    // Mock tools returned by the main registry's getAllTools()
    // メインのツールレジストリの getAllTools() が返すツールのモック。
    // 【補足】Agent / Edit は agent フックでは使わせない（禁止リスト・許可リスト外）ツールの例として使う。
    const mockReadTool = { name: 'Read', exposureHints: {} };
    const mockGlobTool = { name: 'Glob', exposureHints: {} };
    const mockAgentTool = { name: 'Agent', exposureHints: {} };
    const mockEditTool = { name: 'Edit', exposureHints: {} };
    const select = vi.fn();
    const selectedModel = {
      ...testProviderModel('gemini-2.0-flash'),
      defaultModelConfig: {
        reasoning: { effort: 'medium' as const },
        context: { contextWindow: 128_000 },
      },
    };
    // 【補足】本物の query() を使うテスト用の偽推論。Anthropic 形式のストリームイベント
    // （message_start → content_block_* → message_delta → message_stop）を async generator で順に返し、
    // 「Checked」というテキストだけの応答を模す。
    const inference = vi.fn(async (request: ModelStreamRequest) =>
      createModelStreamResponse(
        (async function* () {
          yield {
            type: 'message_start',
            message: {
              id: 'hook-message',
              role: 'assistant',
              model: request.resolution.model.key,
            },
          } as const;
          yield {
            type: 'content_block_start',
            index: 0,
            contentBlock: { type: 'text', text: '' },
          } as const;
          yield {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: 'Checked' },
          } as const;
          yield { type: 'content_block_stop', index: 0 } as const;
          yield {
            type: 'message_delta',
            delta: { stopReason: 'end_turn' },
          } as const;
          yield { type: 'message_stop' } as const;
        })(),
      ),
    );

    /**
     * Helper: create an async generator that yields events then returns.
     * Simulates query() behavior.
     *
     * 日本語
     * ヘルパー: イベントを順に yield してから終わる async generator を作る。query() の振る舞いを模す。
     * 【補足】'assistant' / 'tool_result' は本物に近いメッセージオブジェクトに変換し、それ以外はそのまま yield する。
     */
    function createMockRunLoop(events: Array<{ type: string }>) {
      return async function* () {
        for (const event of events) {
          if (event.type === 'assistant') {
            yield createAssistantMessage({
              messageId: 'hook-assistant',

              blocks: [],

              model: 'test-model',
              stopReason: 'end_turn',

              usage: ((value) => ({
                inputTokens: value.input_tokens,
                outputTokens: value.output_tokens,
                cacheReadInputTokens: value.cache_read_input_tokens,
                cacheCreationInputTokens: value.cache_creation_input_tokens,
              }))(cloneUsage()),
            });
            continue;
          }
          if (event.type === 'tool_result') {
            yield createToolResultMessage(
              [
                {
                  type: 'tool_result',
                  tool_use_id: 'hook-tool',
                  content: 'ok',
                  is_error: false,
                },
              ],
              'hook-assistant',
            );
            continue;
          }
          yield event;
        }
      };
    }

    /**
     * Helper to set up the mockRunLoop so that during iteration,
     * the StructuredOutputResultHolder's result is set (simulating
     * the StructuredOutput tool being called by the agent).
     *
     * 日本語
     * mockRunLoop を設定するヘルパー。反復処理の間に StructuredOutputResultHolder の result が設定される
     * （エージェントが StructuredOutput ツールを呼んだ状態を模す）ようにする。
     */
    function setupMockRunLoopWithResult(
      events: Array<{ type: string }>,
      result: { ok: boolean; reason?: string } | null,
    ) {
      mockRunLoop.mockImplementation(() => {
        // Set the result on the holder before first yield — simulates
        // StructuredOutput tool execution during the query() loop.
        // The resultHolder is checked after each yield in executeAgentHook.
        //
        // 日本語
        // 最初の yield の前に holder へ結果を設定する — query() ループ中に StructuredOutput ツールが実行されたことを模す。
        // executeAgentHook は yield のたびに resultHolder を確認する。
        if (result) {
          mockResultHolder.result = result;
        }
        return createMockRunLoop(events)();
      });
    }

    beforeEach(() => {
      mockRunLoop.mockReset();
      mockResultHolder.result = null;
      const models = [
        selectedModel,
        ...['cmcc/qwen3.5-plus', 'sdk-model', 'gemini-2.0-flash-lite'].map(
          (key) => ({
            ...selectedModel,
            key,
          }),
        ),
      ];
      select.mockImplementation(
        async (
          input: ModelSelectContext & { overrideSelection?: ModelSelection },
        ) => ({
          model:
            models.find(
              ({ key }) => key === input.overrideSelection?.model.key,
            ) ?? selectedModel,
          config: {
            reasoning: { effort: 'medium' },
            context: { contextWindow: 128_000 },
          },
        }),
      );
      const manager = {
        select,
        inference,
        listModels: async () => models,
        getModel: async (key: string) =>
          models.find((model) => model.key === key),
      };
      const sessionManager = withSessionSelection(manager, mockConfig);
      Object.assign(mockConfig, {
        hasModelProviderManager: () => true,
        getModelProviderManager: () => sessionManager,
      });

      // StructuredOutputResultHolder mock → returns our shared mockResultHolder
      // StructuredOutputResultHolder のモック → 共有の mockResultHolder を返す。
      MockStructuredOutputResultHolder.mockImplementation(
        () => mockResultHolder,
      );

      // StructuredOutputDeclarativeTool mock → returns a stub
      // StructuredOutputDeclarativeTool のモック → 名前だけのスタブを返す。
      MockStructuredOutputDeclarativeTool.mockImplementation(() => ({
        name: 'StructuredOutput',
      }));

      // ToolRegistry constructor mock → returns object with registerTool/getAllTools
      // ToolRegistry コンストラクターのモック → registerTool / getAllTools を持つオブジェクトを返す。
      // 【補足】agent フック用のスコープ付きレジストリにどのツールが登録されたかを mockScopedRegisterTool で調べる。
      mockScopedRegisterTool.mockReset();
      MockToolRegistryCtor.mockImplementation(() => ({
        registerTool: mockScopedRegisterTool,
        getAllTools: vi.fn().mockReturnValue([]),
        getFunctionDeclarations: vi.fn().mockReturnValue([]),
        getModelFunctionDeclarations: vi.fn().mockReturnValue([]),
      }));

      // createHookAgentLoopContext mock → returns a minimal context
      // createHookAgentLoopContext のモック → 最小限のコンテキストを返す。
      mockCreateHookAgentLoopContext.mockReturnValue({
        config: mockConfig,
        promptId: 'test-prompt',
        toolRegistry: {
          getAllTools: vi.fn().mockReturnValue([]),
          getFunctionDeclarations: vi.fn().mockReturnValue([]),
        },
        promptRegistry: {},
        resourceRegistry: {},
        modelClient: {},
      });

      // Main registry mock needs getAllTools() for createScopedToolRegistry
      // createScopedToolRegistry がツールを絞り込むため、メインレジストリのモックには getAllTools() が必要。
      vi.mocked(mockConfig.getToolRegistry).mockReturnValue({
        getAllTools: vi
          .fn()
          .mockReturnValue([
            mockReadTool,
            mockGlobTool,
            mockAgentTool,
            mockEditTool,
          ]),
        getFunctionDeclarations: vi.fn().mockReturnValue([]),
        getTool: vi.fn(),
      } as never);
    });

    it('should execute agent hook with ok=true → outcome:success, decision:allow', async () => {
      setupMockRunLoopWithResult([{ type: 'assistant' }], { ok: true });

      hookRunner = new HookRunner(mockConfig);

      const result = await hookRunner.executeHook(
        agentConfig,
        HookEventName.PreToolUse,
        mockInput,
      );

      expect(result.success).toBe(true);
      expect(result.outcome).toBe('success');
      expect(result.output).toEqual({ decision: 'allow' });
      expect(result.outputFormat).toBe('json');
    });

    // 【補足】モデル指定のない agent フックでは、HookRunner 側でモデル選択（select）を先回りせず、
    // 用途 'hook_prompt' だけを query() に渡して選択を任せることを確認する（架空の親選択情報なども付けない）。
    it('leaves default model selection to query without a synthetic parent', async () => {
      setupMockRunLoopWithResult([{ type: 'assistant' }], { ok: true });
      const result = await hookRunner.executeHook(
        agentConfig,
        HookEventName.PreToolUse,
        mockInput,
      );
      expect(result.success).toBe(true);
      expect(select).not.toHaveBeenCalled();
      const options = mockRunLoop.mock.calls[0][0] as QueryParams;
      expect(options.modelPurpose).toBe('hook_prompt');
      expect(options).not.toHaveProperty('modelOverride');
      expect(options).not.toHaveProperty('parentSelection');
      expect(options).not.toHaveProperty('modelResolution');
    });

    // 【補足】query() のモックを本物の実装に差し替えるヘルパー。モデル選択は CustomModelSelector（本物）で行い、
    // 推論は上の偽 inference に流れるので、ネットワークなしで「選択 → ポリシー → 推論」の流れを結合的に確認できる。
    async function useRealQuery() {
      const { query } = await vi.importActual<
        typeof import('../core/agent-loop.js')
      >('../core/agent-loop.js');
      mockRunLoop.mockImplementation(query);
      const manager = mockConfig.getModelProviderManager();
      const selector = new CustomModelSelector(
        new CustomProviderConfig({
          providerId: selectedModel.source,
          baseUrl: 'https://unused.invalid',
          protocol: OPENAI_CHAT_COMPLETIONS,
          models: await manager.listModels(),
        }),
        { getModelConfig: () => undefined, setModelConfig: () => true },
      );
      select.mockImplementation(
        (input: ModelSelectContext & { overrideSelection?: ModelSelection }) =>
          selector.select({ ...input, mainModel: selectedModel }),
      );
    }

    // 【補足】フック設定でのモデル明示（explicit）× SDK ポリシーによる上書き（sdkOverride）の 4 通りで、
    // 1. モデル選択は query() の中だけで行われる（SDK 上書きがあると上書き分でもう 1 回、計 2 回）
    // 2. SDK ポリシーは用途 'hook_prompt' で 1 回だけ呼ばれる
    // 3. 実際に推論に使われるモデルと推論強度が、SDK 上書き ＞ 明示指定 ＞ 既定 の優先順位になる
    // ことを確認する。
    it.each([
      { explicit: false, sdkOverride: false },
      { explicit: true, sdkOverride: false },
      { explicit: false, sdkOverride: true },
      { explicit: true, sdkOverride: true },
    ])(
      'selects only in query (explicit=$explicit, SDK override=$sdkOverride)',
      async ({ explicit, sdkOverride }) => {
        await useRealQuery();
        const policy = vi.fn(async () =>
          sdkOverride
            ? {
                model: 'sdk-model',
                parameters: { reasoningEffort: 'low' as const },
              }
            : undefined,
        );
        Object.assign(mockConfig, { getModelPolicy: policy });
        const result = await hookRunner.executeHook(
          {
            ...agentConfig,
            ...(explicit ? { model: 'gemini-2.0-flash-lite' } : {}),
          },
          HookEventName.PreToolUse,
          mockInput,
        );
        expect(result.success).toBe(true);
        expect(select).toHaveBeenCalledTimes(sdkOverride ? 2 : 1);
        expect(select.mock.calls[0][0]).toMatchObject({
          purpose: 'hook_prompt',
        });
        expect(select.mock.calls[0][0].parentSelection).toBeUndefined();
        expect(select.mock.calls[0][0].overrideSelection).toEqual(
          explicit
            ? {
                model: expect.objectContaining({
                  key: 'gemini-2.0-flash-lite',
                }),
                config: {},
              }
            : undefined,
        );
        expect(policy).toHaveBeenCalledOnce();
        expect(policy.mock.calls[0]?.slice(0, 1)).toEqual(['hook_prompt']);
        expect(inference).toHaveBeenCalledOnce();
        expect(inference.mock.calls[0][0].resolution).toMatchObject({
          model: {
            key: sdkOverride
              ? 'sdk-model'
              : explicit
                ? 'gemini-2.0-flash-lite'
                : selectedModel.key,
          },
          config: { reasoning: { effort: sdkOverride ? 'low' : 'medium' } },
        });
        if (sdkOverride) {
          expect(select.mock.calls[1][0].overrideSelection.config).toEqual({
            reasoning: { effort: 'low' },
          });
        }
      },
    );

    // 【補足】明示したモデルが最初の getModel() で見つからなくても、query() 既存の SDK 経由の回復処理で
    // 再取得でき、そのモデルで推論されることを確認する。
    it('recovers a missing explicit model through the existing query SDK path', async () => {
      await useRealQuery();
      const getModel = vi.spyOn(
        mockConfig.getModelProviderManager(),
        'getModel',
      );
      getModel.mockResolvedValueOnce(undefined);
      const policy = vi.fn(async () => undefined);
      Object.assign(mockConfig, { getModelPolicy: policy });
      const result = await hookRunner.executeHook(
        { ...agentConfig, model: 'gemini-2.0-flash-lite' },
        HookEventName.PreToolUse,
        mockInput,
      );
      expect(result.success).toBe(true);
      expect(policy).toHaveBeenCalledOnce();
      expect(getModel.mock.calls.map(([key]) => key)).toEqual([
        'gemini-2.0-flash-lite',
        'gemini-2.0-flash-lite',
      ]);
      expect(select).toHaveBeenCalledOnce();
      expect(inference.mock.calls[0][0].resolution.model.key).toBe(
        'gemini-2.0-flash-lite',
      );
    });

    // 【補足】回復できない未知のモデルは ModelNotFoundError の「致命的でないエラー」となり、推論は行われない。
    it('keeps an unknown explicit model as an error when SDK cannot recover it', async () => {
      await useRealQuery();
      const policy = vi.fn(async () => undefined);
      Object.assign(mockConfig, { getModelPolicy: policy });
      const result = await hookRunner.executeHook(
        { ...agentConfig, model: 'unknown-model' },
        HookEventName.PreToolUse,
        mockInput,
      );
      expect(policy).toHaveBeenCalledOnce();
      expect(result).toMatchObject({
        success: false,
        outcome: 'non_blocking_error',
      });
      expect(result.error).toBeInstanceOf(ModelNotFoundError);
      expect(inference).not.toHaveBeenCalled();
    });

    // 【補足】無効化された（403）モデルは回復処理の対象外で、SDK ポリシーも呼ばずにエラーにすることを確認する。
    it('does not use SDK recovery for a disabled model', async () => {
      await useRealQuery();
      const error = new ModelNotFoundError('Model disabled', 403);
      select.mockRejectedValue(error);
      const policy = vi.fn();
      Object.assign(mockConfig, { getModelPolicy: policy });
      const result = await hookRunner.executeHook(
        agentConfig,
        HookEventName.PreToolUse,
        mockInput,
      );
      expect(result).toMatchObject({
        success: false,
        outcome: 'non_blocking_error',
        error,
      });
      expect(policy).not.toHaveBeenCalled();
      expect(inference).not.toHaveBeenCalled();
    });

    // 【補足】SDK ポリシーの取得自体が失敗した場合は、推論を送らずにエラーとする（不明なポリシーで勝手に進めない）。
    it('does not send inference when the SDK policy fails', async () => {
      await useRealQuery();
      const error = new Error('SDK policy failed');
      const policy = vi.fn().mockRejectedValue(error);
      Object.assign(mockConfig, { getModelPolicy: policy });
      const result = await hookRunner.executeHook(
        agentConfig,
        HookEventName.PreToolUse,
        mockInput,
      );
      expect(result).toMatchObject({
        success: false,
        outcome: 'non_blocking_error',
        error,
      });
      expect(select).toHaveBeenCalledOnce();
      expect(policy).toHaveBeenCalledOnce();
      expect(inference).not.toHaveBeenCalled();
    });

    // 【補足】query() 内でのプロバイダー選択失敗時に、別モデルへ勝手にフォールバックせずそのエラーを返すことを確認する。
    it('does not fall back when Provider selection fails inside query', async () => {
      await useRealQuery();
      const error = new Error('Hook model selection failed');
      select.mockRejectedValue(error);
      const result = await hookRunner.executeHook(
        agentConfig,
        HookEventName.PreToolUse,
        mockInput,
      );
      expect(select).toHaveBeenCalledOnce();
      expect(result.success).toBe(false);
      expect(result.error).toBe(error);
    });

    // 【補足】モデル選択が止まったまま呼び出し元が中断した場合、outcome: 'cancelled'・decision: 'defer'
    // （判断を保留し、他の判定に委ねる）で決着することを確認する。
    it('cancels a stalled selection inside query', async () => {
      await useRealQuery();
      const controller = new AbortController();
      select.mockImplementation(() => {
        controller.abort();
        return new Promise(() => {});
      });
      const result = await hookRunner.executeHook(
        agentConfig,
        HookEventName.PreToolUse,
        mockInput,
        controller.signal,
      );
      expect(select).toHaveBeenCalledOnce();
      expect(result).toMatchObject({
        success: true,
        outcome: 'cancelled',
        output: { decision: 'defer' },
      });
    });

    // 【補足】同様に、モデル選択が止まったままでもフックのタイムアウトが効いて cancelled / defer で決着することを確認する。
    it('applies the Hook timeout to a stalled Provider selection inside query', async () => {

      await useRealQuery();
      select.mockReturnValue(new Promise(() => {}));
      const result = await hookRunner.executeHook(
        { ...agentConfig, timeout: 0.05 },
        HookEventName.PreToolUse,
        mockInput,
      );
      expect(select).toHaveBeenCalledOnce();
      expect(result).toMatchObject({
        success: true,
        outcome: 'cancelled',
        output: { decision: 'defer' },
      });
    });

    // 【補足】agent フックのサブエージェントは、フックを起動したメイン処理の文脈を引き継ぐことを確認する:
    // リクエストセット ID・業務情報（parentBusinessInfo）・customContext・セッション ID を query() に渡し、
    // isSubagent: true / agentType: 'hook-agent' として実行する。
    // 親の業務情報は Object.freeze 済みで、フック側が書き換えたり終了処理（ライフサイクル）を持ったりしないことも確認する。
    // ～Context.run() を入れ子にして、非同期処理全体に文脈の値を見せている。
    it('inherits the triggering business and does not own its lifecycle', async () => {
      setupMockRunLoopWithResult([{ type: 'assistant' }], { ok: true });
      hookRunner = new HookRunner(mockConfig);
      const parent = Object.freeze({
        id: 'main-business',
        model_key: 'ultimate',
        version: '1.0.0',
        stage: 'processing',
      });
      await requestSetIdContext.run('main-task', () =>
        businessInfoContext.run(parent, () =>
          customContextContext.run({ tenant: 'hook-turn' }, () =>
            hookRunner.executeHook(
              agentConfig,
              HookEventName.PreToolUse,
              mockInput,
            ),
          ),
        ),
      );
      expect(mockRunLoop).toHaveBeenCalledWith(
        expect.objectContaining({
          isSubagent: true,
          agentType: 'hook-agent',
          parentRequestSetId: 'main-task',
          parentBusinessInfo: parent,
          customContext: { tenant: 'hook-turn' },
          sessionId: mockInput.session_id,
        }),
      );
      expect(parent).toEqual({
        id: 'main-business',
        model_key: 'ultimate',
        version: '1.0.0',
        stage: 'processing',
      });
    });

    // 【補足】SDK のモデルポリシーは query() に渡す config 経由で参照されるだけで、HookRunner 自身は呼ばないことを確認する。
    it('routes agent-hook model requests through the SDK hook policy', async () => {
      setupMockRunLoopWithResult([{ type: 'assistant' }], { ok: true });
      const getModelPolicy = vi.fn().mockResolvedValue({
        model: 'cmcc/qwen3.5-plus',
      });
      Object.defineProperty(mockConfig, 'getModelPolicy', {
        configurable: true,
        value: getModelPolicy,
      });

      hookRunner = new HookRunner(mockConfig);
      await hookRunner.executeHook(
        agentConfig,
        HookEventName.PreToolUse,
        mockInput,
      );

      const queryOptions = mockRunLoop.mock.calls[0]?.[0] as QueryParams;
      expect(queryOptions.modelPurpose).toBe('hook_prompt');

      expect(queryOptions.config).toBe(mockConfig);
      expect(queryOptions).not.toHaveProperty('parentSelection');
      expect(select).not.toHaveBeenCalled();
      // agent hook 把 SDK 策略留给 query，不在 hook 内重复调用。
      // （中国語コメントの訳）agent フックは SDK のポリシー適用を query() に任せ、フック内で重複して呼び出さない。
      expect(queryOptions.config?.getModelPolicy).toBe(getModelPolicy);
      expect(getModelPolicy).not.toHaveBeenCalled();
    });

    // 【補足】SDK ポリシーがモデルを上書きする場合でも、HookRunner が選択済みの既定値（parentSelection / modelOverride）を
    // query() へ持ち込まないことを確認する（古い選択結果が上書きモデルに混ざるのを防ぐ）。
    it.each([{ model: 'sdk-model' }])(
      'does not carry selected defaults into SDK override $model',
      async (policy) => {
        setupMockRunLoopWithResult([{ type: 'assistant' }], { ok: true });
        Object.defineProperty(mockConfig, 'getModelPolicy', {
          configurable: true,
          value: vi.fn().mockResolvedValue(policy),
        });

        await hookRunner.executeHook(
          agentConfig,
          HookEventName.PreToolUse,
          mockInput,
        );
        const options = mockRunLoop.mock.calls[0][0] as QueryParams;
        expect(options).not.toHaveProperty('parentSelection');
        expect(options).not.toHaveProperty('modelOverride');
        expect(options.config).toBe(mockConfig);
      },
    );

    it('should execute agent hook with ok=false → outcome:blocking, decision:deny', async () => {
      setupMockRunLoopWithResult([{ type: 'assistant' }], {
        ok: false,
        reason: 'File is sensitive',
      });

      hookRunner = new HookRunner(mockConfig);

      const result = await hookRunner.executeHook(
        agentConfig,
        HookEventName.PreToolUse,
        mockInput,
      );

      expect(result.success).toBe(true);
      expect(result.outcome).toBe('blocking');
      expect(result.output).toEqual({
        decision: 'deny',
        reason: 'File is sensitive',
      });
      expect(result.outputFormat).toBe('json');
    });

    it('should return outcome:cancelled when no StructuredOutput is called', async () => {
      // Agent completes without StructuredOutput being called
      // エージェントが StructuredOutput を呼ばずに終了する。
      // 【補足】判定結果が得られないので、outcome: 'cancelled'・decision: 'defer'（判断保留）になる。
      setupMockRunLoopWithResult(
        [{ type: 'assistant' }, { type: 'tool_result' }, { type: 'assistant' }],
        null,
      );

      hookRunner = new HookRunner(mockConfig);

      const result = await hookRunner.executeHook(
        agentConfig,
        HookEventName.PreToolUse,
        mockInput,
      );

      expect(result.success).toBe(true);
      expect(result.outcome).toBe('cancelled');
      expect(result.output).toEqual({ decision: 'defer' });
    });

    // 【補足】メインのツールレジストリが取得できない場合は、エージェントを起動せず致命的でないエラーで終わる。
    it('should return outcome:non_blocking_error when ToolRegistry is unavailable', async () => {
      vi.mocked(mockConfig.getToolRegistry).mockReturnValue(null as never);

      hookRunner = new HookRunner(mockConfig);

      const result = await hookRunner.executeHook(
        agentConfig,
        HookEventName.PreToolUse,
        mockInput,
      );

      expect(result.success).toBe(false);
      expect(result.outcome).toBe('non_blocking_error');
      expect(result.error?.message).toBe(
        'ToolRegistry not available for agent hook execution',
      );
    });

    // 【補足】query() が例外を投げた場合、同時に中断されていても（abort=true）「キャンセル」に書き換えず、
    // 元のエラーを non_blocking_error として保持し、警告ログに出すことを確認する（本当の原因を隠さない）。
    it.each([false, true])('keeps query errors (%s)', async (abort) => {
      const controller = new AbortController();
      mockRunLoop.mockImplementation(
        // eslint-disable-next-line require-yield
        async function* () {
          if (abort) controller.abort();
          throw new Error('Agent runtime crashed');
        },
      );

      hookRunner = new HookRunner(mockConfig);

      const result = await hookRunner.executeHook(
        agentConfig,
        HookEventName.PreToolUse,
        mockInput,
        controller.signal,
      );

      expect(result.success).toBe(false);
      expect(result.outcome).toBe('non_blocking_error');
      expect(result.error?.message).toBe('Agent runtime crashed');
      expect(mockRunLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          'Agent hook "safety-agent" for PreToolUse failed',
        ),
      );
    });

    // 【補足】プロンプト中の $ARGUMENTS はフック入力の JSON に置き換えられる。
    it('should support $ARGUMENTS placeholder in prompt', async () => {
      const configWithArgs: AgentHookConfig = {
        type: HookType.Agent,
        prompt: 'Check the following: $ARGUMENTS',
      };

      setupMockRunLoopWithResult([{ type: 'assistant' }], { ok: true });

      hookRunner = new HookRunner(mockConfig);

      await hookRunner.executeHook(
        configWithArgs,
        HookEventName.PreToolUse,
        mockInput,
      );

      // Verify query() was called with processed prompt containing the JSON input
      // query() が、入力 JSON を埋め込んだ加工済みプロンプトで呼ばれたことを確認する。
      const runLoopCall = mockRunLoop.mock.calls[0][0];
      expect(runLoopCall.prompt).toContain('Check the following:');
      expect(runLoopCall.prompt).toContain('test-session');
      expect(runLoopCall.prompt).not.toContain('$ARGUMENTS');
    });

    // 【補足】$ARGUMENTS が無い場合は、プロンプトの末尾にイベント名と入力データが自動で追記される。
    it('should append hook event data when no $ARGUMENTS in prompt', async () => {
      const configNoArgs: AgentHookConfig = {
        type: HookType.Agent,
        prompt: 'Evaluate this tool use',
      };

      setupMockRunLoopWithResult([{ type: 'assistant' }], { ok: true });

      hookRunner = new HookRunner(mockConfig);

      await hookRunner.executeHook(
        configNoArgs,
        HookEventName.PreToolUse,
        mockInput,
      );

      const runLoopCall = mockRunLoop.mock.calls[0][0];
      expect(runLoopCall.prompt).toContain('Evaluate this tool use');
      expect(runLoopCall.prompt).toContain('Hook event: PreToolUse');
      expect(runLoopCall.prompt).toContain('Hook event data:');
    });

    // 【補足】tools を指定した場合（許可リスト）、スコープ付きレジストリにはそのツールと StructuredOutput だけが登録される。
    // 判定用エージェントに編集系ツールなどを使わせないための制限。
    it('should filter tools via scoped ToolRegistry with allowlist', async () => {
      setupMockRunLoopWithResult([{ type: 'assistant' }], { ok: true });

      hookRunner = new HookRunner(mockConfig);

      await hookRunner.executeHook(
        agentConfig, // has tools: ['Read', 'Glob'] （tools に Read と Glob を持つ）
        HookEventName.PreToolUse,
        mockInput,
      );

      // ToolRegistry constructor was called (for the scoped registry)
      // （スコープ付きレジストリ用に）ToolRegistry のコンストラクターが呼ばれた。
      expect(MockToolRegistryCtor).toHaveBeenCalledWith(mockConfig);

      // Only allowed tools + StructuredOutput should be registered
      // 許可されたツールと StructuredOutput だけが登録されるはず。
      const registeredTools = mockScopedRegisterTool.mock.calls.map(
        (call: unknown[]) => (call[0] as { name: string }).name,
      );
      expect(registeredTools).toContain('Read');
      expect(registeredTools).toContain('Glob');
      expect(registeredTools).not.toContain('Agent');
      expect(registeredTools).not.toContain('Edit');
      // StructuredOutput is registered via DeclarativeTool
      // StructuredOutput は DeclarativeTool として登録される。
      expect(MockStructuredOutputDeclarativeTool).toHaveBeenCalled();
    });

    // 【補足】tools 未指定なら、禁止リスト（Agent など。サブエージェントの再帰起動を防ぐ）以外の全ツールが登録される。
    it('should use denylist filtering when no tools specified', async () => {
      const configNoTools: AgentHookConfig = {
        type: HookType.Agent,
        prompt: 'Check this',
      };

      setupMockRunLoopWithResult([{ type: 'assistant' }], { ok: true });

      hookRunner = new HookRunner(mockConfig);

      await hookRunner.executeHook(
        configNoTools,
        HookEventName.PreToolUse,
        mockInput,
      );

      // Without explicit tools, all tools except disallowed ones are registered
      // tools の明示がなければ、禁止されたもの以外の全ツールが登録される。
      const registeredTools = mockScopedRegisterTool.mock.calls.map(
        (call: unknown[]) => (call[0] as { name: string }).name,
      );
      expect(registeredTools).toContain('Read');
      expect(registeredTools).toContain('Glob');
      expect(registeredTools).toContain('Edit');
      // 'Agent' is in the disallow list
      // 'Agent' は禁止リストに入っている。
      expect(registeredTools).not.toContain('Agent');
    });

    // 【補足】query() に渡すツールレジストリが getSchema()（ツール定義のスキーマ取得）を持つことを確認する。
    it('should give the hook agent a schema registry', async () => {
      setupMockRunLoopWithResult([{ type: 'assistant' }], { ok: true });

      hookRunner = new HookRunner(mockConfig);

      await hookRunner.executeHook(
        agentConfig,
        HookEventName.PreToolUse,
        mockInput,
      );

      const runLoopCall = mockRunLoop.mock.calls[0][0];
      expect(runLoopCall.toolRegistry).toBeDefined();
      expect(typeof runLoopCall.toolRegistry.getSchema).toBe('function');
    });

    // 【補足】maxTurns はサブエージェントの最大ターン数（暴走防止の上限）。設定値があればそれ、無ければ既定 50 を使う（次のテスト）。
    it('should use custom maxTurns from config', async () => {
      const configWithTurns: AgentHookConfig = {
        type: HookType.Agent,
        prompt: 'Evaluate',
        maxTurns: 5,
      };

      setupMockRunLoopWithResult([{ type: 'assistant' }], { ok: true });

      hookRunner = new HookRunner(mockConfig);

      await hookRunner.executeHook(
        configWithTurns,
        HookEventName.PreToolUse,
        mockInput,
      );

      const runLoopCall = mockRunLoop.mock.calls[0][0];
      expect(runLoopCall.maxTurns).toBe(5);
    });

    it('should use default maxTurns=50 when not specified', async () => {
      const configNoTurns: AgentHookConfig = {
        type: HookType.Agent,
        prompt: 'Evaluate',
      };

      setupMockRunLoopWithResult([{ type: 'assistant' }], { ok: true });

      hookRunner = new HookRunner(mockConfig);

      await hookRunner.executeHook(
        configNoTurns,
        HookEventName.PreToolUse,
        mockInput,
      );

      const runLoopCall = mockRunLoop.mock.calls[0][0];
      expect(runLoopCall.maxTurns).toBe(50);
    });

    // 【補足】フック設定の model は querySelection として query() に渡され、実際の選択は query() 側で行われる。
    // HookRunner 自身は select() を呼ばず、推論強度やコンテキスト長も決めない（query() の選択結果に任せる）。
    it('should use model override from hook config', async () => {
      const configWithModel: AgentHookConfig = {
        type: HookType.Agent,
        prompt: 'Evaluate',
        model: 'gemini-2.0-flash-lite',
      };

      setupMockRunLoopWithResult([{ type: 'assistant' }], { ok: true });

      hookRunner = new HookRunner(mockConfig);

      await hookRunner.executeHook(
        configWithModel,
        HookEventName.PreToolUse,
        mockInput,
      );

      const runLoopCall = mockRunLoop.mock.calls[0][0];
      expect(runLoopCall).not.toHaveProperty('model');
      expect(runLoopCall.modelPurpose).toBe('hook_prompt');
      expect(runLoopCall).not.toHaveProperty('parentSelection');
      expect(runLoopCall.querySelection).toEqual({
        key: 'gemini-2.0-flash-lite',
      });
      expect(select).not.toHaveBeenCalled();
      expect(runLoopCall.reasoningEffort).toBeUndefined();
      expect(runLoopCall.contextWindow).toBeUndefined();
      expect(runLoopCall.modelResolution).toBeUndefined();
    });

    // 【補足】ok:false で reason が無い場合は、既定の拒否理由「Agent hook condition was not met」が補われる。
    it('should provide default reason when ok=false without reason', async () => {

      setupMockRunLoopWithResult([{ type: 'assistant' }], { ok: false });

      hookRunner = new HookRunner(mockConfig);

      const result = await hookRunner.executeHook(
        agentConfig,
        HookEventName.PreToolUse,
        mockInput,
      );

      expect(result.outcome).toBe('blocking');
      expect(result.output).toEqual({
        decision: 'deny',
        reason: 'Agent hook condition was not met',
      });
    });
  });
});
