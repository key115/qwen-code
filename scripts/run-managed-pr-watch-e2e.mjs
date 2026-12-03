#!/usr/bin/env node
// PR-watch + bound-session (slice 1, private-only) hermetic E2E.
// Real CLI process (node dist/cli.js channel managed-github) + real Octokit
// against a local fake GitHub whose PR/CI state the test mutates, plus a
// recording fake control plane that mirrors the pr-watch wire shapes of
// managed-channel-client.ts and derives the idempotent input id with the REAL
// core prWatchInputId (cross-language parity witness). No real GitHub, no real
// ~/.qwen, no daemon. Run from the repo root after build+bundle:
//   node scripts/run-managed-pr-watch-e2e.mjs
//
// Coverage: G1 binding-driven observation + baseline; G3 ci_failure /
// head_change / merge_conflict detection with durable episode; G2 inject
// idempotency + SIGKILL crash-replay (same derived input id, replayed); G5
// private-only (never a public comment, never a channel_delivery); terminal
// merged/closed PR drives no transition and retires its binding. G4 dormant
// wake is the Harness/Java funnel, covered by ManagedPrWatchServiceTest and the
// Harness unit suites, not this adapter<->control-plane wire rig.
// 日本語
// PR 監視（PR-watch）+ セッション紐付け（bound-session）機能（スライス 1、プライベート限定）の、外部に依存しない（hermetic）E2E テスト。
// 実際の CLI プロセス（node dist/cli.js channel managed-github）と実際の Octokit（GitHub API クライアント）を、
// テスト側が PR/CI の状態を書き換えるローカルの偽 GitHub に向けて動かす。さらに、managed-channel-client.ts の
// pr-watch 通信形式（wire shape）を模倣し、冪等な入力 ID を本物の core の prWatchInputId で導出する「記録型の偽コントロールプレーン」を使う
// （言語をまたいだ ID 導出の一致を確認する証拠になる）。本物の GitHub、本物の ~/.qwen、デーモンは使わない。
// build と bundle の後にリポジトリルートから実行する:
//   node scripts/run-managed-pr-watch-e2e.mjs
//
// カバー範囲: G1 紐付け（binding）に基づく監視とベースライン記録。G3 ci_failure / head_change / merge_conflict の検出と
// 永続化されるエピソード番号。G2 注入（inject）の冪等性と、SIGKILL によるクラッシュ後の再送（同じ導出 ID で replayed になる）。
// G5 プライベート限定（公開コメントも channel_delivery も一切しない）。マージ済み/クローズ済みの PR は終端状態で、
// 遷移を起こさず紐付けを解除する。G4 休眠からの起床は Harness/Java 側の処理で、ManagedPrWatchServiceTest と
// Harness の単体テストが担当し、このアダプター⇔コントロールプレーン間の通信テストの対象外。
//
// 【補足】このファイルの役割: 上記 E2E の実行スクリプト。package.json の `npm run test:e2e:managed-pr-watch` から呼ばれ、
// CI の Hosted failover E2E ジョブにも組み込まれている（scripts/tests/hosted-process-ci.test.js が固定）。
// 構成要素:
//   - fakeGithub(): PR・チェック結果・コメント投稿を模倣する HTTP サーバー（呼び出し回数も記録）
//   - fakeControlPlane(): マネージドチャネルの内部 API（登録・切断・pr-watch の list/inject/retire・配信 claim）を模倣
//   - startCli(): 実 CLI を子プロセスで起動 / stateFile()・watchEntry(): CLI が永続化した監視状態ファイルを読む
//   - scenarioP1〜P4: 各シナリオ。check() で個々の確認を記録し、最後に失敗があれば終了コード 1。
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  rmSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prWatchInputId } from '../packages/core/dist/src/managed-runtime/managed-pr-watch-operations.js';

const repoRoot = join(fileURLToPath(import.meta.url), '..', '..');
const cli = join(repoRoot, 'dist', 'cli.js');
const TENANT = 't1';
const CHANNEL = 'gh-e2e';
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const cleanups = [];
const failures = [];
// 【補足】1 つの確認を記録する。失敗しても例外にせず failures に溜め、最後にまとめて報告する（ソフトアサーション）。
function check(label, condition, detail) {
  if (condition) {
    console.log(`  ok ${label}`);
  } else {
    failures.push(label);
    console.log(
      `  FAIL ${label}${detail ? ` — ${JSON.stringify(detail)}` : ''}`,
    );
  }
}
function listen(server, port = 0) {
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => resolve(server.address().port));
  });
}
// 【補足】注入リクエストの内容から、本物の core 実装（prWatchInputId）で冪等な入力 ID を導出する。
// 同じ PR・遷移・head・エピソードなら常に同じ ID になるため、クラッシュ後の再送をサーバー側で「同一入力」と識別できる。
function inputIdFor(body) {
  return prWatchInputId({
    tenantId: TENANT,
    channelInstanceId: CHANNEL,
    owner: body.owner,
    repo: body.repo,
    prNumber: body.prNumber,
    transition: body.transition,
    headSha: body.headSha,
    episode: body.episode,
  });
}

