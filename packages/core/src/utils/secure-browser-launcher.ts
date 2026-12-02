/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile, spawn, type SpawnOptions } from 'node:child_process';
import { promisify } from 'node:util';
import { platform } from 'node:os';
import { resolve } from 'node:path';
import { URL, fileURLToPath } from 'node:url';
import {
  isBrowserCommandBlocked,
  shouldAttemptBrowserLaunch,
} from './browser.js';

// 【補足】このファイルの役割: URL をユーザーの既定ブラウザで「安全に」開く。
// - URL の検証（http/https のみ、file:// は明示許可＋許可リスト内のパスのみ、制御文字禁止）
// - シェルを介さない起動（execFile / spawn に引数配列で渡し、コマンドインジェクションを防ぐ）
// - 環境変数 BROWSER の尊重と、OS ごとの起動コマンド（open / PowerShell / xdg-open 等）へのフォールバック
// - 失敗しても例外にせず、URL をコンソールに出して手動で開くよう促す
// 呼び出し元: packages/core/src/qwen/qwenOAuth2.ts（OAuth ログイン）、packages/core/src/mcp/oauth-provider.ts
// （MCP サーバーの OAuth 認可）、packages/core/src/tools/artifact/artifact-tool.ts（ローカルレポート表示）、
// packages/cli/src/ui/auth/use-subscription.ts など。

// 【補足】promisify はコールバック形式の関数を Promise を返す関数に変換する Node.js の標準ユーティリティ。
const execFileAsync = promisify(execFile);

// 【補足】ブラウザ起動オプション。
// - allowFile: file:// URL を許可するか（ローカル生成レポート用。既定 false）
// - allowedFilePaths: allowFile 時に開いてよいファイルの絶対パス一覧（必須）
type BrowserLaunchOptions = {
  allowFile?: boolean;
  allowedFilePaths?: string[];
};

/**
 * Validates that a URL is safe to open in a browser.
 * Only allows HTTP and HTTPS URLs by default. file:// URLs are allowed only
 * when a caller opts in for locally generated reports.
 *
 * 日本語
 * URL をブラウザで開いても安全か検証する。
 * 既定では HTTP と HTTPS の URL のみ許可する。file:// URL は、ローカルで生成したレポート用に
 * 呼び出し元が明示的に許可（オプトイン）した場合にのみ許可する。
 * 【補足】javascript: や任意スキームの URL を OS のオープナーに渡すと、任意アプリの起動などに
 * 悪用され得るため、プロトコルを許可リストで絞る。file:// は許可リストのパスと完全一致する場合のみ。
 *
 * @param url The URL to validate（検証する URL）
 * @throws Error if the URL is invalid or uses an unsafe protocol（URL が不正、または安全でないプロトコルの場合）
 */
function validateUrl(
  url: string,
  { allowFile = false, allowedFilePaths }: BrowserLaunchOptions = {},
): void {
  let parsedUrl: URL;

  try {
    parsedUrl = new URL(url);
  } catch (_error) {
    throw new Error(`Invalid URL: ${url}`);
  }

  const allowedProtocols = allowFile
    ? ['http:', 'https:', 'file:']
    : ['http:', 'https:'];

  // Only allow browser-safe protocols by default.
  // 既定ではブラウザで安全なプロトコルのみ許可する。
  if (!allowedProtocols.includes(parsedUrl.protocol)) {
    throw new Error(
      `Unsafe protocol: ${parsedUrl.protocol}. Only ${allowedProtocols.join(
        ', ',
      )} are allowed.`,
    );
  }

  if (parsedUrl.protocol === 'file:' && allowFile) {
    if (!allowedFilePaths?.length) {
      throw new Error('allowedFilePaths is required when allowFile is true');
    }
    const requestedPath = resolve(fileURLToPath(parsedUrl));
    const allowed = allowedFilePaths.map((filePath) => resolve(filePath));
    if (!allowed.includes(requestedPath)) {
      throw new Error('File URL is not in the allowed file set');
    }
  }

  // Additional validation: ensure no newlines or control characters
  // 追加検証: 改行や制御文字が含まれていないことを確認する
  // eslint-disable-next-line no-control-regex
  if (/[\r\n\x00-\x1f]/.test(url)) {
    throw new Error('URL contains invalid characters');
  }
}

