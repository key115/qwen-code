/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 既定 MCP サーバーのエントリーポイント main.ts の起動処理のテスト。
// main.ts はトップレベル await で即座に処理を実行する（関数を export しない）ため、
// テストでは `await import('./main.js')` でモジュールを読み込むこと自体を「起動」として扱う。
// 設定読み込み・検索エンジン生成・MCP サーバー生成はすべてモックにし、
// 「正しい順序で配線されるか」「起動失敗時のエラー表示が安全か」だけを検証する。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】vi.mock() のファクトリは import より先に巻き上げ（hoist）て実行されるため、
// その中で使うモック関数も vi.hoisted() で先に作っておく必要がある。
const loadRuntimeConfiguration = vi.hoisted(() => vi.fn());
const createMem0McpServer = vi.hoisted(() => vi.fn());
const createRequestEngine = vi.hoisted(() => vi.fn());
const connect = vi.hoisted(() => vi.fn());

// 【補足】config.js は本物を読み込みつつ loadRuntimeConfiguration だけ差し替える（部分モック）。
// mcp.js / request-engine.js は丸ごとモックにする。
vi.mock('./config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./config.js')>()),
  loadRuntimeConfiguration,
}));
vi.mock('./mcp.js', () => ({ createMem0McpServer }));
vi.mock('./request-engine.js', () => ({ createRequestEngine }));

let previousExitCode: string | number | null | undefined;

// 【補足】vi.resetModules() でモジュールキャッシュを消し、各テストの import('./main.js') で
// main.ts のトップレベル処理が毎回あらためて実行されるようにする（しないと 2 回目以降は何も起きない）。
// process.exitCode は main.ts が失敗時に 1 を設定するので、テスト後に元へ戻す。
beforeEach(() => {
  vi.resetModules();
  loadRuntimeConfiguration.mockReset();
  createMem0McpServer.mockReset();
  createRequestEngine.mockReset();
  connect.mockReset();
  createMem0McpServer.mockReturnValue({ connect });
  previousExitCode = process.exitCode;
});

afterEach(() => {
  process.exitCode = previousExitCode;
  vi.restoreAllMocks();
});

describe('Mem0 extension startup', () => {
  // 【補足】正常系: 設定 → 検索エンジン → MCP サーバーの順に配線され、connect() が 1 回呼ばれ、
  // 終了コードが変わらないことを確認する。
  it('connects the configured MCP server', async () => {
    const runtime = { instance: {}, dialect: {}, credential: 'secret' };
    const search = vi.fn();
    loadRuntimeConfiguration.mockResolvedValue(runtime);
    createRequestEngine.mockReturnValue(search);
    connect.mockResolvedValue(undefined);

    await import('./main.js');

    expect(loadRuntimeConfiguration).toHaveBeenCalledWith();
    expect(createRequestEngine).toHaveBeenCalledWith(runtime);
    expect(createMem0McpServer).toHaveBeenCalledWith({
      instance: runtime.instance,
      search,
    });
    expect(connect).toHaveBeenCalledOnce();
    expect(process.exitCode).toBe(previousExitCode);
  });

  // 【補足】ConfigurationError（利用者向けに安全化済みのメッセージを持つ）はそのまま stderr に出し、
  // 終了コード 1 にする。MCP 接続はしない。
  it('prints sanitized configuration errors', async () => {
    const { ConfigurationError } = await import('./schemas.js');
    loadRuntimeConfiguration.mockRejectedValue(
      new ConfigurationError('Mem0 extension configuration is invalid.'),
    );
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    await import('./main.js');

    expect(write).toHaveBeenCalledWith(
      'Mem0 extension configuration is invalid.\n',
    );
    expect(connect).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  // 【補足】想定外の例外は、メッセージにパスや token などの秘密が含まれうるので中身を出さず、
  // 固定文言だけを表示することを確認する（情報漏えい防止）。
  it('keeps unexpected startup errors opaque', async () => {
    loadRuntimeConfiguration.mockRejectedValue(
      new Error('/secret/path token=secret'),
    );
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    await import('./main.js');

    expect(write).toHaveBeenCalledWith(
      'Mem0 external context extension failed to start.\n',
    );
    expect(connect).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });
});