// The mutable PR the fake GitHub serves. The test flips headSha / mergeableState
// / checks between ticks to drive edge-triggered transitions.
// （訳）偽 GitHub が返す、書き換え可能な PR の状態。テストは監視の周期（tick）の合間に headSha / mergeableState /
// checks を切り替えて、変化時にだけ発火する（edge-triggered）遷移を起こす。
function prState(overrides = {}) {
  return {
    headSha: SHA_A,
    mergeable: true,
    mergeableState: 'clean',
    state: 'open',
    checks: [{ name: 'build', status: 'completed', conclusion: 'success' }],
    combinedState: 'success',
    combinedCount: 1,
    ...overrides,
  };
}

// 【補足】偽 GitHub API サーバー。/user（ボットのログイン名）、/notifications（空）、PR 取得、check-runs、
// combined status、コメント投稿だけを実装し、呼び出し回数や参照された ref を state に記録する。
// コメント投稿（posted）が 0 件であることが「プライベート限定」の確認に使われる。
async function fakeGithub(pr) {
  const state = {
    pr,
    posted: [],
    pullsGets: 0,
    ciReads: 0,
    ciRefs: [],
    statusRefs: [],
    port: 0,
  };
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      const send = (status, body, headers = {}) => {
        res.writeHead(status, {
          'content-type': 'application/json',
          ...headers,
        });
        res.end(JSON.stringify(body));
      };
      if (req.method === 'GET' && url.pathname === '/user') {
        return send(200, { login: 'bot-user' });
      }
      if (req.method === 'GET' && url.pathname === '/notifications') {
        // No @mention inbound: this rig isolates the PR-watch path.
        // （訳）@メンションの受信はなし。この試験装置は PR 監視の経路だけを切り出して検証する。
        return send(200, [], { 'x-poll-interval': '1' });
      }
      const pullMatch = url.pathname.match(/^\/repos\/Owner\/Repo\/pulls\/7$/);
      if (req.method === 'GET' && pullMatch) {
        state.pullsGets += 1;
        return send(200, {
          number: 7,
          state: state.pr.state,
          head: { sha: state.pr.headSha },
          mergeable: state.pr.mergeable,
          mergeable_state: state.pr.mergeableState,
        });
      }
      const checksMatch = url.pathname.match(
        /^\/repos\/Owner\/Repo\/commits\/([0-9a-f]+)\/check-runs$/,
      );
      if (req.method === 'GET' && checksMatch) {
        state.ciReads += 1;
        state.ciRefs.push(checksMatch[1]);
        return send(200, {
          total_count: state.pr.checks.length,
          check_runs: state.pr.checks,
        });
      }
      const statusMatch = url.pathname.match(
        /^\/repos\/Owner\/Repo\/commits\/([0-9a-f]+)\/status$/,
      );
      if (req.method === 'GET' && statusMatch) {
        state.statusRefs.push(statusMatch[1]);
        return send(200, {
          state: state.pr.combinedState,
          total_count: state.pr.combinedCount,
          statuses: [],
        });
      }
      if (
        req.method === 'POST' &&
        url.pathname === '/repos/Owner/Repo/issues/7/comments'
      ) {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        state.posted.push(body.body);
        return send(201, { id: 9000 + state.posted.length });
      }
      return send(404, { message: `unexpected ${req.method} ${url.pathname}` });
    });
  });
  const port = await listen(server);
  state.port = port;
  cleanups.push(
    () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  );
  return { baseUrl: `http://127.0.0.1:${port}`, state };
}

