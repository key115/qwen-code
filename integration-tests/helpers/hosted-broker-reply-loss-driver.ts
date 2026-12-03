/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ブローカー応答喪失（reply loss）のフォールト注入ドライバー（FG6A）。
// Java 側の packages/managed-agent-server/verification/.../HostedWorkspaceToolTurnIT.java が
// `node --import tsx hosted-broker-reply-loss-driver.ts <config.json>` として起動し、出力の
// `HOSTED_REPLY_LOSS_OK` と結果ファイル（<config>.results）を検査する。
// 構成: Hosted Harness デーモン（HostedHarnessProcess）→ このドライバーの中継プロキシ → 本物の Managed Runtime
// ブローカー（Java/Spring）。プロキシはブローカーとのやり取りを記録（exchanges）しつつ、ケースごとに指定された
// 操作（acquire / prepare / prepare-twice / start / status / cancel / release / release-before-forward）の
// 応答を 1 回（prepare-twice は 2 回）わざと捨てる（接続を破棄する）。
// その後、ツール実行が二重に起きないこと、回復が必要な状態の判定、トランスクリプト、再ロード時の挙動などを
// assert で検証する。どれかが失敗すると例外でプロセスが非 0 終了し、Java 側のテストが失敗する。
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { fakeToolCall, startFakeOpenAIServer } from '../fake-openai-server.js';
import { HostedHarnessProcess, waitUntil } from './hosted-harness-process.js';
import { isLegitimateMountRelease } from './hosted-mount-release.js';

// 【補足】設定 JSON（Java 側が書く）: テナント ID、セッションストアとブローカーの URL、ステータス応答を
// 解放するゲートの URL、およびケース（セッション ID・ワークスペース・ディレクトリ・注入するフォールト）の一覧。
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
// 【補足】ブローカー応答のうち検証に使う部分（Reply）と、プロキシが記録する 1 回のやり取り（Exchange）。
type Reply = {
  executionCallId?: string;
  status?: { state: string; result?: { executionStatus: string } };
};
type Exchange = {
  operation: string;
  executionCallId?: string;
  fields: Record<string, unknown>;
  reply: Reply;
};
// 【補足】現在のケースの状態。ケースごとにリセットされる:
//   dropped = 実際に応答を捨てた回数、modelCalls = モデル呼び出し回数、
//   proxyFailure = プロキシ内で起きた assert 失敗（メインの流れで再送出する）、exchanges = やり取りの記録。
const cli = new HostedHarnessProcess();
let sessionId = '';
let clientId = '';
let promptId = '';
let fault = '';
let dropped = 0;
let modelCalls = 0;
let proxyFailure: unknown;
let exchanges: Exchange[] = [];