/**
 * Opens a URL in the user's default browser securely.
 *
 * On failure (e.g., missing browser binary or command), this function does NOT throw an error.
 * Instead, it logs the URL to the console error stream so the user can open it manually,
 * and resolves successfully to prevent application crashes.
 *
 * 日本語
 * URL をユーザーの既定ブラウザで安全に開く。
 *
 * 失敗した場合（例: ブラウザのバイナリやコマンドが無い）でも、この関数は例外を投げない。
 * 代わりに URL をコンソールのエラーストリームへ出力してユーザーが手動で開けるようにし、
 * アプリケーションのクラッシュを防ぐため正常に解決（resolve）する。
 * 【補足】ただし URL 検証（validateUrl）の失敗と未対応プラットフォームは例外として投げられる。
 * 処理の流れ:
 * 1. validateUrl() で URL を検証する。
 * 2. Windows 以外で環境変数 BROWSER があれば、そのコマンドで起動を試みる（失敗したら次へ）。
 * 3. ブラウザ起動が可能な環境か（SSH 接続中・ディスプレイ無し等でないか）を確認する。
 * 4. OS ごとの標準オープナー（macOS: open、Windows: PowerShell Start-Process、Linux/BSD: xdg-open）を実行する。
 * 5. Linux/BSD で xdg-open が失敗したら gnome-open / kde-open / 各ブラウザを順に試す。
 * 6. すべて失敗したら URL を警告として出力して終了する。
 *
 * @param url - The URL to open.（開く URL）
 * @param browserOptions.allowFile - Allow file:// URLs for locally generated reports.（ローカル生成レポート用に file:// URL を許可する）
 * @returns A promise that resolves when the attempt is made (whether successful or logged).（起動を試み終えた時点で解決する Promise。成功時もログ出力時も同様）
 */
export async function openBrowserSecurely(
  url: string,
  browserOptions: BrowserLaunchOptions = {},
): Promise<void> {
  // Validate the URL first
  // まず URL を検証する
  validateUrl(url, browserOptions);

  const platformName = platform();
  let command: string;
  let args: string[];

  // 【補足】BROWSER 環境変数はユーザーが好みのブラウザコマンドを指定する慣習的な変数。
  // `?.` はオプショナルチェーン（未定義なら trim() を呼ばず undefined）。
  const browserEnv = process.env['BROWSER']?.trim();
  const browserCommand =
    platformName === 'win32' ? undefined : buildBrowserCommand(browserEnv, url);

  if (browserCommand) {
    try {
      await launchDetached(browserCommand.command, browserCommand.args);
      return;
    } catch (_error) {
      /* eslint-disable no-console */
      console.warn(
        `Failed to open BROWSER command ${browserCommand.command}: ${formatLaunchError(
          _error,
        )}. Falling back to the platform browser opener.`,
      );
      /* eslint-enable no-console */
    }
  }

  // 【補足】ignoreBrowserBlocklist: BROWSER がブロック対象（www-browser）でも、ここでは BROWSER を
  // 使わず OS 標準のオープナーへ進むので、その判定は無視して環境の可否（CI・SSH・ディスプレイ有無）だけを見る。
  // 判定ロジックは packages/core/src/utils/browser.ts の shouldAttemptBrowserLaunch()。
  if (!shouldAttemptBrowserLaunch({ ignoreBrowserBlocklist: true })) {
    /* eslint-disable no-console */
    console.warn(
      `Browser launch is not available in this environment. Please open this URL manually: ${url}`,
    );
    /* eslint-enable no-console */
    return;
  }

  {
    switch (platformName) {
      case 'darwin':
        // macOS
        // （macOS）
        command = 'open';
        args = [url];
        break;

      case 'win32':
        // Windows - use PowerShell with Start-Process
        // This avoids the cmd.exe shell which is vulnerable to injection
        // Windows では PowerShell の Start-Process を使う。
        // インジェクションに弱い cmd.exe シェルを避けるため。
        // 【補足】URL は PowerShell の単一引用符文字列に埋め込むので、`'` を `''` に二重化してエスケープする。
        command = 'powershell.exe';
        args = [
          '-NoProfile',
          '-NonInteractive',
          '-WindowStyle',
          'Hidden',
          '-Command',
          `Start-Process '${url.replace(/'/g, "''")}'`,
        ];
        break;

      case 'linux':
      case 'freebsd':
      case 'openbsd':
        // Linux and BSD variants
        // Try xdg-open first, fall back to other options
        // Linux と BSD 系: まず xdg-open を試し、失敗したら他の手段にフォールバックする
        command = 'xdg-open';
        args = [url];
        break;

      default:
        throw new Error(`Unsupported platform: ${platformName}`);
    }
  }

  const execOptions: Record<string, unknown> = {
    // Don't inherit parent's environment to avoid potential issues
    // 潜在的な問題を避けるため、親の環境を継承しない
    // 【注意: 実装との差異】実際には `...process.env` で親の環境変数をすべて引き継いでおり、
    // 変更しているのは SHELL を未設定にすることだけである。
    env: {
      ...process.env,
      // Ensure we're not in a shell that might interpret special characters
      // 特殊文字を解釈し得るシェルの中で実行されないようにする
      SHELL: undefined,
    },
    // Detach the browser process so it doesn't block
    // ブラウザのプロセスを切り離し（detach）、こちらの処理をブロックしないようにする
    detached: true,
    stdio: 'ignore',
  };

  try {
    await execFileAsync(command, args, execOptions);
  } catch (_error) {
    // For Linux, try fallback commands if xdg-open fails
    // Linux では xdg-open が失敗したらフォールバックのコマンドを試す
    // 【補足】gnome-open / kde-open は終了まで待ち（execFile）、ブラウザ本体（firefox 等）は
    // 起動できた時点で成功とみなす（launchDetached）。
    // 【推測】オープナーはすぐ終了するが、ブラウザ本体は閉じられるまで終了しないための使い分け。
    if (
      (platformName === 'linux' ||
        platformName === 'freebsd' ||
        platformName === 'openbsd') &&
      command === 'xdg-open'
    ) {
      const fallbackCommands = [
        { command: 'gnome-open', detached: false },
        { command: 'kde-open', detached: false },
        { command: 'firefox', detached: true },
        { command: 'chromium', detached: true },
        { command: 'google-chrome', detached: true },
        { command: 'microsoft-edge', detached: true },
      ];

      for (const { command: fallbackCommand, detached } of fallbackCommands) {
        try {
          if (detached) {
            await launchDetached(fallbackCommand, [url]);
          } else {
            await execFileAsync(fallbackCommand, [url], execOptions);
          }
          return; // Success! （成功したので終了）
        } catch {
          // Try next command
          // 次のコマンドを試す
          continue;
        }
      }
    }

    // Log the URL so the user can open it manually instead of crashing.
    // クラッシュさせる代わりに、ユーザーが手動で開けるよう URL をログ出力する。
    /* eslint-disable no-console */
    console.warn(
      `Failed to open browser automatically. Please open this URL manually: ${url}`,
    );
    /* eslint-enable no-console */
    return;
  }
}

