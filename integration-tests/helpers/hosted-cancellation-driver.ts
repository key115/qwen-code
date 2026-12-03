/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted のキャンセルのフォールト注入ドライバー（FG6D）。
// Java 側の HostedWorkspaceToolTurnIT.java が `node --import tsx hosted-cancellation-driver.ts <config.json>`
// として起動し、出力の `HOSTED_CANCELLATION_OK` と結果ファイル（<config>.results）を検査する。
// 設計は docs/design/hosted-cancellation-fault-gates.md。4 つのケース:
//   - prepared: 実行の予約（prepare）直後にキャンセル → start も実行もされず、キャンセル済みでターン完了
//   - running: Edit ツールがファイル読み取りで止まっている最中にキャンセル → 操作が戻るまで保留のまま、
//     その後キャンセル済みとして確定
//   - status-unavailable: キャンセル後の状態確認を 503 で失敗させる → セッションは回復待ちでブロック
//   - cancel-reply: 適用済みのキャンセル応答を捨てる → 同じくブロック
// ワーカーは hosted-file-read-gate.mjs を読み込んでいて、`proof.txt.read-gate` がある間 Edit の読み取りを止める。
// 各ケースの後、Harness を作り直してコールドロード（cold load）し、ブローカー操作もモデル呼び出しも
// 発生しないことを確認する。
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, readFile, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { fakeToolCall, startFakeOpenAIServer } from '../fake-openai-server.js';
import { HostedHarnessProcess, waitUntil } from './hosted-harness-process.js';
import { isLegitimateMountRelease } from './hosted-mount-release.js';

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
// 【補足】reports は Java 側へ返すケースごとの結果。以下はケースごとにリセットされる状態:
//   proof = ワークスペースの proof.txt のパス、executionCallId / idempotencyKey = prepare の応答と要求から記録、
//   cancels = ブローカーへのキャンセル回数、injected = フォールトを注入済みか、
//   statusHeld / resumeStatus = running ケースで状態応答を保留しているか / 保留を解く関数、
//   operations = ブローカー操作の記録。blocked() はセッションが回復待ちでブロックされるべきケースか。
const reports: Array<{
  fault: string;
  promptId: string;
  executionCallId: string;
  idempotencyKey: string;
}> = [];
let cli = new HostedHarnessProcess();
let sessionId = '';
let clientId = '';
let promptId = '';
let fault = '';
let proof = '';
let executionCallId = '';
let idempotencyKey = '';
let modelCalls = 0;
let cancels = 0;
let injected = false;
let statusHeld = false;
let resumeStatus = () => {};
let operations: string[] = [];
let proxyFailure: unknown;
const blocked = () => ['status-unavailable', 'cancel-reply'].includes(fault);

// 【補足】Harness の HTTP API 呼び出し。前後でプロキシ内の失敗（proxyFailure）を確認し、あれば再送出する。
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

// 【補足】Java 側のゲートサーバーに現在の段階（prepared / entered / pending / state / release / finished）を
// 通知する。Java 側はその時点のデータベース（JDBC）の状態を独立に検査し、結果を JSON で返す。
async function evidence(phase: string) {
  const url = new URL(
    `/cancellation/${sessionId}/${phase}`,
    config.statusGateUrl,
  );
  const response = await fetch(url, {
    method: 'POST',
    signal: AbortSignal.timeout(10_000),
  });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  return JSON.parse(text);
}

// 【補足】Edit ツールがファイル読み取りのゲートに入った（read-entered が作られた）ことを待ち、
// その時点で proof.txt がまだ通常ファイルで内容が 'x'（未変更）であることを確認して、Java 側へ通知する。
async function enteredTool() {
  await waitUntil(() => existsSync(`${proof}.read-entered`));
  assert((await lstat(proof)).isFile());
  assert.equal(await readFile(proof, 'utf8'), 'x');
  await evidence('entered');
}

