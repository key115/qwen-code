/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as runtimeInfo from '../utils/runtime-info.js';
import { spawn, spawnSync } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HookCommandCgroup,
  HookCommandIsolationUnavailableError,
} from './hook-command-cgroup.js';

// 【補足】このファイルの役割: hook-command-cgroup.ts の HookCommandCgroup（コマンドフックや拡張機能プロセスを Linux cgroup v2 の
// 「ユニット」に閉じ込めて起動・監視・終了する仕組み）のテスト。本物の cgroup は不要で、一時ディレクトリを cgroup に見立てて
// （cgroup.procs / cgroup.events / cgroup.kill という普通のファイルで代用）、実際のランチャースクリプトを子プロセスとして動かす。
// - unit creation and attachment: 委譲ルートが無い・不正なユニット名・既存ユニットの扱い、reaper 兄弟ユニットの判定と削除。
// - managed command launcher environment: 環境変数を argv に載せず、ユニット参加（fd 3 に 'joined'）後にだけ適用すること。
// - exit evidence: ランチャーがコマンドと同じ終了コード/シグナルで終わること。
// - parent death: 親（ワーカー）が死んだら cgroup.kill でユニットを全滅させること、キャンセル時の SIGTERM に耐えること。
// 主な利用元: hookRunner.ts（waitForProcessTree 経路）、packages/cli/src/serve/managed-extension-process.ts。
// `Reflect.construct(HookCommandCgroup, [directory])` は private なコンストラクタを（ルート検証を経ずに）直接呼ぶための手段。

// A real cgroup directory accepts rmdir while its virtual files stay; a
// regular directory with a `cgroup.events` file cannot model that, so the
// removal decision is observed on the call instead.
// 本物の cgroup ディレクトリは仮想ファイルが残ったままでも rmdir を受け付けるが、`cgroup.events` ファイルを置いた普通のディレクトリでは
// それを再現できない。そこで削除するかどうかの判断は、rmdirSync の呼び出しを観測して確認する。
// 【補足】node:fs をモックし、rmdirSync だけを本物を呼ぶスパイに差し替えている。
const rmdirSync = vi.hoisted(() => vi.fn());

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  rmdirSync.mockImplementation(actual.rmdirSync);
  return { ...actual, rmdirSync };
});

