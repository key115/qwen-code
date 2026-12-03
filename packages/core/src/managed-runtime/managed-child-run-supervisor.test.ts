/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HookCommandCgroup } from '../hooks/hook-command-cgroup.js';
import {
  HookCommandIsolationUnavailableError,
  ManagedChildRunProcess,
  ManagedChildRunSupervisor,
} from './managed-child-run-supervisor.js';

// 【補足】このファイルの役割: managed-child-run-supervisor.ts（マネージドなバックグラウンドシェルの OS プロセスを
// Linux cgroup v2 ユニットに隔離して起動し、「ユニットが空になった」証拠があるときだけ終了を確定する
// スーパーバイザー）のテスト。
// 本物の cgroup は使わず、一時ディレクトリを cgroup ユニットのディレクトリに見立てる（fakeUnit）。
// テストは cgroup.events に 'populated 0/1' を書いて「空になった / まだ生きている」を模倣し、
// 実際に /bin/sh を起動して出力・終了コードの捕捉と、終了確定のタイミングを検証する。

// The prober's membership listing seam: ESM namespace objects reject
// vi.spyOn, so the unreadable-list simulation rides a module mock whose
// gate only the marker test opens.
//
// 日本語
// プローバー（所属証明を行う処理）がメンバー一覧を読む差し替え口: ESM の名前空間オブジェクトは
// vi.spyOn を受け付けない（エクスポートが読み取り専用のため）。そこで「一覧が読めない」状況の模倣は
// モジュールモック経由で行い、そのゲートを開けるのはマーカーのテストだけにする。
// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価される値を作るための仕組み
// （vi.mock はファイル先頭へ巻き上げられるため、通常の const は参照できない）。
const unreadableLists = vi.hoisted(() => ({ active: false, reads: 0 }));

// 【補足】node:fs をモックし、unreadableLists.active が true の間だけ readFileSync を失敗させる
// （読み込み回数も数える）。それ以外は本物の readFileSync に委譲する。
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const readFileSync = ((...args: unknown[]) => {
    if (unreadableLists.active) {
      unreadableLists.reads += 1;
      throw new Error('unreadable process list');
    }
    return (actual.readFileSync as (...inner: unknown[]) => unknown)(...args);
  }) as typeof actual.readFileSync;
  return { ...actual, readFileSync };
});

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'child-supervisor-'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});

// 【補足】一時ディレクトリ配下に偽の cgroup ユニットを作るヘルパー。
// HookCommandCgroup のコンストラクタは private（本来は create() / attach() 経由で作る）なので、
// Reflect.construct で TS のアクセス制限を迂回して直接インスタンス化する。remove() はスパイで置き換え、ユニット削除が呼ばれたかを removed で観測する。
async function fakeUnit(name: string) {
  const dir = join(directory, name);
  await mkdir(dir);
  const unit = Reflect.construct(HookCommandCgroup, [dir]);
  const removed = { value: false };
  vi.spyOn(unit, 'remove').mockImplementation(() => {
    removed.value = true;
  });
  return { unit, removed };
}