// 【補足】Harness とブローカーの間の中継プロキシ。操作ごとの処理:
//   - start: prepared ケースでは呼ばれてはならない。読み取りゲートを作ってから転送する
//   - release: ブロックされるケースでは呼ばれてはならない（未確認のキャンセルは所有権を保持する）
//   - prepare: executionCallId と冪等キーを記録し、prepared ケースならここで Harness にキャンセルを送る
//   - start の応答後: ツールが読み取りゲートに入るのを待ってから Harness にキャンセルを送る
//   - cancel: cancel-reply ケースの 1 回目は応答を捨てる（ブローカーには適用済み）
//   - キャンセル後の最初の status: status-unavailable なら 503 を返し、running なら応答を保留する
//     （resumeStatus が呼ばれるまで）
const proxy = createServer(async (req, res) => {
  try {
    const url = new URL(req.url!, config.brokerUrl);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks);
    const fields = body.length
      ? JSON.parse(body.toString())
      : Object.fromEntries(url.searchParams);
    const operation =
      req.method === 'GET' ? 'status' : url.pathname.split(':').at(-1)!;
    if (
      operation === 'release-mount' &&
      fields.harnessSessionId !== sessionId
    ) {
      // An earlier case's owed handback (#13800) keeps retrying on its own
      // clock: forward it outside this case's ledger.
      // 以前のケースの未返却のマウント返却（#13800）は、独自のタイミングで再試行され続ける:
      // このケースの台帳（operations）の外で転送する。
      const upstream = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer hosted-tools-broker-token',
          'Content-Type': 'application/json',
        },
        body,
        signal: AbortSignal.timeout(30_000),
      });
      const text = await upstream.text();
      assert(
        isLegitimateMountRelease(upstream.status, JSON.parse(text).code),
        `${upstream.status}: ${text}`,
      );
      res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
      res.end(text);
      return;
    }
    const harnessScoped =
      req.method === 'POST' &&
      [
        '/internal/runtime-broker/v1/runtimes:warm',
        '/internal/runtime-broker/v1/runtimes:capabilities',
        '/internal/runtime-broker/v1/tool-sessions:active-holds',
      ].includes(url.pathname);
    assert.equal(fields.harnessSessionId, sessionId);
    assert.equal(fields.runtimeSessionId, harnessScoped ? undefined : promptId);
    const id = url.pathname.match(/\/executions\/([^/:]+)/)?.[1];
    if (id) assert.equal(id, executionCallId);
    if (!(harnessScoped && operation === 'active-holds'))
      operations.push(operation);
    if (operation === 'start') {
      assert.notEqual(
        fault,
        'prepared',
        'Cancelled reservation must not start',
      );
      await writeFile(`${proof}.read-gate`, '');
    }
    if (operation === 'release') {
      assert.equal(
        blocked(),
        false,
        'Unconfirmed cancellation must retain its owner',
      );
      await evidence('release');
    }
    const upstream = await fetch(url, {
      method: req.method,
      headers: {
        Authorization: 'Bearer hosted-tools-broker-token',
        'Content-Type': 'application/json',
      },
      ...(body.length ? { body } : {}),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await upstream.text();
    if (url.pathname.endsWith(':release-mount')) {
      const replyBody = JSON.parse(text) as { code?: unknown };
      assert(
        isLegitimateMountRelease(upstream.status, replyBody.code),
        `${upstream.status}: ${text}`,
      );
    } else {
      assert.equal(upstream.status, 200, text);
    }
    const reply = JSON.parse(text);
    if (id) assert.equal(reply.executionCallId, executionCallId);
    if (operation === 'prepare') {
      assert.equal(executionCallId, '');
      executionCallId = reply.executionCallId;
      idempotencyKey = fields.idempotencyKey;
      assert.equal(reply.status.state, 'prepared');
      await evidence('prepared');
      if (fault === 'prepared')
        await json(`/session/${sessionId}/cancel`, {}, 204);
    }
    if (operation === 'start') {
      assert.equal(reply.status.state, 'executing');
      await enteredTool();
      await json(`/session/${sessionId}/cancel`, {}, 204);
    }
    if (operation === 'cancel') {
      cancels++;
      assert.equal(
        reply.status.state,
        fault === 'prepared' ? 'settled' : 'cancel_requested',
      );
      if (fault === 'prepared')
        assert.equal(reply.status.result.executionStatus, 'cancelled');
      if (fault === 'cancel-reply' && cancels === 1) {
        injected = true;
        res.destroy();
        return;
      }
    }
    if (operation === 'status' && !injected) {
      assert(cancels > 0, 'Status must follow the real cancellation');
      assert.equal(reply.status.state, 'cancel_requested');
      if (fault === 'status-unavailable') {
        injected = true;
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'fg6d_status_unavailable' }));
        return;
      }
      assert.equal(fault, 'running');
      injected = true;
      await new Promise<void>((resolve) => {
        resumeStatus = resolve;
        statusHeld = true;
      });
    }
    res.writeHead(
      url.pathname.endsWith(':release-mount') ? upstream.status : 200,
      { 'Content-Type': 'application/json' },
    );
    res.end(text);
  } catch (cause) {
    proxyFailure = cause;
    res.destroy();
  }
});
await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
const address = proxy.address();
assert(address && typeof address !== 'string');
const proxyUrl = `http://127.0.0.1:${address.port}`;
// 【補足】フェイクモデル: proof.txt を 'x' → 'xx' にする edit ツール呼び出しを返す。キャンセルされたターンは
// 推論を続けてはならないので、2 回目の呼び出しはアサーション失敗にする。
const model = await startFakeOpenAIServer(() => {
  modelCalls++;
  assert.equal(modelCalls, 1, 'Cancellation must not continue inference');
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
});

