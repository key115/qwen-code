/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// FG10a (issue #14165): the fault-injection driver for the workflow
// child_run kind's digest-integrity gate. Each case boots its own packaged
// Harness on the fixture's pinned port (the in-JVM Spring names it in
// harness.base-url), drives the parent Session's `workflow` tool call
// through a scripted model, and leaves the JDBC ground truth to the IT's
// probe. FG10a tampers the pinned launch envelope between the record commit
// and the relay's read — the relay is held to a 3600 s scan delay for the
// letter, so the probe's tamper and its single relay scan are one
// deterministic sequence.
//
// 日本語
// FG10a（issue #14165）: workflow の child_run 種別における「ダイジェスト整合性」ゲートの障害注入ドライバー。
// 各ケースは、fixture が固定したポート（JVM 内の Spring が harness.base-url で指定する）でパッケージ済み Harness を
// 個別に起動し、スクリプト化したモデルで親 Session の `workflow` ツール呼び出しを駆動し、JDBC（DB）上の真の状態の
// 検証は IT のプローブに任せる。FG10a は、レコードのコミットからリレーが読むまでの間に、固定（pin）された起動
// エンベロープ（launch envelope）を改ざんする — このレターではリレーのスキャン間隔を 3600 秒に止めているので、
// プローブによる改ざんとその後のリレースキャン 1 回が、1 つの決定的な手順になる。
//
// 【補足】このファイルの役割: managed-agent-server の HostedWorkflowFaultGatesIT.java が
// `node --import tsx integration-tests/helpers/hosted-workflow-fault-driver.ts <driver.json>` で起動する。
// ケース: tampered-script-refused（スクリプトの番兵を 1 バイト反転）、same-length-substitution-refused（同じ長さの別スクリプトに
// 差し替え）、substitute-script-baseline（差し替え用スクリプトを正当に起動すると完走する対照実験）、
// fractional-args-admitted（小数・非正規化数の引数が正確に子へ届く）。
// 検証したいこと: 改ざんされた起動は子のターン内でダイジェスト不一致として拒否され（モデル呼び出し 0 回、
// settled にならない）、正当な起動は完了すること。成功時は FG10_DIGEST_GATE_OK と resultFile を出力する。

import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createServer } from 'node:http';
import { fakeToolCall, startFakeOpenAIServer } from '../fake-openai-server.js';
import { HostedHarnessProcess, waitUntil } from './hosted-harness-process.js';
import { relayUpstream } from './hosted-relay-headers.js';

const configPath = process.argv[2];
assert(configPath, 'usage: hosted-workflow-fault-driver.ts <driver.json>');
const config = JSON.parse(await readFile(configPath, 'utf8')) as {
  letter: 'fg10a';
  tenantId: string;
  storeUrl: string;
  brokerUrl: string;
  statusGateUrl: string;
  storeProxyPort: number;
  harnessPort: number;
  cases: Array<{
    name: string;
    sessionId: string;
    workspaceId: string;
    directory: string;
  }>;
  resultFile: string;
};