// 【補足】Harness の HTTP API を呼び、期待するステータスコードであることを確認して JSON を返す。
// body があれば POST、無ければ GET。失敗時のメッセージには Harness の出力も含める。
async function json(route: string, body?: unknown, expected = 200) {
  const response = await cli.request(route, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...cli.headers(clientId), 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  assert.equal(response.status, expected, text + cli.output);
  return text ? JSON.parse(text) : undefined;
}

// 【補足】本物のブローカーへリクエストをそのまま転送する。`:release-mount`（マウントの返却）だけは
// 正当な非 200 応答もありうるので isLegitimateMountRelease() で判定し、それ以外は 200 を要求する。
async function upstream(route: string, body?: Buffer<ArrayBuffer>) {
  const response = await fetch(new URL(route, config.brokerUrl), {
    method: body?.length ? 'POST' : 'GET',
    headers: {
      Authorization: 'Bearer hosted-tools-broker-token',
      'Content-Type': 'application/json',
    },
    ...(body?.length ? { body } : {}),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  if (new URL(route, config.brokerUrl).pathname.endsWith(':release-mount')) {
    const replyBody = JSON.parse(text) as { code?: unknown };
    assert(
      isLegitimateMountRelease(response.status, replyBody.code),
      `${response.status} ${route}: ${text}`,
    );
  } else {
    assert.equal(response.status, 200, `${route}: ${text}`);
  }
  return { text, reply: JSON.parse(text) as Reply, status: response.status };
}

// 【補足】Harness とブローカーの間に入る中継プロキシ。処理の流れ:
//   1. リクエストボディ（無ければクエリ）を fields として取り出し、パス末尾の `:xxx` から操作名を決める
//      （GET は 'status'）。runtimes:warm などハーネス単位の操作は harnessScoped とする
//   2. 別ケースの release-mount の再試行は記録せずに素通しする
//   3. ハーネスセッション ID とランタイムセッション ID（= promptId）が現在のケースと一致することを検証する
//   4. release-before-forward ケースでは、drain でない release をブローカーへ届ける「前に」切断する
//   5. それ以外はブローカーへ転送して記録する。cancel ケースでは prepare 直後に Harness へキャンセルを送る
//   6. 対象操作の応答を捨てる場合は切断する。status の場合は、実行中であることを確認 → ステータスゲートを
//      解放 → ブローカー側で 'settled' になるのを確認してから捨てる
//   7. 捨てない応答はそのまま返す
const proxy = createServer(async (req, res) => {
  try {
    const route = new URL(req.url!, config.brokerUrl);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks);
    const fields = body.length
      ? (JSON.parse(body.toString()) as Record<string, unknown>)
      : Object.fromEntries(route.searchParams);
    const operation =
      req.method === 'GET' ? 'status' : route.pathname.split(':').at(-1)!;
    const harnessScoped =
      req.method === 'POST' &&
      [
        '/internal/runtime-broker/v1/runtimes:warm',
        '/internal/runtime-broker/v1/runtimes:capabilities',
        '/internal/runtime-broker/v1/tool-sessions:active-holds',
      ].includes(route.pathname);
    const executionCallId = route.pathname.match(/\/executions\/([^/:]+)/)?.[1];
    if (
      operation === 'release-mount' &&
      fields['harnessSessionId'] !== sessionId
    ) {
      // An earlier case's owed handback (#13800) keeps retrying on its own
      // clock: forward it outside this case's ledger.
      // 以前のケースの未返却のマウント返却（#13800）は、独自のタイミングで再試行され続ける:
      // このケースの台帳（exchanges）の外で転送する。
      const { text, status } = await upstream(req.url!, body);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(text);
      return;
    }
    assert.equal(fields['harnessSessionId'], sessionId);
    assert.equal(
      fields['runtimeSessionId'],
      harnessScoped ? undefined : promptId,
    );
    if (
      fault === 'release-before-forward' &&
      operation === 'release' &&
      fields['drain'] !== true
    ) {
      dropped++;
      exchanges.push({ operation, fields, reply: {} });
      res.destroy();
      return;
    }
    const { text, reply, status } = await upstream(req.url!, body);
    if (!(harnessScoped && operation === 'active-holds'))
      exchanges.push({ operation, executionCallId, fields, reply });
    if (fault === 'cancel' && operation === 'prepare')
      await json(`/session/${sessionId}/cancel`, {}, 204);
    const lose =
      (operation === fault && dropped === 0) ||
      (fault === 'prepare-twice' && operation === 'prepare');
    if (lose) {
      if (operation === 'status') {
        assert.equal(reply.status?.state, 'executing');
        const released = await fetch(config.statusGateUrl, {
          method: 'POST',
          signal: AbortSignal.timeout(5_000),
        });
        assert.equal(released.status, 204);
        // Observe settlement upstream before hiding the reply from the Harness.
        // Harness から応答を隠す前に、上流（ブローカー）で実行が確定したことを観測しておく。
        await waitUntil(
          async () =>
            (await upstream(req.url!)).reply.status?.state === 'settled',
        );
      }
      dropped++;
      res.destroy();
      return;
    }
    res.writeHead(route.pathname.endsWith(':release-mount') ? status : 200, {
      'Content-Type': 'application/json',
    });
    res.end(text);
  } catch (cause) {
    proxyFailure = cause;
    res.destroy();
  }
});
await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
const address = proxy.address();
assert(address && typeof address !== 'string');
// 【補足】フェイクモデル: ツール結果がまだ無ければ proof.txt の 'x' を 'xx' に書き換える edit ツール呼び出しを返し、
// ツール結果が 1 件届いたら（更新成功の文言を確認して）'FAULT_TURN_DONE' で終わる。
const model = await startFakeOpenAIServer(({ body }) => {
  modelCalls++;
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
  return { content: 'FAULT_TURN_DONE' };
});
const reports: Array<{
  fault: string;
  promptId: string;
  executionCallId?: string;
  idempotencyKey?: unknown;
}> = [];

// 【補足】Harness へのプロンプト送信ペイロードを作る。promptId は毎回新しい UUID、payloadDigest はプロンプト
// 本体の SHA-256（Harness 側の重複検出・整合性確認用）。
function input(text: string) {
  const prompt = [{ type: 'text', text }];
  return {
    promptId: randomUUID(),
    prompt,
    payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
  };
}

// 【補足】メイン処理: Harness をブローカー URL = このプロキシで起動し、ケースを順番に実行する。各ケースで:
//   1. セッションを作成してプロンプトを送り、アクティブなプロンプトが無くなるまで待つ
//   2. フォールトが実際に発火したこと、recoveryBlocked（回復が必要な状態）とモデル呼び出し回数が期待通りであること
//   3. トランスクリプトの終端イベント（turn_*）とツール結果の数
//   4. prepare の回数、再送された prepare が同じ executionCallId と同じ内容（requestId 以外）であること
//      → 冪等キーにより二重実行されないことの確認
//   5. start / acquire / release の回数、ワークスペースの proof.txt の内容（実行されたなら 'xx'）、
//      Harness のルート側の proof.txt（'decoy'）が書き換えられていないこと
//   6. ブロック中は新しいプロンプトが 409 で拒否されること
//   7. デタッチ → 再ロード: ブロック中は 409、release 系のケースでは元の release だけが再試行されて
//      ターンが完了すること、再ロードでモデルが呼ばれないこと
try {
  await cli.start(model.baseUrl, {
    extraArgs: [
      '--managed-runtime-broker-url',
      `http://127.0.0.1:${address.port}`,
      '--managed-runtime-broker-token',
      'hosted-tools-broker-token',
    ],
  });
  await writeFile(path.join(cli.root, 'proof.txt'), 'decoy');
  for (const session of config.sessions) {
    ({ sessionId, fault } = session);
    dropped = 0;
    modelCalls = 0;
    exchanges = [];
    const connection = {
      baseUrl: config.storeUrl,
      tenantId: config.tenantId,
      workspaceId: session.workspaceId,
      writerId: cli.bootId,
      leaseDurationMs: 60_000,
    };
    const created = await json('/session', {
      sessionId,
      sessionScope: 'thread',
      managedSessionStore: connection,
      toolProfile: 'hosted-workspace-files/1',
    });
    clientId = created.clientId;
    const command = input(fault);
    promptId = command.promptId;
    await json(`/session/${sessionId}/prompt`, command, 202);
    await waitUntil(async () => {
      if (proxyFailure) throw proxyFailure;
      return !(await json(`/session/${sessionId}/status`)).hasActivePrompt;
    });
    assert.equal(
      dropped,
      fault === 'prepare-twice' ? 2 : 1,
      `${fault}: fault did not fire`,
    );
    // 【補足】prepare / start の応答喪失では回復ブロックにならず、それ以外ではブロックされることを期待する。
    // 【推測】前者は冪等キーで安全に再試行でき、後者は実行結果（または後片付け）を確認できないため。release 系は再ロード時に後片付けを
    // 再試行して回復できる。
    const blocked = !['prepare', 'start'].includes(fault);
    const retryRelease = ['release', 'release-before-forward'].includes(fault);
    assert.equal(
      (await json(`/session/${sessionId}/status`)).recoveryBlocked,
      blocked,
      cli.output,
    );
    assert.equal(
      modelCalls,
      ['prepare', 'start', 'release', 'release-before-forward'].includes(fault)
        ? 2
        : 1,
    );
    const events: Array<{
      type: string;
      promptId?: string;
      data: { record?: { type?: string; message?: { parts?: unknown[] } } };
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
    const terminals = events.filter(
      (event) => event.promptId === promptId && event.type.startsWith('turn_'),
    );
    assert.equal(
      terminals.length,
      blocked && !retryRelease ? 0 : 1,
      JSON.stringify(events),
    );
    if (!blocked || retryRelease)
      assert.equal(terminals[0].type, 'turn_complete');
    const results = events.filter(
      (event) => event.data.record?.type === 'tool_result',
    );
    assert.equal(
      results.length,
      modelCalls === 2 ? 1 : 0,
      JSON.stringify(events),
    );
    const prepared = exchanges.filter((entry) => entry.operation === 'prepare');
    assert.equal(
      prepared.length,
      fault === 'acquire' ? 0 : fault.startsWith('prepare') ? 2 : 1,
    );
    const executionCallId = prepared[0]?.reply.executionCallId;
    const idempotencyKey = prepared[0]?.fields['idempotencyKey'];
    if (prepared.length === 2) {
      assert.equal(prepared[1].reply.executionCallId, executionCallId);
      assert.deepEqual(prepared[1].fields, {
        ...prepared[0].fields,
        requestId: prepared[1].fields['requestId'],
      });
    }
    for (const entry of exchanges.filter((entry) => entry.executionCallId)) {
      assert.equal(entry.executionCallId, executionCallId);
      assert.equal(entry.reply.executionCallId, executionCallId);
    }
    const started = !['acquire', 'prepare-twice', 'cancel'].includes(fault);
    assert.equal(
      exchanges.filter((entry) => entry.operation === 'start').length,
      started ? 1 : 0,
    );
    assert.equal(
      exchanges.filter((entry) => entry.operation === 'acquire').length,
      1,
    );
    assert.equal(
      exchanges.filter((entry) => entry.operation === 'release').length,
      modelCalls === 2 ? 1 : 0,
    );
    if (fault === 'start' || fault === 'status')
      assert(exchanges.some((entry) => entry.operation === 'status'));
    if (fault === 'cancel')
      assert.equal(
        exchanges.find((entry) => entry.operation === 'cancel')?.reply.status
          ?.state,
        'settled',
      );
    await waitUntil(
      async () =>
        (await readFile(path.join(session.directory, 'proof.txt'), 'utf8')) ===
        (started ? 'xx' : 'x'),
    );
    assert.equal(
      await readFile(path.join(cli.root, 'proof.txt'), 'utf8'),
      'decoy',
    );
    if (blocked) {
      const rejected = await json(
        `/session/${sessionId}/prompt`,
        input('must remain blocked'),
        409,
      );
      assert.equal(rejected.error, 'hosted_turn_recovery_required');
    }
    const traffic = exchanges.length;
    const callsBeforeReload = modelCalls;
    const rejectLoad = blocked && !retryRelease;
    await json(`/session/${sessionId}/detach`, {}, 204);
    if (fault === 'release-before-forward')
      assert(
        exchanges
          .slice(traffic)
          .some(
            (entry) =>
              entry.operation === 'release' && entry.fields['drain'] === true,
          ),
        'Terminal drain must confirm the cleanup before reload',
      );
    const loaded = await json(
      `/session/${sessionId}/load`,
      {
        managedSessionStore: connection,
        toolProfile: 'hosted-workspace-files/1',
      },
      rejectLoad ? 409 : 200,
    );
    if (rejectLoad) assert.equal(loaded.error, 'hosted_turn_recovery_required');
    else {
      clientId = loaded.clientId;
      if (retryRelease) {
        await waitUntil(async () => {
          if (proxyFailure) throw proxyFailure;
          return !(await json(`/session/${sessionId}/status`)).hasActivePrompt;
        });
        assert.equal(
          (await json(`/session/${sessionId}/status`)).recoveryBlocked,
          false,
          cli.output,
        );
        const page = await json(
          `/session/${sessionId}/transcript?cursor=0&limit=256`,
        );
        assert.equal(page.hasMore, false);
        const recoveredEvents: typeof events = page.events;
        assert.deepEqual(
          recoveredEvents
            .filter(
              (event) =>
                event.promptId === promptId && event.type.startsWith('turn_'),
            )
            .map((event) => event.type),
          ['turn_complete'],
        );
        assert.equal(
          recoveredEvents.filter(
            (event) => event.data.record?.type === 'tool_result',
          ).length,
          1,
        );
      }
      await json(`/session/${sessionId}/detach`, {}, 204);
    }
    // A blocked turn's owed mount handback (#13800) keeps retrying on its
    // own clock and is not reload traffic.
    // ブロックされたターンの未返却のマウント返却（#13800）は独自のタイミングで再試行され続けるもので、
    // 再ロードによる通信ではない。
    const cleanupRetries = exchanges
      .slice(traffic)
      .filter((entry) => entry.operation !== 'release-mount');
    if (retryRelease) {
      assert(cleanupRetries.length > 0, 'Original cleanup must be retried');
      const original = exchanges.find((entry) => entry.operation === 'release');
      assert(original);
      for (const entry of cleanupRetries) {
        assert.equal(
          entry.operation,
          'release',
          'Reload may only retry the original runtime release',
        );
        assert.deepEqual(entry.fields, {
          ...original.fields,
          ...(entry.fields['drain'] === true ? { drain: true } : {}),
          requestId: entry.fields['requestId'],
          // Detach may drain the same binding while paying its cleanup debt.
          // デタッチは、後片付けの借りを返す際に同じバインディングを drain することがある。
          ...(entry.fields['drain'] === true ? { drain: true } : {}),
        });
      }
    } else assert.deepEqual(cleanupRetries, []);
    assert.equal(
      modelCalls,
      callsBeforeReload,
      'Reload must not call the model',
    );
    reports.push({ fault, promptId, executionCallId, idempotencyKey });
    console.log(
      `FG6A ${fault}: drops=${dropped}, modelCalls=${modelCalls}, starts=${started ? 1 : 0}, blocked=${blocked}`,
    );
  }
  await writeFile(`${configPath}.results`, JSON.stringify(reports));
  console.log('HOSTED_REPLY_LOSS_OK');
} catch (cause) {
  console.error(`FG6A ${fault}`, JSON.stringify(exchanges), cli.output);
  throw cause;
} finally {
  await cli.close();
  await model.close();
  proxy.closeAllConnections();
  await new Promise<void>((resolve) => proxy.close(() => resolve()));
}
