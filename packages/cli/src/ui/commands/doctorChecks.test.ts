/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { runDoctorChecks } from './doctorChecks.js';
import { type CommandContext } from './types.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import * as systemInfoUtils from '../systemInfo.js';
import * as authModule from '../../config/auth.js';
import * as allProviders from '@qwen-code/qwen-code-core';

// 【補足】このファイルの役割: `/doctor` コマンドの診断ロジック runDoctorChecks()（doctorChecks.ts）の単体テスト。
// runDoctorChecks() は「System / Authentication / Configuration / Tools / Git」などのカテゴリごとに
// 診断項目（name, status: 'pass' | 'warn' | 'fail', message, detail）の配列を返す。
// 呼び出し元は doctorCommand.ts（/doctor の action）で、その結果を一覧表示する。
// モック方針:
// - systemInfo.js（npm / git のバージョン取得）と config/auth.js（認証方式の検証）は自動モック（vi.mock(パス) だけで全関数がモック化）。
// - コアは本物を使いつつ、プロバイダー判定・ripgrep 可否・MCP サーバー状態だけを差し替える（外部コマンドや接続を伴うため）。
//   findProviderByCredentials は vi.fn(本物の実装) で包み、既定は本物の動作・必要なテストだけ戻り値を上書きできるようにしている。
vi.mock('../systemInfo.js');
vi.mock('../../config/auth.js');
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    (await importOriginal()) as typeof import('@qwen-code/qwen-code-core');
  return {
    ...actual,
    findProviderByCredentials: vi.fn(actual.findProviderByCredentials),
    canUseRipgrep: vi.fn().mockResolvedValue(true),
    getMCPServerStatus: vi.fn().mockReturnValue('connected'),
    MCPServerStatus: {
      CONNECTED: 'connected',
      CONNECTING: 'connecting',
      DISCONNECTED: 'disconnected',
    },
  };
});

