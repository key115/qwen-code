/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { spawn, type ChildProcess } from 'node:child_process';
import { chromium } from 'playwright-core';
import {
  CHROME_EXTENSION_IDS,
  CHROME_NATIVE_HOST_NAME,
} from '../src/bridge/protocol.js';

// 【補足】このファイルの役割: テスト／スモーク用に「使い捨てプロファイル + 拡張機能読み込み済み」の
// ヘッドレス Chrome を起動・停止するヘルパー。Qwen の Chrome 拡張（packages/chrome-extension）と
// Native Messaging Host（dist/native-host.js）を一時ディレクトリ内のプロファイルに組み込み、
// ユーザーの普段の Chrome やグローバルな Host 登録に一切触れずに Browser Use を検証できる。
// 呼び出し元: scripts/managed-chrome-preflight.ts、scripts/smoke-qwen-saucedemo.ts、
// scripts/concurrent-sessions.mjs（ビルド後の dist/scripts/managed-chrome.js を import）。
// promisify はコールバック形式の execFile を Promise を返す関数に変換する。
const execFileAsync = promisify(execFile);

// 【補足】起動した管理下 Chrome のハンドル。root は一時ディレクトリ、socketPath は Native Host が
// 待ち受ける UNIX ソケット（SDK はここへ接続する）、stop() は Chrome 停止と一時ディレクトリ削除。
export interface ManagedChrome {
  root: string;
  socketPath: string;
  chromeVersion: string;
  stop(): Promise<void>;
}

// 【補足】管理下 Chrome を起動する。手順:
//   1. Chrome 実行ファイルを探し、バージョンを取得（ブランド版 Google Chrome 137 以降は拒否）
//   2. 一時ディレクトリにプロファイル・Host 起動用シェルスクリプト・Host マニフェストを書き出す
//   3. 拡張機能を読み込んだ状態でヘッドレス Chrome を起動
// label は一時ディレクトリ名に入る識別子（例: 'concurrent'）。
export async function launchManagedChrome(
  label: string,
): Promise<ManagedChrome> {
  const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const chromePath = await findChrome();
  const { stdout } = await execFileAsync(chromePath, ['--version'], {
    timeout: 5_000,
  });
  const chromeVersion = stdout.trim() || 'unknown';
  const brandedVersion = /^Google Chrome (\d+)\./.exec(chromeVersion);
  // 【補足】【推測】ブランド版 Google Chrome は 137 以降 --load-extension フラグが効かないため、
  // Chromium または Chrome for Testing を要求している。
  if (brandedVersion && Number(brandedVersion[1]) >= 137) {
    throw new Error(
      'Managed Chrome requires Chromium or Chrome for Testing; set QWEN_BROWSER_USE_CHROME to a supported build',
    );
  }
  // 【補足】【推測】macOS の tmpdir() は長いパス（/var/folders/...）になり、UNIX ソケットパスの
  // 長さ上限（約 104 バイト）を超えやすいため /tmp を使う。
  const parent = process.platform === 'darwin' ? '/tmp' : tmpdir();
  const root = await mkdtemp(join(parent, 'qbu-' + label + '-'));
  const socketPath = join(root, 'bridge.sock');
  const profile = join(root, 'profile');
  const extension = resolve(packageRoot, '../chrome-extension/dist/extension');
  const host = join(packageRoot, 'dist/native-host.js');
  try {
    await access(extension);
    await access(host);
    await mkdir(join(profile, 'NativeMessagingHosts'), { recursive: true });
    await mkdir(join(profile, 'Default'), { recursive: true });
    await writeFile(
      join(profile, 'Default', 'Preferences'),
      JSON.stringify({
        profile: { password_manager_leak_detection: false },
        credentials_enable_service: false,
        credentials_enable_autosignin: false,
      }),
    );
    // 【補足】Chrome は Native Host を環境変数なしで起動するため、ソケットパスを export してから
    // node で native-host.js を exec するラッパーシェルスクリプトを作る。値は shellQuote() で
    // シングルクォートエスケープし、パスに空白や記号が含まれても安全にする。
    const launcher = join(root, 'native-host.sh');
    await writeFile(
      launcher,
      '#!/bin/sh\nexport QWEN_BROWSER_USE_SOCKET_PATH=' +
        shellQuote(socketPath) +
        '\nexec ' +
        shellQuote(process.execPath) +
        ' ' +
        shellQuote(host) +
        '\n',
      { mode: 0o700 },
    );
    await writeFile(
      join(profile, 'NativeMessagingHosts', CHROME_NATIVE_HOST_NAME + '.json'),
      JSON.stringify({
        name: CHROME_NATIVE_HOST_NAME,
        description: 'Qwen Browser Use managed Chrome',
        path: launcher,
        type: 'stdio',
        // Every id the bridge trusts. The extension loaded below carries the
        // manifest key, so today this only ever matches that id; listing the
        // set keeps the harness usable with a store-keyed build as well.
        //
        // 日本語
        // ブリッジが信頼するすべての拡張 ID。下で読み込む拡張はマニフェストに key を持つので、
        // 現状は常にその ID だけが一致する。ID の集合を列挙しておくことで、ストア版の key で
        // ビルドした拡張でもこのテストハーネスが使えるようにしている。
        allowed_origins: CHROME_EXTENSION_IDS.map(
          (id) => 'chrome-extension://' + id + '/',
        ),
      }),
    );
  } catch (error) {
    // 【補足】準備途中で失敗したら一時ディレクトリを片付けてから例外を再送出する。
    await rm(root, { recursive: true, force: true });
    throw error;
  }

  // 【補足】detached: true（Windows 以外）で Chrome を新しいプロセスグループのリーダーにする。
  // これにより signal() が負の PID でグループ全体（Chrome の子プロセス群を含む）を終了できる。
  const chrome = spawn(
    chromePath,
    [
      '--headless=new',
      '--user-data-dir=' + profile,
      '--load-extension=' + extension,
      '--disable-extensions-except=' + extension,
      '--window-size=1280,900',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-component-update',
      '--disable-gpu',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      'about:blank',
    ],
    {
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'ignore', 'pipe'],
    },
  );
  chrome.stderr?.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8');
    if (!text.includes('DEPRECATED_ENDPOINT')) {
      process.stderr.write('[managed-chrome] ' + text);
    }
  });

  // 【補足】`??=` は「未設定（null/undefined）のときだけ代入」。stop() を何度呼んでも停止処理は
  // 1 回だけ走り、2 回目以降は同じ Promise を返す（冪等化）。
  let stopping: Promise<void> | undefined;
  return {
    root,
    socketPath,
    chromeVersion,
    stop() {
      return (stopping ??= stopProcess(chrome).finally(() =>
        rm(root, { recursive: true, force: true }),
      ));
    },
  };
}

