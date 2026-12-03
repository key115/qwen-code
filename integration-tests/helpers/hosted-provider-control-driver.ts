/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Runtime Broker の「プロバイダー制御（provider control）」経路の障害耐性を検証するドライバー。
// CLI プロセスは起動せず、packages/cli/src/serve/managed-runtime-broker-client.ts の ManagedRuntimeBrokerClient を
// 直接使ってツール実行のライフサイクル（acquire → prepare → start → settled → release）を 1 ケースずつ駆動する。
// - Java 側 HostedWorkspaceToolTurnIT.providerRetriesKeepContractsAndCloseAdmissionOnMySql() が
//   runDriver(["start-retry","raw-contract","release-reply"], "provider-control") で起動する。
// - statusGateUrl の `/provider/<sessionId>/<phase>` は Java 側 HostedProviderControlProbe が提供し、
//   各フェーズ（prepared / settled / uncertain / resume / released）で MySQL 上の実行記録・所有者・状態を検証する。
// - ケース:
//   * start-retry: `:start` の応答を 1 回だけ握りつぶし（接続切断）、再試行しても実行は 1 回だけ（effect=once）であること。
//   * raw-contract: 制御 API を経由せず、生の HTTP 契約（executions:prepare / :start に payloadJson）で実行できること。
//   * release-reply: release の応答喪失（503 managed_runtime_unavailable）後に再試行して解放が完了すること。
// - 結果は `<config>.results` に書き出され、Java 側がそれを読み DB 記録と突き合わせる（assertReport）。
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import {
  parseManagedToolInvocationReference,
  type ManagedToolPrepareResponse,
} from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import type { ManagedToolInvocationStatus } from '@qwen-code/qwen-code-core/tools/managed-tool-runtime.js';
import {
  ManagedRuntimeBrokerClient,
  MANAGED_RUNTIME_BROKER_ROUTE_PREFIX,
} from '../../packages/cli/src/serve/managed-runtime-broker-client.js';
import { waitUntil } from './hosted-harness-process.js';
import { quotePosix } from './hosted-shell-quote.js';

const configPath = process.argv[2];
const config = JSON.parse(await readFile(configPath, 'utf8')) as {
  tenantId: string;
  brokerUrl: string;
  statusGateUrl: string;
  sessions: Array<{
    sessionId: string;
    workspaceId: string;
    directory: string;
    fault: string;
  }>;
};
// 【補足】ケースごとの記録。Java 側に返すレポートでもある。
// - runtimeSessionId / promptId: このドライバーが採番する識別子。
// - executionCallId: Broker が払い出した実行 ID。reference: ツール呼び出しの参照（同一性を表すフィールド群）。
// - reservation: executions:prepare に送った本文（冪等な再送の検証に使う）。
// - starts: 成功した `:start`（payloadJson 無し＝クライアント経由）の回数。drops: 意図的に応答を落とした回数。
// `{} as Record<string, unknown>` は空オブジェクトに型を付けるための型アサーション。
const reports = config.sessions.map((session) => ({
  ...session,
  runtimeSessionId: randomUUID(),
  promptId: randomUUID(),
  executionCallId: '',
  reference: {} as Record<string, unknown>,
  reservation: {} as Record<string, unknown>,
  starts: 0,
  drops: 0,
}));
let current = reports[0];
let proxyFailure: unknown;
const prefix = MANAGED_RUNTIME_BROKER_ROUTE_PREFIX + '/';
const token = 'hosted-tools-broker-token';
// 【補足】クライアントと Runtime Broker の間に置く中継プロキシ。
// 1. 要求のセッション ID が現在のケースのものかを確認する（別ケースの要求が混ざっていないこと）。
// 2. authorization / content-type だけを付け替えて Broker へ転送する。
// 3. 成功した executions:prepare の本文を reservation として保存し、`:start` の成功回数を数える。
// 4. start-retry ケースでは最初に成功した `:start` の応答を返さずに接続を破棄する（応答喪失の再現）。
//    Broker 側では実行が始まっているため、クライアントの再試行が二重実行にならないかを後で検証できる。
const proxy = createServer(async (req, res) => {
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const bytes = Buffer.concat(chunks);
    const body = bytes.length ? JSON.parse(bytes.toString()) : undefined;
    const url = new URL(req.url!, config.brokerUrl);
    assert.equal(
      body?.harnessSessionId ?? url.searchParams.get('harnessSessionId'),
      current.sessionId,
    );
    const start = url.pathname.endsWith(':start') && !('payloadJson' in body);
    const headers = new Headers();
    for (const name of ['authorization', 'content-type'] as const) {
      const value = req.headers[name];
      if (value !== undefined) headers.set(name, value);
    }
    const upstream = await fetch(url, {
      method: req.method,
      headers,
      ...(bytes.length ? { body: bytes } : {}),
      signal: AbortSignal.timeout(40_000),
    });
    const response = Buffer.from(await upstream.arrayBuffer());
    if (upstream.status === 200) {
      if (url.pathname.endsWith('/executions:prepare'))
        current.reservation = structuredClone(body);
      if (start) current.starts++;
    }
    if (
      start &&
      current.fault === 'start-retry' &&
      current.drops === 0 &&
      upstream.status === 200
    ) {
      assert.equal(
        JSON.parse(response.toString()).executionCallId,
        current.executionCallId,
      );
      current.drops++;
      res.destroy();
      return;
    }
    res.writeHead(upstream.status, {
      'content-type': 'application/json',
      'cache-control': upstream.headers.get('cache-control') ?? '',
    });
    res.end(response);
  } catch (cause) {
    proxyFailure = cause;
    res.destroy();
  }
});
await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
const address = proxy.address();
assert(address && typeof address !== 'string');
const baseUrl = `http://127.0.0.1:${address.port}`;
const client = new ManagedRuntimeBrokerClient({ baseUrl, token });
const signal = () => AbortSignal.timeout(45_000);

