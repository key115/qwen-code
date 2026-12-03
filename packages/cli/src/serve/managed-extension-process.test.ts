/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChildProcess } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ManagedRuntimeLedger } from './managed-runtime-ledger.js';
import { ManagedExtensionProcessOwners } from './managed-extension-process.js';

// The Linux preread regressions below mock only the cgroup unit so a real
// child is spawned through the real start() attach path without a delegated
// cgroup root. Developer-mode tests never touch this module. The launch script
// is hoisted-mutable so the overflow case can write past the capture budget
// before acknowledging membership.
//
// 日本語
// 下の Linux 向け事前読み取り（preread）の回帰テストは cgroup ユニットだけをモックする。これにより、
// 委譲された cgroup ルートが無い環境でも、本物の start() のアタッチ経路を通して本物の子プロセスが起動される。
// developer モードのテストはこのモジュールに一切触れない。起動スクリプトは vi.hoisted で作った
// 書き換え可能な値にしてあり、溢れ（overflow）のケースでは、メンバーシップ（cgroup 参加）を通知する前に
// 捕捉予算を超えて書き込むよう差し替えられる。
// 【補足】このファイルの役割: managed-extension-process.ts の ManagedExtensionProcessOwners（拡張機能の
// 子プロセスを所有者単位で管理・停止する仕組み）のテスト。モードが OS 依存のため、多くのテストは
// it.skipIf で macOS（developer-process-group）または Linux（linux-cgroup）でだけ実行される。
// 【補足】既定スクリプトの動作: fd 3（親子間の制御パイプ）に 'joined\n' を書いて cgroup 参加済みを通知し、
// stdout/stderr に目印（sentinel）文字列を書き、setInterval で終了せずに待ち続ける。
const cgroupMock = vi.hoisted(() => ({
  script:
    "require('fs').writeSync(3,'joined\\n');process.stdout.write('stdout-sentinel');process.stderr.write('stderr-sentinel');setInterval(()=>{},1000)",
}));
// 【補足】HookCommandCgroup をモックし、launch() は「指定の実行ファイル（node）に -e で上のスクリプトを
// 渡す」だけにする（本物は cgroup に参加させるラッパーを挟む）。terminate 等は何もしないので、
// 子プロセスはテスト側で明示的に kill する必要がある。
vi.mock('@qwen-code/qwen-code-core/hooks/hook-command-cgroup.js', () => {
  const unit = {
    launch: (executable: string, _args: string[], env: NodeJS.ProcessEnv) => ({
      executable,
      args: ['-e', cgroupMock.script],
      env,
    }),
    terminate: async () => {},
    waitForEmpty: async () => true,
    remove: () => {},
  };
  return { HookCommandCgroup: { create: () => unit, attach: () => unit } };
});

// 【補足】テスト中に作った一時ディレクトリを記録し、各テスト後に splice(0)（配列を空にしつつ中身を取り出す）でまとめて削除する。
const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

