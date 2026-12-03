/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Java 側の結合テスト
// packages/managed-agent-server/verification/.../HostedProcessCrashIT.java（CoordinatorRestartFixture）が
// `node --import tsx hosted-coordinator-restart-driver.ts <config.json>` として起動する独立プロセスのドライバー。
// 「コーディネーター（Java/Spring 側）が再起動しても、Harness 上で進行中のターンに再接続できるか」を検証するため、
// 次の 3 つのローカル HTTP サーバーを立てる:
//   1. model: フェイクの OpenAI 互換モデル。最初の応答を途中（'RESTART_' まで）で止め、制御 API で再開させる
//   2. harnessProxy: Hosted Harness デーモン（HostedHarnessProcess）への中継。/load の成功応答数を数える
//   3. control: テスト側がドライバーの状態取得・ゲート解放・Harness の差し替え・停止を行う制御 API
// 準備ができたら config.readyPath に harnessUrl / controlUrl を書き出し（一時ファイル → rename でアトミックに）、
// /stop が呼ばれるまで動き続ける。
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile, rename, writeFile } from 'node:fs/promises';
import {
  createServer,
  request as createRequest,
  type ServerResponse,
} from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { HostedHarnessProcess } from './hosted-harness-process.js';

// 【補足】設定 JSON（Java 側が書く）:
//   readyPath: 準備完了時に URL を書き出すパス
//   retractFirstAttempt: 最初のモデル応答を 'RESTART_' のまま打ち切る（再試行で 2 回目の要求を許す）
//   recoverHarness: /replace-harness で Harness を強制終了・再起動するケースを有効にする
// トップレベル await（ESM のモジュール最上位での await）を使っている。
const configPath = process.argv[2];
const config = JSON.parse(await readFile(configPath, 'utf8')) as {
  readyPath: string;
  retractFirstAttempt?: boolean;
  recoverHarness?: boolean;
};

// 【補足】状態カウンター: 主ターン・追いターン（FOLLOW_UP）のモデル要求数、/load の成功数、
// 最初のチャンクを送ったか、主応答のゲートを解放したか。
// primaryGate は外部から resolve できる Promise（releasePrimary で解放）で、主応答の続きを止めておく「ゲート」。
// stopped も同様に、/stop が呼ばれるまでドライバーを生かしておくための Promise。
// `let x!: T` は「後で必ず代入される」ことを TypeScript に伝える確定代入アサーション。
let primaryRequests = 0;
let followupRequests = 0;
let loadResponses = 0;
let firstChunk = false;
let released = false;
let releasePrimary!: () => void;
const primaryGate = new Promise<void>((resolve) => {
  releasePrimary = resolve;
});
let stop!: () => void;
const stopped = new Promise<void>((resolve) => {
  stop = resolve;
});

// 【補足】SSE（Server-Sent Events）形式で 1 イベントを書く（`data: <JSON>` + 空行）。
function writeEvent(response: ServerResponse, value: unknown) {
  response.write(`data: ${JSON.stringify(value)}\n\n`);
}

// 【補足】OpenAI のストリーミング応答チャンク（chat.completion.chunk）を作る。
function chunk(content: string, finishReason: string | null = null) {
  return {
    id: 'coordinator-restart-fixture',
    object: 'chat.completion.chunk',
    created: 0,
    model: 'hosted-fixture',
    choices: [
      {
        index: 0,
        delta: content ? { role: 'assistant', content } : {},
        finish_reason: finishReason,
      },
    ],
  };
}

// 【補足】フェイクモデル。会話履歴の内容で振る舞いを変える:
//   - 'P4_MATCHED_LOAD' を含む → 負荷計測用に 125ms 間隔で 8 チャンクを流す
//   - 'FOLLOW_UP' を含む → 追いターンとして 'FOLLOW_UP_OK' を返す
//   - 主ターンの 2 回目（再試行・復旧時）→ 'REPLAY_OK' を返す
//   - 主ターンの 1 回目 → 'RESTART_' を送ってゲートで停止。解放後に 'OK' を続ける
//     （retractFirstAttempt なら続きを送らずに打ち切る）
// 要求回数が上限（通常 1、再試行・復旧ケースの主ターンのみ 2）を超えたらアサーション失敗で接続を破棄する。
// これにより「同じターンでモデルを二重に呼ばない」ことを検証している。
const model = createServer(async (request, response) => {
  try {
    assert.equal(request.method, 'POST');
    assert.equal(request.url, '/v1/chat/completions');
    const body: Buffer[] = [];
    for await (const part of request) body.push(Buffer.from(part));
    const parsed = JSON.parse(Buffer.concat(body).toString()) as {
      messages?: unknown;
    };
    const history = JSON.stringify(parsed.messages ?? []);
    if (history.includes('P4_MATCHED_LOAD')) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (let index = 0; index < 8; index++) {
        writeEvent(response, chunk(`L${index}|`));
        await delay(125);
      }
      writeEvent(response, chunk('', 'stop'));
      response.end('data: [DONE]\n\n');
      return;
    }
    const followup = history.includes('FOLLOW_UP');
    if (followup) followupRequests++;
    else primaryRequests++;
    assert.ok(
      (followup ? followupRequests : primaryRequests) <=
        (!followup && (config.retractFirstAttempt || config.recoverHarness)
          ? 2
          : 1),
      history,
    );

    response.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    if (followup) {
      writeEvent(response, chunk('FOLLOW_UP_OK'));
    } else if (primaryRequests === 2) {
      writeEvent(response, chunk('REPLAY_OK'));
    } else {
      writeEvent(response, chunk('RESTART_'));
      firstChunk = true;
      await primaryGate;
      if (config.retractFirstAttempt) {
        response.end('data: [DONE]\n\n');
        return;
      }
      writeEvent(response, chunk('OK'));
    }
    writeEvent(response, chunk('', 'stop'));
    response.end('data: [DONE]\n\n');
  } catch (error) {
    response.destroy(error as Error);
  }
});
await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve));
const modelAddress = model.address();
assert(modelAddress && typeof modelAddress !== 'string');

