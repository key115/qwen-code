#!/usr/bin/env node

// 【補足】このファイルの役割: パッケージ済みのデスクトップアプリ（Tauri でビルドした実行ファイル）を実際に起動し、
// 同梱ランタイム（qwen serve デーモン）が立ち上がって Web Shell を配信できることを確かめるスモークテスト。
// 実行: `npm run smoke:packaged -- <executable>`（.github/workflows/desktop-release.yml から各 OS で実行。
// Linux は xvfb-run で仮想ディスプレイ上）。
// 処理の流れ（トップレベル await で上から順に実行）:
//   1. macOS では同梱ランタイムの manifest.json のコミットが期待値と一致するか確認（verifyMacRuntimeCommit）
//   2. 一時ワークスペースと隔離した HOME / 状態ディレクトリを作り、環境変数で指定してアプリを起動
//   3. デスクトップのランタイムログに "qwen serve listening on http://127.0.0.1:<port>" が出るまで最大 60 秒待つ
//   4. Web Shell の HTML がトークンなしで取得でき、API はトークンなしだと 401 になることを確認（verifyPackagedShell）
//   5. teardown でアプリとデーモンのプロセスグループを確実に終了させ、一時ワークスペースを削除
// 関連: scripts/resolve-log-root.js（ログ位置の解決）、scripts/process-liveness.js（終了判定）。
// teardown の挙動は scripts/tests/desktop-smoke-teardown.test.js でも検証されている。
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isTeardownTargetAlive } from './process-liveness.js';
import { resolveLogRoot, sliceNewLog } from './resolve-log-root.js';

const packageDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const repoRoot = path.resolve(packageDir, '../..');
const executable = process.argv[2];
if (!executable)
  throw new Error('Usage: node scripts/smoke-packaged.js <executable>');
