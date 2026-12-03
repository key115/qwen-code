/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: デスクトップアプリ（Tauri 製）のパッケージ済みビルドを起動確認する
// スモークテストスクリプト packages/desktop/scripts/smoke-packaged.js の「後片付け（teardown）」を検証する。
// 本物のアプリの代わりに偽アプリ（FAKE_APP）と偽ランタイム（FAKE_RUNTIME。qwen serve デーモンの代役）を
// 一時ディレクトリに書き出し、スモークスクリプトに起動させる。検証の観点:
//   - 終了時にランタイムのプロセスグループまで確実に止め、一時ワークスペースを削除できるか
//   - SIGTERM を無視するプロセスや、リーダーが先に終了したグループも取りこぼさないか
// 前半の 'process liveness' は、生存判定ヘルパー（packages/desktop/scripts/process-liveness.js）の単体テスト。
// 【補足】FAKE_RUNTIME / FAKE_APP はテンプレートリテラル（文字列）なので、その中のコメントは実行時の値の一部であり、
// ここでは訳を書き込まない（書き込むと生成されるスクリプトが変わるため）。説明は文字列の外に書く。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { arePermissionBitsEnforced } from '../../packages/cli/src/test-utils/permission-bits.js';
import {
  isProcessAlive,
  isTeardownTargetAlive,
} from '../../packages/desktop/scripts/process-liveness.js';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
);
const smokeScript = path.join(
  repoRoot,
  'packages',
  'desktop',
  'scripts',
  'smoke-packaged.js',
);
const runtimeScriptName = 'fake-runtime.js';

// The packaged app spawns its runtime through command_group's `group_spawn`
// (src-tauri/src/runtime.rs), so the daemon leads a process group the app's own
// signal never reaches, and the app only reports readiness once that runtime is
// serving. The stand-in keeps that topology. Its runtime records its pid the
// way the daemon does and keeps writing under $HOME: a teardown that only
// signals the app leaves that writer alive to recreate entries as the smoke
// workspace is deleted, the ENOTEMPTY/EBUSY race that failed the v0.24.0
// desktop build.
//
// 日本語
// パッケージ済みアプリは command_group の `group_spawn`（src-tauri/src/runtime.rs）でランタイムを起動する。
// そのためデーモンは独自のプロセスグループのリーダーになり、アプリ自身へのシグナルはそこに届かない。
// またアプリは、そのランタイムが待ち受けを始めて初めて準備完了（readiness）を報告する。
// この代役も同じプロセス構成を保つ。代役のランタイムはデーモンと同じように自分の pid を記録し、
// $HOME 配下に書き込み続ける: アプリにだけシグナルを送る teardown では、この書き込み役が生き残り、
// スモーク用ワークスペースを削除している最中にエントリを作り直してしまう。これが v0.24.0 の
// デスクトップビルドを失敗させた ENOTEMPTY/EBUSY の競合（race）である。
// 【補足】環境変数による挙動の切り替え:
//   SMOKE_FIXTURE_PID_FILE        : 自分の pid を書き出すファイル（テスト側が生存確認に使う）
//   SMOKE_FIXTURE_STUBBORN=1      : SIGTERM を無視し、SIGKILL でしか止まらない
//   SMOKE_FIXTURE_EXIT_AFTER_SPAWN=1: 孫プロセス（書き込み役）を起動してリーダー自身は即終了する
//   SMOKE_FIXTURE_GRANDCHILD=1    : 孫プロセスとして動作（SIGTERM を無視し書き込み続ける）
const FAKE_RUNTIME = `#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
const debugDir = path.join(process.env.HOME, '.qwen', 'debug', 'daemon');
fs.mkdirSync(debugDir, { recursive: true });
const write = () => {
  try {
    fs.appendFileSync(path.join(debugDir, 'trace.log'), Date.now() + '\\n');
  } catch {}
};
if (process.env.SMOKE_FIXTURE_GRANDCHILD === '1') {
  // A child of the runtime's group that only a group SIGKILL can end.
  process.on('SIGTERM', () => {});
  fs.writeFileSync(process.env.SMOKE_FIXTURE_READY_FILE, 'ready');
  setInterval(write, 25);
} else {
  fs.appendFileSync(
    path.join(debugDir, 'daemon.log'),
    \`2026-01-01T00:00:00.000Z [INFO] [DAEMON] runId=smoke-fixture pid=\${process.pid} starting\\n\`,
  );
  if (process.env.SMOKE_FIXTURE_PID_FILE) {
    fs.writeFileSync(process.env.SMOKE_FIXTURE_PID_FILE, String(process.pid));
  }
  if (process.env.SMOKE_FIXTURE_EXIT_AFTER_SPAWN === '1') {
    // The leader exits, so the recorded pid is the only handle on the group
    // the writer it just spawned keeps running in.
    const child = spawn(process.execPath, [process.argv[1]], {
      stdio: 'ignore',
      env: { ...process.env, SMOKE_FIXTURE_GRANDCHILD: '1' },
    });
    fs.writeFileSync(
      process.env.SMOKE_FIXTURE_GRANDCHILD_PID_FILE,
      String(child.pid),
    );
    process.exit(0);
  }
  process.on('SIGTERM', () => {
    // A runtime that outlives the signal the app forwarded only ends on SIGKILL.
    if (process.env.SMOKE_FIXTURE_STUBBORN === '1') return;
    const deadline = Date.now() + 300;
    const timer = setInterval(() => {
      write();
      if (Date.now() >= deadline) {
        clearInterval(timer);
        process.exit(0);
      }
    }, 25);
  });
  setInterval(write, 25);
}
`;