// 【補足】偽コントロールプレーン（マネージドチャネルの内部 API）。
//   - PUT <root>: チャネル登録 / POST disconnect: 切断
//   - pr-watch:list: 監視対象の紐付け一覧を返す / pr-watch:retire: 紐付け解除
//   - pr-watch:inject: PR イベントの注入。ID が受付済み（admitted）なら replayed: true を返す（冪等性の模倣）
//   - deliveries:claim: 配信キューの取得（常に空）
// opts.preadmitted で受付済み ID を事前登録、opts.injectDelayMs で応答を遅らせ（クラッシュ再現用）、opts.port で待受ポートを固定できる。
async function fakeControlPlane(opts = {}) {
  const state = {
    register: [],
    disconnects: 0,
    injects: [],
    injectSeen: 0,
    retires: [],
    admitted: new Set(opts.preadmitted ?? []),
    queue: [],
    deliveriesServed: 0,
    claims: 0,
    injectDelayMs: opts.injectDelayMs ?? 0,
    bindings: [
      {
        owner: 'Owner',
        repo: 'Repo',
        prNumber: 7,
        sessionId: 'session-1',
        events: ['ci_failure', 'merge_conflict', 'head_change'],
      },
    ],
  };
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      const send = (status, payload) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      const root = `/internal/managed-channels/v1/channels/${CHANNEL}`;
      if (req.method === 'PUT' && url.pathname === root) {
        state.register.push(body);
        return send(200, {});
      }
      if (req.method === 'POST' && url.pathname === `${root}/disconnect`) {
        state.disconnects += 1;
        return send(200, {});
      }
      if (req.method === 'POST' && url.pathname === `${root}/pr-watch:list`) {
        return send(200, { bindings: state.bindings });
      }
      if (req.method === 'POST' && url.pathname === `${root}/pr-watch:retire`) {
        const before = state.bindings.length;
        state.bindings = state.bindings.filter(
          (b) =>
            !(
              b.owner === body.owner &&
              b.repo === body.repo &&
              b.prNumber === body.prNumber
            ),
        );
        if (state.bindings.length === before) {
          return send(404, { error: { code: 'pr_watch_binding_not_found' } });
        }
        state.retires.push(body);
        return send(200, {});
      }
      if (req.method === 'POST' && url.pathname === `${root}/pr-watch:inject`) {
        state.injectSeen += 1;
        const answer = () => {
          const inputId = inputIdFor(body);
          const replayed = state.admitted.has(inputId);
          state.admitted.add(inputId);
          state.injects.push({ ...body, inputId, replayed });
          // Private-only: a pr_event input plans NO channel_delivery.
          // （訳）プライベート限定: pr_event 入力はチャネルへの配信（channel_delivery）を一切計画しない。
          return send(200, {
            inputId,
            turnId: `turn-${state.injects.length}`,
            sessionId: 'session-1',
            bindingId: `prb-${inputId.slice(4, 20)}`,
            replayed,
          });
        };
        if (state.injectDelayMs > 0) setTimeout(answer, state.injectDelayMs);
        else answer();
        return;
      }
      if (
        req.method === 'POST' &&
        url.pathname === `${root}/deliveries:claim`
      ) {
        // The queue is never written, so deliveriesServed alone is identically
        // 0; counting claims witnesses that the adapter actually polled the
        // delivery lane (the half of private-only that can otherwise not fail).
        // （訳）キューには何も書かれないので deliveriesServed だけでは常に 0 になる。claim の回数を数えることで、
        // アダプターが実際に配信レーンをポーリングしたことを確認する（そうしないと「プライベート限定」の検証の半分が失敗し得ない空テストになる）。
        state.claims += 1;
        const claimed = state.queue.splice(0);
        state.deliveriesServed += claimed.length;
        return send(200, { deliveries: claimed });
      }
      if (req.method === 'POST' && url.pathname === `${root}/inbound`) {
        return send(200, {
          inputId: 'chin-x',
          sessionId: 'session-1',
          replayed: false,
        });
      }
      return send(404, { error: { code: 'not_found' } });
    });
  });
  const port = await listen(server, opts.port ?? 0);
  cleanups.push(
    () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  );
  return { baseUrl: `http://127.0.0.1:${port}`, state, port, server };
}

