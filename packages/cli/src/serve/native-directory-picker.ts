/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: OS ネイティブのフォルダ選択ダイアログを開き、Web Shell の
// 「Browse」ボタンからワークスペースのフォルダを選べるようにする。
// - isNativeDirectoryPickerAvailable(): 起動時に GUI ダイアログを出せる環境かを判定（/capabilities 用）
// - pickNativeDirectory(): macOS は osascript（JXA）、Windows は PowerShell の FolderBrowserDialog、
//   Linux は zenity を子プロセスとして実行し、選ばれたパスを返す
// 呼び出し元: packages/cli/src/serve/run-qwen-serve.ts・server.ts（可用性判定）、
// routes/workspace-management.ts（ダイアログ起動）。
import { execFile } from 'node:child_process';
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';

// 【補足】コールバック形式の execFile を Promise 化したもの（await で stdout/stderr を受け取れる）。
const execFileAsync = promisify(execFile);

// Matches the SDK client's 5-minute ceiling so a dismissed dialog cannot leave
// an orphaned native picker (and its visible GUI) running after the request
// that spawned it is gone.
// SDK クライアント側の 5 分の上限に合わせている。（クライアント側の）ダイアログが閉じられ、ピッカーを
// 起動した要求が既に無くなった後も、孤立したネイティブピッカー（と表示中の GUI）が動き続けることがないようにするため。
const PICKER_TIMEOUT_MS = 300_000;

// Zenity's wording for an unreachable display is version-specific: zenity 3
// prints `cannot open display`, zenity 4 prints `Failed to open display`.
// ディスプレイに接続できない場合の zenity のメッセージはバージョンで異なる:
// zenity 3 は `cannot open display`、zenity 4 は `Failed to open display` と出力する。
const ZENITY_DISPLAY_FAILURE = /(cannot|failed to) open display/i;

// A `:<n>` DISPLAY is served by a local X server over `/tmp/.X11-unix/X<n>`.
// An env var alone says nothing about whether that server is listening, so a
// headless host with a stale DISPLAY would advertise the capability and hand
// the client a Browse button whose click can only fail. Probing the socket
// path keeps the check synchronous — no spawn, no connection — inside the
// startup probe's budget.
//
// 日本語
// `:<n>` 形式の DISPLAY は、`/tmp/.X11-unix/X<n>` 経由のローカル X サーバーが提供する。環境変数だけでは
// そのサーバーが待ち受けているかは分からないため、古い DISPLAY が残ったヘッドレスなホストは機能があると
// 宣言してしまい、押しても失敗しかしない Browse ボタンをクライアントに渡すことになる。ソケットパスを
// 調べることで、起動時プローブの時間予算内に同期的に（プロセス起動も接続もせずに）確認できる。
const X11_SOCKET_DIR = '/tmp/.X11-unix';
const LOCAL_X11_DISPLAY = /^:(\d+)(?:\.\d+)?$/;

// 【補足】ピッカーを利用できない（未対応 OS・コマンド失敗など）ことを表す例外。キャンセルとは区別する。
export class NativeDirectoryPickerUnavailableError extends Error {}

interface MacOsSessionUids {
  readonly processUid?: number;
  readonly consoleUid?: number;
}

// Startup probe so `/capabilities` can omit the picker feature on headless
// hosts and clients hide the Browse affordance instead of surfacing a
// guaranteed `cannot open display` failure.
// 起動時のプローブ。ヘッドレスなホストでは `/capabilities` からピッカー機能を省き、クライアントが
// 確実に `cannot open display` で失敗するエラーを出す代わりに Browse 操作を隠せるようにする。
// 【補足】OS ごとの判定:
// - macOS: プロセスの uid が 0（root）でなく、コンソール（/dev/console）の所有者と一致し
//   （＝ログイン中ユーザーの GUI セッション）、SSH 経由でないこと。
// - Windows: SESSIONNAME があり 'services'（サービスセッション＝デスクトップなし）でないこと。
// - Linux: DISPLAY か WAYLAND_DISPLAY があり、ローカル X11 ならソケットが存在し、PATH に実行可能な zenity があること。
// 引数はテスト用に差し替え可能（既定値は実環境の値）。
export function isNativeDirectoryPickerAvailable(
  env: Readonly<Record<string, string | undefined>> = process.env,
  macOsSessionUids = process.platform === 'darwin'
    ? readMacOsSessionUids()
    : undefined,
): boolean {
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
  if (process.platform !== 'linux') return false;
  if (!env['DISPLAY'] && !env['WAYLAND_DISPLAY']) return false;
  if (!isX11DisplayReachable(env['DISPLAY'])) return false;
  return (env['PATH'] ?? '')
    .split(delimiter)
    .some((dir) => dir !== '' && isExecutableFile(join(dir, 'zenity')));
}

