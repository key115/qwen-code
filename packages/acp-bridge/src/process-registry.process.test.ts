/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: process-registry.ts の ProcessRegistry / TrackedChild を、モックではなく
// 「実際の OS プロセスのツリー」で検証する結合テスト（ファイル名の .process.test.ts はそのため）。
// - 本体は、デーモンが起動する ACP 子プロセスとその子孫を、シャットダウン時に確実に終了させる
//   レジストリ（spawnChannel.ts などが attach し、packages/cli/src/serve/run-qwen-serve.ts が
//   shutdown/killAllSync を呼ぶ）。
// - テストでは node -e で次のツリーを作る:
//     ルート（自身のプロセスグループのリーダー。SIGTERM を無視）
//     ├─ ordinary: 通常の子（ルートと同じプロセスグループ）
//     └─ detached: detached: true の子（別のプロセスグループ。SIGTERM を無視）
//   ルートは 2 つの子の PID を JSON 1 行で stdout に出す。
// - POSIX のプロセスグループとシグナル（kill(-pgid)）に依存するため、Windows ではスキップする。
import { spawn, type ChildProcess } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { ProcessRegistry } from './process-registry.js';

// 【補足】ルートが報告する 2 つの子孫の PID。
interface TreePids {
  ordinary: number;
  detached: number;
}

// 【補足】葉（子孫）プロセスのスクリプト。SIGTERM を無視し、setInterval でイベントループを生かし
// 続けるので、SIGKILL でしか終了しない。猶予付き終了から SIGKILL への格上げを確かめるため。
const LEAF_SCRIPT = `
process.on('SIGTERM', () => {});
setInterval(() => {}, 1000);
`;

// 【補足】ルートプロセスのスクリプト（テンプレートリテラル内は子プロセスで実行されるコード）。
// ordinary と detached の 2 つの子を起動し、detached は unref() して親の終了を妨げないようにした上で、
// 両者の PID を 1 行の JSON で stdout に書き出す。ルート自身も SIGTERM を無視して生き続ける。
const ROOT_SCRIPT = `
const { spawn } = require('node:child_process');
const leafScript = ${JSON.stringify(LEAF_SCRIPT)};
const ordinary = spawn(process.execPath, ['-e', leafScript], { stdio: 'ignore' });
const detached = spawn(process.execPath, ['-e', leafScript], {
  detached: true,
  stdio: 'ignore',
});
detached.unref();
process.stdout.write(JSON.stringify({ ordinary: ordinary.pid, detached: detached.pid }) + '\\n');
process.on('SIGTERM', () => {});
setInterval(() => {}, 1000);
`;

// 【補足】ルートだけが 100ms 後に自発的に終了する版（子孫を残したまま「予期せず」終了する状況の再現）。
const ROOT_EXITS_FIRST_SCRIPT = `${ROOT_SCRIPT}
setTimeout(() => process.exit(0), 100);
`;