// 【補足】使い捨ての作業ディレクトリと HOME（QWEN_HOME）を作る。本物の ~/.qwen を汚さないため。
function workspace() {
  const cwd = mkdtempSync(join(tmpdir(), 'mgh-prw-cwd-'));
  const home = mkdtempSync(join(tmpdir(), 'mgh-prw-home-'));
  mkdirSync(join(cwd, '.qwen'), { recursive: true });
  cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  return { cwd, home };
}
// 【補足】ワークスペースの .qwen/settings.json に、偽 GitHub を向いた github チャネル設定を書く（ポーリング間隔 1 秒）。
function writeSettings(ws, gh) {
  writeFileSync(
    join(ws.cwd, '.qwen', 'settings.json'),
    JSON.stringify(
      {
        channels: {
          [CHANNEL]: {
            type: 'github',
            token: 'ghp_e2e_token',
            baseUrl: gh.baseUrl,
            pollInterval: 1000,
            allowedUsers: ['alice'],
          },
        },
      },
      null,
      2,
    ),
  );
}
// 【補足】バンドル済み CLI を `channel managed-github` モードで起動する。終了時に残っていれば SIGKILL するよう cleanups に登録する。
function startCli(ws, controlPlaneUrl) {
  const child = spawn(
    process.execPath,
    [
      cli,
      'channel',
      'managed-github',
      CHANNEL,
      '--control-plane',
      controlPlaneUrl,
      '--tenant',
      TENANT,
      '--actor',
      'owner',
      '--workspace',
      'ws-1',
      '--cwd',
      ws.cwd,
    ],
    {
      cwd: ws.cwd,
      env: { ...process.env, QWEN_HOME: ws.home },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let stderr = '';
  child.stderr.on('data', (c) => (stderr += c.toString()));
  child.stdout.on('data', () => {});
  cleanups.push(() => {
    if (child.exitCode === null) child.kill('SIGKILL');
  });
  return { child, stderr: () => stderr };
}
async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`timeout waiting for ${label}`);
}
// 【補足】CLI が QWEN_HOME/channels/<scope>/github-*/ 配下に永続化した監視状態ファイル（台帳）のパスを探す。
function stateFile(ws) {
  const channelsDir = join(ws.home, 'channels');
  if (!existsSync(channelsDir)) return null;
  for (const scope of readdirSync(channelsDir)) {
    const base = join(channelsDir, scope);
    for (const entry of readdirSync(base)) {
      if (entry.startsWith('github-')) {
        const dir = join(base, entry);
        // The live ledger is identity-keyed (managed-state-<16 hex>.json, the
        // store's slice(0, 16) key). Match it exactly so the scan never hands
        // back a managed-state.json.stranded-<uuid> archive or an in-flight
        // <uuid>.tmp. Fall back to the pre-upgrade managed-state.json so the
        // rig also works against an older build.
        // （訳）現行の状態台帳（ledger）は ID をキーにしたファイル名（managed-state-<16 桁 16 進>.json、ストアの slice(0, 16) のキー）。
        // 完全一致で探すことで、managed-state.json.stranded-<uuid> のアーカイブや書き込み途中の <uuid>.tmp を誤って返さない。
        // 古いビルドでも動くよう、アップグレード前の managed-state.json にもフォールバックする。
        const keyed = readdirSync(dir).find((f) =>
          /^managed-state-[0-9a-f]{16}\.json$/.test(f),
        );
        if (keyed) return join(dir, keyed);
        const legacy = join(dir, 'managed-state.json');
        if (existsSync(legacy)) return legacy;
      }
    }
  }
  return null;
}
// 【補足】台帳から PR owner/repo#7 の監視エントリ（ベースラインの headSha、未送信の pending など）を取り出す。
function watchEntry(ws) {
  const file = stateFile(ws);
  if (!file) return undefined;
  const state = JSON.parse(readFileSync(file, 'utf8'));
  return state.watch?.prs?.['owner/repo#7'];
}