// 【補足】偽アプリ: ランタイムを detached（別プロセスグループ）で起動し、HTTP サーバーを立て、
// ランタイムのログ（daemon.log）が現れるのを待ってから、本物のアプリと同じ場所の desktop-runtime.log に
// "qwen serve listening on ..." を書いて準備完了を知らせる。スモークスクリプトはこのログを見て接続する。
//   SMOKE_FIXTURE_APP_HOLDS_SIGTERM=1: アプリ自身が SIGTERM を無視する
//   SMOKE_FIXTURE_LOCK_WORKSPACE=1   : 削除できないディレクトリ（権限 0o500）をワークスペースに作る
const FAKE_APP = `#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const home = process.env.HOME;
const runtime = spawn(process.execPath, [path.join(path.dirname(fileURLToPath(import.meta.url)), '${runtimeScriptName}')], {
  detached: true,
  stdio: 'ignore',
});
runtime.unref();
if (process.env.SMOKE_FIXTURE_APP_HOLDS_SIGTERM === '1') {
  process.on('SIGTERM', () => {});
}
if (process.env.SMOKE_FIXTURE_LOCK_WORKSPACE === '1') {
  // A directory the removal cannot enter stands in for teardown that cannot
  // delete its workspace: that must be reported, not turned into a failure.
  const locked = path.join(home, '..', 'locked');
  fs.mkdirSync(locked, { recursive: true });
  fs.writeFileSync(path.join(locked, 'secret'), 'x');
  fs.chmodSync(locked, 0o500);
}
const runtimeLog = path.join(home, '.qwen', 'debug', 'daemon', 'daemon.log');
const server = http.createServer((req, res) => {
  if (req.url === '/' && (req.headers['sec-fetch-mode'] === 'navigate' || (req.headers['accept'] || '').includes('text/html'))) {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><title>shell</title>');
    return;
  }
  res.writeHead(401);
  res.end('unauthorized');
});
server.listen(0, '127.0.0.1', async () => {
  // The smoke can only tear down once the daemon it has to stop is running, so
  // wait for the runtime's own log before reporting readiness. A contended host
  // can take seconds to exec the runtime; never report ready without it.
  const readyMarker = process.env.SMOKE_FIXTURE_READY_FILE;
  const deadline = Date.now() + 45_000;
  while (
    !fs.existsSync(runtimeLog) ||
    (readyMarker && !fs.existsSync(readyMarker))
  ) {
    if (Date.now() >= deadline) {
      console.error('fixture: the runtime never wrote ' + runtimeLog);
      process.exit(4);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const { port } = server.address();
  const logRoot =
    process.platform === 'darwin'
      ? path.join(home, 'Library', 'Logs', 'com.alibaba.qwen-code')
      : path.join(process.env.XDG_STATE_HOME || home, 'com.alibaba.qwen-code', 'logs');
  fs.mkdirSync(logRoot, { recursive: true });
  fs.appendFileSync(path.join(logRoot, 'desktop-runtime.log'),
    \`qwen serve listening on http://127.0.0.1:\${port}\\n\`);
});
`;

