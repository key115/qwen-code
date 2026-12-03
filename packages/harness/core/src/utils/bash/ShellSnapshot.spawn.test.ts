/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ShellSnapshot.ts の createAndSaveSnapshot() のうち、
// 「子プロセス（シェル）の起動方法・タイムアウト・キャンセル・ログ」を検証する単体テスト。
// シェルスナップショットとは、ユーザーの .bashrc 等を一度だけ読み込んで関数・エイリアス・シェルオプション・PATH を
// ファイルに保存し、以降のコマンド実行では login シェルを毎回起動する代わりにそのファイルを source する仕組み。
// utils/shell/bashProvider.ts から起動時に呼ばれ、失敗時は undefined を返して login シェル方式にフォールバックする。
// 本ファイルでは node:child_process の spawn をモックし、本物のシェルを起動せずに
// 「どんな引数で spawn したか」「子プロセスの出力・終了イベントにどう反応するか」を確認する。
// 実際にシェルを動かす結合寄りのテストは ShellSnapshot.test.ts にある。
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  _resetSnapshotsDirForTest,
  createAndSaveSnapshot,
  SNAPSHOT_HARD_TIMEOUT_MS,
  SNAPSHOT_SLOW_THRESHOLD_MS,
  setSnapshotsDir,
} from './ShellSnapshot.js';
import { runLogger } from '../runLogger.js';

// 【補足】vi.hoisted() はモック用オブジェクトを vi.mock より先に（ファイル先頭へ巻き上げて）作るための仕組み。
// vi.mock のファクトリはモジュール読み込み時に実行されるため、通常の const だとまだ初期化されていない。
const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  getPlatform: vi.fn(() => 'linux'),
  killProcessGroup: vi.fn(async () => {}),
}));

// 【補足】child_process は本物を読み込んだうえで spawn だけ差し替える（部分モック）。
vi.mock('node:child_process', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: mocks.spawn,
  };
});

// 【補足】OS 判定（getPlatform）をテストごとに 'linux' / 'windows' に切り替えるためのモック。
vi.mock('../platform.js', () => ({
  getPlatform: mocks.getPlatform,
}));

// 【補足】プロセスグループごと kill する処理（killProcessGroup）をモックし、呼び出し引数だけ検証する。
vi.mock('../process-utils.js', () => ({
  killProcessGroup: mocks.killProcessGroup,
}));

// 【補足】偽の子プロセス。EventEmitter に pid / stdout / stderr / kill を足して ChildProcess に見せかける。
// TypeScript の interface は構造的型付け（structural typing）なので、必要なプロパティさえあれば代用できる。
interface MockChild extends EventEmitter {
  pid: number;
  stdout: PassThrough;
  stderr: PassThrough;
  killed: boolean;
  kill: ReturnType<typeof vi.fn>;
}

function createMockChild(pid: number = 1234): MockChild {
  const child = new EventEmitter() as MockChild;
  child.pid = pid;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.kill = vi.fn(() => {
    child.killed = true;
    return true;
  });
  return child;
}

// 【補足】子プロセスの終了を再現するヘルパー。本物の ChildProcess と同様に 'exit' → 'close' の順でイベントを発火する。
function completeMockChild(
  child: MockChild,
  code: number | null,
  signal: NodeJS.Signals | null = null,
): void {
  child.emit('exit', code, signal);
  child.emit('close', code, signal);
}

