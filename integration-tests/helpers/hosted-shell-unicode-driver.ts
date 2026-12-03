/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「不正な Unicode を含むシェル引数」ゲートのドライバースクリプト。
// HostedWorkspaceToolTurnIT.malformedShellUnicodeIsCorrectableBeforeAcquisition()（Java）が runDriver(["local"|"o2"],
// "shell-unicode") として起動する（fault の o2 は出力キャプチャ上限 captureBytes=1 MiB を指定する版）。
// 検証したいこと:
// - モデルが対になっていない UTF-16 サロゲート（unpaired surrogate。例: '\ud800' 単独）を含む command / description で
//   run_shell_command を要求したとき、daemon が Broker でのランタイム取得（acquire）より前に拒否し、ファイルを作らず、
//   同じ応答内の兄弟ツール呼び出し（write_file）も「未実行」として拒否すること。
// - 拒否結果（エラーのツール結果）が永続化され、セッションの detach → load 後もモデルに同じ履歴として渡ること。
// - 同一ターン内でモデルが正しい Unicode のコマンドに修正すれば実行できること。2 つ目のセッションでも正常に動くこと。
// 構成: daemon → このファイルの中継プロキシ → Spring 製ストア/Broker。プロキシは Broker 要求と
// ツール公開（managed-tool-publications）要求を記録するだけで、障害は注入しない。
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { access, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import {
  fakeToolCall,
  startFakeOpenAIServer,
  type FakeOpenAIToolCall,
} from '../fake-openai-server.js';
import { HostedHarnessProcess, waitUntil } from './hosted-harness-process.js';
import { relayUpstream } from './hosted-relay-headers.js';

const config = JSON.parse(await readFile(process.argv[2], 'utf8')) as {
  tenantId: string;
  storeUrl: string;
  brokerUrl: string;
  secondarySessionId: string;
  sessions: Array<{
    sessionId: string;
    workspaceId: string;
    directory: string;
    toolProfile: string;
    fault: string;
  }>;
};
// 【補足】controls: プロキシを通った Broker 要求 URL の記録、publications: ツール公開要求 URL の記録。
// 拒否シナリオの前後で比較し、warm（ランタイムの予熱）以外の Broker 操作や公開が起きていないことを確認する。
// プロキシは /internal/runtime-broker/ を brokerUrl へ、それ以外を storeUrl へ転送し、例外時は 503 を返す。
const controls: string[] = [];
const publications: string[] = [];
const proxy = createServer(async (req, res) => {
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const payload = Buffer.concat(chunks);
    const brokerRequest = req.url!.startsWith('/internal/runtime-broker/');
    if (brokerRequest) controls.push(req.url!);
    if (req.url!.startsWith('/internal/managed-tool-publications/'))
      publications.push(req.url!);
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (
        value !== undefined &&
        !['host', 'connection', 'content-length', 'transfer-encoding'].includes(
          name,
        )
      ) {
        headers[name] = Array.isArray(value) ? value.join(',') : value;
      }
    }
    const response = await fetch(
      new URL(req.url!, brokerRequest ? config.brokerUrl : config.storeUrl),
      {
        method: req.method,
        headers,
        ...(payload.length ? { body: payload } : {}),
        signal: AbortSignal.timeout(30_000),
      },
    );
    relayUpstream(res, response, Buffer.from(await response.arrayBuffer()));
  } catch (error) {
    res.writeHead(503);
    res.end(String(error));
  }
});
await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
const address = proxy.address();
assert(address && typeof address !== 'string');

const validText = '中文😀é\\ud800';
// 【補足】validText は正しい Unicode（中文・絵文字・é）と、バックスラッシュ付きの文字列 "\ud800"（6 文字の普通の文字。
// サロゲートそのものではない）の組み合わせ。修正後のコマンドがこれをそのままファイルに書けることを確認する。
// 状態変数: scenario は現在の不正値シナリオ（どのフィールドにどの値を入れるか）、corrected は 2 つ目のセッションで
// 最初から正しいコマンドを返すモード、repairInTurn は拒否後に同じターン内で修正コマンドを返すモード。
// refused はツール呼び出し ID → 元の呼び出しとその拒否結果（reload 後の履歴比較用）。
let scenario: { field: string; value: string } | undefined;
let corrected = false;
let repairInTurn = false;
type Message = {
  role: string;
  content?: unknown;
  tool_call_id?: string;
  tool_calls?: FakeOpenAIToolCall[];
};
const refused = new Map<
  string,
  { call: FakeOpenAIToolCall; result?: Message }
