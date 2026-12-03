#!/usr/bin/env node
// Hermetic E2E for the bound-delivery comment digest (startup backlog).
//
// Spins up a local mock GitHub (HTTP) and a mock model endpoint, boots an
// isolated `qwen serve` daemon (isolated QWEN_HOME), binds a session to a PR,
// lets the silent first-observation baseline form, stops the daemon, rewrites
// the persisted comment cursor + heartbeat to simulate a downtime gap, reboots,
// and counts the bound prompts in the session transcript. No real GitHub or
// model traffic.
//
// Groups / expectations:
//   g1 digest       gap -> ONE digest prompt, every rendered member key recorded
//   g2 individual   no gap -> five per-comment prompts, no digest lead
//   g4 none         first observation under a gap -> silent baseline, 0 prompts
//   g5 digest-full  full-size backlog -> newest members survive the body budget
//
// Usage (build the bundle first: npm run build && npm run bundle):
//   node scripts/run-github-bound-backlog-e2e.mjs \
//     --group g1 --cli "node dist/cli.js" --tag g1-run --expect digest
//
// --root overrides the scratch directory (default: <tmpdir>/bound-backlog-e2e).
// A relative --cli script path is resolved against the invocation directory.
//
// 日本語
// バインド済みセッションへのコメント配信における「ダイジェスト（まとめ）」機能（起動時のバックログ処理）を
// 外部に依存せず（hermetic に）検証する E2E。
//
// ローカルにモックの GitHub（HTTP）とモックのモデルエンドポイントを立ち上げ、隔離した `qwen serve`
// デーモン（専用の QWEN_HOME）を起動し、セッションを PR にバインドする。初回観測時の無通知の
// ベースライン（基準点）が作られるのを待ってデーモンを止め、永続化されたコメントカーソルと
// ハートビートを書き換えて停止期間（ダウンタイムの空白）を模擬し、再起動して、
// セッションのトランスクリプト（会話記録）に届いたバインド済みプロンプトの数を数える。
// 本物の GitHub やモデルへの通信は一切発生しない。
//
// グループと期待結果:
//   g1 digest       空白あり → ダイジェストプロンプトが 1 件、描画された全メンバーのキーが記録される
//   g2 individual   空白なし → コメントごとのプロンプトが 5 件、ダイジェストの冒頭文は無い
//   g4 none         空白中の初回観測 → 無通知でベースラインを作るだけで、プロンプトは 0 件
//   g5 digest-full  上限いっぱいのバックログ → 本文の予算内に最新のメンバーが残る
//
// 使い方（先にバンドルをビルドすること: npm run build && npm run bundle）:
//   node scripts/run-github-bound-backlog-e2e.mjs \
//     --group g1 --cli "node dist/cli.js" --tag g1-run --expect digest
//
// --root で作業用ディレクトリを変更できる（既定: <tmpdir>/bound-backlog-e2e）。
// --cli に相対パスのスクリプトを渡した場合は、実行したディレクトリを基準に解決される。
//
// 【補足】検証対象の本体は packages/channels/github/src/GithubAdapter.ts（PR のコメントをポーリングし、
// PR にバインドされたセッションへプロンプトとして配信する）と packages/channels/base/src/PollingChannelBase.ts
// （ポーリングのカーソル永続化）。「デーモンが止まっていた間に溜まったコメントを、再起動時に 1 件ずつ
// 大量に流すのではなく 1 つのダイジェストにまとめる」挙動を、状態ファイルを直接書き換えて再現している。
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