// 【補足】シナリオ P1: ベースライン記録 → CI 失敗で ci_failure を 1 回注入。
// エピソード番号 1、ID の一致、プライベート限定、CI 読み取り対象の head、さらに CI 結果が揺れても再発火しないこと、
// SIGTERM で切断（disconnect）が呼ばれることを確認する。
async function scenarioP1() {
  console.log(
    'Scenario P1: baseline → ci_failure, episode 1, private-only, id parity',
  );
  const gh = await fakeGithub(prState());
  const cp = await fakeControlPlane();
  const ws = workspace();
  writeSettings(ws, gh);
  const proc = startCli(ws, cp.baseUrl);
  // First observation establishes the baseline (no injection).
  // （訳）最初の観測はベースラインを記録するだけ（注入はしない）。
  await waitFor(
    () => watchEntry(ws)?.headSha === SHA_A && !watchEntry(ws)?.pending?.length,
    60_000,
    'baseline persisted',
  ).catch((e) => {
    console.log(proc.stderr());
    throw e;
  });
  check(
    'register platform=github accountId=bot-user',
    cp.state.register[0]?.platform === 'github' &&
      cp.state.register[0]?.accountId === 'bot-user',
    cp.state.register[0],
  );
  check(
    'baseline fired nothing',
    cp.state.injects.length === 0,
    cp.state.injects,
  );
  // Flip CI to failing on the same head.
  // （訳）同じ head のまま CI を失敗に切り替える。
  gh.state.pr.checks = [
    { name: 'build', status: 'completed', conclusion: 'failure' },
  ];
  await waitFor(
    () => cp.state.injects.length >= 1,
    60_000,
    'ci_failure inject',
  ).catch((e) => {
    console.log(proc.stderr());
    throw e;
  });
  const inj = cp.state.injects[0];
  check(
    'ci_failure transition on head A',
    inj.transition === 'ci_failure' && inj.headSha === SHA_A,
    inj,
  );
  check('episode starts at 1', inj.episode === 1, inj);
  check(
    'binding identity carried',
    inj.owner === 'Owner' && inj.repo === 'Repo' && inj.prNumber === 7,
    inj,
  );
  check(
    'evidence names the failed check',
    /CI failed/.test(inj.evidence) && /build/.test(inj.evidence),
    inj.evidence,
  );
  check(
    'text is the model-facing prompt',
    typeof inj.text === 'string' &&
      inj.text.includes('Owner/Repo#7') &&
      inj.text.includes('ci_failure') &&
      inj.text.includes(SHA_A) &&
      inj.evidence.length > 0 &&
      !inj.text.includes(inj.evidence),
    inj.text,
  );
  // Independent witness: the id the adapter's fields derive must equal the
  // expected identity for THIS known transition (not a re-derivation of the
  // same recorded body, which would be tautological).
  // （訳）独立した証拠: アダプターが送ったフィールドから導出される ID が、この既知の遷移に対して期待される ID と一致すること
  // （記録された本文から同じ計算をし直すだけでは、必ず一致する無意味な検証になってしまう）。
  const expectedId = prWatchInputId({
    tenantId: TENANT,
    channelInstanceId: CHANNEL,
    owner: 'Owner',
    repo: 'Repo',
    prNumber: 7,
    transition: 'ci_failure',
    headSha: SHA_A,
    episode: 1,
  });
  check(
    'input id equals the expected derived identity',
    inj.inputId === expectedId && /^prw-[0-9a-f]{64}:input$/.test(inj.inputId),
    { got: inj.inputId, expectedId },
  );
  check('first admission not replayed', inj.replayed === false, inj);
  check(
    'PRIVATE-ONLY: no public comment posted',
    gh.state.posted.length === 0,
    gh.state.posted,
  );
  check(
    'PRIVATE-ONLY: delivery lane ran and served nothing',
    cp.state.claims > 0 && cp.state.deliveriesServed === 0,
    { claims: cp.state.claims, deliveriesServed: cp.state.deliveriesServed },
  );
  // The CI read must target the head the adapter reports, not an arbitrary
  // ref: every recorded check-runs ref equals the injected head.
  // （訳）CI の読み取りは任意の ref ではなく、アダプターが報告した head に対して行われること。記録された check-runs の ref がすべて注入した head と一致する。
  check(
    'CI read for the reported head',
    gh.state.ciRefs.length > 0 && gh.state.ciRefs.every((r) => r === SHA_A),
    gh.state.ciRefs,
  );
  // The aggregate fallback: a head whose check runs all passed still reads the
  // legacy combined status, so a lane that only ever read check-runs is not
  // what this seed exercises.
  // （訳）集約フォールバック: check-runs がすべて成功した head でも、旧来の combined status（コミットステータスの集約）を読む。
  // check-runs しか読まない実装ではこの初期状態の検証を通らない。
  check(
    'legacy combined status read for the reported head',
    gh.state.statusRefs.length > 0 &&
      gh.state.statusRefs.every((r) => r === SHA_A),
    gh.state.statusRefs,
  );
  // The fired pin keeps ci_failure once-per-head: a flapping aggregate on the
  // same head must not re-fire, and the pin must also suppress the CI re-read.
  // （訳）発火済みの記録（pin）により ci_failure は head ごとに 1 回だけ。同じ head で集約結果が揺れても（flapping）再発火せず、
  // CI の再読み取りも抑制されること。
  const ciReadsAfterFire = gh.state.ciReads;
  const pullsGetsAfterFire = gh.state.pullsGets;
  gh.state.pr.checks = [
    { name: 'build', status: 'completed', conclusion: 'success' },
  ];
  await new Promise((r) => setTimeout(r, 2500));
  gh.state.pr.checks = [
    { name: 'build', status: 'completed', conclusion: 'failure' },
  ];
  await new Promise((r) => setTimeout(r, 2500));
  // Both "must not happen" checks below are equalities against a snapshot, so
  // they also hold over a window in which no tick ran at all. Prove the watch
  // actually observed the PR inside it.
  // （訳）下の 2 つの「起きてはいけない」確認はスナップショットとの等値比較なので、その間に監視周期が 1 度も回らなくても成立してしまう。
  // そこで、この期間中に実際に PR を観測していたことを先に証明する。
  check(
    'watch passes kept observing the PR through the flap window',
    gh.state.pullsGets > pullsGetsAfterFire,
    { pullsGetsAfterFire, now: gh.state.pullsGets },
  );
  check(
    'ci_failure once-per-head (flap does not re-fire)',
    cp.state.injects.length === 1,
    cp.state.injects,
  );
  check(
    'once-per-head pin suppresses the CI re-read on the same head',
    gh.state.ciReads === ciReadsAfterFire,
    { ciReadsAfterFire, now: gh.state.ciReads },
  );
  proc.child.kill('SIGTERM');
  await waitFor(() => proc.child.exitCode !== null, 30_000, 'cli exit');
  check(
    'disconnect on SIGTERM',
    cp.state.disconnects === 1,
    cp.state.disconnects,
  );
}

