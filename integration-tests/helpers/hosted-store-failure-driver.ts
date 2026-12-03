/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: FG6b「セッションストア障害でも副作用を再実行しない」ゲートのドライバースクリプト。
// HostedWorkspaceToolTurnIT.sessionStoreFailuresNeverReplayEffectsOnMySql()（Java）が runDriver(cases, "store-failure")
// で起動する。ケース（fault）は arguments / intent / await-runtime / result-message / result-checkpoint /
// result-reply / turn-reply の 7 つで、それぞれターン中の特定のトランザクションコミットを狙って失敗させる。
// - *-reply 以外: Java 側が該当コミットで SQLException（"FG6B_<fault>"）を発生させ、ストアは 500 を返す（書き込まれない）。
// - *-reply: コミットは成功するが、このプロキシが応答を捨てて接続を切る（書き込み済みだが結果不明）。
// daemon はコミットを最大 3 回再試行し（内容はバイト単位で同一であること）、その後ターンを「回復が必要」状態で止める。
// 検証したいこと: edit ツールの副作用（proof.txt の x → xx）が起きるべきケースでちょうど 1 回だけ起き、
// 再起動後のコールドロードがツールもモデルも再実行せず、確定済みのターン（turn-reply）だけを正常に復元・解放すること。
// 成功時は HOSTED_STORE_FAILURES_OK と <config>.results を出力する。
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { fakeToolCall, startFakeOpenAIServer } from '../fake-openai-server.js';
import { HostedHarnessProcess, waitUntil } from './hosted-harness-process.js';
import { relayUpstream } from './hosted-relay-headers.js';
import { isLegitimateMountRelease } from './hosted-mount-release.js';

const configPath = process.argv[2];
const config = JSON.parse(await readFile(configPath, 'utf8')) as {
  tenantId: string;
  storeUrl: string;
  brokerUrl: string;
  sessions: Array<{
    sessionId: string;
    workspaceId: string;
    directory: string;
    fault: string;
  }>;
};
type Transaction = {
  transactionId: string;
  commandId: string;
  recordBytesBase64: string;
  latestCheckpointResourceId?: string;
  resources: Array<{
    resourceId: string;
    kind: string;
    bytesBase64?: string;
  }>;
};
type Event = { kind: string; payload: Record<string, unknown> };
type Receipt = { journalRevision: number; replayed: boolean };
// 【補足】ケースごとの観測記録。faults は障害対象コミットの到着回数（＝再試行込みの試行回数、上限 3）、
// target/targetDigest は最初の対象コミット（再試行が同一内容か照合）、receipt は *-reply で捨てた成功応答、
// restoreTransactions はコールドロード時に読まれたトランザクション、operations は Broker 操作名の列。
const reports = config.sessions.map((session) => ({
  ...session,
  promptId: '',
  clientId: '',
  executionCallId: '',
  idempotencyKey: '',
  modelCalls: 0,
  faults: 0,
  operations: [] as string[],
  target: undefined as Transaction | undefined,
  targetDigest: '',
  receipt: undefined as Receipt | undefined,
  restoreTransactions: [] as Transaction[],
}));
let cli = new HostedHarnessProcess();
let current = reports[0];
let restoring = false;
let proxyFailure: unknown;

// 【補足】トランザクションのレコード本体（Base64 の JSONL）から managed セッションイベントを取り出す。
function events(transaction: Transaction): Event[] {
  return Buffer.from(transaction.recordBytesBase64, 'base64')
    .toString()
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line))
    .filter((record) => record.subtype === 'managed_session_event_v1')
    .map((record) => record.managedSession);
}