describe('ShellSnapshot process options', () => {
  let tmpDir: string;

  // 【補足】各テストの前に一時ディレクトリをスナップショット保存先に設定し、モックを初期化する。
  // 既定の spawn は「マイクロタスク（queueMicrotask）で直ちに終了コード 1 で終わる子プロセス」を返す。
  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'snapshot-spawn-test-'));
    setSnapshotsDir(tmpDir);
    mocks.spawn.mockClear();
    mocks.getPlatform.mockClear();
    mocks.killProcessGroup.mockClear();
    mocks.getPlatform.mockReturnValue('linux');
    mocks.killProcessGroup.mockResolvedValue(undefined);
    mocks.spawn.mockImplementation(() => {
      const child = createMockChild();
      queueMicrotask(() => completeMockChild(child, 1));
      return child;
    });
  });

  // 【補足】保存先の上書きを解除し、spyOn を戻し、一時ディレクトリを削除する。
  afterEach(async () => {
    _resetSnapshotsDirForTest();
    vi.restoreAllMocks();
    await rm(tmpDir, { recursive: true, force: true });
  });

  // 【補足】Windows でスナップショット用シェルのコンソールウィンドウが表示されないよう windowsHide: true で spawn することを確認する。
  it('hides the snapshot shell window', async () => {
    await createAndSaveSnapshot('/bin/bash');

    expect(mocks.spawn).toHaveBeenCalledWith(
      '/bin/bash',
      expect.any(Array),
      expect.objectContaining({ windowsHide: true }),
    );
  });

  // 【補足】スナップショット失敗時の警告ログを検証する。
  // - login シェルへのフォールバック（fallback=login_shell）と最後に到達した段階（last_phase）が記録されること
  // - stderr は「行番号とエラー種別」だけに要約され、コマンドの値（ここでは private-value）はログに漏れないこと
  // （.bashrc 内の秘密情報がログに残るのを防ぐため）
  it('logs bounded error context and fallback without exposing shell operands', async () => {
    const warn = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
    mocks.spawn.mockImplementation(() => {
      const child = createMockChild();
      queueMicrotask(() => {
        child.stderr.write('bash: line 11: export PATH=private-value: No such file or directory\n');
        completeMockChild(child, 127);
      });
      return child;
    });
    await expect(createAndSaveSnapshot('/bin/bash')).resolves.toBeUndefined();
    const logs = warn.mock.calls.flat().join('\n');
    expect(logs).toContain('fallback=login_shell');
    expect(logs).toContain('last_phase=process_spawned');
    expect(logs).toContain('shell:line=11:No such file or directory');
    expect(logs).not.toContain('private-value');
  });

  // 【補足】生成されるスナップショットスクリプトの中身を検証する。
  // - 関数・エイリアスは bash 組み込みコマンド（builtin compgen / declare -f / alias -p）で取得し、
  //   プロセス置換 `< <(...)` やパイプ（| grep, | base64）を使わないこと
  //   （ユーザー定義の同名関数やパイプ用サブプロセスの影響・環境差を避けるため）
  // - 一時ファイル（.sh.capture）経由で書き出すこと
  // - 各段階の開始/完了マーカー（:config_source_start など）が出力されること。これは遅延・タイムアウト時に
  //   「どこまで進んだか」を診断するのに使われる
  it('captures bash builtins without process substitution', async () => {
    vi.spyOn(os, 'homedir').mockReturnValue(tmpDir);
    await writeFile(
      path.join(tmpDir, '.bashrc'),
      '__git_snapshot_helper() { :; }\n',
    );

    await createAndSaveSnapshot('/bin/bash');

    const call = mocks.spawn.mock.calls.at(-1);
    const snapshotScript = call?.[1]?.[2] as string | undefined;
    expect(snapshotScript).toBeDefined();
    expect(snapshotScript).toContain('builtin compgen -A function');
    expect(snapshotScript).toContain('builtin declare -f "$func"');
    expect(snapshotScript).toContain('for snapshot_option in $SHELLOPTS');
    expect(snapshotScript).toContain(
      'builtin compgen -A function >|',
    );
    expect(snapshotScript).toContain(
      'builtin alias -p >|',
    );
    expect(snapshotScript).toContain('.sh.capture');
    expect(snapshotScript).not.toContain('< <(builtin compgen -A function)');
    expect(snapshotScript).not.toContain('< <(builtin alias -p)');
    expect(snapshotScript).not.toMatch(/shopt -p\s*\|/);
    expect(snapshotScript).not.toMatch(/set -o\s*\|/);
    expect(snapshotScript).not.toMatch(/alias\s*\|\s*grep/);
    expect(snapshotScript).not.toMatch(/\|\s*base64\b/);
    expect(snapshotScript).not.toContain('base64 -d');
    expect(snapshotScript).toContain(':config_source_start');
    expect(snapshotScript).toContain(':config_source_done');
    expect(snapshotScript).toContain(':functions_start');
    expect(snapshotScript).toContain(':functions_done');
    expect(snapshotScript).toContain(':shell_options_start');
    expect(snapshotScript).toContain(':aliases_start');
    expect(snapshotScript).toContain(':tool_integrations_start');
    expect(snapshotScript).toContain(':path_start');
    expect(snapshotScript).toContain(':verify_done');
  });

  // 【補足】Windows（Git Bash 等）では PATH に空白などが含まれうるため、printf %q でシェル用にクォートして
  // export PATH= を書き出すことを確認する。また Windows では detached: false で起動すること。
  it('shell-quotes the login PATH captured on Windows', async () => {
    mocks.getPlatform.mockReturnValue('windows');
    vi.spyOn(os, 'homedir').mockReturnValue(tmpDir);
    await writeFile(path.join(tmpDir, '.bashrc'), '');

    await createAndSaveSnapshot('C:\\Program Files\\Git\\bin\\bash.exe');

    const call = mocks.spawn.mock.calls.at(-1);
    const snapshotScript = call?.[1]?.[2] as string | undefined;
    expect(snapshotScript).toContain(
      "builtin printf 'export PATH=%q\\n' \"$PATH\"",
    );
    expect(snapshotScript).not.toContain(
      'echo "export PATH=\\\\"$PATH\\\\""',
    );
    expect(call?.[2]).toEqual(
      expect.objectContaining({ detached: false }),
    );
  });

  // 【補足】処理が遅い（SNAPSHOT_SLOW_THRESHOLD_MS 超過）ときの警告に、最後に完了した段階が含まれることを確認する。
  // 手順:
  // 1. setTimeout を spyOn して実際には待たず、登録されたタイマーを配列に溜める
  // 2. spawn に渡されたスクリプトからランダムなマーカートークン（__QWEN_SNAPSHOT_PHASE_xxx__）を取り出す
  // 3. 子プロセスの stdout に「トークン:段階名」を書いて段階の進行を再現する（ユーザーの出力行は無視される）
  // 4. 遅延しきい値のタイマーを手動で発火し、警告に last_phase と phases 履歴が出ることを確認
  it('includes the last completed shell phase in slow diagnostics', async () => {
    const timers: Array<{ callback: () => void; delay: number }> = [];
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(
      ((callback: () => void, delay?: number) => {
        timers.push({ callback, delay: delay ?? 0 });
        return timers.length as unknown as NodeJS.Timeout;
      }) as typeof setTimeout,
    );
    let snapshotScript: string | undefined;
    const child = createMockChild();
    mocks.spawn.mockImplementation(
      (_file: string, args: string[]) => {
        snapshotScript = args[2];
        return child;
      },
    );
    const warn = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});

    const snapshotPromise = createAndSaveSnapshot('/bin/bash');
    await vi.waitFor(() => expect(snapshotScript).toBeDefined());

    const markerToken = snapshotScript?.match(
      /(__QWEN_SNAPSHOT_PHASE_[a-z0-9]+__)/,
    )?.[1];
    expect(markerToken).toBeDefined();
    child.stdout.write(
      Buffer.from(
        `user output\n${markerToken}:shell_ready\n` +
          `${markerToken}:config_source_start\n`,
      ),
    );

    timers.find(
      (timer) => timer.delay === SNAPSHOT_SLOW_THRESHOLD_MS,
    )?.callback();

    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(
        /\[ShellSnapshot\] slow:.*last_phase=config_source_start.*phases=.*shell_ready@.*config_source_start@/,
      ),
    );

    completeMockChild(child, 1);
    await expect(snapshotPromise).resolves.toBeUndefined();
  });

  // 【補足】遅延しきい値を超えても警告を出すだけで、シェルを kill しないことを確認する（遅いだけで成功する可能性があるため）。
  it('logs slow initialization without terminating the shell', async () => {
    const timers: Array<{ callback: () => void; delay: number }> = [];
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(
      ((callback: () => void, delay?: number) => {
        timers.push({ callback, delay: delay ?? 0 });
        return timers.length as unknown as NodeJS.Timeout;
      }) as typeof setTimeout,
    );
    const child = createMockChild(43210);
    mocks.spawn.mockReturnValue(child);
    const warn = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});

    const snapshotPromise = createAndSaveSnapshot('/bin/bash');
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalled());

    timers.find(
      (timer) => timer.delay === SNAPSHOT_SLOW_THRESHOLD_MS,
    )?.callback();

    expect(child.kill).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('[ShellSnapshot] slow:'),
    );

    completeMockChild(child, 1);
    await expect(snapshotPromise).resolves.toBeUndefined();
  });

  // 【補足】ハードタイムアウト（SNAPSHOT_HARD_TIMEOUT_MS）到達時の挙動を検証する。
  // 1. タイムアウトのタイマーを手動発火すると、プロセスグループへ SIGKILL が要求される
  // 2. 子プロセスの close を待たずに Promise は undefined で解決する（起動全体を止めないため）
  // 3. killProcessGroup の完了（releaseTreeKill）後に、本体へも SIGKILL し、遅れて書かれた不完全なスナップショットファイルを削除する
  // 4. その後に close イベントが遅れて届いても、完了までの時間がログに出るだけで問題にならない
  it('settles snapshot creation at the hard timeout without waiting for child close', async () => {
    const timers: Array<{ callback: () => void; delay: number }> = [];
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(
      ((callback: () => void, delay?: number) => {
        timers.push({ callback, delay: delay ?? 0 });
        return timers.length as unknown as NodeJS.Timeout;
      }) as typeof setTimeout,
    );
    const child = createMockChild(43210);
    let snapshotPath: string | undefined;
    let releaseTreeKill: (() => void) | undefined;
    mocks.killProcessGroup.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          releaseTreeKill = resolve;
        }),
    );
    mocks.spawn.mockImplementation((_file: string, args: string[]) => {
      snapshotPath = args[2]?.match(/^SNAPSHOT_FILE='([^']+)'/)?.[1];
      return child;
    });
    const warn = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});

    const snapshotPromise = createAndSaveSnapshot('/bin/bash');
    await vi.waitFor(() => expect(snapshotPath).toBeDefined());

    child.stderr.write('bash: line 3: command not found\n');

    timers.find(
      (timer) => timer.delay === SNAPSHOT_HARD_TIMEOUT_MS,
    )?.callback();

    expect(mocks.killProcessGroup).toHaveBeenCalledExactlyOnceWith({
      pid: 43210,
      signal: 'SIGKILL',
    });
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(
        /\[ShellSnapshot\] hard timeout reached:.*timer_delay_ms=.*last_phase=/,
      ),
    );
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(
        '[ShellSnapshot] hard timeout kill requested:',
      ),
    );
    await expect(snapshotPromise).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/fallback=login_shell.*line=3:command not found/),
    );

    // （日本語）論理的には決着した後、プロセスツリーの終了が完了する前に子プロセスがまたファイルを書いた状況を再現する。
    // 終了後のクリーンアップ処理がそのファイルを削除する。
    // Simulate the child writing again after logical settlement but before
    // process-tree termination finishes. Post-termination cleanup removes it.
    await writeFile(snapshotPath!, 'late partial snapshot');
    expect(releaseTreeKill).toBeDefined();
    releaseTreeKill?.();
    await vi.waitFor(async () => {
      expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
      await expect(access(snapshotPath!)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    });

    // （日本語）プロバイダーがすでにフォールバックした後でも、遅れて close イベントが届くことがある。
    // A late close may still arrive after the provider has already fallen back.
    completeMockChild(child, null, 'SIGKILL');
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(
        /\[ShellSnapshot\] timeout:.*timeout_to_completion_ms=/,
      ),
    );
  });

  // 【補足】中断（abort）時にプロセスツリーの終了（killProcessGroup）が失敗しても、
  // 少なくとも先頭プロセス本体には SIGTERM を送り、失敗を警告ログに残すことを確認する。
  it('still terminates the snapshot leader when tree termination fails', async () => {
    const abortController = new AbortController();
    const child = createMockChild(54321);
    mocks.spawn.mockReturnValue(child);
    mocks.killProcessGroup.mockRejectedValueOnce(new Error('taskkill ENOENT'));
    const warn = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});

    const snapshotPromise = createAndSaveSnapshot('/bin/bash', {
      signal: abortController.signal,
    });
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce());
    abortController.abort();

    await expect(snapshotPromise).resolves.toBeUndefined();
    await vi.waitFor(() => {
      expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('[ShellSnapshot] abort kill failed:'),
      );
    });
    completeMockChild(child, null, 'SIGTERM');
  });

  // 【補足】初期化中に AbortSignal で中断すると、プロセスグループへ SIGTERM を送り、
  // 途中まで書かれたスナップショットファイルを削除して undefined を返すことを確認する。
  it('cancels initialization and removes a partial snapshot', async () => {
    const abortController = new AbortController();
    const child = createMockChild(54321);
    let snapshotPath: string | undefined;
    mocks.spawn.mockImplementation(
      (_file: string, args: string[]) => {
        snapshotPath = args[2]?.match(/^SNAPSHOT_FILE='([^']+)'/)?.[1];
        return child;
      },
    );

    const snapshotPromise = createAndSaveSnapshot('/bin/bash', {
      signal: abortController.signal,
    });
    await vi.waitFor(() => expect(snapshotPath).toBeDefined());
    await writeFile(snapshotPath!, 'partial snapshot');

    abortController.abort();

    await vi.waitFor(() => {
      expect(mocks.killProcessGroup).toHaveBeenCalledExactlyOnceWith({
        pid: 54321,
        signal: 'SIGTERM',
      });
    });
    await expect(snapshotPromise).resolves.toBeUndefined();
    await expect(access(snapshotPath!)).rejects.toMatchObject({
      code: 'ENOENT',
    });

    completeMockChild(child, null, 'SIGTERM');
  });
});
