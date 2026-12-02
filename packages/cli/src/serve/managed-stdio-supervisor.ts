/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: stdio 型 MCP サーバーを「ランチャー」経由で起動するための
// コマンド記述（実行ファイル・引数・環境変数）を組み立てる。ランチャーは独立したプロセスグループで
// サーバーを起動し、ワーカーが死んだときにサーバーのプロセスツリーごと確実に回収（reap）する。
// 呼び出し元: packages/cli/src/serve/managed-mcp-runtime.ts（stdio トランスポート生成時に launchManagedStdio()）。

// 【補足】StdioClientTransport に渡す起動情報。
export interface ManagedStdioLaunch {
  readonly executable: string;
  readonly args: string[];
  readonly env: Record<string, string>;
}

// The launcher owns the stdin pipe the MCP transport writes to. Keeping that
// read end here is what lets a server tree be reaped when the worker dies:
// a SIGKILL closes the pipe, the launcher sees EOF, and the whole process
// group goes with it. The server itself never receives the transport's
// stdin directly; it gets a pipe this launcher forwards. POSIX only: Windows
// keeps the SDK's cross-spawn transport so command shims still resolve.
//
// 日本語
// ランチャーは、MCP トランスポートが書き込む stdin パイプを所有する。その読み取り側をここで
// 保持していることこそが、ワーカー死亡時にサーバーツリーを回収できる理由である。SIGKILL で
// パイプが閉じるとランチャーが EOF を検知し、プロセスグループ全体を道連れにする。サーバー自身は
// トランスポートの stdin を直接受け取らず、このランチャーが転送するパイプを受け取る。POSIX 専用:
// Windows ではコマンドシム（.cmd 等）が解決できるよう SDK の cross-spawn トランスポートを使い続ける。
//
// 【補足】以下はテンプレート文字列（String.raw）で、`node --eval` に渡される CommonJS のスクリプト本体。
// 文字列内のコメントは実行時のスクリプトの一部なので、ここでは外側で処理内容を説明する:
// 1. argv から実行ファイルと JSON 引数、環境変数 QWEN_MANAGED_STDIO_COMMAND_ENV から本来の env を復元し、
//    `detached: true` で新しいプロセスグループとしてサーバーを起動する（stdout/stderr は継承）。
// 2. 自身の stdin を子の stdin に転送する。書き込みが詰まったら（write() が false）pause し、
//    'drain' で resume する（バックプレッシャー制御）。
// 3. stdin の end/close/error、SIGTERM/SIGINT、子の exit 後もグループが生存、のいずれかで reap() する。
//    reap(): 子の stdin を閉じ → 1 秒待ってまだ生きていれば SIGTERM → 300ms 後も生きていれば SIGKILL。
//    グループ生存確認は `process.kill(-pid, 0)`（負の pid でプロセスグループ宛て、シグナル 0 は存在確認のみ）。
// 4. 親（ワーカー）の pid が変わった（親が死んで再親付けされた）ことを 100ms 間隔で監視し、検知したら reap()。
//    `.unref()` によりこのタイマーだけではプロセスを生かし続けない。
const LAUNCHER = String.raw`
const { spawn } = require('node:child_process');
const [executable, argsJson] = process.argv.slice(1);
const args = JSON.parse(argsJson);
const env = JSON.parse(process.env.QWEN_MANAGED_STDIO_COMMAND_ENV || '{}');
const child = spawn(executable, args, {
  cwd: process.cwd(),
  env,
  stdio: ['pipe', 'inherit', 'inherit'],
  detached: true,
});
let reaping = false;
let finished = false;

function finish() {
  if (finished) return;
  finished = true;
  process.exit(0);
}

function groupAlive() {
  if (child.pid === undefined) return false;
  try {
    process.kill(-child.pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killGroup(signal) {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    // The group may have exited between the proof and the signal.
  }
}

function reap() {
  if (reaping) return;
  reaping = true;
  try {
    child.stdin.end();
  } catch {
    // The server already closed its stdin.
  }
  setTimeout(() => {
    if (!groupAlive()) return finish();
    killGroup('SIGTERM');
    setTimeout(() => {
      if (!groupAlive()) return finish();
      killGroup('SIGKILL');
      setTimeout(finish, 100);
    }, 300);
  }, 1000);
}

process.stdin.on('data', (chunk) => {
  try {
    if (!child.stdin.write(chunk)) {
      process.stdin.pause();
      child.stdin.once('drain', () => process.stdin.resume());
    }
  } catch {
    // A dead server ends the connection; the exit path reaps the group.
  }
});
process.stdin.on('end', reap);
process.stdin.on('close', reap);
process.stdin.on('error', reap);
child.stdin.on('error', () => undefined);
child.on('error', () => process.exit(1));
child.on('exit', () => {
  setTimeout(() => {
    if (groupAlive()) reap();
    else finish();
  }, 50);
});
process.on('SIGTERM', reap);
process.on('SIGINT', reap);

// A paused stdin pipe must not be the only liveness channel: check the
// parent separately so a dead worker reaps even under backpressure.
const parentPid = process.ppid;
setInterval(() => {
  if (process.ppid !== parentPid) reap();
}, 100).unref();
`;

/**
 * Wraps a stdio command so the whole server tree runs in its own process
 * group. The transport still speaks MCP to the command's stdin/stdout; the
 * launcher only forwards stdin and owns the exit path.
 *
 * 日本語
 * stdio コマンドをラップし、サーバーツリー全体を専用のプロセスグループで実行させる。トランスポートは
 * 引き続きコマンドの stdin/stdout と MCP で通信し、ランチャーは stdin の転送と終了経路だけを受け持つ。
 * 【補足】実行ファイルは現在の Node（process.execPath）で、`--eval` でランチャーを実行する。
 * ランチャー自体の env は PATH（と Windows 用の SYSTEMROOT）だけに絞り、サーバー用の本来の env は
 * JSON 文字列として QWEN_MANAGED_STDIO_COMMAND_ENV に詰めて渡す。
 */
export function launchManagedStdio(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): ManagedStdioLaunch {
  return {
    executable: process.execPath,
    args: [
      '--input-type=commonjs',
      '--eval',
      LAUNCHER,
      command,
      JSON.stringify([...args]),
    ],
    env: {
      PATH: env['PATH'] ?? '',
      ...(env['SYSTEMROOT'] ? { SYSTEMROOT: env['SYSTEMROOT'] } : {}),
      QWEN_MANAGED_STDIO_COMMAND_ENV: JSON.stringify(env),
    },
  };
}
