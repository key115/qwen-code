/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-terminal-routes.ts の registerManagedTerminalRoutes()（ワーカーに
// 端末制御ルートを登録する関数）と managed-runtime-terminal.ts の ManagedRuntimeTerminals の結合テスト。
// 実際に HTTP サーバーと WebSocket で擬似端末（PTY）に接続し、Java 側の検証テストと共有する
// 契約フィクスチャ（contracts/managed-terminal-control-v1.fixtures.json）の各ケースについて、
// 端末を該当状態（running / released / spawn 失敗 / unknown）にしてから制御ルートの応答が
// フィクスチャと完全一致することを確認する。加えて、不正なエンベロープが 400 で拒否されることも検証する。

import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import express from 'express';
import { WebSocket } from 'ws';
import { MANAGED_TERMINAL_ROUTE } from '@qwen-code/qwen-code-core/managed-runtime/managed-terminal-protocol.js';
import type { WebTerminalRegistry } from '@qwen-code/qwen-code-core/services/web-terminal-registry.js';
import {
  ManagedRuntimeTerminals,
  MANAGED_RUNTIME_TERMINAL_ROUTE,
} from './managed-runtime-terminal.js';
import {
  MANAGED_TERMINAL_WORKER_ROUTE,
  registerManagedTerminalRoutes,
} from './managed-terminal-routes.js';

// The shared envelope fixture is also consumed by the Java validator test
// (ManagedTerminalProtocolTest), so a key rename on either side reds its own
// suite instead of drifting into a runtime managed_terminal_response_invalid.
// 共有エンベロープのフィクスチャは Java の検証テスト（ManagedTerminalProtocolTest）からも読まれる。
// そのため、どちらかの側でキー名を変えると、実行時に managed_terminal_response_invalid として
// ずれが表面化する前に、その側のテストスイートが失敗（赤に）する。
// 【補足】`new URL(相対パス, import.meta.url)` は ESM で現在のファイル基準の URL を作る定番の書き方で、
// readFileSync は URL オブジェクトもパスとして受け取れる。
const fixtures = JSON.parse(
  readFileSync(
    new URL(
      './contracts/managed-terminal-control-v1.fixtures.json',
      import.meta.url,
    ),
    'utf8',
  ),
) as {
  path: string;
  runtimeSessionId: string;
  cases: Array<{
    name: string;
    request: {
      protocolVersion: number;
      runtimeSessionId: string;
      operation: {
        kind: string;
        operationId: string;
        sessionKey: { tenantId: string; sessionId: string };
        targetOperationId: string;
      };
    };
    response: {
      protocolVersion: number;
      runtimeSessionId: string;
      operation: { operationId: string; state: string };
    };
  }>;
};

// 【補足】ワーカーの身元（トークン・リース ID・エポック）と、それに一致する認証ヘッダー。
const IDENTITY = { token: 'test-token', leaseId: 'lease-1', epoch: 7 };
const AUTH_HEADERS = {
  Authorization: 'Bearer test-token',
  'Cache-Control': 'no-store',
  'X-Qwen-Managed-Lease-Id': 'lease-1',
  'X-Qwen-Managed-Lease-Epoch': '7',
  'Content-Type': 'application/json',
};
const SESSION_ID = 'session-a';

let server: Server | undefined;
let terminals: ManagedRuntimeTerminals | undefined;
const sockets: WebSocket[] = [];

// 【補足】後始末: 開いた WebSocket を強制切断し、端末群を破棄（PTY プロセスの終了）、HTTP サーバーを閉じる。
afterEach(async () => {
  for (const ws of sockets.splice(0)) {
    try {
      ws.terminate();
    } catch {
      // already gone
      // 既に切断済み
    }
  }
  terminals?.dispose();
  terminals = undefined;
  if (server) {
    const closing = server;
    server = undefined;
    await new Promise<void>((resolve) => {
      closing.close(() => resolve());
      closing.closeAllConnections();
    });
  }
});

// 【補足】ManagedRuntimeTerminals と Express アプリを組み立て、制御ルートを登録し、
// terminals.register(server) で HTTP サーバーの upgrade（WebSocket 接続）を処理させる。
// ポート 0 で空きポートに listen し、origin URL を返す。
async function start(): Promise<string> {
  terminals = new ManagedRuntimeTerminals(IDENTITY, process.cwd(), process.env);
  const app = express();
  registerManagedTerminalRoutes(app, IDENTITY, terminals);
  server = createServer(app);
  terminals.register(server);
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
}

// 【補足】制御ルートに JSON を POST し、ステータスと応答ボディを返すヘルパー。
async function post(
  origin: string,
  body: unknown,
): Promise<{ status: number; body: unknown }> {
  const response = await fetch(origin + MANAGED_TERMINAL_WORKER_ROUTE.path, {
    method: 'POST',
    headers: AUTH_HEADERS,
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

// 【補足】端末 WebSocket に接続する。terminalId・cwd（ここではセッション ID）・replay=1 をクエリで渡し、
// 'open' で resolve、'error' または 15 秒のタイムアウトで reject する Promise を返す。
function connect(origin: string, terminalId: string): Promise<WebSocket> {
  const url =
    origin.replace('http://', 'ws://') +
    `${MANAGED_RUNTIME_TERMINAL_ROUTE.path}?terminalId=${terminalId}` +
    `&cwd=${encodeURIComponent(SESSION_ID)}&replay=1`;
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: AUTH_HEADERS });
    sockets.push(ws);
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error('terminal attach timed out'));
    }, 15_000);
    ws.once('open', () => {
      clearTimeout(timer);
      resolve(ws);
    });
    ws.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