describe('ManagedExtensionProcessOwners', () => {
  // 【補足】サポート外の環境では、黙って別モードに切り替えず 'unavailable' で失敗することを検証。
  // Linux 以外での linux-cgroup、および台帳（ledger）を渡さない developer-process-group は使えない。
  // 停止保証の弱いモードへ勝手に落ちると、拡張機能のプロセスを取りこぼす危険があるため。
  it('does not silently substitute developer mode on unsupported hosts', () => {
    if (process.platform !== 'linux')
      expect(
        () => new ManagedExtensionProcessOwners('linux-cgroup', {}),
      ).toThrow('unavailable');
    expect(
      () => new ManagedExtensionProcessOwners('developer-process-group', {}),
    ).toThrow('unavailable');
  });

  // 【補足】（macOS のみ）セッション 'a' に 2 つ、'b' に 1 つのプロセスを起動し、stopSession('a', 保持集合) で
  // 保持指定（retained、例: 設定変更後も使い続ける MCP サーバー）以外の 'a' のプロセスだけが止まることを検証。
  // 保持したプロセスと別セッション 'b' のプロセスは動き続け（exitCode が null）、hasLiveSessionOwners も
  // 保持集合を除外して判定できることを確認する。
  it.skipIf(process.platform !== 'darwin')(
    'stops changed Session owners while preserving retained MCP owners and sibling Sessions',
    async () => {
      const directory = await fs.mkdtemp(
        path.join(os.tmpdir(), 'extension-retained-'),
      );
      directories.push(directory);
      const ledger = ManagedRuntimeLedger.create({
        workFile: path.join(directory, 'ledger.json'),
        worker: {
          pid: process.pid,
          pgid: process.pid,
          incarnation: 'test',
          startedAt: Date.now(),
          groupOwned: false,
        },
      });
      const owners = new ManagedExtensionProcessOwners(
        'developer-process-group',
        { ledger, directory: path.join(directory, 'owners') },
      );
      const start = (sessionId: string) =>
        owners.start({
          sessionId,
          configRevision: 1,
          executable: process.execPath,
          args: ['-e', 'setInterval(()=>{},1000)'],
          env: {},
          cwd: directory,
        });
      try {
        const retained = await start('a');
        const changed = await start('a');
        const sibling = await start('b');
        const receipts = await owners.stopSession(
          'a',
          new Set([retained.ownerId]),
        );
        expect(receipts).toEqual([
          expect.objectContaining({
            ownerId: changed.ownerId,
            state: 'stopped',
          }),
        ]);
        expect(receipts.some((receipt) => receipt.coverage !== undefined)).toBe(
          false,
        );
        expect(await owners.hasLiveSessionOwners('a')).toBe(true);
        expect(
          await owners.hasLiveSessionOwners('a', new Set([retained.ownerId])),
        ).toBe(false);
        expect(await owners.hasLiveSessionOwners('b')).toBe(true);
        expect(retained.child.exitCode).toBeNull();
        expect(sibling.child.exitCode).toBeNull();
      } finally {
        await owners.stopAll();
      }
    },
  );

  // 【補足】（macOS のみ）所有者が 0 件のセッションでも「登録済みの所有者はこれで全部」という記録（coverage）を
  // ジャーナルに永続化し、再起動後の別インスタンス（resumed）から stopSession すると coverage 付きの
  // 停止レシートが返ることを検証。続いてインデックス（.owners.json）に実体の無い所有者 ID を書き込むと、
  // 再起動後の停止は 'missing' で失敗する（記録が壊れているのに「全部止めた」と嘘をつかない）。
  it.skipIf(process.platform !== 'darwin')(
    'persists zero-owner coverage and rejects a missing indexed owner after restart',
    async () => {
      const directory = await fs.mkdtemp(
        path.join(os.tmpdir(), 'extension-journal-'),
      );
      directories.push(directory);
      const ledger = ManagedRuntimeLedger.create({
        workFile: path.join(directory, 'ledger.json'),
        worker: {
          pid: process.pid,
          pgid: process.pid,
          incarnation: 'test',
          startedAt: Date.now(),
          groupOwned: false,
        },
      });
      const options = { ledger, directory: path.join(directory, 'owners') };
      const original = new ManagedExtensionProcessOwners(
        'developer-process-group',
        options,
      );
      await original.coverSession('root', 1);
      const resumed = new ManagedExtensionProcessOwners(
        'developer-process-group',
        options,
      );
      expect(await resumed.stopSession('root')).toEqual([
        expect.objectContaining({
          state: 'stopped',
          coverage: 'registered-owners',
          configRevision: 1,
          journalId: original.journalId,
        }),
      ]);
      await fs.writeFile(
        path.join(options.directory, '.owners.json'),
        JSON.stringify(['extension-aaaa']),
      );
      const damaged = new ManagedExtensionProcessOwners(
        'developer-process-group',
        options,
      );
      await expect(damaged.stopSession('root')).rejects.toThrow('missing');
    },
  );

  // 【補足】（macOS のみ）developer モードでは、起動したプロセスグループ（pgid = 子の pid）が台帳に
  // 登録されていること、停止レシートの scope が 'process_group'（子孫全体ではなくグループ単位）であることを検証。
  // 無関係なセッションの停止は空配列、同じ所有者の 2 回目の停止は同じレシートを返す（冪等）ことも確認する。
  it.skipIf(process.platform !== 'darwin')(
    'records the process group before target code and reports only group scope',
    async () => {
      const directory = await fs.mkdtemp(
        path.join(os.tmpdir(), 'extension-process-'),
      );
      directories.push(directory);
      const ledger = ManagedRuntimeLedger.create({
        workFile: path.join(directory, 'ledger.json'),
        worker: {
          pid: process.pid,
          pgid: process.pid,
          incarnation: 'test',
          startedAt: Date.now(),
        },
      });
      const owners = new ManagedExtensionProcessOwners(
        'developer-process-group',
        { ledger },
      );
      const owner = await owners.start({
        sessionId: 'session-a',
        configRevision: 1,
        executable: process.execPath,
        args: [
          '-e',
          'process.stdout.write("ready\\n");setInterval(()=>{},1000)',
        ],
        env: {},
        cwd: directory,
      });
      try {
        expect(ledger.outstandingGroups()).toEqual([
          expect.objectContaining({
            callId: owner.ownerId,
            pgid: owner.child.pid,
          }),
        ]);
        const receipt = await owners.stop(owner.ownerId);
        expect(receipt).toMatchObject({
          state: 'stopped',
          scope: 'process_group',
          mode: 'developer-process-group',
          sessionId: 'session-a',
        });
        expect(await owners.stopSession('session-b')).toEqual([]);
        expect(await owners.stop(owner.ownerId)).toEqual(receipt);
      } finally {
        owner.child.kill('SIGKILL');
        await owners.stop(owner.ownerId);
      }
    },
  );

  // 【補足】（macOS のみ）spawn 後に起動処理が失敗した場合でも、事前読み取り用の 'data' リスナーが
  // 外されることを検証。外れないと、所有者マップに残った子プロセスの出力バッファがインスタンスの寿命の間
  // メモリに残り続ける（メモリリーク）。
  it.skipIf(process.platform !== 'darwin')(
    'releases preread listeners and buffers when startup fails after spawn',
    async () => {
      const directory = await fs.mkdtemp(
        path.join(os.tmpdir(), 'extension-preread-fail-'),
      );
      directories.push(directory);
      const ledger = ManagedRuntimeLedger.create({
        workFile: path.join(directory, 'ledger.json'),
        worker: {
          pid: process.pid,
          pgid: process.pid,
          incarnation: 'test',
          startedAt: Date.now(),
          groupOwned: false,
        },
      });
      const owners = new ManagedExtensionProcessOwners(
        'developer-process-group',
        { ledger, directory: path.join(directory, 'owners') },
      );
      // Fail the post-spawn durable save: that owner record carries pgid, the
      // pre-spawn save does not. start() then rejects after the child exists
      // and the preread listeners are attached.
      //
      // 日本語
      // spawn 後の永続保存を失敗させる（その所有者レコードには pgid が含まれ、spawn 前の保存には含まれない）。
      // これにより start() は、子プロセスが存在し事前読み取りリスナーが付いた後で reject される。
      // 【補足】saveOwner は private メソッドなので、prototype を `as unknown as {...}` で型を付け替えて
      // spyOn している（テスト専用の抜け道）。function 式を使うのは this を元のインスタンスのまま渡すため。
      const proto = ManagedExtensionProcessOwners.prototype as unknown as {
        saveOwner: (owner: Record<string, unknown>) => Promise<void>;
      };
      const originalSave = proto.saveOwner;
      const save = vi
        .spyOn(proto, 'saveOwner')
        .mockImplementation(async function (
          this: ManagedExtensionProcessOwners,
          owner: Record<string, unknown>,
        ) {
          if ('pgid' in owner)
            throw new Error('injected post-spawn journal failure');
          return originalSave.call(this, owner);
        });
      try {
        await expect(
          owners.start({
            sessionId: 'root',
            configRevision: 1,
            executable: process.execPath,
            args: [
              '-e',
              'process.stdout.write("stdout-sentinel");setInterval(()=>{},1000)',
            ],
            env: {},
            cwd: directory,
            prereadOutput: true,
          }),
        ).rejects.toThrow('injected post-spawn journal failure');
        // The stopped child is retained in the owner map; its preread
        // listeners must be detached so they cannot keep output buffers alive
        // for the lifetime of this instance.
        // （停止された子プロセスは所有者マップに残る。その事前読み取りリスナーは外されていなければならない。
        // 残っていると、このインスタンスが生きている間ずっと出力バッファを保持し続けてしまう。）
        // 【補足】private フィールド owners を型の付け替えで覗き、残っている子の 'data' リスナー数が 0 か確認する。
        const retained = [
          ...(
            owners as unknown as {
              owners: Map<
                string,
                {
                  child?: {
                    stdout?: { listenerCount: (event: string) => number };
                    stderr?: { listenerCount: (event: string) => number };
                  };
                }
              >;
            }
          ).owners.values(),
        ];
        expect(retained).toHaveLength(1);
        expect(retained[0].child?.stdout?.listenerCount('data')).toBe(0);
        expect(retained[0].child?.stderr?.listenerCount('data')).toBe(0);
      } finally {
        save.mockRestore();
        await owners.stopAll();
      }
    },
  );

  // 【補足】（Linux のみ）cgroup モードの本物の start() 経路で、spawn 直後から stdout/stderr が
  // 事前読み取りバッファ（preread）に溜まることを検証。子プロセスは起動直後に出力するため、
  // 呼び出し元がリスナーを付けるのを待っていると出力を取りこぼす可能性がある。
  it.skipIf(process.platform !== 'linux')(
    'buffers stdout/stderr from spawn through real cgroup-mode start on Linux',
    async () => {
      const directory = await fs.mkdtemp(
        path.join(os.tmpdir(), 'extension-preread-linux-'),
      );
      directories.push(directory);
      const owners = new ManagedExtensionProcessOwners('linux-cgroup', {
        cgroupRoot: directory,
        directory: path.join(directory, 'owners'),
      });
      // The mocked cgroup unit does not actually kill the child, so track it
      // for explicit cleanup.
      // （モックの cgroup ユニットは子プロセスを実際には kill しないので、明示的に後始末できるよう記録しておく。）
      let spawned: ChildProcess | undefined;
      try {
        const started = await owners.start({
          sessionId: 'root',
          configRevision: 1,
          executable: process.execPath,
          args: ['-e', 'ignored-by-mock-launch'],
          env: { PATH: '/usr/bin:/bin' },
          cwd: directory,
          prereadOutput: true,
        });
        spawned = started.child;
        // The spawn-time listeners (not a caller stub) must capture the real
        // child's output; disabling the preread attach leaves these empty.
        // （呼び出し元の代用品ではなく、spawn 時に付けたリスナーが本物の子プロセスの出力を捕捉しなければならない。
        // 事前読み取りのアタッチを無効にすると、これらは空のままになる。）
        await vi.waitFor(() => {
          expect(Buffer.concat(started.preread!.stdout).toString()).toBe(
            'stdout-sentinel',
          );
          expect(Buffer.concat(started.preread!.stderr).toString()).toBe(
            'stderr-sentinel',
          );
        });
        started.detachPreread!();
      } finally {
        spawned?.kill('SIGKILL');
        await owners.stopAll();
      }
    },
  );

  // 【補足】（Linux のみ）上の macOS 版と同じ「spawn 後の起動失敗でリスナーが外れる」ことを、CI が実際に
  // 動く Linux の cgroup モードで検証する。保存失敗を 200ms 遅らせ、目印の出力がバッファに届いた後で失敗させる。
  it.skipIf(process.platform !== 'linux')(
    'detaches preread listeners when startup fails after spawn on Linux',
    async () => {
      const directory = await fs.mkdtemp(
        path.join(os.tmpdir(), 'extension-preread-fail-linux-'),
      );
      directories.push(directory);
      const owners = new ManagedExtensionProcessOwners('linux-cgroup', {
        cgroupRoot: directory,
        directory: path.join(directory, 'owners'),
      });
      // Reject the post-spawn durable save (its record carries pgid) after a
      // short delay so the real child's sentinels reach the preread buffers
      // before the failure. This pins the failed-start cleanup on the platform
      // CI actually runs; the darwin-only regression never executes there.
      //
      // 日本語
      // spawn 後の永続保存（そのレコードには pgid が含まれる）を少し遅らせてから reject させ、本物の子プロセスの
      // 目印出力が失敗前に事前読み取りバッファに届くようにする。これで、CI が実際に動くプラットフォーム上で
      // 起動失敗時の後始末を固定（回帰防止）できる。darwin 専用の回帰テストは CI では実行されないため。
      const proto = ManagedExtensionProcessOwners.prototype as unknown as {
        saveOwner: (owner: Record<string, unknown>) => Promise<void>;
      };
      const originalSave = proto.saveOwner;
      const save = vi
        .spyOn(proto, 'saveOwner')
        .mockImplementation(async function (
          this: ManagedExtensionProcessOwners,
          owner: Record<string, unknown>,
        ) {
          if ('pgid' in owner) {
            await new Promise((resolve) => setTimeout(resolve, 200));
            throw new Error('injected post-spawn journal failure');
          }
          return originalSave.call(this, owner);
        });
      try {
        await expect(
          owners.start({
            sessionId: 'root',
            configRevision: 1,
            executable: process.execPath,
            args: ['-e', 'ignored-by-mock-launch'],
            env: { PATH: '/usr/bin:/bin' },
            cwd: directory,
            prereadOutput: true,
          }),
        ).rejects.toThrow('injected post-spawn journal failure');
        // The stopped child stays in the owner map; removing the failed-start
        // detach leaves its data listeners attached (listenerCount 1).
        // （停止された子プロセスは所有者マップに残る。起動失敗時の切り離し処理を消すと、'data' リスナーが
        // 付いたまま（listenerCount 1）になる。）
        const retained = [
          ...(
            owners as unknown as {
              owners: Map<
                string,
                {
                  child?: {
                    stdout?: { listenerCount: (event: string) => number };
                    stderr?: { listenerCount: (event: string) => number };
                  };
                }
              >;
            }
          ).owners.values(),
        ];
        expect(retained).toHaveLength(1);
        expect(retained[0].child?.stdout?.listenerCount('data')).toBe(0);
        expect(retained[0].child?.stderr?.listenerCount('data')).toBe(0);
      } finally {
        save.mockRestore();
        await owners.stopAll();
      }
    },
  );

  // 【補足】（Linux のみ）事前読み取りが 1MiB（シェルの出力捕捉予算）で打ち切られ、溢れたことが
  // overflow: true で報告されることを検証。cgroupMock.script を一時的に「2MiB 書いてから joined 通知」に差し替え、
  // finally で元に戻す。上限が無いと 2MiB 全部をメモリに保持してしまう。
  it.skipIf(process.platform !== 'linux')(
    'caps the spawn-time preread at the shell budget and reports overflow',
    async () => {
      const directory = await fs.mkdtemp(
        path.join(os.tmpdir(), 'extension-preread-cap-'),
      );
      directories.push(directory);
      const owners = new ManagedExtensionProcessOwners('linux-cgroup', {
        cgroupRoot: directory,
        directory: path.join(directory, 'owners'),
      });
      // Write past the 1 MiB budget BEFORE acknowledging membership, so the
      // overflow happens inside the pre-handoff preread window. An unbounded
      // preread would retain all 2 MiB and never flag overflow.
      // （メンバーシップを通知する「前」に 1MiB の予算を超えて書き込み、引き渡し前の事前読み取り期間中に
      // 溢れが起きるようにする。上限の無い事前読み取りなら 2MiB 全部を保持し、overflow も立たない。）
      const defaultScript = cgroupMock.script;
      cgroupMock.script =
        'process.stdout.write("x".repeat(2 * 1024 * 1024));require(\'fs\').writeSync(3,"joined\\n");setInterval(()=>{},1000)';
      let spawned: ChildProcess | undefined;
      try {
        const started = await owners.start({
          sessionId: 'root',
          configRevision: 1,
          executable: process.execPath,
          args: ['-e', 'ignored-by-mock-launch'],
          env: { PATH: '/usr/bin:/bin' },
          cwd: directory,
          prereadOutput: true,
        });
        spawned = started.child;
        started.detachPreread!();
        const retainedBytes =
          started.preread!.stdout.reduce((n, b) => n + b.length, 0) +
          started.preread!.stderr.reduce((n, b) => n + b.length, 0);
        expect(retainedBytes).toBeLessThanOrEqual(1024 * 1024);
        expect(started.preread!.overflow).toBe(true);
      } finally {
        cgroupMock.script = defaultScript;
        spawned?.kill('SIGKILL');
        await owners.stopAll();
      }
    },
  );
});