describe('runDoctorChecks', () => {
  let mockContext: CommandContext;

  // 【補足】既定の「健全な」環境: 認証方式 openai・LLM クライアント初期化済み・OpenRouter の生成設定・
  // ツール 1 個・git サービスあり。各テストは必要な部分だけ上書きして異常系を作る。
  // `as unknown as CommandContext` は部分的なオブジェクトを型チェックを迂回して CommandContext として扱うための二段キャスト。
  beforeEach(() => {
    mockContext = createMockCommandContext({
      services: {
        config: {
          getAuthType: vi.fn().mockReturnValue('openai'),
          getLlmClient: vi.fn().mockReturnValue({
            isInitialized: vi.fn().mockReturnValue(true),
          }),
          getModel: vi.fn().mockReturnValue('gpt-4'),
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'openrouter/auto',
            baseUrl: 'https://openrouter.ai/api/v1',
            apiKeyEnvKey: 'OPENROUTER_API_KEY',
          }),
          getMcpServers: vi.fn().mockReturnValue({}),
          getToolRegistry: vi.fn().mockReturnValue({
            getAllTools: vi.fn().mockReturnValue([{ name: 'tool1' }]),
          }),
          getUseBuiltinRipgrep: vi.fn().mockReturnValue(false),
        },
        settings: {
          merged: {},
        },
        git: {} as never,
      },
    } as unknown as CommandContext);

    vi.mocked(systemInfoUtils.getNpmVersion).mockResolvedValue('10.0.0');
    vi.mocked(systemInfoUtils.getGitVersion).mockResolvedValue(
      'git version 2.39.0',
    );
    vi.mocked(authModule.validateAuthMethod).mockReturnValue(null);
  });

  // 【補足】テストで設定した環境変数を消し、モックの呼び出し履歴をクリアする（テスト間の干渉防止）。
  afterEach(() => {
    delete process.env['OPENROUTER_API_KEY'];
    vi.clearAllMocks();
  });

  // 【補足】主要 5 カテゴリすべての診断結果が含まれることを確認する。`[...new Set(...)]` は重複除去のイディオム。
  it('should return results for all categories', async () => {
    const results = await runDoctorChecks(mockContext);

    const categories = [...new Set(results.map((r) => r.category))];
    expect(categories).toContain('System');
    expect(categories).toContain('Authentication');
    expect(categories).toContain('Configuration');
    expect(categories).toContain('Tools');
    expect(categories).toContain('Git');
  });

  // 【補足】実行中の Node.js（このリポジトリは v22 以上必須）でバージョン診断が pass になることを確認する。
  it('should pass Node.js version check for v22+', async () => {
    const results = await runDoctorChecks(mockContext);
    const nodeCheck = results.find((r) => r.name === 'Node.js version');
    expect(nodeCheck).toBeDefined();
    expect(nodeCheck!.status).toBe('pass');
  });

  // 【補足】npm のバージョンが取得できれば pass になり、メッセージにそのバージョンが入ることを確認する。
  it('should pass npm check when npm is available', async () => {
    const results = await runDoctorChecks(mockContext);
    const npmCheck = results.find((r) => r.name === 'npm version');
    expect(npmCheck).toBeDefined();
    expect(npmCheck!.status).toBe('pass');
    expect(npmCheck!.message).toBe('10.0.0');
  });

  // 【補足】npm のバージョン取得結果が 'unknown'（npm 不在）のとき、致命的ではないので fail でなく warn になることを確認する。
  it('should warn when npm is not available', async () => {
    vi.mocked(systemInfoUtils.getNpmVersion).mockResolvedValue('unknown');
    const results = await runDoctorChecks(mockContext);
    const npmCheck = results.find((r) => r.name === 'npm version');
    expect(npmCheck!.status).toBe('warn');
  });

  // 【補足】認証方式が未設定で LLM クライアントも未初期化なら、'API key' 診断が fail になることを確認する。
  it('should fail auth check when auth is not configured', async () => {
    mockContext = createMockCommandContext({
      services: {
        config: {
          getAuthType: vi.fn().mockReturnValue(undefined),
          getLlmClient: vi.fn().mockReturnValue({
            isInitialized: vi.fn().mockReturnValue(false),
          }),
          getModel: vi.fn().mockReturnValue('gpt-4'),
          getMcpServers: vi.fn().mockReturnValue({}),
          getToolRegistry: vi.fn().mockReturnValue({
            getAllTools: vi.fn().mockReturnValue([]),
          }),
          getUseBuiltinRipgrep: vi.fn().mockReturnValue(false),
        },
        settings: { merged: {} },
        git: {} as never,
      },
    } as unknown as CommandContext);

    const results = await runDoctorChecks(mockContext);
    const authCheck = results.find((r) => r.name === 'API key');
    expect(authCheck!.status).toBe('fail');
  });

  // 【補足】既定環境（認証設定済み・validateAuthMethod が null = 問題なし）なら pass になることを確認する。
  it('should pass auth check when credentials are valid', async () => {
    const results = await runDoctorChecks(mockContext);
    const authCheck = results.find((r) => r.name === 'API key');
    expect(authCheck!.status).toBe('pass');
  });

  // 【補足】ベース URL と API キー環境変数名から既知のプロバイダー（ここでは OpenRouter）が判定できた場合、
  // detail に「プロバイダー名・Base URL・モデル・API キーの設定有無」が表示されることを確認する。
  // API キーの値そのものは表示せず、環境変数名だけを出す点に注意（秘密情報の漏えい防止）。
  it('should show provider detail when credentials match a known provider', async () => {
    process.env['OPENROUTER_API_KEY'] = 'test-key';

    const results = await runDoctorChecks(mockContext);
    const authCheck = results.find((r) => r.name === 'API key');

    expect(authCheck!.detail).toContain('Provider: OpenRouter');
    expect(authCheck!.detail).toContain(
      'Base URL: https://openrouter.ai/api/v1',
    );
    expect(authCheck!.detail).toContain('Model: openrouter/auto');
    expect(authCheck!.detail).toContain(
      'API key: configured (OPENROUTER_API_KEY)',
    );
  });

  // 【補足】API キーの環境変数が未設定なら「not set」と表示されることを確認する。
  it('should show a missing API key in provider detail', async () => {
    delete process.env['OPENROUTER_API_KEY'];

    const results = await runDoctorChecks(mockContext);
    const authCheck = results.find((r) => r.name === 'API key');

    expect(authCheck!.detail).toContain('API key: OPENROUTER_API_KEY not set');
  });

  // 【補足】空文字の環境変数は「設定済み」扱いにせず未設定とみなすことを確認する。
  it('should treat an empty API key environment variable as not set', async () => {
    process.env['OPENROUTER_API_KEY'] = '';

    const results = await runDoctorChecks(mockContext);
    const authCheck = results.find((r) => r.name === 'API key');

    expect(authCheck!.detail).toContain('API key: OPENROUTER_API_KEY not set');
  });

  // 【補足】既知のプロバイダーに一致しない場合は Provider 行を出さず、Base URL などは引き続き出すことを確認する。
  // mockReturnValueOnce は次の 1 回の呼び出しだけ戻り値を上書きする。
  it('should omit provider detail when credentials do not match a known provider', async () => {
    vi.mocked(allProviders.findProviderByCredentials).mockReturnValueOnce(
      undefined,
    );

    const results = await runDoctorChecks(mockContext);
    const authCheck = results.find((r) => r.name === 'API key');

    expect(authCheck!.detail).not.toContain('Provider:');
    expect(authCheck!.detail).toContain(
      'Base URL: https://openrouter.ai/api/v1',
    );
  });

  // 【補足】コンテンツ生成設定（getContentGeneratorConfig）が無い場合、モデル名は config.getModel() にフォールバックすることを確認する。
  it('should fall back to config model when content generator config is missing', async () => {
    const config = mockContext.services.config;
    vi.mocked(config!.getContentGeneratorConfig).mockImplementationOnce(
      () => undefined as never,
    );

    const results = await runDoctorChecks(mockContext);
    const authCheck = results.find((r) => r.name === 'API key');

    expect(authCheck!.detail).toBe('Model: gpt-4');
  });

  // 【補足】表示できる情報が何も無いときは、detail 自体を undefined にする（空の詳細欄を出さない）ことを確認する。
  it('should omit detail when no enriched auth fields are available', async () => {
    const config = mockContext.services.config;
    vi.mocked(config!.getModel).mockReturnValueOnce(undefined as never);
    vi.mocked(config!.getContentGeneratorConfig).mockReturnValueOnce(
      {} as never,
    );

    const results = await runDoctorChecks(mockContext);
    const authCheck = results.find((r) => r.name === 'API key');

    expect(authCheck!.detail).toBeUndefined();
  });

  // 【補足】ツールレジストリが読み込めていれば pass になり、メッセージにツール数（1）が含まれることを確認する。
  it('should pass tool registry check when registry is loaded', async () => {
    const results = await runDoctorChecks(mockContext);
    const toolCheck = results.find((r) => r.name === 'Tool registry');
    expect(toolCheck!.status).toBe('pass');
    expect(toolCheck!.message).toContain('1');
  });

  // 【補足】git サービス（services.git）があれば Git 診断は pass になることを確認する。
  it('should pass git check when git service exists', async () => {
    const results = await runDoctorChecks(mockContext);
    const gitCheck = results.find((r) => r.name === 'Git');
    expect(gitCheck!.status).toBe('pass');
  });

  // 【補足】git サービスが無く（git フィールドを省略）、git コマンドも見つからない場合は warn になることを確認する。
  it('should warn git check when git service is missing and git binary is unavailable', async () => {
    mockContext = createMockCommandContext({
      services: {
        config: {
          getAuthType: vi.fn().mockReturnValue('openai'),
          getLlmClient: vi.fn().mockReturnValue({
            isInitialized: vi.fn().mockReturnValue(true),
          }),
          getModel: vi.fn().mockReturnValue('gpt-4'),
          getMcpServers: vi.fn().mockReturnValue({}),
          getToolRegistry: vi.fn().mockReturnValue({
            getAllTools: vi.fn().mockReturnValue([]),
          }),
          getUseBuiltinRipgrep: vi.fn().mockReturnValue(false),
        },
        settings: { merged: {} },
      },
    } as unknown as CommandContext);

    vi.mocked(systemInfoUtils.getGitVersion).mockResolvedValue('unknown');

    const results = await runDoctorChecks(mockContext);
    const gitCheck = results.find((r) => r.name === 'Git');
    expect(gitCheck!.status).toBe('warn');
  });

  // 【補足】git サービスが無くても git コマンドが使えれば pass とし、メッセージに git のバージョンを出すことを確認する。
  it('should pass git check when git service is missing but git binary is available', async () => {
    mockContext = createMockCommandContext({
      services: {
        config: {
          getAuthType: vi.fn().mockReturnValue('openai'),
          getLlmClient: vi.fn().mockReturnValue({
            isInitialized: vi.fn().mockReturnValue(true),
          }),
          getModel: vi.fn().mockReturnValue('gpt-4'),
          getMcpServers: vi.fn().mockReturnValue({}),
          getToolRegistry: vi.fn().mockReturnValue({
            getAllTools: vi.fn().mockReturnValue([]),
          }),
          getUseBuiltinRipgrep: vi.fn().mockReturnValue(false),
        },
        settings: { merged: {} },
      },
    } as unknown as CommandContext);

    vi.mocked(systemInfoUtils.getGitVersion).mockResolvedValue(
      'git version 2.39.0',
    );

    const results = await runDoctorChecks(mockContext);
    const gitCheck = results.find((r) => r.name === 'Git');
    expect(gitCheck!.status).toBe('pass');
    expect(gitCheck!.message).toBe('git version 2.39.0');
  });

  // 【補足】設定で無効化された MCP サーバーは、未接続でも異常ではないので fail ではなく pass（message: 'disabled'）と報告することを確認する。
  it('should report disabled MCP servers as pass instead of fail', async () => {
    mockContext = createMockCommandContext({
      services: {
        config: {
          getAuthType: vi.fn().mockReturnValue('openai'),
          getLlmClient: vi.fn().mockReturnValue({
            isInitialized: vi.fn().mockReturnValue(true),
          }),
          getModel: vi.fn().mockReturnValue('gpt-4'),
          getMcpServers: vi
            .fn()
            .mockReturnValue({ 'my-server': { command: 'node' } }),
          isMcpServerDisabled: vi.fn().mockReturnValue(true),
          getToolRegistry: vi.fn().mockReturnValue({
            getAllTools: vi.fn().mockReturnValue([]),
          }),
          getUseBuiltinRipgrep: vi.fn().mockReturnValue(false),
        },
        settings: { merged: {} },
        git: {} as never,
      },
    } as unknown as CommandContext);

    const results = await runDoctorChecks(mockContext);
    const mcpCheck = results.find((r) => r.name === 'my-server');
    expect(mcpCheck).toBeDefined();
    expect(mcpCheck!.status).toBe('pass');
    expect(mcpCheck!.message).toBe('disabled');
  });

  // 【補足】非対話モードでは MCP サーバーに接続しないため、接続状態を見て fail にしてはいけないことを確認する。
  it('should not report MCP connection status in non-interactive mode', async () => {
    mockContext = createMockCommandContext({
      executionMode: 'non_interactive',
      services: {
        config: {
          getAuthType: vi.fn().mockReturnValue('openai'),
          getLlmClient: vi.fn().mockReturnValue({
            isInitialized: vi.fn().mockReturnValue(true),
          }),
          getModel: vi.fn().mockReturnValue('gpt-4'),
          getMcpServers: vi
            .fn()
            .mockReturnValue({ 'my-server': { command: 'node' } }),
          isMcpServerDisabled: vi.fn().mockReturnValue(false),
          getToolRegistry: vi.fn().mockReturnValue({
            getAllTools: vi.fn().mockReturnValue([]),
          }),
          getUseBuiltinRipgrep: vi.fn().mockReturnValue(false),
        },
        settings: { merged: {} },
        git: {} as never,
      },
    } as unknown as CommandContext);

    const results = await runDoctorChecks(mockContext);
    const mcpCheck = results.find((r) => r.name === 'my-server');
    expect(mcpCheck).toBeDefined();
    // In non-interactive mode, servers are never connected — must not report as fail
    // 日本語: 非対話モードではサーバーは決して接続されない。そのため fail と報告してはならない
    expect(mcpCheck!.status).toBe('pass');
  });
});
