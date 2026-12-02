/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import * as childProcess from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HookRunner } from './hookRunner.js';
import {
  HookCommandCgroup,
  HookCommandIsolationUnavailableError,
} from './hook-command-cgroup.js';
import { HookEventName, HookType, type HookInput } from './types.js';

// 【補足】このファイルの役割: hookRunner.ts の HookRunner.executeHook() を waitForProcessTree: true（マネージド/ホスト型実行）で
// 呼んだときの、cgroup v2 によるコマンドフックの隔離とプロセスツリー追跡を検証するテスト。
// この経路は packages/cli/src/serve/managed-hook-runtime.ts から使われ、hook-command-cgroup.ts の HookCommandCgroup で
// フックのコマンドを cgroup の「ユニット」に閉じ込め、子孫プロセスまで終わったこと（processTreeDrained）を確認してから結果を返す。
// - 'managed command admission': 隔離が使えない環境ではコマンドを一切実行せずに拒否する（推測で続行しない）こと。
// - 'managed command process receipt': 実際に cgroup が使える Linux 環境（環境変数 QWEN_MANAGED_HOOK_CGROUP_ROOT が必要）でのみ実行し、
//   デタッチした子孫まで待つ・中断時に SIGTERM を無視する子孫も SIGKILL で止める、などを検証する。
//
// 【補足】node:child_process の spawn を「本物を呼ぶスパイ」に差し替える（importOriginal で元のモジュールを取得）。
// 特定のテストだけ mockReturnValueOnce で戻り値の子プロセスを差し替えられるようにするため。
vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>();
  return { ...original, spawn: vi.fn(original.spawn) };
});

