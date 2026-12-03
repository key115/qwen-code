/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: detachedProcessGuard.ts（デタッチ子プロセスの「後始末係」）のテスト。
// 背景: シェルツール（utils/Shell.ts）やフック（hooks/hookRunner.ts）は、コマンドを
// detached: true（独立したプロセスグループ = PGID のリーダー）で起動する。IDE が CLI を強制終了した場合などは
// 終了時の後片付けコードが動かず、これらの子プロセスが孤児として残ってしまう。
// 仕組み:
//   1. prepareDetachedProcessGuard() が別の Node プロセス（ガード）を起動し、stdin をパイプでつなぐ
//   2. guardDetachedProcess(child) がガードに "+<PID>\n" を送り、プロセスグループを登録する
//      （子の close 時は "-<PID>\n" を送り、グループの再確認だけを頼む）
//   3. 親（CLI）が死ぬとパイプが閉じ、ガードの stdin に 'end' が来る → 登録グループ全体に SIGKILL
// 誤って無関係なプロセスを殺さないよう、ガードは `ps` で「PID + 開始時刻」を記録して同一性を確認する。
// POSIX 専用機能なので、実プロセスを使うテストは Windows ではスキップする（it.skipIf）。
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import {
  DETACHED_PROCESS_GUARD_SOURCE,
  guardDetachedProcess,
  prepareDetachedProcessGuard,
  enableDetachedProcessGuard,
  stopDetachedProcessGuard,
  drainDetachedProcessGuard,
} from './detachedProcessGuard.js';

// 【補足】各テスト後にガードを停止・回収し、テストで起動した子プロセスのグループ（-PID で指定）を確実に強制終了する。
// テストが失敗しても実プロセスが残り続けないための後片付け。
const children: ChildProcess[] = [];
afterEach(async () => {
  await drainDetachedProcessGuard();
  for (const child of children.splice(0)) {
    if (child.pid) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already exited （既に終了済み） */ }
    }
  }
});

// 【補足】登録した owned だけが回収され、登録していない unrelated は影響を受けないことを確認する。
// stopDetachedProcessGuard() はガードの stdin を閉じる＝「親が消えた」状態を模擬する。
// owned は SIGKILL で終了（終了コード null、シグナル SIGKILL）、unrelated は生存したまま。
it.skipIf(process.platform === 'win32')('reaps registered groups on owner pipe loss and leaves other groups alone', async () => {
  enableDetachedProcessGuard();
  prepareDetachedProcessGuard();
  const owned = spawn(process.execPath, ['--eval', 'setInterval(() => {}, 1000)'], {
    detached: true, stdio: 'pipe',
  });
  const unrelated = spawn(process.execPath, ['--eval', 'setInterval(() => {}, 1000)'], {
    detached: true, stdio: 'pipe',
  });
  children.push(owned, unrelated);
  guardDetachedProcess(owned);
  const exited = once(owned, 'exit');
  stopDetachedProcessGuard();
  const [code, signal] = await exited;
  expect(code).toBeNull();
  expect(signal).toBe('SIGKILL');
  expect(unrelated.exitCode).toBeNull();
  expect(unrelated.signalCode).toBeNull();
}, 5000);

// 【補足】`sleep 30 >/dev/null 2>&1 &` のように出力をリダイレクトしてバックグラウンド起動した孫プロセスは、
// シェル自体が終了（close）した後も同じプロセスグループで動き続ける。
// シェルの close で「グループ終了」とみなしてはいけない（ユーザーのバックグラウンドジョブを早く殺してしまう）こと、
// そして親（CLI）が終了したときには回収されることを確認する。
// 'sleep 1.2; ' 付きのケースは、ガードの定期スナップショット（1 秒間隔）をまたいで
// シェル（グループリーダー）→ 孫プロセスへ引き継がれる状況を再現する。
// stopDetachedProcessGuard() を 2 回呼ぶのは、2 回目が無害（冪等）であることの確認も兼ねる。
it.skipIf(process.platform === 'win32').each(['', 'sleep 1.2; '])('keeps redirected background children registered after their shell closes (%s)', async (prefix) => {
  enableDetachedProcessGuard();
  prepareDetachedProcessGuard();
  const shell = spawn('/bin/sh', ['-c', prefix + 'sleep 30 >/dev/null 2>&1 & echo $!'], {
    detached: true, stdio: 'pipe',
  });
  children.push(shell);
  guardDetachedProcess(shell);
  let output = '';
  shell.stdout!.on('data', (chunk) => { output += chunk; });
  await once(shell, 'close');
  const pid = Number(output.trim());
  expect(pid).toBeGreaterThan(1);
  // Shell 退出不能提前杀掉任务；到应用退出时才回收。
  // シェルが終了しても、そのタスクを先に殺してはならない。アプリ終了時に初めて回収する。
  // （process.kill(pid, 0) はシグナルを送らずに存在確認だけする。存在しなければ例外になる）
  expect(() => process.kill(pid, 0)).not.toThrow();
  stopDetachedProcessGuard();
  stopDetachedProcessGuard();
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 5000 });
});

