/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import readline from 'node:readline';

// 【補足】このファイルの役割: MCP のタイムアウト挙動をテストするための最小の偽 MCP サーバー。
// packages/harness/core/src/mcp/tools/mcp-client-stdio-timeout.test.ts が子プロセスとして起動し、
// 標準入出力（stdio）上で 1 行 1 メッセージの JSON-RPC 2.0 をやり取りする。
// - initialize / tools/list: 環境変数で指定した時間だけ遅らせて応答する（接続・ツール探索の段階に
//   ツール実行用のタイムアウトが誤って適用されないことを確かめるため）
// - tools/call: わざと 5 秒間応答しない（クライアント側のハードタイムアウトを発生させるため）
// - notifications/cancelled: クライアントがキャンセルしたら保留中の応答タイマーを止める
// 本番コードではなくテスト専用のフィクスチャ。

// 【補足】tools/call のリクエスト ID → 遅延応答用タイマー。キャンセル通知や終了時に止めるために保持する。

const pendingCalls = new Map();
const initializeDelayMs = Number.parseInt(
  process.env['MCP_TIMEOUT_FIXTURE_INITIALIZE_DELAY'] ?? '0',
  10,
);
const listDelayMs = Number.parseInt(
  process.env['MCP_TIMEOUT_FIXTURE_LIST_DELAY'] ?? '0',
  10,
);

// 【補足】JSON を 1 行にして標準出力へ書く（stdio トランスポートは改行区切りでメッセージを区切る）。
function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

const lines = readline.createInterface({ input: process.stdin });
lines.on('line', (line) => {
  const message = JSON.parse(line);

  // 【補足】接続の初期化ハンドシェイク。対応プロトコル版とツール機能を持つことを返す。
  if (message.method === 'initialize') {
    setTimeout(() => {
      send({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          protocolVersion: '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'timeout-test', version: '1.0.0' },
        },
      });
    }, initializeDelayMs);
    return;
  }

  if (message.method === 'tools/list') {
    setTimeout(() => {
      send({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          tools: [
            {
              name: 'slowTool',
              inputSchema: { type: 'object', properties: {} },
            },
          ],
        },
      });
    }, listDelayMs);
    return;
  }

  // 【補足】ツール呼び出しには 5 秒後にしか応答しない。テスト側はそれより短いタイムアウトを設定し、
  // クライアントが待ちきれずに打ち切ることを確認する。
  if (message.method === 'tools/call') {
    const timer = setTimeout(() => {
      pendingCalls.delete(message.id);
      send({
        jsonrpc: '2.0',
        id: message.id,
        result: { content: [{ type: 'text', text: 'too late' }] },
      });
    }, 5_000);
    pendingCalls.set(message.id, timer);
    return;
  }

  // 【補足】キャンセル通知（ID を持たない通知メッセージ）。params.requestId が対象の呼び出し。
  if (message.method === 'notifications/cancelled') {
    const timer = pendingCalls.get(message.params?.requestId);
    if (timer) {
      clearTimeout(timer);
      pendingCalls.delete(message.params.requestId);
    }
  }
});

// 【補足】標準入力が閉じたら（クライアントが切断したら）、残っているタイマーを全部止めて
// プロセスが自然に終了できるようにする。
lines.on('close', () => {
  for (const timer of pendingCalls.values()) clearTimeout(timer);
});
