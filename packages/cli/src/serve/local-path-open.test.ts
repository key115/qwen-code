/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: local-path-open.ts（デーモンが動くマシンのデスクトップでフォルダーや
// ターミナルを開く機能）の単体テスト。routes/workspace-local-open.ts の HTTP ルートから使われる
// openPathLocally() / openTerminalLocally() と、起動時に機能を広告するか決める
// isLocalPathOpenAvailable() / isLocalTerminalAvailable()（server.ts / run-qwen-serve.ts）を検証する。
// 実際に Finder や explorer.exe を起動するわけにはいかないので、
// - node:child_process の execFile / spawn をモックに差し替え、渡されたコマンドと引数だけを検証する。
// - process.platform を spyOn で書き換え、1 つの OS 上で macOS / Windows / Linux の分岐をすべて通す。
// - Linux の「PATH 上に実行可能な xdg-open / gnome-terminal があるか」の判定は、一時ディレクトリに
//   中身が `exit 0` だけのダミー実行ファイルを置いて PATH をそこに向けることで再現する。

// 【補足】vi.hoisted() はモック関数を vi.mock() の工場関数より先に作るための仕組み。vi.mock() は
// ファイル先頭へ巻き上げ（hoist）られて import より前に実行されるため、通常の const は参照できない。
const { execFileAsyncMock, spawnMock } = vi.hoisted(() => ({
  execFileAsyncMock: vi.fn(),
  spawnMock: vi.fn(),
}));

// 【補足】本体は `promisify(execFile)` を使う。Node の promisify は関数に
// `Symbol.for('nodejs.util.promisify.custom')` があればそれを Promise 版として返すので、
// そこに execFileAsyncMock を仕込むことで「await execFileAsync(...)」の呼び出しを直接モックできる。
// default 側にも同じものを入れているのは、`import cp from 'node:child_process'` 形式の取り込みにも対応するため。
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const execFile = Object.assign(() => {}, {
    [Symbol.for('nodejs.util.promisify.custom')]: execFileAsyncMock,
  });
  return {
    ...actual,
    execFile,
    spawn: spawnMock,
    default: { ...actual, execFile, spawn: spawnMock },
  };
});

// 【補足】モック登録後に動的 import（トップレベル await）で読み込み、モック済みの child_process を使わせる。
const {
  openPathLocally,
  openTerminalLocally,
  isLocalPathOpenAvailable,
  isLocalTerminalAvailable,
  LocalPathOpenUnavailableError,
} = await import('./local-path-open.js');

// 【補足】以下はテスト用の PATH ディレクトリ群。各ディレクトリに 1 種類だけダミー実行ファイルを置き、
// PATH をどれに向けるかで「xdg-open だけある」「konsole だけある」等の環境を作り分ける。
// xdgOpenDirectoryEntryDir は「xdg-open という名前の“ディレクトリ”」があるケース（実行ファイル扱いしてはいけない）。
const xdgOpenDir = mkdtempSync(join(tmpdir(), 'open-xdg-'));
writeFileSync(join(xdgOpenDir, 'xdg-open'), '#!/bin/sh\nexit 0\n');
chmodSync(join(xdgOpenDir, 'xdg-open'), 0o755);
const emptyDir = mkdtempSync(join(tmpdir(), 'open-empty-'));
const xdgOpenDirectoryEntryDir = mkdtempSync(join(tmpdir(), 'open-subdir-'));
mkdirSync(join(xdgOpenDirectoryEntryDir, 'xdg-open'));
const gnomeTerminalDir = mkdtempSync(join(tmpdir(), 'open-gnome-'));
writeFileSync(join(gnomeTerminalDir, 'gnome-terminal'), '#!/bin/sh\nexit 0\n');
chmodSync(join(gnomeTerminalDir, 'gnome-terminal'), 0o755);
const konsoleDir = mkdtempSync(join(tmpdir(), 'open-konsole-'));
writeFileSync(join(konsoleDir, 'konsole'), '#!/bin/sh\nexit 0\n');
chmodSync(join(konsoleDir, 'konsole'), 0o755);
const xtermDir = mkdtempSync(join(tmpdir(), 'open-xterm-'));
writeFileSync(join(xtermDir, 'xterm'), '#!/bin/sh\nexit 0\n');
chmodSync(join(xtermDir, 'xterm'), 0o755);
// win32 launchers refuse a missing directory before spawning, so their tests
// must open a real one.
// win32 用の起動処理は spawn する前に存在しないディレクトリを拒否するので、そのテストでは実在するディレクトリを開く必要がある。
// 【補足】missingDir は作成しない（＝削除済みディレクトリの代わり）パス。
const existingDir = mkdtempSync(join(tmpdir(), 'open-existing-'));
const missingDir = join(tmpdir(), 'open-win32-missing');