// The canned scripts. Every one is plain ASCII so the probe's in-place
// byte rewrite never meets a JSON escape. The flip case corrupts the
// refusal script's sentinel; the substitution case swaps in
// SUBSTITUTE_SCRIPT — a syntactically valid, byte-length-equal script the
// substitute-script-baseline case proves runs to completion, so the
// substitution's refusal is attributable to the digest alone, never to a
// parse error. The positive case echoes its args so the ECMAScript
// rendering of fractional values is asserted end to end.
//
// 日本語
// 定型スクリプト群。すべて純粋な ASCII なので、プローブによるその場でのバイト書き換えが JSON エスケープに
// 出会うことはない。flip ケースは拒否用スクリプトの番兵（sentinel）を壊す。substitution ケースは SUBSTITUTE_SCRIPT
// に差し替える — これは構文的に正しくバイト長も等しいスクリプトで、substitute-script-baseline ケースが完走することを
// 証明しているので、差し替えの拒否はダイジェストだけに起因し、構文エラーのせいではないと言える。
// 肯定ケースは引数をそのまま返す（echo）ので、小数値の ECMAScript 表現がエンドツーエンドで検証される。
// 【補足】各スクリプトは workflow ツールが実行する JavaScript（meta のエクスポート＋本体の return）。
const REFUSAL_SCRIPT = [
  'export const meta = { name: "fg10tamper", description: "fg10a" };',
  'return "FG10_SHOULD_NEVER_RUN";',
].join('\n');
const SUBSTITUTE_SCRIPT = [
  'export const meta = { name: "fg10substX", description: "fg10a" };',
  'return "FG10_SUBSTITUTED_OKAY";',
].join('\n');
assert.equal(
  Buffer.byteLength(SUBSTITUTE_SCRIPT, 'utf8'),
  Buffer.byteLength(REFUSAL_SCRIPT, 'utf8'),
  'the substitution is byte-length preserving: only the digest can catch it',
);
const POSITIVE_SCRIPT = [
  'export const meta = { name: "fg10probe", description: "fg10a" };',
  'return "FG10_ARGS_ECHO " + JSON.stringify(args);',
].join('\n');
// The fractional and subnormal values that wedged the child's first Turn
// before #13858 canonicalised the digest substrate.
// （#13858 でダイジェストの基盤を正規化する前に、子の最初のターンを停止（wedge）させていた小数値と非正規化数。）
// 【補足】5e-324 は倍精度浮動小数点の最小の非正規化数（Number.MIN_VALUE）。表記揺れ（4.9E-324 など）が起きやすい。
const POSITIVE_ARGS = { temperature: 0.1, tiny: 5e-324, label: 'fg10' };

// 【補足】ケース名から workflow ツールに渡す引数（script と任意の args）を決める。
function scriptFor(name: string): { script: string; args?: unknown } {
  switch (name) {
    case 'tampered-script-refused':
    case 'same-length-substitution-refused':
      return { script: REFUSAL_SCRIPT };
    case 'substitute-script-baseline':
      return { script: SUBSTITUTE_SCRIPT };
    case 'fractional-args-admitted':
      return { script: POSITIVE_SCRIPT, args: POSITIVE_ARGS };
    default:
      throw new Error(`unknown case ${name}`);
  }
}

const sha256 = (text: string) =>
  createHash('sha256').update(text, 'utf8').digest('hex');

// 【補足】step() は経過時間付きの進捗ログ（FG10_STEP ...）を出す。失敗時にどこで止まったか追うため。
let current = config.cases[0];
let caseStart = Date.now();
function step(text: string) {
  console.log(
    `FG10_STEP ${current.name} ${text} @+${Date.now() - caseStart}ms`,
  );
}

// --- The scripted model -------------------------------------------------
// The parent's first request carries the launch text and gets the workflow
// tool call; its follow-up (the tool result rides the history) gets canned
// content. A child-side request never carries the launch text: it is an
// agent() dispatch, and FG10a's scripts never call agent() — the positive
// case returns its args inline and the refusal cases are refused before
// any spend — so the request log is the zero-spend witness.
//
// 日本語
// --- スクリプト化されたモデル ---
// 親の最初の要求は起動テキストを含み、workflow ツール呼び出しを受け取る。その続き（ツール結果が履歴に乗る）は
// 定型の内容を受け取る。子側の要求は起動テキストを決して含まない: それは agent() のディスパッチであり、FG10a の
// スクリプトは agent() を呼ばない — 肯定ケースは引数をその場で返し、拒否ケースは何も消費する前に拒否される — ので、
// 要求ログが「消費ゼロ」の証人になる。
let workflowCallSent = false;
let childModelCalls = 0;
let parentModelCalls = 0;
const model = await startFakeOpenAIServer(async ({ body }) => {
  const text = JSON.stringify(body['messages'] ?? []);
  if (!text.includes(`fg10 ${current.name} launch`)) {
    childModelCalls++;
    return { content: 'FG10_SUB_ANSWER' };
  }
  parentModelCalls++;
  if (!workflowCallSent) {
    workflowCallSent = true;
    return {
      toolCalls: [
        fakeToolCall('workflow', scriptFor(current.name), 'fg10-launch'),
      ],
    };
  }
  return { content: `FG10 ${current.name} done.` };
});