let fixtureRoot;
let fakeApp;
const created = [];

// 【補足】OS の一時ディレクトリにある、スモークスクリプトが作ったワークスペース（qwen-desktop-smoke-*）の一覧。
function smokeWorkspaces() {
  return fs
    .readdirSync(os.tmpdir())
    .filter((name) => name.startsWith('qwen-desktop-smoke-'));
}

// 【補足】フィクスチャ（偽スクリプト）を bin/ に書き出し、既定では実行権限を付ける。
function writeFixture(name, source, { executable = true } = {}) {
  const file = path.join(fixtureRoot, 'bin', name);
  fs.writeFileSync(file, source);
  if (executable) fs.chmodSync(file, 0o755);
  return file;
}

// 【補足】スモークスクリプトを子プロセスで同期実行し、終了結果に「この実行で新たに残ったワークスペース」
// （created）を加えて返す。created が空 = ワークスペースをきちんと削除できた、という意味になる。
function runSmoke(executable, env = {}) {
  const before = new Set(smokeWorkspaces());
  const result = spawnSync(process.execPath, [smokeScript, executable], {
    encoding: 'utf8',
    env: { ...process.env, QWEN_CODE_COMMIT: 'smoke-test-commit', ...env },
    // Above the smoke's own 60s readiness deadline, below the suite's 90s
    // per-test ceiling, so a stalled run reports the smoke's diagnostics.
    // スモーク自身の 60 秒の準備完了期限より長く、このスイートのテストごとの上限 90 秒より短くする。
    // そうすることで、止まった実行でもスモーク側の診断メッセージが報告される。
    timeout: 80_000,
  });
  const left = smokeWorkspaces().filter((name) => !before.has(name));
  created.push(...left);
  return { ...result, created: left };
}

// The runtime records its own pid the way the daemon does, so the smoke can be
// checked for the leak it has to prevent — a surviving writer — instead of the
// filesystem error that leak happens to cause.
// ランタイムはデーモンと同じように自分の pid を記録する。これにより、スモークが防ぐべき漏れ
// （生き残った書き込み役）そのものを確認できる。その漏れがたまたま引き起こすファイルシステムのエラーで
// 間接的に判断する必要がなくなる。
function recordedPid(pidFile) {
  return Number(fs.readFileSync(pidFile, 'utf8'));
}

// Keeps a failed assertion from leaving smoke workspaces behind, including the
// one a fixture locks against removal.
// アサーションが失敗しても、スモーク用ワークスペース（フィクスチャが削除不能にロックしたものも含む）が
// 残らないようにする。
// 【補足】ロックされたディレクトリは権限を 0o700 に戻してから削除する。
afterAll(() => {
  for (const name of created) {
    const workspace = path.join(os.tmpdir(), name);
    const locked = path.join(workspace, 'locked');
    if (fs.existsSync(locked)) fs.chmodSync(locked, 0o700);
    fs.rmSync(workspace, { recursive: true, force: true });
  }
  fs.rmSync(fixtureRoot, { recursive: true, force: true });
});

beforeAll(() => {
  fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'smoke-fixture-'));
  fs.mkdirSync(path.join(fixtureRoot, 'bin'));
  writeFixture(runtimeScriptName, FAKE_RUNTIME);
  fakeApp = writeFixture('fake-app.js', FAKE_APP);
  const manifestDir = path.join(
    fixtureRoot,
    'Resources',
    'runtime',
    'qwen-code',
  );
  fs.mkdirSync(manifestDir, { recursive: true });
  fs.writeFileSync(
    path.join(manifestDir, 'manifest.json'),
    JSON.stringify({ qwenCodeCommit: 'smoke-test-commit' }),
  );
});