// 【補足】Java 側の検証サーバーに「現在のフェーズで DB 状態が正しいか」を確認させる。プロキシで例外が
// 起きていればそれを先に投げる。
async function evidence(phase: string) {
  if (proxyFailure) throw proxyFailure;
  const response = await fetch(
    new URL(`/provider/${current.sessionId}/${phase}`, config.statusGateUrl),
    { method: 'POST', signal: signal() },
  );
  const body = await response.text();
  assert.equal(response.status, 200, body);
  return JSON.parse(body);
}

// 【補足】ManagedRuntimeBrokerClient を通さずに Broker の生 API を直接 POST する（契約そのものの検証用）。
// 共通フィールド（protocolVersion・requestId・各セッション ID）を付け、期待ステータスを確認する。
// 200 のときは応答が同じプロトコル版・同じセッションを指していることも確認する。
async function request(route: string, fields: object, expected = 200) {
  const response = await fetch(new URL(prefix + route, baseUrl), {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      protocolVersion: 1,
      requestId: randomUUID(),
      harnessSessionId: current.sessionId,
      runtimeSessionId: current.runtimeSessionId,
      ...fields,
    }),
    signal: signal(),
  });
  const body = await response.json();
  assert.equal(response.status, expected, JSON.stringify(body));
  if (proxyFailure) throw proxyFailure;
  if (expected === 200) {
    assert.equal(body.protocolVersion, 1);
    assert.equal(body.harnessSessionId, current.sessionId);
    assert.equal(body.runtimeSessionId, current.runtimeSessionId);
  }
  return body;
}

// 【補足】同じ予約（reservation）のまま reference の 1 フィールド（policyRevision / capabilityDigest / invocationId）
// だけを変えて executions:prepare を再送し、409 runtime_idempotency_conflict で拒否されることを確認する。
// つまり冪等キーが同じでも中身が違う要求は「別物」として弾かれる（なりすまし・取り違えの防止）。
async function changedReference() {
  for (const field of ['policyRevision', 'capabilityDigest', 'invocationId']) {
    const original = current.reference[field] as string;
    const replacement =
      field === 'capabilityDigest'
        ? (original[0] === '0' ? '1' : '0') + original.slice(1)
        : original + '-changed';
    const rejected = await request(
      'executions:prepare',
      {
        ...current.reservation,
        reference: { ...current.reference, [field]: replacement },
      },
      409,
    );
    assert.equal(rejected.code, 'runtime_idempotency_conflict');
  }
}