// --- The store-fronting proxy -------------------------------------------
// The server-side session-store.base-url points here, so the relay-created
// child Session's store traffic crosses this proxy; the parent Session's
// does too when the case creates it against the proxy. The commit log is
// the launch's store-side evidence.
//
// 日本語
// --- ストアの前段プロキシ ---
// サーバー側の session-store.base-url がここを指しているので、リレーが作った子 Session のストア通信はこのプロキシを
// 通る。ケースが親 Session をプロキシ宛てに作れば、親の通信も通る。コミットのログが起動のストア側の証拠になる。
// 【補足】このプロキシは config.storeProxyPort に固定ポートで待ち受け、コミット要求をログに出すだけで改変はしない。
let storeProxyFailure: unknown;
const storeProxy = createServer(async (req, res) => {
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks);
    const url = new URL(req.url!, config.storeUrl);
    let parsed: Record<string, unknown> | undefined;
    if (req.method === 'POST' && body.length > 0) {
      try {
        parsed = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
      } catch {
        parsed = undefined;
      }
    }
    if (req.method === 'POST' && /:commit(?:-v2)?$/.test(url.pathname)) {
      const sessionMatch = /\/sessions\/([^/]+)\//.exec(url.pathname);
      const session = sessionMatch?.[1]
        ? decodeURIComponent(sessionMatch[1])
        : '';
      console.log(
        `FG10_STORE_PROXY commit session=${session} op=${String(parsed?.['operation'] ?? '')}`,
      );
    }
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (['host', 'connection', 'content-length'].includes(key)) continue;
      if (typeof value === 'string') headers[key] = value;
    }
    const upstream = await fetch(url, {
      method: req.method,
      headers,
      ...(body.length ? { body } : {}),
      signal: AbortSignal.timeout(120_000),
    });
    const bytes = Buffer.from(await upstream.arrayBuffer());
    relayUpstream(res, upstream, bytes);
  } catch (cause) {
    storeProxyFailure = cause;
    console.log(`FG10_STORE_PROXY failed: ${cause}`);
    res.destroy();
  }
});
await new Promise<void>((resolve, reject) => {
  storeProxy.once('error', reject);
  storeProxy.listen(config.storeProxyPort, '127.0.0.1', resolve);
});
const storeProxyUrl = `http://127.0.0.1:${config.storeProxyPort}`;

function checkStoreProxy() {
  if (storeProxyFailure) throw storeProxyFailure;
}

// --- The probe client ----------------------------------------------------
// （--- プローブのクライアント ---）
// 【補足】Java 側（statusGateUrl の /fg10/{sessionId}/{phase}）を呼ぶ。phase は state（DB の child_run/operation/
// session/turn 行の取得）、tamper-envelope（エンベロープ改ざん）、relay-create（リレーのスキャンを 1 回駆動）、
// child-turn-output（子ターンの出力テキスト取得）。
async function probe<T>(
  sessionId: string,
  phase: string,
  body?: unknown,
): Promise<T> {
  const response = await fetch(
    new URL(`/fg10/${sessionId}/${phase}`, config.statusGateUrl),
    {
      method: 'POST',
      ...(body === undefined
        ? {}
        : {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          }),
      signal: AbortSignal.timeout(130_000),
    },
  );
  const text = await response.text();
  assert.equal(response.status, 200, text);
  return JSON.parse(text) as T;
}

type ProbeState = {
  childRuns: Array<Record<string, unknown>>;
  operations: Array<Record<string, unknown>>;
  sessions: Array<Record<string, unknown>>;
  turns: Array<Record<string, unknown>>;
};

// 【補足】状態から最初の child_run レコードを取り出す（`as ... | undefined` で必要なフィールドだけの型を与える）。
function childRunOf(state: ProbeState) {
  return state.childRuns[0] as
    | {
        kind?: string;
        run?: {
          state?: string;
          definition?: { definitionDigest?: string };
        };
        stopReason?: string | null;
        childSessionId?: string | null;
      }
    | undefined;
}

// --- Shared choreography --------------------------------------------------
// （--- 共通の手順 ---）
// 【補足】createSession: 指定したストア URL で親セッションを作る。submitPrompt: プロンプトを送る（202）。
// bootHarness: 固定ポートで Harness を起動する（Spring 側が harness.base-url でこのポートを参照するため）。
// diagnose: 失敗時に daemon ログと DB 状態の末尾を出力する。
async function createSession(
  cli: HostedHarnessProcess,
  storeBaseUrl: string,
): Promise<{ clientId: string }> {
  const created = await cli.request('/session', {
    method: 'POST',
    headers: { ...cli.headers(), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionId: current.sessionId,
      sessionScope: 'thread',
      toolProfile: 'hosted-workspace-shell/1',
      managedSessionStore: {
        baseUrl: storeBaseUrl,
        tenantId: config.tenantId,
        workspaceId: current.workspaceId,
        writerId: cli.bootId,
        leaseDurationMs: 60_000,
      },
    }),
  });
  const createdBody = await created.text();
  assert.equal(created.status, 200, createdBody);
  return { clientId: JSON.parse(createdBody)['clientId'] as string };
}

