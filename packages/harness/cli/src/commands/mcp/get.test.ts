/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: commands/mcp/get.ts の createGetCommand()（`qwen mcp get <名前>`）を、
// コマンドの入口（parseAsync）から実行して検証する。get は指定 MCP サーバーの設定内容と、
// 実際に接続して ping した結果の状態（接続可・要認証・無効化など）を表示するコマンド。
// 実ネットワーク接続を避けるため、MCP SDK の Client と core の createTransport をモックし、
// 設定の読み込みも createCliSettingsService をモックしてスコープごとのサーバー一覧を差し替えている。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client  } from '@modelcontextprotocol/client';
import {
  createTransport,
  McpAuthorizationRequiredError,
  mcpServerRequiresOAuth,
  type MCPServerConfig,
} from '@qwen-code/core';
import { createGetCommand } from './get.js';
import { mergeSettings, type MergedSettings } from '../../config/settings.js';
// 【補足】スコープ名（user/project/local）→ そのスコープの mcpServers を返すモック関数。
// vi.fn<関数型>() はジェネリクスで呼び出しシグネチャを指定したモック（型安全に mockImplementation できる）。
// summarySettings はマージ済み設定とフォルダー信頼状態（isTrusted）を返すモック。
const getMcpServersByScope =
  vi.fn<(scope: string) => Record<string, MCPServerConfig>>();
const summarySettings =
  vi.fn<() => { merged: MergedSettings; isTrusted: boolean }>();
import { McpServerEnablementManager } from '../../config/mcp/index.js';

// 【補足】core は本物を使い、MCP 通信路（transport）の生成だけモックにする部分モック。
vi.mock('@qwen-code/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@qwen-code/core')>()),
  createTransport: vi.fn(),
}));
// 【補足】MCP 公式 SDK の Client クラスを自動モック化。beforeEach で connect/ping/close を持つ偽物を返す。
vi.mock('@modelcontextprotocol/client');
// 【補足】旧来の loadSettings が呼ばれたら例外にする「呼ばれてはならない」ガード。
// get コマンドは解決済み設定（createCliSettingsService の resolve）を使うべき、という設計を固定する。
vi.mock('../../config/settings.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../config/settings.js')>()),
  loadSettings: vi.fn(() => {
    throw new Error('MCP status must use the resolved settings');
  }),
}));
// 【補足】resolve() の戻り値を合成する: summarySettings の merged/isTrusted に加え、
// user/project/local 各スコープの { path, settings: { mcpServers } } を
// Object.fromEntries（[キー, 値] 配列 → オブジェクト変換）で組み立てる。
vi.mock('../../config/createCliSettingsService.js', () => ({
  createCliSettingsService: async () => ({
    resolve: () => ({
      ...summarySettings(),
      errors: [],
      ...Object.fromEntries(
        ['user', 'project', 'local'].map((scope) => [
          scope,
          {
            path: '/test/settings.json',
            settings: { mcpServers: getMcpServersByScope(scope) },
          },
        ]),
      ),
    }),
  }),
}));
// 【補足】プロジェクト共有の .mcp.json は空として扱い、テストの入力をスコープ別モックに限定する。
vi.mock('../../config/mcp/projectMcpJson.js', () => ({
  loadProjectMcpJson: () => ({}),
  getProjectMcpJsonPath: () => '/test/.mcp.json',
}));
vi.mock('../../utils/exitCli.js', () => ({ exitCli: vi.fn() }));