const args = process.argv.slice(2);
// 【補足】`--name value` 形式の簡易引数パーサー。指定が無ければ fallback を返す。
function arg(name, fallback) {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : args[i + 1];
}
const group = arg('group', 'g1');
const cli = arg('cli', 'qwen');
const tag = arg('tag', `${group}-run`);
const expectMode = arg('expect', 'digest');
// An unrecognized --expect must fail loudly, not fall through the assertion
// chain and report PASS having verified nothing.
// （未知の --expect は大きな声で失敗させる。そうしないと検証の分岐を素通りし、何も検証せずに PASS と報告してしまう。）
const EXPECT_MODES = ['digest', 'individual', 'none', 'digest-full'];
if (!EXPECT_MODES.includes(expectMode)) {
  console.error(
    `[fixture] FAIL: unknown --expect ${expectMode} (want ${EXPECT_MODES.join('|')})`,
  );
  process.exit(2);
}
// An unrecognized --group must fail loudly too: it seeds no comments, so an
// unknown group would otherwise report PASS on the none arm having verified
// nothing.
//
// 日本語
// 未知の --group も同様に大きな声で失敗させる。未知のグループはコメントを 1 件も用意しないため、
// そのままだと none の分岐で何も検証せずに PASS と報告してしまう。
const GROUPS = ['g1', 'g2', 'g4', 'g5'];
if (!GROUPS.includes(group)) {
  console.error(
    `[fixture] FAIL: unknown --group ${group} (want ${GROUPS.join('|')})`,
  );
  process.exit(2);
}
// 【補足】グループ番号からポート番号をずらして決める（g1 → モック 8800 / デーモン 4209 など）。
// 複数グループを並行実行してもポートが衝突しないようにするため。
const g = Number(group.slice(1));
const MOCK_PORT = 8790 + 10 * g;
const DAEMON_PORT = 4199 + 10 * g;
const MOCK = `http://127.0.0.1:${MOCK_PORT}`;
const API = `http://127.0.0.1:${DAEMON_PORT}`;
const AUTH = { Authorization: 'Bearer fixture-serve-token' };

const ROOT = arg('root', path.join(os.tmpdir(), 'bound-backlog-e2e'));
// The tag reaches a recursive rmSync: reject anything that could climb out of
// ROOT (path traversal) before any deletion.
//
// 日本語
// tag は再帰削除（rmSync）に渡るので、削除の前に ROOT の外へ抜け出せる値（パストラバーサル）を拒否する。
// 【補足】文字種の制限に加え、解決後のパスが ROOT 配下に収まっているかも二重に確認している。
if (!/^[A-Za-z0-9._-]+$/.test(tag) || tag === '.' || tag === '..') {
  console.error(`[fixture] FAIL: invalid --tag ${tag}`);
  process.exit(2);
}
const rootResolved = path.resolve(ROOT);
const tagDir = path.resolve(rootResolved, tag);
if (!tagDir.startsWith(rootResolved + path.sep)) {
  console.error(`[fixture] FAIL: --tag ${tag} escapes --root`);
  process.exit(2);
}
const home = path.join(tagDir, 'home');
const ws = path.join(tagDir, 'ws');
fs.rmSync(tagDir, { recursive: true, force: true });
fs.mkdirSync(path.join(ws, '.qwen'), { recursive: true });
fs.mkdirSync(home, { recursive: true });

// 【補足】ワークスペースの .qwen/settings.json に GitHub チャネル設定を書き込む。
// baseUrl をモック GitHub に向け、owner/repo だけを許可し、deliverToBoundSessions で
// 「PR にバインドされたセッションへコメントを配信する」機能を有効にする。ポーリング間隔は 1 秒。
const CHANNEL = 'backlog-test';
const channel = {
  type: 'github',
  token: 'fixture-token',
  baseUrl: MOCK,
  groupPolicy: 'allowlist',
  groups: { 'owner/repo': {} },
  deliverToBoundSessions: true,
  prWatchEvents: [],
  pollInterval: 1000,
};
fs.writeFileSync(
  path.join(ws, '.qwen', 'settings.json'),
  JSON.stringify(
    { serve: { channels: [CHANNEL] }, channels: { [CHANNEL]: channel } },
    null,
    2,
  ),
);

// 【補足】デーモンがチャネル状態ファイルを保存する場所を、本体と同じ規則で計算する。
//   - scope: ワークスペースの実パスのベース名（安全な文字に置換・32 文字まで）+ 実パスの SHA-256 先頭 12 桁
//   - nameHash: チャネル名の SHA-256 先頭 16 桁
// 結果として <QWEN_HOME>/channels/<scope>/<チャネル名>-<nameHash>-{github-pr-watch,poll-cursor}.json になる。
// 本体側の命名規則が変わるとこのテストはベースライン待ちでタイムアウトする。
const nameHash = crypto
  .createHash('sha256')
  .update(CHANNEL)
  .digest('hex')
  .slice(0, 16);
