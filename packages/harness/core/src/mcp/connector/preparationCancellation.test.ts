/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { expect, it, vi } from 'vitest';
import { McpManager } from '../mcpManager.js';
import type { McpConnectOutcome } from './types.js';

// 【補足】このファイルの役割: McpManager（../mcpManager.ts）が MCP サーバーへの接続準備中
// （コネクターの connect() がまだ終わっていない状態）にサーバーを無効化されたときの後始末を検証する。
// 確認する 3 点:
//   1. 無効化（reloadUserMcpServers を空リストで再実行）すると connect() に渡した
//      中断シグナル（AbortSignal）が aborted になる
//   2. 同じキーのサーバーを再度有効化すると、新しい接続試行がきちんと始まる（古い試行に塞がれない）
//   3. キャンセル後に遅れて返ってきた transport は start() されず close() される（接続リークを防ぐ）
// Java でいえば「Future をキャンセルした後に結果が届いても、そのリソースを確実に閉じる」ことの検証。

it('cancels connector preparation, allows same-key re-enable and closes a late transport', async () => {
  // 【補足】`let x!: T` は「後で必ず代入される」と TypeScript に伝える確定代入アサーション。
  // release はモックの connect() が返す Promise を外から解決（resolve）するための関数で、
  // 「接続準備がいつ終わるか」をテスト側で制御するために使う。
  let release!: (value: McpConnectOutcome) => void;
  let signal!: AbortSignal;
  // 【補足】HTTP コネクターのモック。渡された中断シグナルを保存し、release が呼ばれるまで
  // 解決しない Promise を返す（＝接続準備が「保留中」のまま止まる状態を作る）。
  const connector = { connect: vi.fn(async (_request, context) => {
    signal = context.signal;
    return new Promise<McpConnectOutcome>(resolve => { release = resolve; });
  }) };
  // 【補足】ResourceService は使わないので `{} as never` でダミーを渡す。
  // コネクターマップは 'http' → 上のモックだけ。最後の引数は環境変数サニタイズ設定（無効化）。
  const pool = new McpManager({} as never, new Map([['http', connector]]), 'test', false,
    { enableEnvironmentVariableRedaction: false, allowedEnvironmentVariables: [], blockedEnvironmentVariables: [] });
  const item = { key: { source: 'managed-admin:org:1' as const, name: 'docs' }, config: { type: 'http' as const, url: 'http://127.0.0.1/mcp' }, rootsDir: '/tmp' };
  const close = vi.fn(async () => {});
  const start = vi.fn(async () => {});
  try {
    // 【補足】手順 1: サーバーを有効化。await しないので接続準備は保留中のまま進む。
    const connecting = pool.reloadUserMcpServers([item]);
    await vi.waitFor(() => expect(release).toBeDefined());
    // 【補足】手順 2: 空リスト + connectOnly=空集合で再読み込み＝サーバーを無効化。
    // これにより保留中の接続準備がキャンセルされ、シグナルが aborted になるはず。
    await pool.reloadUserMcpServers([], undefined, undefined, new Set());
    expect(signal.aborted).toBe(true);
    await connecting;
    // 【補足】手順 3: 同じキーで再有効化。2 回目の connect() は失敗させるが、
    // 呼ばれたこと自体（=古いキャンセル済み試行に塞がれていないこと）を確認する。
    connector.connect.mockRejectedValueOnce(new Error('second attempt'));
    await pool.reloadUserMcpServers([item]);
    expect(connector.connect).toHaveBeenCalledTimes(2);
    // 【補足】手順 4: キャンセル済みの 1 回目の接続準備が今になって transport を返す。
    // マネージャーはこれを使わず close() し、start() は呼ばないことを確認する。
    release({ transport: { close, start } as never });
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(start).not.toHaveBeenCalled();
  } finally { await pool.dispose(); }
});