// 【補足】isProcessAlive(pid, options) / isTeardownTargetAlive(pid, options) の単体テスト。
// options で platform・kill（process.kill の代わり）・readStat（/proc/<pid>/stat の読み取り）・readDir を
// 差し替えられる依存性注入（DI）設計なので、実プロセスを使わずに各 OS・各状態を再現できる。
describe('process liveness', () => {
  // 【補足】Linux の /proc/<pid>/stat の状態が Z（ゾンビ: 終了済みだが親に回収されていない）なら停止扱い。
  // プロセス名に空白や括弧が含まれても状態欄を正しく読めることも確認している。
  it('treats Linux zombies as stopped while keeping live states alive', () => {
    const readStat = (state) =>
      `123 (runtime with spaces (and parentheses)) ${state} 1 2`;
    const options = { platform: 'linux', kill: () => {} };

    expect(
      isProcessAlive(123, { ...options, readStat: () => readStat('Z') }),
    ).toBe(false);
    expect(
      isProcessAlive(123, { ...options, readStat: () => readStat('S') }),
    ).toBe(true);
  });

  // 【補足】stat が存在しない（ENOENT）なら停止、読めない（EACCES）なら安全側に倒して生存扱い。
  // macOS/Windows では /proc が無いので readStat を呼ばない。
  it('keeps conservative liveness for missing or unreadable proc stats', () => {
    const options = { platform: 'linux', kill: () => {} };
    const missing = Object.assign(new Error('gone'), { code: 'ENOENT' });
    const unreadable = Object.assign(new Error('denied'), { code: 'EACCES' });

    expect(
      isProcessAlive(123, {
        ...options,
        readStat: () => {
          throw missing;
        },
      }),
    ).toBe(false);
    expect(
      isProcessAlive(123, {
        ...options,
        readStat: () => {
          throw unreadable;
        },
      }),
    ).toBe(true);
    for (const platform of ['darwin', 'win32']) {
      let reads = 0;
      expect(
        isProcessAlive(123, {
          platform,
          kill: () => {},
          readStat: () => {
            reads += 1;
            return '';
          },
        }),
      ).toBe(true);
      expect(reads).toBe(0);
    }
  });

  it('reads a failed signal probe by its error code', () => {
    const withKillError = (code) => () => {
      throw Object.assign(new Error(code), { code });
    };

    // ESRCH is the only answer that means the process is gone; EPERM/EACCES
    // mean it exists under another owner, so teardown must not retire it.
    // ESRCH だけが「プロセスが存在しない」を意味する。EPERM/EACCES は別の所有者のもとで存在していることを
    // 意味するので、teardown はそれを終了済みとみなしてはならない。
    // 【補足】process.kill(pid, 0) はシグナルを送らず存在確認だけを行う慣用句。
    expect(isProcessAlive(123, { kill: withKillError('ESRCH') })).toBe(false);
    expect(isProcessAlive(123, { kill: withKillError('EPERM') })).toBe(true);
    expect(isProcessAlive(123, { kill: withKillError('EACCES') })).toBe(true);
  });

  it('keeps a teardown target alive while its group outlives the leader', () => {
    const leaderGoneGroupAlive = (pid) => {
      if (pid < 0) return;
      throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
    };
    const groupGone = () => {
      throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
    };

    // The recorded pid is the group: reporting it dead on the leader alone
    // ends the drain while the group's writer still runs.
    // 記録された pid はプロセスグループを表す: リーダーだけを見て停止と報告すると、
    // グループ内の書き込み役がまだ動いているのに待機（drain）が終わってしまう。
    // 【補足】kill に負の pid を渡すとプロセスグループ全体が対象になる（POSIX の仕様）。
    expect(
      isTeardownTargetAlive(123, {
        platform: 'linux',
        kill: leaderGoneGroupAlive,
      }),
    ).toBe(true);
    expect(
      isTeardownTargetAlive(123, { platform: 'linux', kill: groupGone }),
    ).toBe(false);
  });

  // `kill(-pid, 0)` answers for members that can no longer write: a daemon the
  // container's PID 1 has not reaped stays a zombie in its group, so the drain
  // would wait out its window and fail teardown on a runtime that is gone.
  // `kill(-pid, 0)` は、もう書き込めないメンバーについても「存在する」と答える: コンテナの PID 1 が
  // 回収していないデーモンはグループ内でゾンビとして残るため、待機は期限いっぱいまで待ち、
  // 実際には終わっているランタイムに対して teardown を失敗させてしまう。
  // 【補足】そこで Linux では /proc を走査し、グループ内に Z 以外の（＝実際に動ける）メンバーがいるかを見る。
  it('reads a group of unreaped zombies as stopped', () => {
    const groupAlive = () => {};
    const procEntries = () => ['123', '124', 'self'];
    const zombieStats = (statPath) => {
      const pid = statPath.split('/')[2];
      return `${pid} (qwen) Z 1 123 123 0 -1 0\n`;
    };
    const oneWriter = (statPath) => {
      const pid = statPath.split('/')[2];
      const state = pid === '124' ? 'S' : 'Z';
      return `${pid} (qwen) ${state} 1 123 123 0 -1 0\n`;
    };

    expect(
      isTeardownTargetAlive(123, {
        platform: 'linux',
        kill: groupAlive,
        readDir: procEntries,
        readStat: zombieStats,
      }),
    ).toBe(false);
    // The writer arm is what the group handle exists for: one live member
    // keeps the group alive even though the leader itself is a zombie.
    // グループのハンドルが存在する理由は書き込み役の分岐にある: リーダー自身がゾンビでも、
    // 生きているメンバーが 1 つでもあればグループは生存扱いになる。
    expect(
      isTeardownTargetAlive(123, {
        platform: 'linux',
        kill: groupAlive,
        readDir: procEntries,
        readStat: oneWriter,
      }),
    ).toBe(true);
  });

  it('keeps the platform arms the group probe falls back to', () => {
    const leaderAliveGroupGone = (pid) => {
      if (pid < 0) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
    };
    const groupDenied = (pid) => {
      if (pid < 0) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    };

    // Windows has no process groups and `terminate` uses taskkill, so the pid
    // answer is the only one available there: a live leader stays alive even
    // though the negative-pid probe is the one that fails.
    // Windows にはプロセスグループが無く、`terminate` は taskkill を使うため、そこで使える答えは pid の
    // 結果だけである: 負の pid による確認が失敗しても、リーダーが生きていれば生存扱いのまま。
    // 【補足】2 つ目の確認: Linux でグループへの確認が EPERM（権限不足）なら、存在するとみなす。
    expect(
      isTeardownTargetAlive(123, {
        platform: 'win32',
        kill: leaderAliveGroupGone,
      }),
    ).toBe(true);
    expect(
      isTeardownTargetAlive(123, { platform: 'linux', kill: groupDenied }),
    ).toBe(true);
  });
});