const wsReal = fs.realpathSync(ws);
const scope =
  path
    .basename(wsReal)
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .slice(0, 32) +
  '-' +
  crypto.createHash('sha256').update(wsReal).digest('hex').slice(0, 12);
const stateDir = path.join(home, 'channels', scope);
fs.mkdirSync(stateDir, { recursive: true });
const watchPath = path.join(
  stateDir,
  `${CHANNEL}-${nameHash}-github-pr-watch.json`,
);
const cursorPath = path.join(
  stateDir,
  `${CHANNEL}-${nameHash}-poll-cursor.json`,
);

const NOW = Date.now();
const iso = (ms) => new Date(ms).toISOString();
const HOUR = 3600 * 1000;

// ---- mock GitHub + mock model ----
// （---- モック GitHub とモックモデル ----）
// 【補足】グループごとに PR #42 のコメントを用意する:
//   - g1/g2: 1 時間前から 8 分おきの 5 件（停止期間中に溜まったコメント）
//   - g4: 30 分前の 3 件（初回観測時に既にあるコメント → 通知されないはず）
//   - g5: 1 分おきの 20 件で、各本文は抜粋上限を超える長さ
const comments = [];
if (group === 'g1' || group === 'g2') {
  for (let i = 1; i <= 5; i++) {
    comments.push({
      id: 100 + i,
      node_id: `IC_fixture_${i}`,
      body: `gap-comment-${i} body text`,
      created_at: iso(NOW - HOUR + i * 8 * 60 * 1000),
      updated_at: iso(NOW - HOUR + i * 8 * 60 * 1000),
      user: { login: 'fixture-bot' },
    });
  }
} else if (group === 'g4') {
  for (let i = 1; i <= 3; i++) {
    comments.push({
      id: 200 + i,
      node_id: `IC_old_${i}`,
      body: `old-comment-${i}`,
      created_at: iso(NOW - 30 * 60 * 1000),
      updated_at: iso(NOW - 30 * 60 * 1000),
      user: { login: 'fixture-bot' },
    });
  }
} else if (group === 'g5') {
  // Full-size backlog: 20 members at the 400-code-point excerpt cap. The
  // digest must keep the NEWEST members within the 6000-point body budget.
  //
  // 日本語
  // 上限いっぱいのバックログ: 抜粋上限 400 コードポイントに達する本文を持つ 20 件。
  // ダイジェストは本文の予算 6000 ポイントの中に「最新の」メンバーを残さなければならない。
  for (let i = 0; i < 20; i++) {
    comments.push({
      id: 300 + i,
      node_id: `IC_full_${i}`,
      body: `marker-${i} ${'x'.repeat(412)}`,
      created_at: iso(NOW - HOUR + (i + 1) * 60 * 1000),
      updated_at: iso(NOW - HOUR + (i + 1) * 60 * 1000),
      user: { login: 'fixture-bot' },
    });
  }
}