// 【補足】Harness をブローカー URL = このプロキシで起動し、Harness のルートに囮（decoy）の proof.txt を置く
// （ワークスペース外のファイルが誤って編集されないことの確認用）。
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

// 【補足】トランスクリプトを全ページ取得し、terminal なら終端イベントが 1 件（stopReason = 'cancelled' の
// turn_complete）とツール結果 1 件、そうでなければどちらも 0 件であることを確認する。
async function transcript(terminal: boolean) {
  const events: Array<{
    type: string;
    promptId?: string;
    data: {
      stopReason?: string;
      record?: { type?: string };
    };
  }> = [];
  let cursor = '0';
  while (true) {
    const page = await json(
      `/session/${sessionId}/transcript?cursor=${cursor}&limit=256`,
    );
    events.push(...page.events);
    if (!page.hasMore) break;
    cursor = page.nextCursor;
  }
  const ends = events.filter((event) => event.type.startsWith('turn_'));
  assert.equal(ends.length, terminal ? 1 : 0, JSON.stringify(events));
  if (terminal) {
    assert.equal(ends[0].promptId, promptId);
    assert.equal(ends[0].type, 'turn_complete');
    assert.equal(ends[0].data.stopReason, 'cancelled');
  }
  assert.equal(
    events.filter((event) => event.data.record?.type === 'tool_result').length,
    terminal ? 1 : 0,
  );
}

// 【補足】プロンプト送信ペイロード（新しい promptId と、プロンプト本体の SHA-256 ダイジェスト）を作る。
function input(text: string) {
  const prompt = [{ type: 'text', text }];
  return {
    promptId: randomUUID(),
    prompt,
    payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
  };
}

