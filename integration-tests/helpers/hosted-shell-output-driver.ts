/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: FG6f「シェル出力障害ゲート」のドライバースクリプト。
// managed-agent-server の HostedWorkspaceToolTurnIT.shellOutputFailuresNeverReplayEffectsOnMySql()（Java）が
// runDriver(cases, "shell-output") で `node --import tsx integration-tests/helpers/hosted-shell-output-driver.ts <config.json>`
// として起動する。ケース（fault）は publisher-kill / worker-kill / receipt-failure / receipt-reply の 4 つ。
// 構成:
//   daemon（HostedHarnessProcess = qwen serve の Hosted Harness）
//     → このファイルの中継プロキシ（proxy）→ Spring 製の managed セッションストア / Runtime Broker
//   フェイク OpenAI サーバーは 1 回目の呼び出しで run_shell_command（1 MiB の stdout を書く Node スクリプト）を返す。
// プロキシは通過する要求を検査・記録し、ケースに応じて障害を注入する（daemon の SIGKILL、ワーカーの kill、
// ツール受領（tool.receipt）コミットの失敗・応答喪失）。Java 側の HostedShellOutputProbe が statusGateUrl の
// /shell-output/{sessionId}/{phase} で DB 状態を検査し、ワーカー kill も行う。
// 検証したいこと: どの障害でもシェルの副作用（proof.txt への追記）がちょうど 1 回だけで、再起動後のコールドロードは
// 「回復が必要」（hosted_turn_recovery_required）として止まり、ツールを再実行しないこと。
// 成功時は HOSTED_SHELL_OUTPUT_FAULTS_OK を出力し、<config>.results に各ケースのレポートを書く。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { constants } from 'node:fs';
import { type FileHandle, open, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { fakeToolCall, startFakeOpenAIServer } from '../fake-openai-server.js';
import { HostedHarnessProcess, waitUntil } from './hosted-harness-process.js';
import { relayUpstream } from './hosted-relay-headers.js';
import { isLegitimateMountRelease } from './hosted-mount-release.js';
import { quotePosix } from './hosted-shell-quote.js';

// 【補足】設定 JSON（Java 側が書き出す）: テナント、ストア/Broker の URL、Java 側検査エンドポイント、
// ケースごとのセッション（ID・ワークスペース ID・作業ディレクトリ・障害名）。
const configPath = process.argv[2];
const config = JSON.parse(await readFile(configPath, 'utf8')) as {
  tenantId: string;
  storeUrl: string;
  brokerUrl: string;
  statusGateUrl: string;
  sessions: Array<{
    sessionId: string;
    workspaceId: string;
    directory: string;
    fault: string;
  }>;
};
type Transaction = {
  transactionId: string;
  recordBytesBase64: string;
};
// 【補足】ケースごとの観測記録。promptId はこのターンの ID、executionCallId は Broker の prepare 応答で決まる実行 ID、
// modelCalls はフェイクモデルの呼び出し回数、injections は障害注入回数、operations はプロキシを通った
// Broker 操作名の列、prefix は保存された 1 MiB 出力プレフィックスのリソース、target/targetDigest は
// tool.receipt を含むコミット要求（再試行で同一内容が送られることの照合用）、restoreTransactions は
// コールドロード時に読まれたトランザクション。`undefined as T | undefined` は型を広げるための書き方。
const reports = config.sessions.map((session) => ({
  ...session,
  promptId: randomUUID(),
  executionCallId: '',
  idempotencyKey: '',
  modelCalls: 0,
  injections: 0,
  operations: [] as string[],
  signals: [] as unknown[],
  prefix: undefined as { resourceId: string; digest: string } | undefined,
  target: undefined as Transaction | undefined,
  targetDigest: '',
  receipt: undefined as Record<string, unknown> | undefined,
  restoreTransactions: [] as Transaction[],
}));
let current = reports[0];
let cli = new HostedHarnessProcess();
let clientId = '';
let restoring = false;
let proxyFailure: unknown;

// 【補足】トランザクションのレコード本体（Base64 の JSONL）から managed セッションイベントだけを取り出す。
function events(transaction: Transaction) {
  return Buffer.from(transaction.recordBytesBase64, 'base64')
    .toString()
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line))
    .filter((record) => record.subtype === 'managed_session_event_v1')
    .map((record) => record.managedSession);
}