// 【補足】1 つの HTTP サーバーで GitHub API とモデル API の両方を模擬する。
//   - /v1/chat/completions: OpenAI 互換。常に「ok」と答える（stream: true なら SSE 形式で返す）
//   - /user, /notifications, PR #42 のコメント・PR 本体: 固定の JSON を返す
//   - それ以外: 空オブジェクト
// レスポンスには GitHub のレート制限ヘッダーを付け、アダプターのレート制限処理が誤作動しないようにする。
const mock = http.createServer((req, res) => {
  const url = new URL(req.url, MOCK);
  const send = (code, obj) => {
    res.writeHead(code, {
      'content-type': 'application/json',
      'x-ratelimit-limit': '5000',
      'x-ratelimit-remaining': '4999',
      'x-ratelimit-used': '1',
      'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600),
      'x-ratelimit-resource': 'core',
    });
    res.end(JSON.stringify(obj));
  };
  if (url.pathname === '/v1/chat/completions') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const stream = /"stream"\s*:\s*true/.test(body);
      if (!stream) {
        return send(200, {
          id: 'chatcmpl-fixture',
          object: 'chat.completion',
          created: 0,
          model: 'fixture-model',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'ok' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        });
      }
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
      });
      const chunk = (delta, finish) =>
        `data: ${JSON.stringify({
          id: 'chatcmpl-fixture',
          object: 'chat.completion.chunk',
          created: 0,
          model: 'fixture-model',
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`;
      res.write(chunk({ role: 'assistant', content: 'ok' }, null));
      res.write(chunk({}, 'stop'));
      res.write('data: [DONE]\n\n');
      res.end();
    });
    return;
  }
  if (url.pathname === '/user')
    return send(200, { id: 1, login: 'fixture-bot' });
  if (url.pathname === '/notifications') return send(200, []);
  if (url.pathname === '/repos/owner/repo/issues/42/comments')
    return send(200, comments);
  if (url.pathname === '/repos/owner/repo/pulls/42/comments')
    return send(200, []);
  if (url.pathname === '/repos/owner/repo/pulls/42') {
    return send(200, {
      number: 42,
      state: 'open',
      title: 'Fixture PR',
      merged: false,
      mergeable: true,
      mergeable_state: 'clean',
      head: { sha: 'a'.repeat(40) },
      updated_at: iso(NOW),
      user: { login: 'fixture-author' },
    });
  }
  return send(200, {});
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 【補足】デーモン用の環境変数。QWEN_HOME を隔離し、モデルの接続先をモックに向ける。
// プロキシ設定や serve モードに影響する変数は削除し、外部ネットワークや実行環境の影響を排除する。
const env = {
  ...process.env,
  QWEN_HOME: home,
  OPENAI_API_KEY: 'fixture-key',
  OPENAI_BASE_URL: `${MOCK}/v1`,
  OPENAI_MODEL: 'fixture-model',
};
for (const key of [
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'QWEN_CODE_SERVE',
  'QWEN_SERVE_MCP_BUDGET_MODE',
  'QWEN_RUNTIME_DIR',
])
  delete env[key];

// 【補足】`<cli> serve --port <固定ポート> --token ...` でデーモンを起動する。出力はログファイルへ。
// detached: true で独自のプロセスグループにし、stopDaemon() でグループごと止められるようにする。
function startDaemon(logName) {
  const logPath = path.join(tagDir, logName);
  const logFd = fs.openSync(logPath, 'w');
  const [binRaw, ...rest] = cli.split(' ');
  // A relative CLI script path must resolve against the INVOCATION directory,
  // not the scratch workspace the daemon runs in (cwd stays ws: the fixture
  // derives its state scope from realpathSync(ws)).
  //
  // 日本語
  // 相対パスの CLI スクリプトは、デーモンが動く作業用ワークスペースではなく「実行したディレクトリ」を
  // 基準に解決しなければならない（cwd は ws のまま。フィクスチャは realpathSync(ws) から状態の
  // scope を導出しているため）。
  const invocationDir = process.cwd();
  // A relative executable (contains a path separator) resolves against the
  // invocation directory too; a bare command name stays a PATH lookup.
  //
  // 日本語
  // 相対パスの実行ファイル（パス区切りを含むもの）も実行したディレクトリ基準で解決する。
  // コマンド名だけ（例: qwen）の場合は PATH から探す動作のままにする。
  const bin =
    binRaw.includes('/') && !path.isAbsolute(binRaw)
      ? path.resolve(invocationDir, binRaw)
      : binRaw;
  const resolvedArgs = rest.map((a) =>
    !a.startsWith('-') && !path.isAbsolute(a) && /\.(js|mjs|cjs)$/.test(a)
      ? path.resolve(invocationDir, a)
      : a,
  );
  const daemon = spawn(
    bin,
    [
      ...resolvedArgs,
      'serve',
      '--port',
      String(DAEMON_PORT),
      '--token',
      'fixture-serve-token',
    ],
    { cwd: ws, env, detached: true, stdio: ['ignore', logFd, logFd] },
  );
  console.log(`[fixture] daemon pid ${daemon.pid} (${cli}), log ${logPath}`);
  return { daemon, logPath };
}
// 【補足】/health が 200 を返すまで 0.5 秒間隔で最大 120 回（60 秒）ポーリングする。
async function waitDaemon() {
  for (let i = 0; i < 120; i++) {
    try {
      const res = await fetch(`${API}/health`, { headers: AUTH });
      if (res.ok) return;
    } catch {
      // daemon not up yet; retry
      // （デーモンがまだ起動していないので再試行する）
    }
    await sleep(500);
  }
  throw new Error('daemon did not come up in 60s');
}
async function stopDaemon(daemon) {
  // A child that already exited fired 'exit' before we subscribe (EventEmitter
  // does not replay), so awaiting a fresh listener would hang forever.
  //
  // 日本語
  // 既に終了した子プロセスは、購読する前に 'exit' を発火し終えている（EventEmitter は過去のイベントを
  // 再送しない）ので、新しくリスナーを付けて待つと永遠に終わらなくなる。
  // 【補足】そのため先に終了状態を確認する。以降は SIGTERM をプロセスグループに送り、15 秒以内に
  // 終わらなければ SIGKILL で強制終了する。最後の 0.5 秒待ちは状態ファイルの書き込み完了を待つため【推測】。
  if (daemon.exitCode !== null || daemon.signalCode !== null) return;
  const exited = new Promise((r) => {
    daemon.once('exit', r);
    daemon.once('error', r);
  });
  try {
    process.kill(-daemon.pid, 'SIGTERM');
  } catch {
    // already exited （既に終了している）
  }
  const timer = setTimeout(() => {
    try {
      process.kill(-daemon.pid, 'SIGKILL');
    } catch {
      // already exited （既に終了している）
    }
  }, 15000);
  await exited;
  clearTimeout(timer);
  await sleep(500);
}

