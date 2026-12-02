/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Config（packages/core/src/config/config.ts）の「セーフモード（safe mode）」の単体テスト。
// セーフモードは、ローカル環境に置かれた設定（フック、settings.json / .mcp.json の MCP サーバー、
// QWEN.md 等のコンテキストファイル、自動メモリ、Web 検索など）を読み込まず・実行せずに起動するモードで、
// 怪しいリポジトリを安全に開く用途や、設定が原因の不具合の切り分けに使う【推測】。
// 有効化は safeMode パラメータ（CLI の --safe-mode / --no-safe-mode）または環境変数 QWEN_CODE_SAFE_MODE。
// 呼び出し元が明示的に渡した「上位（top-tier）」の MCP サーバー（ACP の session/new や --mcp-config）はセーフモードでも残す。
// 後半ではベアモード（bare mode）の同種の回帰も検証する。
// Config.initialize() を実際に走らせるため、ファイルシステム・ツールレジストリ・フック・拡張・スキル・LLM クライアント・
// テレメトリなど周辺モジュールを vi.mock で軽量なスタブに差し替えている。

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Mock } from 'vitest';
import type { ConfigParameters } from './config.js';
import { Config } from './config.js';
import * as fs from 'node:fs';
import { recordStartupEvent } from '../utils/startupEventSink.js';
import { ToolNames } from '../tools/tool-names.js';
import { AuthType } from '../core/contentGenerator.js';

// 【補足】node:fs をモックし、存在確認は常に true、ディレクトリは空、書き込み系は何もしない関数にする。
// `default: actual` は `import fs from 'node:fs'`（デフォルトインポート）で読む側にも本物を返すための指定。
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    default: actual,
    existsSync: vi.fn().mockReturnValue(true),
    readdirSync: vi.fn().mockReturnValue([]),
    statSync: vi.fn().mockReturnValue({
      isDirectory: vi.fn().mockReturnValue(true),
    }),
    realpathSync: vi.fn((p) => p),
    mkdirSync: vi.fn(),
    writeFileSync: vi.fn(),
    renameSync: vi.fn(),
    copyFileSync: vi.fn(),
    unlinkSync: vi.fn(),
    readFileSync: vi.fn(),
  };
});

// 【補足】ToolRegistry の偽クラス。registerFactory の呼び出し履歴で「どのツールが登録されたか」を確認でき、
// getMcpClientManager() はインスタンスごとの __mcpManagerMock を返す。その discoverAllMcpToolsIncremental が
// 呼ばれたかどうかで「MCP サーバーの探索（接続）を開始したか」を判定する（後半の describe で使用）。
// `function (this: {...})` は this の型を明示する TypeScript の書き方（アロー関数では this を束縛できないため通常の function を使う）。
vi.mock('../tools/tool-registry', () => {
  const ToolRegistryMock = vi.fn();
  ToolRegistryMock.prototype.registerTool = vi.fn();
  ToolRegistryMock.prototype.registerFactory = vi.fn();
  ToolRegistryMock.prototype.unregisterTool = vi.fn();
  ToolRegistryMock.prototype.ensureTool = vi.fn();
  ToolRegistryMock.prototype.warmAll = vi.fn();
  ToolRegistryMock.prototype.discoverAllTools = vi.fn();
  ToolRegistryMock.prototype.getAllTools = vi.fn(() => []);
  ToolRegistryMock.prototype.getAllToolNames = vi.fn(() => []);
  ToolRegistryMock.prototype.getTool = vi.fn();
  ToolRegistryMock.prototype.getFunctionDeclarations = vi.fn(() => []);
  ToolRegistryMock.mockImplementation(function (this: {
    __mcpManagerMock: {
      setOnBudgetEvent: Mock;
      discoverAllMcpToolsIncremental: Mock;
    };
  }) {
    this.__mcpManagerMock = {
      setOnBudgetEvent: vi.fn(),
      discoverAllMcpToolsIncremental: vi.fn().mockResolvedValue(undefined),
    };
    return this;
  });
  ToolRegistryMock.prototype.getMcpClientManager = function (this: {
    __mcpManagerMock: { setOnBudgetEvent: Mock };
  }) {
    return this.__mcpManagerMock;
  };
  return { ToolRegistry: ToolRegistryMock };
});

