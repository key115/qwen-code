/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-stdio-supervisor.ts の launchManagedStdio()（stdio 型 MCP サーバーを
// 「ランチャー」経由で起動する起動記述を組み立てる関数。managed-mcp-runtime.ts から呼ばれる）の結合テスト。
// 実際に Node.js の子プロセスを起動し、ランチャーの stdin が閉じた／stdin を握るプロセスが死んだ／
// パイプが詰まった（バックプレッシャー）状態で死んだ、のいずれでも、MCP サーバーとその子孫プロセスが
// 確実に回収（reap）されてゾンビ・孤児プロセスが残らないことを検証する。POSIX 専用（Windows はスキップ）。

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { launchManagedStdio } from './managed-stdio-supervisor.js';

// 【補足】以下は `node -e` で実行する小さなスクリプト群（String.raw はエスケープを解釈しない
// テンプレートリテラル）。SERVER は子孫プロセスを 1 つ起動し、自分と子孫の PID を PIDS ファイルに書いて
// 待機し続ける偽の MCP サーバー。stdin を resume() して読み続ける。
const SERVER = String.raw`
const { spawn } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const descendant = spawn(
  process.execPath,
  ['-e', 'setInterval(() => {}, 1000)'],
  { stdio: 'inherit' },
);
writeFileSync(
  process.env.PIDS,
  JSON.stringify({ server: process.pid, descendant: descendant.pid }),
);
setInterval(() => {}, 1000);
process.stdin.resume();
`;

// 【補足】WORKER は Runtime ワーカーの代役。SPEC（launchManagedStdio の戻り値）に従ってランチャーを
// 起動し、その stdin パイプを保持したまま待機する。ランチャーの PID を LAUNCHER_PID ファイルに書く。
const WORKER = String.raw`
const { spawn } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const spec = JSON.parse(process.env.SPEC);
const launcher = spawn(spec.executable, spec.args, {
  env: spec.env,
  stdio: ['pipe', 'ignore', 'ignore'],
});
writeFileSync(process.env.LAUNCHER_PID, String(launcher.pid));
setInterval(() => {}, 1000);
`;

// 【補足】BACKPRESSURE_SERVER は stdin を一切読まない偽サーバー（パイプが詰まる状況を作る）。
const BACKPRESSURE_SERVER = String.raw`
const { spawn } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const descendant = spawn(
  process.execPath,
  ['-e', 'setInterval(() => {}, 1000)'],
  { stdio: 'inherit' },
);
writeFileSync(
  process.env.PIDS,
  JSON.stringify({ server: process.pid, descendant: descendant.pid }),
);
setInterval(() => {}, 1000);
`;

// 【補足】BACKPRESSURE_WORKER はランチャーの stdin に 64 KiB × 32 回（2 MiB）書き込んでパイプを
// 詰まらせ、500ms 後に自分自身を SIGKILL する（ワーカーの異常終了を再現）。
const BACKPRESSURE_WORKER = String.raw`
const { spawn } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const spec = JSON.parse(process.env.SPEC);
const launcher = spawn(spec.executable, spec.args, {
  env: spec.env,
  stdio: ['pipe', 'ignore', 'ignore'],
});
launcher.stdin.on('error', () => undefined);
writeFileSync(process.env.LAUNCHER_PID, String(launcher.pid));
const payload = Buffer.alloc(64 * 1024, 'x');
for (let index = 0; index < 32; index++) launcher.stdin.write(payload);
setTimeout(() => process.kill(process.pid, 'SIGKILL'), 500);
`;

// 【補足】テストごとの一時ディレクトリ。PID ファイルの置き場所として使い、afterEach で削除する。
const directories: string[] = [];

function directory(): string {
  const created = mkdtempSync(join(tmpdir(), 'qwen-stdio-'));
  directories.push(created);
  return created;
}

// 【補足】シグナル 0 でプロセスの存在を確認する（例外が出れば存在しない、または権限なし）。
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// 【補足】条件が真になるまで 25ms 間隔でポーリングし、タイムアウト（既定 10 秒）で例外を投げる簡易版 waitFor。
async function waitFor(
  assertion: () => boolean,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (assertion()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('condition did not settle');
}

function readPids(path: string): { server: number; descendant: number } {
  return JSON.parse(readFileSync(path, 'utf8')) as {
    server: number;
    descendant: number;
  };
}

// 【補足】テストが失敗してもプロセスが残らないよう、記録された PID（サーバー・子孫・ランチャー）を
// SIGKILL してから一時ディレクトリを削除する。既に終了している場合の例外は無視する。
afterEach(() => {
  for (const path of directories.splice(0)) {
    try {
      const pids = readPids(join(path, 'pids.json'));
      for (const pid of [pids.server, pids.descendant]) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // The case already reaped it.
          // テストケース側で既に回収済み。
        }
      }
    } catch {
      // A case failed before the server recorded its pids.
      // サーバーが PID を記録する前にテストケースが失敗した。
    }
    try {
      const launcherPid = Number(
        readFileSync(join(path, 'launcher.pid'), 'utf8'),
      );
      try {
        process.kill(launcherPid, 'SIGKILL');
      } catch {
        // The launcher already exited.
        // ランチャーは既に終了している。
      }
    } catch {
      // The case failed before the worker recorded the launcher pid.
      // ワーカーがランチャーの PID を記録する前にテストケースが失敗した。
    }
    rmSync(path, { recursive: true, force: true });
  }
});