// 【補足】process.platform の getter を差し替えて OS を偽装する。afterEach の vi.restoreAllMocks() で元に戻る。
function setPlatform(platform: NodeJS.Platform) {
  vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
}

// 【補足】spawn() が返す ChildProcess の偽物。`once(event, cb)` で指定イベントが来たときだけ
// 非同期（queueMicrotask）にコールバックを呼ぶ。
// - 'close': プロセスが終了した（Windows の explorer.exe / wt.exe の成功扱い）
// - 'error': 起動自体に失敗した（ENOENT = コマンドが見つからない）
// - 'spawn': 起動に成功した（Linux のターミナルは終了を待たず起動確認だけで成功扱い）
function fakeChild(result: 'close' | 'error' | 'spawn'): {
  once: (event: string, cb: (error?: Error) => void) => void;
  kill: () => void;
  unref: () => void;
} {
  return {
    once: (event: string, cb: (error?: Error) => void) => {
      if (event === result) {
        queueMicrotask(() =>
          cb(result === 'error' ? new Error('spawn ENOENT') : undefined),
        );
      }
    },
    kill: vi.fn(),
    unref: vi.fn(),
  };
}

beforeEach(() => {
  execFileAsyncMock.mockReset();
  spawnMock.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

// 【補足】フォルダーを OS のファイルマネージャーで開く処理。OS ごとの起動コマンドと、
// 失敗時に必ず LocalPathOpenUnavailableError に包まれる（ルート側でエラー応答に変換するため）ことを検証。
describe('openPathLocally', () => {
  it('opens the path with `open` on macOS', async () => {
    setPlatform('darwin');
    execFileAsyncMock.mockResolvedValue({ stdout: '' });

    await openPathLocally('/Users/me/code');

    expect(execFileAsyncMock).toHaveBeenCalledWith('open', ['/Users/me/code'], {
      timeout: 10_000,
    });
  });

  it('wraps an `open` failure on macOS', async () => {
    setPlatform('darwin');
    execFileAsyncMock.mockRejectedValue(new Error('boom'));

    await expect(openPathLocally('/tmp')).rejects.toBeInstanceOf(
      LocalPathOpenUnavailableError,
    );
  });

  // 【補足】Windows は execFile ではなく spawn を使う。explorer.exe は成功しても終了コード 1 を返すことがあるため、
  // 終了コードを見ない（下の 'spawn helper contracts' でも確認）。
  it('spawns explorer.exe on Windows and ignores its exit code', async () => {
    setPlatform('win32');
    spawnMock.mockReturnValue(fakeChild('close'));

    await openPathLocally(existingDir);

    expect(spawnMock).toHaveBeenCalledWith('explorer.exe', [existingDir], {
      stdio: 'ignore',
    });
  });

  it('wraps a spawn-level explorer.exe failure on Windows', async () => {
    setPlatform('win32');
    spawnMock.mockReturnValue(fakeChild('error'));

    await expect(openPathLocally(existingDir)).rejects.toBeInstanceOf(
      LocalPathOpenUnavailableError,
    );
  });

  // 【補足】explorer.exe は削除済みパスだとクイックアクセスを開いて成功扱いで終わってしまうため、spawn 前に拒否する（ターミナル側も同様）。
  it('rejects a deleted directory on Windows without spawning', async () => {
    setPlatform('win32');

    await expect(openPathLocally(missingDir)).rejects.toBeInstanceOf(
      LocalPathOpenUnavailableError,
    );
    await expect(openTerminalLocally(missingDir)).rejects.toBeInstanceOf(
      LocalPathOpenUnavailableError,
    );
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('opens the path with xdg-open on Linux', async () => {
    setPlatform('linux');
    execFileAsyncMock.mockResolvedValue({ stdout: '' });

    await openPathLocally('/home/me/code');

    expect(execFileAsyncMock).toHaveBeenCalledWith(
      'xdg-open',
      ['/home/me/code'],
      { timeout: 10_000 },
    );
  });

  it('wraps an xdg-open failure on Linux', async () => {
    setPlatform('linux');
    execFileAsyncMock.mockRejectedValue(new Error('boom'));

    await expect(openPathLocally('/tmp')).rejects.toBeInstanceOf(
      LocalPathOpenUnavailableError,
    );
  });

  // 【補足】対応外 OS（aix）では子プロセスを一切起動せずに「利用不可」を投げる。
  it('throws unavailable on an unsupported platform', async () => {
    setPlatform('aix');

    await expect(openPathLocally('/tmp')).rejects.toBeInstanceOf(
      LocalPathOpenUnavailableError,
    );
    expect(execFileAsyncMock).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  });
});

// 【補足】起動時に「このマシンで GUI を開けるか」を判定する関数。デーモンが SSH 越しやサービスとして
// 動いている場合、開いても誰の画面にも出ないので、機能を広告しない（false）必要がある。
// 第 1 引数は環境変数、第 2 引数（macOS のみ）は「プロセスの UID」と「コンソール（画面）にログイン中の UID」。
describe('isLocalPathOpenAvailable', () => {
  // 【補足】「GUI セッションである積極的な証拠」が必要:
  // - macOS: プロセスの UID とコンソールの UID が一致し、かつ SSH 接続でないこと（root=0 で動くデーモンは不可）。
  // - Windows: SESSIONNAME が 'Console'（対話ログオン）であること。未設定やサービス（'Services'）は不可。
  it('requires positive graphical-session evidence on macOS and Windows', () => {
    setPlatform('darwin');
    expect(
      isLocalPathOpenAvailable({}, { processUid: 0, consoleUid: 501 }),
    ).toBe(false);
    expect(
      isLocalPathOpenAvailable({}, { processUid: 501, consoleUid: 501 }),
    ).toBe(true);
    expect(
      isLocalPathOpenAvailable(
        { SSH_CONNECTION: 'remote' },
        { processUid: 501, consoleUid: 501 },
      ),
    ).toBe(false);
    setPlatform('win32');
    expect(isLocalPathOpenAvailable({})).toBe(false);
    expect(isLocalPathOpenAvailable({ SESSIONNAME: 'Console' })).toBe(true);
    expect(isLocalPathOpenAvailable({ SESSIONNAME: 'Services' })).toBe(false);
  });

  it('is unavailable on unsupported platforms', () => {
    setPlatform('aix');
    expect(isLocalPathOpenAvailable({ DISPLAY: ':0', PATH: xdgOpenDir })).toBe(
      false,
    );
  });

  // 【補足】Linux では DISPLAY（X11）か WAYLAND_DISPLAY が無ければ画面が無いとみなす。
  it('requires a display on Linux', () => {
    setPlatform('linux');
    expect(isLocalPathOpenAvailable({ PATH: xdgOpenDir })).toBe(false);
  });

  it('requires an executable xdg-open on PATH on Linux', () => {
    setPlatform('linux');
    expect(isLocalPathOpenAvailable({ DISPLAY: ':0', PATH: emptyDir })).toBe(
      false,
    );
    expect(isLocalPathOpenAvailable({ DISPLAY: ':0', PATH: xdgOpenDir })).toBe(
      true,
    );
    expect(
      isLocalPathOpenAvailable({
        WAYLAND_DISPLAY: 'wayland-0',
        PATH: xdgOpenDir,
      }),
    ).toBe(true);
  });

  it('rejects a directory named xdg-open on PATH on Linux', () => {
    setPlatform('linux');
    expect(
      isLocalPathOpenAvailable({
        DISPLAY: ':0',
        PATH: xdgOpenDirectoryEntryDir,
      }),
    ).toBe(false);
  });

  it('requires PATH to be set on Linux', () => {
    setPlatform('linux');
    expect(isLocalPathOpenAvailable({ DISPLAY: ':0' })).toBe(false);
  });
});

// 【補足】指定フォルダーを作業ディレクトリとしてターミナルを開く処理。
// - macOS: `open -a Terminal <path>`
// - Windows: wt.exe（Windows Terminal）→ 失敗したら PowerShell 経由で cmd.exe にフォールバック
// - Linux: PATH 上の gnome-terminal → konsole → xterm の順に最初に見つかったものを使う
describe('openTerminalLocally', () => {
  it('opens Terminal.app at the path on macOS', async () => {
    setPlatform('darwin');
    execFileAsyncMock.mockResolvedValue({ stdout: '' });

    await openTerminalLocally('/Users/me/code');

    expect(execFileAsyncMock).toHaveBeenCalledWith(
      'open',
      ['-a', 'Terminal', '/Users/me/code'],
      { timeout: 10_000 },
    );
  });

  it('wraps an `open` failure on macOS', async () => {
    setPlatform('darwin');
    execFileAsyncMock.mockRejectedValue(new Error('boom'));

    await expect(openTerminalLocally('/tmp')).rejects.toBeInstanceOf(
      LocalPathOpenUnavailableError,
    );
  });

  it('spawns wt.exe at the path on Windows and ignores its exit code', async () => {
    setPlatform('win32');
    spawnMock.mockReturnValue(fakeChild('close'));

    await openTerminalLocally(existingDir);

    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(spawnMock).toHaveBeenCalledWith('wt.exe', ['-d', existingDir], {
      stdio: 'ignore',
    });
  });

  it('falls back to a PowerShell-launched cmd window when wt.exe fails to spawn on Windows', async () => {
    setPlatform('win32');
    spawnMock
      .mockReturnValueOnce(fakeChild('error'))
      .mockReturnValueOnce(fakeChild('close'));

    await openTerminalLocally(existingDir);

    expect(spawnMock).toHaveBeenCalledTimes(2);
    expect(spawnMock).toHaveBeenNthCalledWith(
      1,
      'wt.exe',
      ['-d', existingDir],
      { stdio: 'ignore' },
    );
    // The directory travels as the child's working directory, never
    // embedded in a re-parsed command line.
    // ディレクトリはコマンドライン文字列に埋め込んで再解釈させるのではなく、子プロセスの環境変数
    // （QWEN_LOCAL_OPEN_DIR）として渡し、PowerShell 側で作業ディレクトリに使う。
    // 【補足】パスに `"` や `;` が含まれてもコマンドインジェクションにならないようにするための設計。
    expect(spawnMock).toHaveBeenNthCalledWith(
      2,
      'powershell.exe',
      [
        '-NoProfile',
        '-STA',
        '-Command',
        'Start-Process cmd.exe -WorkingDirectory "$env:QWEN_LOCAL_OPEN_DIR"',
      ],
      expect.objectContaining({
        stdio: 'ignore',
        env: expect.objectContaining({
          QWEN_LOCAL_OPEN_DIR: existingDir,
        }),
      }),
    );
  });

  it('wraps the failure when both wt.exe and the fallback fail on Windows', async () => {
    setPlatform('win32');
    spawnMock.mockReturnValue(fakeChild('error'));

    await expect(openTerminalLocally(existingDir)).rejects.toBeInstanceOf(
      LocalPathOpenUnavailableError,
    );
  });

  // 【補足】Linux のターミナルは長時間開いたままなので detached: true で起動し、'spawn' イベント
  // （起動成功）だけを待つ。vi.stubEnv() で PATH / DISPLAY を一時的に差し替える（afterEach で元に戻る）。
  it('spawns gnome-terminal with --working-directory on Linux', async () => {
    setPlatform('linux');
    vi.stubEnv('PATH', gnomeTerminalDir);
    vi.stubEnv('DISPLAY', ':0');
    spawnMock.mockReturnValue(fakeChild('spawn'));

    await openTerminalLocally(existingDir);

    expect(spawnMock).toHaveBeenCalledWith(
      join(gnomeTerminalDir, 'gnome-terminal'),
      [`--working-directory=${existingDir}`],
      { stdio: 'ignore', detached: true },
    );
  });

  it('spawns konsole with --workdir when gnome-terminal is absent on Linux', async () => {
    setPlatform('linux');
    vi.stubEnv('PATH', konsoleDir);
    vi.stubEnv('DISPLAY', ':0');
    spawnMock.mockReturnValue(fakeChild('spawn'));

    await openTerminalLocally(existingDir);

    expect(spawnMock).toHaveBeenCalledWith(
      join(konsoleDir, 'konsole'),
      ['--workdir', existingDir],
      { stdio: 'ignore', detached: true },
    );
  });

  // 【補足】xterm には作業ディレクトリ指定オプションが無いので `sh -c 'cd "$1" && exec シェル' sh <dir>` で起動する。
  // ディレクトリは位置引数 $1 として渡すため、スクリプト文字列に埋め込まれず安全。
  it('spawns xterm with a cd-and-exec shell line when it is the only terminal on Linux', async () => {
    setPlatform('linux');
    vi.stubEnv('PATH', xtermDir);
    vi.stubEnv('DISPLAY', ':0');
    spawnMock.mockReturnValue(fakeChild('spawn'));

    await openTerminalLocally(existingDir);

    expect(spawnMock).toHaveBeenCalledWith(
      join(xtermDir, 'xterm'),
      [
        '-e',
        'sh',
        '-c',
        'cd "$1" && exec "${SHELL:-/bin/sh}"',
        'sh',
        existingDir,
      ],
      { stdio: 'ignore', detached: true },
    );
  });

  it('skips xterm on a pure-Wayland session on Linux', async () => {
    setPlatform('linux');
    vi.stubEnv('PATH', xtermDir);
    vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0');
    vi.stubEnv('DISPLAY', '');

    // xterm is X11-only: with no DISPLAY there is no usable candidate even
    // though WAYLAND_DISPLAY is set.
    // xterm は X11 専用: WAYLAND_DISPLAY が設定されていても DISPLAY が無ければ使える候補は無い。
    await expect(openTerminalLocally(existingDir)).rejects.toBeInstanceOf(
      LocalPathOpenUnavailableError,
    );
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('rejects a deleted directory on Linux without spawning', async () => {
    setPlatform('linux');
    vi.stubEnv('PATH', gnomeTerminalDir);
    vi.stubEnv('DISPLAY', ':0');

    await expect(openTerminalLocally(missingDir)).rejects.toBeInstanceOf(
      LocalPathOpenUnavailableError,
    );
    expect(spawnMock).not.toHaveBeenCalled();
  });

  // 【補足】起動時の判定後にディスプレイが無くなった（ログアウト等）場合も、実行時に再確認して拒否する。
  it('rejects when the display went away after the boot-time probe on Linux', async () => {
    setPlatform('linux');
    vi.stubEnv('PATH', gnomeTerminalDir);
    vi.stubEnv('DISPLAY', '');
    vi.stubEnv('WAYLAND_DISPLAY', '');

    await expect(openTerminalLocally(existingDir)).rejects.toBeInstanceOf(
      LocalPathOpenUnavailableError,
    );
    expect(spawnMock).not.toHaveBeenCalled();
  });

  // 【補足】PATH の並び順（xterm が先頭）に関係なく、候補リストの優先順位で gnome-terminal が選ばれることを確認。
  it('prefers gnome-terminal over konsole and xterm on Linux', async () => {
    setPlatform('linux');
    vi.stubEnv(
      'PATH',
      [xtermDir, gnomeTerminalDir, konsoleDir].join(delimiter),
    );
    vi.stubEnv('DISPLAY', ':0');
    spawnMock.mockReturnValue(fakeChild('spawn'));

    await openTerminalLocally(existingDir);

    expect(spawnMock).toHaveBeenCalledWith(
      join(gnomeTerminalDir, 'gnome-terminal'),
      [`--working-directory=${existingDir}`],
      { stdio: 'ignore', detached: true },
    );
  });

  it('throws unavailable when no terminal emulator is on PATH on Linux', async () => {
    setPlatform('linux');
    vi.stubEnv('PATH', emptyDir);
    vi.stubEnv('DISPLAY', ':0');

    await expect(openTerminalLocally('/tmp')).rejects.toBeInstanceOf(
      LocalPathOpenUnavailableError,
    );
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('wraps a spawn-level terminal failure on Linux', async () => {
    setPlatform('linux');
    vi.stubEnv('PATH', gnomeTerminalDir);
    vi.stubEnv('DISPLAY', ':0');
    spawnMock.mockReturnValue(fakeChild('error'));

    await expect(openTerminalLocally('/tmp')).rejects.toBeInstanceOf(
      LocalPathOpenUnavailableError,
    );
  });

  it('throws unavailable on an unsupported platform', async () => {
    setPlatform('aix');

    await expect(openTerminalLocally('/tmp')).rejects.toBeInstanceOf(
      LocalPathOpenUnavailableError,
    );
    expect(execFileAsyncMock).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  });
});

// 【補足】ターミナルを開く機能を広告するかの判定。基本は isLocalPathOpenAvailable と同じだが、
// Linux では xdg-open ではなくターミナルエミュレーターの有無を見る。
describe('isLocalTerminalAvailable', () => {
  it('requires positive graphical-session evidence on macOS and Windows', () => {
    setPlatform('darwin');
    expect(
      isLocalTerminalAvailable({}, { processUid: 0, consoleUid: 501 }),
    ).toBe(false);
    expect(
      isLocalTerminalAvailable({}, { processUid: 501, consoleUid: 501 }),
    ).toBe(true);
    expect(
      isLocalTerminalAvailable(
        { SSH_CONNECTION: 'remote' },
        { processUid: 501, consoleUid: 501 },
      ),
    ).toBe(false);
    setPlatform('win32');
    expect(isLocalTerminalAvailable({})).toBe(false);
    expect(isLocalTerminalAvailable({ SESSIONNAME: 'Console' })).toBe(true);
    expect(isLocalTerminalAvailable({ SESSIONNAME: 'Services' })).toBe(false);
  });

  it('is unavailable on unsupported platforms', () => {
    setPlatform('aix');
    expect(
      isLocalTerminalAvailable({ DISPLAY: ':0', PATH: gnomeTerminalDir }),
    ).toBe(false);
  });

  it('requires a display on Linux', () => {
    setPlatform('linux');
    expect(isLocalTerminalAvailable({ PATH: gnomeTerminalDir })).toBe(false);
  });

  it('accepts any supported terminal emulator on PATH on Linux', () => {
    setPlatform('linux');
    expect(isLocalTerminalAvailable({ DISPLAY: ':0', PATH: emptyDir })).toBe(
      false,
    );
    expect(
      isLocalTerminalAvailable({ DISPLAY: ':0', PATH: gnomeTerminalDir }),
    ).toBe(true);
    expect(isLocalTerminalAvailable({ DISPLAY: ':0', PATH: konsoleDir })).toBe(
      true,
    );
    // xterm is X11-only: a pure-Wayland session must not count it.
    // xterm は X11 専用: 純粋な Wayland セッションでは候補に数えてはいけない（判定と起動処理の候補集合を一致させる）。
    expect(
      isLocalTerminalAvailable({
        WAYLAND_DISPLAY: 'wayland-0',
        PATH: xtermDir,
      }),
    ).toBe(false);
    expect(isLocalTerminalAvailable({ DISPLAY: ':0', PATH: xtermDir })).toBe(
      true,
    );
  });

  it('ignores xdg-open for the terminal probe on Linux', () => {
    setPlatform('linux');
    expect(isLocalTerminalAvailable({ DISPLAY: ':0', PATH: xdgOpenDir })).toBe(
      false,
    );
  });

  it('requires PATH to be set on Linux', () => {
    setPlatform('linux');
    expect(isLocalTerminalAvailable({ DISPLAY: ':0' })).toBe(false);
  });
});

// 【補足】子プロセス起動ヘルパーの共通の約束事: unref() でデーモンのイベントループから切り離す、
// 終了コードを無視する、固まった起動プログラムは kill してエラーにする、環境変数を引き継ぐ、など。
// openPathLocally / openTerminalLocally の第 2 引数はハングガードのタイムアウト（ms）で、テストでは 5ms に短縮している。
describe('spawn helper contracts', () => {
  // 【補足】unref() しないと、子プロセス（ターミナル）が生きている間デーモンのプロセスが終了できなくなる。
  it('detaches the long-lived terminal window from the daemon event loop', async () => {
    setPlatform('linux');
    vi.stubEnv('PATH', gnomeTerminalDir);
    vi.stubEnv('DISPLAY', ':0');
    spawnMock.mockReturnValue(fakeChild('spawn'));

    await openTerminalLocally(existingDir);

    const child = spawnMock.mock.results[0]?.value as {
      unref: ReturnType<typeof vi.fn>;
    };
    expect(child.unref).toHaveBeenCalled();
  });

  it('resolves even when explorer.exe exits non-zero on Windows', async () => {
    setPlatform('win32');
    spawnMock.mockReturnValue({
      once: (event: string, cb: (code?: number) => void) => {
        if (event === 'close') queueMicrotask(() => cb(1));
      },
      kill: vi.fn(),
      unref: vi.fn(),
    });

    // explorer.exe commonly exits 1 on a successful open; that is the whole
    // reason the exit code is ignored.
    // explorer.exe は開くのに成功しても終了コード 1 を返すことがよくある。終了コードを無視する理由はまさにそれ。
    await expect(openPathLocally(existingDir)).resolves.toBeUndefined();
  });

  // 【補足】once が何も呼ばない子プロセス（＝いつまでも close しない）でハングを再現する。
  it('kills and rejects a hung GUI launcher', async () => {
    setPlatform('win32');
    const child = { once: vi.fn(), kill: vi.fn(), unref: vi.fn() };
    spawnMock.mockReturnValue(child);

    await expect(openPathLocally(existingDir, 5)).rejects.toBeInstanceOf(
      LocalPathOpenUnavailableError,
    );
    expect(child.kill).toHaveBeenCalled();
  });

  it('does not fall back when a spawned wt.exe stalls and is killed by the hang guard', async () => {
    setPlatform('win32');
    const child = { once: vi.fn(), kill: vi.fn(), unref: vi.fn() };
    spawnMock.mockReturnValue(child);

    // The hang guard fired — wt.exe exists, it just never exited; launching
    // the PowerShell fallback here would open a second terminal.
    // ハングガードが発火した — wt.exe は存在し、単に終了しなかっただけ。ここで PowerShell の
    // フォールバックを起動すると、ターミナルが 2 つ開いてしまう。
    // 【補足】そのため「起動失敗（error）」のときだけフォールバックし、「タイムアウト」ではフォールバックしない。
    await expect(openTerminalLocally(existingDir, 5)).rejects.toBeInstanceOf(
      LocalPathOpenUnavailableError,
    );
    expect(child.kill).toHaveBeenCalled();
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(spawnMock).not.toHaveBeenCalledWith(
      'powershell.exe',
      expect.anything(),
      expect.anything(),
    );
  });

  it('kills and rejects a hung terminal spawn', async () => {
    setPlatform('linux');
    vi.stubEnv('PATH', gnomeTerminalDir);
    vi.stubEnv('DISPLAY', ':0');
    const child = { once: vi.fn(), kill: vi.fn(), unref: vi.fn() };
    spawnMock.mockReturnValue(child);

    await expect(openTerminalLocally(existingDir, 5)).rejects.toBeInstanceOf(
      LocalPathOpenUnavailableError,
    );
    expect(child.kill).toHaveBeenCalled();
  });

  // 【補足】env を指定すると既定では親の環境変数が引き継がれないため、本体は process.env をコピーした上で
  // QWEN_LOCAL_OPEN_DIR を追加している。PATH などが失われないことを確認する。
  it('inherits the daemon environment alongside the injected directory', async () => {
    setPlatform('win32');
    vi.stubEnv('QWEN_TEST_INHERITED_MARKER', 'present');
    spawnMock
      .mockReturnValueOnce(fakeChild('error'))
      .mockReturnValueOnce(fakeChild('close'));

    await openTerminalLocally(existingDir);

    expect(spawnMock).toHaveBeenNthCalledWith(
      2,
      'powershell.exe',
      [
        '-NoProfile',
        '-STA',
        '-Command',
        'Start-Process cmd.exe -WorkingDirectory "$env:QWEN_LOCAL_OPEN_DIR"',
      ],
      expect.objectContaining({
        stdio: 'ignore',
        env: expect.objectContaining({
          QWEN_LOCAL_OPEN_DIR: existingDir,
          QWEN_TEST_INHERITED_MARKER: 'present',
        }),
      }),
    );
  });

  // 【補足】SSH 接続の判定は SSH_CONNECTION だけでなく SSH_TTY も見ることを確認。
  it('rejects a darwin session over an SSH tty, not just SSH_CONNECTION', () => {
    setPlatform('darwin');
    expect(
      isLocalTerminalAvailable(
        { SSH_TTY: '/dev/ttys001' },
        { processUid: 501, consoleUid: 501 },
      ),
    ).toBe(false);
  });
});