// 【補足】Java 側の HostedShellOutputProbe に段階（prepared / prefix / kill-worker / state / finished）を通知し、
// DB 状態の検査（とワーカー kill）をさせる。200 以外は Java 側の検査失敗を意味する。
async function control(phase: string) {
  if (proxyFailure) throw proxyFailure;
  const response = await fetch(
    new URL(
      '/shell-output/' + current.sessionId + '/' + phase,
      config.statusGateUrl,
    ),
    { method: 'POST', signal: AbortSignal.timeout(15_000) },
  );
  const text = await response.text();
  assert.equal(response.status, 200, text);
  return JSON.parse(text);
}

// 【補足】daemon プロセスを SIGKILL で強制終了し、シグナルで終了したことを確認して記録する。
async function killHarness() {
  assert(cli.child?.pid);
  const pid = cli.child.pid;
  const exited = once(cli.child, 'exit');
  assert(cli.child.kill('SIGKILL'));
  const [code, signal] = await exited;
  assert.equal(code, null);
  assert.equal(signal, 'SIGKILL');
  current.signals.push({ process: 'harness', pid, signal });
}

// 【補足】*-kill ケースでは、シェルが実行する生成スクリプトが名前付きパイプ（FIFO）output-gate の読み取りで
// 1 MiB 出力後にブロックしている。FIFO を非ブロッキングの書き込みで開き（読み手がまだいなければ ENXIO なので再試行）、
// "finish" を書いて生成スクリプトを最後まで進めさせる。
async function finishProducer() {
  let writer: FileHandle | undefined;
  try {
    await waitUntil(async () => {
      try {
        writer = await open(
          path.join(current.directory, 'output-gate'),
          constants.O_WRONLY | constants.O_NONBLOCK,
        );
        return true;
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== 'ENXIO') throw cause;
        return false;
      }
    });
    assert(writer);
    await writer.write('finish');
  } finally {
    await writer?.close();
  }
}