describe.skipIf(process.platform === 'win32')(
  'managed stdio supervisor',
  () => {
    // 【補足】テスト自身がランチャーを起動し、stdin を end()（EOF）するとサーバーと子孫が両方とも
    // 終了することを検証。MCP トランスポートが正常に閉じたケースに相当する。
    it('reaps the server and its descendants when stdin closes', async () => {
      const root = directory();
      const pidsFile = join(root, 'pids.json');
      const launch = launchManagedStdio(process.execPath, ['-e', SERVER], {
        PATH: process.env['PATH'] ?? '',
        PIDS: pidsFile,
      });
      const launcher = spawn(launch.executable, launch.args, {
        env: launch.env,
        stdio: ['pipe', 'ignore', 'ignore'],
      });
      await waitFor(() => existsSync(pidsFile));
      const pids = readPids(pidsFile);
      expect(alive(pids.server)).toBe(true);
      expect(alive(pids.descendant)).toBe(true);

      launcher.stdin.end();

      await waitFor(() => !alive(pids.server) && !alive(pids.descendant));
      expect(alive(pids.server)).toBe(false);
      expect(alive(pids.descendant)).toBe(false);
      launcher.kill('SIGKILL');
    });

    // 【補足】ランチャーの stdin を保持するワーカー役を SIGKILL（後始末ハンドラーが動かない強制終了）
    // した場合でも、パイプが閉じることでサーバー・子孫・ランチャー自身がすべて終了することを検証。
    it('reaps when the process holding stdin dies', async () => {
      const root = directory();
      const pidsFile = join(root, 'pids.json');
      const launcherPidFile = join(root, 'launcher.pid');
      const launch = launchManagedStdio(process.execPath, ['-e', SERVER], {
        PATH: process.env['PATH'] ?? '',
        PIDS: pidsFile,
      });
      const worker = spawn(process.execPath, ['-e', WORKER], {
        env: {
          PATH: process.env['PATH'] ?? '',
          SPEC: JSON.stringify(launch),
          LAUNCHER_PID: launcherPidFile,
        },
        stdio: ['ignore', 'ignore', 'ignore'],
      });
      await waitFor(() => existsSync(pidsFile));
      const pids = readPids(pidsFile);

      // The worker owns the launcher's stdin. Killing it without any handler
      // is the SIGKILL a dead Runtime worker produces.
      // ワーカーがランチャーの stdin を所有している。何のハンドラーも動かさずにワーカーを
      // kill することは、死んだ Runtime ワーカーが生む SIGKILL と同じ状況である。
      worker.kill('SIGKILL');

      await waitFor(() => !alive(pids.server) && !alive(pids.descendant));
      expect(alive(pids.server)).toBe(false);
      expect(alive(pids.descendant)).toBe(false);
      await waitFor(() => existsSync(launcherPidFile));
      const launcherPid = Number(readFileSync(launcherPidFile, 'utf8'));
      await waitFor(() => !alive(launcherPid));
    });

    // 【補足】stdin パイプが未読データで詰まった状態でワーカー役が自滅しても、パイプの排出（drain）を
    // 待たずに回収されることを検証（ランチャーが書き込み待ちでブロックしてハングしないこと）。
    it('reaps under stdin backpressure when the stdin holder dies', async () => {
      const root = directory();
      const pidsFile = join(root, 'pids.json');
      const launcherPidFile = join(root, 'launcher.pid');
      const launch = launchManagedStdio(
        process.execPath,
        ['-e', BACKPRESSURE_SERVER],
        { PATH: process.env['PATH'] ?? '', PIDS: pidsFile },
      );
      spawn(process.execPath, ['-e', BACKPRESSURE_WORKER], {
        env: {
          PATH: process.env['PATH'] ?? '',
          SPEC: JSON.stringify(launch),
          LAUNCHER_PID: launcherPidFile,
        },
        stdio: ['ignore', 'ignore', 'ignore'],
      });
      await waitFor(() => existsSync(pidsFile));
      const pids = readPids(pidsFile);

      // The worker fills the launcher's stdin while the server never reads,
      // then SIGKILLs itself. Reaping must not wait for the pipe to drain.
      // ワーカーは、サーバーが一切読まないランチャーの stdin を埋め尽くしてから自分を SIGKILL する。
      // 回収はパイプの排出を待ってはならない。
      await waitFor(() => !alive(pids.server) && !alive(pids.descendant));
      expect(alive(pids.server)).toBe(false);
      expect(alive(pids.descendant)).toBe(false);
      await waitFor(() => existsSync(launcherPidFile));
      const launcherPid = Number(readFileSync(launcherPidFile, 'utf8'));
      await waitFor(() => !alive(launcherPid));
    });
  },
);