// 【補足】Harness は /replace-harness で別インスタンスに差し替わるため let で保持する。
let harness = new HostedHarnessProcess();
const modelUrl = `http://127.0.0.1:${modelAddress.port}/v1`;
let harnessProxy: ReturnType<typeof createServer> | undefined;
let control: ReturnType<typeof createServer> | undefined;
try {
  await harness.start(modelUrl);
  // 【補足】Harness への中継プロキシ。Java 側は常にこのプロキシの URL を使うので、Harness が差し替わっても
  // 接続先を変えずに済む（リクエストごとに現在の harness.baseUrl へ転送する）。
  harnessProxy = createServer((request, response) => {
    const target = new URL(request.url ?? '/', harness.baseUrl);
    const upstream = createRequest(
      target,
      {
        method: request.method,
        headers: { ...request.headers, host: target.host },
      },
      (upstreamResponse) => {
        if (
          request.method === 'POST' &&
          target.pathname.endsWith('/load') &&
          upstreamResponse.statusCode === 200
        ) {
          loadResponses++;
        }
        response.writeHead(
          upstreamResponse.statusCode ?? 502,
          upstreamResponse.headers,
        );
        upstreamResponse.pipe(response);
      },
    );
    upstream.on('error', (error) => response.destroy(error));
    request.pipe(upstream);
  });
  await new Promise<void>((resolve) =>
    harnessProxy!.listen(0, '127.0.0.1', resolve),
  );
  const harnessProxyAddress = harnessProxy.address();
  assert(harnessProxyAddress && typeof harnessProxyAddress !== 'string');
  // 【補足】制御 API:
  //   GET  /state           → 現在のカウンターと Harness の bootId / pid / 生存状態
  //   POST /release         → 主応答のゲートを解放（1 回だけ）
  //   POST /replace-harness → （recoverHarness 時のみ）Harness を SIGKILL して再起動し、新しい bootId / pid を返す
  //   POST /stop            → ゲートを解放してドライバーを終了させる
  control = createServer(async (request, response) => {
    const state = {
      primaryRequests,
      followupRequests,
      loadResponses,
      firstChunk,
      released,
      harnessBoot: harness.bootId,
      harnessPid: harness.child?.pid,
      harnessAlive:
        harness.child?.exitCode === null && harness.child.signalCode === null,
    };
    response.setHeader('Content-Type', 'application/json');
    if (request.method === 'GET' && request.url === '/state') {
      response.end(JSON.stringify(state));
      return;
    }
    if (request.method === 'POST' && request.url === '/release') {
      if (!released) {
        released = true;
        releasePrimary();
      }
      response.end(JSON.stringify({ ...state, released: true }));
      return;
    }
    if (
      config.recoverHarness &&
      request.method === 'POST' &&
      request.url === '/replace-harness'
    ) {
      try {
        const child = harness.child!;
        const exited = once(child, 'exit');
        assert.ok(child.kill('SIGKILL'));
        assert.deepEqual(await exited, [null, 'SIGKILL']);
        await harness.close();
        releasePrimary();
        harness = new HostedHarnessProcess();
        await harness.start(modelUrl);
        response.end(
          JSON.stringify({
            harnessBoot: harness.bootId,
            harnessPid: harness.child?.pid,
          }),
        );
      } catch (error) {
        response.statusCode = 500;
        response.end(JSON.stringify({ error: String(error) }));
      }
      return;
    }
    if (request.method === 'POST' && request.url === '/stop') {
      if (!released) releasePrimary();
      response.end(JSON.stringify(state));
      stop();
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: 'not_found' }));
  });
  await new Promise<void>((resolve) =>
    control!.listen(0, '127.0.0.1', resolve),
  );
  const controlAddress = control.address();
  assert(controlAddress && typeof controlAddress !== 'string');
  // 【補足】一時ファイルに書いてから rename することで、Java 側が書きかけの JSON を読むのを防ぐ。
  const temporary = `${config.readyPath}.tmp`;
  await writeFile(
    temporary,
    JSON.stringify({
      harnessUrl: `http://127.0.0.1:${harnessProxyAddress.port}`,
      controlUrl: `http://127.0.0.1:${controlAddress.port}`,
    }),
  );
  await rename(temporary, config.readyPath);
  await stopped;
} finally {
  // 【補足】終了時（正常・異常とも）に、プロキシ・Harness・モデル・制御サーバーを順に閉じる。
  if (harnessProxy?.listening) {
    harnessProxy.closeAllConnections();
    await new Promise<void>((resolve) => harnessProxy!.close(() => resolve()));
  }
  await harness.close();
  model.closeAllConnections();
  await new Promise<void>((resolve) => model.close(() => resolve()));
  if (control?.listening) {
    control.closeAllConnections();
    await new Promise<void>((resolve) => control!.close(() => resolve()));
  }
}
