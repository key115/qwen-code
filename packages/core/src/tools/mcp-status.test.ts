/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: mcp-status.ts の「サーバーごとの直近エラー（last error）保持」機能の単体テスト。
// MCP サーバーへの接続失敗理由を recordMCPServerLastError() で記録し、getMCPServerLastError() で読み出す。
// 主な利用者は packages/cli/src/commands/mcp/reconnect.ts（`qwen mcp reconnect`）で、
// 接続できなかった理由をユーザーに表示するために使う。記録は mcp-client.ts の接続処理から行われる。
// 状態はモジュールレベルのグローバルな Map に保持されるため、各テスト後に removeMCPServerStatus() で掃除する。
import { afterEach, describe, expect, it } from 'vitest';
import {
  getMCPServerLastError,
  MCPServerStatus,
  recordMCPServerLastError,
  removeMCPServerStatus,
  updateMCPServerStatus,
} from './mcp-status.js';

describe('mcp-status last-error carrier (issue #9944)', () => {
  // Discovery is best-effort and swallows connect errors (debugLogger only),
  // so the status enum alone cannot tell a consumer WHY a server is not
  // CONNECTED. The registry therefore carries the most recent failure cause
  // per server for consumers like `qwen mcp reconnect`.
  //
  // 日本語
  // ディスカバリー（discovery: 起動時にサーバーへ接続してツール一覧を取得する処理）はベストエフォートで、
  // 接続エラーは debugLogger に出すだけで握りつぶされる。そのためステータスの列挙値（enum）だけでは、
  // サーバーが CONNECTED でない「理由」を利用側に伝えられない。そこでレジストリは
  // `qwen mcp reconnect` などの利用側のために、サーバーごとに直近の失敗原因を保持している。
  const serverName = 'last-error-carrier-server';

  // 【補足】グローバル状態がテスト間で漏れないよう、毎回このサーバーのエントリを削除する。
  afterEach(() => {
    removeMCPServerStatus(serverName);
  });

  // 【補足】一度も失敗を記録していなければ undefined（Java の null 相当）を返すこと。
  it('returns undefined when no failure was recorded', () => {
    expect(getMCPServerLastError(serverName)).toBeUndefined();
  });

  // 【補足】記録した文字列がそのまま読み出せる（往復できる）こと。
  it('round-trips a recorded failure cause', () => {
    recordMCPServerLastError(serverName, 'connect ECONNREFUSED 127.0.0.1:3939');
    expect(getMCPServerLastError(serverName)).toBe(
      'connect ECONNREFUSED 127.0.0.1:3939',
    );
  });

  // 【補足】失敗が繰り返された場合は最新の原因で上書きされる（履歴は持たない）こと。
  it('keeps the most recent cause when failures repeat', () => {
    recordMCPServerLastError(serverName, 'first cause');
    recordMCPServerLastError(serverName, 'second cause');
    expect(getMCPServerLastError(serverName)).toBe('second cause');
  });

  // 【補足】接続失敗後にステータスが DISCONNECTED に更新されても原因は消えないこと。
  // 消えてしまうと、reconnect コマンドが「なぜ切断中か」を表示できなくなる。
  it('keeps the recorded cause across DISCONNECTED status writes', () => {
    recordMCPServerLastError(serverName, 'HTTP 401 Unauthorized');
    updateMCPServerStatus(serverName, MCPServerStatus.DISCONNECTED);
    expect(getMCPServerLastError(serverName)).toBe('HTTP 401 Unauthorized');
  });

  // 【補足】接続に成功（CONNECTED）したら古いエラーは意味を失うので自動的に消去されること。
  it('clears the recorded cause when the server reaches CONNECTED', () => {
    recordMCPServerLastError(serverName, 'HTTP 401 Unauthorized');
    updateMCPServerStatus(serverName, MCPServerStatus.CONNECTED);
    expect(getMCPServerLastError(serverName)).toBeUndefined();
  });

  // 【補足】サーバー自体がレジストリから削除されたら、エラー情報も一緒に消えること（メモリリーク防止）。
  it('clears the recorded cause when the server is removed from the registry', () => {
    recordMCPServerLastError(serverName, 'spawn ENOENT');
    removeMCPServerStatus(serverName);
    expect(getMCPServerLastError(serverName)).toBeUndefined();
  });
});