// 【補足】シナリオ P2: 1 回の周期で head 変更・CI 失敗・マージコンフリクトが同時に起きた場合、3 つの遷移がすべて検出され、
// エピソード番号が 1,2,3 と永続カウンターで増え、入力 ID もすべて異なることを確認する。
async function scenarioP2() {
  console.log(
    'Scenario P2: head_change + ci_failure + merge_conflict, episodes increment',
  );
  const gh = await fakeGithub(prState());
  const cp = await fakeControlPlane();
  const ws = workspace();
  writeSettings(ws, gh);
  const proc = startCli(ws, cp.baseUrl);
  await waitFor(
    () => watchEntry(ws)?.headSha === SHA_A && !watchEntry(ws)?.pending?.length,
    60_000,
    'baseline persisted',
  ).catch((e) => {
    console.log(proc.stderr());
    throw e;
  });
  // One tick: new head, failing CI on the new head, and a merge conflict.
  // （訳）1 回の周期で、新しい head・新 head での CI 失敗・マージコンフリクトを同時に起こす。
  gh.state.pr.headSha = SHA_B;
  gh.state.pr.mergeableState = 'dirty';
  gh.state.pr.mergeable = false;
  gh.state.pr.checks = [
    { name: 'build', status: 'completed', conclusion: 'failure' },
  ];
  await waitFor(
    () => cp.state.injects.length >= 3,
    60_000,
    'three transitions',
  ).catch((e) => {
    console.log(proc.stderr());
    throw e;
  });
  const byTransition = Object.fromEntries(
    cp.state.injects.map((i) => [i.transition, i]),
  );
  check(
    'all three transitions detected',
    ['head_change', 'ci_failure', 'merge_conflict'].every(
      (t) => byTransition[t],
    ),
    cp.state.injects.map((i) => i.transition),
  );
  check(
    'episodes are 1,2,3 (durable counter)',
    cp.state.injects
      .map((i) => i.episode)
      .sort()
      .join(',') === '1,2,3',
    cp.state.injects.map((i) => i.episode),
  );
  check(
    'head_change carries the new head',
    byTransition.head_change?.headSha === SHA_B,
    byTransition.head_change,
  );
  check(
    'head_change evidence names old→new',
    byTransition.head_change?.evidence.includes(SHA_A) &&
      byTransition.head_change?.evidence.includes(SHA_B),
    byTransition.head_change?.evidence,
  );
  check(
    'ci_failure re-arms on the new head',
    byTransition.ci_failure?.headSha === SHA_B,
    byTransition.ci_failure,
  );
  check(
    'merge_conflict evidence cites dirty',
    /dirty/.test(byTransition.merge_conflict?.evidence ?? ''),
    byTransition.merge_conflict?.evidence,
  );
  check(
    'each inject id is distinct (episode in identity)',
    new Set(cp.state.injects.map((i) => i.inputId)).size === 3,
    cp.state.injects.map((i) => i.inputId),
  );
  check(
    'PRIVATE-ONLY: no public comment',
    gh.state.posted.length === 0,
    gh.state.posted,
  );
  proc.child.kill('SIGTERM');
  await waitFor(() => proc.child.exitCode !== null, 30_000, 'cli exit');
}