// 【補足】<QWEN_HOME>/projects/<プロジェクト>/chats（セッションのトランスクリプト *.jsonl の保存先）を探す。
function findChatsDir() {
  const projects = path.join(home, 'projects');
  if (!fs.existsSync(projects)) return undefined;
  for (const entry of fs.readdirSync(projects)) {
    const chats = path.join(projects, entry, 'chats');
    if (fs.existsSync(chats)) return chats;
  }
  return undefined;
}
// 【補足】JSON 値を再帰的にたどり、含まれる文字列をすべて out に集める（レコードの構造に依存せず
// プロンプト本文を見つけるため）。
function collectStrings(value, out) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach((v) => collectStrings(v, out));
  else if (value && typeof value === 'object')
    Object.values(value).forEach((v) => collectStrings(v, out));
}
// 【補足】GitHub アダプターがバインド済みセッションに配信するプロンプトの先頭に付ける見出し
// （英語版と中国語版）。これを含むメッセージを「配信されたプロンプト」と判定する。
const MARKERS = [
  '[GitHub event for a PR this session follows]',
  '[本会话跟进的 PR 的 GitHub 事件]',
];
function boundPrompts(chatsDir) {
  // One entry per DELIVERY, keyed by the promptId that the queue record and the
  // transcript message of one delivery share. Deduping by prompt TEXT would
  // collapse a byte-identical duplicate delivery into the first and hide it;
  // the promptId still collapses the two records of one delivery but keeps
  // separate deliveries distinct, so a duplicate delivery is countable.
  //
  // 日本語
  // 「配信」1 回につき 1 エントリとし、1 回の配信のキューレコードとトランスクリプトのメッセージが
  // 共有する promptId をキーにする。プロンプトの「テキスト」で重複排除すると、バイト単位で同一の
  // 重複配信が最初のものにまとめられて隠れてしまう。promptId なら 1 回の配信の 2 レコードは 1 つに
  // まとまるが、別々の配信は区別されるので、重複配信を数えられる。
  // 【補足】手順: (1) *.jsonl（.ledger.jsonl は除く）を読み、(2) マーカーを含む行を JSON として解析し、
  // (3) 中の文字列のうちマーカーを含む最も長いものをプロンプト本文とみなし、
  // (4) promptId（無ければ本文）をキーに最初の 1 件だけを Map に残す。
  const byDelivery = new Map();
  if (!chatsDir || !fs.existsSync(chatsDir)) return [];
  for (const file of fs.readdirSync(chatsDir)) {
    if (!file.endsWith('.jsonl') || file.endsWith('.ledger.jsonl')) continue;
    const text = fs.readFileSync(path.join(chatsDir, file), 'utf8');
    if (!MARKERS.some((m) => text.includes(m))) continue;
    for (const line of text.split('\n')) {
      if (!MARKERS.some((m) => line.includes(m))) continue;
      try {
        const record = JSON.parse(line);
        const strings = [];
        collectStrings(record, strings);
        const hit = strings
          .filter((s) => MARKERS.some((m) => s.includes(m)))
          .sort((a, b) => b.length - a.length)[0];
        if (!hit) continue;
        const key = record.promptId ?? hit;
        if (!byDelivery.has(key)) byDelivery.set(key, hit);
      } catch {
        // skip malformed transcript line
        // （壊れたトランスクリプト行は読み飛ばす）
      }
    }
  }
  return [...byDelivery.values()];
}
// 【補足】JSON ファイルを読む。存在しない・壊れている場合は例外ではなく undefined を返す。
function readJson(p) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return undefined;
  }
}