// 【補足】端末に接続して `echo mwt-echo-ok` を送り、出力にマーカーが現れるまで待つ。
// これにより「シェルが実際に起動して入出力できる（running）」状態を確実に作る。
async function attachAndEcho(
  origin: string,
  terminalId: string,
): Promise<WebSocket> {
  const ws = await connect(origin, terminalId);
  const echoed = new Promise<void>((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => {
      ws.off('message', onMessage);
      reject(new Error('output marker timed out'));
    }, 15_000);
    const onMessage = (data: Buffer | string) => {
      buffer += data.toString();
      if (buffer.includes('mwt-echo-ok')) {
        clearTimeout(timer);
        ws.off('message', onMessage);
        resolve();
      }
    };
    ws.on('message', onMessage);
  });
  ws.send('echo mwt-echo-ok\r');
  await echoed;
  return ws;
}

/** Drives the real producer into the state each fixture case names. （各フィクスチャケースが名指しする状態へ、実際の端末プロデューサーを遷移させる） */
async function prepare(
  name: string,
  terminalId: string,
  origin: string,
): Promise<void> {
  switch (name) {
    case 'running-status':
      await attachAndEcho(origin, terminalId);
      return;
    // 【補足】released-terminate: 端末を起動しておき、続くリクエスト（terminal-terminate）で解放させる。
    case 'released-terminate':
      await attachAndEcho(origin, terminalId);
      return;
    case 'released-status':
      // The preceding released-terminate case already released this id.
      // 直前の released-terminate ケースで、この ID は既に解放されている。
      return;
    // 【補足】failed-spawn-status: 実際に spawn 失敗を起こすのは難しいため、内部状態（owners と
    // registry.failedCreations）を型キャストで直接書き換えて「生成に失敗した端末」を再現する。
    case 'failed-spawn-status': {
      const internals = terminals as unknown as {
        owners: Map<string, string>;
        registry: WebTerminalRegistry;
      };
      internals.owners.set(terminalId, SESSION_ID);
      (
        internals.registry as unknown as { failedCreations: Set<string> }
      ).failedCreations.add(terminalId);
      return;
    }
    case 'unknown-status':
      return;
    default:
      throw new Error(`unknown fixture case: ${name}`);
  }
}

describe('managed terminal control route envelope conformance', () => {
  // 【補足】ルートパスが共有フィクスチャ（Java 側も参照）のパスと一致することを固定する。
  it('pins the route path to the shared fixture the Java validator reads', () => {
    expect(MANAGED_TERMINAL_WORKER_ROUTE.path).toBe(fixtures.path);
    expect(MANAGED_TERMINAL_ROUTE).toBe(fixtures.path);
  });

  // 【補足】フィクスチャの全ケースを順番に実行する（順序依存: released-status は直前の
  // released-terminate の結果を前提にする）。応答が 200 かつフィクスチャと完全一致することを検証。
  it('answers every shared case with the exact fixture body', async () => {
    const origin = await start();
    for (const testCase of fixtures.cases) {
      const terminalId = testCase.request.operation.targetOperationId;
      await prepare(testCase.name, terminalId, origin);
      const answer = await post(origin, testCase.request);
      expect(answer.status).toBe(200);
      expect(answer.body).toEqual(testCase.response);
      expect(
        (answer.body as { operation: { operationId: string } }).operation
          .operationId,
      ).toBe(terminalId);
    }
  });

  // 【補足】有効なリクエストを基準に 1 箇所ずつ壊した不正入力（空オブジェクト・配列・欠落・余分なキー・
  // 誤ったバージョン・空/非文字列の ID・未知の操作種別・513 文字の長すぎる ID など）が、すべて
  // 400 + managed_terminal_invalid で拒否されることを検証する。
  const valid = fixtures.cases[0].request;
  const operation = valid.operation;
  it.each([
    ['an empty object', {}],
    ['an array body', []],
    [
      'a missing operation',
      { protocolVersion: 1, runtimeSessionId: valid.runtimeSessionId },
    ],
    ['an extra envelope key', { ...valid, extra: true }],
    ['a wrong protocol version', { ...valid, protocolVersion: 2 }],
    ['an empty runtimeSessionId', { ...valid, runtimeSessionId: '' }],
    ['a non-string runtimeSessionId', { ...valid, runtimeSessionId: 7 }],
    [
      'an unknown operation kind',
      { ...valid, operation: { ...operation, kind: 'terminal-reboot' } },
    ],
    [
      'an extra operation key',
      { ...valid, operation: { ...operation, extra: true } },
    ],
    [
      'a missing session key',
      {
        ...valid,
        operation: {
          kind: operation.kind,
          operationId: operation.operationId,
          targetOperationId: operation.targetOperationId,
        },
      },
    ],
    [
      'an empty target operation id',
      { ...valid, operation: { ...operation, targetOperationId: '' } },
    ],
    [
      'an oversized operation id',
      { ...valid, operation: { ...operation, operationId: 'x'.repeat(513) } },
    ],
  ])('refuses %s with managed_terminal_invalid', async (_name, body) => {
    const origin = await start();
    const answer = await post(origin, body);
    expect(answer.status).toBe(400);
    expect(answer.body).toEqual({ code: 'managed_terminal_invalid' });
  });
});
