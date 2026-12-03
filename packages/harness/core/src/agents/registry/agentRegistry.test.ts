/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  type MockInstance,
} from 'vitest';
import { AgentRegistry } from './agentRegistry.js';
import { makeFakeConfig } from '../../test-utils/config.js';
import {
  RESOLVED_AGENT_REASONING,
  type AgentDefinition,
  type LocalAgentDefinition,
} from '../types.js';
import type { Config, ConfigParameters } from '../../config/config.js';
import { runLogger } from '../../utils/runLogger.js';
import { coreEvents, CoreEvent } from '../../utils/events.js';
import * as tomlLoader from './agentLoader.js';
import type { ToolRegistry } from '../../tools/tool-registry.js';
import type { LoadedPlugin } from '../../plugins/types.js';
import { ModelProviderManager } from '../../provider/impl/modelProviderManager.js';
import { entryToListedModel } from '../../test-utils/listed-model.js';
import type { ListedModelEntryFixture } from '../../test-utils/listed-model-entry.js';
import type { AgentResourceDefinition } from '@qwen-code/resource';
import type { BuiltinPluginContributions } from '../../builtin-plugins/registry.js';
import { ENV_AGENT_SDK_ENTRYPOINT } from '../../config/brand.js';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished } from 'vitest';

// 【補足】このファイルの役割: agentRegistry.ts の AgentRegistry（サブエージェント定義の登録簿）のテスト。
// AgentRegistry は起動時に次のソースからエージェント定義を集め、名前 → 定義の対応表として保持する:
//   組み込み（general-purpose / Explore / Plan / statusline-setup / 組み込みプラグイン提供）、
//   ユーザー・プロジェクトの定義ファイル、プラグイン、CLI の --agents フラグ、SDK からの注入。
// 主な検証観点:
//   - initialize: どのソースを読むか、同名時の優先順位（プロジェクトがユーザーより優先）、設定での有効/無効
//   - registration logic: 登録時の検証（名前・説明の必須チェック、モデルと effort（推論の努力度）の整合性）
//   - reload: 再読み込みで重複したり、SDK 注入分が消えたりしないこと
//   - inheritance and refresh: モデル変更イベント時の再計算で一覧が壊れないこと、'inherit' を勝手に解決しないこと
//   - accessors / overrides: 取得系メソッドと、settings の agents.overrides による上書きのマージ
// モデル一覧（ModelProviderManager）は vi.spyOn で差し替え、ネットワークに出ないようにしている。

// 【補足】agentLoader.js の部分モック。本物の実装（parseAgentMarkdown など）は残しつつ、
// ディスクを読みに行く loadAgentsFromDirectory / loadAgentsFromPath だけを「何も見つからない」結果に差し替える。
// 変数名 tomlLoader は、かつてエージェント定義が TOML 形式だった名残【推測】（現在は Markdown 形式）。
vi.mock('./agentLoader.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./agentLoader.js')>();
  return {
    ...actual,
    loadAgentsFromDirectory: vi
      .fn()
      .mockResolvedValue({ agents: [], errors: [] }),
    loadAgentsFromPath: vi.fn().mockResolvedValue(undefined),
  };
});

// 【補足】テスト用 Config を作る。ツールレジストリと（Config から参照される）エージェントレジストリだけを
// 最小限の偽物に差し替える。vi.spyOn(...).mockReturnValue は Mockito の when(...).thenReturn(...) に相当。
function makeMockedConfig(params?: Partial<ConfigParameters>): Config {
  const config = makeFakeConfig(params);
  vi.spyOn(config, 'getToolRegistry').mockReturnValue({
    getAllToolNames: () => ['tool1', 'tool2'],
  } as unknown as ToolRegistry);
  vi.spyOn(config, 'getAgentRegistry').mockReturnValue({
    getDirectoryContext: () => 'mock directory context',
    getAllDefinitions: () => [],
  } as unknown as AgentRegistry);
  return config;
}

// 【補足】モデル一覧（カタログ）の 1 エントリを作るヘルパー。既定は「推論対応で effort は none〜max を全部サポート」。
// 主な項目: key = モデル ID、display_name = 表示名、enable = 利用可能か、efforts = 対応する推論レベル、
// supports_disabled = 推論オフ（'none'）にできるか、default_effort = 既定の推論レベル。
function makeModelEntry(
  overrides: Partial<ListedModelEntryFixture> = {},
): ListedModelEntryFixture {
  return {
    key: 'test',
    display_name: 'Test Model',
    is_default: false,
    enable: true,
    is_reasoning: true,
    is_vl: false,
    is_new: false,
    max_input_tokens: 100_000,
    max_output_tokens: 32_000,
    source: 'system',
    format: 'openai',
    tags: [],
    efforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
    supports_disabled: true,
    ...overrides,
  };
}

// A test-only subclass to expose the protected `registerAgent` method.
// テスト専用のサブクラス。protected な `registerAgent` メソッドを外から呼べるようにする。
class TestableAgentRegistry extends AgentRegistry {
  async testRegisterAgent(definition: AgentDefinition): Promise<void> {
    await this.registerAgent(definition);
  }
}

// Define mock agent structures for testing registration logic
// 登録処理のテストに使うモックのエージェント定義
// 【補足】V2 は V1 と同名で説明だけが違う。同名登録時の上書き動作を確かめるのに使う。
const MOCK_AGENT_V1: AgentDefinition = {
  kind: 'local',
  name: 'MockAgent',
  description: 'Mock Description V1',
  inputConfig: { inputSchema: { type: 'object' } },
  modelConfig: {
    model: 'test',
    generateContentConfig: {
      temperature: 0,
      topP: 1,
      thinkingConfig: {
        includeThoughts: true,
        thinkingBudget: -1,
      },
    },
  },
  runConfig: { maxTimeMinutes: 1 },
  promptConfig: { systemPrompt: 'test' },
};

const MOCK_AGENT_V2: AgentDefinition = {
  ...MOCK_AGENT_V1,
  description: 'Mock Description V2 (Updated)',
};

// 【補足】@qwen-code/resource パッケージ形式（ファイルから読み込んだ生のリソース）のエージェント定義を作る。
// source で 'user'（~/ 配下の個人用）か 'project'（リポジトリ内）かを区別する。
function resourceAgent(
  name: string,
  description: string,
  source: 'user' | 'project',
): AgentResourceDefinition {
  return {
    kind: 'local',
    name,
    description,
    prompt: 'test',
    model: 'test',
    metadata: { filePath: `/${source}/${name}.md`, source },
  };
}

