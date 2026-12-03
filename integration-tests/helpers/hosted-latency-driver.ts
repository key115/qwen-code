/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted Harness のレイテンシ（遅延）を計測し、ベースラインと比較するドライバースクリプト。
// - Java 側の統合テスト packages/managed-agent-server/verification/.../HostedWorkspaceToolTurnIT.java の
//   runDriver(..., "latency") から `node <このファイル> <config.json>` として子プロセスで起動される。
// - 構成: CLI（Hosted Harness デーモン）→ 本ファイル内の計測用プロキシ → {偽 OpenAI サーバー / Session Store / Runtime Broker}。
//   プロキシを経由させることで、モデル応答・ストア要求・ランタイム準備などの各時刻をここで記録する。
// - no-tool / tool の 2 シナリオを新規ワークスペースで 1 回ずつ実行し、hosted-latency-baseline.ts の
//   validateHostedLatency() で検証したうえで、レポートを verification/target/hosted-latency-baseline.json に書き出す。
// - 環境変数 QWEN_HOSTED_UPDATE_BASELINE=1 のときは integration-tests/baselines/hosted-latency.json（ベースライン）を更新する。
// - ファイル全体がトップレベル await を使う ESM スクリプトで、関数ではなく上から順に実行される。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { arch, platform, release } from 'node:os';
import path from 'node:path';
import { parseSseStream } from '@qwen-code/sdk/daemon';
import { fakeToolCall, startFakeOpenAIServer } from '../fake-openai-server.js';
import { HostedHarnessProcess, waitUntil } from './hosted-harness-process.js';
import {
  compareHostedLatency,
  HOSTED_PROVISIONING_DELAY_MS,
  validateHostedLatency,
  type HostedLatencyMeasurement,
  type HostedLatencySample,
} from './hosted-latency-baseline.js';
import { relayUpstream } from './hosted-relay-headers.js';