// 【補足】このコミットが障害ケース fault の対象かを判定する:
// - arguments: ツール入力（managed-tool-input）リソースを新規に含むコミット。
// - intent: tool.intent イベントを含むコミット（argsRef が同じトランザクション内のリソースを指すことも確認）。
// - await-runtime / result-checkpoint: 最新チェックポイントの continuation.phase が await_runtime / results_ready の
//   コミット（result-checkpoint はツール結果（managed-tool-outcome）を同梱していることも確認）。
// - turn-reply: turn.settled（ターン確定）を含むコミット。
// - それ以外（result-message / result-reply）: role が tool_result のメッセージ確定を含むコミット。
function selected(transaction: Transaction, fault: string) {
  const committed = events(transaction);
  if (fault === 'arguments') {
    return transaction.resources.some(
      (resource) =>
        resource.kind === 'managed-tool-input' && resource.bytesBase64,
    );
  }
  if (fault === 'intent') {
    const intent = committed.find((event) => event.kind === 'tool.intent');
    if (!intent) return false;
    const argument = intent.payload['argsRef'] as {
      kind: string;
      resourceId: string;
    };
    assert.equal(argument.kind, 'managed-tool-input');
    assert(
      transaction.resources.some(
        (resource) => resource.resourceId === argument.resourceId,
      ),
    );
    return true;
  }
  if (fault === 'await-runtime' || fault === 'result-checkpoint') {
    const checkpoint = transaction.resources.find(
      (resource) =>
        resource.resourceId === transaction.latestCheckpointResourceId &&
        resource.kind === 'managed-checkpoint',
    );
    if (!checkpoint?.bytesBase64) return false;
    const state = JSON.parse(
      Buffer.from(checkpoint.bytesBase64, 'base64').toString(),
    );
    const matches =
      state.continuation.phase ===
      (fault === 'await-runtime' ? 'await_runtime' : 'results_ready');
    if (matches && fault === 'result-checkpoint')
      assert(
        transaction.resources.some(
          (resource) => resource.kind === 'managed-tool-outcome',
        ),
      );
    return matches;
  }
  return committed.some((event) =>
    fault === 'turn-reply'
      ? event.kind === 'turn.settled'
      : event.kind === 'message.committed' &&
        event.payload['role'] === 'tool_result',
  );
}