try {
  // 【補足】ケースごとの手順:
  // 1. acquire でランタイムセッションを確保する。
  // 2. 実行を prepare する（raw: 生 API で直接 / それ以外: 制御 API で manifest → bind-history → begin-turn →
  //    prepare → （必要なら confirm）→ preflight を経てから prepareExecution）。
  // 3. 同じ予約の再送が同じ executionCallId を返すこと、不正な start・変更された reference が拒否されることを確認。
  // 4. start して settled（完了）まで待ち、再度の start が同じ結果を返す（再実行されない）ことを確認。
  // 5. release（release-reply では 1 回目が 503 になる）し、2 回目の release も true を返す（冪等）ことを確認。
  // 6. proof.txt が 'xx'（ツールの効果がちょうど 1 回）であることを確認する。
  for (current of reports) {
    const raw = current.fault === 'raw-contract';
    await client.acquire(
      {
        protocolVersion: 1,
        tenantId: config.tenantId,
        workspaceId: current.workspaceId,
        workspaceCwd: current.directory,
        sessionId: current.runtimeSessionId,
        turnKind: 'bootstrap',
      },
      current.sessionId,
      signal(),
    );
    const file = path.join(current.directory, 'proof.txt');
    // 【補足】raw は edit ツールで 'x'→'xx'、それ以外はシェルで proof.txt に 'x' を 1 文字追記する。
    // proof.txt は Java 側が 'x' で事前作成しており、どちらも 1 回実行されれば 'xx' になる。
    const toolName = raw ? 'edit' : 'run_shell_command';
    const input = raw
      ? { file_path: file, old_string: 'x', new_string: 'xx' }
      : {
          command:
            quotePosix(process.execPath) +
            ' -e ' +
            quotePosix("require('fs').appendFileSync('proof.txt', 'x')"),
        };
    const payloadJson = JSON.stringify({ toolName, input });
    let prepared: {
      executionCallId: string;
      status: ManagedToolInvocationStatus;
    };
    if (raw) {
      current.reference = {
        sessionId: current.runtimeSessionId,
        promptId: current.promptId,
        callId: randomUUID(),
        argsDigest:
          'sha256:' + createHash('sha256').update(payloadJson).digest('hex'),
      };
      prepared = await request('executions:prepare', {
        idempotencyKey: randomUUID(),
        turnId: current.promptId,
        toolCallId: current.reference['callId'],
        requestDigest: current.reference['argsDigest'],
        reference: current.reference,
      });
    } else {
      const control = (operation: Record<string, unknown>) =>
        client.control(
          current.runtimeSessionId,
          current.sessionId,
          operation,
          signal(),
        );
      const manifest = (await control({ kind: 'manifest' })) as {
        capabilityDigest: string;
        policyRevision: string;
      };
      const identity = {
        sessionId: current.runtimeSessionId,
        promptId: current.promptId,
        callId: randomUUID(),
        capabilityDigest: manifest.capabilityDigest,
        policyRevision: manifest.policyRevision,
      };
      await control({
        kind: 'bind-history',
        binding: {
          ownerSessionId: current.sessionId,
          ownerRuntimeSessionId: current.runtimeSessionId,
          executionCwd: current.directory,
          snapshots: [],
        },
      });
      await control({ kind: 'begin-turn', identity });
      const invocation = (await control({
        kind: 'prepare',
        identity,
        toolName,
        input,
      })) as ManagedToolPrepareResponse;
      const reference = parseManagedToolInvocationReference({
        ...identity,
        invocationId: invocation.invocationId,
        argsDigest: invocation.argsDigest,
      });
      for (const key of Object.keys(reference) as Array<
        keyof typeof reference
      >) {
        assert.equal(invocation[key], reference[key]);
      }
      current.reference = { ...reference };
      // 【補足】既定の権限が 'ask'（ユーザー確認が必要）なら、今回だけ許可（proceed_once）として確認を通す。
      if (invocation.defaultPermission === 'ask')
        await control({ kind: 'confirm', reference, outcome: 'proceed_once' });
      await control({ kind: 'preflight', reference });
      prepared = await client.prepareExecution(
        current.runtimeSessionId,
        current.sessionId,
        reference,
        signal(),
      );
    }
    current.executionCallId = prepared.executionCallId;
    assert.equal(prepared.status.state, 'prepared');
    const reservation = structuredClone(current.reservation);
    assert.equal(
      (await request('executions:prepare', reservation)).executionCallId,
      current.executionCallId,
    );
    await evidence('prepared');
    // 【補足】不正な start: raw では payloadJson 無し（400 runtime_payload_invalid）、それ以外では
    // クライアント経由で準備した実行に payloadJson を付けて送る（409 runtime_execution_conflict）。
    const invalidStart = async () => {
      const rejected = await request(
        `executions/${current.executionCallId}:start`,
        raw ? {} : { payloadJson },
        raw ? 400 : 409,
      );
      assert.equal(
        rejected.code,
        raw ? 'runtime_payload_invalid' : 'runtime_execution_conflict',
      );
    };
    await invalidStart();
    if (!raw) await changedReference();
    await evidence('prepared');
    const start = () =>
      raw
        ? request(`executions/${current.executionCallId}:start`, {
            payloadJson,
          }).then((body) => body.status)
        : client.startExecution(
            current.runtimeSessionId,
            current.sessionId,
            current.executionCallId,
            signal(),
          );
    // 【補足】start-retry ではプロキシが応答を落とすので 1 回目の start は失敗（reject）する。
    // `assert.rejects` は Promise が拒否されることを検証する（JUnit の assertThrows の非同期版）。
    if (current.fault === 'start-retry') {
      await assert.rejects(start);
      assert.equal(current.drops, 1);
    } else await start();
    // 【補足】実行状態をポーリングし、settled（完了）になるまで待つ。
    let settled: ManagedToolInvocationStatus | undefined;
    await waitUntil(async () => {
      settled = await client.getExecution(
        current.runtimeSessionId,
        current.sessionId,
        current.executionCallId,
        undefined,
        signal(),
      );
      return settled.state === 'settled';
    });
    assert.equal(settled!.result?.executionStatus, 'success');
    assert.deepEqual((await start()).result, settled!.result);
    await invalidStart();
    if (!raw) await changedReference();
    assert.equal(
      (await request('executions:prepare', reservation)).executionCallId,
      current.executionCallId,
    );
    await evidence('settled');
    const release = () =>
      client.release(current.runtimeSessionId, current.sessionId, signal());
    // 【補足】release-reply では Java 側プローブが最初の release 応答を失わせる。クライアントには再試行可能な 503 が届き、
    // DB 上は RELEASING（解放中）のまま。'uncertain' で確認後、'resume' で応答喪失を止めてから再度 release する。
    if (current.fault === 'release-reply') {
      await assert.rejects(release, {
        name: 'BrokerResponseError',
        status: 503,
        code: 'managed_runtime_unavailable',
        retryable: true,
      });
      await evidence('uncertain');
      await evidence('resume');
    }
    assert.equal(await release(), true);
    assert.equal(await release(), true);
    assert.deepEqual(
      await client.getExecution(
        current.runtimeSessionId,
        current.sessionId,
        current.executionCallId,
        undefined,
        signal(),
      ),
      settled,
    );
    await evidence('released');
    assert.equal(await readFile(file, 'utf8'), 'xx');
    // 【補足】非 raw では start が 2 回成功している（最初の実行と、settled 後の確認用の再 start）。
    // raw の start は payloadJson 付きなのでプロキシのカウント対象外で 0。
    assert.equal(current.starts, raw ? 0 : 2);
    console.log(
      `FG6F_PROVIDER ${current.fault}: original=${current.executionCallId}, effect=once, released=true`,
    );
  }
  if (proxyFailure) throw proxyFailure;
  // 【補足】Java 側（HostedProviderControlProbe.assertReport）が読むケース別レポートを書き出す。
  await writeFile(configPath + '.results', JSON.stringify(reports));
  console.log('HOSTED_PROVIDER_FAULTS_OK');
} catch (cause) {
  console.error('FG6F_PROVIDER ' + current.fault, JSON.stringify(current));
  throw proxyFailure ?? cause;
} finally {
  proxy.closeAllConnections();
  await new Promise<void>((resolve) => proxy.close(() => resolve()));
}