// 【補足】Java 側（HostedWorkspaceToolTurnIT）が書き出した設定 JSON を第 1 引数から読む。
// sessions[].fault はシナリオ名（'no-tool' / 'tool'）として流用されている。
// `as { ... }` は型アサーションで、実行時の検証はしない（Java のキャストと違い失敗しても例外にならない）。
const config = JSON.parse(await readFile(process.argv[2], 'utf8')) as {
  tenantId: string;
  storeUrl: string;
  brokerUrl: string;
  database: string;
  runtimeProvisioningDelayMs: number;
  sessions: Array<{
    sessionId: string;
    workspaceId: string;
    directory: string;
    fault: string;
  }>;
};
assert.equal(config.runtimeProvisioningDelayMs, HOSTED_PROVISIONING_DELAY_MS);
assert.deepEqual(config.sessions.map((session) => session.fault).sort(), [
  'no-tool',
  'tool',
]);
const baselinePath = path.resolve(
  'integration-tests/baselines/hosted-latency.json',
);
const reportPath = path.resolve(
  'packages/managed-agent-server/verification/target/hosted-latency-baseline.json',
);
// 【補足】計測状態。sample は「現在実行中のシナリオ」の計測値で、プロキシと偽モデルの両方から更新される。
// started は prompt 送信時刻（performance.now() の単調時計）で、elapsed() はそこからの経過ミリ秒を返す。
const samples: HostedLatencySample[] = [];
let sample: HostedLatencySample;
let started = 0;
const elapsed = () => performance.now() - started;
let initialMessages: unknown[] = [];
let toolCallId = '';
let contextVerified = false;
const modelFailures: unknown[] = [];
// 【補足】偽の OpenAI 互換サーバー。リクエストごとに呼ばれるハンドラーで、送られてきた内容を検証して応答を決める。
// - 共通: モデル名・stream 指定・公開ツール一覧（hosted-workspace-files/1 プロファイルのツール群）が想定どおりか。
// - no-tool: 'TEXT_DONE' を返すだけ。
// - tool の 1 回目: write_file のツール呼び出しを返す（ファイル proof.txt を作らせる）。
// - tool の 2 回目（継続）: 1 回目のメッセージ履歴が保たれ、assistant のツール呼び出しと tool 結果の
//   2 件だけが追加されていること（＝同じ会話コンテキストで継続したこと）を確認し、contextVerified を立てる。
// 検証失敗は modelFailures に記録してから再 throw する（後で原因を出力するため）。
const model = await startFakeOpenAIServer(({ body, requestIndex }) => {
  try {
    assert.equal(body['model'], 'hosted-fixture');
    assert.equal(body['stream'], true);
    assert.deepEqual(
      (body['tools'] as Array<{ function: { name: string } }>)
        .map((tool) => tool.function.name)
        .sort(),
      [
        'ask_user_question',
        'edit',
        'glob',
        'read_file',
        'web_fetch',
        'write_file',
      ],
    );
    const messages = body['messages'] as Array<{
      role: string;
      content: unknown;
      tool_calls?: Array<{
        id: string;
        function: { name: string; arguments: string };
      }>;
      tool_call_id?: string;
    }>;
    if (sample.scenario === 'no-tool') return { content: 'TEXT_DONE' };
    if (requestIndex === 1) {
      initialMessages = structuredClone(messages);
      assert(JSON.stringify(messages).includes('TOOL_CONTEXT_MARKER'));
      return {
        content: 'Preparing the Workspace file.',
        toolCalls: [
          fakeToolCall(
            'write_file',
            { file_path: 'proof.txt', content: 'latency-proof' },
            toolCallId,
          ),
        ],
      };
    }
    assert.equal(requestIndex, 2, 'exactly one continuation');
    assert.deepEqual(
      messages.slice(0, initialMessages.length),
      initialMessages,
    );
    assert.equal(messages.length, initialMessages.length + 2);
    const [assistant, result] = messages.slice(initialMessages.length);
    assert.equal(assistant.role, 'assistant');
    assert.deepEqual(assistant.tool_calls, [
      {
        id: toolCallId,
        type: 'function',
        function: {
          name: 'write_file',
          arguments: JSON.stringify({
            file_path: 'proof.txt',
            content: 'latency-proof',
          }),
        },
      },
    ]);
    assert.equal(result.role, 'tool');
    assert.equal(result.tool_call_id, toolCallId);
    assert.match(JSON.stringify(result.content), /Successfully created/);
    contextVerified = true;
    return { content: 'TOOLS_DONE' };
  } catch (cause) {
    modelFailures.push(cause);
    throw cause;
  }
});

