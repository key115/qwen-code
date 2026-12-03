/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { executeStatusLineCommand } from './executeStatusLineCommand.js';
import type { StatusLineCommandInput } from './types.js';

// 【補足】このファイルの役割: executeStatusLineCommand() のテスト。
// この関数はユーザー設定のステータスラインコマンドを子プロセスとしてシェルで起動し、
// buildStatusLineInput() で作った JSON を標準入力に渡して、標準出力（空行を除いたもの）を返す。
// 呼び出し元: packages/harness/cli/src/ui/components/StatusLine.tsx。主な検証観点:
//   1. シェルの選択: Linux/macOS は設定どおりのシェル、Windows は Git Bash があればそれ、無ければ PowerShell
//   2. シェルプレフィックス（コマンドを包むラッパー。例: ログ記録ツール）の適用と、ログに秘密を出さないこと
//   3. タイムアウト・中断（AbortSignal）時のプロセス終了処理:
//      POSIX では detached で独立したプロセスグループを作り、process.kill(-pid) でグループごと SIGTERM →
//      1.5 秒の猶予後も生きていれば SIGKILL。Windows は tree-kill でプロセスツリーを終了する。
//   4. タイマーを必ず片付けること（残ると TUI の終了が遅れる）
// 【補足】実プロセスは起動せず、spawn をモックして EventEmitter 製の偽の子プロセスを返し、
// 'data' / 'close' / 'error' イベントをテストから手動で発火させて挙動を再現する。