// 【補足】最も現実に近いシナリオ: 親（owner）が stop を呼ぶ間もなく SIGKILL で殺された場合。
// 手順:
//   1. owner として別の Node プロセスを起動。その中でガードを起動し、シェル経由で孫プロセス（sleep 30）を作り登録する
//   2. owner は {shell, child} の PID を JSON で標準出力に書く → テスト側で受け取る
//   3. 孫プロセスの生存を確認してから owner を SIGKILL
//   4. owner が死ぬとガードへのパイプが閉じ、ガードが孫プロセスを回収する → 孫が消えることを待って確認
// テンプレートリテラル内の `\\n` は、生成されるスクリプト中で改行エスケープ `\n` になるよう二重にしている。
it.skipIf(process.platform === 'win32')('reaps background children when the owner disappears without calling stop', async () => {
  const owner = spawn(process.execPath, ['--input-type=module', '--eval', `
    import { spawn } from 'node:child_process';
    const guard = spawn(process.execPath, ['--eval', ${JSON.stringify(DETACHED_PROCESS_GUARD_SOURCE)}], { stdio: ['pipe', 'ignore', 'ignore'], detached: true });
    const shell = spawn('/bin/sh', ['-c', 'sleep 30 >/dev/null 2>&1 & echo $!'], { stdio: 'pipe', detached: true });
    guard.stdin.write('+' + shell.pid + '\\n');
    let output = '';
    shell.stdout.on('data', chunk => output += chunk);
    shell.once('close', () => {
      guard.stdin.write('-' + shell.pid + '\\n');
      process.stdout.write(JSON.stringify({ shell: shell.pid, child: Number(output.trim()) }) + '\\n');
    });
    setInterval(() => {}, 1000);
  `], { detached: true, stdio: 'pipe' });
  children.push(owner);
  let output = '';
  owner.stdout!.on('data', (chunk) => { output += chunk; });
  await vi.waitFor(() => expect(output).toContain('\n'), { timeout: 5000 });
  const { shell, child } = JSON.parse(output.trim()) as { shell: number; child: number };
  try {
    expect(() => process.kill(child, 0)).not.toThrow();
    const exited = once(owner, 'exit');
    owner.kill('SIGKILL');
    await exited;
    await vi.waitFor(() => expect(() => process.kill(child, 0)).toThrow(), { timeout: 5000 });
  } finally {
    try { process.kill(-shell, 'SIGKILL'); } catch { /* already reaped （既に回収済み） */ }
  }
});

it.each(['reused pid', 'missing group', 'snapshot failure'])('does not kill an unverified group: %s', async (scenario) => {
  // 跑同一份守护脚本，只替换进程快照来源；无需制造真实 PID 复用。
  // 本物と同じガードスクリプトを動かし、プロセス一覧（スナップショット）の取得元だけを差し替える。
  // 実際に PID の再利用を起こす必要はない。
  // 【補足】安全性の検証: 同一性を確認できないプロセスグループには決して SIGKILL を送らないこと。
  //   - 'reused pid': 同じ PID だが開始時刻が違う（＝ OS が PID を別プロセスに再利用した）
  //   - 'missing group': グループが一覧から消えた
  //   - 'snapshot failure': `ps` コマンド自体が失敗した（確認できないなら殺さない）
  // 仕組み: ガードのソース文字列を new Function で関数化し、process / setInterval / clearInterval と
  // child_process の import を偽物に置き換えて同一プロセス内で実行する。
  // ps の出力行は「PID PGID 開始時刻」形式。最初は PID 100（リーダー）と 101 の 2 行。
  let rows = '100 100 Fri Oct 16 12:00:00 2026\n101 100 Fri Oct 16 12:00:01 2026\n';
  const read = vi.fn(() => rows);
  const stdin = Object.assign(new EventEmitter(), { setEncoding: vi.fn() });
  const kill = vi.fn();
  const clear = vi.fn();
  const run = new Function('process', 'setInterval', 'clearInterval', 'loadModule',
    DETACHED_PROCESS_GUARD_SOURCE.replace("import('node:child_process')", 'loadModule()'));
  run({ stdin, env: {}, kill }, () => ({ unref() {} }), clear, async () => ({ execFileSync: read }));
  await vi.waitFor(() => expect(stdin.listenerCount('data')).toBe(1));
  stdin.emit('data', '+100\n');
  rows = '101 100 Fri Oct 16 12:00:01 2026\n';
  stdin.emit('data', '-100\n');
  if (scenario === 'snapshot failure') read.mockImplementation(() => { throw new Error('ps unavailable'); });
  else rows = scenario === 'reused pid' ? '101 100 Fri Oct 16 13:00:00 2026\n' : '';
  // 迟到的 Shell close 同样不能重新认领复用的编号。
  // 遅れて届いたシェルの close（"-100"）でも、再利用された番号を再び自分のものとして登録してはならない。
  // 【補足】最後に stdin の 'end'（親の消失）を発生させ、kill が一度も呼ばれず、
  // 定期タイマーの停止（clearInterval）だけが 1 回行われることを確認する。
  stdin.emit('data', '-100\n');
  stdin.emit('end');
  expect(kill).not.toHaveBeenCalled();
  expect(clear).toHaveBeenCalledOnce();
});