// 【補足】メイン処理: ケースごとに Harness を起動 → セッション作成 → プロンプト送信 → フォールト注入の流れで、
//   1. running: キャンセル後もアクティブなままで、状態応答が保留されるまで待つ
//      ブロック系: アクティブでなくなり、recoveryBlocked になるまで待つ
//   2. prepared 以外: この時点では終端イベントが無く、proof.txt も未変更であることを確認してから、
//      読み取りゲートを外し、保留を解き、ブローカー側で実行が SETTLED になるのを待つ
//   3. ターン終了後の状態、トランスクリプト、モデル呼び出し 1 回、キャンセル回数、各ブローカー操作の回数、
//      proof.txt の最終内容、囮ファイルが無傷であることを確認する
//   4. ブロック中は新しいプロンプトが 409 で拒否されること
//   5. デタッチして Harness を作り直し（bootId が変わる）、コールドロードする: ブロック中は 409、
//      それ以外は終端イベント付きで読み込める。いずれもブローカー操作とモデル呼び出しが増えないこと
try {
  for (const session of config.sessions) {
    ({ sessionId, fault } = session);
    proof = path.join(session.directory, 'proof.txt');
    executionCallId = '';
    idempotencyKey = '';
    modelCalls = 0;
    cancels = 0;
    injected = false;
    statusHeld = false;
    operations = [];
    await start();
    const connection = () => ({
      managedSessionStore: {
        baseUrl: config.storeUrl,
        tenantId: config.tenantId,
        workspaceId: session.workspaceId,
        writerId: cli.bootId,
        leaseDurationMs: 60_000,
      },
      toolProfile: 'hosted-workspace-files/1',
    });
    const created = await json('/session', {
      ...connection(),
      sessionId,
      sessionScope: 'thread',
    });
    clientId = created.clientId;
    const command = input(fault);
    promptId = command.promptId;
    await json(`/session/${sessionId}/prompt`, command, 202);
    if (fault === 'running') {
      await waitUntil(async () => {
        const status = await json(`/session/${sessionId}/status`);
        assert.equal(
          status.hasActivePrompt,
          true,
          'Cancel ACK must not finish a running tool',
        );
        return statusHeld;
      });
    } else if (blocked()) {
      await waitUntil(
        async () =>
          !(await json(`/session/${sessionId}/status`)).hasActivePrompt,
      );
      assert.equal(
        (await json(`/session/${sessionId}/status`)).recoveryBlocked,
        true,
      );
      assert.equal(injected, true);
    }
    if (fault !== 'prepared') {
      await evidence('pending');
      await transcript(false);
      assert((await lstat(proof)).isFile());
      assert.equal(await readFile(proof, 'utf8'), 'x');
      await unlink(`${proof}.read-gate`);
      resumeStatus();
      await waitUntil(
        async () => (await evidence('state')).state === 'SETTLED',
      );
    }
    await waitUntil(
      async () => !(await json(`/session/${sessionId}/status`)).hasActivePrompt,
    );
    assert.equal(
      (await json(`/session/${sessionId}/status`)).recoveryBlocked,
      blocked(),
    );
    await transcript(!blocked());
    await evidence('finished');
    assert.equal(modelCalls, 1);
    assert.equal(cancels, blocked() ? 2 : 1);
    for (const [operation, count] of [
      ['acquire', 1],
      ['prepare', 1],
      ['start', fault === 'prepared' ? 0 : 1],
      ['release', blocked() ? 0 : 1],
    ] as const)
      assert.equal(
        operations.filter((value) => value === operation).length,
        count,
      );
    assert.equal(
      await readFile(proof, 'utf8'),
      fault === 'prepared' ? 'x' : 'xx',
    );
    assert.equal(
      await readFile(path.join(cli.root, 'proof.txt'), 'utf8'),
      'decoy',
    );
    if (blocked()) {
      const rejected = await json(
        `/session/${sessionId}/prompt`,
        input('must remain blocked'),
        409,
      );
      assert.equal(rejected.error, 'hosted_turn_recovery_required');
    }
    const traffic = operations.length;
    const boot = cli.bootId;
    await json(`/session/${sessionId}/detach`, {}, 204);
    await cli.close();
    cli = new HostedHarnessProcess();
    await start();
    assert.notEqual(cli.bootId, boot);
    const loaded = await json(
      `/session/${sessionId}/load`,
      connection(),
      blocked() ? 409 : 200,
    );
    if (blocked()) assert.equal(loaded.error, 'hosted_turn_recovery_required');
    else {
      clientId = loaded.clientId;
      await transcript(true);
      await json(`/session/${sessionId}/detach`, {}, 204);
    }
    assert.equal(
      operations.length,
      traffic,
      'Cold load must not execute Broker operations',
    );
    assert.equal(modelCalls, 1, 'Cold load must not contact model');
    assert.equal(
      await readFile(proof, 'utf8'),
      fault === 'prepared' ? 'x' : 'xx',
    );
    await cli.close();
    cli = new HostedHarnessProcess();
    reports.push({ fault, promptId, executionCallId, idempotencyKey });
    console.log(
      `FG6D ${fault}: execution=${executionCallId}, cancels=${cancels}, blocked=${blocked()}, cold=${blocked() ? 'blocked' : 'loaded'}`,
    );
  }
  await writeFile(`${configPath}.results`, JSON.stringify(reports));
  console.log('HOSTED_CANCELLATION_OK');
} catch (cause) {
  console.error(`FG6D ${fault}`, JSON.stringify(operations), cli.output);
  throw cause;
} finally {
  resumeStatus();
  await cli.close();
  await model.close();
  proxy.closeAllConnections();
  await new Promise<void>((resolve) => proxy.close(() => resolve()));
}
