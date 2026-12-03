/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./headers-helper.ts の動的ヘッダー生成（headersHelper）を検証する。
// headersHelper はユーザー設定の外部スクリプトで、MCP サーバー接続時に実行され、
// 標準出力の JSON（例: {"Authorization":"Bearer xxx"}）を HTTP ヘッダーとして使う。
// - getMcpHeadersFromHelper(): スクリプトを実行して動的ヘッダーを返す（失敗時は null）
// - getMcpServerHeaders(): 静的ヘッダー（config.headers）と動的ヘッダーをマージする
// 実際にコマンドを実行しないよう node:child_process をモックし、execFile のコールバックに
// 任意の stdout / エラーを返させる。下の eslint-disable は、そのモック実装で any を多用するため。
/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getMcpHeadersFromHelper,
  getMcpServerHeaders,
} from './headers-helper.js';
import type { MCPServerConfig } from '../../../config/config.js';
import { McpClientContext } from '../../mcpClientContext.js';
import * as childProcess from 'node:child_process';

// 【補足】モジュール全体を自動モック化。各テストで vi.mocked(childProcess.execFile) に振る舞いを与える。
vi.mock('node:child_process');

// 【補足】既定で url と静的ヘッダーを持つ MCP サーバー設定を作り、overrides で上書きするヘルパー。
function makeConfig(overrides: Partial<MCPServerConfig> = {}): MCPServerConfig {
  return {
    url: 'https://mcp.example.com',
    headers: { 'X-Static': 'static-value' },
    ...overrides,
  } as MCPServerConfig;
}

// 【補足】信頼済みフォルダー（isTrustedFolder=true）のクライアントコンテキスト。
// headersHelper は任意コマンド実行なので、信頼済みワークスペースでしか実行されない。
function makeTrustedContext(): McpClientContext {
  return new McpClientContext({
    sanitizationConfig: {
      allowedEnvironmentVariables: [],
      blockedEnvironmentVariables: [],
      enableEnvironmentVariableRedaction: false,
    },
    emitDiagnostic: vi.fn(),
    isTrustedFolder: () => true,
  });
}

// 【補足】未信頼フォルダーのコンテキスト。このときスクリプトは実行されないはず。
function makeUntrustedContext(): McpClientContext {
  return new McpClientContext({
    sanitizationConfig: {
      allowedEnvironmentVariables: [],
      blockedEnvironmentVariables: [],
      enableEnvironmentVariableRedaction: false,
    },
    emitDiagnostic: vi.fn(),
    isTrustedFolder: () => false,
  });
}