if (!fs.statSync(executable, { throwIfNoEntry: false })?.isFile()) {
  throw new Error(`Packaged executable is missing: ${executable}`);
}
verifyMacRuntimeCommit();

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-desktop-smoke-'));
const isolatedHome = path.join(workspace, 'home');
const isolatedState = path.join(workspace, 'state');
fs.mkdirSync(isolatedHome);
fs.mkdirSync(isolatedState);
const appId = JSON.parse(
  fs.readFileSync(
    path.join(packageDir, 'src-tauri', 'tauri.conf.json'),
    'utf8',
  ),
).identifier;
// On Windows the log lives under the real %LOCALAPPDATA% (a machine-global
// path shared with any running desktop app), not the smoke workspace. The
// packaged app also uses a Windows-known config directory, so opt this smoke
// out of desktop-state writes before deleting its temporary workspace.
//
// 日本語
// Windows ではログはスモーク用ワークスペースではなく、本物の %LOCALAPPDATA%（実行中の他のデスクトップアプリとも
// 共有されるマシン全体のパス）配下に置かれる。パッケージ版アプリは Windows の既知の設定ディレクトリも使うので、
// 一時ワークスペースを削除する前提として、このスモークではデスクトップ状態の書き込みを無効化する
// （下の QWEN_DESKTOP_DISABLE_SETTINGS_PERSISTENCE）。
// 【補足】logRoot はアプリが desktop-runtime.log を書くディレクトリ。appId（tauri.conf.json の identifier）が
// OS ごとのパスの一部になるため設定ファイルから読む。
const logRoot = resolveLogRoot(process.platform, process.env, {
  isolatedHome,
  isolatedState,
  appId,
});
const logPath = path.join(logRoot, 'desktop-runtime.log');
fs.mkdirSync(logRoot, { recursive: true });
let previousLog = fs.readFileSync(logPath, {
  encoding: 'utf8',
  flag: 'a+',
});
// The packaged app opens the log append-only and never rotates it, so every
// read extends this pre-spawn snapshot. A broken prefix means a foreign
// writer rewrote the file; readNewLog then warns and rebases the baseline.
//
// 日本語
// パッケージ版アプリはログを追記専用で開き、ローテーションもしないので、以後の読み取りは常に
// この起動前のスナップショット（previousLog）を延長した内容になる。先頭部分が一致しなければ、
// 外部の書き込み手がファイルを書き換えたということ。その場合 readNewLog は警告を出し、基準（baseline）を取り直す。
// 【補足】起動時の環境変数:
//   - QWEN_DESKTOP_WORKSPACE: 開くワークスペース（main.rs の初期ワークスペース決定で最優先）
//   - HOME / QWEN_HOME / XDG_*: 実ユーザーの設定・状態を汚さないよう、すべて一時ディレクトリへ隔離
//   - QWEN_CODE_SUPPRESS_YOLO_WARNING: 【推測】起動時の YOLO モード警告を抑止し、ログ・出力を簡潔にする
//   - NO_AT_BRIDGE / GTK_A11Y（Linux）: アクセシビリティバスへの接続を無効化（CI のヘッドレス環境での警告・待ちを回避）
//   - QWEN_DESKTOP_RUNTIME_DIR（macOS 以外）: runtime.rs が使う同梱ランタイムの場所をビルド済みディレクトリに向ける。
//     macOS は .app バンドル内の Resources にあるランタイムをそのまま使う
//   - QWEN_DESKTOP_DISABLE_SETTINGS_PERSISTENCE（Windows）: 上の英語コメント参照
// detached: true（Windows 以外）で子プロセスを新しいプロセスグループのリーダーにし、
// teardown で kill(-pid) によりグループごと終了できるようにする。
const child = spawn(executable, [], {
  detached: process.platform !== 'win32',
  env: {
    ...process.env,
    QWEN_DESKTOP_WORKSPACE: workspace,
    QWEN_CODE_SUPPRESS_YOLO_WARNING: '1',
    HOME: isolatedHome,
    // Windows has no HOME: os.homedir() reads USERPROFILE, so the runtime's
    // global dir — the daemon log teardown reads pids from — would land in the
    // real profile, out of reach of the workspace cleanup. QWEN_HOME pins it
    // inside the workspace on every platform (it resolves to the same
    // `<home>/.qwen` the HOME-derived default already picks elsewhere).
    //
    // 日本語
    // Windows には HOME が無い: os.homedir() は USERPROFILE を読むので、ランタイムのグローバルディレクトリ
    // — teardown が pid を読み取るデーモンログの場所 — が本物のプロファイル配下に置かれ、ワークスペースの
    // 後片付けが届かなくなる。QWEN_HOME はどのプラットフォームでもそれをワークスペース内に固定する
    // （他の OS で HOME から導かれる既定値と同じ `<home>/.qwen` に解決される）。
    QWEN_HOME: path.join(isolatedHome, '.qwen'),
    XDG_STATE_HOME: isolatedState,
    XDG_DATA_HOME: isolatedState,
    ...(process.platform === 'linux'
      ? { NO_AT_BRIDGE: '1', GTK_A11Y: 'none' }
      : {}),
    ...(process.platform === 'darwin'
      ? {}
      : {
          QWEN_DESKTOP_RUNTIME_DIR: path.join(
            packageDir,
            'runtime',
            'qwen-code',
          ),
        }),
    ...(process.platform === 'win32'
      ? { QWEN_DESKTOP_DISABLE_SETTINGS_PERSISTENCE: '1' }
      : {}),
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
// 【補足】子プロセスの状態:
//   - processOutput: 子の stdout/stderr の先頭 16KiB（失敗時のエラーメッセージに添付する）
//   - completed: 準備完了を確認できたか（true のときだけ teardown でワークスペースを削除する）
//   - childExited / exitFailure: 子が終了・起動失敗したか、その理由。待機ループがこれを見て即座に失敗する
// child.unref() で、子プロセスが残っていてもこの Node スクリプト自体は終了できるようにする。
let processOutput = '';
let completed = false;
let childExited = false;
let exitFailure;
captureProcessOutput(child.stdout, 'stdout');
captureProcessOutput(child.stderr, 'stderr');
child.on('exit', (code, signal) => {
  childExited = true;
  processOutput += `[exit] code=${code ?? 'null'} signal=${signal ?? 'null'}\n`;
  exitFailure = new Error(
    `Packaged desktop runtime exited before readiness (code ${code ?? 'null'}, signal ${signal ?? 'null'})\nSmoke workspace: ${workspace}`,
  );
});
child.on('error', (error) => {
  childExited = true;
  exitFailure = new Error(
    `Packaged desktop runtime failed to start: ${error.message}`,
  );
});
child.unref();

// 【補足】成功・失敗どちらでも finally で teardown を実行する。失敗時は completed=false なので
// ワークスペースを残し（調査用）、エラーメッセージにパスを含める。
try {
  await waitForReady();
  completed = true;
  console.log(`Packaged desktop runtime ready: ${executable}`);
} finally {
  await teardown(child, completed);
}

// 【補足】ストリームの data イベントで出力を processOutput に貯める。16KiB を超えたら以降は捨てる（ログ肥大の防止）。
function captureProcessOutput(stream, name) {
  stream?.on('data', (chunk) => {
    if (processOutput.length >= 16 * 1024) return;
    processOutput += `[${name}] ${chunk.toString('utf8')}`;
    processOutput = processOutput.slice(0, 16 * 1024);
  });
}

// 【補足】準備完了待ち。250ms ごとにログの新しい部分を読み、デーモンの待受 URL（127.0.0.1 限定）が出たら
// verifyPackagedShell でその URL を検証して終了する。子が先に終了したら exitFailure を投げ、60 秒経過したらタイムアウト。
async function waitForReady() {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (exitFailure) throw exitFailure;
    const contents = readNewLog();
    const match = contents.match(
      /qwen serve listening on (http:\/\/127\.0\.0\.1:\d+)/,
    );
    if (match) {
      await verifyPackagedShell(match[1], contents);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  const contents = fs.readFileSync(logPath, {
    encoding: 'utf8',
    flag: 'a+',
  });
  throw smokeError('Timed out waiting for packaged desktop runtime.', contents);
}

// 【補足】ログ全体を読み、起動前スナップショット（previousLog）以降の新しい部分を返す（sliceNewLog は resolve-log-root.js）。
// 先頭が一致しない（書き換えられた）場合はファイル全体を新しい部分とみなし、基準を現在の内容に置き換える。
// flag: 'a+' はファイルが無ければ作成して読む指定（存在しないことによる ENOENT を避ける）。
function readNewLog() {
  const contents = fs.readFileSync(logPath, {
    encoding: 'utf8',
    flag: 'a+',
  });
  const result = sliceNewLog(contents, previousLog);
  if (!contents.startsWith(previousLog)) {
    console.warn(`smoke: log was rewritten, resetting baseline: ${logPath}`);
    previousLog = contents;
  }
  return result.text;
}

// The packaged smoke verifies the unauthenticated navigation boundary: the
// shell HTML is served without a token (the token travels in the URL fragment,
// which never reaches the server), while API routes stay bearer-gated. The
// authenticated path is covered by smoke:runtime on the same bundle.
//
// 日本語
// パッケージ版のスモークは、認証なしのナビゲーション境界を検証する: シェルの HTML はトークンなしで配信され
// （トークンは URL のフラグメント（# 以降）で運ばれ、フラグメントはサーバーに届かない）、一方で API ルートは
// Bearer トークンで保護されたままである。認証付きの経路は、同じバンドルに対する smoke:runtime が担当する。
// 【補足】確認項目: (1) GET / がブラウザのナビゲーションとして 200 を返す、(2) 認証 Cookie を発行しない、
// (3) 本文が HTML シェル（<!doctype html>）である、(4) トークンなしの GET /capabilities が 401 になる。
async function verifyPackagedShell(baseUrl, contents) {
  // The daemon starts in deferred-runtime mode; the delegating app 401s
  // unauthenticated non-bootstrap requests until the runtime is mounted.
  // Retry until the fallback timer starts the runtime and the build finishes.
  //
  // 日本語
  // デーモンは遅延ランタイムモードで起動する。委譲側のアプリは、ランタイムがマウントされるまで、
  // ブートストラップ以外の未認証リクエストに 401 を返す。フォールバックタイマーがランタイムを起動し、
  // ビルドが終わるまで再試行する。
  // 【補足】最大 30 秒、500ms 間隔で再試行する。Sec-Fetch-* ヘッダーでブラウザのページ遷移（document の navigate）を装う。
  // redirect: 'manual' でリダイレクトを自動追従せず、そのままのステータスを見る。
  const deadline = Date.now() + 30_000;
  let shell;
  do {
    if (exitFailure) throw exitFailure;
    shell = await fetch(new URL('/', baseUrl), {
      redirect: 'manual',
      headers: {
        Accept: 'text/html',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
      },
    });
    if (shell.status === 200) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  } while (Date.now() < deadline);
  if (shell.status !== 200) {
    throw smokeError(
      `Packaged desktop Web Shell navigation failed: ${shell.status}`,
      contents,
    );
  }
  if (shell.headers.getSetCookie().length > 0) {
    throw smokeError(
      'Packaged desktop Web Shell must not mint auth cookies',
      contents,
    );
  }
  if (!(await shell.text()).includes('<!doctype html>')) {
    throw smokeError(
      'Packaged desktop Web Shell navigation did not return the HTML shell',
      contents,
    );
  }
  const unauthenticated = await fetch(new URL('/capabilities', baseUrl));
  if (unauthenticated.status !== 401) {
    throw smokeError(
      `Packaged desktop API is not token-gated: ${unauthenticated.status}`,
      contents,
    );
  }
}

// 【補足】失敗時のエラーを作る。ログのパスと内容、子プロセスの出力、ワークスペースのパスを添えて CI ログで調査できるようにする。
function smokeError(message, contents) {
  return new Error(
    `${message}\nLog: ${logPath}\n${contents}${processOutput}\nSmoke workspace: ${workspace}`,
  );
}

// The launched app spawns its runtime through command_group's `group_spawn`
// (src-tauri/src/runtime.rs), so the daemon leads a process group the app's own
// SIGTERM never reaches: left alive it keeps appending under the workspace,
// recreates entries in directories the delete already emptied (ENOTEMPTY on
// macOS, EBUSY on Windows), and outlives the job. Wait out a bounded drain,
// take down both groups, and only then delete the tree. Waiting on the app
// alone cannot help — it exits on SIGTERM without draining the runtime it owns.
//
// 日本語
// 起動したアプリは command_group の `group_spawn`（src-tauri/src/runtime.rs）でランタイムを起動するので、
// デーモンはアプリ自身の SIGTERM が決して届かない別のプロセスグループを率いている。生かしたままにすると、
// ワークスペース配下への追記を続け、削除処理が空にしたディレクトリにエントリーを作り直し
// （macOS では ENOTEMPTY、Windows では EBUSY）、ジョブより長生きしてしまう。上限付きの終了待ち（drain）を待ち、
// 両方のグループを停止させ、その後で初めてツリーを削除する。アプリだけを待っても役に立たない —
// アプリは SIGTERM で、自分が所有するランタイムの終了を待たずに終了してしまうからだ。
// 【補足】手順:
//   1. アプリのプロセスグループに SIGTERM。最大 5 秒待っても終了しなければ SIGKILL
//   2. デーモンログから記録された pid（= デーモンのプロセスグループ ID）を読み取る
//   3. 各デーモングループに SIGTERM → 最大 5 秒待つ → 全グループに SIGKILL → 最大 2 秒待つ
//   4. まだ生きているものがあれば、成功時は例外（リーク扱い）、失敗時は警告のみ（元のエラーを優先）
//   5. removeWorkspace（= 準備完了まで成功）なら、ワークスペースを最大 6 回、250ms 間隔で削除を試みる
async function teardown(child, removeWorkspace) {
  terminate(child.pid);
  const drainDeadline = Date.now() + 5_000;
  while (!childExited && Date.now() < drainDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!childExited) terminate(child.pid, 'SIGKILL');
  child.stdout?.destroy();
  child.stderr?.destroy();
  // The daemon logs under the smoke's isolated HOME, so read the pids it
  // recorded before the tree they live in is deleted.
  // デーモンはスモーク用に隔離した HOME 配下にログを書くので、それが置かれたツリーを削除する前に、記録された pid を読み取る。
  const daemons = readDaemonPids();
  for (const pid of daemons) terminate(pid);
  await waitForExit(daemons, 5_000);
  // A leader that already exited is not "alive", yet its group can still hold
  // the children writing under the workspace: escalate on every group.
  //
  // 日本語
  // 既に終了したリーダーは「生存」ではないが、そのグループにはワークスペース配下に書き込み続ける子プロセスが
  // まだ残っている可能性がある: そのため、すべてのグループに対して（SIGKILL へ）エスカレートする。
  for (const pid of daemons) terminate(pid, 'SIGKILL');
  const stragglers = await waitForExit(daemons, 2_000);
  if (stragglers.length > 0) {
    // A runtime we could not stop is a leak, not a filesystem race: fail the
    // check instead of hiding it behind the delete retries below.
    // 停止できなかったランタイムはファイルシステムの競合ではなくリークである: 下の削除リトライの陰に隠さず、チェックを失敗させる。
    const message = `smoke: the packaged runtime survived teardown (pid ${stragglers.join(', ')})`;
    if (removeWorkspace) {
      throw new Error(`${message}\nSmoke workspace: ${workspace}`);
    }
    console.warn(message);
  }
  if (!removeWorkspace) return;
  for (let attempt = 0; ; attempt++) {
    try {
      fs.rmSync(workspace, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt >= 5) {
        console.warn(
          `smoke: teardown left the workspace behind (${error.code}): ${workspace}`,
        );
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
}

// Every daemon record carries the pid that owns its group, which is the only
// handle on the runtime from outside the app. Records land in the stable
// `<debug dir>/daemon/daemon.log` family, or in a `runs/<id>/` fallback one
// when a second daemon contends for the log.
//
// 日本語
// すべてのデーモン記録には、そのグループを所有する pid が含まれており、それがアプリの外からランタイムに
// 触れる唯一の手がかりである。記録は安定した `<debug dir>/daemon/daemon.log` 系列に書かれるか、
// 2 つ目のデーモンがログを取り合ったときは `runs/<id>/` のフォールバック系列に書かれる。
// 【補足】各ログから `[DAEMON] ... pid=<数値>` の行を正規表現で抜き出し、重複を Set で除いて配列で返す。
function readDaemonPids() {
  const daemonDir = path.join(isolatedHome, '.qwen', 'debug', 'daemon');
  const runsDir = path.join(daemonDir, 'runs');
  const logs = [path.join(daemonDir, 'daemon.log')];
  try {
    for (const run of fs.readdirSync(runsDir)) {
      logs.push(path.join(runsDir, run, 'daemon.log'));
    }
  } catch {
    // No fallback family to read.
    // 読むべきフォールバック系列が無い（runs/ が存在しない）。
  }
  const pids = new Set();
  for (const log of logs) {
    let contents;
    try {
      contents = fs.readFileSync(log, 'utf8');
    } catch {
      continue;
    }
    for (const record of contents.matchAll(/\[DAEMON\][^\n]*\bpid=(\d+)/g)) {
      // The record is the only handle on the leader's group, which outlives
      // the leader itself; `waitForExit` decides what actually stopped.
      // この記録は、リーダー自身より長生きするリーダーのグループへの唯一の手がかり。
      // 実際に何が停止したかは `waitForExit` が判断する（ここでは生死を問わず全部集める）。
      pids.add(Number(record[1]));
    }
  }
  if (pids.size === 0 && fs.existsSync(daemonDir)) {
    // QWEN_HOME pins the daemon log inside the isolated workspace on every
    // platform, so this fires only when the log dir exists but yielded no
    // pid line — the teardown then falls back to the delete retries.
    //
    // 日本語
    // QWEN_HOME はどのプラットフォームでもデーモンログを隔離ワークスペース内に固定するので、これが発生するのは
    // ログディレクトリは存在するのに pid の行が得られなかった場合だけ — そのとき teardown は削除リトライに頼る。
    console.warn(`smoke: no packaged runtime pid found in ${daemonDir}`);
  }
  return [...pids];
}

// 【補足】100ms 間隔でポーリングし、全プロセスグループが終了するかタイムアウトするまで待つ。戻り値はまだ生きている pid の配列。
// 【補足】`pids.filter(isTeardownTargetAlive)` では filter がコールバックに (要素, 添字, 配列) を渡すため、
// 第 2 引数（オプション）に添字の数値が入る。数値の分割代入はプロパティがすべて undefined となり既定値が使われるので、
// 結果的に実環境の process.kill / fs が使われる。
async function waitForExit(pids, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const alive = pids.filter(isTeardownTargetAlive);
    if (alive.length === 0 || Date.now() >= deadline) return alive;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

// 【補足】プロセス（グループ）を終了させる。Windows は taskkill /T（子プロセスツリーごと）/F（強制）で、
// signal 引数は無視される。POSIX ではまずグループ全体（-pid）に送り、失敗したら単一の pid に送る。
// 既に終了しているなどの例外はすべて握りつぶす。
function terminate(pid, signal = 'SIGTERM') {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
      });
      return;
    }
    try {
      // App and runtime each lead their own group, so signalling the pid alone
      // would leave the group's children — including the runtime — running.
      // アプリとランタイムはそれぞれ自分のグループを率いているので、pid だけにシグナルを送ると、
      // グループの子プロセス — ランタイムを含む — が動き続けてしまう。
      process.kill(-pid, signal);
    } catch {
      process.kill(pid, signal);
    }
  } catch {
    // The process may already have exited after the smoke succeeded or failed.
    // スモークの成功・失敗の後で、プロセスが既に終了している可能性がある。
  }
}

// 【補足】macOS のみ: .app バンドル（Contents/MacOS/<実行ファイル> から見た ../Resources）に同梱された
// ランタイムの manifest.json の qwenCodeCommit が、期待するコミット（QWEN_CODE_COMMIT、無ければ git HEAD）と
// 一致するかを確認する。古いランタイムを抱えたままビルドされたアプリを検出するため。
function verifyMacRuntimeCommit() {
  if (process.platform !== 'darwin') return;
  const manifestPath = path.resolve(
    path.dirname(executable),
    '../Resources/runtime/qwen-code/manifest.json',
  );
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const expected =
    process.env.QWEN_CODE_COMMIT ||
    execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: process.env.QWEN_CODE_ROOT || repoRoot,
      encoding: 'utf8',
    }).trim();
  if (manifest.qwenCodeCommit !== expected) {
    throw new Error(
      `Packaged runtime commit mismatch: expected ${expected}, found ${manifest.qwenCodeCommit || 'missing'}`,
    );
  }
}
