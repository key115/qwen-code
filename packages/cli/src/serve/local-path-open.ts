/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile, spawn } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';

// 【補足】このファイルの役割: デーモンが動いているマシンのデスクトップ上で、ワークスペースの
// フォルダーをファイルマネージャー（macOS: open、Windows: explorer.exe、Linux: xdg-open）で開いたり、
// そのフォルダーを作業ディレクトリとしてターミナルを開いたりする「ローカルで開く」機能。
// - isLocalPathOpenAvailable() / isLocalTerminalAvailable(): 起動時に GUI セッションの有無を調べ、
//   `/capabilities` で機能を広告するかを決める（server.ts / run-qwen-serve.ts から呼ばれる）。
// - openPathLocally() / openTerminalLocally(): routes/workspace-local-open.ts の HTTP ルートから呼ばれ、
//   失敗時は LocalPathOpenUnavailableError を投げる（ルート側で 501 等に変換）。
// 子プロセスはシェルを介さず引数配列で起動し、パスがコマンドラインとして解釈されないようにしている。
const execFileAsync = promisify(execFile);

// `open` / `explorer.exe` / `xdg-open` hand off to the GUI and return
// immediately; the timeout only guards against a hung launcher.
// `open` / `explorer.exe` / `xdg-open` は GUI に処理を渡してすぐ戻る。タイムアウトは
// 起動プログラムが固まった場合の保険にすぎない。
const OPEN_TIMEOUT_MS = 10_000;

// Linux terminal emulators tried in order; the first executable on PATH wins.
// 順に試す Linux のターミナルエミュレーター。PATH 上で最初に見つかった実行可能ファイルを使う。
// 【補足】`as const` を付けると配列が読み取り専用のタプル型（各要素がリテラル型）になる。
const LINUX_TERMINAL_NAMES = ['gnome-terminal', 'konsole', 'xterm'] as const;

// xterm is X11-only (Xt/Xaw, no Wayland backend): on a pure-Wayland session
// (no DISPLAY / Xwayland) it can only exit with "cannot open display", so
// probe and spawner must consider the same reduced candidate set.
//
// 日本語
// xterm は X11 専用（Xt/Xaw を使い、Wayland バックエンドが無い）: 純粋な Wayland セッション
// （DISPLAY も Xwayland も無い）では "cannot open display" で終了するしかないので、事前判定（probe）と
// 起動処理（spawner）は同じ縮小した候補集合を使う必要がある。
function linuxTerminalCandidates(
  env: Readonly<Record<string, string | undefined>>,
): readonly string[] {
  return env['DISPLAY']
    ? LINUX_TERMINAL_NAMES
    : LINUX_TERMINAL_NAMES.filter((name) => name !== 'xterm');
}

// 【補足】「ローカルで開く」ができなかったことを表すエラー。routes/workspace-local-open.ts が捕捉する。
export class LocalPathOpenUnavailableError extends Error {}

// A spawned launcher that never exited within the timeout and was killed —
// distinct from a spawn-level failure, so the wt.exe fallback does not treat
// a stalled-but-running terminal as "wt.exe missing" and double-open.
//
// 日本語
// 起動したランチャーがタイムアウト内に終了せず強制終了されたことを表す。起動自体の失敗とは区別する。
// これにより wt.exe のフォールバック処理が、止まっているが動いているターミナルを「wt.exe が無い」と
// 誤認して二重に開くことを防ぐ。
class SpawnHangError extends Error {}

// 【補足】macOS で GUI セッションを判定するための UID。processUid はこのプロセスの実行ユーザー、
// consoleUid は /dev/console の所有者（＝現在画面にログインしているユーザー）。
interface MacOsSessionUids {
  readonly processUid?: number;
  readonly consoleUid?: number;
}

function defaultMacOsSessionUids(): MacOsSessionUids | undefined {
  return process.platform === 'darwin' ? readMacOsSessionUids() : undefined;
}

// Shared darwin/win32 graphical-session evidence. Returns undefined on other
// platforms so the caller falls through to its own platform probe.
// macOS/Windows 共通の GUI セッション判定。他のプラットフォームでは undefined を返し、
// 呼び出し元がそれぞれのプラットフォーム別判定に進めるようにする。
// 【補足】macOS: root 以外で、画面のログインユーザーと同一 UID、かつ SSH 経由でないこと。
// Windows: SESSIONNAME があり "services"（サービスセッション）でないこと。
function hasGuiSession(
  env: Readonly<Record<string, string | undefined>>,
  macOsSessionUids: MacOsSessionUids | undefined,
): boolean | undefined {
  if (process.platform === 'darwin') {
    return (
      macOsSessionUids?.processUid !== undefined &&
      macOsSessionUids.processUid > 0 &&
      macOsSessionUids.consoleUid === macOsSessionUids.processUid &&
      !env['SSH_CONNECTION'] &&
      !env['SSH_TTY']
    );
  }
  if (process.platform === 'win32') {
    const sessionName = env['SESSIONNAME']?.trim();
    return Boolean(sessionName && sessionName.toLowerCase() !== 'services');
  }
  return undefined;
}