// 【補足】コマンドを親から切り離して起動し、「プロセスが起動できたか」だけを待つ。
// 'spawn' イベントで成功（unref() により親プロセスの終了を妨げない）、'error' イベント
// （例: ENOENT = コマンドが見つからない）で失敗として Promise を解決/拒否する。
// settled フラグで二重解決を防ぐ。コマンドの終了は待たない。
async function launchDetached(command: string, args: string[]): Promise<void> {
  const spawnOptions: SpawnOptions = {
    env: {
      ...process.env,
      SHELL: undefined,
    },
    detached: true,
    stdio: 'ignore',
  };

  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, spawnOptions);
    let settled = false;

    child.once('error', (error) => {
      if (settled) {
        return;
      }
      settled = true;
      reject(error);
    });

    child.once('spawn', () => {
      if (settled) {
        return;
      }
      settled = true;
      child.unref();
      resolve();
    });
  });
}

function formatLaunchError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// 【補足】BROWSER 環境変数から実行するコマンドと引数を組み立てる。
// 引数に `%s` があれば URL で置換し（慣習的な書式）、無ければ URL を末尾に追加する。
// 解析できない値やブロック対象のブラウザコマンドなら undefined（=プラットフォーム既定にフォールバック）。
// 置換に関数 `() => url` を使うのは、URL 内の `$&` などが置換パターンとして解釈されるのを防ぐため。
function buildBrowserCommand(
  browserEnv: string | undefined,
  url: string,
): { command: string; args: string[] } | undefined {
  if (!browserEnv) {
    return undefined;
  }

  const browserCommand = parseBrowserCommand(browserEnv);
  if (!browserCommand) {
    /* eslint-disable no-console */
    console.warn(
      'Invalid BROWSER environment variable, falling back to platform default.',
    );
    /* eslint-enable no-console */
    return undefined;
  }

  if (isBrowserCommandBlocked(browserCommand.command)) {
    return undefined;
  }

  let usedPlaceholder = false;
  const args = browserCommand.args.map((arg) => {
    if (!arg.includes('%s')) {
      return arg;
    }
    usedPlaceholder = true;
    return arg.replace(/%s/g, () => url);
  });

  if (!usedPlaceholder) {
    args.push(url);
  }

  return { command: browserCommand.command, args };
}

// 【補足】BROWSER の値を空白区切りで分割する簡易パーサー（シェルは使わない）。
// 単一/二重引用符で囲んだ部分は空白を含めて 1 語として扱う（エスケープ文字は非対応）。
// 引用符が閉じていない場合や空の場合は undefined。例: `"/opt/my browser" --new-tab` →
// { command: '/opt/my browser', args: ['--new-tab'] }
function parseBrowserCommand(
  browserEnv: string,
): { command: string; args: string[] } | undefined {
  const parts: string[] = [];
  let current = '';
  let quote: '"' | "'" | undefined;

  for (const char of browserEnv) {
    if (quote) {
      if (char === quote) {
        quote = undefined;
      } else {
        current += char;
      }
      continue;
    }

    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }

    if (/\s/.test(char)) {
      if (current) {
        parts.push(current);
        current = '';
      }
      continue;
    }

    current += char;
  }

  if (quote) {
    return undefined;
  }

  if (current) {
    parts.push(current);
  }

  const [command, ...args] = parts;
  if (!command) {
    return undefined;
  }
  return { command, args };
}

/**
 * Checks if the current environment should attempt to launch a browser.
 * This is the same logic as in browser.ts for consistency.
 *
 * 日本語
 * 現在の環境でブラウザの起動を試みるべきかを判定する。
 * 一貫性のため browser.ts と同じロジックを使う（実体は shouldAttemptBrowserLaunch() への委譲）。
 *
 * @returns True if the tool should attempt to launch a browser（ブラウザ起動を試みるべきなら true）
 */
export function shouldLaunchBrowser(): boolean {
  return shouldAttemptBrowserLaunch();
}