// The smoke spawns the app path it is handed, and a shebang script is not
// spawnable on Windows, so this fixture topology only exists on POSIX. The
// Windows lane exercises the same teardown against the real packaged build.
// スモークは渡されたアプリのパスを spawn するが、shebang（#!）付きスクリプトは Windows では spawn できない。
// そのためこのフィクスチャ構成は POSIX にしか存在しない。Windows のレーンでは、本物のパッケージ済みビルドを
// 相手に同じ teardown を検証している。
describe.skipIf(process.platform === 'win32')('smoke-packaged teardown', () => {
  it('passes, removes its workspace, and leaves no runtime behind', () => {
    const pidFile = path.join(fixtureRoot, 'drain.pid');
    const result = runSmoke(fakeApp, { SMOKE_FIXTURE_PID_FILE: pidFile });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('Packaged desktop runtime ready');
    expect(result.created, result.stderr).toEqual([]);
    // The app's own signal never reaches the runtime's group; only the pid the
    // daemon recorded can stop it.
    // アプリ自身へのシグナルはランタイムのグループに届かない。止められるのはデーモンが記録した pid だけである。
    expect(isProcessAlive(recordedPid(pidFile))).toBe(false);
  });

  // 【補足】SIGTERM を無視するランタイムでも、SIGKILL まで段階的に強めて確実に停止させることを確認する。
  it('stops a runtime that ignores SIGTERM instead of racing its writes', () => {
    const pidFile = path.join(fixtureRoot, 'stubborn.pid');
    const result = runSmoke(fakeApp, {
      SMOKE_FIXTURE_PID_FILE: pidFile,
      SMOKE_FIXTURE_STUBBORN: '1',
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.created, result.stderr).toEqual([]);
    expect(isProcessAlive(recordedPid(pidFile))).toBe(false);
  });

  // The recorded pid stays the teardown handle after its leader exits: a group
  // whose leader is gone still runs the writer that outlives it.
  // リーダーが終了した後も、記録された pid は teardown のハンドルであり続ける:
  // リーダーがいなくなったグループでも、リーダーより長生きする書き込み役はまだ動いている。
  it('reaps the group of a runtime whose leader already exited', () => {
    const pidFile = path.join(fixtureRoot, 'exited-leader.pid');
    const writerPidFile = path.join(fixtureRoot, 'exited-leader-writer.pid');
    const result = runSmoke(fakeApp, {
      SMOKE_FIXTURE_PID_FILE: pidFile,
      SMOKE_FIXTURE_EXIT_AFTER_SPAWN: '1',
      SMOKE_FIXTURE_GRANDCHILD_PID_FILE: writerPidFile,
      SMOKE_FIXTURE_READY_FILE: path.join(fixtureRoot, 'exited-leader.ready'),
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.created, result.stderr).toEqual([]);
    expect(isProcessAlive(Number(fs.readFileSync(writerPidFile, 'utf8')))).toBe(
      false,
    );
  });

  // 【補足】アプリ自身が SIGTERM を無視しても強制終了し、その後の後片付けまで完了することを確認する。
  it('still force-kills an app that holds SIGTERM before it cleans up', () => {
    const pidFile = path.join(fixtureRoot, 'holding.pid');
    const result = runSmoke(fakeApp, {
      SMOKE_FIXTURE_PID_FILE: pidFile,
      SMOKE_FIXTURE_APP_HOLDS_SIGTERM: '1',
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('Packaged desktop runtime ready');
    expect(result.created, result.stderr).toEqual([]);
    expect(isProcessAlive(recordedPid(pidFile))).toBe(false);
  });

  // The locked directory only stops the removal where permission bits
  // bind: not for root with its DAC capabilities.
  // ロックしたディレクトリで削除が止まるのは、パーミッションビットが効く環境だけである:
  // DAC（任意アクセス制御）を無視できる能力を持つ root では止まらない。
  // 【補足】削除に失敗しても、スモーク自体が成功していれば失敗扱いにせず、警告として報告するだけであることを確認する。
  it.skipIf(!arePermissionBitsEnforced())(
    'reports a workspace it cannot delete without failing a passed check',
    () => {
      const result = runSmoke(fakeApp, {
        SMOKE_FIXTURE_PID_FILE: path.join(fixtureRoot, 'locked.pid'),
        SMOKE_FIXTURE_LOCK_WORKSPACE: '1',
      });
      expect(result.status).toBe(0);
      expect(result.stderr).toContain('left the workspace behind');
      expect(result.created.length).toBe(1);
    },
  );

  // 【補足】準備完了前にアプリが落ちたら失敗とし、調査用にワークスペースを残してそのパスを出力することを確認する。
  it('keeps the workspace for debugging when the app dies before readiness', () => {
    const deadApp = writeFixture(
      'fake-dead.js',
      '#!/usr/bin/env node\nprocess.exit(3);\n',
    );
    const result = runSmoke(deadApp);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('exited before readiness');
    expect(result.created.length).toBe(1);
    expect(result.stderr).toContain(
      `Smoke workspace: ${path.join(os.tmpdir(), result.created[0])}`,
    );
  });
});

describe.skipIf(process.platform === 'win32')(
  'smoke-packaged startup failures',
  () => {
    // 【補足】実行権限の無いファイルを渡されたら、スクリプト自体がクラッシュせず「起動失敗」として報告することを確認する。
    it('reports a non-executable binary as a failed start, not a crash', () => {
      const noExec = writeFixture('fake-noexec.js', '#!/usr/bin/env node\n', {
        executable: false,
      });
      const result = runSmoke(noExec);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('failed to start');
    });
  },
);
