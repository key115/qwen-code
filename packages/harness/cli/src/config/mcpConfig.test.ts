/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: config.ts の loadCliConfig() が MCP サーバー一覧を組み立てる処理のテスト。
// MCP サーバーの定義元は複数あり、優先順位とフィルタリングを検証する:
//   - 設定ファイル（user / project / local）の mcpServers、プロジェクト直下の .mcp.json
//   - 環境変数 ENV_MCP_CONFIG（JSON 文字列またはファイルパス）
//   - CLI 引数 --mcp-config（複数指定可。後のものが優先）、--strict-mcp-config（明示指定以外を無視）、
//     --allow-plugin-mcp（strict でもプラグイン提供の MCP は許可）
//   - ACP クライアント（エディタ連携）や外部ホストが実行時に追加する dynamic サーバー
// 加えて、プロジェクト MCP の承認ポリシー（モード別）と refreshMcpServersFromDisk()（`/mcp refresh` 相当）を確認する。
// fs / os をモックし、実ファイルを読まずに readFileSyncMock の戻り値でファイル内容を与える。
import { createLoadedSettings as createCliLoadedSettings } from './settings.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type * as os from 'node:os';
import * as path from 'node:path';
import type * as ServerConfig from '@qwen-code/core';
import { createTestPermissionManager } from '../test-utils/permissionManager.js';
import {
  ENV_MCP_CONFIG,
  loadCliConfig as baseLoadCliConfig,
  refreshMcpServersFromDisk,
  getPendingProjectMcpServers,
  type CliArgs,
  type LoadCliConfigOptions,
} from './config.js';
import type { LoadedSettings} from './settings.js';
import { SettingScope, type Settings } from './settings.js';
import { clearProjectMcpJsonCache } from './mcp/projectMcpJson.js';

// 【補足】本物の loadCliConfig をラップし、権限マネージャー（permissionManager）を省略可能にしたテスト用版。
// Omit<T, K> は T から K を除いた型、`&` は型の合成（交差型）。Parameters<typeof f>[0] は f の第 1 引数の型。
const loadCliConfig = (
  settings: Parameters<typeof baseLoadCliConfig>[0],
  sessionId: string,
  argv: Parameters<typeof baseLoadCliConfig>[2],
  options: Omit<LoadCliConfigOptions, 'permissionManager'> & {
    permissionManager?: LoadCliConfigOptions['permissionManager'];
  },
) =>
  baseLoadCliConfig(settings, sessionId, argv, {
    permissionManager: createTestPermissionManager(),
    ...options,
  });

// 【補足】user / project / local の設定内容から LoadedSettings を作るヘルパー。最後の true は「フォルダー信頼済み」。
// settings（実行時の値）と originalSettings（ディスク上の値）に同じオブジェクトを使う簡略版。
function createLoadedSettings(
  user: Settings = {},
  project: Settings = {},
  local: Settings = {},
): LoadedSettings {
  const settingsFile = (settings: Settings) => ({
    path: '',
    settings,
    originalSettings: settings,
  });
  return createCliLoadedSettings(
    settingsFile(user),
    settingsFile(project),
    settingsFile(local),
    true,
  );
}

// --- fs mock: track readFileSync calls per path ---
// --- fs モック：パスごとに readFileSync の呼び出しを記録する ---
const { readFileSyncMock } = vi.hoisted(() => ({
  readFileSyncMock: vi.fn(),
}));

// 【補足】fs モジュールの差し替え。readFileSync はテストごとに内容を決めるモック、existsSync / statSync は
// mockPaths に登録したパスだけを「存在するディレクトリ」と答える。writeFileSync は何もしない（ディスクを汚さない）。
// realpathSync は渡されたパスをそのまま返す（シンボリックリンク解決を無効化）。
vi.mock('fs', async (importOriginal) => {
  const actualFs = await importOriginal<typeof import('fs')>();
  const pathMod = await import('node:path');
  const mockHome = pathMod.resolve(pathMod.sep, 'mock', 'home', 'user');
  const MOCK_CWD1 = process.cwd();
  const MOCK_CWD2 = pathMod.resolve(pathMod.sep, 'home', 'user', 'project');

  const mockPaths = new Set([
    MOCK_CWD1,
    MOCK_CWD2,
    pathMod.resolve(pathMod.sep, 'cli', 'path1'),
    pathMod.resolve(pathMod.sep, 'settings', 'path1'),
    pathMod.join(mockHome, 'settings', 'path2'),
    pathMod.join(MOCK_CWD2, 'cli', 'path2'),
    pathMod.join(MOCK_CWD2, 'settings', 'path3'),
  ]);

  return {
    ...actualFs,
    readFileSync: readFileSyncMock,
    mkdirSync: vi.fn((p: unknown) => {
      mockPaths.add(String(p));
    }),
    writeFileSync: vi.fn(),
    existsSync: vi.fn((p: unknown) => mockPaths.has(String(p))),
    statSync: vi.fn((p: unknown) => {
      if (mockPaths.has(String(p))) {
        return { isDirectory: () => true } as unknown as import('fs').Stats;
      }
      return actualFs.statSync(p as string);
    }),
    realpathSync: vi.fn((p: unknown) => p),
  };
});

