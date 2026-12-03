/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// pid-descendants.ts の listDescendantPids()（あるプロセスの子孫 PID を列挙）と
// sigtermPids()（PID 群へまとめて SIGTERM を送る）を検証するテスト。
// これらは MCP サーバーのプロセス停止時（mcp-pool-entry.ts / mcp-client-manager.ts）に
// `npx` 等の孫プロセスを取り残さないために使われるので、入力検証・例外の握りつぶし・
// 実際のプロセスツリー列挙をそれぞれ確認している。
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { listDescendantPids, sigtermPids } from './pid-descendants.js';

describe('pid-descendants', () => {
  // 【補足】不正な PID（0・負数・小数・NaN）を渡しても例外を投げず空配列を返すことを確認する。
  // PID 0 や負数は process.kill では「プロセスグループ全体」を意味するため、誤って列挙・kill しないための防御。
  describe('listDescendantPids (input validation)', () => {
    it('returns [] for non-positive pid', async () => {
      expect(await listDescendantPids(0)).toEqual([]);
      expect(await listDescendantPids(-1)).toEqual([]);
    });

    it('returns [] for non-integer pid', async () => {
      expect(await listDescendantPids(1.5)).toEqual([]);
      expect(await listDescendantPids(Number.NaN)).toEqual([]);
    });

    // 【補足】子を持たないプロセスの子孫は空であることを確認する。
    // テストプロセス自身ではなく、sleep するだけの node 子プロセスを起動して「葉」として使う。
    it('returns [] for a pid with no children (current test process leaf)', async () => {
      // Keep the sample alive through Windows CIM snapshot startup latency.
      // （訳）Windows の CIM スナップショット取得は起動に時間がかかるので、その間もサンプルプロセスが生きているよう 30 秒待機させておく。
      const child = spawn(
        process.execPath,
        ['-e', 'setTimeout(() => {}, 30000)'],
        {
          stdio: 'ignore',
        },
      );
      try {
        // 【補足】once(child, 'spawn') は 'spawn' イベントを 1 回待つ Promise を返す（Node.js の events.once）。
        // これで子プロセスの起動完了＝PID 確定まで待ってから検証する。
        await once(child, 'spawn');
        if (child.pid === undefined) {
          throw new Error('child pid unavailable after spawn');
        }

        const descendants = await listDescendantPids(child.pid);
        expect(descendants).toEqual([]);
      } finally {
        // 【補足】finally で必ず強制終了し、テスト後にプロセスが残らないようにする（Java の try-finally と同じ）。
        child.kill('SIGKILL');
      }
    }, 10_000);
  });

  // 【補足】sigtermPids() の戻り値は「シグナル送信に成功した PID 数」。
  describe('sigtermPids', () => {
    it('returns 0 for empty input', () => {
      expect(sigtermPids([])).toBe(0);
    });

    // 【補足】既に終了済みのプロセスに kill すると ESRCH エラーになるが、停止処理中は普通に起こるので
    // 例外を外に出さず無視することを確認する。process.kill をスパイ（vi.spyOn）で置き換え、実プロセスには送らない。
    it('tolerates already-exited pids (ESRCH swallowed)', () => {
      const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
        throw Object.assign(new Error('No such process'), { code: 'ESRCH' });
      });
      try {
        expect(sigtermPids([999999, 999998])).toBe(0);
        expect(kill).toHaveBeenCalledTimes(2);
        expect(kill).toHaveBeenNthCalledWith(1, 999999, 'SIGTERM');
        expect(kill).toHaveBeenNthCalledWith(2, 999998, 'SIGTERM');
      } finally {
        kill.mockRestore();
      }
    });
  });

  // Cross-platform integration test: spawn a wrapper that itself
  // spawns a child, verify listDescendantPids finds both levels.
  //
  // 日本語
  // クロスプラットフォームの結合テスト: 子を起動するラッパープロセスを起動し、
  // listDescendantPids が両方の階層を見つけられることを確認する。
  // F2（#4175 コミット 6 のレビュー修正）:
  // 修正前は `CI === '1'` のときスキップしていた（最小構成の CI ランナーには pgrep が無いことがあるため）。
  // 修正後はスナップショット取得に `ps -A -o pid=,ppid=`（POSIX 標準で、distroless 以外の Linux/macOS なら必ずある）を
  // 使うので、スキップは Windows のみ残した。スナップショット失敗時の PID ごとの pgrep フォールバックは
  // まれな BusyBox v1.28 未満のケース向けで、ここではテストしない。
  // 【補足】describe の第 2 引数 `{ skip: ... }` は vitest のテストオプションで、条件が true ならブロックごとスキップする。
  // F2 (#4175 commit 6 review fix — wenshao R10 / R23 T7 / PR A):
  // Pre-fix gate skipped on `CI === '1'` (pgrep not always available
  // on minimal CI runners). Post-fix the snapshot path uses
  // `ps -A -o pid=,ppid=` (POSIX standard, available on every
  // non-distroless Linux/macOS), so we keep only the Windows skip;
  // the snapshot's per-pid pgrep fallback covers the rare BusyBox
  // <v1.28 case but isn't tested here.
  describe(
    'integration: spawn-and-enumerate',
    { skip: process.platform === 'win32' },
    () => {
      it('enumerates one level of children via process-tree snapshot', async () => {
        // Parent process spawns a node child with `--eval` that sleeps.
        // Use spawn directly so we control the lifecycle.
        // （訳）親プロセス（/bin/sh）が sleep するだけの node 子プロセスを `-e` 付きで起動する。
        // ライフサイクルを自分で制御できるよう spawn を直接使う。
        // 【補足】`& wait` でシェルは node をバックグラウンド起動して終了を待つので、node はシェルの子として存在し続ける。
        const parent = spawn('/bin/sh', [
          '-c',
          'node -e "setTimeout(() => {}, 5000)" & wait',
        ]);
        try {
          // Give the shell time to spawn the node grandchild.
          // （訳）シェルが node（テストから見ると孫）を起動するまで少し待つ。
          await new Promise((r) => setTimeout(r, 500));
          const descendants = await listDescendantPids(parent.pid!);
          // 【補足】`parent.pid!` の `!` は非 null アサーション（TypeScript 構文）。pid が undefined でないとコンパイラに伝えるだけで実行時チェックはしない。
          // We expect at least one descendant (the `node` process
          // spawned by the shell).
          // （訳）少なくとも 1 つの子孫（シェルが起動した `node` プロセス）が見つかるはず。
          expect(descendants.length).toBeGreaterThanOrEqual(1);
        } finally {
          try {
            parent.kill('SIGKILL');
          } catch {
            /* already dead */
            // （訳）既に終了している
          }
        }
      }, 10_000);
    },
  );
});