// Only the local `:<n>` / `:<n>.<screen>` form maps to a socket path, so any
// other DISPLAY value keeps the result the env-var check alone produced.
// ソケットパスに対応するのはローカルの `:<n>` / `:<n>.<screen>` 形式だけなので、それ以外の DISPLAY 値
// （リモートの host:0 など）では環境変数チェックだけの結果をそのまま使う（true を返す）。
function isX11DisplayReachable(display: string | undefined): boolean {
  const match = LOCAL_X11_DISPLAY.exec(display ?? '');
  return !match || existsSync(join(X11_SOCKET_DIR, `X${match[1]}`));
}

// 【補足】`process.getuid?.()` はオプショナル呼び出し。getuid が無い環境（Windows）では undefined になる。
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
    // exec'd, so it must not count as an installed zenity.
    // ディレクトリは X_OK の検査（検索権限）を通ってしまうが実行はできないので、
    // インストール済みの zenity として数えてはならない。
    if (!statSync(file).isFile()) return false;
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// 【補足】ダイアログを開いて選択されたディレクトリの絶対パスを返す。キャンセル時は undefined。
// signal（AbortSignal）で要求が中断されると子プロセスは kill され、キャンセル扱いになる。
// execFile はシェルを介さず引数配列で起動するので、コマンドインジェクションの心配がない。
export async function pickNativeDirectory(
  signal?: AbortSignal,
): Promise<string | undefined> {
  try {
    if (process.platform === 'darwin') {
      const script = [
        'const app = Application.currentApplication();',
        'app.includeStandardAdditions = true;',
        'app.chooseFolder({',
        'withPrompt: "Select a workspace folder",',
        '}).toString();',
      ].join(' ');
      const { stdout } = await execFileAsync(
        'osascript',
        ['-l', 'JavaScript', '-e', script],
        { timeout: PICKER_TIMEOUT_MS, signal },
      );
      return stdout.trim() || undefined;
    }

    if (process.platform === 'win32') {
      const script = [
        '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;',
        'Add-Type -AssemblyName System.Windows.Forms;',
        '$dialog = New-Object System.Windows.Forms.FolderBrowserDialog;',
        'if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {',
        '[Console]::Out.Write($dialog.SelectedPath)',
        '}',
      ].join(' ');
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-STA', '-Command', script],
        { timeout: PICKER_TIMEOUT_MS, signal },
      );
      return stdout.trim() || undefined;
    }

    if (process.platform === 'linux') {
      const { stdout } = await execFileAsync(
        'zenity',
        [
          '--file-selection',
          '--directory',
          '--title=Select a workspace folder',
        ],
        { timeout: PICKER_TIMEOUT_MS, signal },
      );
      return stdout.trim() || undefined;
    }
  } catch (error) {
    const result = error as {
      code?: number | string;
      stderr?: string;
      killed?: boolean;
    };
    // A timeout kill (PICKER_TIMEOUT_MS) or an abort-signal kill means the
    // dialog is gone; treat it as a cancel rather than an OS-level failure.
    // タイムアウト（PICKER_TIMEOUT_MS）や中断シグナルによる kill はダイアログが閉じたことを意味するので、
    // OS レベルの失敗ではなくキャンセルとして扱う。
    if (result.killed) {
      return undefined;
    }
    if (
      (process.platform === 'darwin' &&
        (result.stderr?.includes('(-128)') ||
          result.stderr?.includes('User canceled'))) ||
      // Zenity exits 1 both for a deliberate cancel and for an unreachable
      // display on headless Linux; only the former is a silent cancel.
      // zenity は意図的なキャンセルでも、ヘッドレス Linux でディスプレイに到達できない場合でも終了コード 1 で
      // 終わる。黙ってキャンセル扱いにするのは前者だけ。
      // 【補足】macOS では osascript のエラーコード -128 / 'User canceled' がユーザーキャンセルを表す。
      (process.platform === 'linux' &&
        result.code === 1 &&
        !ZENITY_DISPLAY_FAILURE.test(result.stderr ?? ''))
    ) {
      return undefined;
    }
    throw new NativeDirectoryPickerUnavailableError(
      error instanceof Error ? error.message : String(error),
    );
  }

  throw new NativeDirectoryPickerUnavailableError(
    `Native directory picker is not supported on ${process.platform}`,
  );
}