describe('mcp get status through the command entry point', () => {
  let server: MCPServerConfig;
  let output: string[];
  // 【補足】偽 Client の各メソッド。run(...) はコマンドを生成して引数を解析・実行する小さなヘルパー。
  const connect = vi.fn();
  const ping = vi.fn();
  const close = vi.fn();
  const run = (...args: string[]) =>
    createGetCommand().parseAsync(args, { from: 'user' });

  // 【補足】各テスト前の準備:
  //   1. モックと、プロセス全体で共有されるシングルトン（有効/無効管理）・OAuth 必要フラグ集合をリセット
  //   2. 既定のサーバーは user スコープの 'target'（HTTP サーバー）
  //   3. 標準出力を output 配列に溜め、表示内容を文字列で検証できるようにする
  //   4. connect は成功、createTransport は最小限の偽 transport を返す
  beforeEach(() => {
    vi.resetAllMocks();
    McpServerEnablementManager.resetInstance();
    mcpServerRequiresOAuth.clear();
    output = [];
    server = {
      url: 'https://provider.example/mcp',
      type: 'http',
    };
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      output.push(String(chunk));
      return true;
    });
    vi.mocked(getMcpServersByScope).mockImplementation(
      (scope): Record<string, MCPServerConfig> =>
        scope === 'user' ? { target: server } : {},
    );
    summarySettings.mockReturnValue({
      merged: mergeSettings({}, {}, true),
      isTrusted: true,
    });
    connect.mockImplementation(async () => undefined);
    vi.mocked(Client).mockReturnValue({
      connect,
      ping,
      close,
    } as unknown as Client);
    vi.mocked(createTransport).mockResolvedValue({
      close,
      start: vi.fn(),
      send: vi.fn(),
    });
  });

  // 【補足】spyOn の差し替えと vi.stubEnv で設定した環境変数を元に戻す。
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  // 【補足】project スコープの説明が「プロジェクト共有の設定」と表示され、旧形式の
  // 「workspace settings.json」という紛らわしい文言を出さないこと。
  it('describes project scope without naming the legacy workspace settings file', async () => {
    vi.mocked(getMcpServersByScope).mockImplementation(
      (scope): Record<string, MCPServerConfig> =>
        scope === 'project' ? { target: server } : {},
    );
    await run('target', '--scope', 'project');
    expect(output.join('')).toContain(
      'Project config (shared in this project)',
    );
    expect(output.join('')).not.toContain('workspace settings.json');
  });



  // 【補足】接続時に「認可が必要」エラー（McpAuthorizationRequiredError）が出た場合、
  // 通信失敗ではなく「Needs authentication」と表示すること。
  // さらに、認可 URL に含まれる秘密情報（secret=sentinel）を出力に漏らさないことも確認する（情報漏えい防止）。
  it('keeps actual Gateway authorization failures distinct from transport failure', async () => {
    connect.mockRejectedValueOnce(
      new McpAuthorizationRequiredError({
        type: 'open_url',
        serverId: 'server',
        connectionId: 'connection',
        authorizationRequestId: 'request',
        url: new URL('https://provider.example/auth?secret=sentinel'),
        expiresAtMs: Date.now() + 60_000,
      }),
    );
    await run('target');
    expect(output.join('')).toContain('Needs authentication');
    expect(output.join('')).not.toContain('secret=sentinel');
    expect(output.join('')).not.toContain('Connection:');
  });





  // 【補足】--json では接続状態などを付け足さず、保存されている設定だけを整形 JSON で出力すること。
  // スクリプトからパースして使う用途のため、余計な文字が混ざると壊れる。
  it('prints only the raw stored config as JSON for --json', async () => {
    await run('target', '--json');
    const serialized = output.join('');
    expect(serialized).toBe(`${JSON.stringify({ target: server }, null, 2)}\n`);
    expect(JSON.parse(serialized)).toEqual({ target: server });
  });




  // 【補足】選択スコープ側では有効でも、マージ済み設定で同名（大文字小文字を正規化して TARGET = target）
  // のサーバーが disabled なら「Disabled」と表示し、接続（createTransport）も試みないこと。
  it('honors merged disablement with normalized names when the selected scope is enabled', async () => {
    server = { command: 'scoped-server' };
    summarySettings.mockReturnValue({
      merged: {
        ...mergeSettings({}, {}, true),
        mcpServers: { TARGET: { command: 'other', disabled: true } },
      },
      isTrusted: true,
    });
    await run('target', '--scope', 'user');
    expect(output.join('')).toContain('Disabled');
    expect(createTransport).not.toHaveBeenCalled();
  });

});