// 【補足】vi.hoisted() で作ったオブジェクトは vi.mock() のファクトリ（巻き上げられてファイル先頭で実行される）
// からも参照できる。普通の const だと、ファクトリ実行時点ではまだ初期化されておらず参照できない。
const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  getShellConfiguration: vi.fn(),
  getPlatform: vi.fn(),
  treeKill: vi.fn(),
  tryFindGitBashPathForOptionalRunner: vi.fn(),
  resolveShellPrefix: vi.fn(),
  wrapPosixShellCommand: vi.fn(),
  runLogger: {
    log: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock('node:child_process', () => ({
  spawn: mocks.spawn,
}));

vi.mock('tree-kill', () => ({
  default: mocks.treeKill,
}));

vi.mock('../utils/shell-utils.js', () => ({
  getShellConfiguration: mocks.getShellConfiguration,
}));

vi.mock('../utils/platform.js', () => ({
  getPlatform: mocks.getPlatform,
}));

vi.mock('../utils/windowsPaths.js', async (importOriginal) => {
  const actual = await importOriginal<
    typeof import('../utils/windowsPaths.js')
  >();
  return {
    ...actual,
    tryFindGitBashPathForOptionalRunner:
      mocks.tryFindGitBashPathForOptionalRunner,
  };
});

vi.mock('../utils/shell/shellPrefix.js', () => ({
  resolveShellPrefix: mocks.resolveShellPrefix,
  wrapPosixShellCommand: mocks.wrapPosixShellCommand,
}));

vi.mock('../utils/runLogger.js', () => ({
  runLogger: mocks.runLogger,
}));

// 【補足】テストで使う偽の子プロセスの型。本物の ChildProcess のうち、テスト対象が使う部分だけを持つ。
interface MockChildProcess extends EventEmitter {
  stdin: {
    write: ReturnType<typeof vi.fn>;
    end: ReturnType<typeof vi.fn>;
  };
  stdout: EventEmitter;
  stderr: EventEmitter;
  kill: ReturnType<typeof vi.fn>;
  killed: boolean;
  pid: number;
}

// 【補足】コマンドの標準入力に渡す JSON の元データ。workspace.current_dir（/workspace）が子プロセスの cwd になり、
// トップレベルの cwd（/fallback）は使われないことを各テストの spawn 引数で確認している。
const input: StatusLineCommandInput = {
  session_id: 'session-1',
  cwd: '/fallback',
  model: {
    id: 'model-1',
    display_name: 'Model One',
  },
  workspace: {
    current_dir: '/workspace',
    project_dir: '/workspace',
  },
};

describe('executeStatusLineCommand', () => {
  let child: MockChildProcess;
  const originalPath = process.env['PATH'];

  // 【補足】シェル探索などの非同期処理を経て spawn が呼ばれるまで待つヘルパー。
  const waitForSpawn = async () => {
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce());
  };

  // 【補足】既定の環境: Linux、Git Bash なし、シェルは /bin/bash -c、プレフィックスなし。
  // process.kill はモックして本物のシグナルを送らない（true = 成功扱い）。tree-kill は即座に成功コールバックを呼ぶ。
  // wrapPosixShellCommand は「プレフィックス::コマンド」という見分けやすい文字列を返すようにしてある。
  // 偽の子プロセスは pid 12345 で、プロセスグループへのシグナルは -12345 宛てになる。
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getPlatform.mockReturnValue('linux');
    mocks.tryFindGitBashPathForOptionalRunner.mockResolvedValue(null);
    mocks.getShellConfiguration.mockReturnValue({
      shell: 'bash',
      executable: '/bin/bash',
      argsPrefix: ['-c'],
    });
    mocks.resolveShellPrefix.mockReturnValue(undefined);
    vi.spyOn(process, 'kill').mockReturnValue(true);
    mocks.treeKill.mockImplementation(
      (
        _pid: number,
        _signal: NodeJS.Signals,
        callback: (error?: Error) => void,
      ) => callback(),
    );
    mocks.wrapPosixShellCommand.mockImplementation(
      (command: string, prefix: string) => `${prefix}::${command}`,
    );
    process.env['PATH'] = '/usr/bin';

    child = Object.assign(new EventEmitter(), {
      stdin: {
        write: vi.fn(),
        end: vi.fn(),
      },
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: vi.fn(),
      killed: false,
      pid: 12345,
    });
    mocks.spawn.mockReturnValue(child);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (originalPath === undefined) {
      delete process.env['PATH'];
    } else {
      process.env['PATH'] = originalPath;
    }
  });

  // 【補足】Windows で Git Bash が見つかった場合:
  //   - コマンドは 'bash status.sh ...' に正規化され、プレフィックスで包まれて Git Bash の -c で実行される
  //   - PATH の先頭に Git Bash のディレクトリが足され、SHELL も Git Bash になる
  //   - Windows ではプロセスグループを使わない（detached: false）、コンソール窓を出さない（windowsHide）
  //   - 入力 JSON が stdin に書かれて閉じられ、出力の空行は取り除かれる（'first\n\nsecond\n' → 'first\nsecond'）
  it('uses an available Git Bash for a wrapped Windows status line command', async () => {
    mocks.getPlatform.mockReturnValue('windows');
    mocks.tryFindGitBashPathForOptionalRunner.mockResolvedValue(
      'C:\\Program Files\\Git\\bin\\bash.exe',
    );
    mocks.resolveShellPrefix.mockReturnValue('/opt/tools/status logger');

    const resultPromise = executeStatusLineCommand(
      { type: 'command', command: 'status.sh --compact' },
      input,
    );
    await waitForSpawn();

    expect(mocks.wrapPosixShellCommand).toHaveBeenCalledWith(
      'bash status.sh --compact',
      '/opt/tools/status logger',
    );
    expect(mocks.spawn).toHaveBeenCalledWith(
      'C:\\Program Files\\Git\\bin\\bash.exe',
      ['-c', '/opt/tools/status logger::bash status.sh --compact'],
      expect.objectContaining({
        cwd: '/workspace',
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        detached: false,
        windowsHide: true,
        env: expect.objectContaining({
          PATH: 'C:\\Program Files\\Git\\bin;/usr/bin',
          SHELL: 'C:\\Program Files\\Git\\bin\\bash.exe',
        }),
      }),
    );
    expect(mocks.getShellConfiguration).not.toHaveBeenCalled();
    expect(child.stdin.write).toHaveBeenCalledWith(JSON.stringify(input));
    expect(child.stdin.end).toHaveBeenCalledOnce();

    child.stdout.emit('data', Buffer.from('first\n\nsecond\n'));
    child.emit('close', 0);

    await expect(resultPromise).resolves.toBe('first\nsecond');
  });

  // 【補足】Windows + Git Bash でプレフィックス未設定なら、包まずにそのまま実行すること（従来どおりの挙動）。
  it('keeps the Windows Git Bash baseline when no prefix is configured', async () => {
    mocks.getPlatform.mockReturnValue('windows');
    mocks.tryFindGitBashPathForOptionalRunner.mockResolvedValue(
      'C:\\Program Files\\Git\\bin\\bash.exe',
    );

    const resultPromise = executeStatusLineCommand(
      { type: 'command', command: 'status.sh --compact' },
      input,
    );
    await waitForSpawn();

    expect(mocks.resolveShellPrefix).toHaveBeenCalledOnce();
    expect(mocks.wrapPosixShellCommand).not.toHaveBeenCalled();
    expect(mocks.spawn).toHaveBeenCalledWith(
      'C:\\Program Files\\Git\\bin\\bash.exe',
      ['-c', 'bash status.sh --compact'],
      expect.objectContaining({
        cwd: '/workspace',
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        detached: false,
        windowsHide: true,
        env: expect.objectContaining({
          PATH: 'C:\\Program Files\\Git\\bin;/usr/bin',
          SHELL: 'C:\\Program Files\\Git\\bin\\bash.exe',
        }),
      }),
    );
    expect(mocks.getShellConfiguration).not.toHaveBeenCalled();

    child.stdout.emit('data', Buffer.from('ready'));
    child.emit('close', 0);
    await expect(resultPromise).resolves.toBe('ready');
  });

  // 【補足】Windows で Git Bash が無ければ PowerShell にフォールバックすること。
  // POSIX シェル用のプレフィックスは PowerShell には使えないので、プレフィックスの解決自体を行わない。
  it('falls back to PowerShell when Git Bash is unavailable on Windows', async () => {
    mocks.getPlatform.mockReturnValue('windows');
    mocks.tryFindGitBashPathForOptionalRunner.mockResolvedValue(null);
    mocks.getShellConfiguration.mockReturnValue({
      shell: 'powershell',
      executable: 'powershell.exe',
      argsPrefix: ['-NoProfile', '-Command'],
    });
    mocks.resolveShellPrefix.mockReturnValue('/opt/tools/status-logger');

    const resultPromise = executeStatusLineCommand(
      { type: 'command', command: 'Write-Output "ready"' },
      input,
    );
    await waitForSpawn();

    expect(
      mocks.tryFindGitBashPathForOptionalRunner,
    ).toHaveBeenCalledOnce();
    expect(mocks.resolveShellPrefix).not.toHaveBeenCalled();
    expect(mocks.wrapPosixShellCommand).not.toHaveBeenCalled();
    expect(mocks.spawn).toHaveBeenCalledWith(
      'powershell.exe',
      ['-NoProfile', '-Command', 'Write-Output "ready"'],
      expect.objectContaining({
        detached: false,
        shell: false,
        windowsHide: true,
      }),
    );

    child.stdout.emit('data', Buffer.from('ready'));
    child.emit('close', 0);
    await expect(resultPromise).resolves.toBe('ready');
  });

  // 【補足】Linux でプレフィックス無しなら、元のコマンドをそのまま bash -c で実行すること。
  // POSIX では detached: true（新しいプロセスグループのリーダーにする）で、後でグループごと終了できるようにする。
  it('passes the original command through when no prefix is configured', async () => {
    const resultPromise = executeStatusLineCommand(
      { type: 'command', command: 'status-script' },
      input,
    );
    await waitForSpawn();

    expect(mocks.wrapPosixShellCommand).not.toHaveBeenCalled();
    expect(mocks.spawn).toHaveBeenCalledWith(
      '/bin/bash',
      ['-c', 'status-script'],
      expect.objectContaining({ detached: true, shell: false }),
    );

    child.stdout.emit('data', Buffer.from('ok'));
    child.emit('close', 0);
    await expect(resultPromise).resolves.toBe('ok');
  });

  // 【補足】実行中はタイムアウト用のタイマーが 1 つだけあり、正常終了後には解除されている（0 個）こと。
  it('clears the main deadline after a successful command', async () => {
    vi.useFakeTimers();
    const resultPromise = executeStatusLineCommand(
      { type: 'command', command: 'status-script' },
      input,
    );
    await waitForSpawn();
    expect(vi.getTimerCount()).toBe(1);

    child.stdout.emit('data', Buffer.from('ok'));
    child.emit('close', 0);

    await expect(resultPromise).resolves.toBe('ok');
    expect(vi.getTimerCount()).toBe(0);
  });

  // 【補足】子プロセスの起動エラー（'error' イベント）でも例外にせず undefined を返し、タイマーを解除すること。
  // ステータスラインは補助表示なので、失敗しても TUI 全体を止めない設計。
  it('clears the main deadline after a child process error', async () => {
    vi.useFakeTimers();
    const resultPromise = executeStatusLineCommand(
      { type: 'command', command: 'status-script' },
      input,
    );
    await waitForSpawn();
    expect(vi.getTimerCount()).toBe(1);

    child.emit('error', new Error('spawn failed'));

    await expect(resultPromise).resolves.toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  // 【補足】設定上のシェルが PowerShell（pwsh）の場合は、どの OS でもプレフィックスで包まないこと。
  it('does not wrap PowerShell status line commands', async () => {
    mocks.getShellConfiguration.mockReturnValue({
      shell: 'powershell',
      executable: 'pwsh',
      argsPrefix: ['-NoProfile', '-Command'],
    });
    mocks.resolveShellPrefix.mockReturnValue('/opt/tools/status-logger');

    const resultPromise = executeStatusLineCommand(
      { type: 'command', command: 'Write-Output "ready"' },
      input,
    );
    await waitForSpawn();

    expect(mocks.resolveShellPrefix).not.toHaveBeenCalled();
    expect(mocks.wrapPosixShellCommand).not.toHaveBeenCalled();
    expect(mocks.spawn).toHaveBeenCalledWith(
      'pwsh',
      ['-NoProfile', '-Command', 'Write-Output "ready"'],
      expect.objectContaining({ shell: false }),
    );

    child.stdout.emit('data', Buffer.from('ready'));
    child.emit('close', 0);
    await expect(resultPromise).resolves.toBe('ready');
  });

  // 【補足】ログには元のコマンドだけを記録し、適用したプレフィックス（社内ツールのパスなど秘密になりうる）を出さないこと。
  // 第 5 引数 true は実行結果をログに残す logResult フラグ（第 3 引数は signal、第 4 引数はタイムアウト ms）。
  it('logs the original command instead of the applied prefix', async () => {
    mocks.resolveShellPrefix.mockReturnValue('/secret/wrapper');

    const resultPromise = executeStatusLineCommand(
      { type: 'command', command: 'safe-status-command' },
      input,
      undefined,
      5000,
      true,
    );
    await waitForSpawn();

    child.stdout.emit('data', Buffer.from('ready'));
    child.emit('close', 0);
    await resultPromise;

    expect(mocks.runLogger.log).toHaveBeenCalledWith(
      'StatusLine [safe-status-command] completed with status 0',
    );
    expect(mocks.runLogger.log).not.toHaveBeenCalledWith(
      expect.stringContaining('/secret/wrapper'),
    );
  });

  // 【補足】プレフィックスで包んだコマンドが非 0 で終了した場合も、結果は undefined（表示なし）となり、
  // 終了コードと stderr の内容が警告ログに出ること。包んだことで失敗時の扱いが変わらないことの確認。
  it('preserves non-zero stderr handling for a wrapped command', async () => {
    mocks.resolveShellPrefix.mockReturnValue('/opt/tools/status-logger');

    const resultPromise = executeStatusLineCommand(
      { type: 'command', command: 'failing-status-command' },
      input,
      undefined,
      5000,
      true,
    );
    await waitForSpawn();

    child.stderr.emit('data', Buffer.from('wrapper failed'));
    child.emit('close', 9);

    await expect(resultPromise).resolves.toBeUndefined();
    expect(mocks.runLogger.warn).toHaveBeenCalledWith(
      'StatusLine [failing-status-command] completed with status 9',
    );
    expect(mocks.runLogger.warn).toHaveBeenCalledWith(
      'StatusLine stderr: wrapper failed',
    );
  });

  // 【補足】中断（abort）時の終了手順（POSIX）を検証する:
  //   1. 結果は即座に undefined で返る。
  //   2. プロセスグループ全体（-12345）に SIGTERM を送る。tree-kill や child.kill は使わない。
  //   3. 1499ms 時点ではまだ SIGKILL を送らず、1500ms（猶予期間）で SIGKILL に格上げ（escalate）する。
  // プレフィックスのラッパーが孫プロセスを作っていても、グループ単位なら取りこぼさない。
  it('terminates the wrapped command tree and escalates on abort', async () => {
    vi.useFakeTimers();
    mocks.resolveShellPrefix.mockReturnValue('/opt/tools/status-logger');
    const controller = new AbortController();
    const resultPromise = executeStatusLineCommand(
      { type: 'command', command: 'slow-status-command' },
      input,
      controller.signal,
    );
    await waitForSpawn();

    controller.abort();

    await expect(resultPromise).resolves.toBeUndefined();
    // POSIX teardown must never fork `pgrep` via tree-kill.
    // POSIX での後片付けでは、tree-kill 経由で `pgrep` を fork してはならない。
    // 【補足】tree-kill は POSIX で子孫を探すために pgrep/ps を起動する。終了処理のたびに余計なプロセスを
    // 生むのを避けるため、プロセスグループへの直接シグナルで済ませている。
    expect(mocks.treeKill).not.toHaveBeenCalled();
    expect(child.kill).not.toHaveBeenCalled();
    expect(mocks.wrapPosixShellCommand).toHaveBeenCalledOnce();
    expect(process.kill).toHaveBeenCalledWith(-12345, 'SIGTERM');

    await vi.advanceTimersByTimeAsync(1499);
    expect(process.kill).not.toHaveBeenCalledWith(-12345, 'SIGKILL');
    await vi.advanceTimersByTimeAsync(1);
    expect(process.kill).toHaveBeenCalledWith(-12345, 'SIGKILL');
    expect(mocks.treeKill).not.toHaveBeenCalled();
  });

  // 【補足】タイムアウト（ここでは 100ms）でも中断時と同じ手順（グループへ SIGTERM → 1.5 秒後に SIGKILL）で
  // 終了させること。`advanceTimersByTimeAsync(0)` は保留中の Promise を進めて spawn まで到達させるための呼び出し。
  it('preserves timeout handling for wrapped commands', async () => {
    vi.useFakeTimers();
    mocks.resolveShellPrefix.mockReturnValue('/opt/tools/status-logger');
    const controller = new AbortController();
    const resultPromise = executeStatusLineCommand(
      { type: 'command', command: 'slow-status-command' },
      input,
      controller.signal,
      100,
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.spawn).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(100);

    await expect(resultPromise).resolves.toBeUndefined();
    expect(mocks.treeKill).not.toHaveBeenCalled();
    expect(process.kill).toHaveBeenCalledWith(-12345, 'SIGTERM');
    expect(child.kill).not.toHaveBeenCalled();
    expect(mocks.wrapPosixShellCommand).toHaveBeenCalledOnce();

    // `ChildProcess.killed` only records that a signal was sent. It must not
    // suppress the grace-period escalation while the process is still alive.
    // `ChildProcess.killed` は「シグナルを送った」ことを記録するだけである。プロセスがまだ生きている間に、
    // これを理由に猶予期間後の格上げ（SIGKILL）を省略してはならない。
    child.killed = true;
    await vi.advanceTimersByTimeAsync(1500);
    expect(process.kill).toHaveBeenCalledWith(-12345, 'SIGKILL');
    expect(mocks.treeKill).not.toHaveBeenCalled();
  });

  // 【補足】SIGTERM 後にプロセスグループが消えたら、SIGKILL を送らないこと。
  // process.kill(pid, 0) はシグナルを送らず「存在確認」だけを行う慣用句で、存在しなければ ESRCH 例外になる。
  // 手順: 中断 → SIGTERM 送信 → 100ms 間隔で生存確認 → ルートが close しグループも消える（ESRCH）
  //       → 1500ms 経っても SIGKILL は送られず、SIGTERM も 1 回きり。ルート pid（12345）単体の生存確認も行われる。
  // 既に終了したプロセスグループの pid が再利用され、無関係なプロセスを kill してしまう事故を防ぐ意味もある。
  it('does not escalate after the detached process group disappears', async () => {
    vi.useFakeTimers();
    let processTreeExited = false;
    const noSuchProcess = Object.assign(new Error('no such process'), {
      code: 'ESRCH',
    });
    const processKill = vi
      .mocked(process.kill)
      .mockImplementation((_pid, signal) => {
        if (signal === 0 && processTreeExited) throw noSuchProcess;
        return true;
      });
    const controller = new AbortController();
    const resultPromise = executeStatusLineCommand(
      { type: 'command', command: 'slow-status-command' },
      input,
      controller.signal,
    );
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();

    await expect(resultPromise).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(0);
    expect(processKill).toHaveBeenCalledWith(-12345, 0);
    child.emit('close', null);
    processTreeExited = true;

    await vi.advanceTimersByTimeAsync(99);
    expect(processKill).not.toHaveBeenCalledWith(-12345, 'SIGKILL');
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(1400);

    expect(mocks.treeKill).not.toHaveBeenCalled();
    expect(
      processKill.mock.calls.filter(
        ([pid, signal]) => pid === -12345 && signal === 'SIGTERM',
      ),
    ).toHaveLength(1);
    expect(processKill).toHaveBeenCalledWith(12345, 0);
    expect(processKill).not.toHaveBeenCalledWith(-12345, 'SIGKILL');
  });

  // 【補足】ルートのシェルが終了（close）しても、グループ内に生き残った子孫がいれば（存在確認が成功すれば）
  // 猶予後に SIGKILL を送ること。シェルだけ終わってバックグラウンドの子が残るケースへの対策。
  it('force-kills the surviving process group after the root exits', async () => {
    vi.useFakeTimers();
    const processKill = vi.mocked(process.kill);
    const controller = new AbortController();
    const resultPromise = executeStatusLineCommand(
      { type: 'command', command: 'slow-status-command' },
      input,
      controller.signal,
    );
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();

    await expect(resultPromise).resolves.toBeUndefined();
    child.emit('close', null);
    await vi.advanceTimersByTimeAsync(1500);

    expect(processKill).toHaveBeenCalledWith(-12345, 0);
    expect(processKill).toHaveBeenCalledWith(-12345, 'SIGKILL');
    expect(mocks.treeKill).not.toHaveBeenCalled();
  });

  // 【補足】Windows ではプロセスグループの存在確認ができないため、ルートが close した後でも
  // tree-kill で SIGTERM → 猶予後に SIGKILL を必ず送ること。process.kill は使わない。
  it('does not suppress the Windows force tree-kill after root close', async () => {
    vi.useFakeTimers();
    mocks.getPlatform.mockReturnValue('windows');
    mocks.tryFindGitBashPathForOptionalRunner.mockResolvedValue(
      'C:\\Program Files\\Git\\bin\\bash.exe',
    );
    const controller = new AbortController();
    const resultPromise = executeStatusLineCommand(
      { type: 'command', command: 'slow-status-command' },
      input,
      controller.signal,
    );
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();

    await expect(resultPromise).resolves.toBeUndefined();
    child.emit('close', null);
    await vi.advanceTimersByTimeAsync(1500);

    expect(mocks.treeKill).toHaveBeenCalledWith(
      12345,
      'SIGTERM',
      expect.any(Function),
    );
    expect(mocks.treeKill).toHaveBeenCalledWith(
      12345,
      'SIGKILL',
      expect.any(Function),
    );
    expect(process.kill).not.toHaveBeenCalled();
  });

  // 【補足】pid が 1 のような危険な値の場合は、プロセスグループへのシグナルを一切送らないこと（安全装置）。
  it('refuses to signal a process group for an unsafe root pid', async () => {
    vi.useFakeTimers();
    child.pid = 1;
    const controller = new AbortController();
    const resultPromise = executeStatusLineCommand(
      { type: 'command', command: 'slow-status-command' },
      input,
      controller.signal,
    );
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();

    await expect(resultPromise).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(1500);

    // `process.kill(-1, …)` would hit every process the user owns.
    // `process.kill(-1, …)` だと、ユーザーが所有するすべてのプロセスにシグナルが届いてしまう。
    expect(process.kill).not.toHaveBeenCalled();
    expect(mocks.treeKill).not.toHaveBeenCalled();
  });

  // 【補足】シグナル送信時にグループが既に無い（ESRCH）のは正常な競合なので、デバッグログも出さないこと。
  it('stays silent when the process group is already gone', async () => {
    vi.useFakeTimers();
    const noSuchProcess = Object.assign(new Error('no such process'), {
      code: 'ESRCH',
    });
    const processKill = vi.mocked(process.kill).mockImplementation(() => {
      throw noSuchProcess;
    });
    const controller = new AbortController();
    const resultPromise = executeStatusLineCommand(
      { type: 'command', command: 'slow-status-command' },
      input,
      controller.signal,
    );
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();

    await expect(resultPromise).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(1500);

    expect(processKill).toHaveBeenCalledWith(-12345, 'SIGTERM');
    expect(mocks.runLogger.debug).not.toHaveBeenCalledWith(
      expect.stringContaining('StatusLine process group'),
    );
  });

  // 【補足】権限不足（EPERM）など ESRCH 以外の失敗は、調査できるようデバッグログに記録すること（例外にはしない）。
  it('debug-logs a non-ESRCH process group failure', async () => {
    vi.useFakeTimers();
    vi.mocked(process.kill).mockImplementation((_pid, signal) => {
      if (signal === 0) return true;
      throw Object.assign(new Error('operation not permitted'), {
        code: 'EPERM',
      });
    });
    const controller = new AbortController();
    const resultPromise = executeStatusLineCommand(
      { type: 'command', command: 'slow-status-command' },
      input,
      controller.signal,
    );
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();

    await expect(resultPromise).resolves.toBeUndefined();

    expect(mocks.runLogger.debug).toHaveBeenCalledWith(
      'StatusLine process group SIGTERM failed: operation not permitted',
    );
  });

  // 【補足】Windows で Git Bash の探索が終わらない（永遠に pending の Promise）うちに中断された場合、
  // 探索の完了を待たずに undefined を返し、タイマーも片付け、プロセスを起動しないこと。
  it('aborts while Windows shell discovery is still pending', async () => {
    vi.useFakeTimers();
    mocks.getPlatform.mockReturnValue('windows');
    mocks.tryFindGitBashPathForOptionalRunner.mockReturnValue(
      new Promise(() => undefined),
    );
    const controller = new AbortController();

    const resultPromise = executeStatusLineCommand(
      { type: 'command', command: 'status-script' },
      input,
      controller.signal,
    );
    expect(vi.getTimerCount()).toBe(1);
    controller.abort();

    await expect(resultPromise).resolves.toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  // 【補足】呼び出し時点で既に中断済みの signal なら、Git Bash の探索すら始めずに即座に返すこと（無駄な処理の回避）。
  it('does not start Windows shell discovery for a pre-aborted request', async () => {
    mocks.getPlatform.mockReturnValue('windows');
    const controller = new AbortController();
    controller.abort();

    await expect(
      executeStatusLineCommand(
        { type: 'command', command: 'status-script' },
        input,
        controller.signal,
      ),
    ).resolves.toBeUndefined();
    expect(
      mocks.tryFindGitBashPathForOptionalRunner,
    ).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  // 【補足】シェル探索にかかる時間もタイムアウトに含めること。探索が詰まっても 100ms で諦めて undefined を返す。
  it('counts Windows shell discovery against the status line timeout', async () => {
    vi.useFakeTimers();
    mocks.getPlatform.mockReturnValue('windows');
    mocks.tryFindGitBashPathForOptionalRunner.mockReturnValue(
      new Promise(() => undefined),
    );

    const resultPromise = executeStatusLineCommand(
      { type: 'command', command: 'status-script' },
      input,
      undefined,
      100,
    );
    await vi.advanceTimersByTimeAsync(100);

    await expect(resultPromise).resolves.toBeUndefined();
    expect(mocks.spawn).not.toHaveBeenCalled();
  });
});