let root: string;
let directory: string;
beforeEach(async () => {
  const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');
  rmdirSync.mockImplementation(actualFs.rmdirSync);
  root = await mkdtemp(join(tmpdir(), 'hook-launcher-'));
  directory = join(root, 'unit');
  await mkdir(directory);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

// 【補足】シグナル 0 は実際には何も送らず、プロセスの存在確認だけを行う（存在しなければ例外）。
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// 【補足】条件が真になるまで 25ms 間隔で最大 10 秒ポーリングする簡易ヘルパー（vi.waitFor と同様の役割）。
async function waitFor(
  assertion: () => boolean | Promise<boolean>,
): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await assertion()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('condition did not settle');
}

// 【補足】ユニットの作成（create）と既存ユニットへの接続（attach）の安全性を検証する。
describe('unit creation and attachment', () => {
  // 【補足】ルート未指定や cgroup でないディレクトリでは、create / attach のどちらも HookCommandIsolationUnavailableError を投げる。
  it('refuses to create or attach without a delegated Linux root', () => {
    expect(() => HookCommandCgroup.create(undefined)).toThrow(
      HookCommandIsolationUnavailableError,
    );
    expect(() =>
      HookCommandCgroup.create(join(directory, 'not-a-cgroup')),
    ).toThrow(HookCommandIsolationUnavailableError);
    expect(() =>
      HookCommandCgroup.create(join(directory, 'not-a-cgroup'), 'qwen-bg-1'),
    ).toThrow(HookCommandIsolationUnavailableError);
    expect(() =>
      HookCommandCgroup.attach(join(directory, 'not-a-cgroup'), 'qwen-bg-1'),
    ).toThrow(HookCommandIsolationUnavailableError);
  });

  // 【補足】`../` を含む名前や NUL 文字を含む名前は、ルート外へのパストラバーサル（ディレクトリの外へ出る攻撃）を防ぐため拒否する。
  // 拒否時にディレクトリが一切作られていないことも確認する。
  it('refuses a caller-supplied unit name that escapes its root', async () => {
    expect(() =>
      HookCommandCgroup.create(directory, 'qwen-bg/../other'),
    ).toThrow(HookCommandIsolationUnavailableError);
    expect(() => HookCommandCgroup.create(directory, 'qwen-bg\0tail')).toThrow(
      HookCommandIsolationUnavailableError,
    );
    const { readdir } = await import('node:fs/promises');
    expect(await readdir(directory)).toEqual([]);
  });

  it('admits a caller-supplied name that stays one unit', () => {
    // The creation below still fails closed on a non-cgroup root, but the
    // name guard must not be the thrower: it runs before resolveRoot, so
    // reaching resolveRoot is the proof the name passed.
    // 下の作成は cgroup でないルートなので結局は安全側に失敗するが、例外を投げるのが名前のチェックであってはならない:
    // 名前のチェックは resolveRoot より前に走るので、resolveRoot まで到達したこと自体が名前が通った証拠になる。
    const resolveRoot = vi
      .spyOn(
        HookCommandCgroup as unknown as {
          resolveRoot: (root: string | undefined) => string;
        },
        'resolveRoot',
      )
      .mockReturnValue(directory);
    expect(() =>
      HookCommandCgroup.create('/unused-root', 'qwen-bg-shell-1'),
    ).toThrow(HookCommandIsolationUnavailableError);
    expect(resolveRoot).toHaveBeenCalledWith('/unused-root');
  });

  // 【補足】create が失敗したとき、自分が作ったユニットだけを片付け、既に存在していたユニットには手を触れないことを確認する。
  it('removes only the unit it created on a failed create, never a pre-existing one', async () => {
    vi.spyOn(
      HookCommandCgroup as unknown as {
        resolveRoot: (root: string | undefined) => string;
      },
      'resolveRoot',
    ).mockReturnValue(directory);
    // A named unit that already exists belongs to its owner — the very
    // process-holding cgroup the H3 recovery path re-attaches by name — so
    // a refused create must leave it exactly where it found it.
    // 既に存在する名前付きユニットは、その持ち主のもの（H3 の復旧経路が名前で再接続する、プロセスを抱えた cgroup そのもの）なので、
    // 拒否された create はそれを元のまま残さなければならない。
    // 【補足】`expect.unreachable()` は「ここに到達したらテスト失敗」を表す。例外の reason が 'unit_name_taken' であることも確認する。
    const owned = join(directory, 'qwen-bg-owner');
    await mkdir(owned);
    try {
      HookCommandCgroup.create('/unused-root', 'qwen-bg-owner');
      expect.unreachable('a taken unit name must be refused');
    } catch (cause) {
      expect(cause).toBeInstanceOf(HookCommandIsolationUnavailableError);
      expect((cause as HookCommandIsolationUnavailableError).reason).toBe(
        'unit_name_taken',
      );
    }
    expect(await readdir(directory)).toEqual(['qwen-bg-owner']);
    // A unit create itself made dies with the failed start: no half-empty
    // unit stays behind for the next caller to trip over.
    // create 自身が作ったユニットは、起動失敗と一緒に消える: 中途半端なユニットが残って次の呼び出し元がつまずくことはない。
    expect(() =>
      HookCommandCgroup.create('/unused-root', 'qwen-bg-fresh'),
    ).toThrow(HookCommandIsolationUnavailableError);
    expect(await readdir(directory)).toEqual(['qwen-bg-owner']);
  });

  // 【補足】covers(pid) は、その PID がこのユニット、または reaper 兄弟ユニット（`<unit>-reaper-<pid>`）のメンバーかを判定する。
  // ランチャーはコマンド終了後に自分を reaper 兄弟ユニットへ移すので、そこに移ったランチャーも自分のものとして扱える必要がある。
  it('covers a launcher that moved into its reaper sibling unit', async () => {
    const unit: HookCommandCgroup = Reflect.construct(HookCommandCgroup, [
      directory,
    ]);
    await writeFile(join(directory, 'cgroup.procs'), '1\n');
    const sibling = `${directory}-reaper-4321`;
    await mkdir(sibling);
    await writeFile(join(sibling, 'cgroup.procs'), '4321\n');

    expect(unit.covers(1)).toBe(true);
    expect(unit.covers(4321)).toBe(true);
    expect(unit.covers(9999)).toBe(false);
  });

  // 【補足】cgroup.events が 'populated 0'（メンバーなし）の reaper 兄弟ユニットだけを rmdir し、メンバーが残るものは削除しない。
  it('removes an empty reaper sibling and keeps a populated one', async () => {
    const unit: HookCommandCgroup = Reflect.construct(HookCommandCgroup, [
      directory,
    ]);
    const emptySibling = `${directory}-reaper-4321`;
    await mkdir(emptySibling);
    await writeFile(join(emptySibling, 'cgroup.events'), 'populated 0\n');
    rmdirSync.mockClear();
    unit.removeReaper(4321);
    expect(rmdirSync).toHaveBeenCalledWith(emptySibling);

    const busySibling = `${directory}-reaper-5678`;
    await mkdir(busySibling);
    await writeFile(join(busySibling, 'cgroup.events'), 'populated 1\n');
    rmdirSync.mockClear();
    unit.removeReaper(5678);
    expect(rmdirSync).not.toHaveBeenCalled();
  });
});

// 【補足】launch() が組み立てる起動仕様（実行ファイル・引数・環境変数）と、ランチャーが環境変数を適用するタイミングを検証する。
describe('managed command launcher environment', () => {
  // 【補足】ランチャーは現在の JS インタープリター（ここでは bun に見立てたもの）で起動され、本来のコマンド（payload）の
  // 実行ファイルと引数（JSON 文字列化）は引数の末尾にそのまま渡されることを確認する。
  it('launches through the private interpreter while preserving the payload executable', () => {
    const interpreter = join(directory, 'bun', 'bin', 'bun');
    vi.spyOn(runtimeInfo, 'getJsInterpreterCommand').mockReturnValue({
      command: interpreter,
      runtime: 'bun',
    });
    const unit: HookCommandCgroup = Reflect.construct(HookCommandCgroup, [
      directory,
    ]);
    const launch = unit.launch('/payload/bin/tool', ['literal argument'], {
      PATH: '/payload/bin',
    });
    expect(launch.executable).toBe(interpreter);
    expect(launch.args.slice(-3)).toEqual([
      directory,
      '/payload/bin/tool',
      '["literal argument"]',
    ]);
  });

  // 【補足】秘密情報（SERVICE_TOKEN）は argv に載せない（ps 等で他ユーザーから見えるため）。また NODE_OPTIONS のような
  // デプロイ側の環境変数はランチャー自身の起動時には適用せず、ユニット参加後に起動するコマンドにだけ適用する。
  // preload.cjs は読み込まれた時点の cgroup.procs の中身を記録するので、記録が子の PID ＝参加後に読み込まれた証拠になる。
  // fd 3（stdio の 4 番目のパイプ）に 'joined' が書かれ、コマンドは正しい環境変数を受け取ることも確認する。
  it('keeps environment values out of argv and applies them only after membership', async () => {
    const preload = join(directory, 'preload.cjs');
    const marker = join(directory, 'preloaded');
    await writeFile(
      preload,
      `const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(marker)}, fs.readFileSync(${JSON.stringify(join(directory, 'cgroup.procs'))}, 'utf8') + '\\n');`,
    );
    // This exercises the real launcher with a membership-file stand-in,
    // without claiming that the temporary directory is a cgroup.
    // 一時ディレクトリが cgroup だと偽ることなく、メンバーシップファイルの代用品を使って本物のランチャーを動かす。
    const unit: HookCommandCgroup = Reflect.construct(HookCommandCgroup, [
      directory,
    ]);
    const env = {
      SERVICE_TOKEN: 'fake-secret-"quoted"\n非真实凭据',
      NODE_OPTIONS: `--require ${JSON.stringify(preload)}`,
      PATH: '/deployment-command-path',
    };
    const launch = unit.launch(
      process.execPath,
      [
        '--eval',
        'process.stdout.write(JSON.stringify({ token: process.env.SERVICE_TOKEN, path: process.env.PATH }));',
      ],
      env,
    );
    expect(launch.args.join('\n')).not.toContain('fake-secret');
    expect(launch.env).not.toHaveProperty('NODE_OPTIONS');
    const result = spawnSync(launch.executable, launch.args, {
      env: launch.env,
      stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.output[3]).toBe('joined\n');
    expect(JSON.parse(result.stdout)).toEqual({
      token: env.SERVICE_TOKEN,
      path: env.PATH,
    });
    expect(await readFile(marker, 'utf8')).toBe(`${result.pid}\n`);
  });

  // 【補足】ユニットが存在しない（参加に失敗する）場合、ランチャーは fd 3 に 'unavailable' を書いて終了コード 1 で終わり、
  // コマンド用の環境変数（NODE_OPTIONS による preload）は一切評価されない（forbidden ファイルが作られない）。
  it('does not apply command environment when membership fails', async () => {
    const preload = join(directory, 'preload.cjs');
    const marker = join(directory, 'forbidden');
    await writeFile(
      preload,
      `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');`,
    );
    const unit: HookCommandCgroup = Reflect.construct(HookCommandCgroup, [
      join(directory, 'missing'),
    ]);
    const launch = unit.launch(process.execPath, ['--eval', ''], {
      NODE_OPTIONS: `--require ${JSON.stringify(preload)}`,
    });
    const result = spawnSync(launch.executable, launch.args, {
      env: launch.env,
      stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.output[3]).toBe('unavailable\n');
    await expect(readFile(marker, 'utf8')).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('announces its membership on fd 3 once the kernel accepts it', () => {
    // The marker is the membership proof a parent may rely on even after
    // the unit's process list can no longer name the launcher (the command
    // already ran and everything exited).
    // この印は、ユニットのプロセス一覧からランチャーの名前がもう見つからなくなった後でも（コマンドが既に実行され全員が終了した後でも）、
    // 親が頼りにできるメンバーシップの証明である。
    const unit: HookCommandCgroup = Reflect.construct(HookCommandCgroup, [
      directory,
    ]);
    const launch = unit.launch(process.execPath, ['--eval', ''], {});
    const result = spawnSync(launch.executable, launch.args, {
      env: launch.env,
      stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.output[3]).toBe('joined\n');
  });

  // 【補足】親の死亡時にユニットを全滅させる機能（REAP_ON_PARENT_EXIT）は、呼び出し側が reapOnParentExit: true を指定したときだけ有効。
  it('enables parent-death reaping only when the caller opts in', () => {
    const unit: HookCommandCgroup = Reflect.construct(HookCommandCgroup, [
      directory,
    ]);
    const plain = unit.launch(process.execPath, ['--eval', ''], {});
    expect(plain.env).not.toHaveProperty(
      'QWEN_HOOK_COMMAND_REAP_ON_PARENT_EXIT',
    );
    const supervised = unit.launch(
      process.execPath,
      ['--eval', ''],
      {},
      {
        reapOnParentExit: true,
      },
    );
    expect(supervised.env.QWEN_HOOK_COMMAND_REAP_ON_PARENT_EXIT).toBe('1');
  });
});

// 【補足】ランチャー自身の終わり方が、コマンドの終わり方（終了コード / シグナル）をそのまま反映することを検証する。
// 監督側（バックグラウンドの supervisor）はランチャーの終了状態からコマンドの結果を判断するため。
describe('exit evidence', () => {
  const run = (script: string, options?: { reapOnParentExit?: boolean }) => {
    const unit: HookCommandCgroup = Reflect.construct(HookCommandCgroup, [
      directory,
    ]);
    const launch = unit.launch(
      process.execPath,
      ['--eval', script],
      {},
      options,
    );
    return spawnSync(launch.executable, launch.args, {
      env: launch.env,
      stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
      encoding: 'utf8',
      timeout: 30_000,
    });
  };

  it('keeps the exit status of a command that exited', () => {
    const result = run('process.exit(3)');
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(3);
    expect(result.signal).toBeNull();
  });

  // The launcher's own end is the background supervisor's exit evidence: a
  // command a signal killed must not read as one that exited nonzero.
  // ランチャー自身の終了は、バックグラウンド監督側にとっての終了の証拠である: シグナルで殺されたコマンドが、
  // 0 以外の終了コードで終わったコマンドと読まれてはならない。
  // 【補足】Windows には POSIX シグナルが無いのでスキップする。
  it
    .skipIf(process.platform === 'win32')
    .each(['SIGKILL', 'SIGTERM', 'SIGUSR2'])(
    'ends by the %s that ended its command',
    (signal) => {
      const result = run(`process.kill(process.pid, '${signal}')`);
      expect(result.error).toBeUndefined();
      expect(result.status).toBeNull();
      expect(result.signal).toBe(signal);
    },
  );

  // The opted-in launcher handles SIGTERM to survive the cancellation sweep.
  // That handler must not swallow the SIGTERM that ended the command itself.
  // reaping を有効にしたランチャーは、キャンセル時の一斉 SIGTERM を生き延びるために SIGTERM をハンドルする。
  // そのハンドラーが、コマンド自体を終わらせた SIGTERM を握りつぶしてはならない。
  it.skipIf(process.platform === 'win32')(
    'ends by the SIGTERM that ended its command while opted into reaping',
    () => {
      const result = run(`process.kill(process.pid, 'SIGTERM')`, {
        reapOnParentExit: true,
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBeNull();
      expect(result.signal).toBe('SIGTERM');
    },
  );
});

// 【補足】ワーカー（ランチャーの親）が死んだときの挙動を検証する。テストでは「ワーカー」役の Node プロセスを spawn し、
// その中から launch() の仕様でランチャーを起動させる（SPEC 環境変数で受け渡し）。ワーカーを SIGKILL して、
// ランチャーが ppid の変化から親の死を検知し、cgroup.kill に '1' を書いてユニットを全滅させることを確認する。
describe.skipIf(process.platform === 'win32')('parent death', () => {
  it('reaps the unit when the launcher parent dies', async () => {
    const launcherPidFile = join(directory, 'launcher.pid');
    const unit: HookCommandCgroup = Reflect.construct(HookCommandCgroup, [
      directory,
    ]);
    const launch = unit.launch(
      process.execPath,
      ['--eval', 'setTimeout(() => process.exit(0), 1000)'],
      {},
      { reapOnParentExit: true },
    );
    const worker = spawn(
      process.execPath,
      [
        '--eval',
        `const { spawn } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const spec = JSON.parse(process.env.SPEC);
const child = spawn(spec.executable, spec.args, {
  env: spec.env,
  stdio: ['ignore', 'ignore', 'ignore'],
});
writeFileSync(process.env.LAUNCHER_PID, String(child.pid));
setInterval(() => {}, 1000);`,
      ],
      {
        env: {
          PATH: process.env['PATH'] ?? '',
          SPEC: JSON.stringify(launch),
          LAUNCHER_PID: launcherPidFile,
        },
        stdio: ['ignore', 'ignore', 'ignore'],
      },
    );
    try {
      await waitFor(async () => {
        try {
          return (await readFile(launcherPidFile, 'utf8')).length > 0;
        } catch {
          return false;
        }
      });
      const launcherPid = Number(await readFile(launcherPidFile, 'utf8'));

      // The launcher captures its parent after it joins the unit. Wait for
      // that membership write before killing the worker, or the launcher
      // starts with ppid 1 and has no change to observe.
      // ランチャーはユニット参加後に親を記録する。ワーカーを殺す前にその参加の書き込みを待つこと。
      // さもないとランチャーは ppid 1 の状態で始まってしまい、観測すべき変化が無くなる。
      await waitFor(async () => {
        try {
          return (
            (await readFile(join(directory, 'cgroup.procs'), 'utf8')) ===
            String(launcherPid)
          );
        } catch {
          return false;
        }
      });
      await new Promise((resolve) => setTimeout(resolve, 100));

      // The worker dies without running any handler; the launcher is
      // reparented and must reap its own unit.
      // ワーカーはハンドラーを一切実行せずに死ぬ。ランチャーは親が付け替えられ（init などへ）、自分のユニットを自ら全滅させなければならない。
      worker.kill('SIGKILL');

      await waitFor(async () => {
        try {
          return (
            (await readFile(join(directory, 'cgroup.kill'), 'utf8')) === '1'
          );
        } catch {
          return false;
        }
      });
      await waitFor(() => !alive(launcherPid));
    } finally {
      worker.kill('SIGKILL');
    }
  });

  // 【補足】ワーカーがランチャーを起動して即終了し、ランチャーが開始時点で既に PID 1 の子になっている場合も、
  // 親がいないと判断してユニットを全滅させることを確認する。
  it('reaps when it starts already reparented to PID 1', async () => {
    const unit: HookCommandCgroup = Reflect.construct(HookCommandCgroup, [
      directory,
    ]);
    const launch = unit.launch(
      process.execPath,
      ['--eval', 'setTimeout(() => process.exit(0), 1000)'],
      {},
      { reapOnParentExit: true },
    );
    const worker = spawn(
      process.execPath,
      [
        '--eval',
        `const { spawn } = require('node:child_process');
const spec = JSON.parse(process.env.SPEC);
spawn(spec.executable, spec.args, {
  env: spec.env,
  stdio: ['ignore', 'ignore', 'ignore'],
});
process.exit(0);`,
      ],
      {
        env: { PATH: process.env['PATH'] ?? '', SPEC: JSON.stringify(launch) },
        stdio: ['ignore', 'ignore', 'ignore'],
      },
    );
    try {
      await waitFor(async () => {
        try {
          return (
            (await readFile(join(directory, 'cgroup.kill'), 'utf8')) === '1'
          );
        } catch {
          return false;
        }
      });
    } finally {
      worker.kill('SIGKILL');
    }
  });

  // 【補足】フォアグラウンドのコマンドがデタッチした子孫を残してすぐ終了した場合、ランチャーは reaper 兄弟ユニットへ移って待機し続け、
  // その後ワーカーが死ねば残ったユニットを全滅させることを確認する。cgroup.events に 'populated 1' を書いて「まだメンバーがいる」状態を模している。
  it('keeps the reaper for a foreground that exits before its descendants', async () => {
    await writeFile(join(directory, 'cgroup.events'), 'populated 1\n');
    const descendantPidFile = join(directory, 'descendant.pid');
    const launcherPidFile = join(directory, 'launcher.pid');
    const unit: HookCommandCgroup = Reflect.construct(HookCommandCgroup, [
      directory,
    ]);
    const launch = unit.launch(
      process.execPath,
      [
        '--eval',
        `const { spawn } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const descendant = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 1000)'], {
  stdio: ['ignore', 'ignore', 'ignore'],
  detached: true,
});
descendant.unref();
writeFileSync(process.env.DESCENDANT_PID, String(descendant.pid));
process.exit(0);`,
      ],
      { DESCENDANT_PID: descendantPidFile },
      { reapOnParentExit: true },
    );
    const worker = spawn(
      process.execPath,
      [
        '--eval',
        `const { spawn } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const spec = JSON.parse(process.env.SPEC);
const child = spawn(spec.executable, spec.args, {
  env: spec.env,
  stdio: ['ignore', 'ignore', 'ignore'],
});
writeFileSync(process.env.LAUNCHER_PID, String(child.pid));
setInterval(() => {}, 1000);`,
      ],
      {
        env: {
          PATH: process.env['PATH'] ?? '',
          SPEC: JSON.stringify(launch),
          LAUNCHER_PID: launcherPidFile,
        },
        stdio: ['ignore', 'ignore', 'ignore'],
      },
    );
    try {
      await waitFor(async () => {
        try {
          return (await readFile(launcherPidFile, 'utf8')).length > 0;
        } catch {
          return false;
        }
      });
      const launcherPid = Number(await readFile(launcherPidFile, 'utf8'));

      // The foreground exits immediately; the launcher moves itself to a
      // temporary sibling reaper unit and stays for the remaining members.
      // フォアグラウンドはすぐ終了する。ランチャーは自分を一時的な兄弟 reaper ユニットへ移し、残りのメンバーのために留まる。
      await waitFor(async () => {
        try {
          return (
            (await readFile(
              join(root, `unit-reaper-${launcherPid}`, 'cgroup.procs'),
              'utf8',
            )) === String(launcherPid)
          );
        } catch {
          return false;
        }
      });
      worker.kill('SIGKILL');
      await waitFor(async () => {
        try {
          return (
            (await readFile(join(directory, 'cgroup.kill'), 'utf8')) === '1'
          );
        } catch {
          return false;
        }
      });
    } finally {
      worker.kill('SIGKILL');
    }
    try {
      const descendantPid = Number(await readFile(descendantPidFile, 'utf8'));
      process.kill(descendantPid, 'SIGKILL');
    } catch {
      // The descendant already exited.
      // 子孫はすでに終了している。
    }
  });

  // 【補足】キャンセル時は SIGKILL の前にユニットの全メンバーへ SIGTERM が送られる。reaper 役のランチャーはその SIGTERM で終わらず、
  // cgroup.kill へのエスカレーションはワーカー側の責任のまま（ランチャーは書かない）であることを確認する。
  // その後ワーカーが猶予期間中に死ねば、ランチャーがエスカレーション（cgroup.kill）を引き継ぐ。
  it('survives the cancellation SIGTERM sweep until the worker dies', async () => {
    const launcherPidFile = join(directory, 'launcher.pid');
    const foregroundPidFile = join(directory, 'foreground.pid');
    const unit: HookCommandCgroup = Reflect.construct(HookCommandCgroup, [
      directory,
    ]);
    const launch = unit.launch(
      process.execPath,
      [
        '--eval',
        `const { writeFileSync } = require('node:fs');
process.on('SIGTERM', () => {});
writeFileSync(process.env.FOREGROUND_PID, String(process.pid));
setInterval(() => {}, 1000);`,
      ],
      { FOREGROUND_PID: foregroundPidFile },
      { reapOnParentExit: true },
    );
    const worker = spawn(
      process.execPath,
      [
        '--eval',
        `const { spawn } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const spec = JSON.parse(process.env.SPEC);
const child = spawn(spec.executable, spec.args, {
  env: spec.env,
  stdio: ['ignore', 'ignore', 'ignore'],
});
writeFileSync(process.env.LAUNCHER_PID, String(child.pid));
setInterval(() => {}, 1000);`,
      ],
      {
        env: {
          PATH: process.env['PATH'] ?? '',
          SPEC: JSON.stringify(launch),
          LAUNCHER_PID: launcherPidFile,
        },
        stdio: ['ignore', 'ignore', 'ignore'],
      },
    );
    let foregroundPid: number | undefined;
    try {
      await waitFor(async () => {
        try {
          return (await readFile(launcherPidFile, 'utf8')).length > 0;
        } catch {
          return false;
        }
      });
      const launcherPid = Number(await readFile(launcherPidFile, 'utf8'));

      // Cancellation SIGTERMs every unit member before escalating.
      // キャンセルは、エスカレーションの前にユニットの全メンバーへ SIGTERM を送る。
      await waitFor(async () => {
        try {
          return (
            (await readFile(join(directory, 'cgroup.procs'), 'utf8')) ===
            String(launcherPid)
          );
        } catch {
          return false;
        }
      });
      foregroundPid = Number(
        await waitFor(async () => {
          try {
            return (await readFile(foregroundPidFile, 'utf8')).length > 0;
          } catch {
            return false;
          }
        }).then(() => readFile(foregroundPidFile, 'utf8')),
      );
      process.kill(launcherPid, 'SIGTERM');
      await new Promise((resolve) => setTimeout(resolve, 300));

      // The launcher is the reaper: the SIGTERM must not end it, and the
      // kill escalation still belongs to the worker.
      // ランチャーは reaper なので SIGTERM で終わってはならず、kill へのエスカレーションはまだワーカーの担当である。
      expect(alive(launcherPid)).toBe(true);
      await expect(
        readFile(join(directory, 'cgroup.kill'), 'utf8'),
      ).rejects.toThrow();

      // The worker dies inside the grace period; the launcher must escalate.
      // ワーカーが猶予期間中に死ぬ。ランチャーがエスカレーションしなければならない。
      worker.kill('SIGKILL');
      await waitFor(async () => {
        try {
          return (
            (await readFile(join(directory, 'cgroup.kill'), 'utf8')) === '1'
          );
        } catch {
          return false;
        }
      });
      await waitFor(() => !alive(launcherPid));
    } finally {
      worker.kill('SIGKILL');
      if (foregroundPid) {
        try {
          process.kill(foregroundPid, 'SIGKILL');
        } catch {
          // The foreground already exited.
          // フォアグラウンドはすでに終了している。
        }
      }
    }
  });
});