// 【補足】ルートを detached: true で起動し、自身のプロセスグループのリーダーにする（本番の
// spawnChannel.ts も POSIX では detached で起動し、ownsProcessTree の前提を満たしている）。
// stdout は PID 受け取りのため pipe、stderr はデバッグ用にテストの stderr へ引き継ぐ。
function spawnTree(script = ROOT_SCRIPT): ChildProcess {
  return spawn(process.execPath, ['-e', script], {
    detached: true,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
}

// 【補足】ルートの stdout から最初の 1 行（PID の JSON）を読み取る。行が届く前にルートが終了したら
// reject する。どちらの場合も cleanup() でリスナーを外し、イベントリスナーのリークを防ぐ。
async function readTreePids(child: ChildProcess): Promise<TreePids> {
  const stdout = child.stdout;
  if (!stdout) throw new Error('test child stdout is unavailable');
  stdout.setEncoding('utf8');
  return await new Promise((resolve, reject) => {
    let buffered = '';
    const onData = (chunk: string) => {
      buffered += chunk;
      const newline = buffered.indexOf('\n');
      if (newline < 0) return;
      cleanup();
      resolve(JSON.parse(buffered.slice(0, newline)) as TreePids);
    };
    const onExit = () => {
      cleanup();
      reject(new Error('test root exited before reporting descendants'));
    };
    const cleanup = () => {
      stdout.off('data', onData);
      child.off('exit', onExit);
    };
    stdout.on('data', onData);
    child.once('exit', onExit);
  });
}

// 【補足】シグナル 0 を送ってプロセスの存在を確認する（実際には何も送らない慣例）。ESRCH なら
// 存在しない。それ以外のエラー（EPERM: 権限なし等）は「存在はする」とみなす。
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

// 【補足】expect.poll で最大 3 秒間ポーリングし、プロセスが消えるのを待つ。
async function waitForGone(pid: number): Promise<void> {
  await expect.poll(() => isAlive(pid), { timeout: 3_000 }).toBe(false);
}

function forceKill(target: number): void {
  try {
    process.kill(target, 'SIGKILL');
  } catch {
    // The test or implementation already reaped it.
    // 日本語訳: テストまたは実装が既に回収（終了）済み。
  }
}

// 【補足】テストの成否にかかわらず、テスト用プロセスを残さないための後始末。負の PID（-pid）は
// プロセスグループ全体への送信を意味する。ルートのグループ、detached のグループ、各プロセス単体の
// 順に SIGKILL し、消えるまで待つ（待ちの失敗は無視）。`.filter((pid): pid is number => ...)` は
// 型ガード付きのフィルターで、結果の配列型を (number | undefined)[] から number[] に絞り込む。
async function cleanupTree(rootPid: number, tree?: TreePids): Promise<void> {
  forceKill(-rootPid);
  if (tree) {
    forceKill(-tree.detached);
    forceKill(tree.ordinary);
    forceKill(tree.detached);
  }
  forceKill(rootPid);
  await Promise.all(
    [rootPid, tree?.ordinary, tree?.detached]
      .filter((pid): pid is number => pid !== undefined)
      .map((pid) => waitForGone(pid).catch(() => {})),
  );
}

// 【補足】describe.skipIf(条件) は条件が真のとき describe 全体をスキップする vitest の API。
describe.skipIf(process.platform === 'win32')(
  'ProcessRegistry real process trees',
  () => {
    // 【補足】terminate()（猶予付き終了）の検証。ルートも子孫も SIGTERM を無視するので、猶予
    // （TERM_GRACE_MS = 5 秒）後に SIGKILL へ格上げされる。シグナルで殺されたルートは「不正終了」
    // なので terminate() は 'exited uncleanly during shutdown' で reject されるが、ps で把握した
    // detached（別グループ）の子孫も含めて全員が消えることを確認する。格上げを待つため
    // タイムアウトを 15 秒に延ばしている。
    it('reaps ordinary and detached descendants after graceful escalation', async () => {
      const child = spawnTree();
      const rootPid = child.pid;
      if (!rootPid) throw new Error('test root has no pid');
      const tracked = new ProcessRegistry()
        .reserve()
        .attach(child, { ownsProcessTree: true });
      let tree: TreePids | undefined;
      try {
        tree = await readTreePids(child);

        await expect(tracked.terminate()).rejects.toThrow(
          'exited uncleanly during shutdown',
        );

        await waitForGone(tree.ordinary);
        await waitForGone(tree.detached);
      } finally {
        await cleanupTree(rootPid, tree);
      }
    }, 15_000);

    // 【補足】killSync()（同期 ps で子孫グループを把握して即 SIGKILL）の検証。プロセス終了直前の
    // ような await できない場面用の経路でも、ルート・ordinary・detached がすべて消えることを確認する。
    it('reaps ordinary and detached descendants synchronously', async () => {
      const child = spawnTree();
      const rootPid = child.pid;
      if (!rootPid) throw new Error('test root has no pid');
      const tracked = new ProcessRegistry()
        .reserve()
        .attach(child, { ownsProcessTree: true });
      let tree: TreePids | undefined;
      try {
        tree = await readTreePids(child);

        tracked.killSync();

        await waitForGone(rootPid);
        await waitForGone(tree.ordinary);
        await waitForGone(tree.detached);
      } finally {
        await cleanupTree(rootPid, tree);
      }
    });

    // 【補足】terminate() を呼ぶ前にルートが自発的に終了した場合の検証。本体の handleRootExit() は
    // 既知のグループ（この時点ではルート自身のグループのみ。ps のスナップショットは取っていない）にだけ
    // SIGKILL を送る。そのため同じグループの ordinary は消えるが、別グループの detached は生き残る
    // （無関係かもしれないプロセスを推測で殺さない）。グループが消えた後はレジストリから外れ、
    // activeProcessCount が 0 になることも確認する。
    it('limits unexpected root-exit cleanup to the known root group', async () => {
      const child = spawnTree(ROOT_EXITS_FIRST_SCRIPT);
      const rootPid = child.pid;
      if (!rootPid) throw new Error('test root has no pid');
      const registry = new ProcessRegistry();
      const tracked = registry
        .reserve()
        .attach(child, { ownsProcessTree: true });
      let tree: TreePids | undefined;
      try {
        tree = await readTreePids(child);

        await tracked.exited;

        await waitForGone(tree.ordinary);
        expect(isAlive(tree.detached)).toBe(true);
        await expect
          .poll(() => registry.activeProcessCount, { timeout: 3_000 })
          .toBe(0);
      } finally {
        await cleanupTree(rootPid, tree);
      }
    }, 15_000);
  },
);