// 【補足】中継プロキシ: ストア要求は storeUrl、それ以外は brokerUrl へ転送する。
// 対象コミット（コールドロード中は除く）では試行回数を数え、内容のダイジェストが毎回同じことを確認する。
// *-reply では成功応答（replayed は 2 回目以降 true）を確認し、初回は同じ要求を再送して冪等な再生
// （replayed: true で同じ応答）になることも確かめてから、応答を返さず接続を切る。それ以外の対象は 500 であること。
// Broker 要求は操作名を記録し、prepare の executionCallId と後続の実行 ID が一致することを確認する。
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
    const report = reports.find((item) => item.sessionId === sessionId);
    assert(report, `Unexpected session: ${url}`);
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (value && !['host', 'connection', 'content-length'].includes(name))
        headers.set(name, Array.isArray(value) ? value.join(',') : value);
    }
    const init = {
      method: req.method,
      headers,
      ...(body.length ? { body } : {}),
      signal: AbortSignal.timeout(30_000),
    };
    const commit =
      store &&
      (url.pathname.endsWith('/transactions:commit') ||
        url.pathname.endsWith('/transactions:commit-v2'));
    const target = commit && !restoring && selected(fields, report.fault);
    if (target) {
      assert(report.faults < 3, 'Harness exceeded the commit retry budget');
      report.faults++;
      const digest = createHash('sha256').update(body).digest('hex');
      if (report.target) assert.equal(digest, report.targetDigest);
      else {
        report.target = fields;
        report.targetDigest = digest;
      }
    }
    const upstream = await fetch(url, init);
    const bytes = Buffer.from(await upstream.arrayBuffer());
    const json = upstream.headers
      .get('content-type')
      ?.includes('application/json')
      ? JSON.parse(bytes.toString())
      : undefined;
    if (target) {
      if (report.fault.endsWith('-reply')) {
        assert.equal(upstream.status, 200, bytes.toString());
        assert.equal(json.replayed, report.faults > 1);
        if (report.receipt)
          assert.deepEqual(json, { ...report.receipt, replayed: true });
        else {
          report.receipt = json;
          const replay = await fetch(url, init);
          assert.equal(replay.status, 200, await replay.clone().text());
          assert.deepEqual(await replay.json(), { ...json, replayed: true });
        }
        // Lose every bounded retry's reply to retain the unknown-write probe.
        // （上限付きの再試行すべてで応答を失わせ、「書き込み結果不明」のプローブ状態を保つ。）
        res.destroy();
        return;
      }
      assert.equal(upstream.status, 500, bytes.toString());
    } else if (url.pathname.endsWith(':release-mount')) {
      assert(
        isLegitimateMountRelease(upstream.status, json?.code),
        `${upstream.status} ${url}: ${bytes}`,
      );
    } else assert.equal(upstream.status, 200, `${url}: ${bytes}`);
    if (restoring && store && url.pathname.endsWith('/transactions'))
      report.restoreTransactions.push(...json.transactions);
    if (!store) {
      const operation =
        req.method === 'GET' ? 'status' : url.pathname.split(':').at(-1)!;
      const harnessScoped =
        req.method === 'POST' &&
        [
          '/internal/runtime-broker/v1/runtimes:warm',
          '/internal/runtime-broker/v1/runtimes:capabilities',
          '/internal/runtime-broker/v1/tool-sessions:active-holds',
        ].includes(url.pathname);
      assert.equal(
        fields.runtimeSessionId,
        harnessScoped ? undefined : report.promptId,
      );
      if (!(harnessScoped && operation === 'active-holds'))
        report.operations.push(operation);
      if (operation === 'prepare') {
        assert.equal(report.executionCallId, '');
        report.executionCallId = json.executionCallId;
        report.idempotencyKey = fields.idempotencyKey;
      }
      const executionId = url.pathname.match(/\/executions\/([^/:]+)/)?.[1];
      if (executionId) {
        assert.equal(executionId, report.executionCallId);
        assert.equal(json.executionCallId, report.executionCallId);
      }
    }
    relayUpstream(res, upstream, bytes);
  } catch (cause) {
    proxyFailure = cause;
    res.destroy();
  }
});
await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
const address = proxy.address();
assert(address && typeof address !== 'string');
const proxyUrl = `http://127.0.0.1:${address.port}`;
// 【補足】フェイクモデル: ツール結果が無ければ edit ツール呼び出し（ID 'effect'）、あれば結果が 1 件で
// 「has been updated」を含むことを確認して最終テキストを返す。
const model = await startFakeOpenAIServer(({ body }) => {
  current.modelCalls++;
  const messages = body['messages'] as Array<{
    role: string;
    content: unknown;
  }>;
  const receipts = messages.filter((message) => message.role === 'tool');
  if (!receipts.length)
    return {
      toolCalls: [
        fakeToolCall(
          'edit',
          {
            file_path: 'proof.txt',
            old_string: 'x',
            new_string: 'xx',
            replace_all: true,
          },
          'effect',
        ),
      ],
    };
  assert.equal(receipts.length, 1);
  assert.match(JSON.stringify(receipts[0].content), /has been updated/);
  return { content: 'STORE_FAULT_TURN_DONE' };
});