// 【補足】シナリオ P3: クラッシュ復旧と冪等性。手順:
//   1. 注入の応答を 15 秒遅らせるコントロールプレーンを使い、CI 失敗を起こす。
//   2. 注入が送信中の時点で pending が永続化されていることを確認し、CLI を SIGKILL する。
//   3. ロックの期限切れを待ち、「その ID は受付済み」の状態にした新しいコントロールプレーンを同じポートで立てる。
//   4. CLI を再起動すると、同じイベント・同じ ID で再送し、サーバーが replayed（二重受付なし）と返し、pending が空になることを確認する。
async function scenarioP3() {
  console.log(
    'Scenario P3: SIGKILL between persist and inject answer → idempotent replay',
  );
  const gh = await fakeGithub(prState());
  const cp1 = await fakeControlPlane({ injectDelayMs: 15_000 });
  const ws = workspace();
  writeSettings(ws, gh);
  const proc1 = startCli(ws, cp1.baseUrl);
  await waitFor(
    () => watchEntry(ws)?.headSha === SHA_A && !watchEntry(ws)?.pending?.length,
    60_000,
    'baseline persisted',
  ).catch((e) => {
    console.log(proc1.stderr());
    throw e;
  });
  gh.state.pr.checks = [
    { name: 'build', status: 'completed', conclusion: 'failure' },
  ];
  // The inject is in flight (answer delayed past the kill); the pending entry
  // is already durable because observePr persists before any injection.
  // （訳）注入リクエストは送信中（応答は kill より後まで遅延させてある）。observePr は注入前に永続化するので、
  // pending エントリはすでにディスクに保存されている。
  await waitFor(
    () => cp1.state.injectSeen >= 1,
    60_000,
    'inject in flight',
  ).catch((e) => {
    console.log(proc1.stderr());
    throw e;
  });
  const entry = watchEntry(ws);
  const pending = entry?.pending?.[0];
  check(
    'pending persisted before inject answer',
    pending?.transition === 'ci_failure',
    entry?.pending,
  );
  if (!pending) {
    // Everything below reads the persisted occurrence; without it the probe
    // would throw a TypeError and lose the recorded failures on the way out.
    // （訳）以降はすべて永続化された発生記録を読む。それがないと TypeError で落ち、記録済みの失敗が報告されずに失われる。
    proc1.child.kill('SIGKILL');
    throw new Error(
      'P3 cannot continue: the pending entry was not persisted before the inject answer.',
    );
  }
  const replayId = inputIdFor(pending);
  check('pending carries a durable episode', pending.episode >= 1, pending);
  proc1.child.kill('SIGKILL');
  await waitFor(
    () => proc1.child.exitCode !== null || proc1.child.signalCode !== null,
    10_000,
    'kill',
  );
  // A SIGKILLed holder leaves its lock; proper-lockfile reaps it after the
  // stale window (default 10s). Wait it out (mgh-g2 hygiene).
  // （訳）SIGKILL されたプロセスはロックを残す。proper-lockfile は古いロック期間（既定 10 秒）が過ぎると回収するので、それを待つ（mgh-g2 の後始末）。
  await new Promise((r) => setTimeout(r, 12_000));

  // The replacement control plane already holds the admission (committed,
  // answer lost): the re-drive must derive the SAME id and replay. It must
  // listen on the SAME port as cp1: the ledger FILE is keyed on the destination
  // key (whose first component is the control-plane baseUrl), so a new port
  // would be a NEW registration opening a fresh ledger with no pending to
  // re-drive. Crash-recovery is the SAME destination, so close cp1 and reuse
  // its port (R7-3).
  // （訳）代わりのコントロールプレーンはすでに受付済み（コミット済みだが応答が失われた）状態にしてある。再送は同じ ID を導出し、
  // replay（再送扱い）にならなければならない。また cp1 と同じポートで待ち受ける必要がある: 台帳ファイルは宛先キー
  // （先頭要素がコントロールプレーンの baseUrl）でキー付けされるため、別ポートだと新規登録扱いになり、再送すべき pending のない新しい台帳が開かれてしまう。
  // クラッシュ復旧は「同じ宛先」なので、cp1 を閉じてそのポートを再利用する（R7-3）。
  await new Promise((resolve) => {
    cp1.server.close(resolve);
    cp1.server.closeAllConnections();
  });
  const cp2 = await fakeControlPlane({
    preadmitted: [replayId],
    port: cp1.port,
  });
  const proc2 = startCli(ws, cp2.baseUrl);
  await waitFor(
    () => cp2.state.injects.length >= 1,
    60_000,
    're-driven inject',
  ).catch((e) => {
    console.log(proc2.stderr());
    throw e;
  });
  const inj = cp2.state.injects[0];
  check(
    're-drive sent the identical event',
    inj.transition === pending.transition &&
      inj.headSha === pending.headSha &&
      inj.episode === pending.episode,
    { inj, pending },
  );
  check('re-drive derived the SAME input id', inj.inputId === replayId, {
    got: inj.inputId,
    want: replayId,
  });
  check(
    'control plane replayed (no second admission)',
    inj.replayed === true,
    inj,
  );
  check(
    'PRIVATE-ONLY across the crash: no public comment',
    gh.state.posted.length === 0,
    gh.state.posted,
  );
  // The pending drained and the fired key recorded after the replay.
  // （訳）再送の後、pending が空になり、発火済みキーが記録される。
  await waitFor(
    () => !watchEntry(ws)?.pending?.length,
    30_000,
    'pending drained',
  );
  check(
    'pending drained after replay',
    (watchEntry(ws)?.pending?.length ?? 0) === 0,
    watchEntry(ws)?.pending,
  );
  proc2.child.kill('SIGTERM');
  await waitFor(() => proc2.child.exitCode !== null, 30_000, 'cli exit');
}

