/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: main.ts（外部コンテキスト MCP サーバーのエントリポイント）の単体テスト。
// main.ts は import されただけで起動処理（プロキシ設置 → runMcp() で MCP サーバー開始）を実行する
// トップレベル処理のファイルなので、テストでは `await import('./main.js')` で「起動」させる。
// 検証の中心は、起動失敗時に stderr へ出すメッセージが安全か（パスや資格情報を漏らさないか）と、
// 終了コード（process.exitCode）が 1 になるか。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】vi.hoisted でモック関数を先に作り、vi.mock で mcp.js（MCP サーバー本体）と proxy.js（プロキシ設置）を
// 差し替える。これで実際に stdio の MCP サーバーを起動せずに main.ts の制御フローだけを検証できる。
const runMcp = vi.hoisted(() => vi.fn());
const installEnvironmentProxy = vi.hoisted(() => vi.fn());

vi.mock('./mcp.js', () => ({ runMcp }));
vi.mock('./proxy.js', () => ({ installEnvironmentProxy }));

// 【補足】テストで変更される process.exitCode を、テスト後に元へ戻すための退避用変数。
let previousExitCode: string | number | undefined;

// 【補足】vi.resetModules() でモジュールキャッシュを消すのが重要。main.ts は import 時に一度だけ実行されるため、
// キャッシュが残ると 2 回目以降の `await import('./main.js')` で起動処理が再実行されない。
beforeEach(() => {
  vi.resetModules();
  runMcp.mockReset();
  installEnvironmentProxy.mockReset();
  previousExitCode = process.exitCode;
});

// 【補足】exitCode を戻し、spyOn で差し替えた process.stderr.write などを元に戻す。
afterEach(() => {
  process.exitCode = previousExitCode;
  vi.restoreAllMocks();
});

describe('external context startup', () => {
  // 【補足】正常起動ではプロキシ設置（環境変数 HTTP_PROXY などに従う fetch の dispatcher 設定）と MCP サーバー起動が 1 回ずつ行われる。
  it('installs an environment-aware HTTP proxy dispatcher', async () => {
    runMcp.mockResolvedValue(undefined);

    await import('./main.js');

    expect(installEnvironmentProxy).toHaveBeenCalledOnce();
    expect(runMcp).toHaveBeenCalledOnce();
  });

  // 【補足】プロキシ設定が不正な場合（ConfigurationError）、そのメッセージに [external-context] を付けて stderr に出し、
  // MCP サーバーは起動せず終了コード 1 にする。ConfigurationError のメッセージは利用者に見せてよい前提の固定文言。
  // stderr.write を spyOn + mockReturnValue で差し替えて、テスト実行時の出力を汚さずに内容を検査する。
  it('prints a sanitized error for invalid proxy configuration', async () => {
    const { ConfigurationError } = await import('./config.js');
    installEnvironmentProxy.mockImplementation(() => {
      throw new ConfigurationError(
        'Proxy environment configuration is invalid. Check HTTP_PROXY, HTTPS_PROXY, and NO_PROXY.',
      );
    });
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    await import('./main.js');

    expect(write).toHaveBeenCalledWith(
      '[external-context] Proxy environment configuration is invalid. Check HTTP_PROXY, HTTPS_PROXY, and NO_PROXY.\n',
    );
    expect(runMcp).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  // 【補足】設定読み込みエラー（ConfigurationError）は、そのメッセージをそのまま表示してよい。
  it('prints sanitized configuration errors', async () => {
    const { ConfigurationError } = await import('./config.js');
    runMcp.mockRejectedValue(
      new ConfigurationError('External context config is not valid JSON.'),
    );
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    await import('./main.js');

    expect(write).toHaveBeenCalledWith(
      '[external-context] External context config is not valid JSON.\n',
    );
    expect(process.exitCode).toBe(1);
  });

  // 【補足】ConfigurationError 以外の想定外エラーは、メッセージにパスや資格情報が含まれうるので中身を出さず、
  // 固定の「起動に失敗した」という文言だけを表示することを確認する。
  it('keeps unexpected startup errors opaque', async () => {
    runMcp.mockRejectedValue(new Error('/secret/path and credential'));
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    await import('./main.js');

    expect(write).toHaveBeenCalledWith(
      '[external-context] External context startup failed.\n',
    );
  });
});