describe('AgentRegistry', () => {
  let mockConfig: Config;
  let registry: TestableAgentRegistry;
  let getModel: MockInstance<ModelProviderManager['getModel']>;
  let listModels: MockInstance<ModelProviderManager['listModels']>;
  // 【補足】mockListedModel: getModel（モデル 1 件の検索）の戻り値を設定する。undefined なら「見つからない」。
  // mockSnapshotListed: listModels（モデル一覧）の戻り値を設定する。false で空一覧＝「カタログがまだ準備できていない」状態を表す。
  const mockListedModel = (entry: ListedModelEntryFixture | undefined) =>
    getModel.mockResolvedValue(entry ? entryToListedModel(entry) : undefined);
  const mockSnapshotListed = (listed: boolean) =>
    listModels.mockResolvedValue(
      listed ? [entryToListedModel(makeModelEntry())] : [],
    );

  // 【補足】各テスト前の共通準備: モデル 'test' だけが存在するカタログを用意し、
  // 新しい Config とレジストリを作り、ローダーのモックを「何も見つからない」状態に戻す。
  beforeEach(() => {
    getModel = vi
      .spyOn(ModelProviderManager.prototype, 'getModel')
      .mockImplementation(async (model) =>
        model === 'test' ? entryToListedModel(makeModelEntry()) : undefined,
      );
    listModels = vi.spyOn(ModelProviderManager.prototype, 'listModels');
    mockSnapshotListed(true);

    // Default configuration (debugMode: false)
    // 既定の設定（debugMode: false）
    mockConfig = makeMockedConfig();
    registry = new TestableAgentRegistry(mockConfig);
    vi.mocked(tomlLoader.loadAgentsFromDirectory).mockResolvedValue({
      agents: [],
      errors: [],
    });
    vi.mocked(tomlLoader.loadAgentsFromPath).mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks(); // Restore spies after each test （各テスト後に spy を元に戻す）
  });

  // 【補足】initialize(): 起動時にすべてのソースからエージェントを読み込んで登録する処理の検証。
  describe('initialize', () => {
    // TODO: Add this test once we actually have a built-in agent configured.
    // TODO: 組み込みエージェントが実際に設定されたら、このテストを追加する。
    // 【注意: 実装との差異】現在は general-purpose などの組み込みエージェントが既に存在する
    // （下の 'should register general-purpose agent by default' 参照）ため、この TODO の前提は古い。
    // it('should load built-in agents upon initialization', async () => {
    //   expect(registry.getAllDefinitions()).toHaveLength(0);

    // （コメントアウトされたテスト: 初期化前は 0 件、初期化後も組み込みが無いので空であることを確認する想定だった）
    //   await registry.initialize();

    //   // There are currently no built-in agents.
    //   // （訳）現在、組み込みエージェントは存在しない。
    //   expect(registry.getAllDefinitions()).toEqual([]);
    // });

    // 【補足】デバッグモードでは読み込んだエージェント数をログに出すことの確認。
    it('should log the count of loaded agents in debug mode', async () => {
      const debugConfig = makeMockedConfig({
        debugMode: true,
        enableAgents: true,
      });
      const debugRegistry = new TestableAgentRegistry(debugConfig);
      const debugLogSpy = vi
        .spyOn(runLogger, 'log')
        .mockImplementation(() => {});

      await debugRegistry.initialize();

      const agentCount = debugRegistry.getAllDefinitions().length;
      expect(debugLogSpy).toHaveBeenCalledWith(
        `[AgentRegistry] Loaded with ${agentCount} agents.`,
      );
    });

    // 【補足】ユーザーとプロジェクトに同名エージェントがある場合、プロジェクト側が優先される
    // （リポジトリ固有の設定の方が具体的なため）。読み込みは Config が持つリソースのスナップショット
    // （getResourceAgentDefinitions）経由で行い、ディレクトリを直接読まないことも確認している。
    it('should load agents from user and project directories with correct precedence', async () => {
      mockConfig = makeMockedConfig({ enableAgents: true });
      registry = new TestableAgentRegistry(mockConfig);

      vi.spyOn(mockConfig, 'getResourceAgentDefinitions').mockReturnValue([
        resourceAgent('common-agent', 'User version', 'user'),
        resourceAgent('common-agent', 'Project version', 'project'),
        resourceAgent('project-only', 'Project only', 'project'),
      ]);

      await registry.initialize();

      // Project agent should override user agent
      // プロジェクトのエージェントがユーザーのエージェントを上書きするはず
      expect(registry.getDefinition('common-agent')?.description).toBe(
        'Project version',
      );
      expect(registry.getDefinition('project-only')).toBeDefined();
      expect(tomlLoader.loadAgentsFromDirectory).not.toHaveBeenCalled();
    });

    // 【補足】enableAgents: false のとき、ユーザー・プロジェクト・プラグイン由来のエージェントは読み込まず、
    // 組み込み（built-in）だけが残ることの確認。テスト名の「TOML」は旧形式の名残。
    it('should NOT load TOML agents when enableAgents is false', async () => {
      const disabledConfig = makeMockedConfig({
        enableAgents: false,
        agents: {
          overrides: {
            'general-purpose': { enabled: false },
            'statusline-setup': { enabled: false },
          },
        },
      });
      const disabledRegistry = new TestableAgentRegistry(disabledConfig);

      await disabledRegistry.initialize();

      // Disabling configurable Agents skips user/project/plugin discovery but
      // intentionally keeps enabled built-ins available.
      //
      // 日本語
      // 設定可能なエージェントを無効にすると、ユーザー／プロジェクト／プラグインの探索は省くが、
      // 有効な組み込みエージェントは意図的に使える状態のまま残す。
      expect(
        disabledRegistry
          .getAllDefinitions()
          .every((agent) => agent.metadata?.source === 'built-in'),
      ).toBe(true);
      expect(
        vi.mocked(tomlLoader.loadAgentsFromDirectory),
      ).not.toHaveBeenCalled();
    });

    it('should register general-purpose agent by default', async () => {
      const config = makeMockedConfig();
      const registry = new TestableAgentRegistry(config);

      await registry.initialize();

      expect(registry.getDefinition('general-purpose')).toBeDefined();
    });

    // 【補足】組み込みプラグイン（製品に同梱されたプラグイン）が提供するエージェントは、
    // source: 'built-in' として登録されることの確認（外部プラグインとは扱いを分ける）。
    // `satisfies LocalAgentDefinition` は「型に合うか検査するが、値の型は推論結果のまま」にする TS の構文。
    it('registers agents contributed by builtin plugins as built-ins', async () => {
      const config = makeMockedConfig();
      vi.spyOn(config, 'getBuiltinPluginContributions').mockReturnValue({
        isReady: () => true,
        getAgentDefinitions: () => [
          {
            kind: 'local',
            name: 'contributed-agent',
            description: 'Contributed by a product plugin',
            promptConfig: { systemPrompt: 'test' },
            modelConfig: { model: 'inherit' },
          } satisfies LocalAgentDefinition,
        ],
      } as unknown as BuiltinPluginContributions);

      const registry = new TestableAgentRegistry(config);
      await registry.initialize();

      const definition = registry.getDefinition('contributed-agent');
      expect(definition).toBeDefined();
      expect(definition?.metadata?.source).toBe('built-in');
    });

    // 【補足】SDK 経由で起動された（環境変数 ENV_AGENT_SDK_ENTRYPOINT が '1'）場合、
    // skipInSdkMode: true のエージェントと statusline-setup（TUI 専用）は登録しないことの確認。
    // process.env を直接書き換えるので、finally で必ず元の値に戻して他のテストへの影響を防いでいる。
    it('skips skipInSdkMode agents when running as an SDK host', async () => {
      const previous = process.env[ENV_AGENT_SDK_ENTRYPOINT];
      process.env[ENV_AGENT_SDK_ENTRYPOINT] = '1';
      try {
        const config = makeMockedConfig();
        vi.spyOn(config, 'getBuiltinPluginContributions').mockReturnValue({
          isReady: () => true,
          getAgentDefinitions: () => [
            {
              kind: 'local',
              name: 'sdk-skipped',
              description: 'Not registered for SDK hosts',
              promptConfig: { systemPrompt: 'test' },
              modelConfig: { model: 'inherit' },
              skipInSdkMode: true,
            } satisfies LocalAgentDefinition,
            {
              kind: 'local',
              name: 'always-on',
              description: 'Registered everywhere',
              promptConfig: { systemPrompt: 'test' },
              modelConfig: { model: 'inherit' },
            } satisfies LocalAgentDefinition,
          ],
        } as unknown as BuiltinPluginContributions);

        const registry = new TestableAgentRegistry(config);
        await registry.initialize();

        expect(registry.getDefinition('sdk-skipped')).toBeUndefined();
        expect(registry.getDefinition('always-on')).toBeDefined();
        expect(registry.getDefinition('statusline-setup')).toBeUndefined();
      } finally {
        if (previous === undefined) {
          delete process.env[ENV_AGENT_SDK_ENTRYPOINT];
        } else {
          process.env[ENV_AGENT_SDK_ENTRYPOINT] = previous;
        }
      }
    });

    // 【補足】組み込みプラグインの準備ができていない（isReady() が false）間は提供エージェントを取りに行かない。
    // その場合も通常の組み込み（general-purpose）は登録される。
    it('skips agent contributions until builtin plugins are ready', async () => {
      const config = makeMockedConfig();
      const getAgentDefinitions = vi.fn(() => []);
      vi.spyOn(config, 'getBuiltinPluginContributions').mockReturnValue({
        isReady: () => false,
        getAgentDefinitions,
      } as unknown as BuiltinPluginContributions);

      const registry = new TestableAgentRegistry(config);
      await registry.initialize();

      expect(getAgentDefinitions).not.toHaveBeenCalled();
      expect(registry.getDefinition('general-purpose')).toBeDefined();
    });

    // 【補足】廃止済みの組み込みエージェント SaveMemory が復活していないことの回帰テスト。
    it('should not register the removed SaveMemory built-in agent', async () => {
      const config = makeMockedConfig();
      const registry = new TestableAgentRegistry(config);

      await registry.initialize();

      expect(registry.getDefinition('SaveMemory')).toBeUndefined();
    });

    // 【補足】settings の agents.overrides で enabled: true を明示した場合も登録される。
    it('should register general-purpose agent if explicitly enabled via override', async () => {
      const config = makeMockedConfig({
        agents: {
          overrides: {
            'general-purpose': { enabled: true },
          },
        },
      });
      const registry = new TestableAgentRegistry(config);

      await registry.initialize();

      expect(registry.getDefinition('general-purpose')).toBeDefined();
    });

    // 【補足】agents.overrides で enabled: false にすると組み込みでも登録されない。
    // 【注意: 実装との差異】テスト名は「enabled より disabled を優先」だが、実際には disabled の上書きだけを
    // 設定しており、enabled と disabled が競合するケースは検証していない。
    it('should respect disabled override over enabled override', async () => {
      const config = makeMockedConfig({
        agents: {
          overrides: {
            'general-purpose': { enabled: false },
          },
        },
      });
      const registry = new TestableAgentRegistry(config);

      await registry.initialize();

      expect(registry.getDefinition('general-purpose')).toBeUndefined();
    });

    // 【補足】プラグイン由来エージェントの読み込みの検証（プラグインのバージョンあり / なしの 2 通り）。
    //   1. 一時ディレクトリをプラグインのルートにし、バージョンありの場合は .qoder/marketplace.json
    //      （マーケットプレイスでの出所情報）を書いておく
    //   2. プラグインの agentsPaths に書かれたパスが loadAgentsFromPath に pluginName 付きで渡されること
    //   3. 登録された定義の metadata に source: 'plugin'、プラグイン名、マーケット情報が付くこと
    //      （バージョンなしの場合、マーケット情報は空文字の既定値のまま）
    // onTestFinished はテスト終了時（成否を問わず）に後片付けを登録する vitest の機能。
    it.each(['1.2.3', undefined])(
      'post subagent context loads plugin ownership through the shared path dispatcher (version=%s)',
      async (version) => {
        const root = await mkdtemp(join(tmpdir(), 'market-agent-'));
        onTestFinished(() => rm(root, { recursive: true, force: true }));
        const market = {
          marketSourceId: '',
          orgId: '',
          itemKind: '',
          marketItemId: '',
          displayName: '',
          version: '',
        };
        if (version) {
          await mkdir(join(root, '.qoder'));
          Object.assign(market, {
            marketSourceId: 'sash-enterprise',
            orgId: 'org_2291',
            itemKind: 'plugin',
            marketItemId: 'plg_3c0d1e',
            displayName: '研发效能工具集',
            version: '0.3.1',
          });
          await writeFile(
            join(root, '.qoder', 'marketplace.json'),
            JSON.stringify({ schemaVersion: 1, ...market }),
          );
        }
        const config = makeMockedConfig({ enableAgents: true });
        vi.spyOn(config, 'getEnabledPlugins').mockReturnValue([
          {
            name: 'demo-plugin',
            source: 'local',
            repository: 'local',
            path: root,
            enabled: true,
            manifest: { name: 'demo-plugin', ...(version && { version }) },
            agentsPaths: ['/plugins/demo-plugin/agents/reviewer.md'],
          } as LoadedPlugin,
        ]);
        vi.mocked(tomlLoader.loadAgentsFromPath).mockResolvedValue({
          sourceType: 'file',
          agents: [
            {
              ...MOCK_AGENT_V1,
              name: 'demo-plugin:reviewer',
              description: 'Plugin reviewer',
            },
          ],
          errors: [],
        });
        const pluginRegistry = new TestableAgentRegistry(config);

        await pluginRegistry.initialize();

        expect(tomlLoader.loadAgentsFromPath).toHaveBeenCalledWith(
          '/plugins/demo-plugin/agents/reviewer.md',
          {
            pluginName: 'demo-plugin',
          },
        );
        expect(
          pluginRegistry.getDefinition('demo-plugin:reviewer')?.description,
        ).toBe('Plugin reviewer');
        expect(
          pluginRegistry.getDefinition('demo-plugin:reviewer')?.metadata,
        ).toMatchObject({
          source: 'plugin',
          plugin: market,
          pluginName: 'demo-plugin',
        });
      },
    );
  });

  // 【補足】registerAgent()（1 件の定義を検証して登録する処理）の検証。
  // 特に、定義に effort（推論の努力度）とモデルが明示されている場合、モデルカタログを引いて
  // 「そのモデルがその effort に対応しているか」を登録時に検査する点が中心になっている。
  // 検査に失敗した定義は登録されず、getLoadErrors() にエラーとして記録される（/agents 画面で表示される）。
  describe('registration logic', () => {
    // 【補足】モデル指定がモデル ID（key）ではなく表示名（display_name）でも、大文字小文字を無視して
    // カタログから解決でき、effort 付きで登録できることの確認。実際のファイル解析から通しで行っている。
    it.each([
      ['GLM-5.3', 'gm51model', 'GLM-5.3'],
      ['Kimi-K3.1-Pro', 'kmodel_latest', 'Kimi-K3.1-Pro'],
      ['glm-5.3', 'gm51model', 'GLM-5.3'],
    ])(
      'accepts the catalog display name %s with explicit effort',
      async (configuredName, key, displayName) => {
        const model = entryToListedModel(
          makeModelEntry({ key, display_name: displayName }),
        );
        getModel.mockImplementation(async (input) =>
          input === key ? model : undefined,
        );
        listModels.mockResolvedValue([model]);
        const [markdown] = await tomlLoader.parseAgentMarkdown(
          '/agents/display-name.md',
          `---\nname: display-name\ndescription: Display name regression\nmodel: ${configuredName}\neffort: high\n---\nReview the changes.`,
        );
        const agent = tomlLoader.markdownToAgentDefinition(markdown);

        await registry.testRegisterAgent(agent);

        expect(registry.getDefinition(agent.name)).toBeDefined();
        expect(registry.getLoadErrors()).toHaveLength(0);
        // Keep the declaration for UI display and catalog refreshes.
        // UI 表示やカタログ更新時の再検証のため、定義に書かれたモデル名（表示名）はそのまま残す。
        expect(agent.modelConfig.model).toBe(configuredName);
      },
    );

    // 【補足】表示名でモデルを解決できた後も、effort の対応可否の検査は省略されないことの確認。
    // 'low' しか対応しないモデルに 'high' を指定すると、モデルの有効/無効に関わらず登録が拒否される。
    it.each([
      [
        { enable: true, efforts: ['low'], supports_disabled: false },
        'does not support effort "high"',
      ],
      [
        { enable: false, efforts: ['low'], supports_disabled: false },
        'does not support effort "high"',
      ],
    ])(
      'still validates capabilities after resolving a display name: %s',
      async (overrides, error) => {
        getModel.mockResolvedValue(undefined);
        listModels.mockResolvedValue([
          entryToListedModel(
            makeModelEntry({
              ...overrides,
              key: 'gm51model',
              display_name: 'GLM-5.3',
            }),
          ),
        ]);
        await registry.testRegisterAgent({
          ...MOCK_AGENT_V1,
          effort: 'high',
          modelConfig: { model: 'GLM-5.3' },
        });

        expect(registry.getDefinition(MOCK_AGENT_V1.name)).toBeUndefined();
        expect(registry.getLoadErrors()[0]?.message).toContain(error);
      },
    );

    // 【補足】カタログ上で無効（enable: false）なモデルでも、effort が対応範囲内なら登録自体は許可する。
    // 【推測】モデルの有効化状態は後から変わり得るため、登録時点では拒否しない設計。
    it.each(['gm51model', 'GLM-5.3'])(
      'registers disabled model %s with supported explicit effort',
      async (configuredModel) => {
        const model = entryToListedModel(
          makeModelEntry({
            key: 'gm51model',
            display_name: 'GLM-5.3',
            enable: false,
          }),
        );
        getModel.mockResolvedValue(model);
        listModels.mockResolvedValue([model]);
        await registry.testRegisterAgent({
          ...MOCK_AGENT_V1,
          effort: 'high',
          modelConfig: { model: configuredModel },
        });

        expect(registry.getDefinition(MOCK_AGENT_V1.name)).toBeDefined();
        expect(registry.getLoadErrors()).toHaveLength(0);
      },
    );

    // 【補足】同じ表示名のモデルが複数ある場合、勝手にどれかを選ばず「曖昧（ambiguous）」として
    // 候補の ID（first, second）をエラーに含めて拒否する。誤ったモデルで動くのを防ぐため。
    it('reports ambiguous display names instead of choosing a model', async () => {
      getModel.mockResolvedValue(undefined);
      listModels.mockResolvedValue(
        ['first', 'second'].map((key) =>
          entryToListedModel(
            makeModelEntry({
              key,
              display_name: 'Shared Name',
            }),
          ),
        ),
      );
      await registry.testRegisterAgent({
        ...MOCK_AGENT_V1,
        effort: 'high',
        modelConfig: { model: 'Shared Name' },
      });

      expect(registry.getDefinition(MOCK_AGENT_V1.name)).toBeUndefined();
      expect(registry.getLoadErrors()[0]?.message).toContain('ambiguous');
      expect(registry.getLoadErrors()[0]?.message).toContain('first, second');
    });

    // 【補足】大文字小文字違いの ID（Target / TARGET）が並存する場合も曖昧として拒否する。
    // getModel は最初の一致を返してしまうので、一覧（listModels）で先に曖昧さを判定し、getModel は呼ばない。
    it('rejects an ambiguous model ID even when getModel would choose the first match', async () => {
      const models = ['Target', 'TARGET'].map((key) =>
        entryToListedModel(makeModelEntry({ key })),
      );
      getModel.mockResolvedValue(models[0]);
      listModels.mockResolvedValue(models);

      await registry.testRegisterAgent({
        ...MOCK_AGENT_V1,
        effort: 'high',
        modelConfig: { model: 'target' },
      });

      expect(registry.getDefinition(MOCK_AGENT_V1.name)).toBeUndefined();
      expect(registry.getLoadErrors()[0]?.message).toContain('ambiguous');
      expect(registry.getLoadErrors()[0]?.message).toContain('Target, TARGET');
      expect(getModel).not.toHaveBeenCalled();
    });

    it('should register a valid agent definition', async () => {
      await registry.testRegisterAgent(MOCK_AGENT_V1);
      expect(registry.getDefinition('MockAgent')).toMatchObject(MOCK_AGENT_V1);
    });

    // 【補足】effort: 'low' は登録時に 1 回だけ具体的な推論設定に解決される
    // （thinkingConfig.thinkingBudget: 1024 と、RESOLVED_AGENT_REASONING に解決結果を保存）。
    // 実行のたびに解決し直さなくて済むようにするため。
    it('should resolve frontmatter effort once during registration', async () => {
      const effortAgent: LocalAgentDefinition = {
        ...MOCK_AGENT_V1,
        name: 'EffortAgent',
        effort: 'low',
        modelConfig: { model: 'test' },
      };

      await registry.testRegisterAgent(effortAgent);

      const registered = registry.getDefinition(
        'EffortAgent',
      ) as LocalAgentDefinition;
      expect(registered).toMatchObject({
        effort: 'low',
        modelConfig: {
          generateContentConfig: {
            thinkingConfig: { thinkingBudget: 1024 },
          },
        },
      });
      expect(registered[RESOLVED_AGENT_REASONING]).toEqual({
        thinkingBudget: 1024,
        reasoningEffort: 'low',
      });
    });

    // 【補足】以下、effort とモデルの整合性チェックの各ケース:
    //   - モデルの既定が推論オフ（default_effort: 'none'）でも、対応する effort（high）を明示すれば登録できる
    it('should register a supported explicit effort when the model default is disabled', async () => {
      mockListedModel(
        makeModelEntry({
          key: 'default-disabled',
          efforts: ['high'],
          supports_disabled: true,
          default_effort: 'none',
        }),
      );
      const agent: LocalAgentDefinition = {
        ...MOCK_AGENT_V1,
        name: 'SupportedEffortAgent',
        effort: 'high',
        modelConfig: { model: 'default-disabled' },
      };

      await registry.testRegisterAgent(agent);

      expect(registry.getDefinition(agent.name)).toBeDefined();
      expect(registry.getLoadErrors()).toHaveLength(0);
    });

    // 【補足】推論オフしかできないモデルに effort: 'none'（オフ）を指定するのは許可される。
    it('should allow disabled effort when the explicit model defaults to disabled-only reasoning', async () => {
      mockListedModel(
        makeModelEntry({
          key: 'disabled-only',
          efforts: [],
          supports_disabled: true,
          default_effort: 'none',
        }),
      );
      const agent: LocalAgentDefinition = {
        ...MOCK_AGENT_V1,
        name: 'DisabledEffortAgent',
        effort: 'none',
        modelConfig: { model: 'disabled-only' },
      };

      await registry.testRegisterAgent(agent);

      expect(registry.getDefinition(agent.name)).toBeDefined();
      expect(registry.getLoadErrors()).toHaveLength(0);
    });

    // 【補足】非対応の effort は拒否し、対応している effort の一覧をエラーメッセージに含める（利用者が直せるように）。
    it('should reject an explicit model and effort when the model does not support that effort', async () => {
      mockListedModel(
        makeModelEntry({
          key: 'low-only',
          efforts: ['low'],
          supports_disabled: false,
        }),
      );
      const agent: LocalAgentDefinition = {
        ...MOCK_AGENT_V1,
        name: 'UnsupportedEffortAgent',
        effort: 'high',
        modelConfig: { model: 'low-only' },
      };

      await registry.testRegisterAgent(agent);

      expect(registry.getDefinition(agent.name)).toBeUndefined();
      expect(registry.getLoadErrors()).toContainEqual(
        expect.objectContaining({
          name: agent.name,
          message:
            'Model/effort validation failed: configured model "low-only" does not support effort "high". Supported efforts: low.',
        }),
      );
    });

    // 【補足】推論レベルを一切変更できないモデルに effort を指定した場合も拒否する。
    it('should reject effort when the explicit model has no configurable reasoning efforts', async () => {
      mockListedModel(
        makeModelEntry({
          key: 'no-effort',
          efforts: [],
          supports_disabled: false,
        }),
      );
      const agent: LocalAgentDefinition = {
        ...MOCK_AGENT_V1,
        name: 'NoEffortAgent',
        effort: 'low',
        modelConfig: { model: 'no-effort' },
      };

      await registry.testRegisterAgent(agent);

      expect(registry.getDefinition(agent.name)).toBeUndefined();
      expect(registry.getLoadErrors()).toContainEqual(
        expect.objectContaining({
          name: agent.name,
          message:
            'Model/effort validation failed: configured model "no-effort" does not support configurable reasoning effort.',
        }),
      );
    });

    // 【補足】カタログが準備済み（一覧が空でない）なのにモデルが見つからない場合は、effort を検査できないので拒否する。
    it('should reject an explicit model and effort when the ready catalog cannot find the model', async () => {
      mockListedModel(undefined);
      const agent: LocalAgentDefinition = {
        ...MOCK_AGENT_V1,
        name: 'MissingModelAgent',
        effort: 'low',
        modelConfig: { model: 'missing-model' },
      };

      await registry.testRegisterAgent(agent);

      expect(registry.getDefinition(agent.name)).toBeUndefined();
      expect(registry.getLoadErrors()).toContainEqual(
        expect.objectContaining({
          name: agent.name,
          message:
            'Model/effort validation failed: configured model "missing-model" was not found in the current model list.',
        }),
      );
    });

    // 【補足】effort を指定していなければモデルの存在チェックはしない（存在しなくても登録は通る）。
    // 検査の目的はあくまで「モデルと effort の組み合わせ」の整合性だから。
    it('should not validate an explicit model when the subagent does not define effort', async () => {
      mockListedModel(undefined);
      const agent: LocalAgentDefinition = {
        ...MOCK_AGENT_V1,
        name: 'ModelOnlyAgent',
        modelConfig: { model: 'missing-model' },
      };

      await registry.testRegisterAgent(agent);

      expect(registry.getDefinition(agent.name)).toBeDefined();
      expect(registry.getLoadErrors()).toHaveLength(0);
    });

    // 【補足】カタログがまだ準備できていない（一覧が空）ときは、モデルが見つからなくても拒否せず、
    // いったん登録して検査を後回し（defer）にする。起動直後にモデル一覧の取得が間に合わないケースへの対策。
    it('should defer a missing-model effort check until the model catalog is ready', async () => {
      mockSnapshotListed(false);
      mockListedModel(undefined);
      const agent: LocalAgentDefinition = {
        ...MOCK_AGENT_V1,
        name: 'DeferredEffortAgent',
        effort: 'high',
        modelConfig: { model: 'late-model' },
      };

      await registry.testRegisterAgent(agent);

      expect(registry.getDefinition(agent.name)).toBeDefined();
      expect(registry.getLoadErrors()).toHaveLength(0);
    });

    // 【補足】後回しにした検査が、カタログ更新イベント（emitModelInfoChanged）を受けて再実行されることの確認。
    //   1. カタログ未準備の状態で、effort: 'high' のエージェントを登録 → いったん登録される
    //   2. カタログが準備でき、そのモデルは 'low' しか対応しないと判明
    //   3. イベント発火後、非同期の再検証でエージェントが登録解除され、エラーが記録される
    //   4. ユーザーへ「/agents で詳細を確認」という警告フィードバックが出る
    // vi.waitFor は条件が満たされるまで繰り返し待つ（非同期のイベント処理の完了待ち）。
    // 最後の dispose() でイベント購読を解除し、他のテストにイベントが届かないようにしている。
    it('should revalidate deferred model effort after the catalog updates', async () => {
      await registry.initialize();
      const feedbackSpy = vi
        .spyOn(coreEvents, 'emitFeedback')
        .mockImplementation(() => {});
      mockSnapshotListed(false);
      mockListedModel(undefined);
      const agent: LocalAgentDefinition = {
        ...MOCK_AGENT_V1,
        name: 'DeferredInvalidEffortAgent',
        effort: 'high',
        modelConfig: { model: 'late-low-model' },
      };
      await registry.testRegisterAgent(agent);
      expect(registry.getDefinition(agent.name)).toBeDefined();

      mockSnapshotListed(true);
      mockListedModel(
        makeModelEntry({
          key: 'late-low-model',
          efforts: ['low'],
          supports_disabled: false,
        }),
      );
      coreEvents.emitModelInfoChanged();

      await vi.waitFor(() => {
        expect(registry.getDefinition(agent.name)).toBeUndefined();
      });
      expect(registry.getLoadErrors()).toContainEqual(
        expect.objectContaining({ name: agent.name }),
      );
      expect(feedbackSpy).toHaveBeenCalledWith(
        'warning',
        '1 error loading agent configs. Use /agents to see details.',
      );
      registry.dispose();
    });

    it('should handle special characters in agent names', async () => {
      const specialAgent = {
        ...MOCK_AGENT_V1,
        name: 'Agent-123_$pecial.v2',
      };
      await registry.testRegisterAgent(specialAgent);
      expect(registry.getDefinition('Agent-123_$pecial.v2')).toMatchObject(
        specialAgent,
      );
    });

    // 【補足】名前または説明が空の定義は、警告ログを出して登録をスキップする（例外にはしない）。
    it('should reject an agent definition missing a name', async () => {
      const invalidAgent = { ...MOCK_AGENT_V1, name: '' };
      const debugWarnSpy = vi
        .spyOn(runLogger, 'warn')
        .mockImplementation(() => {});

      await registry.testRegisterAgent(invalidAgent);

      expect(registry.getDefinition('MockAgent')).toBeUndefined();
      expect(debugWarnSpy).toHaveBeenCalledWith(
        '[AgentRegistry] Skipping invalid agent definition. Missing name or description.',
      );
    });

    it('should reject an agent definition missing a description', async () => {
      const invalidAgent = { ...MOCK_AGENT_V1, description: '' };
      const debugWarnSpy = vi
        .spyOn(runLogger, 'warn')
        .mockImplementation(() => {});

      await registry.testRegisterAgent(invalidAgent as AgentDefinition);

      expect(registry.getDefinition('MockAgent')).toBeUndefined();
      expect(debugWarnSpy).toHaveBeenCalledWith(
        '[AgentRegistry] Skipping invalid agent definition. Missing name or description.',
      );
    });

    // 【補足】同名で再登録すると後から登録した方で上書きされ、件数は増えない。
    // デバッグモードのときだけ上書きした旨をログに出す（下の 2 テスト）。
    it('should overwrite an existing agent definition', async () => {
      await registry.testRegisterAgent(MOCK_AGENT_V1);
      expect(registry.getDefinition('MockAgent')?.description).toBe(
        'Mock Description V1',
      );

      await registry.testRegisterAgent(MOCK_AGENT_V2);
      expect(registry.getDefinition('MockAgent')?.description).toBe(
        'Mock Description V2 (Updated)',
      );
      expect(registry.getAllDefinitions()).toHaveLength(1);
    });

    it('should log overwrites when in debug mode', async () => {
      const debugConfig = makeMockedConfig({ debugMode: true });
      const debugRegistry = new TestableAgentRegistry(debugConfig);
      const debugLogSpy = vi
        .spyOn(runLogger, 'log')
        .mockImplementation(() => {});

      await debugRegistry.testRegisterAgent(MOCK_AGENT_V1);
      await debugRegistry.testRegisterAgent(MOCK_AGENT_V2);

      expect(debugLogSpy).toHaveBeenCalledWith(
        `[AgentRegistry] Overriding agent 'MockAgent'`,
      );
    });

    it('should not log overwrites when not in debug mode', async () => {
      const debugLogSpy = vi
        .spyOn(runLogger, 'log')
        .mockImplementation(() => {});

      await registry.testRegisterAgent(MOCK_AGENT_V1);
      await registry.testRegisterAgent(MOCK_AGENT_V2);

      expect(debugLogSpy).not.toHaveBeenCalledWith(
        `[AgentRegistry] Overriding agent 'MockAgent'`,
      );
    });

    // 【補足】100 件の登録を Promise.all で並行に走らせても、取りこぼしなく全件登録されることの確認。
    // registerAgent は内部で await（モデル検査）を挟むため、並行実行時の競合が無いかを見ている。
    it('should handle bulk registrations correctly', async () => {
      const promises = Array.from({ length: 100 }, (_, i) =>
        registry.testRegisterAgent({
          ...MOCK_AGENT_V1,
          name: `Agent${i}`,
        }),
      );

      await Promise.all(promises);
      expect(registry.getAllDefinitions()).toHaveLength(100);
    });
  });

  // 【補足】reload(): 設定やファイルの変更後にエージェント一覧を作り直す処理の検証。
  // ファイル由来の定義は捨てて読み直す一方、CLI フラグや SDK から注入された定義は
  // 重複させず・失わずに再登録する必要がある。
  describe('reload', () => {
    // 【補足】既存の登録をクリアして、リソースのスナップショットから読み直し、
    // 完了後に「エージェント一覧が更新された」イベント（emitAgentsRefreshed）を出すことの確認。
    it('should clear existing agents and reload from the resource snapshot', async () => {
      const config = makeMockedConfig({ enableAgents: true });
      const registry = new TestableAgentRegistry(config);

      const initialAgent = { ...MOCK_AGENT_V1, name: 'InitialAgent' };
      await registry.testRegisterAgent(initialAgent);
      expect(registry.getDefinition('InitialAgent')).toBeDefined();

      vi.spyOn(config, 'getResourceAgentDefinitions').mockReturnValue([
        resourceAgent('NewAgent', 'new agent', 'project'),
      ]);

      const emitSpy = vi.spyOn(coreEvents, 'emitAgentsRefreshed');

      await registry.reload();

      expect(registry.getDefinition('InitialAgent')).toBeUndefined();
      expect(registry.getDiscoveredDefinition('InitialAgent')).toBeUndefined();
      expect(registry.getDefinition('NewAgent')).toBeDefined();
      expect(registry.getDiscoveredDefinition('NewAgent')).toBeDefined();
      expect(emitSpy).toHaveBeenCalled();
    });

    // 【補足】--agents フラグ（inlineAgentsJson）で渡した定義が、reload を繰り返しても 1 件のままであること。
    it('should not duplicate --agents flag agents across reloads', async () => {
      const config = makeMockedConfig({
        enableAgents: true,
        inlineAgentsJson: JSON.stringify({
          reviewer: {
            description: '检查代码',
            prompt: '你负责检查代码质量',
          },
        }),
      });
      const registry = new TestableAgentRegistry(config);
      await registry.initialize();

      const flagEntries = () =>
        registry
          .getAllDiscoveredDefinitions()
          .filter((agent) => agent.metadata?.source === 'flag');

      expect(flagEntries()).toHaveLength(1);

      await registry.reload();
      await registry.reload();

      expect(flagEntries()).toHaveLength(1);
      expect(registry.getDefinition('reviewer')?.metadata?.source).toBe('flag');
    });

    // 【補足】registerSdkAgents で SDK から注入した定義は、reload 後も 1 件だけ再登録される（source は 'flag' 扱い）。
    it('should re-register SDK-injected agents after reload', async () => {
      const config = makeMockedConfig({ enableAgents: true });
      const registry = new TestableAgentRegistry(config);
      await registry.initialize();

      const sdkAgent: AgentDefinition = {
        ...MOCK_AGENT_V1,
        name: 'SdkAgent',
        description: 'SDK injected agent',
      };
      const result = await registry.registerSdkAgents([sdkAgent]);
      expect(result.registered).toEqual(['SdkAgent']);

      await registry.reload();

      expect(registry.getDefinition('SdkAgent')).toBeDefined();
      const sdkEntries = registry
        .getAllDiscoveredDefinitions()
        .filter((agent) => agent.name === 'SdkAgent');
      expect(sdkEntries).toHaveLength(1);
      expect(sdkEntries[0].metadata?.source).toBe('flag');
    });

    // 【補足】同名の SDK 定義の登録が失敗した（modelConfig が無く例外になる）場合、既存の定義は壊されず残り、
    // reload を繰り返しても失敗した定義に置き換わらないことの確認。
    it('should preserve the previous SDK agent when a same-name registration throws', async () => {
      const config = makeMockedConfig({ enableAgents: true });
      const registry = new TestableAgentRegistry(config);
      await registry.initialize();
      await registry.registerSdkAgents([MOCK_AGENT_V1]);

      const result = await registry.registerSdkAgents([
        {
          ...MOCK_AGENT_V2,
          modelConfig: undefined,
        } as unknown as AgentDefinition,
      ]);
      expect(result.registered).toEqual([]);
      expect(result.failed).toHaveLength(1);
      expect(registry.getDefinition('MockAgent')?.description).toBe(
        MOCK_AGENT_V1.description,
      );

      await registry.reload();
      await registry.reload();

      expect(registry.getDefinition('MockAgent')?.description).toBe(
        MOCK_AGENT_V1.description,
      );
    });

    // 【補足】同名の SDK 定義を 2 回注入した場合、発見済み一覧には両方が登録順に残り、
    // 有効な定義は最後に登録したもの（V2）になる。この順序が reload 後も変わらないことを確認する。
    it('should preserve same-name SDK definitions in registration order across reloads', async () => {
      const config = makeMockedConfig({ enableAgents: true });
      const registry = new TestableAgentRegistry(config);
      await registry.initialize();
      await registry.registerSdkAgents([MOCK_AGENT_V1]);
      await registry.registerSdkAgents([MOCK_AGENT_V2]);

      const descriptions = () =>
        registry
          .getAllDiscoveredDefinitions()
          .filter((agent) => agent.name === 'MockAgent')
          .map((agent) => agent.description);
      const expected = [MOCK_AGENT_V1.description, MOCK_AGENT_V2.description];
      expect(descriptions()).toEqual(expected);

      await registry.reload();
      expect(descriptions()).toEqual(expected);
      await registry.reload();
      expect(descriptions()).toEqual(expected);
      expect(registry.getDefinition('MockAgent')?.description).toBe(
        MOCK_AGENT_V2.description,
      );
    });

    // 【補足】experimental: true（実験的機能で既定では無効）の SDK 定義は有効一覧に入らず、同名の有効な
    // 定義（V1）が代わりに使われる（フォールバック）。ただし発見済み一覧には両方が残っているので、
    // 後から設定で有効化して reload すると、その定義（V2）に切り替わることを確認する。
    it('should retain disabled SDK definitions and the enabled same-name fallback across reloads', async () => {
      const config = makeMockedConfig({ enableAgents: true });
      const registry = new TestableAgentRegistry(config);
      await registry.initialize();
      const disabledAgent = { ...MOCK_AGENT_V2, experimental: true };
      const result = await registry.registerSdkAgents([
        MOCK_AGENT_V1,
        disabledAgent,
      ]);
      expect(result.registered).toEqual(['MockAgent']);
      expect(result.failed).toHaveLength(1);

      await registry.reload();
      await registry.reload();

      expect(registry.getDefinition('MockAgent')?.description).toBe(
        MOCK_AGENT_V1.description,
      );
      expect(
        registry
          .getAllDiscoveredDefinitions()
          .filter((agent) => agent.name === 'MockAgent')
          .map((agent) => agent.description),
      ).toEqual([MOCK_AGENT_V1.description, MOCK_AGENT_V2.description]);

      vi.spyOn(config, 'getAgentsSettings').mockReturnValue({
        overrides: { MockAgent: { enabled: true } },
      });
      await registry.reload();
      expect(registry.getDefinition('MockAgent')?.description).toBe(
        MOCK_AGENT_V2.description,
      );
    });
  });

  // 【補足】モデル変更イベント（CoreEvent.ModelChanged）を受けたときの再計算（refreshAgents）の検証。
  // 発見済み一覧（discoveredList: 無効化・上書きされたものも含む全定義）が重複したり欠けたりしないこと、
  // モデル 'inherit'（親と同じモデルを使う）が登録時点の具体的なモデル名に固定されないことを確認する。
  describe('inheritance and refresh', () => {
    // 【補足】モデル変更後の再計算で、発見済み一覧の件数が増えない（重複登録されない）ことの確認。
    it('should not duplicate discoveredList entries on model change refresh', async () => {
      const config = makeMockedConfig({
        model: 'initial-model',
        enableAgents: true,
      });
      const registry = new TestableAgentRegistry(config);

      // Register a project agent manually (simulating a loaded project agent)
      // プロジェクトのエージェントを手動で登録する（読み込まれたプロジェクトエージェントを模擬）
      const projectAgent: AgentDefinition = {
        ...MOCK_AGENT_V1,
        name: 'ProjectAgent',
        description: 'A project agent',
        metadata: { source: 'project' },
      };
      await registry.initialize();
      await registry.testRegisterAgent(projectAgent);

      const countBefore = registry.getAllDiscoveredDefinitions().length;

      // Trigger model change which calls refreshAgents()
      // モデル変更を発生させる（これにより refreshAgents() が呼ばれる）
      vi.spyOn(config, 'getModel').mockReturnValue('new-model');
      coreEvents.emit(CoreEvent.ModelChanged, {
        sessionId: 'test-session',
        model: 'new-model',
      });

      await vi.waitFor(() => {
        // Wait for the async refreshAgents to complete
        // 非同期の refreshAgents の完了を待つ
        const countAfter = registry.getAllDiscoveredDefinitions().length;
        expect(countAfter).toBe(countBefore);
      });
    });

    // 【補足】同名のプロジェクト版に隠された（shadowed）個人用エージェントも、発見済み一覧には残り続けることの確認。
    // /agents 画面で「隠されている定義」も表示できるようにするため。
    it('should preserve shadowed personal agents in discoveredList after model change refresh', async () => {
      const config = makeMockedConfig({
        model: 'initial-model',
        enableAgents: true,
      });
      const registry = new TestableAgentRegistry(config);
      await registry.initialize();

      // Register a user agent, then a project agent with the same name.
      // The project agent overwrites the user one in the active map,
      // but both should appear in discoveredList.
      //
      // 日本語
      // ユーザーのエージェントを登録し、続けて同名のプロジェクトのエージェントを登録する。
      // 有効な一覧ではプロジェクト版がユーザー版を上書きするが、discoveredList には両方が現れるべき。
      const personalAgent: AgentDefinition = {
        ...MOCK_AGENT_V1,
        name: 'SameName',
        description: 'Personal version',
        metadata: { source: 'user' },
      };
      const projectAgent: AgentDefinition = {
        ...MOCK_AGENT_V1,
        name: 'SameName',
        description: 'Project version',
        metadata: { source: 'project' },
      };
      await registry.testRegisterAgent(personalAgent);
      await registry.testRegisterAgent(projectAgent);

      // Both versions should be in discoveredList
      // 両方のバージョンが discoveredList にあるはず
      const beforeRefresh = registry
        .getAllDiscoveredDefinitions()
        .filter((d) => d.name === 'SameName');
      expect(beforeRefresh).toHaveLength(2);
      expect(beforeRefresh.map((d) => d.metadata?.source)).toEqual([
        'user',
        'project',
      ]);

      // Trigger model change → refreshAgents()
      // モデル変更を発生させる → refreshAgents()
      vi.spyOn(config, 'getModel').mockReturnValue('new-model');
      coreEvents.emit(CoreEvent.ModelChanged, {
        sessionId: 'test-session',
        model: 'new-model',
      });

      await vi.waitFor(() => {
        const sameNameEntries = registry
          .getAllDiscoveredDefinitions()
          .filter((d) => d.name === 'SameName');
        expect(sameNameEntries).toHaveLength(2);
        expect(sameNameEntries.map((d) => d.metadata?.source)).toEqual([
          'user',
          'project',
        ]);
      });

      // The active agent should be the project version (last registered wins)
      // 有効なエージェントはプロジェクト版のはず（最後に登録したものが勝つ）
      expect(registry.getDefinition('SameName')?.metadata?.source).toBe(
        'project',
      );
    });

    // 【補足】'inherit' は登録時に現在のモデル名へ置き換えず、実行時まで 'inherit' のまま保持する。
    // 置き換えてしまうと、後でユーザーがモデルを切り替えてもサブエージェントが古いモデルで動いてしまう。
    it('should keep "inherit" unresolved until agent execution', async () => {
      const config = makeMockedConfig({ model: 'current-model' });
      const registry = new TestableAgentRegistry(config);

      const agent: AgentDefinition = {
        ...MOCK_AGENT_V1,
        modelConfig: { ...MOCK_AGENT_V1.modelConfig, model: 'inherit' },
      };

      await registry.testRegisterAgent(agent);

      expect(registry.getDefinition(agent.name)?.modelConfig.model).toBe(
        'inherit',
      );
    });

    it('should not bind inherited agents to a changed CLI base model', async () => {
      const config = makeMockedConfig({ model: 'initial-model' });
      const registry = new TestableAgentRegistry(config);
      await registry.initialize();

      const agent: AgentDefinition = {
        ...MOCK_AGENT_V1,
        name: 'InheritingAgent',
        modelConfig: { ...MOCK_AGENT_V1.modelConfig, model: 'inherit' },
      };

      await registry.testRegisterAgent(agent);

      // Change model and emit event
      // モデルを変更してイベントを発火する
      vi.spyOn(config, 'getModel').mockReturnValue('new-model');
      coreEvents.emit(CoreEvent.ModelChanged, {
        sessionId: 'test-session',
        model: 'new-model',
      });

      await vi.waitFor(() => {
        expect(
          registry.getDefinition('InheritingAgent')?.modelConfig.model,
        ).toBe('inherit');
      });
    });
  });

  // 【補足】取得系メソッドの検証。getDefinition / getAllDefinitions / getAllAgentNames は「有効な」定義だけ、
  // getDiscoveredDefinition / getAllDiscoveredAgentNames は設定で無効化されたものも含む「発見済み」定義を返す。
  describe('accessors', () => {
    const ANOTHER_AGENT: AgentDefinition = {
      ...MOCK_AGENT_V1,
      name: 'AnotherAgent',
    };

    beforeEach(async () => {
      await registry.testRegisterAgent(MOCK_AGENT_V1);
      await registry.testRegisterAgent(ANOTHER_AGENT);
    });

    it('getDefinition should return the correct definition', () => {
      expect(registry.getDefinition('MockAgent')).toMatchObject(MOCK_AGENT_V1);
      expect(registry.getDefinition('AnotherAgent')).toMatchObject(
        ANOTHER_AGENT,
      );
    });

    it('getDefinition should return undefined for unknown agents', () => {
      expect(registry.getDefinition('NonExistentAgent')).toBeUndefined();
    });

    it('getAllDefinitions should return all registered definitions', () => {
      const all = registry.getAllDefinitions();
      expect(all).toHaveLength(2);
      expect(all).toEqual(
        expect.arrayContaining([
          expect.objectContaining(MOCK_AGENT_V1),
          expect.objectContaining(ANOTHER_AGENT),
        ]),
      );
    });

    it('getAllDiscoveredAgentNames should return all names including disabled ones', async () => {
      const configWithDisabled = makeMockedConfig({
        agents: {
          overrides: {
            DisabledAgent: { enabled: false },
          },
        },
      });
      const registryWithDisabled = new TestableAgentRegistry(
        configWithDisabled,
      );

      const enabledAgent = { ...MOCK_AGENT_V1, name: 'EnabledAgent' };
      const disabledAgent = { ...MOCK_AGENT_V1, name: 'DisabledAgent' };

      await registryWithDisabled.testRegisterAgent(enabledAgent);
      await registryWithDisabled.testRegisterAgent(disabledAgent);

      const discoveredNames = registryWithDisabled.getAllDiscoveredAgentNames();
      expect(discoveredNames).toContain('EnabledAgent');
      expect(discoveredNames).toContain('DisabledAgent');
      expect(discoveredNames).toHaveLength(2);

      const activeNames = registryWithDisabled.getAllAgentNames();
      expect(activeNames).toContain('EnabledAgent');
      expect(activeNames).not.toContain('DisabledAgent');
      expect(activeNames).toHaveLength(1);
    });

    it('getDiscoveredDefinition should return the definition for a disabled agent', async () => {
      const configWithDisabled = makeMockedConfig({
        agents: {
          overrides: {
            DisabledAgent: { enabled: false },
          },
        },
      });
      const registryWithDisabled = new TestableAgentRegistry(
        configWithDisabled,
      );

      const disabledAgent = {
        ...MOCK_AGENT_V1,
        name: 'DisabledAgent',
        description: 'I am disabled',
      };

      await registryWithDisabled.testRegisterAgent(disabledAgent);

      expect(
        registryWithDisabled.getDefinition('DisabledAgent'),
      ).toBeUndefined();

      const discovered =
        registryWithDisabled.getDiscoveredDefinition('DisabledAgent');
      expect(discovered).toBeDefined();
      expect(discovered?.description).toBe('I am disabled');
    });
  });

  // 【補足】settings の agents.overrides（エージェントごとの上書き設定）の検証。
  // 無効化（enabled: false）、runConfig / modelConfig の部分上書き（指定していない項目は元の定義の値を残す深いマージ）、
  // そして定義オブジェクトの getter（遅延評価）を上書き適用時に壊さないことを確認する。
  describe('overrides', () => {
    it('should skip registration if agent is disabled in settings', async () => {
      const config = makeMockedConfig({
        agents: {
          overrides: {
            MockAgent: { enabled: false },
          },
        },
      });
      const registry = new TestableAgentRegistry(config);

      await registry.testRegisterAgent(MOCK_AGENT_V1);

      expect(registry.getDefinition('MockAgent')).toBeUndefined();
    });

    it('should merge runConfig overrides', async () => {
      const config = makeMockedConfig({
        agents: {
          overrides: {
            MockAgent: {
              runConfig: { maxTurns: 50 },
            },
          },
        },
      });
      const registry = new TestableAgentRegistry(config);

      await registry.testRegisterAgent(MOCK_AGENT_V1);

      const def = registry.getDefinition('MockAgent') as LocalAgentDefinition;
      expect(def.runConfig?.maxTurns).toBe(50);
      expect(def.runConfig?.maxTimeMinutes).toBe(
        MOCK_AGENT_V1.runConfig?.maxTimeMinutes,
      );
    });

    it('should apply modelConfig overrides', async () => {
      const config = makeMockedConfig({
        agents: {
          overrides: {
            MockAgent: {
              modelConfig: {
                model: 'overridden-model',
                generateContentConfig: {
                  temperature: 0.5,
                },
              },
            },
          },
        },
      });
      const registry = new TestableAgentRegistry(config);

      await registry.testRegisterAgent(MOCK_AGENT_V1);

      const resolved = registry.getDefinition('MockAgent')!.modelConfig;

      expect(resolved.model).toBe('overridden-model');
      expect(resolved.generateContentConfig?.temperature).toBe(0.5);
      // topP should still be MOCK_AGENT_V1.modelConfig.top_p (1) because we merged
      // マージしているので、topP は MOCK_AGENT_V1.modelConfig.top_p の値（1）のままのはず
      // 【注意: 実装との差異】実際のプロパティ名は top_p ではなく generateContentConfig.topP。
      expect(resolved.generateContentConfig?.topP).toBe(1);
    });

    // 【補足】ネストした thinkingConfig も深くマージされ、上書きしていない includeThoughts は残り、
    // thinkingBudget だけ 16384 に置き換わることの確認。さらに、effort: 'low' の定義でも
    // 上書き後の予算（16384）に基づいて解決済み推論設定が再計算され、reasoningEffort が 'high' になる
    // 【推測】（明示的な予算の上書きが effort より優先され、予算の大きさから推論レベルが決まる）。
    it('should deep merge generateContentConfig (e.g. thinkingConfig)', async () => {
      const config = makeMockedConfig({
        agents: {
          overrides: {
            MockAgent: {
              modelConfig: {
                generateContentConfig: {
                  thinkingConfig: {
                    thinkingBudget: 16384,
                  },
                },
              },
            },
          },
        },
      });
      const registry = new TestableAgentRegistry(config);

      const effortAgent: LocalAgentDefinition = {
        ...MOCK_AGENT_V1,
        effort: 'low',
      };
      await registry.testRegisterAgent(effortAgent);

      const resolved = registry.getDefinition('MockAgent')!.modelConfig;

      expect(resolved.generateContentConfig?.thinkingConfig).toEqual({
        includeThoughts: true, // Preserved from the agent definition （エージェント定義の値が残る）
        thinkingBudget: 16384, // Overridden （上書きされた値）
      });
      const registered = registry.getDefinition(
        'MockAgent',
      ) as LocalAgentDefinition;
      expect(registered).toMatchObject({
        effort: 'low',
      });
      expect(registered[RESOLVED_AGENT_REASONING]).toEqual({
        thinkingBudget: 16384,
        reasoningEffort: 'high',
      });
    });

    // 【補足】toolConfig を getter（アクセスされたときに初めて値を計算するプロパティ）で定義している場合、
    // 上書き適用時にスプレッド構文などで getter を評価してしまわないことの確認。
    // 組み込みエージェントは、ツール一覧を実行時の状態に応じて遅延計算するためにこの形を使う【推測】。
    it('should preserve lazy getters when applying overrides', async () => {
      let getterCalled = false;
      const agentWithGetter: LocalAgentDefinition = {
        ...MOCK_AGENT_V1,
        name: 'GetterAgent',
        get toolConfig() {
          getterCalled = true;
          return { tools: ['lazy-tool'] };
        },
      };

      const config = makeMockedConfig({
        agents: {
          overrides: {
            GetterAgent: {
              runConfig: { maxTurns: 100 },
            },
          },
        },
      });
      const registry = new TestableAgentRegistry(config);

      await registry.testRegisterAgent(agentWithGetter);

      const registeredDef = registry.getDefinition(
        'GetterAgent',
      ) as LocalAgentDefinition;

      expect(registeredDef.runConfig?.maxTurns).toBe(100);
      expect(getterCalled).toBe(false); // Getter should not have been called yet （まだ getter は呼ばれていないはず）
      expect(registeredDef.toolConfig?.tools).toEqual(['lazy-tool']);
      expect(getterCalled).toBe(true); // Getter should have been called now （ここで初めて getter が呼ばれたはず）
    });
  });
});