// 【補足】委譲された cgroup v2 ディレクトリ。Linux でこれが設定されているときだけ実プロセスのテスト群（describe.skipIf）を動かす。
const cgroupRoot = process.env['QWEN_MANAGED_HOOK_CGROUP_ROOT'];
const hasCgroup = process.platform === 'linux' && Boolean(cgroupRoot);
let cwd: string;
beforeEach(async () => {
  cwd = await mkdtemp(path.join(tmpdir(), 'managed-hook-process-'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(cwd, { recursive: true, force: true });
});
function input(eventName = HookEventName.PreToolUse): HookInput {
  return {
    session_id: 'session',
    transcript_path: '',
    cwd,
    hook_event_name: eventName,
    timestamp: new Date().toISOString(),
  };
}
// 【補足】pid のプロセスがもう生きていないことを確認する。/proc/<pid>/stat が無い（ENOENT）か、状態が 'Z'（ゾンビ＝終了済みで回収待ち）ならよい。
// stat の形式は `pid (comm) 状態 ...` なので、') ' の後の 1 文字目が状態になる。
async function expectNotLive(pid: number) {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
    expect(stat.split(') ')[1]?.[0]).toBe('Z');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}
// 【補足】隔離（cgroup）を用意できるか、という「受け入れ判定」の段階を検証する。どれもフックのコマンドを実行させないことが要点。
describe('managed command admission', () => {
  // 【補足】存在しない cwd を指定した子プロセスを spawn の戻り値に差し込み、ランチャー起動自体を ENOENT で失敗させる。
  // HookCommandCgroup.create もスパイで偽のユニットに置き換える。起動失敗が確定した後は、ユニットを remove() するだけで、
  // 既に削除したユニットに対して waitForEmpty()（空になるまで待つ）や terminate()（終了処理）を呼ばないことを確認する。
  it('does not drain a removed unit after a launcher spawn error has settled', async () => {
    const child = childProcess.spawn(process.execPath, ['--eval', ''], {
      cwd: path.join(cwd, 'missing'),
    });
    const closed = new Promise<void>((resolve) => child.once('close', resolve));
    vi.mocked(childProcess.spawn).mockReturnValueOnce(child);
    const waitForEmpty = vi.fn(async () => false);
    const terminate = vi.fn(async () => undefined);
    const remove = vi.fn();
    vi.spyOn(HookCommandCgroup, 'create').mockReturnValue({
      directory: cwd,
      launch: () => ({
        executable: process.execPath,
        args: [],
        env: { PATH: '', LANG: 'C.UTF-8', QWEN_HOOK_COMMAND_ENV: '{}' },
      }),
      empty: () => true,
      covers: () => true,
      removeReaper: () => undefined,
      waitForEmpty,
      kill: vi.fn(),
      terminate,
      remove,
    });
    const result = await new HookRunner().executeHook(
      { type: HookType.Command, command: 'printf forbidden', timeout: 0.2 },
      HookEventName.PreToolUse,
      input(),
      undefined,
      { waitForProcessTree: true, cgroupRoot: cwd },
    );
    await closed;
    expect(result).toMatchObject({
      success: false,
      processTreeDrained: true,
      error: { code: 'ENOENT' },
    });
    expect(remove).toHaveBeenCalledOnce();
    expect(waitForEmpty).not.toHaveBeenCalled();
    expect(terminate).not.toHaveBeenCalled();
  });

  // 【補足】cgroupRoot が未指定、または存在しないパスなら HookCommandIsolationUnavailableError で失敗し、
  // コマンドの副作用（forbidden-effect ファイルの作成）が起きていないことを確認する。
  it.each([undefined, '/definitely-missing-qwen-cgroup'])(
    'rejects unavailable isolation before command execution (%s)',
    async (root) => {
      const result = await new HookRunner().executeHook(
        {
          type: HookType.Command,
          command: 'printf effect > forbidden-effect',
          timeout: 5000,
        },
        HookEventName.PreToolUse,
        input(),
        undefined,
        { waitForProcessTree: true, cgroupRoot: root },
      );
      expect(result).toMatchObject({
        success: false,
        processTreeDrained: true,
      });
      expect(result.error).toBeInstanceOf(HookCommandIsolationUnavailableError);
      await expect(
        readFile(path.join(cwd, 'forbidden-effect')),
      ).rejects.toThrow();
    },
  );
  // 【補足】cgroup ではない普通のディレクトリを cgroupRoot に渡しても、cgroup であるという偽の証拠として受け入れず拒否する。
  // （cgroup.procs 等のファイルを作れば騙せるような判定になっていないことの確認）
  it('rejects an ordinary directory instead of accepting fake cgroup evidence', async () => {
    const result = await new HookRunner().executeHook(
      { type: HookType.Command, command: 'printf effect > forbidden-effect' },
      HookEventName.PreToolUse,
      input(),
      undefined,
      { waitForProcessTree: true, cgroupRoot: cwd },
    );
    expect(result.error).toBeInstanceOf(HookCommandIsolationUnavailableError);
    await expect(
      readFile(path.join(cwd, 'forbidden-effect')),
    ).rejects.toThrow();
  });
});
// 【補足】describe.skipIf(条件) は条件が真のときこの describe 全体をスキップする。
// 実際の cgroup 環境で、フックのプロセスツリー全体が終わるまで結果を返さない（受領の確定）ことを検証する。
describe.skipIf(!hasCgroup)('managed command process receipt', () => {
  // 【補足】launch.mjs は detached: true（別プロセスグループ）で child.mjs を起動してすぐ終了する。
  // プロセスグループ単位の追跡では見失う子孫だが、cgroup のメンバーとしては残るので、HookRunner は 'release' ファイルが作られて
  // 子孫が終わるまで結果を返さない（completed が false のまま）ことを確認する。finally で子孫を確実に殺して後片付けする。
  it('waits for a detached descendant after the original process group exits', async () => {
    await writeFile(
      path.join(cwd, 'child.mjs'),
      `import { existsSync, writeFileSync } from 'node:fs';
const poll = setInterval(() => {
  if (!existsSync('release')) return;
  writeFileSync('escaped-effect', 'done');
  clearInterval(poll);
}, 10);
setTimeout(() => process.exit(), 5000).unref();`,
    );
    await writeFile(
      path.join(cwd, 'launch.mjs'),
      `import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const child = spawn(process.execPath, ['child.mjs'], {
  detached: true, stdio: 'ignore',
});
writeFileSync('escaped.pid', String(child.pid));
child.unref();`,
    );
    let pid = 0;
    try {
      let completed = false;
      const pending = new HookRunner()
        .executeHook(
          {
            type: HookType.Command,
            command: `"${process.execPath}" launch.mjs`,
            timeout: 5000,
          },
          HookEventName.PreToolUse,
          input(),
          undefined,
          { waitForProcessTree: true, cgroupRoot },
        )
        .then((result) => {
          completed = true;
          return result;
        });
      await vi.waitFor(async () => {
        pid = Number(await readFile(path.join(cwd, 'escaped.pid'), 'utf8'));
        expect(pid).toBeGreaterThan(1);
      });
      expect(() => process.kill(pid, 0)).not.toThrow();
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(completed).toBe(false);
      await writeFile(path.join(cwd, 'release'), '');
      await vi.waitFor(async () => {
        expect(await readFile(path.join(cwd, 'escaped-effect'), 'utf8')).toBe(
          'done',
        );
      });
      expect(await pending).toMatchObject({
        success: true,
        processTreeDrained: true,
      });
    } finally {
      if (pid) {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          // The detached descendant already exited.
          // デタッチした子孫はすでに終了している（kill 失敗は無視してよい）。
        }
      }
    }
  });
  // 【補足】シェルがバックグラウンドの子孫を残して即終了し、stdout/stderr も閉じられた場合でも、
  // 子孫が 0.2 秒後に finished を書き終えるまで待ってから成功を返すことを確認する。
  it('waits for descendants even when the root and output streams already closed', async () => {
    let completed = false;
    const pending = new HookRunner()
      .executeHook(
        {
          type: HookType.Command,
          command: '(sleep 0.2; printf done > finished) >/dev/null 2>&1 &',
          timeout: 5000,
        },
        HookEventName.PreToolUse,
        input(),
        undefined,
        { waitForProcessTree: true, cgroupRoot },
      )
      .then((result) => {
        completed = true;
        return result;
      });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(completed).toBe(false);
    expect(await pending).toMatchObject({
      success: true,
      processTreeDrained: true,
    });
    expect(await readFile(path.join(cwd, 'finished'), 'utf8')).toBe('done');
  });
  // 【補足】trap "" TERM で SIGTERM を無視するシェルを中断した場合、SIGKILL（cgroup.kill）へのエスカレーションを経て
  // プロセスが実際に消えたことを確認してから 'cancelled' を返す（中断を「確定」と報告する前に本当に止まったことを保証する）。
  it('waits beyond SIGKILL escalation before certifying cancellation', async () => {
    const controller = new AbortController();
    const pending = new HookRunner().executeHook(
      {
        type: HookType.Command,
        command:
          'trap "" TERM; printf "%s" $$ > pid; while :; do sleep 1; done',
        timeout: 10_000,
      },
      HookEventName.PreToolUse,
      input(),
      controller.signal,
      { waitForProcessTree: true, cgroupRoot },
    );
    let pid = 0;
    await vi.waitFor(async () => {
      pid = Number(await readFile(path.join(cwd, 'pid'), 'utf8'));
      expect(pid).toBeGreaterThan(1);
    });
    controller.abort();
    expect(await pending).toMatchObject({
      outcome: 'cancelled',
      processTreeDrained: true,
    });
    await expectNotLive(pid);
  });
  // 【補足】SIGTERM を無視するデタッチした子孫も、中断の完了前に強制終了される。完了後に 'release' を作っても
  // 子孫が forbidden-effect を書けない（＝もう生きていない）ことで、中断後にフックの副作用が起きないことを確認する。
  it('kills a detached descendant that ignores SIGTERM before cancellation settles', async () => {
    await writeFile(
      path.join(cwd, 'holder.mjs'),
      `import { writeFileSync, existsSync } from 'node:fs';
process.on('SIGTERM', () => {});
writeFileSync('detached-ready', String(process.pid));
setInterval(() => {
  if (existsSync('release')) writeFileSync('forbidden-effect', 'alive');
}, 10);`,
    );
    await writeFile(
      path.join(cwd, 'launch.mjs'),
      `import { spawn } from 'node:child_process';
spawn(process.execPath, ['holder.mjs'], {
  detached: true, stdio: 'ignore',
}).unref();`,
    );
    const controller = new AbortController();
    let pid = 0;
    try {
      const pending = new HookRunner().executeHook(
        {
          type: HookType.Command,
          command: `"${process.execPath}" launch.mjs`,
          timeout: 10_000,
        },
        HookEventName.PreToolUse,
        input(),
        controller.signal,
        { waitForProcessTree: true, cgroupRoot },
      );
      await vi.waitFor(async () => {
        pid = Number(await readFile(path.join(cwd, 'detached-ready'), 'utf8'));
        expect(pid).toBeGreaterThan(1);
      });
      controller.abort();
      expect(await pending).toMatchObject({
        outcome: 'cancelled',
        processTreeDrained: true,
      });
      await expectNotLive(pid);
      await writeFile(path.join(cwd, 'release'), '');
      await new Promise((resolve) => setTimeout(resolve, 100));
      await expect(
        readFile(path.join(cwd, 'forbidden-effect')),
      ).rejects.toThrow();
    } finally {
      controller.abort();
      if (pid) {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          // A failed assertion must not leave the test descendant alive.
          // アサーションが失敗しても、テスト用の子孫プロセスを生かしたままにしてはならない。
        }
      }
    }
  });
  // 【補足】高頻度に発火する MessageDisplay のような表示系フックでも、cgroup の管理下で実行され、
  // 最終的な出力（JSON の { continue: true }）が正しく取得されることを確認する。
  it('keeps display hooks owned and captures their final result', async () => {
    const result = await new HookRunner().executeHook(
      {
        type: HookType.Command,
        command: 'printf "{\\"continue\\":true}"',
        timeout: 5000,
      },
      HookEventName.MessageDisplay,
      input(HookEventName.MessageDisplay),
      undefined,
      { waitForProcessTree: true, cgroupRoot },
    );
    expect(result).toMatchObject({
      success: true,
      processTreeDrained: true,
      output: { continue: true },
    });
  });
});
