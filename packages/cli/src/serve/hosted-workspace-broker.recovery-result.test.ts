/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it } from 'vitest';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';

// 【補足】このファイルの役割: HostedWorkspaceBroker.readSettledShellResult() のテスト。
// この関数は、Harness の再起動などで Shell ツールの実行結果を受け取り損ねたとき、Runtime Broker に
// 「元の実行（executionCallId）の確定済み結果」を問い合わせて読み戻す復旧（recovery）用の処理。
// 読み戻した結果はモデルに「実際に起きたこと」として渡されるため、別セッション・別実行・別バインディングの
// 結果を取り違えると誤った事実をモデルに与えてしまう。そこで応答の識別子や形式を厳格に検証する。
// テストでは node:http で偽の Runtime Broker を立て、応答の一部を壊して拒否されることを確認する。
// また、復旧の読み出しは GET 1 回だけで、新たな prepare/execute（作業の開始）を起こさないことも確認する。

// 【補足】各テスト後に偽サーバーの接続を切って閉じる。`server!` は「ここでは undefined でない」という非 null アサーション。
let server: Server | undefined;
afterEach(async () => {
  server?.closeAllConnections();
  if (server)
    await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = undefined;
});

// 【補足】偽の Runtime Broker を起動し、そこに接続した HostedWorkspaceBroker を返す。
// change を指定すると、正常な応答の 1 か所を壊す（例: 'harness' ならセッション ID を別物にする）。
// 'unknown' のときは 409 + runtime_broker_execution_unknown（Broker 側でも結果不明）を返す。
// requests には受けたリクエスト（メソッド + パス）を記録し、余計な呼び出しが無いかの確認に使う。
async function fixture(change?: string) {
  const requests: string[] = [];
  const result = {
    executionStatus: 'cancelled',
    responseParts: [{ text: 'original preview' }],
    capture: {
      captureStatus: 'unavailable',
      captureReason: 'producer_lost',
      manifest: null,
      previewTruncated: true,
      deliveryStatus: 'blocked',
    },
  };
  // 【補足】正常な応答。プロトコル版 1、両セッション ID、実行 ID、バインディング ID、世代（文字列の 10 進数）、
  // そして settled（確定済み）の結果を持つ。`Record<string, unknown>` は Java の Map<String, Object> に相当する型。
  const response: Record<string, unknown> = {
    protocolVersion: 1,
    harnessSessionId: 'session',
    runtimeSessionId: 'original-runtime',
    executionCallId: 'original-call',
    runtimeBindingId: 'original-binding',
    bindingGeneration: '7',
    status: { state: 'settled', result },
  };
  if (change === 'harness') response['harnessSessionId'] = 'other';
  if (change === 'runtime') response['runtimeSessionId'] = 'other';
  if (change === 'execution') response['executionCallId'] = 'other';
  if (change === 'binding') response['runtimeBindingId'] = '';
  if (change === 'protocol-version') response['protocolVersion'] = 2;
  if (change === 'non-string-generation') response['bindingGeneration'] = 7;
  if (change === 'zero-generation') response['bindingGeneration'] = '0';
  if (change === 'overflow')
    response['bindingGeneration'] = '9223372036854775808';
  if (change === 'executing')
    response['status'] = { state: 'executing', result };
  if (change === 'missing-result') response['status'] = { state: 'settled' };
  if (change === 'malformed-legacy-status')
    response['status'] = {
      state: 'settled',
      result: { executionStatus: ['cancelled'], responseParts: [] },
    };
  // 【補足】サーバー側でもクエリパラメータ（harnessSessionId / runtimeSessionId）が正しく付いているか検証する。
  server = createServer((request, reply) => {
    const url = new URL(request.url!, 'http://127.0.0.1');
    requests.push(`${request.method} ${url.pathname}`);
    expect(url.searchParams.get('harnessSessionId')).toBe('session');
    expect(url.searchParams.get('runtimeSessionId')).toBe('original-runtime');
    reply.writeHead(change === 'unknown' ? 409 : 200, {
      'Content-Type': 'application/json',
    });
    reply.end(
      JSON.stringify(
        change === 'unknown'
          ? { code: 'runtime_broker_execution_unknown' }
          : response,
      ),
    );
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const broker = new HostedWorkspaceBroker(
    {
      baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      token: 'test-only',
    },
    { tenantId: 'tenant', workspaceId: 'workspace', sessionId: 'session' },
    'original-runtime',
  );
  return { broker, requests, result };
}

// 【補足】正常系: 確定済みの結果とバインディング世代がそのまま返り、リクエストは結果取得の GET 1 回だけ。
// broker.runtime が undefined のまま = ランタイムのリース獲得（acquire）もしていないことを確認する。
it('reads the original settled Shell result without preparing or starting work', async () => {
  const { broker, requests, result } = await fixture();
  await expect(broker.readSettledShellResult('original-call')).resolves.toEqual(
    {
      bindingGeneration: '7',
      result,
    },
  );
  expect(requests).toEqual([
    'GET /internal/runtime-broker/v1/executions/original-call',
  ]);
  expect(broker.runtime).toBeUndefined();
});

// 【補足】応答を 1 か所ずつ壊し、どれも例外で拒否されることを確認する（いずれも GET 1 回だけで終わる）:
//   harness / runtime / execution: 問い合わせたものと違うセッション・実行の結果
//   binding: バインディング ID が空 / protocol-version: 未知のプロトコル版
//   non-string-generation / zero-generation / overflow: 世代が数値型・0・64 ビット符号付き整数の範囲外
//   executing: まだ実行中（確定していない）/ missing-result: 結果が無い
//   malformed-legacy-status: 旧形式の結果だが executionStatus の型が不正
//   unknown: Broker 側でも実行結果が不明（409）
it.each([
  'harness',
  'runtime',
  'execution',
  'binding',
  'protocol-version',
  'non-string-generation',
  'zero-generation',
  'overflow',
  'executing',
  'missing-result',
  'malformed-legacy-status',
  'unknown',
])('refuses recovered Shell evidence with %s', async (change) => {
  const { broker, requests } = await fixture(change);
  await expect(
    broker.readSettledShellResult('original-call'),
  ).rejects.toThrow();
  expect(requests).toEqual([
    'GET /internal/runtime-broker/v1/executions/original-call',
  ]);
});