function findExecutableOnPath(
  env: Readonly<Record<string, string | undefined>>,
  names: readonly string[],
): string | undefined {
  // Names outer: the caller's preference order wins over PATH order.
  // 名前のループを外側にする: PATH の順序より呼び出し元の優先順位を優先させるため。
  for (const name of names) {
    for (const dir of (env['PATH'] ?? '').split(delimiter)) {
      if (dir === '') continue;
      const candidate = join(dir, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return undefined;
}

// Startup probe so `/capabilities` can omit the local-open feature on headless
// hosts and clients hide the Open-locally affordance instead of surfacing a
// guaranteed `cannot open display` failure. Same session evidence as the
// native directory picker probe; only the Linux launcher differs (xdg-open
// instead of zenity).
//
// 日本語
// 起動時の判定。画面の無いホストでは `/capabilities` から「ローカルで開く」機能を省き、
// クライアントが確実に `cannot open display` で失敗する操作を表示する代わりに、「ローカルで開く」
// ボタンを隠せるようにする。セッションの判定根拠はネイティブのディレクトリ選択ダイアログの判定と同じで、
// Linux の起動プログラムだけが異なる（zenity ではなく xdg-open）。
export function isLocalPathOpenAvailable(
  env: Readonly<Record<string, string | undefined>> = process.env,
  macOsSessionUids = defaultMacOsSessionUids(),
): boolean {
  const guiSession = hasGuiSession(env, macOsSessionUids);
  if (guiSession !== undefined) return guiSession;
  if (process.platform !== 'linux') return false;
  if (!env['DISPLAY'] && !env['WAYLAND_DISPLAY']) return false;
  return findExecutableOnPath(env, ['xdg-open']) !== undefined;
}

// Same session evidence as isLocalPathOpenAvailable; on Linux any one common
// terminal emulator on PATH is enough.
// 判定根拠は isLocalPathOpenAvailable と同じ。Linux では一般的なターミナルエミュレーターが
// PATH 上に 1 つでもあれば十分とする。
export function isLocalTerminalAvailable(
  env: Readonly<Record<string, string | undefined>> = process.env,
  macOsSessionUids = defaultMacOsSessionUids(),
): boolean {
  const guiSession = hasGuiSession(env, macOsSessionUids);
  if (guiSession !== undefined) return guiSession;
  if (process.platform !== 'linux') return false;
  if (!env['DISPLAY'] && !env['WAYLAND_DISPLAY']) return false;
  return findExecutableOnPath(env, linuxTerminalCandidates(env)) !== undefined;
}

// 【補足】process.getuid は Windows では存在しないため `?.()` で呼ぶ。読み取りに失敗したら空オブジェクト
// （＝GUI セッションなしと判定される）を返す。
function readMacOsSessionUids(): MacOsSessionUids {
  try {
    return {
      processUid: process.getuid?.(),
      consoleUid: statSync('/dev/console').uid,
    };
  } catch {
    return {};
  }
}

function isExecutableFile(file: string): boolean {
  try {
    // A directory passes an X_OK probe (search permission) but cannot be
    // exec'd, so it must not count as an installed xdg-open.
    // ディレクトリは X_OK の判定（検索権限）を通ってしまうが実行はできないので、
    // インストール済みの xdg-open とみなしてはならない。
    if (!statSync(file).isFile()) return false;
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// `timeoutMs` exists for tests; production callers use the default.
// `timeoutMs` はテスト用。本番の呼び出し元はデフォルト値を使う。
// 【補足】指定フォルダーを OS のファイルマネージャーで開く。timeoutMs が効くのは Windows 経路のみで、
// macOS/Linux は常に OPEN_TIMEOUT_MS を使う。起動失敗は LocalPathOpenUnavailableError に包み直す。
export async function openPathLocally(
  path: string,
  timeoutMs?: number,
): Promise<void> {
  try {
    if (process.platform === 'darwin') {
      await execFileAsync('open', [path], { timeout: OPEN_TIMEOUT_MS });
      return;
    }

    if (process.platform === 'win32') {
      // explorer.exe opens Quick Access for a deleted directory and still
      // exits 0, which would report a successful open for a workspace that
      // no longer exists — darwin/linux fail that case in the launcher, so
      // probe first here.
      //
      // 日本語
      // explorer.exe は削除済みのディレクトリを指定されるとクイックアクセスを開き、それでも終了コード 0 を
      // 返すため、もう存在しないワークスペースを開けたと報告してしまう。macOS/Linux ではランチャー側で
      // その場合に失敗するので、ここでは先に存在を確認する。
      assertPathExists(path);
      await spawnAndIgnoreExitCode('explorer.exe', [path], { timeoutMs });
      return;
    }

    if (process.platform === 'linux') {
      await execFileAsync('xdg-open', [path], { timeout: OPEN_TIMEOUT_MS });
      return;
    }
  } catch (error) {
    throw new LocalPathOpenUnavailableError(
      error instanceof Error ? error.message : String(error),
    );
  }

  throw new LocalPathOpenUnavailableError(
    `Local path open is not supported on ${process.platform}`,
  );
}

function assertPathExists(path: string): void {
  try {
    statSync(path);
  } catch {
    throw new LocalPathOpenUnavailableError(`Path does not exist: ${path}`);
  }
}

// `timeoutMs` exists for tests; production callers use the default.
// `timeoutMs` はテスト用。本番の呼び出し元はデフォルト値を使う。
// 【補足】指定フォルダーを作業ディレクトリとしてターミナルを開く。macOS は Terminal.app、
// Windows は Windows Terminal（無ければ cmd）、Linux は PATH 上のターミナルエミュレーター。
export async function openTerminalLocally(
  path: string,
  timeoutMs?: number,
): Promise<void> {
  try {
    if (process.platform === 'darwin') {
      await execFileAsync('open', ['-a', 'Terminal', path], {
        timeout: OPEN_TIMEOUT_MS,
      });
      return;
    }

    if (process.platform === 'win32') {
      // Same deleted-directory honesty as the folder open: wt.exe ignores a
      // missing -d target and opens its default profile directory.
      // フォルダーを開く場合と同じく、削除済みディレクトリについて正直に報告する: wt.exe は
      // 存在しない -d の指定を無視して、デフォルトプロファイルのディレクトリを開いてしまう。
      assertPathExists(path);
      await spawnWindowsTerminal(path, timeoutMs);
      return;
    }

    if (process.platform === 'linux') {
      // win32 parity: a deleted directory must not report a successful open.
      // Windows と同じ扱い: 削除済みのディレクトリで「開けた」と報告してはならない。
      assertPathExists(path);
      await spawnLinuxTerminal(path, timeoutMs);
      return;
    }
  } catch (error) {
    if (error instanceof LocalPathOpenUnavailableError) throw error;
    throw new LocalPathOpenUnavailableError(
      error instanceof Error ? error.message : String(error),
    );
  }

  throw new LocalPathOpenUnavailableError(
    `Local terminal open is not supported on ${process.platform}`,
  );
}

// wt.exe (Windows Terminal) is absent on older installs; fall back to a
// PowerShell-launched cmd window.
// wt.exe（Windows Terminal）は古い環境には無い。その場合は PowerShell 経由で cmd ウィンドウを開く。
async function spawnWindowsTerminal(
  path: string,
  timeoutMs?: number,
): Promise<void> {
  try {
    await spawnAndIgnoreExitCode('wt.exe', ['-d', path], { timeoutMs });
  } catch (error) {
    // A wt.exe that spawned but stalled is killed by the hang guard; the
    // fallback would then double-open, so only a spawn-level failure (wt.exe
    // absent) falls back.
    // 起動したが止まった wt.exe はハングガードで強制終了される。その後フォールバックすると二重に
    // 開いてしまうので、起動自体の失敗（wt.exe が無い）の場合だけフォールバックする。
    if (error instanceof SpawnHangError) throw error;
    // The directory travels as the child's working directory, never through
    // a parsed command line: cmd.exe `start` disagrees with CreateProcess
    // quoting, and any `cd /d "<path>"` form re-exposes cmd's %VAR%
    // expansion. PowerShell expands the env var into a parameter value, and
    // the assertPathExists pre-check keeps a missing directory a clean 501
    // instead of a raw Start-Process error.
    //
    // 日本語
    // ディレクトリは子プロセスの作業ディレクトリとして渡し、解析されるコマンドラインには決して含めない:
    // cmd.exe の `start` は CreateProcess と引用符の解釈が食い違い、`cd /d "<path>"` のような形は
    // cmd の %VAR% 展開を再び招いてしまう。PowerShell は環境変数をパラメーター値として展開する。
    // また assertPathExists による事前確認で、存在しないディレクトリは生の Start-Process エラーではなく
    // きれいな 501 になる。
    // 【補足】パスに `%` や `"` が含まれてもコマンドインジェクションにならないよう、環境変数
    // QWEN_LOCAL_OPEN_DIR 経由で渡している（セキュリティ上の設計）。
    await spawnAndIgnoreExitCode(
      'powershell.exe',
      [
        '-NoProfile',
        '-STA',
        '-Command',
        'Start-Process cmd.exe -WorkingDirectory "$env:QWEN_LOCAL_OPEN_DIR"',
      ],
      { extraEnv: { QWEN_LOCAL_OPEN_DIR: path }, timeoutMs },
    );
  }
}

async function spawnLinuxTerminal(
  path: string,
  timeoutMs?: number,
): Promise<void> {
  const env = process.env;
  // The capability probe runs once at boot; a display that went away since
  // must not report a successful open now.
  // 機能判定は起動時に 1 回だけ行われる。その後ディスプレイが無くなった場合に「開けた」と報告してはならない。
  if (!env['DISPLAY'] && !env['WAYLAND_DISPLAY']) {
    throw new LocalPathOpenUnavailableError('No display server available');
  }
  const terminal = findExecutableOnPath(env, linuxTerminalCandidates(env));
  if (terminal === undefined) {
    throw new LocalPathOpenUnavailableError(
      'No terminal emulator found on PATH',
    );
  }
  const name = terminal.split(/[\\/]/).pop();
  if (name === 'gnome-terminal') {
    await spawnLongLived(terminal, [`--working-directory=${path}`], timeoutMs);
    return;
  }
  if (name === 'konsole') {
    await spawnLongLived(terminal, ['--workdir', path], timeoutMs);
    return;
  }
  // 【補足】xterm には作業ディレクトリ指定オプションが無いため、`sh -c 'cd "$1" && exec シェル'` で
  // 移動してからログインシェルを起動する。パスは位置引数 $1 として渡すので、シェル構文として解釈されない。
  await spawnLongLived(
    terminal,
    ['-e', 'sh', '-c', 'cd "$1" && exec "${SHELL:-/bin/sh}"', 'sh', path],
    timeoutMs,
  );
}

// explorer.exe / wt.exe commonly exit 1 even when they did open the folder,
// so their exit code is meaningless; only a spawn-level failure (ENOENT,
// EACCES, ...) or a hang is a real error.
// explorer.exe / wt.exe は実際にフォルダーを開けた場合でも終了コード 1 を返すことがよくあるため、
// 終了コードには意味が無い。本当のエラーは起動自体の失敗（ENOENT、EACCES など）かハングだけである。
// 【補足】子プロセスの終了（'close'）で resolve、起動失敗（'error'）かタイムアウトで reject する。
function spawnAndIgnoreExitCode(
  command: string,
  args: readonly string[],
  options: { extraEnv?: Record<string, string>; timeoutMs?: number } = {},
): Promise<void> {
  const { extraEnv, timeoutMs = OPEN_TIMEOUT_MS } = options;
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      stdio: 'ignore',
      ...(extraEnv ? { env: { ...process.env, ...extraEnv } } : {}),
    });
    const timer = setTimeout(() => {
      child.kill();
      reject(
        new SpawnHangError(`${command} did not exit within ${timeoutMs}ms`),
      );
    }, timeoutMs);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

// Terminal windows are long-lived child processes: resolve as soon as the OS
// accepts the spawn and detach so the daemon's lifetime stays independent of
// the window. Only a spawn-level failure is an error.
// ターミナルウィンドウは長時間動き続ける子プロセスである: OS が起動を受け付けた時点（'spawn' イベント）で
// resolve し、切り離して（detach）デーモンの寿命がウィンドウと独立するようにする。エラーとするのは
// 起動自体の失敗だけ。
// 【補足】detached: true と unref() により、子プロセスが動いていてもデーモンは終了でき、
// デーモンが終了してもターミナルは閉じない。
function spawnLongLived(
  command: string,
  args: readonly string[],
  timeoutMs = OPEN_TIMEOUT_MS,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      stdio: 'ignore',
      detached: true,
    });
    const timer = setTimeout(() => {
      child.kill();
      reject(
        new SpawnHangError(`${command} did not spawn within ${timeoutMs}ms`),
      );
    }, timeoutMs);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('spawn', () => {
      clearTimeout(timer);
      child.unref();
      resolve();
    });
  });
}