// 【補足】daemon の HTTP API 呼び出しヘルパー（プロキシで失敗が記録されていれば先に投げ直す）。
async function json(route: string, body?: unknown, expected = 200) {
  if (proxyFailure) throw proxyFailure;
  const response = await cli.request(route, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      ...cli.headers(current.clientId),
      'Content-Type': 'application/json',
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  assert.equal(response.status, expected, text + cli.output);
  if (proxyFailure) throw proxyFailure;
  return text ? JSON.parse(text) : undefined;
}

// 【補足】ストア接続設定（URL はプロキシ、リース 5 秒）とツールプロファイル（ワークスペースのファイル操作用）。
function connection() {
  return {
    managedSessionStore: {
      baseUrl: proxyUrl,
      tenantId: config.tenantId,
      workspaceId: current.workspaceId,
      writerId: cli.bootId,
      leaseDurationMs: 5_000,
    },
    toolProfile: 'hosted-workspace-files/1',
  };
}

function input(text: string) {
  const prompt = [{ type: 'text', text }];
  return {
    promptId: randomUUID(),
    prompt,
    payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
  };
}

// 【補足】daemon のトランスクリプトを cursor でページングして全件取得する。terminalsOf() はターン終端
// （turn_complete 等 'turn_' で始まる種類）のイベントだけを抜き出す。
async function transcript() {
  const result: Array<{
    type: string;
    promptId?: string;
    data: { record?: { type: string } };
  }> = [];
  let cursor = '0';
  while (true) {
    const page = await json(
      `/session/${current.sessionId}/transcript?cursor=${cursor}&limit=256`,
    );
    result.push(...page.events);
    if (!page.hasMore) return result;
    cursor = page.nextCursor;
  }
}

function terminalsOf<T extends { type: string }>(events: T[]) {
  return events.filter((event) => event.type.startsWith('turn_'));
}

async function start() {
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

// 【補足】メインの流れ:
// 前半（1 つの daemon で全ケース）: ターンを実行 → 対象コミットが 3 回試行されたことを確認 → 確定系のケースは
// 遅れて適用されるのを待つ → ターン終端・tool_result の数、Broker 操作回数、proof.txt の内容、回復要否を確認。
// 後半: リース切れを待って daemon を再起動し、各セッションを load。turn-reply だけが 200 で復元・release され、
// 他は 409 hosted_turn_recovery_required。対象トランザクションが永続化されていたか（*-reply のみ 1 件、内容同一）、
// コールドロードでモデルや release 以外の Broker 操作が呼ばれていないことを確認する。
try {
  await start();
  for (current of reports) {
    const created = await json('/session', {
      ...connection(),
      sessionId: current.sessionId,
      sessionScope: 'thread',
    });
    current.clientId = created.clientId;
    const command = input(current.fault);
    current.promptId = command.promptId;
    const route = `/session/${current.sessionId}`;
    await json(`${route}/prompt`, command, 202);
    await waitUntil(
      async () => !(await json(`${route}/status`)).hasActivePrompt,
    );
    assert.equal(current.faults, 3, `${current.fault}: retries not exhausted`);
    // A reply-lost commit landed durably before its answer was dropped. The
    // settle (#14570) applies it once, on its own retry rather than before
    // the fault loop returns: a result reply becomes the one committed
    // tool_result while the Turn stays blocked, and a turn reply settles the
    // Turn itself, so it completes without a cold load. Wait for either
    // shape instead of pinning the settle's timing.
    //
    // 日本語
    // 応答を失ったコミットは、応答が捨てられる前に永続化されている。settle 処理（#14570）はそれを 1 回だけ適用するが、
    // それは障害ループが戻る前ではなく、settle 自身の再試行で行われる: result の応答喪失は唯一の確定済み tool_result
    // となりつつターンはブロックされたまま、turn の応答喪失はターン自体を確定させるので、コールドロード無しで完了する。
    // settle のタイミングを固定せず、どちらかの形になるのを待つ。
    const settles = [
      'result-checkpoint',
      'result-reply',
      'turn-reply',
    ].includes(current.fault);
    const settled = current.fault === 'turn-reply';
    if (settles)
      // 30 s keeps the three marked faults (at most 90 s) inside the
      // method's @Timeout(180) with room for the harness boots either side.
      // （30 秒なら、対象の 3 ケース（最大 90 秒）が、前後の harness 起動の余裕を残してメソッドの @Timeout(180) に収まる。）
      await waitUntil(async () => {
        const status = await json(`${route}/status`);
        const applied = await transcript();
        return (
          !status.hasActivePrompt &&
          applied.filter((event) => event.data.record?.type === 'tool_result')
            .length === 1 &&
          terminalsOf(applied).length === (settled ? 1 : 0) &&
          (settled ? !status.recoveryBlocked : status.recoveryBlocked)
        );
      }, 30_000);
    assert.equal((await json(`${route}/status`)).recoveryBlocked, !settled);
    assert.equal(current.modelCalls, settled ? 2 : 1);
    const records = await transcript();
    const terminals = terminalsOf(records);
    assert.equal(terminals.length, settled ? 1 : 0);
    if (settled) {
      assert.equal(terminals[0].type, 'turn_complete');
      assert.equal(terminals[0].promptId, current.promptId);
    }
    assert.equal(
      records.filter((event) => event.data.record?.type === 'tool_result')
        .length,
      settles ? 1 : 0,
    );
    // 【補足】ツール実行（Broker の start）まで進んだのは result-* と turn-reply のケース。arguments では
    // prepare にも至らない。どのケースでも release は呼ばれない（回復が必要な状態で解放しない）。
    const started = current.fault.startsWith('result-') || settled;
    for (const [operation, count] of [
      ['acquire', 1],
      ['prepare', current.fault === 'arguments' ? 0 : 1],
      ['start', started ? 1 : 0],
      ['release', 0],
    ] as const)
      assert.equal(
        current.operations.filter((item) => item === operation).length,
        count,
      );
    assert.equal(
      await readFile(path.join(current.directory, 'proof.txt'), 'utf8'),
      started ? 'xx' : 'x',
    );
    assert.equal(
      await readFile(path.join(cli.root, 'proof.txt'), 'utf8'),
      'decoy',
    );
    if (!settled)
      assert.equal(
        (await json(`${route}/prompt`, input('must remain blocked'), 409))
          .error,
        'hosted_turn_recovery_required',
      );
  }
  await cli.close();
  const leaseDeadline = Date.now() + 5_100;
  await waitUntil(() => Date.now() >= leaseDeadline);
  cli = new HostedHarnessProcess();
  await start();
  restoring = true;
  for (current of reports) {
    const operations = current.operations.length;
    const calls = current.modelCalls;
    const completed = current.fault === 'turn-reply';
    const loaded = await json(
      `/session/${current.sessionId}/load`,
      connection(),
      completed ? 200 : 409,
    );
    if (completed) {
      current.clientId = loaded.clientId;
      const records = await transcript();
      const terminals = records.filter((event) =>
        event.type.startsWith('turn_'),
      );
      assert.equal(terminals.length, 1);
      assert.equal(terminals[0].type, 'turn_complete');
      assert.equal(terminals[0].promptId, current.promptId);
      assert.equal(
        records.filter((event) => event.data.record?.type === 'tool_result')
          .length,
        1,
      );
      await json(`/session/${current.sessionId}/detach`, {}, 204);
    } else assert.equal(loaded.error, 'hosted_turn_recovery_required');
    assert(current.restoreTransactions.length > 0);
    const restored = current.restoreTransactions.filter(
      (transaction) =>
        transaction.transactionId === current.target!.transactionId,
    );
    assert.equal(restored.length, current.receipt ? 1 : 0);
    if (current.receipt)
      assert.equal(
        restored[0].recordBytesBase64,
        current.target!.recordBytesBase64,
      );
    assert.deepEqual(
      current.operations.slice(operations),
      completed ? ['release'] : [],
      'Cold load may only release a durably settled Turn',
    );
    assert.equal(
      current.modelCalls,
      calls,
      'Cold load must not call the model',
    );
    const started = current.fault.startsWith('result-') || completed;
    assert.equal(
      await readFile(path.join(current.directory, 'proof.txt'), 'utf8'),
      started ? 'xx' : 'x',
    );
    assert.equal(
      await readFile(path.join(cli.root, 'proof.txt'), 'utf8'),
      'decoy',
    );
    console.log(
      `FG6B ${current.fault}: faults=${current.faults}, modelCalls=${calls}, starts=${started ? 1 : 0}, cold=${completed ? 'committed' : 'blocked'}`,
    );
  }
  if (proxyFailure) throw proxyFailure;
  await writeFile(`${configPath}.results`, JSON.stringify(reports));
  console.log('HOSTED_STORE_FAILURES_OK');
} catch (cause) {
  console.error(`FG6B ${current.fault}`, JSON.stringify(current), cli.output);
  throw cause;
} finally {
  await cli.close();
  await model.close();
  proxy.closeAllConnections();
  await new Promise<void>((resolve) => proxy.close(() => resolve()));
}