// 【補足】以下はメモリ探索、フック、拡張、スキル、LLM 生成器、テレメトリ、ripgrep 確認などを
// 何もしない（または固定値を返す）スタブにして、initialize() を外部依存なしで完走させるためのモック群。
// recordStartupEvent（起動フェーズの計測イベント）はモックの呼び出し履歴を最後のテストで検証する。
vi.mock('../memory/memoryDiscovery.js', () => ({
  loadServerHierarchicalMemory: vi.fn().mockResolvedValue({
    memoryContent: '',
    fileCount: 0,
    contextFilePaths: [],
    ruleCount: 0,
    conditionalRules: [],
    projectRoot: '/tmp',
  }),
}));

vi.mock('../memory/store.js', () => ({
  readAutoMemoryIndex: vi.fn().mockResolvedValue(null),
  readUserAutoMemoryIndex: vi.fn().mockResolvedValue(null),
}));

vi.mock('../hooks/index.js', () => {
  const HookSystemMock = vi.fn();
  HookSystemMock.prototype.initialize = vi.fn().mockResolvedValue(undefined);
  HookSystemMock.prototype.hasHooksForEvent = vi.fn().mockReturnValue(false);
  HookSystemMock.prototype.getAllHooks = vi.fn().mockReturnValue([]);
  return {
    HookSystem: HookSystemMock,
    createHookOutput: vi.fn(),
    createInstructionsLoadedCallback: () => async () => {},
  };
});

vi.mock('../extension/extensionManager.js', () => {
  const ExtensionManagerMock = vi.fn();
  ExtensionManagerMock.prototype.setConfig = vi.fn();
  ExtensionManagerMock.prototype.refreshCache = vi
    .fn()
    .mockResolvedValue(undefined);
  ExtensionManagerMock.prototype.getLoadedExtensions = vi.fn(() => []);
  return { ExtensionManager: ExtensionManagerMock };
});

vi.mock('../skills/skill-manager.js', () => {
  const SkillManagerMock = vi.fn();
  SkillManagerMock.prototype.refreshCache = vi
    .fn()
    .mockResolvedValue(undefined);
  SkillManagerMock.prototype.startWatching = vi
    .fn()
    .mockResolvedValue(undefined);
  SkillManagerMock.prototype.stop = vi.fn();
  return { SkillManager: SkillManagerMock };
});

vi.mock('../core/contentGenerator.js', () => ({
  AuthType: { USE_OPENAI: 'openai' },
  Protocol: {
    OPENAI: 'openai',
    QWEN_OAUTH: 'qwen-oauth',
    GEMINI: 'gemini',
    ANTHROPIC: 'anthropic',
  },
  createContentGenerator: vi.fn().mockReturnValue({
    getContentGeneratorConfig: () => ({ model: 'test' }),
  }),
  resolveContentGeneratorConfigWithSources: vi
    .fn()
    .mockImplementation((_config, authType, generationConfig) => ({
      config: {
        ...generationConfig,
        authType,
        model: generationConfig?.model || 'test-model',
        apiKey: 'test-key',
      },
      sources: {},
    })),
}));

vi.mock('../core/client.js', () => {
  const LlmClientMock = vi.fn();
  LlmClientMock.prototype.initialize = vi.fn().mockResolvedValue(undefined);
  return { LlmClient: LlmClientMock };
});

vi.mock('../telemetry/index.js', () => ({
  DEFAULT_TELEMETRY_TARGET: 'local',
  DEFAULT_OTLP_ENDPOINT: 'http://localhost:4317',
  DEFAULT_SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH: 1024 * 1024,
  isTelemetrySdkInitialized: vi.fn().mockReturnValue(false),
  initializeTelemetry: vi.fn(),
  shutdownTelemetry: vi.fn(),
  refreshSessionContext: vi.fn(),
  logStartSession: vi.fn(),
  logRipgrepFallback: vi.fn(),
  StartSessionEvent: vi.fn(),
  QwenLogger: vi.fn().mockImplementation(() => ({
    logStartSessionEvent: vi.fn(),
  })),
}));