async function submitPrompt(
  cli: HostedHarnessProcess,
  clientId: string,
  text: string,
): Promise<void> {
  const prompt = [{ type: 'text', text }];
  const submitted = await cli.request(`/session/${current.sessionId}/prompt`, {
    method: 'POST',
    headers: { ...cli.headers(clientId), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      promptId: randomUUID(),
      prompt,
      payloadDigest: `sha256:${sha256(JSON.stringify(prompt))}`,
    }),
  });
  assert.equal(submitted.status, 202, await submitted.text());
}

async function bootHarness(): Promise<HostedHarnessProcess> {
  const cli = new HostedHarnessProcess();
  await cli.start(model.baseUrl, {
    port: config.harnessPort,
    extraArgs: [
      '--managed-runtime-broker-url',
      config.brokerUrl,
      '--managed-runtime-broker-token',
      'hosted-tools-broker-token',
    ],
  });
  return cli;
}

async function diagnose(cli: HostedHarnessProcess, header: string) {
  let daemonLog = '<unavailable>';
  try {
    daemonLog = readFileSync(
      path.join(cli.root, 'runtime/debug/daemon/daemon.log'),
      'utf8',
    );
  } catch {
    // best effort — the harness root may already be gone
    // （ベストエフォート — harness のルートは既に消えているかもしれない）
  }
  let finalState = '<unavailable>';
  try {
    finalState = JSON.stringify(await probe(current.sessionId, 'state'))?.slice(
      -3000,
    );
  } catch (stateError) {
    finalState = `<state probe failed: ${stateError}>`;
  }
  console.error(
    `FG10_DIAG ${current.name} ${header}\n` +
      `finalState=${finalState}\n` +
      `daemonLogTail=${daemonLog.slice(-3000)}\n` +
      `harness output:\n${cli.output}`,
  );
}

/** The mismatch refusal must name the two digests somewhere observable. （不一致による拒否は、観測可能な場所で 2 つのダイジェストに言及しなければならない。） */
// 【補足】daemon の出力またはデバッグログに拒否メッセージが含まれるかを調べる。
async function refusalNamed(cli: HostedHarnessProcess): Promise<boolean> {
  const needle = 'Workflow launch pin does not match its script';
  if (cli.output.includes(needle)) return true;
  try {
    return readFileSync(
      path.join(cli.root, 'runtime/debug/daemon/daemon.log'),
      'utf8',
    ).includes(needle);
  } catch {
    return false;
  }
}