// 【補足】PR #42 にバインドされたセッションを用意する:
//   1. POST /session でセッションを作る（レスポンス形式の違いに備えて複数のフィールドから ID を探す）
//   2. ウォームアッププロンプトを 1 回送り、トランスクリプト（chats ディレクトリ）を作らせる
//   3. chats ディレクトリに <sessionId>.pr.json を直接書き、セッションと PR の紐付けを作る
//      （【推測】本来はセッション中に PR を作成・参照したときに記録されるファイル）
async function createBoundSession() {
  const res = await fetch(`${API}/session`, {
    method: 'POST',
    headers: { ...AUTH, 'content-type': 'application/json' },
    body: '{}',
  });
  const body = await res.json();
  const sessionId = body.sessionId ?? body.session?.id ?? body.id;
  if (!res.ok || !sessionId)
    throw new Error(
      `session create failed: ${res.status} ${JSON.stringify(body)}`,
    );
  const warm = await fetch(`${API}/session/${sessionId}/prompt`, {
    method: 'POST',
    headers: { ...AUTH, 'content-type': 'application/json' },
    body: JSON.stringify({
      prompt: [{ type: 'text', text: 'fixture warmup' }],
    }),
  });
  if (!warm.ok)
    throw new Error(`warmup failed: ${warm.status} ${await warm.text()}`);
  let chatsDir;
  for (let i = 0; i < 60 && !chatsDir; i++) {
    chatsDir = findChatsDir();
    if (!chatsDir) await sleep(500);
  }
  if (!chatsDir) throw new Error('chats dir never appeared');
  fs.writeFileSync(
    path.join(chatsDir, `${sessionId}.pr.json`),
    JSON.stringify({
      prs: [
        {
          number: 42,
          url: `${MOCK}/owner/repo/pull/42`,
          createdAt: new Date().toISOString(),
          state: 'open',
        },
      ],
    }),
  );
  console.log(`[fixture] session ${sessionId} bound`);
  return { sessionId, chatsDir };
}