describe('getMcpHeadersFromHelper', () => {
  // 【補足】テスト間でモックの呼び出し履歴・実装が混ざらないようリセットする。
  beforeEach(() => {
    vi.resetAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns null when headersHelper is not configured', async () => {
    const config = makeConfig({ headersHelper: undefined });
    const result = await getMcpHeadersFromHelper('test-server', config);
    expect(result).toBeNull();
  });

  // 【補足】セキュリティ上の検証: 未信頼のワークスペース設定に書かれたコマンドを勝手に実行しない。
  it('returns null when workspace is not trusted', async () => {
    const config = makeConfig({ headersHelper: '/usr/bin/get-token' });
    const result = await getMcpHeadersFromHelper(
      'test-server',
      config,
      makeUntrustedContext(),
    );
    expect(result).toBeNull();
  });

  // 【補足】正常系: execFile のコールバックに JSON 文字列を返させ、そのまま辞書として返ることを確認。
  it('executes headersHelper and returns parsed JSON headers', async () => {
    const expectedHeaders = {
      Authorization: 'Bearer dynamic-token-123',
      'X-Custom': 'custom-value',
    };

    vi.mocked(childProcess.execFile).mockImplementation(
      (_cmd: any, _args: any, _opts: any, cb: any) => {
        cb(null, JSON.stringify(expectedHeaders), '');
        return {} as any;
      },
    );

    const config = makeConfig({ headersHelper: '/usr/bin/get-token' });
    const result = await getMcpHeadersFromHelper(
      'test-server',
      config,
      makeTrustedContext(),
    );
    expect(result).toEqual(expectedHeaders);
  });

  // 【補足】スクリプトは環境変数 QODEER_MCP_SERVER_NAME / QODEER_MCP_SERVER_URL で接続先を知る。
  // 1 つのスクリプトで複数サーバーのトークンを出し分けられるようにするため。
  it('passes server context as environment variables', async () => {
    vi.mocked(childProcess.execFile).mockImplementation(
      (_cmd: any, _args: any, opts: any, cb: any) => {
        cb(
          null,
          JSON.stringify({ Token: opts.env.QODEER_MCP_SERVER_NAME }),
          '',
        );
        return {} as any;
      },
    );

    const config = makeConfig({
      headersHelper: '/usr/bin/get-token',
      url: 'https://mcp.example.com/sse',
    });
    const result = await getMcpHeadersFromHelper(
      'my-server',
      config,
      makeTrustedContext(),
    );

    expect(result).toEqual({ Token: 'my-server' });

    // 【補足】mock.calls[0][2] は 1 回目の呼び出しの第 3 引数（options）。env の中身を直接確認する。
    const callOpts = vi.mocked(childProcess.execFile).mock.calls[0][2] as any;
    expect(callOpts.env.QODEER_MCP_SERVER_NAME).toBe('my-server');
    expect(callOpts.env.QODEER_MCP_SERVER_URL).toBe(
      'https://mcp.example.com/sse',
    );
  });

  // 【補足】以下は異常系。どの失敗でも例外は投げず null を返し、接続処理自体は止めない設計を確認する。
  // 非ゼロ終了コード（スクリプト失敗）→ null。
  it('returns null on non-zero exit code', async () => {
    const error = new Error('command failed') as any;
    error.code = 1;
    vi.mocked(childProcess.execFile).mockImplementation(
      (_cmd: any, _args: any, _opts: any, cb: any) => {
        cb(error, '', 'some error');
        return {} as any;
      },
    );

    const config = makeConfig({ headersHelper: '/usr/bin/get-token' });
    const result = await getMcpHeadersFromHelper(
      'test-server',
      config,
      makeTrustedContext(),
    );
    expect(result).toBeNull();
  });

  // 【補足】JSON として解釈できない出力 → null。
  it('returns null when output is not valid JSON', async () => {
    vi.mocked(childProcess.execFile).mockImplementation(
      (_cmd: any, _args: any, _opts: any, cb: any) => {
        cb(null, 'not-json', '');
        return {} as any;
      },
    );

    const config = makeConfig({ headersHelper: '/usr/bin/get-token' });
    const result = await getMcpHeadersFromHelper(
      'test-server',
      config,
      makeTrustedContext(),
    );
    expect(result).toBeNull();
  });

  // 【補足】JSON でもオブジェクトでなく配列なら、ヘッダーとして使えないので null。
  it('returns null when output is a JSON array', async () => {
    vi.mocked(childProcess.execFile).mockImplementation(
      (_cmd: any, _args: any, _opts: any, cb: any) => {
        cb(null, '["a","b"]', '');
        return {} as any;
      },
    );

    const config = makeConfig({ headersHelper: '/usr/bin/get-token' });
    const result = await getMcpHeadersFromHelper(
      'test-server',
      config,
      makeTrustedContext(),
    );
    expect(result).toBeNull();
  });

  // 【補足】値が数値などの非文字列なら null（HTTP ヘッダー値は文字列である必要がある）。
  it('returns null when header values are not strings', async () => {
    vi.mocked(childProcess.execFile).mockImplementation(
      (_cmd: any, _args: any, _opts: any, cb: any) => {
        cb(null, JSON.stringify({ key: 123 }), '');
        return {} as any;
      },
    );

    const config = makeConfig({ headersHelper: '/usr/bin/get-token' });
    const result = await getMcpHeadersFromHelper(
      'test-server',
      config,
      makeTrustedContext(),
    );
    expect(result).toBeNull();
  });

  // 【補足】スクリプトが固まって接続が永遠に待たされないよう 10 秒タイムアウト、かつシェル経由で実行すること。
  it('uses 10s timeout for script execution', async () => {
    vi.mocked(childProcess.execFile).mockImplementation(
      (_cmd: any, _args: any, _opts: any, cb: any) => {
        cb(null, '{}', '');
        return {} as any;
      },
    );

    const config = makeConfig({ headersHelper: '/usr/bin/get-token' });
    await getMcpHeadersFromHelper('test-server', config, makeTrustedContext());

    const callOpts = vi.mocked(childProcess.execFile).mock.calls[0][2] as any;
    expect(callOpts.timeout).toBe(10_000);
    expect(callOpts.shell).toBe(true);
  });
});

describe('getMcpServerHeaders', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】headersHelper 未設定なら静的ヘッダーだけが返る。
  it('returns static headers when no headersHelper', async () => {
    const config = makeConfig({
      headers: { 'X-Static': 'value1' },
    });
    const result = await getMcpServerHeaders('test-server', config);
    expect(result).toEqual({ 'X-Static': 'value1' });
  });

  // 【補足】同名ヘッダーは動的（スクリプト出力）が優先。静的値を短命トークンで上書きできるようにするため。
  it('merges static and dynamic headers with dynamic taking precedence', async () => {
    vi.mocked(childProcess.execFile).mockImplementation(
      (_cmd: any, _args: any, _opts: any, cb: any) => {
        cb(
          null,
          JSON.stringify({
            'X-Static': 'overridden',
            'X-Dynamic': 'dynamic-value',
          }),
          '',
        );
        return {} as any;
      },
    );

    const config = makeConfig({
      headers: { 'X-Static': 'original' },
      headersHelper: '/usr/bin/get-token',
    });
    const result = await getMcpServerHeaders(
      'test-server',
      config,
      makeTrustedContext(),
    );
    expect(result).toEqual({
      'X-Static': 'overridden',
      'X-Dynamic': 'dynamic-value',
    });
  });

  // 【補足】スクリプトが失敗しても静的ヘッダーで接続を続けられる（全体が失敗しない）ことを確認。
  it('returns static headers when headersHelper fails', async () => {
    const error = new Error('script failed') as any;
    error.code = 1;
    vi.mocked(childProcess.execFile).mockImplementation(
      (_cmd: any, _args: any, _opts: any, cb: any) => {
        cb(error, '', 'error');
        return {} as any;
      },
    );

    const config = makeConfig({
      headers: { 'X-Static': 'value1' },
      headersHelper: '/usr/bin/get-token',
    });
    const result = await getMcpServerHeaders(
      'test-server',
      config,
      makeTrustedContext(),
    );
    expect(result).toEqual({ 'X-Static': 'value1' });
  });
});