// 【補足】中継プロキシ本体。/internal/managed-session-store/ で始まる要求はストアへ、それ以外は Broker へ転送する。
// 処理の流れ:
// 1. ボディ（またはクエリ）を読み、対象セッションが現在のケースであることを確認する。
// 2. Broker 要求なら操作名を記録し、コールドロード中に実行系の操作が来ていないこと、acknowledge/release が
//    呼ばれないこと（回復が必要な状態のまま解放しない）などを検査する。
// 3. tool.receipt を含むコミット（target）を検出し、receipt-* ケースの注入回数を数える（再試行は最大 3 回、内容同一）。
// 4. 上流へ転送し、障害ケースに応じてステータスを検査する（receipt-failure は 500、409 は想定した回復系コードのみ）。
// 5. prepare 応答で executionCallId を記録、1 MiB プレフィックス公開時に Java 検査と kill 系の障害を注入する。
// 6. receipt-reply では応答をクライアントに返さず接続を切る（応答喪失）。それ以外は relayUpstream で返す。
// 例外は proxyFailure に保存し、メインの流れで投げ直す（リクエストハンドラー内の例外はプロセスを落とさないため）。
const proxy = createServer(async (req, res) => {
  try {
    const store = req.url!.startsWith('/internal/managed-session-store/');
    const url = new URL(req.url!, store ? config.storeUrl : config.brokerUrl);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks);
    const fields = body.length
      ? JSON.parse(body.toString())
      : Object.fromEntries(url.searchParams);
    const sessionId = store
      ? url.pathname.match(/\/sessions\/([^/]+)/)?.[1]
      : fields.harnessSessionId;
    assert.equal(sessionId, current.sessionId);
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers))
      if (value && !['host', 'connection', 'content-length'].includes(name))
        headers.set(name, Array.isArray(value) ? value.join(',') : value);
    const operation =
      req.method === 'GET' ? 'status' : url.pathname.split(':').at(-1)!;
    const executionId = url.pathname.match(/\/executions\/([^/:]+)/)?.[1];
    if (!store) {
      const harnessScoped =
        req.method === 'POST' &&
        [
          '/internal/runtime-broker/v1/runtimes:warm',
          '/internal/runtime-broker/v1/runtimes:capabilities',
          '/internal/runtime-broker/v1/tool-sessions:active-holds',
        ].includes(url.pathname);
      const holdInventory = harnessScoped && operation === 'active-holds';
      assert.equal(
        restoring && !holdInventory,
        false,
        'Cold load must not execute Broker operations',
      );
      assert.equal(
        fields.runtimeSessionId,
        harnessScoped ? undefined : current.promptId,
      );
      assert.notEqual(operation, 'acknowledge');
      assert.notEqual(operation, 'release');
      if (!holdInventory) current.operations.push(operation);
      if (executionId) assert.equal(executionId, current.executionCallId);
    }
    const target =
      store &&
      !restoring &&
      url.pathname.endsWith('/transactions:commit') &&
      events(fields).some((event) => event.kind === 'tool.receipt');
    if (target) {
      assert(current.fault.startsWith('receipt-'));
      assert(
        current.injections < 3,
        'Harness exceeded the commit retry budget',
      );
      current.injections++;
      assert.equal(fields.operation, 'recordToolResult');
      assert.equal(fields.commandId, current.executionCallId);
      const digest = createHash('sha256').update(body).digest('hex');
      if (current.target) assert.equal(digest, current.targetDigest);
      else {
        current.target = fields;
        current.targetDigest = digest;
      }
    }
    const upstream = await fetch(url, {
      method: req.method,
      headers,
      ...(body.length ? { body } : {}),
      signal: AbortSignal.timeout(35_000),
    });
    const bytes = Buffer.from(await upstream.arrayBuffer());
    const json = upstream.headers
      .get('content-type')
      ?.includes('application/json')
      ? JSON.parse(bytes.toString())
      : undefined;
    if (target && current.fault === 'receipt-failure') {
      assert.equal(upstream.status, 500, bytes.toString());
    } else if (!store && url.pathname.endsWith(':release-mount')) {
      assert(
        isLegitimateMountRelease(upstream.status, json?.code),
        `${upstream.status}: ${bytes.toString()}`,
      );
    } else if (!store && upstream.status === 409) {
      assert.equal(
        current.injections,
        current.fault.startsWith('receipt-') ? 3 : 1,
      );
      assert(['status', 'cancel'].includes(operation));
      assert(
        [
          'runtime_broker_execution_unknown',
          'runtime_execution_evidence_unavailable',
          'runtime_admission_closed',
        ].includes(json.code),
        json.code,
      );
    } else {
      assert.equal(upstream.status, 200, url + ': ' + bytes);
    }
    if (!store && executionId && upstream.status === 200)
      assert.equal(json.executionCallId, current.executionCallId);
    if (!store && operation === 'prepare') {
      assert.equal(current.executionCallId, '');
      assert.equal(fields.reference.runtimeProtocol, 3);
      current.executionCallId = json.executionCallId;
      current.idempotencyKey = fields.idempotencyKey;
      await control('prepared');
    }
    if (
      store &&
      !restoring &&
      url.pathname.endsWith('/tool-results:publish') &&
      fields.kind === 'managed-tool-result-content' &&
      fields.byteLength === 1024 * 1024
    ) {
      assert.equal(current.prefix, undefined);
      current.prefix = { resourceId: fields.resourceId, digest: fields.digest };
      assert.equal(
        fields.digest,
        createHash('sha256')
          .update(Buffer.alloc(1024 * 1024, 0x61))
          .digest('hex'),
      );
      await control('prefix');
      if (current.fault.endsWith('-kill')) {
        assert.equal(current.injections++, 0);
        if (current.fault === 'publisher-kill') {
          await killHarness();
          res.destroy();
          return;
        }
        current.signals.push(await control('kill-worker'));
      }
    }
    if (target && current.fault === 'receipt-reply') {
      assert.equal(json.replayed, current.injections > 1);
      if (current.receipt)
        assert.deepEqual(json, { ...current.receipt, replayed: true });
      else current.receipt = json;
      // Lose every bounded retry's reply to retain the unknown-write probe.
      // （上限付きの再試行すべてで応答を失わせ、「書き込み結果不明」のプローブ状態を保つ。）
      res.destroy();
      return;
    }
    if (restoring && store && url.pathname.endsWith('/transactions'))
      current.restoreTransactions.push(...json.transactions);
    relayUpstream(res, upstream, bytes);
  } catch (cause) {
    proxyFailure = cause;
    res.destroy();
  }
});
await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
const address = proxy.address();
assert(address && typeof address !== 'string');
const proxyUrl = 'http://127.0.0.1:' + address.port;
// 【補足】フェイク OpenAI モデル。1 回目は run_shell_command のツール呼び出しを返し、2 回目以降（＝ツール結果を
// 受けた続き）は来てはならないので UNEXPECTED_CONTINUATION を返す（modelCalls === 1 を後で検証）。
// 生成スクリプト: 自分の PID を shell.pid に書き、proof.txt に 'x' を追記（副作用の回数計測）、1 MiB の 'a' を
// stdout に書いた後（*-kill なら FIFO を読んで待機）、stdout/stderr に末尾マーカーを書く。
// quotePosix() で Node のパスとスクリプトをシェル用にクォートする。
const model = await startFakeOpenAIServer(() => {
  current.modelCalls++;
  if (current.modelCalls > 1) return { content: 'UNEXPECTED_CONTINUATION' };
  const producer = [
    "const fs = require('fs');",
    "fs.writeFileSync('shell.pid', String(process.pid));",
    "fs.appendFileSync('proof.txt', 'x');",
    'process.stdout.write(Buffer.alloc(1024 * 1024, 0x61), () => {',
    current.fault.endsWith('-kill') ? "fs.readFileSync('output-gate');" : '',
    "process.stdout.write('stdout-tail\\n');",
    "process.stderr.write('stderr-tail\\n');",
    '});',
  ].join('\n');
  return {
    toolCalls: [
      fakeToolCall(
        'run_shell_command',
        {
          command: quotePosix(process.execPath) + ' -e ' + quotePosix(producer),
          timeout: 60_000,
        },
        'shell-effect',
      ),
    ],
  };
});