async function main() {
  await new Promise((r) => mock.listen(MOCK_PORT, '127.0.0.1', r));
  console.log(
    `[fixture] group ${group} mock on :${MOCK_PORT}, expect=${expectMode}`,
  );

  // Stage 1: boot, bind, wait for the silent first-observation baseline.
  // （ステージ 1: 起動し、バインドし、初回観測時の無通知ベースラインができるのを待つ。）
  // 【補足】watch ファイルの entries['owner/repo#42'].commentBaseline が書かれたら「アダプターが PR を
  // 観測し、既存コメントを通知せずに基準点として記録した」とみなす。finally で必ずデーモンを止める。
  let chatsDir;
  const first = startDaemon('daemon-stage1.log');
  try {
    await waitDaemon();
    const s = await createBoundSession();
    chatsDir = s.chatsDir;
    let baselined = false;
    for (let i = 0; i < 60; i++) {
      const w = readJson(watchPath);
      if (w?.entries?.['owner/repo#42']?.commentBaseline) {
        baselined = true;
        break;
      }
      await sleep(500);
    }
    if (!baselined) throw new Error('stage 1: watch baseline never appeared');
    console.log('[fixture] stage 1 baseline formed');
  } finally {
    await stopDaemon(first.daemon);
  }
  // Rewrite persisted state to simulate a 1h downtime gap.
  // （永続化された状態を書き換えて、1 時間の停止期間を模擬する。）
  // 【補足】watch のコメント基準点/取得位置/最終取得時刻とポーリングカーソルを 1 時間前に戻すことで、
  // 再起動後のデーモンは「1 時間止まっていた」と判断し、その間のコメントをバックログとして扱う。
  // g2 だけは lastPollAt（ハートビート）を 5 秒前にして「停止期間なし」とし、通常の個別配信を期待する。
  const w = readJson(watchPath);
  const entry = w.entries['owner/repo#42'];
  if (group === 'g4') {
    // First observation under a gap: drop the entry entirely.
    // （停止期間中の初回観測を再現するため、エントリを丸ごと削除する。）
    fs.writeFileSync(watchPath, JSON.stringify({ version: 1, entries: {} }));
  } else {
    entry.commentBaseline = iso(NOW - HOUR);
    entry.commentSince = iso(NOW - HOUR);
    entry.commentLastFetchAt = NOW - HOUR;
    fs.writeFileSync(watchPath, JSON.stringify(w));
  }
  const cursor = readJson(cursorPath) ?? { lastProcessedAt: iso(NOW - HOUR) };
  cursor.lastProcessedAt = iso(NOW - HOUR);
  cursor.lastPollAt = group === 'g2' ? iso(Date.now() - 5000) : iso(NOW - HOUR);
  fs.writeFileSync(cursorPath, JSON.stringify(cursor));
  console.log('[fixture] gap state rewritten; rebooting');
  // Stage 2: reboot and observe.
  // （ステージ 2: 再起動して観測する。）
  // 【補足】none は 20 秒待って「何も届かないこと」を確認する。それ以外は期待件数（ダイジェストなら 1、
  // 個別なら 5）に達するまで最大 60 秒待ち、さらに 5 秒待って余分な（重複）配信が無いかを数え直す。
  let prompts = [];
  const second = startDaemon('daemon-stage2.log');
  try {
    await waitDaemon();
    if (expectMode === 'none') {
      await sleep(20000);
      prompts = boundPrompts(chatsDir);
    } else {
      const want =
        expectMode === 'digest' || expectMode === 'digest-full' ? 1 : 5;
      for (let i = 0; i < 120; i++) {
        prompts = boundPrompts(chatsDir);
        if (prompts.length >= want) break;
        await sleep(500);
      }
      await sleep(5000);
      prompts = boundPrompts(chatsDir);
    }
  } finally {
    await stopDaemon(second.daemon);
  }

  // 【補足】結果（プロンプト本文、コメントカーソル、配信済みとして記録されたコメント ID）を
  // <ROOT>/<tag>/result.json に保存し、失敗時の調査に使えるようにする。
  const watch = readJson(watchPath);
  const cursorAfter = readJson(cursorPath);
  const result = {
    group,
    expectMode,
    promptCount: prompts.length,
    prompts,
    commentSince: watch?.entries?.['owner/repo#42']?.commentSince,
    dispatchedComments: cursorAfter?.dispatchedComments ?? [],
  };
  fs.writeFileSync(
    path.join(ROOT, tag, 'result.json'),
    JSON.stringify(result, null, 2),
  );
  console.log(`[fixture] bound prompts: ${prompts.length}`);

  // 【補足】fail は即終了せず exitCode=1 を立てるだけなので、すべての検証を実行してから失敗をまとめて表示できる。
  const fail = (msg) => {
    console.error(`[fixture] FAIL: ${msg}`);
    process.exitCode = 1;
  };
  if (expectMode === 'individual') {
    if (prompts.length !== 5)
      fail(`expected 5 per-comment prompts, got ${prompts.length}`);
    if (prompts.some((p) => /offline|离线/.test(p)))
      fail('digest lead present in no-gap arm');
    // Pin WHICH comments arrived, not just the count: a wrong member set with
    // the right cardinality must fail too.
    // （件数だけでなく「どのコメントが届いたか」まで固定する。件数が正しくても中身が違えば失敗させる。）
    for (let i = 1; i <= 5; i++)
      if (!prompts.some((p) => p.includes(`gap-comment-${i}`)))
        fail(`no-gap arm missing comment gap-comment-${i}`);
  } else if (expectMode === 'digest') {
    if (prompts.length !== 1)
      fail(`expected 1 digest prompt, got ${prompts.length}`);
    else {
      // Assert the whole lead: a bare /5/ also matches the member body and
      // URLs, so it could not fail on a wrong total count.
      // （冒頭文全体を検証する。単なる /5/ ではメンバーの本文や URL にも一致してしまい、合計件数が
      //   間違っていても失敗にならないため。）
      if (!prompts[0].includes('Offline backlog: 5'))
        fail('digest lead missing total count 5');
      if (!prompts[0].includes('gap-comment-5'))
        fail('digest missing newest excerpt');
      // All five members fit the budget here, so every body must be present —
      // not just the newest one.
      // （ここでは 5 件すべてが予算内に収まるので、最新の 1 件だけでなく全メンバーの本文が含まれているはず。）
      for (let i = 1; i <= 4; i++)
        if (!prompts[0].includes(`gap-comment-${i}`))
          fail(`digest missing member gap-comment-${i}`);
    }
    for (let i = 1; i <= 5; i++)
      if (!result.dispatchedComments.includes(`IC_fixture_${i}`))
        fail(`member key IC_fixture_${i} not recorded`);
  } else if (expectMode === 'digest-full') {
    // 【補足】20 件は予算に収まらないので、古い側が省略される。検証内容:
    // 合計件数 20 の表示、最新（marker-19 / コメント 319 の URL）が残ること、共通の本文上限による
    // 末尾切り捨て（prompt truncated）が起きていないこと、省略の注記があること、
    // 最新は配信済みとして記録され最古（IC_full_0）は記録されないこと。
    if (prompts.length !== 1)
      fail(`expected 1 digest prompt, got ${prompts.length}`);
    else {
      const p = prompts[0];
      if (!p.includes('Offline backlog: 20'))
        fail('digest missing total count 20');
      if (!p.includes('marker-19'))
        fail('newest member marker-19 lost to the body cap');
      if (!p.includes('issuecomment-319')) fail('newest member URL lost');
      if (p.includes('prompt truncated'))
        fail('shared body cap truncated the digest tail');
      if (!/comment\(s\) omitted/.test(p)) fail('omission notice missing');
    }
    if (!result.dispatchedComments.includes('IC_full_19'))
      fail('newest member key not recorded');
    if (result.dispatchedComments.includes('IC_full_0'))
      fail('omitted oldest member key recorded as delivered');
    // The omitted tail keeps the cursor held before the backlog head (the
    // oldest member sits ~1h back); a consumed cursor would sit near NOW.
    // （省略された古い側が残っているので、カーソルはバックログの先頭より前（最古のメンバーは約 1 時間前）に
    //   留まるはず。全部消費したカーソルなら NOW 付近になる。）
    if (!(Date.parse(result.commentSince) < NOW - 30 * 60 * 1000))
      fail('digest-full cursor not held before the backlog head');
  } else if (expectMode === 'none') {
    if (prompts.length !== 0) fail(`expected 0 prompts, got ${prompts.length}`);
    if (!watch?.entries?.['owner/repo#42']?.commentBaseline)
      fail('first-observation baseline not written');
  } else {
    // Unreachable: expectMode is validated at parse. Guard anyway so the
    // assertion chain can never fall through and report PASS unverified.
    // （到達しないはず: expectMode は引数解析時に検証済み。それでも念のため防御し、検証の分岐を素通りして
    //   未検証のまま PASS と報告することが絶対に起きないようにする。）
    fail(`unknown --expect ${expectMode}`);
  }
  if (process.exitCode !== 1) console.log('[fixture] PASS');
  mock.close();
  process.exit(process.exitCode ?? 0);
}

main().catch((err) => {
  console.error('[fixture] ERROR:', err.message);
  process.exit(1);
});