// 【補足】シナリオ P4: PR がクローズ/マージされたら終端状態として注入を行わず、紐付けを解除（retire）し、ベースラインも削除されることを確認する。
async function scenarioP4() {
  console.log(
    'Scenario P4: merged/closed PR is terminal — no injection, binding retired',
  );
  const gh = await fakeGithub(prState());
  const cp = await fakeControlPlane();
  const ws = workspace();
  writeSettings(ws, gh);
  const proc = startCli(ws, cp.baseUrl);
  await waitFor(
    () => watchEntry(ws)?.headSha === SHA_A && !watchEntry(ws)?.pending?.length,
    60_000,
    'baseline persisted',
  ).catch((e) => {
    console.log(proc.stderr());
    throw e;
  });
  // Merge the PR and flip CI to failing: a check concluding after the merge
  // must not drive a CI-failure turn, and the binding must be retired so the
  // PR stops consuming an observation slot and can be rebound.
  // （訳）PR をマージ（クローズ）し CI を失敗に切り替える。マージ後に確定したチェックで CI 失敗ターンを起こしてはならず、
  // 紐付けを解除して、この PR が監視枠を消費し続けないように（また再度紐付けできるように）しなければならない。
  gh.state.pr.state = 'closed';
  gh.state.pr.checks = [
    { name: 'build', status: 'completed', conclusion: 'failure' },
  ];
  await waitFor(
    () => cp.state.retires.length >= 1,
    60_000,
    'terminal retire',
  ).catch((e) => {
    console.log(proc.stderr());
    throw e;
  });
  check(
    'terminal PR drove no injection',
    cp.state.injects.length === 0,
    cp.state.injects,
  );
  check(
    'terminal PR binding retired',
    cp.state.retires.length === 1 && cp.state.retires[0].prNumber === 7,
    cp.state.retires,
  );
  check(
    'PRIVATE-ONLY: no public comment',
    gh.state.posted.length === 0,
    gh.state.posted,
  );
  // The binding is gone, so the watch prunes the baseline and stops observing.
  // （訳）紐付けがなくなったので、監視はベースラインを削除して観測をやめる。
  await waitFor(
    () => watchEntry(ws) === undefined,
    30_000,
    'baseline pruned after retire',
  );
  check(
    'baseline pruned after retire',
    watchEntry(ws) === undefined,
    watchEntry(ws),
  );
  proc.child.kill('SIGTERM');
  await waitFor(() => proc.child.exitCode !== null, 30_000, 'cli exit');
}

try {
  await scenarioP1();
  await scenarioP2();
  await scenarioP3();
  await scenarioP4();
} catch (error) {
  // A scenario that throws (a precondition, a timeout) would otherwise leave
  // the recorded failures unread behind the stack trace.
  // （訳）例外を投げたシナリオ（前提条件違反やタイムアウト）があると、記録済みの失敗がスタックトレースに埋もれて読まれなくなるので、先に一覧を出す。
  console.log(
    `\nPR-WATCH E2E ABORTED with ${failures.length} recorded failure(s): ${failures.join('; ') || 'none'}`,
  );
  throw error;
} finally {
  // 【補足】登録の逆順で後片付け（子プロセス終了 → サーバー停止 → 一時ディレクトリ削除）。後片付けの失敗は無視する。
  for (const cleanup of cleanups.reverse())
    await Promise.resolve(cleanup()).catch(() => {});
}
if (failures.length > 0) {
  console.log(
    `\nPR-WATCH E2E FAILED: ${failures.length} check(s): ${failures.join('; ')}`,
  );
  process.exit(1);
}
console.log('\nPR-WATCH E2E PASSED: all checks green');