// --- FG10a: digest integrity ----------------------------------------------
// The gate's assertions sit at the child Turn, not the record's terminal
// settlement: the digest refusal fires inside the Turn
// (hosted-workflow-turn.ts) and the Turn runs independently of the relay's
// later bind/deliver walk, which this fixture's driver-held parent cannot
// drive to completion on macOS (the relay's operations on the parent need a
// coordinator-owned attach — a Linux-only topology here). The probe drives
// exactly one relay scan after the tamper to fire the create; the bind and
// beyond never run, so the driver-held parent never conflicts.
//
// 日本語
// --- FG10a: ダイジェスト整合性 ---
// ゲートのアサーションは、レコードの終端確定ではなく子のターンに置く: ダイジェストによる拒否はターン内
// （hosted-workflow-turn.ts）で発生し、ターンはリレーの後続の bind/deliver 処理とは独立に動く。そしてこの fixture の
// ドライバーが保持する親は、macOS ではその処理を完了まで駆動できない（親に対するリレーの操作にはコーディネーター所有の
// アタッチが必要で、ここでは Linux 専用の構成になる）。プローブは改ざん後にリレースキャンをちょうど 1 回駆動して
// create を発火させる。bind 以降は実行されないので、ドライバーが保持する親と競合することはない。
// 【補足】手順: 1) Harness 起動・親セッション作成・起動プロンプト送信 → 2) child_run レコードのコミットを待つ →
// 3) 拒否ケースならエンベロープを改ざん → 4) relay-create を 1 回 → 5) 子ターンの終了を待ってケース別に検証。
async function runDigestCase() {
  const cli = await bootHarness();
  step('harness boot');
  try {
    // The parent rides the store proxy too: the relay-created child
    // inherits the server-side session-store.base-url (the proxy), and a
    // parent on the direct URL would make the child's load refuse with
    // hosted_session_store_mismatch.
    // （親もストアプロキシを経由させる: リレーが作る子はサーバー側の session-store.base-url（プロキシ）を継承するので、
    // 親が直接の URL だと、子のロードが hosted_session_store_mismatch で拒否されてしまう。）
    const { clientId } = await createSession(cli, storeProxyUrl);
    await submitPrompt(cli, clientId, `fg10 ${current.name} launch`);
    step('prompt admitted');
    // The record and its envelope are committed before the relay can read
    // them: the letter runs with the relay scan held at 3600 s, so the
    // tamper and the single driven scan below are the only walk the row
    // ever gets.
    // （レコードとエンベロープはリレーが読めるようになる前にコミットされる: このレターではリレースキャンを 3600 秒に
    // 止めているので、改ざんと下で駆動する 1 回のスキャンが、その行が受ける唯一の処理になる。）
    await waitUntil(async () => {
      checkStoreProxy();
      const state = await probe<ProbeState>(current.sessionId, 'state');
      const run = childRunOf(state);
      return (
        run?.kind === 'workflow' &&
        typeof run.run?.definition?.definitionDigest === 'string'
      );
    }, 120_000);
    step('child_run record committed');
    const refusal =
      current.name === 'tampered-script-refused' ||
      current.name === 'same-length-substitution-refused';
    let tamperProof: Record<string, unknown> | undefined;
    if (refusal) {
      tamperProof = await probe<Record<string, unknown>>(
        current.sessionId,
        'tamper-envelope',
        current.name === 'tampered-script-refused'
          ? { mode: 'flip' }
          : { mode: 'substitute', script: SUBSTITUTE_SCRIPT },
      );
      console.log(
        `FG10_TAMPERED ${String(tamperProof['resourceId'])} ` +
          `${String(tamperProof['shaBefore'])} -> ${String(tamperProof['shaAfter'])}`,
      );
      step('envelope tampered');
    }
    // Exactly one scan: create the child (reads the — possibly tampered —
    // envelope) and dispatch its first Turn. Never a second scan: bind()
    // would drive an operation on the driver-held parent.
    // （ちょうど 1 回のスキャン: 子を作り（改ざんされているかもしれない）エンベロープを読み、最初のターンを
    // ディスパッチする。2 回目のスキャンは決して行わない: bind() がドライバー保持の親に対する操作を駆動してしまうため。）
    await probe(current.sessionId, 'relay-create');
    step('relay create driven');
    // The child Turn runs to its own terminal state — refused on a digest
    // mismatch, completed on a clean launch.
    // （子のターンは自身の終端状態まで進む — ダイジェスト不一致なら拒否（FAILED）、正当な起動なら完了。）
    let childTurnStatus = '';
    await waitUntil(async () => {
      checkStoreProxy();
      const state = await probe<ProbeState>(current.sessionId, 'state');
      const child = state.sessions.find(
        (row) => row['parent_session_id'] === current.sessionId,
      );
      const turn = state.turns.find(
        (row) => row['session_id'] === child?.['session_id'],
      );
      childTurnStatus = String(turn?.['status'] ?? '');
      return ['COMPLETED', 'FAILED', 'CANCELLED'].includes(childTurnStatus);
    }, 120_000);
    step(`child turn ${childTurnStatus}`);
    const state = await probe<ProbeState>(current.sessionId, 'state');
    const run = childRunOf(state);
    const expectedSha = sha256(scriptFor(current.name).script);
    let turnOutput: string | null = null;
    if (current.name === 'fractional-args-admitted') {
      assert.equal(
        childTurnStatus,
        'COMPLETED',
        'the fractional-args launch must complete, never wedge',
      );
      assert.equal(
        cli.output.includes('invalid_hosted_prompt'),
        false,
        'the launch never wedged on invalid_hosted_prompt',
      );
      // Not just "did not wedge": the special values must reach the
      // execution end. The child Turn's final content echoes the args —
      // parse the echo out of the Result line and compare VALUES exactly.
      // The wire rendering varies by hop (the server-side store renders
      // the subnormal as 4.9E-324, the sandbox echoes 5e-324, and the
      // canonical substrate sorts the keys) but every hop's rendering
      // parses to the identical double — so the assertion is on the
      // parsed values, never the raw text. A relay that dropped or
      // normalised the args fails this comparison.
      // （「停止しなかった」だけでは不十分: 特殊な値が実行の終端まで届かなければならない。子ターンの最終内容は引数を
      // そのまま返すので、Result 行から echo を取り出して値を厳密に比較する。通信上の表現は経由する箇所で異なる
      // （サーバー側ストアは非正規化数を 4.9E-324 と表し、サンドボックスは 5e-324 と返し、正規化された基盤はキーを
      // ソートする）が、どの表現もパースすれば同一の double になる — よってアサーションは生のテキストではなく
      // パース後の値に対して行う。引数を落としたり正規化したりするリレーはこの比較で失敗する。）
      turnOutput = (
        await probe<{ text: string }>(current.sessionId, 'child-turn-output')
      ).text;
      const marker = 'FG10_ARGS_ECHO ';
      const resultLine = turnOutput
        .split('\n')
        .find((line) => line.includes(marker));
      assert.ok(resultLine, `the child Turn echoed its args: ${turnOutput}`);
      const echoed = JSON.parse(
        (JSON.parse(resultLine) as string).slice(marker.length),
      );
      assert.deepEqual(
        echoed,
        POSITIVE_ARGS,
        `the fractional args reached the child with exact values: ${turnOutput}`,
      );
    } else if (current.name === 'substitute-script-baseline') {
      assert.equal(
        childTurnStatus,
        'COMPLETED',
        'the substitute script launched honestly must complete',
      );
      turnOutput = (
        await probe<{ text: string }>(current.sessionId, 'child-turn-output')
      ).text;
      assert.ok(
        turnOutput.includes('FG10_SUBSTITUTED_OKAY'),
        `the substitute script really ran: ${turnOutput}`,
      );
    } else {
      assert.equal(
        childTurnStatus,
        'FAILED',
        'a tampered launch is refused by the child Turn',
      );
      assert.equal(childModelCalls, 0, 'the child spent no model call');
      assert.equal(
        await refusalNamed(cli),
        true,
        'the refusal names the digest mismatch',
      );
      // Honest, never a false success: the record never settles `settled`.
      // （正直であること、偽の成功は決してない: レコードが `settled` に確定することはない。）
      assert.notEqual(
        run?.run?.state,
        'settled',
        'a tampered launch never settles settled',
      );
    }
    return {
      case: current.name,
      parentModelCalls,
      childModelCalls,
      childTurnStatus,
      recordState: run?.run?.state ?? null,
      stopReason: run?.stopReason ?? null,
      scriptSha256: expectedSha,
      recordDigest: run?.run?.definition?.definitionDigest ?? null,
      refusalNamed: refusal ? await refusalNamed(cli) : null,
      invalidHostedPromptSeen: cli.output.includes('invalid_hosted_prompt'),
      turnOutput,
      tamperProof: tamperProof ?? null,
    };
  } catch (cause) {
    await diagnose(cli, `modelCalls=${parentModelCalls}+${childModelCalls}`);
    throw cause;
  } finally {
    await cli.close();
  }
}

// 【補足】メイン: ケースごとにモデル呼び出しカウンター等を初期化して runDigestCase() を実行し、結果を集めて書き出す。
try {
  const reports = [];
  for (current of config.cases) {
    caseStart = Date.now();
    workflowCallSent = false;
    parentModelCalls = 0;
    childModelCalls = 0;
    reports.push(await runDigestCase());
    console.log(`FG10_CASE_OK ${current.name}`);
  }
  checkStoreProxy();
  await writeFile(config.resultFile, JSON.stringify(reports));
  console.log('FG10_DIGEST_GATE_OK');
} catch (cause) {
  console.error('FG10 failed at', current?.name, cause);
  throw cause;
} finally {
  await model.close();
  storeProxy.closeAllConnections();
  await new Promise<void>((resolve) => storeProxy.close(() => resolve()));
}