// 【補足】管理下 Chrome を起動して run() を実行し、終了時に必ず停止するラッパー。
// 実行中は QWEN_BROWSER_USE_SOCKET_PATH をこの Chrome の Host ソケットに差し替え（同一プロセス内の
// SDK がそこへ接続する）、終了後に元の値へ戻す。Ctrl+C（SIGINT）や SIGTERM でも Chrome を
// 片付けてから、慣例どおり 128+シグナル番号（130/143）で終了する。
export async function withManagedChrome(
  label: string,
  run: (chrome: ManagedChrome) => Promise<void>,
): Promise<void> {
  const chrome = await launchManagedChrome(label);
  const interrupt = () => {
    void chrome.stop().finally(() => process.exit(130));
  };
  const terminate = () => {
    void chrome.stop().finally(() => process.exit(143));
  };
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', terminate);
  const previous = process.env['QWEN_BROWSER_USE_SOCKET_PATH'];
  process.env['QWEN_BROWSER_USE_SOCKET_PATH'] = chrome.socketPath;
  try {
    await run(chrome);
  } finally {
    if (previous === undefined) {
      delete process.env['QWEN_BROWSER_USE_SOCKET_PATH'];
    } else {
      process.env['QWEN_BROWSER_USE_SOCKET_PATH'] = previous;
    }
    try {
      await chrome.stop();
    } finally {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', terminate);
    }
  }
}

// 【補足】Chrome 実行ファイルの探索。QWEN_BROWSER_USE_CHROME 環境変数が最優先で、次に
// playwright-core が管理する Chromium、macOS の Chrome for Testing、Linux の chromium の順に試す。
async function findChrome(): Promise<string> {
  const configured = process.env['QWEN_BROWSER_USE_CHROME']?.trim();
  if (configured) return configured;
  const candidates = [
    chromium.executablePath(),
    '/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ];
  for (const candidate of candidates) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      // Try the next candidate.
      // 次の候補を試す。
    }
  }
  throw new Error('Chrome was not found; set QWEN_BROWSER_USE_CHROME');
}

// 【補足】段階的な停止: まず SIGTERM を送り最大 3 秒待ち、まだ生きていれば SIGKILL で強制終了して
// 最大 2 秒待つ。Promise.race で「exit イベント」と「タイムアウト」の早い方を待つ。
async function stopProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exit = once(child, 'exit');
  signal(child, 'SIGTERM');
  await Promise.race([
    exit,
    new Promise((resolvePromise) => setTimeout(resolvePromise, 3_000)),
  ]);
  if (child.exitCode === null && child.signalCode === null) {
    signal(child, 'SIGKILL');
    await Promise.race([
      once(child, 'exit'),
      new Promise((resolvePromise) => setTimeout(resolvePromise, 2_000)),
    ]);
  }
}

function signal(child: ChildProcess, signalName: NodeJS.Signals): void {
  try {
    if (process.platform !== 'win32' && child.pid) {
      process.kill(-child.pid, signalName);
    } else {
      child.kill(signalName);
    }
  } catch {
    // Process is already gone.
    // プロセスは既に終了している。
  }
}

// 【補足】POSIX シェル用のクォート。全体を '...' で囲み、内部の ' は '\'' に置換する。
function shellQuote(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}