// The supervision tests spawn the shell-shaped launcher, which does not
// exist on win32; the isolation error covers every non-Linux host instead.
//
// 日本語
// 監督（supervision）のテストはシェル形式のランチャーを起動するが、それは win32 には存在しない。
// Linux 以外のホストは、代わりに隔離エラー（isolation error）で扱われる。
// 【補足】describe.skipIf(条件) は条件が真のときこのブロック全体をスキップする。
describe.skipIf(process.platform === 'win32')(
  'ManagedChildRunSupervisor',
  () => {
    // 【補足】委譲された cgroup ルートが無ければスーパーバイザーを作れない（隔離なしでは起動させない）。
    it('refuses creation without a delegated root', () => {
      expect(() =>
        ManagedChildRunSupervisor.create({ cgroupRoot: undefined }),
      ).toThrow(HookCommandIsolationUnavailableError);
    });

    // 【補足】バックグラウンドシェルは「親プロセス終了時に道連れで回収（reap）」するオプションを付けずに起動する。
    // launch の第 4 引数（options.reapOnParentExit）が未指定であることを確認する。
    // ワーカーが再起動しても、名前でユニットに再アタッチしてシェルを継続させるため。
    it('does not opt a background Shell into parent-death reaping', async () => {
      const { unit } = await fakeUnit('qwen-bg-shell-optout');
      vi.spyOn(HookCommandCgroup, 'create').mockReturnValue(unit);
      const launch = vi.spyOn(HookCommandCgroup.prototype, 'launch');
      const supervisor = ManagedChildRunSupervisor.create({
        cgroupRoot: '/root',
      });
      const proc = await supervisor.start(
        {
          unitName: 'qwen-bg-shell-optout',
          executable: '/bin/sh',
          args: ['-c', 'sleep 30'],
          env: { PATH: '/bin:/usr/bin' },
          cwd: directory,
          onOutput: () => undefined,
        },
        { prove: async () => true },
      );
      expect(launch).toHaveBeenCalled();
      expect(launch.mock.calls[0][3]).toBeUndefined();
      proc.child.kill('SIGKILL');
      await new Promise((resolve) => proc.child.once('exit', resolve));
    });

    // 【補足】正常系: ユニットを create して起動し、stdout が onOutput で捕捉され、終了証拠（exitCode 0）が記録されること、
    // ユニットが空（populated 0）になった後の terminate がその証拠を返し、ユニットを削除することを確認する。
    it('starts a process whose output and exit evidence are captured', async () => {
      const { unit, removed } = await fakeUnit('qwen-bg-shell-1');
      const create = vi
        .spyOn(HookCommandCgroup, 'create')
        .mockReturnValue(unit);
      const supervisor = ManagedChildRunSupervisor.create({
        cgroupRoot: '/root',
      });
      const chunks: string[] = [];
      const proc = await supervisor.start(
        {
          unitName: 'qwen-bg-shell-1',
          executable: '/bin/sh',
          args: ['-c', 'printf hello'],
          env: { PATH: '/bin:/usr/bin' },
          cwd: directory,
          onOutput: (_stream, chunk) => chunks.push(chunk.toString()),
        },
        { prove: async () => true },
      );
      expect(create).toHaveBeenCalledWith('/root', 'qwen-bg-shell-1');
      expect(supervisor.size).toBe(1);
      await new Promise((resolve) => proc.child.once('exit', resolve));
      await writeFile(
        join(directory, 'qwen-bg-shell-1', 'cgroup.events'),
        'populated 0\n',
      );
      expect(chunks.join('')).toBe('hello');
      expect(proc.evidence).toEqual({ exitCode: 0, exitSignal: null });
      await expect(proc.terminate(1_000)).resolves.toEqual({
        exitCode: 0,
        exitSignal: null,
      });
      expect(removed.value).toBe(true);
    });

    // 【補足】実行中のプロセスを terminate すると SIGTERM で止まり、プロセス終了後にユニットが空になって
    // 初めて終了（exitSignal: 'SIGTERM'）として確定し、ユニットが削除されることを確認する。
    it('settles a terminated process only after the unit is empty', async () => {
      const { unit, removed } = await fakeUnit('qwen-bg-shell-2');
      vi.spyOn(HookCommandCgroup, 'create').mockReturnValue(unit);
      const supervisor = ManagedChildRunSupervisor.create({
        cgroupRoot: '/root',
      });
      const proc = await supervisor.start(
        {
          unitName: 'qwen-bg-shell-2',
          executable: '/bin/sh',
          args: ['-c', 'sleep 30'],
          env: { PATH: '/bin:/usr/bin' },
          cwd: directory,
          onOutput: () => undefined,
        },
        { prove: async () => true },
      );
      await writeFile(
        join(directory, 'qwen-bg-shell-2', 'cgroup.procs'),
        `${proc.child.pid}\n`,
      );
      const markEmpty = proc.child.once('exit', () =>
        writeFile(
          join(directory, 'qwen-bg-shell-2', 'cgroup.events'),
          'populated 0\n',
        ),
      );
      const [evidence] = await Promise.all([proc.terminate(5_000), markEmpty]);
      expect(evidence).toEqual({ exitCode: null, exitSignal: 'SIGTERM' });
      expect(removed.value).toBe(true);
    });

    // 【補足】ユニットが空であることを証明できない（empty() が常に false）場合、terminate は null を返し、
    // ユニットを削除せず、スーパーバイザーもプロセスを保持し続ける（保持 = hold を解かない）。
    // 証拠なしに「終了した」と主張しないための安全側の挙動。
    it('keeps the process when emptiness cannot be proven', async () => {
      const { unit, removed } = await fakeUnit('qwen-bg-shell-3');
      const empty = vi.spyOn(unit, 'empty').mockReturnValue(false);
      vi.spyOn(unit, 'terminate').mockResolvedValue(undefined);
      vi.spyOn(HookCommandCgroup, 'create').mockReturnValue(unit);
      const supervisor = ManagedChildRunSupervisor.create({
        cgroupRoot: '/root',
      });
      const proc = await supervisor.start(
        {
          unitName: 'qwen-bg-shell-3',
          executable: '/bin/sh',
          args: ['-c', 'sleep 30'],
          env: { PATH: '/bin:/usr/bin' },
          cwd: directory,
          onOutput: () => undefined,
        },
        { prove: async () => true },
      );
      await expect(proc.terminate(100)).resolves.toBeNull();
      expect(empty).toHaveBeenCalled();
      expect(removed.value).toBe(false);
      expect(supervisor.process('qwen-bg-shell-3')).toBe(proc);
      proc.child.kill('SIGKILL');
      await supervisor.process('qwen-bg-shell-3')?.child.once('exit', () => {});
    });

    // 【補足】起動したランチャーがユニットに参加したことを証明できない（prove が false）なら、
    // 隔離失敗として HookCommandIsolationUnavailableError で起動を拒否し、ユニットも片付ける（fail closed）。
    it('fails closed as isolation when membership cannot be proven', async () => {
      const { unit, removed } = await fakeUnit('qwen-bg-shell-4');
      vi.spyOn(HookCommandCgroup, 'create').mockReturnValue(unit);
      const supervisor = ManagedChildRunSupervisor.create({
        cgroupRoot: '/root',
      });
      await expect(
        supervisor.start(
          {
            unitName: 'qwen-bg-shell-4',
            executable: '/bin/sh',
            args: ['-c', 'sleep 30'],
            env: { PATH: '/bin:/usr/bin' },
            cwd: directory,
            onOutput: () => undefined,
          },
          { prove: async () => false },
        ),
      ).rejects.toBeInstanceOf(HookCommandIsolationUnavailableError);
      expect(removed.value).toBe(true);
      expect(supervisor.size).toBe(0);
    });

    // 【補足】所属証明の最中にプロセスが終了してしまっても、その終了証拠を取りこぼさないことを確認する。
    it('keeps the exit evidence of a process that exits during the membership proof', async () => {
      const { unit } = await fakeUnit('qwen-bg-shell-fast');
      vi.spyOn(HookCommandCgroup, 'create').mockReturnValue(unit);
      const supervisor = ManagedChildRunSupervisor.create({
        cgroupRoot: '/root',
      });
      const proc = await supervisor.start(
        {
          unitName: 'qwen-bg-shell-fast',
          executable: '/bin/sh',
          args: ['-c', 'true'],
          env: { PATH: '/bin:/usr/bin' },
          cwd: directory,
          onOutput: () => undefined,
        },
        {
          // The proof resolves only after the exit actually ran, so the
          // constructor's listener can never hear this process.
          //
          // 日本語
          // この証明は exit が実際に発生した後にしか解決しないため、コンストラクタ（ManagedChildRunProcess）が
          // 登録するリスナーはこのプロセスの exit を決して聞けない（それでも証拠が残ることを確かめる）。
          prove: async (child) => {
            await new Promise((resolve) => child.once('exit', resolve));
            return true;
          },
        },
      );
      expect(proc.exited).toBe(true);
      expect(proc.evidence).toEqual({ exitCode: 0, exitSignal: null });
    });

    // 【補足】既定のプローバーを使う唯一のテスト。cgroup.procs（プロセス一覧）が読めなくても、
    // ランチャー自身が fd 3 に書く 'joined' マーカーで所属を証明できることを確認する。
    // 起動後は最大 200 回 × 25ms ポーリングして終了証拠が出るのを待つ。
    it('proves membership from the launcher marker when the process list is unreadable', async () => {
      const { unit, removed } = await fakeUnit('qwen-bg-shell-joined');
      vi.spyOn(HookCommandCgroup, 'create').mockReturnValue(unit);
      unreadableLists.active = true;
      unreadableLists.reads = 0;
      let proc: Awaited<ReturnType<ManagedChildRunSupervisor['start']>>;
      try {
        const supervisor = ManagedChildRunSupervisor.create({
          cgroupRoot: '/root',
        });
        proc = await supervisor.start({
          unitName: 'qwen-bg-shell-joined',
          executable: '/bin/sh',
          args: ['-c', 'true'],
          env: { PATH: '/bin:/usr/bin' },
          cwd: directory,
          onOutput: () => undefined,
        });
      } finally {
        unreadableLists.active = false;
      }
      // The real prober consults the list on its first attempt — the
      // launcher's marker is what let the start resolve past this stub.
      //
      // 日本語
      // 本物のプローバーは最初の試行で一覧を参照する。このスタブ（読めない一覧）を越えて
      // start を解決させたのは、ランチャーのマーカーである。
      expect(unreadableLists.reads).toBeGreaterThan(0);
      for (
        let attempt = 0;
        attempt < 200 && proc.evidence === null;
        attempt++
      ) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(proc.evidence).toEqual({ exitCode: 0, exitSignal: null });
      await writeFile(
        join(directory, 'qwen-bg-shell-joined', 'cgroup.events'),
        'populated 0\n',
      );
      await expect(proc.terminate(1_000)).resolves.toEqual({
        exitCode: 0,
        exitSignal: null,
      });
      expect(removed.value).toBe(true);
    });

    // 【補足】自然終了（terminate を呼ばない終了）でも、ルートプロセスの exit だけでは確定しない。
    // ユニットがまだ populated 1 の間は settleOnEmpty() が 300ms 経っても解決せず（'held'）、
    // populated 0 になって初めて終了証拠を返しユニットを削除することを確認する。
    // setsid でデーモン化した子孫が残っている場合に「終了した」と誤認しないため。
    it('settles a natural end only once the unit proves empty', async () => {
      const { unit, removed } = await fakeUnit('qwen-bg-natural');
      vi.spyOn(HookCommandCgroup, 'create').mockReturnValue(unit);
      const supervisor = ManagedChildRunSupervisor.create({
        cgroupRoot: '/root',
      });
      const proc = await supervisor.start(
        {
          unitName: 'qwen-bg-natural',
          executable: '/bin/sh',
          args: ['-c', 'true'],
          env: { PATH: '/bin:/usr/bin' },
          cwd: directory,
          onOutput: () => undefined,
        },
        { prove: async () => true },
      );
      await writeFile(
        join(directory, 'qwen-bg-natural', 'cgroup.events'),
        'populated 1\n',
      );
      await new Promise((resolve) => proc.child.once('exit', resolve));
      expect(proc.evidence).toEqual({ exitCode: 0, exitSignal: null });
      const settling = proc.settleOnEmpty();
      // The root exited, but membership still proves life: the end answers
      // nothing yet — the root's exit alone is never evidence.
      //
      // 日本語
      // ルートは終了したが、所属（メンバー）がまだ生存を示している。よって終了処理はまだ何も答えない。
      // ルートの exit 単独では決して証拠にならない。
      // 【補足】Promise.race で「300ms 以内に解決するか」を判定するイディオム。
      const early = await Promise.race([
        settling.then(() => 'answered'),
        new Promise<string>((resolve) =>
          setTimeout(() => resolve('held'), 300),
        ),
      ]);
      expect(early).toBe('held');
      expect(removed.value).toBe(false);
      await writeFile(
        join(directory, 'qwen-bg-natural', 'cgroup.events'),
        'populated 0\n',
      );
      await expect(settling).resolves.toEqual({
        exitCode: 0,
        exitSignal: null,
      });
      expect(removed.value).toBe(true);
    });

    // 【補足】自然終了の settle と、停止要求（terminate = drain）が競合した場合でも、
    // 両方が同じ終了証拠に収束する（2 つの異なる終了を答えない）ことを確認する。
    it('answers a natural end a drain already settled with the same evidence', async () => {
      const { unit, removed } = await fakeUnit('qwen-bg-race');
      vi.spyOn(HookCommandCgroup, 'create').mockReturnValue(unit);
      await writeFile(join(directory, 'qwen-bg-race', 'cgroup.procs'), '\n');
      const supervisor = ManagedChildRunSupervisor.create({
        cgroupRoot: '/root',
      });
      const proc = await supervisor.start(
        {
          unitName: 'qwen-bg-race',
          executable: '/bin/sh',
          args: ['-c', 'true'],
          env: { PATH: '/bin:/usr/bin' },
          cwd: directory,
          onOutput: () => undefined,
        },
        { prove: async () => true },
      );
      await writeFile(
        join(directory, 'qwen-bg-race', 'cgroup.events'),
        'populated 1\n',
      );
      await new Promise((resolve) => proc.child.once('exit', resolve));
      const settling = proc.settleOnEmpty();
      await new Promise((resolve) => setTimeout(resolve, 60));
      // The drain drives the unit empty; both its settle and this one must
      // converge on the same evidence, never on two different ends.
      //
      // 日本語
      // drain がユニットを空にする。drain 側の settle とこちらの settle は同じ証拠に収束しなければならず、
      // 2 つの異なる終了になってはならない。
      await writeFile(
        join(directory, 'qwen-bg-race', 'cgroup.events'),
        'populated 0\n',
      );
      const drained = proc.terminate(100);
      await expect(drained).resolves.toEqual({
        exitCode: 0,
        exitSignal: null,
      });
      await expect(settling).resolves.toEqual({
        exitCode: 0,
        exitSignal: null,
      });
      expect(removed.value).toBe(true);
    });

    // 【補足】ManagedChildRunProcess を直接組み立て、偽ユニット（killUnit）で競合を決定的に再現するテスト。
    it('answers a stop whose unit vanished behind the racing natural-end settle', async () => {
      // The review-measured chain, scripted deterministically: mid-grace
      // the natural-end settle proves the unit empty and removes it, so
      // the stop's `cgroup.kill` write into the removed directory fails
      // ENOENT. The stop answers the settle's evidence, never
      // "unavailable".
      //
      // 日本語
      // レビューで計測された連鎖を決定的にスクリプト化したもの: 猶予期間の途中で自然終了の settle が
      // ユニットを空だと証明して削除するため、停止側が削除済みディレクトリの `cgroup.kill` に書き込むと
      // ENOENT で失敗する。それでも停止は settle の証拠を答え、決して "unavailable" とは答えない。
      const drained = { value: false };
      const removed = { value: false };
      const enoent = Object.assign(
        new Error(
          "ENOENT: no such file or directory, open '/root/qwen-bg-killrace/cgroup.kill'",
        ),
        { code: 'ENOENT' },
      );
      const killUnit = {
        empty: () => drained.value,
        remove: () => {
          removed.value = true;
        },
        waitForEmpty: async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          drained.value = true;
          return true;
        },
        terminate: async () => {
          await new Promise((resolve) => setTimeout(resolve, 100));
          throw enoent;
        },
      } as unknown as HookCommandCgroup;
      const child = new EventEmitter() as ChildProcess;
      const staged = new ManagedChildRunProcess(
        'qwen-bg-killrace',
        killUnit,
        child,
      );
      child.emit('exit', 0, null);
      const settling = staged.settleOnEmpty();
      const draining = staged.terminate(600);
      await expect(settling).resolves.toEqual({
        exitCode: 0,
        exitSignal: null,
      });
      await expect(draining).resolves.toEqual({
        exitCode: 0,
        exitSignal: null,
      });
      expect(removed.value).toBe(true);
    });

    // 【補足】ルートプロセスがまだ終了していない（sleep 30 中）なら、settleOnEmpty() は null を返す
    // （終了の証拠が無いので何も確定しない）。
    it('answers null for a natural end the root never produced', async () => {
      const { unit } = await fakeUnit('qwen-bg-live');
      vi.spyOn(HookCommandCgroup, 'create').mockReturnValue(unit);
      const supervisor = ManagedChildRunSupervisor.create({
        cgroupRoot: '/root',
      });
      const proc = await supervisor.start(
        {
          unitName: 'qwen-bg-live',
          executable: '/bin/sh',
          args: ['-c', 'sleep 30'],
          env: { PATH: '/bin:/usr/bin' },
          cwd: directory,
          onOutput: () => undefined,
        },
        { prove: async () => true },
      );
      await expect(proc.settleOnEmpty()).resolves.toBeNull();
      proc.child.kill('SIGKILL');
      await new Promise((resolve) => proc.child.once('exit', resolve));
    });

    // 【補足】attach(unitName) は設定された cgroup ルートとユニット名だけを HookCommandCgroup.attach に渡す。
    // ワーカー再起動後に既存のユニットへ名前で再アタッチする経路。
    it('forwards attachment with its root only', () => {
      const attached = { present: true };
      const attach = vi
        .spyOn(HookCommandCgroup, 'attach')
        .mockReturnValue(attached as unknown as HookCommandCgroup);
      const supervisor = ManagedChildRunSupervisor.create({
        cgroupRoot: '/root',
      });
      expect(supervisor.attach('qwen-bg-x')).toBe(attached);
      expect(attach).toHaveBeenCalledWith('/root', 'qwen-bg-x');
    });
  },
);