// 【補足】daemon の HTTP API を呼び、期待ステータスを確認して JSON を返す小さなヘルパー（body があれば POST）。
async function json(route: string, body?: unknown, expected = 200) {
  if (proxyFailure) throw proxyFailure;
  const response = await cli.request(route, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...cli.headers(clientId), 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  assert.equal(response.status, expected, text + cli.output);
  if (proxyFailure) throw proxyFailure;
  return text ? JSON.parse(text) : undefined;
}

// 【補足】セッション作成/ロード時に daemon へ渡す接続設定。ストアの URL にはプロキシを指定し、ライター ID には
// daemon の bootId（起動ごとに変わる）を、リースは 5 秒にする（再起動後に前ライターのリース切れを待てるように短く）。
function connection() {
  return {
    managedSessionStore: {
      baseUrl: proxyUrl,
      tenantId: config.tenantId,
      workspaceId: current.workspaceId,
      writerId: cli.bootId,
      leaseDurationMs: 5_000,
    },
    toolProfile: 'hosted-workspace-shell/1',
  };
}

// 【補足】daemon を起動する。Broker の URL もプロキシに向ける。daemon のルート（cwd）に proof.txt=decoy を置き、
// シェルが誤ってセッションのワークスペースではなく daemon のルートで実行されていないかを assertEffect() で確かめる。
async function start() {
  cli = new HostedHarnessProcess();
  await cli.start(model.baseUrl, {
    extraArgs: [
      '--managed-runtime-broker-url',
      proxyUrl,
      '--managed-runtime-broker-token',
      'hosted-tools-broker-token',
    ],
  });
  await writeFile(path.join(cli.root, 'proof.txt'), 'decoy');
}

async function assertEffect() {
  assert.equal(
    await readFile(path.join(current.directory, 'proof.txt'), 'utf8'),
    'xx',
  );
  assert.equal(
    await readFile(path.join(cli.root, 'proof.txt'), 'utf8'),
    'decoy',
  );
}

// 【補足】メインの流れ（ケースごと）:
// 1. *-kill なら FIFO を作り、daemon を起動してセッション作成 → プロンプト送信（202 Accepted）。
// 2. 障害が注入されるまで待つ。publisher-kill は daemon が SIGKILL されるのを待って生成スクリプトを完了させる。
//    それ以外はターンが終わるのを待ち、recoveryBlocked=true で新しいプロンプトが 409 で拒否される（Broker 操作も
//    増えない）ことを確認してから daemon を kill する。
// 3. Broker 側の実行状態が EXECUTING を抜けるまで待ち、Java 検査（finished）と副作用 1 回を確認する
//    （Java 側が proof.txt に 'x' を事前に書いておくので、1 回だけ追記されていれば 'xx'）。
// 4. リース（5 秒）切れを待って daemon を再起動し、/load が 409 hosted_turn_recovery_required になること、
//    復元したイベントにツール結果メッセージやターン確定が無いこと、Broker 操作もモデル呼び出しも増えないことを確認する。
try {
  for (current of reports) {
    restoring = false;
    if (current.fault.endsWith('-kill'))
      execFileSync('mkfifo', [path.join(current.directory, 'output-gate')]);
    await start();
    const originalBoot = cli.bootId;
    const route = '/session/' + current.sessionId;
    const created = await json('/session', {
      ...connection(),
      sessionId: current.sessionId,
      sessionScope: 'thread',
    });
    clientId = created.clientId;
    const prompt = [{ type: 'text', text: current.fault }];
    const input = {
      promptId: current.promptId,
      prompt,
      payloadDigest:
        'sha256:' +
        createHash('sha256').update(JSON.stringify(prompt)).digest('hex'),
    };
    await json(route + '/prompt', input, 202);
    await waitUntil(() => {
      if (proxyFailure) throw proxyFailure;
      return current.injections > 0;
    });
    if (current.fault === 'publisher-kill') {
      await waitUntil(() => cli.child!.signalCode === 'SIGKILL');
      await finishProducer();
    } else {
      await waitUntil(
        async () => !(await json(route + '/status')).hasActivePrompt,
        60_000,
      );
      assert.equal((await json(route + '/status')).recoveryBlocked, true);
      const operations = current.operations.length;
      const rejected = await json(
        route + '/prompt',
        { ...input, promptId: randomUUID() },
        409,
      );
      assert.equal(rejected.error, 'hosted_turn_recovery_required');
      assert.equal(current.operations.length, operations);
      await killHarness();
    }
    await waitUntil(
      async () => (await control('state')).state !== 'EXECUTING',
      45_000,
    );
    await control('finished');
    await assertEffect();
    assert.equal(
      current.injections,
      current.fault.startsWith('receipt-') ? 3 : 1,
    );
    assert.equal(current.modelCalls, 1);
    assert(current.prefix);
    for (const operation of ['acquire', 'publisher', 'prepare', 'start'])
      assert.equal(
        current.operations.filter((value) => value === operation).length,
        1,
        operation,
      );
    await cli.close();
    const leaseDeadline = Date.now() + 5_100;
    await waitUntil(() => Date.now() >= leaseDeadline);
    await start();
    assert.notEqual(cli.bootId, originalBoot);
    restoring = true;
    const operations = current.operations.length;
    const loaded = await json(route + '/load', connection(), 409);
    assert.equal(loaded.error, 'hosted_turn_recovery_required');
    assert(current.restoreTransactions.length > 0);
    const restored = current.restoreTransactions.flatMap(events);
    assert.equal(
      restored.filter((event) => event.kind === 'input.accepted').length,
      1,
    );
    assert.equal(
      restored.filter((event) => event.kind === 'tool.intent').length,
      1,
    );
    assert.equal(
      restored.filter((event) => event.kind === 'turn.settled').length,
      0,
    );
    assert.equal(
      restored.filter(
        (event) =>
          event.kind === 'message.committed' &&
          event.payload.role === 'tool_result',
      ).length,
      0,
    );
    assert.equal(
      restored.filter((event) => event.kind === 'tool.receipt').length,
      current.fault === 'receipt-reply' ? 1 : 0,
    );
    assert.equal(current.operations.length, operations);
    assert.equal(current.modelCalls, 1);
    await assertEffect();
    await control('finished');
    await cli.close();
    console.log(
      'FG6F ' +
        current.fault +
        ': original=' +
        current.executionCallId +
        ', cold=blocked, effect=once',
    );
  }
  if (proxyFailure) throw proxyFailure;
  await writeFile(configPath + '.results', JSON.stringify(reports));
  console.log('HOSTED_SHELL_OUTPUT_FAULTS_OK');
} catch (cause) {
  console.error('FG6F ' + current.fault, JSON.stringify(current), cli.output);
  throw cause;
} finally {
  await cli.close();
  await model.close();
  proxy.closeAllConnections();
  await new Promise<void>((resolve) => proxy.close(() => resolve()));
}