// 【補足】計測用の HTTP プロキシ。CLI からの全リクエストを受け、経路で振り分けて転送しつつ時刻を記録する。
// 1. /model/... → 偽 OpenAI サーバー（SSE ストリームを中継しながら最初のテキスト時刻と終了時刻を記録）。
// 2. /store/... → Session Store（リクエスト数をカウント）。
// 3. それ以外 → Runtime Broker。`/runtimes:warm`（ランタイム事前起動）、`/tool-sessions:acquire`（ランタイム取得）、
//    `:start`（ツール実行開始）の時刻を記録し、取得・実行がランタイム準備完了後であることを assert する。
// warm の応答を返した時刻をランタイム準備完了（runtimeReadyMs）とみなす。
// 例外は proxyFailures に貯め、接続を破棄する（最後に空であることを確認する）。
const proxyFailures: unknown[] = [];
const proxy = createServer(async (req, res) => {
  try {
    const route = req.url!;
    const isModel = route.startsWith('/model/');
    const isStore = route.startsWith('/store/');
    const isWarm = route.endsWith('/runtimes:warm');
    const isAcquire = route.endsWith('/tool-sessions:acquire');
    const isStart = route.endsWith(':start');
    const active = sample;
    if (isWarm) {
      assert.equal(
        active.warmRequestedMs,
        -1,
        'one warm request per fresh Workspace',
      );
      active.warmRequestedMs = elapsed();
    }
    if (isAcquire || isStart) {
      assert(
        active.runtimeReadyMs >= 0,
        'Broker use must wait for Runtime readiness',
      );
      const field = isAcquire ? 'acquireMs' : 'executionStartMs';
      assert.equal(active[field], null, 'one acquisition and execution');
      active[field] = elapsed();
    }
    if (isStore) active.storeRequests++;
    const round = { requestMs: elapsed(), firstTextMs: -1, finishedMs: -1 };
    if (isModel) active.modelRounds.push(round);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks);
    const target = isModel
      ? model.baseUrl + '/chat/completions'
      : new URL(
          isStore ? route.slice('/store'.length) : route,
          isStore ? config.storeUrl : config.brokerUrl,
        );
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (
        value !== undefined &&
        !['host', 'connection', 'content-length'].includes(key)
      )
        headers.set(key, Array.isArray(value) ? value.join(', ') : value);
    }
    const upstream = await fetch(target, {
      method: req.method,
      headers,
      ...(body.length ? { body } : {}),
      signal: AbortSignal.timeout(45_000),
    });
    assert(
      upstream.ok,
      `${route}: ${upstream.status} ${upstream.ok ? '' : await upstream.text()}`,
    );
    // 【補足】モデル応答は SSE（Server-Sent Events）。空行 `\n\n` 区切りのフレームを自前で分解し、
    // `data: ` 行の JSON から delta.content（テキスト断片）と finish_reason を見て時刻を記録する。
    // 受け取ったバイト列はそのまま CLI へ書き戻す（計測のために内容を変えない）。
    if (isModel) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const reader = upstream.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          buffer += decoder.decode(chunk.value, { stream: true });
          let boundary: number;
          while ((boundary = buffer.indexOf('\n\n')) >= 0) {
            const frame = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            const text = frame
              .split('\n')
              .find((line) => line.startsWith('data: '))
              ?.slice(6);
            if (!text || text === '[DONE]') continue;
            const data = JSON.parse(text) as {
              choices: Array<{
                delta?: { content?: string };
                finish_reason?: string | null;
              }>;
            };
            for (const choice of data.choices) {
              if (choice.delta?.content && round.firstTextMs < 0)
                round.firstTextMs = elapsed();
              if (choice.finish_reason) round.finishedMs = elapsed();
            }
          }
          res.write(chunk.value);
        }
      } finally {
        await reader.cancel();
      }
      res.end();
    } else {
      const bytes = Buffer.from(await upstream.arrayBuffer());
      if (isWarm) active.runtimeReadyMs = elapsed();
      relayUpstream(res, upstream, bytes);
    }
  } catch (cause) {
    proxyFailures.push(cause);
    res.destroy(cause instanceof Error ? cause : undefined);
  }
});
// 【補足】Hosted Harness の CLI プロセス（hosted-harness-process.ts）。json() はその HTTP API へ JSON を POST し、
// 期待ステータスを assert してから JSON 応答を返す小さなヘルパー。clientId はセッション作成時に払い出される識別子。
const cli = new HostedHarnessProcess();
let clientId = '';
async function json(route: string, body: unknown, expected = 200) {
  const response = await cli.request(route, {
    method: 'POST',
    headers: { ...cli.headers(clientId), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  assert.equal(response.status, expected, text);
  return text ? JSON.parse(text) : undefined;
}
try {
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const address = proxy.address();
  assert(address && typeof address !== 'string');
  const proxyUrl = `http://127.0.0.1:${address.port}`;
  // 【補足】モデル API と Runtime Broker の URL をどちらもプロキシに向けて CLI を起動する。
  await cli.start(`${proxyUrl}/model/v1`, {
    extraArgs: [
      '--managed-runtime-broker-url',
      proxyUrl,
      '--managed-runtime-broker-token',
      'hosted-tools-broker-token',
    ],
  });
  // 【補足】シナリオ（セッション）ごとの計測ループ。手順:
  // 1. 計測値を初期化（-1 は「未記録」、null は「そのシナリオでは該当なし」の意味）。
  // 2. 管理対象 Session Store を指定してセッションを作成し、イベント SSE を購読する。
  // 3. prompt を送信（202 Accepted）し、SSE で最初の可視テキストと turn_complete の時刻を記録する。
  // 4. ランタイム準備完了を待ち、tool シナリオではツール待ち時間・同一コンテキスト・作成ファイルを検証する。
  // 5. プロンプトが非アクティブになるのを待ってから detach する。
  for (const session of config.sessions) {
    sample = {
      scenario: session.fault as HostedLatencySample['scenario'],
      warmRequestedMs: -1,
      runtimeReadyMs: -1,
      firstVisibleTextMs: -1,
      turnCompleteMs: -1,
      acquireMs: null,
      executionStartMs: null,
      toolWaitMs: null,
      sameContext: null,
      storeRequests: 0,
      modelRounds: [],
    };
    const created = await json('/session', {
      sessionId: session.sessionId,
      sessionScope: 'thread',
      managedSessionStore: {
        baseUrl: `${proxyUrl}/store`,
        tenantId: config.tenantId,
        workspaceId: session.workspaceId,
        writerId: cli.bootId,
        leaseDurationMs: 60_000,
      },
      toolProfile: 'hosted-workspace-files/1',
    });
    clientId = created.clientId;
    // 【補足】セッション作成時のストア要求は計測対象外なので、ここでカウンタをリセットする。
    sample.storeRequests = 0;
    const streamAbort = new AbortController();
    const stream = await cli.request(`/session/${session.sessionId}/events`, {
      headers: cli.headers(clientId),
      signal: streamAbort.signal,
    });
    assert.equal(stream.status, 200);
    const promptId = randomUUID();
    toolCallId = `latency-${randomUUID()}`;
    const prompt = [
      {
        type: 'text',
        text: sample.scenario === 'tool' ? 'TOOL_CONTEXT_MARKER' : 'TEXT_ONLY',
      },
    ];
    const timer = setTimeout(() => streamAbort.abort(), 60_000);
    try {
      started = performance.now();
      await json(
        `/session/${session.sessionId}/prompt`,
        {
          promptId,
          prompt,
          // 【補足】payloadDigest は prompt 内容の SHA-256。サーバー（packages/cli/src/serve/hosted-harness-session/turn.ts）は
          // prompt と一致するかを検証し、同じ promptId の再送が同一内容かの判定（冪等性）にも使う。
          payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
        },
        202,
      );
      for await (const event of parseSseStream(
        stream.body!,
        streamAbort.signal,
      )) {
        const envelope = event as {
          promptId?: string;
          type: string;
          data: {
            stopReason?: string;
            update?: { content?: { text?: string } };
          };
        };
        if (envelope.promptId !== promptId) continue;
        assert.notEqual(envelope.type, 'turn_error', JSON.stringify(envelope));
        if (
          envelope.type === 'session_update' &&
          envelope.data.update?.content?.text &&
          sample.firstVisibleTextMs < 0
        )
          sample.firstVisibleTextMs = elapsed();
        if (envelope.type === 'turn_complete') {
          assert.equal(envelope.data.stopReason, 'end_turn');
          sample.turnCompleteMs = elapsed();
          break;
        }
      }
    } finally {
      clearTimeout(timer);
      streamAbort.abort();
    }
    // 【補足】ターン完了時点のストア要求数を退避しておく（この後の待機中にも SSE 読み取り等で増えるため、
    // 「prompt 送信から完了観測まで」の回数として固定する）。
    const turnStoreRequests = sample.storeRequests;
    await waitUntil(() => sample.runtimeReadyMs >= 0, 45_000);
    if (sample.scenario === 'tool') {
      sample.toolWaitMs =
        sample.runtimeReadyMs - sample.modelRounds[0].finishedMs;
      sample.sameContext = contextVerified;
      assert.equal(
        await readFile(path.join(session.directory, 'proof.txt'), 'utf8'),
        'latency-proof',
      );
    }
    sample.storeRequests = turnStoreRequests;
    samples.push(structuredClone(sample));
    await waitUntil(async () => {
      const response = await cli.request(
        `/session/${session.sessionId}/status`,
        {
          headers: cli.headers(clientId),
        },
      );
      const text = await response.text();
      assert.equal(response.status, 200, text);
      return JSON.parse(text).hasActivePrompt === false;
    });
    await json(`/session/${session.sessionId}/detach`, {}, 204);
  }
  assert.deepEqual(proxyFailures, []);
  assert.equal(model.requests.length, 3);
  const measurement: HostedLatencyMeasurement = {
    version: 1,
    provider: 'local-openai-fixture',
    runtimeProvisioningDelayMs: config.runtimeProvisioningDelayMs,
    samples,
  };
  validateHostedLatency(measurement);
  // 【補足】レポートの再現性のため、計測に関わるソースファイルの SHA-256 と git の状態・実行環境を記録する。
  // （値は記述用で、どこからも照合されない。）
  const sources = [
    'integration-tests/helpers/hosted-latency-driver.ts',
    'integration-tests/helpers/hosted-latency-baseline.ts',
    'integration-tests/helpers/hosted-harness-process.ts',
    'integration-tests/helpers/hosted-relay-headers.ts',
    'integration-tests/fake-openai-server.ts',
    'packages/managed-agent-server/verification/src/test/java/com/alibaba/qwen/code/managedagent/HostedWorkspaceToolTurnIT.java',
  ];
  const sourceHashes = Object.fromEntries(
    await Promise.all(
      sources.map(async (file) => [
        file,
        createHash('sha256')
          .update(await readFile(file))
          .digest('hex'),
      ]),
    ),
  );
  const report = {
    ...measurement,
    capturedAt: new Date().toISOString(),
    gitCommit: execFileSync('git', ['rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim(),
    workingTreeDirty:
      execFileSync('git', ['status', '--porcelain'], {
        encoding: 'utf8',
      }).trim().length > 0,
    sourceHashes,
    environment: {
      platform: platform(),
      arch: arch(),
      release: release(),
      node: process.version,
      database: config.database,
    },
    notes: [
      'Packaged Hosted private protocol + Spring SQL Session Store + real local-process Broker/worker; two fresh Workspaces, one sample each.',
      'Worker startup sleeps 15000ms before importing the packaged CLI. Timings use one monotonic clock relative to prompt submission; warm response defines readiness.',
      'Model firstTextMs observes the first nonempty provider delta.content at the proxy. firstVisibleTextMs observes committed session_update text over Harness SSE (250ms polling).',
      'toolWaitMs is warm response minus first model stream finish; modelRounds separately measure provider stream time, excluding readiness wait.',
      'Isolated boot-time fixture model configuration; local deterministic OpenAI responses, not real-model latency, published-configuration deployment or public Managed REST latency.',
      'storeRequests counts HTTP requests between prompt submission and observed completion, including SSE reads; no history-growth or cache claim.',
      'Checked-in numbers are descriptive; comparison enforces scenario coverage and ordering, never absolute millisecond thresholds.',
    ],
  };
  // 【補足】capture=true ならベースラインを今回の値で上書きする（比較はしない）。
  // それ以外は保存済みベースラインとの差分を compareHostedLatency() で計算してレポートに含める。
  const capture = process.env['QWEN_HOSTED_UPDATE_BASELINE'] === '1';
  const comparison = capture
    ? []
    : compareHostedLatency(
        JSON.parse(await readFile(baselinePath, 'utf8')),
        report,
      );
  await mkdir(path.dirname(reportPath), { recursive: true });
  await writeFile(
    reportPath,
    JSON.stringify({ ...report, comparison }, null, 2) + '\n',
  );
  if (capture)
    await writeFile(baselinePath, JSON.stringify(report, null, 2) + '\n');
  // 【補足】Java 側（HostedWorkspaceToolTurnIT.runDriver）はこの標準出力のマーカー行で成功を判定する。
  console.log('HOSTED_LATENCY_OK', JSON.stringify({ samples, comparison }));
} catch (cause) {
  console.error(cli.output, proxyFailures, modelFailures);
  throw cause;
} finally {
  await cli.close();
  await model.close();
  proxy.closeAllConnections();
  await new Promise<void>((resolve) => proxy.close(() => resolve()));
}