>();
let correctedCallId = '';
// 【補足】正しい Unicode でファイルを書く run_shell_command を返す（セッションごとに出力ファイル名を変える）。
const correction = () => {
  const file =
    sessionId === config.secondarySessionId
      ? 'unicode-secondary-ok.txt'
      : 'unicode-ok.txt';
  const call = fakeToolCall('run_shell_command', {
    command: "printf '%s' '中文😀é\\ud800' > " + file,
    description: validText,
  });
  correctedCallId = call.id;
  return { toolCalls: [call] };
};
// 【補足】フェイクモデルの応答ロジック。最後の user メッセージ以降の tool メッセージ（ツール結果）の有無で分岐する:
// - ツール結果あり（2 回目の呼び出し）: scenario 中なら、2 件の結果が直前に返した 2 つの呼び出しに対応し、
//   1 件目が「unpaired UTF-16 surrogate」エラー、2 件目が「not executed」であることを確認する。
//   repairInTurn なら修正コマンドを返し、その結果（3 件目）がエラーでないことを確認して UNICODE_DONE で終える。
// - ツール結果なし（ターン開始）: scenario 中なら不正値入りの run_shell_command と write_file を同時に返す。
//   corrected なら修正コマンドを返す。どちらでもなければ（reload 後の確認ターン）、履歴中の元の呼び出しと拒否結果が
//   記録時と完全に一致することを確認して HISTORY_RELOADED を返す。
const model = await startFakeOpenAIServer(({ body }) => {
  const messages = (body.messages ?? []) as Message[];
  const start = messages.findLastIndex((entry) => entry.role === 'user');
  const results = messages
    .slice(start + 1)
    .filter((entry) => entry.role === 'tool');
  if (results.length) {
    if (scenario) {
      assert.equal(
        results.length,
        repairInTurn && results.length === 3 ? 3 : 2,
      );
      for (const result of results.slice(0, 2)) {
        const snapshot = refused.get(result.tool_call_id!);
        assert(snapshot, 'Unexpected tool response');
        const call = messages
          .flatMap((entry) => entry.tool_calls ?? [])
          .find((entry) => entry.id === snapshot.call.id);
        assert.deepEqual(call, snapshot.call);
        snapshot.result = result;
      }
      assert.equal(results[0].tool_call_id, [...refused.keys()].at(-2));
      assert.equal(results[1].tool_call_id, [...refused.keys()].at(-1));
      assert.match(
        JSON.stringify(results[0].content),
        /unpaired UTF-16 surrogate/,
      );
      assert.match(JSON.stringify(results[1].content), /not executed/);
      if (repairInTurn && results.length === 2) return correction();
    }
    if (corrected || repairInTurn) {
      assert.equal(results.at(-1)!.tool_call_id, correctedCallId);
      assert.doesNotMatch(JSON.stringify(results.at(-1)!.content), /"error"/);
    }
    return { content: 'UNICODE_DONE' };
  }
  if (scenario) {
    const calls = [
      fakeToolCall('run_shell_command', {
        command: 'printf invalid > invalid.txt',
        [scenario.field]: scenario.value,
      }),
      fakeToolCall('write_file', {
        file_path: 'sibling.txt',
        content: 'must not execute',
      }),
    ];
    for (const call of calls) refused.set(call.id, { call });
    return { toolCalls: calls };
  }
  if (corrected) return correction();
  for (const snapshot of refused.values()) {
    assert(snapshot.result, 'Missing paired refusal');
    const call = messages
      .flatMap((entry) => entry.tool_calls ?? [])
      .find((entry) => entry.id === snapshot.call.id);
    assert.deepEqual(
      call,
      snapshot.call,
      'Original arguments changed after reload',
    );
    const result = messages.find(
      (entry) => entry.tool_call_id === snapshot.call.id,
    );
    assert.deepEqual(
      result,
      snapshot.result,
      'Paired refusal changed after reload',
    );
  }
  return { content: 'HISTORY_RELOADED' };
});
const cli = new HostedHarnessProcess();
let sessionId = '';
let clientId = '';
// 【補足】daemon の HTTP API を呼んで期待ステータスを確認し JSON を返すヘルパー。
async function json(route: string, body?: unknown, expected = 200) {
  const response = await cli.request(route, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...cli.headers(clientId), 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  assert.equal(response.status, expected, text);
  return text ? JSON.parse(text) : undefined;
}
// 【補足】1 ターン実行する: プロンプトを送り（202）、ターン終了まで status をポーリング（recoveryBlocked にならないこと
// を毎回確認）し、最後にトランスクリプトにこの promptId の turn_complete があることを確認する。
// タイムアウト時は診断情報（シナリオ・Broker 要求・daemon 出力）を標準エラーに出す。
async function prompt() {
  const promptId = randomUUID();
  const prompt = [{ type: 'text', text: 'UNICODE_' + promptId }];
  await json(
    '/session/' + sessionId + '/prompt',
    {
      promptId,
      prompt,
      payloadDigest:
        'sha256:' +
        createHash('sha256').update(JSON.stringify(prompt)).digest('hex'),
    },
    202,
  );
  let status;
  try {
    await waitUntil(async () => {
      status = await json('/session/' + sessionId + '/status');
      assert.equal(
        status.recoveryBlocked,
        false,
        JSON.stringify({ status, controls, output: cli.output }),
      );
      return !status.hasActivePrompt;
    }, 30_000);
  } catch (error) {
    console.error(
      JSON.stringify({
        scenario,
        status,
        controls,
        modelRequests: model.requests.length,
        output: cli.output,
      }),
    );
    throw error;
  }
  const transcript = await json(
    '/session/' + sessionId + '/transcript?cursor=0&limit=256',
  );
  assert(
    transcript.events.some(
      (event: { type: string; promptId?: string }) =>
        event.type === 'turn_complete' && event.promptId === promptId,
    ),
    JSON.stringify(transcript) + cli.output,
  );
}
try {
  const proxyUrl = 'http://127.0.0.1:' + address.port;
  await cli.start(model.baseUrl, {
    extraArgs: [
      '--managed-runtime-broker-url',
      proxyUrl,
      '--managed-runtime-broker-token',
      'hosted-tools-broker-token',
    ],
  });
  // 【補足】ケースごとの流れ:
  // 1. セッション作成。command / description の 2 フィールド × 不正値 4 種 = 8 回、拒否シナリオのターンを実行し、
  //    各回で warm 以外の Broker 操作・ツール公開・ファイル作成が無いことを確認する。
  // 2. detach → load して、拒否履歴が変わらずモデルに渡ることを確認（HISTORY_RELOADED）。
  // 3. repairInTurn で拒否 → 同一ターン内修正を行い、unicode-ok.txt が validText になることを確認（拒否は計 9 回）。
  // 4. もう一度 detach → load → 確認ターン。
  // 5. 2 つ目のセッション（secondarySessionId）で最初から正しいコマンドが実行できることを確認する。
  for (const session of config.sessions) {
    refused.clear();
    sessionId = session.sessionId;
    clientId = '';
    const connection = {
      baseUrl: proxyUrl,
      tenantId: config.tenantId,
      workspaceId: session.workspaceId,
      writerId: cli.bootId,
      leaseDurationMs: 60_000,
    };
    const profile = {
      managedSessionStore: connection,
      toolProfile: session.toolProfile,
      ...(session.fault === 'o2' ? { captureBytes: 1024 * 1024 } : {}),
    };
    clientId = (
      await json('/session', { sessionId, sessionScope: 'thread', ...profile })
    ).clientId;
    for (const field of ['command', 'description']) {
      for (const value of ['\ud800', '\udc00', '😀\ud800', '\udc00\ud800']) {
        scenario = { field, value };
        const before = controls.length;
        const publicationBefore = publications.length;
        await prompt();
        const newControls = controls.slice(before);
        assert(
          newControls.every((route) => route.endsWith('/runtimes:warm')),
          JSON.stringify(newControls),
        );
        assert.equal(
          publications.length,
          publicationBefore,
          JSON.stringify(publications),
        );
        await assert.rejects(
          access(path.join(session.directory, 'invalid.txt')),
        );
        await assert.rejects(
          access(path.join(session.directory, 'sibling.txt')),
        );
      }
    }
    scenario = undefined;
    await json('/session/' + sessionId + '/detach', {}, 204);
    clientId = (await json('/session/' + sessionId + '/load', profile))
      .clientId;
    await prompt();
    scenario = { field: 'command', value: '\ud800' };
    repairInTurn = true;
    await prompt();
    scenario = undefined;
    repairInTurn = false;
    assert.equal(
      await readFile(path.join(session.directory, 'unicode-ok.txt'), 'utf8'),
      validText,
    );
    await json('/session/' + sessionId + '/detach', {}, 204);
    clientId = (await json('/session/' + sessionId + '/load', profile))
      .clientId;
    await prompt();
    await json('/session/' + sessionId + '/detach', {}, 204);
    refused.clear();
    {
      sessionId = config.secondarySessionId;
      clientId = '';
      clientId = (
        await json('/session', {
          sessionId,
          sessionScope: 'thread',
          ...profile,
        })
      ).clientId;
      await assert.rejects(
        access(path.join(session.directory, 'unicode-secondary-ok.txt')),
      );
      corrected = true;
      await prompt();
      corrected = false;
      assert.equal(
        await readFile(
          path.join(session.directory, 'unicode-secondary-ok.txt'),
          'utf8',
        ),
        validText,
      );
      await json('/session/' + sessionId + '/detach', {}, 204);
    }
  }
  console.log(
    'HOSTED_SHELL_UNICODE_OK: ' +
      config.sessions.map((session) => session.fault).join(',') +
      ', 9 refusals per capture, durable reload, Unicode correction, second Session',
  );
} finally {
  await cli.close();
  await model.close();
  proxy.closeAllConnections();
  await new Promise<void>((resolve, reject) =>
    proxy.close((error) => (error ? reject(error) : resolve())),
  );
}
