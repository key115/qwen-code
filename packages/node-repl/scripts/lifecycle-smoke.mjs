/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// Verifies the server (and its kernel child) shut down when the MCP host closes
// stdin — the way a stdio host signals exit. Run after `npm run build`.
//
// 日本語
// MCP ホストが stdin を閉じたとき（stdio 方式のホストが終了を伝える方法）に、サーバーと
// その子プロセスであるカーネルが終了することを確認する。`npm run build` の後に実行する。
// 【補足】手順: サーバーを起動 → initialize と js ツール呼び出しを JSON-RPC で直接送る →
// カーネル子プロセスの存在を pgrep で確認 → stdin を閉じる → 8 秒以内の終了と子プロセスの消滅を確認。
// pgrep を使うため Unix 系 OS 前提。ホスト終了後にカーネルが孤児プロセスとして残らないことの回帰確認。
import { spawn, execSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const entry = path.join(here, '..', 'dist', 'index.js');

const server = spawn(process.execPath, [entry], {
  stdio: ['pipe', 'pipe', 'inherit'],
  cwd: path.join(here, '..'),
});

// 【補足】MCP の stdio トランスポートは改行区切りの JSON-RPC メッセージ。
const send = (obj) => server.stdin.write(JSON.stringify(obj) + '\n');
const kernelChildren = () => {
  try {
    return execSync(`pgrep -P ${server.pid}`, { encoding: 'utf8' })
      .trim()
      .split('\n')
      .filter(Boolean);
  } catch {
    return [];
  }
};

let failures = 0;
const check = (label, cond, detail) => {
  console.log(
    `${cond ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`,
  );
  if (!cond) failures++;
};

send({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'lifecycle', version: '1' },
  },
});
send({ jsonrpc: '2.0', method: 'notifications/initialized' });
send({
  jsonrpc: '2.0',
  id: 2,
  method: 'tools/call',
  params: { name: 'js', arguments: { code: 'nodeRepl.write("up");' } },
});

// 【補足】id:2（js ツール呼び出し）の応答が来るまで待つ。この時点でカーネルが起動済みになっている。
await new Promise((resolve) => {
  let buf = '';
  server.stdout.on('data', (c) => {
    buf += c.toString();
    if (buf.includes('"id":2')) resolve();
  });
});

const before = kernelChildren();
check('kernel child spawned', before.length > 0, `pids=${before.join(',')}`);

// Close stdin — this is how a stdio MCP host signals shutdown.
// stdin を閉じる。stdio 方式の MCP ホストはこれで終了を伝える。
server.stdin.end();

const exited = await new Promise((resolve) => {
  const timer = setTimeout(() => resolve(false), 8000);
  server.once('exit', () => {
    clearTimeout(timer);
    resolve(true);
  });
});
check('server exits on stdin EOF', exited);

// 【補足】少し待ってから、kill(pid, 0)（シグナルを送らず存在確認だけ行う）でカーネルが残っていないか調べる。
await new Promise((r) => setTimeout(r, 500));
const stillAlive = before.filter((pid) => {
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch {
    return false;
  }
});
check(
  'kernel child reaped',
  stillAlive.length === 0,
  `alive=${stillAlive.join(',') || 'none'}`,
);

if (!exited) server.kill('SIGKILL');
console.log(
  failures === 0 ? '\nLIFECYCLE SMOKE PASSED' : `\n${failures} FAILED`,
);
process.exit(failures === 0 ? 0 : 1);