vi.mock('../telemetry/loggers.js', () => ({
  logRipgrepFallback: vi.fn(),
}));

vi.mock('../telemetry/types.js', async (importOriginal) => ({
  LoopType: (await importOriginal<typeof import('../telemetry/types.js')>())
    .LoopType,
  RipgrepFallbackEvent: vi.fn(),
  StartSessionEvent: vi.fn(),
}));

vi.mock('../core/toolHookTriggers.js', () => ({
  fireNotificationHook: vi.fn(),
}));

vi.mock('../utils/ripgrepUtils.js', () => ({
  canUseRipgrep: vi.fn().mockResolvedValue(true),
}));

vi.mock('../utils/startupEventSink.js', () => ({
  recordStartupEvent: vi.fn(),
}));

vi.mock('../services/worktreeCleanup.js', () => ({
  cleanupStaleAgentWorktrees: vi.fn().mockResolvedValue(undefined),
}));

const baseParams: ConfigParameters = {
  cwd: '/tmp',
  targetDir: '/tmp',
  debugMode: false,
  usageStatisticsEnabled: false,
  overrideExtensions: [],
  model: 'test-model',
};

describe('Config safe mode', () => {
  const originalEnv = process.env;

  // 【補足】process.env をテストごとにコピーへ差し替え、QWEN_CODE_SAFE_MODE を消してから始める。
  // afterEach で元のオブジェクトに戻すので、テスト内で環境変数を書き換えても他のテストに漏れない。
  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...originalEnv };
    delete process.env['QWEN_CODE_SAFE_MODE'];
    (fs.existsSync as Mock).mockReturnValue(true);
    (fs.readdirSync as Mock).mockReturnValue([]);
    vi.mocked(fs.realpathSync).mockImplementation((p) => p.toString());
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  const safeConfig = (extra: Partial<ConfigParameters> = {}) =>
    new Config({ ...baseParams, safeMode: true, ...extra });

  async function initialized(params: Partial<ConfigParameters>) {
    const config = new Config({ ...baseParams, ...params });
    await config.initialize();
    return config;
  }

  // 【補足】有効化の判定の優先順位: safeMode パラメータが true/false なら最優先（--no-safe-mode で環境変数を打ち消せる）、
  // undefined なら環境変数 QWEN_CODE_SAFE_MODE が 'true' または '1' のときだけ有効。
  describe('isSafeMode()', () => {
    it('returns false by default', () => {
      expect(new Config(baseParams).isSafeMode()).toBe(false);
    });

    it('returns true when safeMode param is true', () => {
      expect(safeConfig().isSafeMode()).toBe(true);
    });

    it('returns true when QWEN_CODE_SAFE_MODE=true', () => {
      process.env['QWEN_CODE_SAFE_MODE'] = 'true';
      expect(new Config(baseParams).isSafeMode()).toBe(true);
    });

    it('returns true when QWEN_CODE_SAFE_MODE=1', () => {
      process.env['QWEN_CODE_SAFE_MODE'] = '1';
      expect(new Config(baseParams).isSafeMode()).toBe(true);
    });

    it('returns false when QWEN_CODE_SAFE_MODE is set to other values', () => {
      process.env['QWEN_CODE_SAFE_MODE'] = 'false';
      expect(new Config(baseParams).isSafeMode()).toBe(false);
    });

    it('explicit false param overrides env var (--no-safe-mode)', () => {
      process.env['QWEN_CODE_SAFE_MODE'] = 'true';
      const config = new Config({ ...baseParams, safeMode: false });
      expect(config.isSafeMode()).toBe(false);
    });

    it('undefined param falls through to env var', () => {
      process.env['QWEN_CODE_SAFE_MODE'] = 'true';
      const config = new Config({ ...baseParams, safeMode: undefined });
      expect(config.isSafeMode()).toBe(true);
    });
  });

  // 【補足】セーフモードで無効化されるサブシステムの一覧（Web 検索、全フック、管理型自動メモリ／自動ドリーム、
  // 自動スキル、HTTP フックの許可 URL、プライベートネットワーク向けフック）。設定で有効にしていても無効になることを確認する。
  describe('safe mode disables subsystems', () => {
    // 【補足】API キーとモデルプロバイダー設定が揃っていて本来なら Web 検索ツールを登録できる状況でも、
    // ツールレジストリへの WEB_SEARCH の登録が行われないこと。
    it('does not register web search even when core Config could derive it', async () => {
      process.env['DASHSCOPE_API_KEY'] = 'sk-test';
      const config = await initialized({
        safeMode: true,
        authType: AuthType.USE_OPENAI,
        webSearch: { enabled: true, model: 'test-model' },
        modelProvidersConfig: {
          [AuthType.USE_OPENAI]: [
            {
              id: 'test-model',
              envKey: 'DASHSCOPE_API_KEY',
              baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
            },
          ],
        },
      });
      const registry = config.getToolRegistry() as unknown as {
        registerFactory: Mock;
      };
      expect(
        registry.registerFactory.mock.calls.map(([name]) => name),
      ).not.toContain(ToolNames.WEB_SEARCH);
    });

    it('disables all hooks in safe mode', () => {
      expect(safeConfig().getDisableAllHooks()).toBe(true);
    });

    it('disables managed auto memory in safe mode', () => {
      const config = safeConfig({ enableManagedAutoMemory: true });
      expect(config.getManagedAutoMemoryEnabled()).toBe(false);
    });

    it('disables managed auto dream in safe mode', () => {
      const config = safeConfig({ enableManagedAutoDream: true });
      expect(config.getManagedAutoDreamEnabled()).toBe(false);
    });

    it('disables auto skill in safe mode', () => {
      const config = safeConfig({ enableAutoSkill: true });
      expect(config.getAutoSkillEnabled()).toBe(false);
    });

    it('returns empty allowed HTTP hook URLs in safe mode', () => {
      const config = safeConfig({
        allowedHttpHookUrls: ['http://example.com/hook'],
      });
      expect(config.getAllowedHttpHookUrls()).toEqual([]);
    });

    it('disables private network hooks in safe mode', () => {
      const config = safeConfig({ allowPrivateNetworkHooks: true });
      expect(config.getAllowPrivateNetworkHooks()).toBe(false);
    });
  });

  // 【補足】MCP サーバーの扱い: ローカル設定由来（mcpServers）は捨て、呼び出し元が明示した top-tier のみ残す。
  // ただしセッションの許可リスト（allowedMcpServers）による絞り込みはセーフモードでも適用する。
  describe('safe mode blocks local/ambient MCP servers, preserves caller-supplied top-tier ones', () => {
    it('should return empty MCP servers in safe mode when nothing was supplied as top-tier', () => {
      const config = safeConfig({
        mcpServers: { test: { command: 'test', args: [] } },
      });
      expect(config.getMcpServers()).toEqual({});
    });

    it('should still return top-tier (ACP session/new / --mcp-config-supplied) MCP servers in safe mode', () => {
      // `mcpServers` stands in for the LOCAL/ambient map `loadCliConfig`
      // assembles from settings.json/.mcp.json — dropped under safe mode.
      // `topTierMcpServers` stands in for the caller's own explicit,
      // per-invocation request (ACP `session/new`, `--mcp-config`) — an
      // explicit argument, not ambient local state, so it survives.
      //
      // 日本語
      // `mcpServers` は `loadCliConfig` が settings.json と .mcp.json から組み立てる
      // ローカルのマップに相当し、セーフモードでは除外する。
      // `topTierMcpServers` は呼び出し元が今回の呼び出しに明示する
      // ACP `session/new` や `--mcp-config` の指定に相当する。
      // ローカルにあるだけの設定ではなく明示引数なので、セーフモードでも残す。
      const config = safeConfig({
        mcpServers: { local: { command: 'local', args: [] } },
        topTierMcpServers: { probe: { command: 'probe', args: [] } },
      });
      expect(config.getMcpServers()).toEqual({
        probe: {
          command: 'probe',
          args: [],
        },
      });
    });

    it('still applies allowedMcpServers to top-tier servers in safe mode (Copilot review, PR #7827)', () => {
      // Safe mode is no exemption from a session's own
      // --allowed-mcp-server-names upper bound: a caller-supplied server
      // outside that allow-list is filtered out, exactly like the
      // non-safe-mode path a few lines below does.
      //
      // 日本語
      // セーフモードでもセッション固有の --allowed-mcp-server-names による制限は適用する。
      // 許可リストにないサーバーは、呼び出し元が指定したものであっても、
      // 数行下にある通常モードと同じように
      // 除外する。
      const config = safeConfig({
        allowedMcpServers: ['probe'],
        topTierMcpServers: {
          probe: { command: 'probe', args: [] },
          notAllowed: { command: 'not-allowed', args: [] },
        },
      });
      expect(config.getMcpServers()).toEqual({
        probe: {
          command: 'probe',
          args: [],
        },
      });
    });
  });

  describe('safe mode MCP discovery — a stranded-server regression (found live-testing PR #7827)', () => {
    // `getMcpServers()` reporting a top-tier server is not enough: something
    // must CONNECT to it and register its tools. That gate in `initialize()`
    // (`startMcpDiscoveryInBackground` behind `!this.isSafeMode()`) dates from
    // when safe mode's `getMcpServers()` was always `{}`, so discovery had
    // nothing to do. Unpatched, a caller-supplied top-tier server survived
    // `getMcpServers()` but was never discovered/connected — confirmed live
    // against a real ACP session (the agent reported the tool as
    // configured-but-absent).
    //
    // 日本語
    // `getMcpServers()` が高優先度のサーバーを返すだけでは足りない。
    // そこに接続してツールを登録する処理も必要である。`initialize()` には、
    // `!this.isSafeMode()` の裏で `startMcpDiscoveryInBackground` を動かす判定がある。
    // これはセーフモードの `getMcpServers()` が常に `{}` を返し、
    // 探索対象がなかった時代のもの。修正前は明示した高優先度のサーバーが
    // `getMcpServers()` には残ったものの、発見も接続もされなかった。
    // 実際の ACP セッションで確かめたところ、エージェントはそのツールを
    // 設定済みだが存在しないと報告した。
    // 【補足】discoverMock は、Config が持つ偽 ToolRegistry の MCP マネージャーから
    // discoverAllMcpToolsIncremental モックを取り出すヘルパー。これが呼ばれた＝バックグラウンド探索を開始した、と判定する。
    const discoverMock = (config: Config) =>
      (
        config.getToolRegistry() as unknown as {
          __mcpManagerMock: { discoverAllMcpToolsIncremental: Mock };
        }
      ).__mcpManagerMock.discoverAllMcpToolsIncremental;

    // 【補足】以下 3 件はセーフモードの判定表: top-tier あり → 探索する／何も無い → 探索しない（無駄な処理をしない）／
    // top-tier が許可リストで全部除外 → 探索しない。
    it('still kicks off background MCP discovery in safe mode when a top-tier server is present', async () => {
      const config = await initialized({
        safeMode: true,
        mcpServers: { local: { command: 'local', args: [] } },
        topTierMcpServers: { probe: { command: 'probe', args: [] } },
      });
      expect(discoverMock(config)).toHaveBeenCalledWith(config);
    });

    it('does not kick off background MCP discovery in safe mode when nothing was supplied (no wasted work)', async () => {
      const config = await initialized({
        safeMode: true,
        mcpServers: { local: { command: 'local', args: [] } },
      });
      expect(discoverMock(config)).not.toHaveBeenCalled();
    });

    it('does not kick off background MCP discovery in safe mode when the only top-tier server is filtered out by allowedMcpServers', async () => {
      const config = await initialized({
        safeMode: true,
        allowedMcpServers: ['nope'],
        topTierMcpServers: { probe: { command: 'probe', args: [] } },
      });
      expect(discoverMock(config)).not.toHaveBeenCalled();
    });

    // The safe-mode half of this gate (`!this.isSafeMode() || getMcpServers()
    // non-empty`) shipped first; the bare-mode half (`!this.getBareMode()`,
    // unconditional) was left unfixed although `loadCliConfig` feeds top-tier
    // servers into bare mode's `mcpServers` just as into safe mode's
    // `topTierMcpServers` (packages/cli/src/config/config.ts: `bareMode ||
    // safeMode ? { ...topTierMcpServers } : assembleMcpServers(...)`) — found
    // live-testing `qwen --bare --mcp-config`, same stranded-server symptom.
    // Bare mode has no `getMcpServers()`-level short-circuit: its "local
    // sources dropped" guarantee lives in that CLI assembly, so these tests
    // set `mcpServers` directly (what `loadCliConfig` produces before `Config`
    // is built), not `topTierMcpServers` (read only by the safe-mode branch).
    //
    // 日本語
    // この判定では、セーフモード側の修正（`!this.isSafeMode()` または
    // getMcpServers() の結果が空でない）が先に入った。一方、常に
    // `!this.getBareMode()` を要求するベアモード側は修正されなかった。
    // `loadCliConfig` はベアモードの `mcpServers` に高優先度のサーバーを渡し、
    // セーフモードでは同じサーバーを `topTierMcpServers` に渡している。
    // 該当する分岐は packages/cli/src/config/config.ts にあり、
    // 実際に `qwen --bare --mcp-config` で試すと、サーバーに接続されない同じ症状が出た。
    // ベアモードには `getMcpServers()` 内の短絡処理がない。
    // ローカルの入力元を除くことは CLI の組み立て処理で保証する。
    // このためテストでは、`Config` の前に `loadCliConfig` が作る `mcpServers` を直接設定し、
    // セーフモードの分岐だけが読む `topTierMcpServers` は設定しない。
    // 【補足】以下 3 件はベアモードで同じ判定表（あり → 探索する／無し → しない／許可リストで全除外 → しない）を確認する。
    it('still kicks off background MCP discovery in bare mode when a top-tier server is present', async () => {
      const config = await initialized({
        bareMode: true,
        mcpServers: { probe: { command: 'probe', args: [] } },
      });
      expect(discoverMock(config)).toHaveBeenCalledWith(config);
    });

    it('does not kick off background MCP discovery in bare mode when nothing was supplied (no wasted work)', async () => {
      const config = await initialized({ bareMode: true });
      expect(discoverMock(config)).not.toHaveBeenCalled();
    });

    it('does not kick off background MCP discovery in bare mode when the only supplied server is filtered out by allowedMcpServers', async () => {
      const config = await initialized({
        bareMode: true,
        allowedMcpServers: ['nope'],
        mcpServers: { probe: { command: 'probe', args: [] } },
      });
      expect(discoverMock(config)).not.toHaveBeenCalled();
    });
  });

  // 【補足】コンテキストファイル（QWEN.md 等の階層メモリ）と自動メモリを読まないこと、
  // および処理を飛ばしても起動計測イベントは全フェーズ分が決まった順序で記録されること
  // （起動時間の計測ダッシュボード等がフェーズの欠落で壊れないようにするため【推測】）。
  describe('safe mode skips context file loading', () => {
    it('sets empty user memory after refreshHierarchicalMemory', async () => {
      const config = await initialized({ safeMode: true });
      expect(config.getUserMemory()).toBe('');
      expect(config.getAutoMemoryPrompt()).toBe('');
      expect(config.getMemoryFileCount()).toBe(0);
    });

    it('records every fixed Config startup phase in order when skipped', async () => {
      await initialized({ safeMode: true });

      const events = vi
        .mocked(recordStartupEvent)
        .mock.calls.map(([name]) => name)
        .filter((name) => name.startsWith('config_initialize_'));
      expect(events).toEqual([
        'config_initialize_extensions_initial_start',
        'config_initialize_extensions_initial_end',
        'config_initialize_hooks_start',
        'config_initialize_hooks_end',
        'config_initialize_skills_start',
        'config_initialize_skills_end',
        'config_initialize_extensions_final_start',
        'config_initialize_extensions_final_end',
        'config_initialize_hierarchical_memory_start',
        'config_initialize_hierarchical_memory_end',
        'config_initialize_tool_registry_start',
        'config_initialize_ripgrep_probe_start',
        'config_initialize_ripgrep_probe_end',
        'config_initialize_tool_registry_end',
        'config_initialize_tool_warmup_start',
        'config_initialize_tool_warmup_end',
      ]);
    });
  });
});