// 【補足】ホームディレクトリを /mock/home/user に固定し、実ユーザーの ~/.qwen を読まないようにする。
vi.mock('os', async (importOriginal) => {
  const actualOs = await importOriginal<typeof os>();
  return {
    ...actualOs,
    homedir: vi.fn(() => path.resolve(path.sep, 'mock', 'home', 'user')),
  };
});

vi.mock('read-package-up', () => ({
  readPackageUp: vi.fn(() =>
    Promise.resolve({ packageJson: { version: 'test-version' } }),
  ),
}));

// 【補足】フォルダー信頼の判定を常に「信頼済み」にする（プロジェクト設定が隠されないように）。
vi.mock('./trustedFolders.js', () => ({
  isWorkspaceTrusted: vi.fn(() => ({ isTrusted: true, source: 'file' })),
}));



vi.mock('../utils/exitCli.js', () => ({
  exitCli: vi.fn(),
}));

// 【補足】core の実体を使いつつ、.env 読み込み（loadEnvironment）を無効化し、ファイルフィルタリングの既定値を固定する。
// isHeadlessMode を true にして、既定ではヘッドレス（非対話）モードとして動かす。
vi.mock('@qwen-code/core', async () => {
  const actualServer = await vi.importActual<typeof ServerConfig>(
    '@qwen-code/core',
  );
  return {
    ...actualServer,
    loadEnvironment: vi.fn(),
    DEFAULT_MEMORY_FILE_FILTERING_OPTIONS: {
      respectGitIgnore: false,
      respectBrandIgnore: true,
      customIgnoreFilePaths: [],
    },
    DEFAULT_FILE_FILTERING_OPTIONS: {
      respectGitIgnore: true,
      respectBrandIgnore: true,
      customIgnoreFilePaths: [],
    },
    getAdminErrorMessage: vi.fn(
      () => 'Bypass permissions mode is disabled by settings.',
    ),
    isHeadlessMode: vi.fn(() => true),
  };
});

// 【補足】テストで書き換えるグローバル状態（argv、TTY 判定、環境変数）の元の値を退避しておく。
const originalArgv = process.argv;
const originalStdoutIsTTY = process.stdout.isTTY;
const originalStdinIsTTY = process.stdin.isTTY;
const originalMcpConfig = process.env[ENV_MCP_CONFIG];

// 【補足】各テスト前に環境変数・fs モック・.mcp.json キャッシュを初期化し、stdin/stdout を TTY（端末）扱いにする。
// Object.defineProperty は読み取り専用に近いプロパティ（isTTY）を強制的に書き換えるための手段。
beforeEach(() => {
  delete process.env[ENV_MCP_CONFIG];
  readFileSyncMock.mockReset();
  clearProjectMcpJsonCache();

  Object.defineProperty(process.stdout, 'isTTY', {
    value: true,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(process.stdin, 'isTTY', {
    value: true,
    configurable: true,
    writable: true,
  });
});

afterEach(() => {
  process.argv = originalArgv;
  if (originalMcpConfig !== undefined) {
    process.env[ENV_MCP_CONFIG] = originalMcpConfig;
  } else {
    delete process.env[ENV_MCP_CONFIG];
  }
  Object.defineProperty(process.stdout, 'isTTY', {
    value: originalStdoutIsTTY,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(process.stdin, 'isTTY', {
    value: originalStdinIsTTY,
    configurable: true,
    writable: true,
  });
  vi.restoreAllMocks();
});

// 【補足】MCP の定義元を CLI 引数・環境変数で制御するテスト群。
describe('--mcp-config and --strict-mcp-config', () => {
  const cwd = process.cwd();

  // 【補足】CliArgs（CLI 引数の解析結果）の既定値を作り、テストごとに必要な項目だけ上書きするヘルパー。
  function makeArgv(overrides: Partial<CliArgs> = {}): CliArgs {
    return {
      query: undefined,
      model: undefined,
      debug: undefined,
      prompt: 'test',
      promptInteractive: undefined,
      permissionMode: undefined,
      allowedMcpServerNames: undefined,
      tools: undefined,
      extensions: undefined,
      listExtensions: undefined,
      resume: undefined,
      listSessions: undefined,
      listModels: undefined,
      deleteSession: undefined,
      addDir: undefined,
      screenReader: undefined,
      alternateBuffer: undefined,
      outputFormat: undefined,
      inputFormat: undefined,
      fakeResponses: undefined,
      recordResponses: undefined,
      rawOutput: undefined,
      acceptRawOutputRisk: undefined,
      ...overrides,
    };
  }

  // 【補足】--mcp-config の相対パスは cwd を基準に解決して読み込まれること。strict でなければ設定ファイル由来や
  // プラグイン由来の MCP も有効のまま（getMcpSettingsSourcesEnabled / getPluginMcpServersEnabled が true）。
  it('should load MCP servers from a single --mcp-config file', async () => {
    const externalServers: Record<string, ServerConfig.MCPServerConfig> = {
      externalServer: {
        command: 'npx',
        args: ['-y', '@mcp/external'],
        trust: false,
      },
    };
    const resolvedPath = path.resolve(cwd, 'mcp-servers.json');
    readFileSyncMock.mockImplementation((p: string) => {
      if (p === resolvedPath) {
        return JSON.stringify({ mcpServers: externalServers });
      }
      throw new Error(`ENOENT: no such file: ${p}`);
    });

    const settings = createLoadedSettings({
      mcpServers: {},
    });
    const argv = makeArgv({ mcpConfig: ['mcp-servers.json'] });
    const config = await loadCliConfig(settings, 'test-session', argv, { cwd });

    const servers = config.getMcpServers() ?? {};
    expect(servers).toHaveProperty('externalServer');
    expect(servers['externalServer']?.command).toBe('npx');
    expect(config.getMcpSettingsSourcesEnabled()).toBe(true);
    expect(config.getPluginMcpServersEnabled()).toBe(true);
  });

  // 【補足】複数ファイル指定では同名サーバーを後のファイルの定義で丸ごと置き換え、他は合成する。
  it('should merge servers from multiple --mcp-config files (later overrides earlier)', async () => {
    const file1Servers: Record<string, ServerConfig.MCPServerConfig> = {
      serverA: { command: 'cmd-a-v1', trust: false },
      serverB: { command: 'cmd-b', trust: false },
    };
    const file2Servers: Record<string, ServerConfig.MCPServerConfig> = {
      serverA: { command: 'cmd-a-v2', trust: true },
      serverC: { command: 'cmd-c', trust: false },
    };
    const resolved1 = path.resolve(cwd, 'file1.json');
    const resolved2 = path.resolve(cwd, 'file2.json');

    readFileSyncMock.mockImplementation((p: string) => {
      if (p === resolved1) return JSON.stringify({ mcpServers: file1Servers });
      if (p === resolved2) return JSON.stringify({ mcpServers: file2Servers });
      throw new Error(`ENOENT: no such file: ${p}`);
    });

    const settings = createLoadedSettings({ mcpServers: {} });
    const argv = makeArgv({ mcpConfig: ['file1.json', 'file2.json'] });
    const config = await loadCliConfig(settings, 'test-session', argv, { cwd });

    const servers = config.getMcpServers() ?? {};
    // serverA from file2 should override file1
    // file2 の serverA が file1 の値より優先される。
    expect(servers['serverA']?.command).toBe('cmd-a-v2');
    expect(servers['serverA']?.trust).toBe(true);
    // serverB from file1 preserved
    // file1 の serverB は維持される。
    expect(servers['serverB']?.command).toBe('cmd-b');
    // serverC from file2
    // serverC は file2 に由来する。
    expect(servers['serverC']?.command).toBe('cmd-c');
  });

  // skip: 现存失败 （訳: skip の理由 = 現時点で失敗しているため）
  // 【補足】（現在スキップ中）通常モードでは設定ファイルの mcpServers の上に --mcp-config を重ねる、という想定の仕様。
  it.skip('should merge --mcp-config on top of settings mcpServers in normal mode', async () => {
    const settingsServers: Record<string, ServerConfig.MCPServerConfig> = {
      settingsServer: { command: 'from-settings', trust: false },
      sharedServer: { command: 'settings-version', trust: false },
    };
    const externalServers: Record<string, ServerConfig.MCPServerConfig> = {
      sharedServer: { command: 'external-version', trust: true },
      externalOnly: { command: 'ext-only', trust: false },
    };
    const resolvedPath = path.resolve(cwd, 'external.json');
    readFileSyncMock.mockImplementation((p: string) => {
      if (p === resolvedPath)
        return JSON.stringify({ mcpServers: externalServers });
      return '{}';
    });

    const settings = createLoadedSettings({
      mcpServers: settingsServers,
    });
    const argv = makeArgv({ mcpConfig: ['external.json'] });
    const config = await loadCliConfig(settings, 'test-session', argv, {
      cwd,
    });

    const servers = config.getMcpServers() ?? {};
    // settingsServer preserved from settings
    // 設定由来の settingsServer は維持される。
    expect(servers['settingsServer']?.command).toBe('from-settings');
    // sharedServer overridden by external
    // sharedServer は外部の定義で上書きされる。
    expect(servers['sharedServer']?.command).toBe('external-version');
    // externalOnly added
    // externalOnly を追加する。
    expect(servers['externalOnly']?.command).toBe('ext-only');
  });

  // skip: 现存失败 （訳: skip の理由 = 現時点で失敗しているため）
  // 【補足】（現在スキップ中）環境変数 ENV_MCP_CONFIG の JSON 文字列を設定ファイルの定義の上に重ねる、という想定の仕様。
  it.skip('should merge ENV_MCP_CONFIG on top of settings mcpServers', async () => {
    const settingsServers: Record<string, ServerConfig.MCPServerConfig> = {
      settingsServer: { command: 'from-settings', trust: false },
      sharedServer: { command: 'settings-version', trust: false },
    };
    const envServers: Record<string, ServerConfig.MCPServerConfig> = {
      sharedServer: { command: 'env-version', trust: true },
      envOnly: { command: 'env-only', trust: false },
    };
    process.env[ENV_MCP_CONFIG] = JSON.stringify({
      mcpServers: envServers,
    });

    const settings = createLoadedSettings({
      mcpServers: settingsServers,
    });
    const argv = makeArgv();
    const config = await loadCliConfig(settings, 'test-session', argv, {
      cwd,
    });

    const servers = config.getMcpServers() ?? {};
    expect(servers['settingsServer']?.command).toBe('from-settings');
    expect(servers['sharedServer']?.command).toBe('env-version');
    expect(servers['sharedServer']?.trust).toBe(true);
    expect(servers['envOnly']?.command).toBe('env-only');
  });

  // 【補足】ENV_MCP_CONFIG が JSON 文字列でなくファイルパスなら、cwd 基準で解決してそのファイルを読む。
  it('should load ENV_MCP_CONFIG from a JSON file path', async () => {
    const envServers: Record<string, ServerConfig.MCPServerConfig> = {
      envFileServer: { command: 'from-env-file', trust: false },
    };
    const resolvedPath = path.resolve(cwd, 'env-mcp.json');
    process.env[ENV_MCP_CONFIG] = 'env-mcp.json';
    readFileSyncMock.mockImplementation((p: string) => {
      if (p === resolvedPath) return JSON.stringify({ mcpServers: envServers });
      throw new Error(`ENOENT: no such file: ${p}`);
    });

    const settings = createLoadedSettings({ mcpServers: {} });
    const argv = makeArgv();
    const config = await loadCliConfig(settings, 'test-session', argv, { cwd });

    const servers = config.getMcpServers() ?? {};
    expect(servers['envFileServer']?.command).toBe('from-env-file');
  });

  // 【補足】優先順位: --mcp-config（CLI 引数）＞ ENV_MCP_CONFIG（環境変数）。同名は CLI 側で置き換え、他は合成する。
  it('should let --mcp-config override ENV_MCP_CONFIG', async () => {
    process.env[ENV_MCP_CONFIG] = JSON.stringify({
      mcpServers: {
        sharedServer: { command: 'env-version', trust: false },
        envOnly: { command: 'env-only', trust: false },
      },
    });

    const cliServers: Record<string, ServerConfig.MCPServerConfig> = {
      sharedServer: { command: 'cli-version', trust: true },
      cliOnly: { command: 'cli-only', trust: false },
    };
    const resolvedPath = path.resolve(cwd, 'cli.json');
    readFileSyncMock.mockImplementation((p: string) => {
      if (p === resolvedPath) return JSON.stringify({ mcpServers: cliServers });
      throw new Error(`ENOENT: no such file: ${p}`);
    });

    const settings = createLoadedSettings({ mcpServers: {} });
    const argv = makeArgv({ mcpConfig: ['cli.json'] });
    const config = await loadCliConfig(settings, 'test-session', argv, { cwd });

    const servers = config.getMcpServers() ?? {};
    expect(servers['sharedServer']?.command).toBe('cli-version');
    expect(servers['sharedServer']?.trust).toBe(true);
    expect(servers['envOnly']?.command).toBe('env-only');
    expect(servers['cliOnly']?.command).toBe('cli-only');
  });

  // 【補足】--strict-mcp-config では明示指定（--mcp-config）のサーバーだけを使い、設定ファイル由来・プラグイン由来を無効にする。
  // 「このファイルに書いたサーバーだけで動かしたい」（CI などの再現性重視）用途を想定。
  it('should ignore settings mcpServers when --strict-mcp-config is used', async () => {
    const settingsServers: Record<string, ServerConfig.MCPServerConfig> = {
      settingsServer: { command: 'from-settings', trust: false },
    };
    const externalServers: Record<string, ServerConfig.MCPServerConfig> = {
      externalServer: { command: 'from-external', trust: false },
    };
    const resolvedPath = path.resolve(cwd, 'strict.json');
    readFileSyncMock.mockImplementation((p: string) => {
      if (p === resolvedPath)
        return JSON.stringify({ mcpServers: externalServers });
      throw new Error(`ENOENT: no such file: ${p}`);
    });

    const settings = createLoadedSettings({
      mcpServers: settingsServers,
    });
    const argv = makeArgv({
      mcpConfig: ['strict.json'],
      strictMcpConfig: true,
    });
    const config = await loadCliConfig(settings, 'test-session', argv, { cwd });

    const servers = config.getMcpServers() ?? {};
    // Settings server should be gone
    // 設定由来のサーバーは残らない想定。
    expect(servers).not.toHaveProperty('settingsServer');
    // Only external server present
    // 外部のサーバーだけが残る。
    expect(servers).toHaveProperty('externalServer');
    expect(servers['externalServer']?.command).toBe('from-external');
    expect(config.getMcpSettingsSourcesEnabled()).toBe(false);
    expect(config.getPluginMcpServersEnabled()).toBe(false);
  });

  // 【補足】strict では .mcp.json も読まない。明示指定のサーバーには scope: 'flag'（CLI 引数由来）が付く。
  it('should ignore .mcp.json when --strict-mcp-config is used', async () => {
    const externalServers: Record<string, ServerConfig.MCPServerConfig> = {
      externalServer: { command: 'from-external', trust: false },
    };
    const projectMcpJson = {
      mcpServers: {
        projectServer: { command: 'from-project-json', trust: false },
      },
    };
    const resolvedPath = path.resolve(cwd, 'strict.json');
    const projectMcpJsonPath = path.resolve(cwd, '.mcp.json');

    readFileSyncMock.mockImplementation((p: string) => {
      if (p === resolvedPath)
        return JSON.stringify({ mcpServers: externalServers });
      if (p === projectMcpJsonPath) return JSON.stringify(projectMcpJson);
      throw new Error(`ENOENT: no such file: ${p}`);
    });

    const settings = createLoadedSettings({
      mcpServers: {
        settingsServer: { command: 'from-settings', trust: false },
      },
    });
    const argv = makeArgv({
      mcpConfig: ['strict.json'],
      strictMcpConfig: true,
    });
    const config = await loadCliConfig(settings, 'test-session', argv, { cwd });

    const servers = config.getMcpServers() ?? {};
    expect(Object.keys(servers)).toEqual(['externalServer']);
    expect(servers['externalServer']?.command).toBe('from-external');
    expect(servers['externalServer']?.scope).toBe('flag');
  });

  // 【補足】strict / allow-plugin の 4 通りの組み合わせで、どの定義元が残るかを表形式で検証する:
  //   - strict=false: user / project / local / .mcp.json（projectJson）/ 明示指定（external）すべてが残り、各 scope が付く
  //   - strict=true : 明示指定だけが残る。プラグイン MCP は --allow-plugin-mcp を付けたときだけ有効
  // '$strictMcpConfig' のような $ 付きの名前は、テスト名にケースの値を埋め込む vitest の書式。
  // mcpConfig にはファイルパスではなく JSON 文字列を直接渡しており、その形式も受け付けることを兼ねて確認している。
  it.each([
    {
      strictMcpConfig: false,
      allowPluginMcp: false,
      pluginEnabled: true,
      serverNames: ['external', 'local', 'project', 'projectJson', 'user'],
    },
    {
      strictMcpConfig: false,
      allowPluginMcp: true,
      pluginEnabled: true,
      serverNames: ['external', 'local', 'project', 'projectJson', 'user'],
    },
    {
      strictMcpConfig: true,
      allowPluginMcp: false,
      pluginEnabled: false,
      serverNames: ['external'],
    },
    {
      strictMcpConfig: true,
      allowPluginMcp: true,
      pluginEnabled: true,
      serverNames: ['external'],
    },
  ])(
    'filters MCP sources with strict=$strictMcpConfig and allow-plugin=$allowPluginMcp',
    async ({ strictMcpConfig, allowPluginMcp, pluginEnabled, serverNames }) => {
      const settingsFile = (name: string, settings: Settings) => ({
        path: path.join(cwd, `${name}.json`),
        settings,
        originalSettings: settings,
      });
      const loadedSettings = createCliLoadedSettings(
        settingsFile('user', {
          mcpServers: { user: { command: 'from-user' } },
          mcp: { enableAllProjectMcpServers: true },
        }),
        settingsFile('project', {
          mcpServers: { project: { command: 'from-project' } },
        }),
        settingsFile('local', {
          mcpServers: { local: { command: 'from-local' } },
        }),
        true,
      );
      readFileSyncMock.mockImplementation((p: string) => {
        if (p === path.join(cwd, '.mcp.json')) {
          return JSON.stringify({
            mcpServers: { projectJson: { command: 'from-project-json' } },
          });
        }
        throw new Error(`ENOENT: no such file: ${p}`);
      });

      const config = await loadCliConfig(
        loadedSettings,
        'test-session',
        makeArgv({
          strictMcpConfig,
          allowPluginMcp,
          mcpConfig: [
            JSON.stringify({
              mcpServers: { external: { command: 'from-explicit-config' } },
            }),
          ],
        }),
        { cwd },
      );

      expect(Object.keys(config.getMcpServers() ?? {}).sort()).toEqual(
        serverNames,
      );
      expect(config.getMcpServers()?.['external']?.scope).toBe('flag');
      if (!strictMcpConfig) {
        expect(config.getMcpServers()).toMatchObject({
          user: { command: 'from-user', scope: 'user' },
          project: { command: 'from-project', scope: 'project' },
          local: { command: 'from-local', scope: 'local' },
          projectJson: { command: 'from-project-json', scope: 'project' },
        });
      }
      expect(config.getPluginMcpServersEnabled()).toBe(pluginEnabled);
    },
  );

  // 【補足】実行モード別のプロジェクト MCP 承認ポリシー（user 設定に承認/拒否リストがある状態）:
  //   - acp（エディタ連携）: 承認・未承認・拒否を問わずすべて読み込む（承認 UI はクライアント側の責務）【推測】
  //   - interactive（対話 TUI）: 承認済み（approved）と user 由来だけ。未承認は TUI で確認を求めるため保留
  //   - headless（非対話）: 拒否（rejected）以外を読み込む（確認できないため、明示拒否のみ除外）
  // 後半では、ACP クライアントが setDynamicMcpServers() で追加したサーバーが、拒否済みのディスク定義と
  // 同名でも優先され、scope: 'dynamic' になることを確認する。
  it.each([
    {
      mode: 'acp',
      expected: [
        'approved',
        'localPending',
        'pending',
        'projectJson',
        'rejected',
        'user',
      ],
    },
    { mode: 'interactive', expected: ['approved', 'user'] },
    {
      mode: 'headless',
      expected: ['approved', 'localPending', 'pending', 'projectJson', 'user'],
    },
  ])(
    'preserves $mode MCP approval policy with explicit settings sources',
    async ({ mode, expected }) => {
      const settingsFile = (settings: Settings) => ({
        path: '',
        settings,
        originalSettings: settings,
      });
      const loadedSettings = createCliLoadedSettings(
        settingsFile({
          mcpServers: { user: { command: 'user-command' } },
          mcp: {
            enabledProjectMcpServers: ['approved'],
            disabledProjectMcpServers: ['rejected'],
          },
        }),
        settingsFile({
          mcpServers: {
            approved: { command: 'approved-command' },
            pending: { command: 'pending-command' },
            rejected: { command: 'rejected-command' },
          },
        }),
        settingsFile({
          mcpServers: { localPending: { command: 'local-command' } },
        }),
        true,
      );
      readFileSyncMock.mockImplementation((p: string) => {
        if (p === path.join(cwd, '.mcp.json')) {
          return JSON.stringify({
            mcpServers: { projectJson: { command: 'json-command' } },
          });
        }
        throw new Error(`ENOENT: no such file: ${p}`);
      });
      const config = await loadCliConfig(
        loadedSettings,
        'mcp-policy',
        makeArgv({
          acp: mode === 'acp',
          promptInteractive: mode === 'interactive' ? 'hello' : undefined,
        }),
        { cwd },
      );
      try {
        expect(Object.keys(config.getMcpServers() ?? {}).sort()).toEqual(
          expected,
        );
        // ACP client injection is a separate bucket and wins even on a name
        // shared with a disk server marked rejected in project settings.
        // ACP クライアントから追加したサーバーは別に管理される。プロジェクト設定で
        // 拒否されたディスク由来のサーバーと同名でも、ACP からの指定を優先する。
        config.setDynamicMcpServers({ rejected: { command: 'client-command' } });
        expect(config.getMcpServers()?.['rejected']?.command).toBe(
          'client-command',
        );
        expect(config.getMcpServers()?.['rejected']?.scope).toBe('dynamic');
      } finally {
        await config.dispose();
      }
    },
  );

  // 【補足】製品ごとの McpManager.validateServerConfig() で不正と判定された .mcp.json のサーバーは、
  // 起動時の読み込み（getDiskMcpServers）・承認待ち一覧（getPendingProjectMcpServers）・
  // 再読み込み（refreshMcpServersFromDisk）のどの経路でも除外されること。経路ごとに検証漏れがないかの確認。
  it('uses the MCP manager rules for project loading, approval, and refresh', async () => {
    const manager = {
      validateServerConfig: vi.fn((server: { description?: string }) => {
        if (server.description === 'reject')
          throw new Error('invalid product endpoint');
      }),
    } as unknown as ServerConfig.McpManager;
    const ordinary = { command: 'ordinary' };
    const invalid = { command: 'never-run', description: 'reject' };
    readFileSyncMock.mockImplementation((p: string) => {
      if (p === path.join(cwd, '.mcp.json'))
        return JSON.stringify({ mcpServers: { ordinary, invalid } });
      throw new Error(`ENOENT: no such file: ${p}`);
    });
    const settings = createLoadedSettings();
    const config = await loadCliConfig(settings, 'policy-session', makeArgv(), {
      cwd,
      mcpManager: manager,
    });
    expect(config.getDiskMcpServers()).not.toHaveProperty('invalid');
    expect(getPendingProjectMcpServers(settings, cwd, manager)).toHaveProperty(
      'ordinary',
    );
    expect(
      getPendingProjectMcpServers(settings, cwd, manager),
    ).not.toHaveProperty('invalid');
    vi.spyOn(settings, 'reload').mockImplementation(() => {});
    clearProjectMcpJsonCache();
    const refreshed = refreshMcpServersFromDisk(config, cwd);
    expect(refreshed.pending).toHaveProperty('ordinary');
    expect(refreshed.pending).not.toHaveProperty('invalid');
    expect(manager.validateServerConfig).toHaveBeenCalled();
  });

  // 【補足】refreshMcpServersFromDisk() は Config に紐づいた既存の LoadedSettings を reload() して使い、
  // 新しい設定オブジェクトを作らないこと（getLoadedSettings() が同じ参照）。結果は:
  //   - pending: 未承認の .mcp.json サーバー（diskServer）
  //   - approved: reload 後に user 設定へ追加されたサーバーと、--settings（flag 層）由来のサーバー
  // flag 層の設定は reload 後も失われないことを確認する。
  it('refreshes MCP using the attached settings and preserves flags', async () => {
    const settings = createLoadedSettings();
    const flag = { mcpServers: { flagServer: { command: 'from-flag' } } };
    settings.setFlagSettings(
      { path: '', settings: flag, originalSettings: flag },
      [],
    );
    const reload = vi.spyOn(settings, 'reload').mockImplementation(() => {
      settings.setValue(SettingScope.User, 'mcpServers', {
        acceptedServer: { command: 'accepted-after-reload' },
      });
    });
    const config = await loadCliConfig(
      settings, 'test-session', makeArgv({}), { cwd },
    );

    readFileSyncMock.mockImplementation((p: string) => {
      if (p === path.join(cwd, '.mcp.json')) {
        return JSON.stringify({ mcpServers: { diskServer: { command: 'from-disk' } } });
      }
      throw new Error(`ENOENT: no such file: ${p}`);
    });
    clearProjectMcpJsonCache();
    const refreshed = refreshMcpServersFromDisk(config, cwd);

    expect(refreshed.pending['diskServer']).toMatchObject({ command: 'from-disk' });
    expect(reload).toHaveBeenCalledOnce();
    expect(refreshed.approved['acceptedServer']).toMatchObject({ command: 'accepted-after-reload' });
    expect(refreshed.approved['flagServer']).toMatchObject(flag.mcpServers.flagServer);
    expect(config.getLoadedSettings()).toBe(settings);
    expect(settings.flag.settings.mcpServers?.['flagServer']).toMatchObject(
      flag.mcpServers.flagServer,
    );
  });

  // 【補足】strict + allow-plugin なら、--mcp-config が無くてもエラーにならず、プラグイン MCP だけが有効になる。
  it('allows plugin MCP in strict mode without requiring --mcp-config', async () => {
    const config = await loadCliConfig(
      createLoadedSettings(),
      'test-session',
      makeArgv({ strictMcpConfig: true, allowPluginMcp: true }),
      { cwd },
    );

    expect(config.getMcpServers()).toEqual({});
    expect(config.getMcpSettingsSourcesEnabled()).toBe(false);
    expect(config.getPluginMcpServersEnabled()).toBe(true);
  });

  // 【補足】strict モードで再読み込みしても、設定ファイルや .mcp.json などの周辺の定義元（ambient sources）を
  // 一切読まない（readFileSync が呼ばれない）こと。明示指定のサーバーとホストが追加した dynamic サーバーは保持される。
  it.each([false, true])(
    'should preserve explicit servers and skip ambient sources when strict mode reloads (allow-plugin=%s)',
    async (allowPluginMcp) => {
      const externalServers: Record<string, ServerConfig.MCPServerConfig> = {
        externalServer: { command: 'from-external', trust: false },
      };
      const resolvedPath = path.resolve(cwd, 'strict-reload.json');
      readFileSyncMock.mockImplementation((p: string) => {
        if (p === resolvedPath) {
          return JSON.stringify({ mcpServers: externalServers });
        }
        throw new Error(`ENOENT: no such file: ${p}`);
      });

      const settings = createLoadedSettings({
        mcpServers: {
          settingsServer: { command: 'from-settings', trust: false },
        },
      });
      const config = await loadCliConfig(
        settings,
        'test-session',
        makeArgv({
          mcpConfig: ['strict-reload.json'],
          strictMcpConfig: true,
          allowPluginMcp,
        }),
        { cwd },
      );
      config.setDynamicMcpServers({
        dynamicServer: { command: 'from-host', trust: false },
      });

      readFileSyncMock.mockReset();
      readFileSyncMock.mockImplementation(() => {
        throw new Error('strict reload must not read ambient MCP config');
      });

      const refreshed = refreshMcpServersFromDisk(config, cwd);

      expect(readFileSyncMock).not.toHaveBeenCalled();
      expect(config.getPluginMcpServersEnabled()).toBe(allowPluginMcp);
      expect(refreshed.pending).toEqual({});
      expect(Object.keys(refreshed.approved)).toEqual(['externalServer']);
      expect(config.getMcpServers()).toEqual({
        externalServer: expect.objectContaining({
          command: 'from-external',
          scope: 'flag',
        }),
        dynamicServer: expect.objectContaining({
          command: 'from-host',
          scope: 'dynamic',
        }),
      });
    },
  );

  // skip: 现存失败 （訳: skip の理由 = 現時点で失敗しているため）
  // 【補足】（現在スキップ中）.mcp.json はプロジェクト層として扱い、同名なら local ＞ project ＞ user の優先順位になる想定。
  it.skip('should treat .mcp.json as project-level and keep local settings precedence', async () => {
    const projectMcpJson = {
      mcpServers: {
        'json-only': { command: 'from-project-json', trust: false },
        shared: { command: 'from-project-json-shared', trust: false },
      },
    };
    const projectMcpJsonPath = path.resolve(cwd, '.mcp.json');

    readFileSyncMock.mockImplementation((p: string) => {
      if (p === projectMcpJsonPath) return JSON.stringify(projectMcpJson);
      throw new Error(`ENOENT: no such file: ${p}`);
    });

    const settings = createLoadedSettings(
      {
        mcpServers: {
          user: { command: 'from-user', trust: false },
          shared: { command: 'from-user-shared', trust: false },
        },
      },
      {
        mcpServers: {
          project: { command: 'from-project-settings', trust: false },
          shared: { command: 'from-project-settings-shared', trust: false },
        },
      },
      {
        mcpServers: {
          local: { command: 'from-local', trust: false },
          shared: { command: 'from-local-shared', trust: false },
        },
      },
    );

    const config = await loadCliConfig(settings, 'test-session', makeArgv(), {
      cwd,
    });

    const servers = config.getMcpServers() ?? {};
    expect(servers['user']?.command).toBe('from-user');
    expect(servers['project']?.command).toBe('from-project-settings');
    expect(servers['json-only']?.command).toBe('from-project-json');
    expect(servers['local']?.command).toBe('from-local');
    expect(servers['shared']?.command).toBe('from-local-shared');
  });

  // 【補足】--mcp-config のファイルが見つからない・JSON として不正な場合は、loadCliConfig が例外で失敗する
  // （テスト名の exit は、CLI としては起動を中止するという意味）。
  it('should exit when --mcp-config file is not found', async () => {
    readFileSyncMock.mockImplementation(() => {
      throw new Error('ENOENT: no such file or directory');
    });

    const settings = createLoadedSettings({ mcpServers: {} });
    const argv = makeArgv({ mcpConfig: ['nonexistent.json'] });

    await expect(
      loadCliConfig(settings, 'test-session', argv, {
        cwd,
      }),
    ).rejects.toThrow();
  });

  it('should exit when --mcp-config file contains invalid JSON', async () => {
    const resolvedPath = path.resolve(cwd, 'bad.json');
    readFileSyncMock.mockImplementation((p: string) => {
      if (p === resolvedPath) return '{ not valid json }}}';
      return '{}';
    });

    const settings = createLoadedSettings({ mcpServers: {} });
    const argv = makeArgv({ mcpConfig: ['bad.json'] });

    await expect(
      loadCliConfig(settings, 'test-session', argv, {
        cwd,
      }),
    ).rejects.toThrow();
  });
});
