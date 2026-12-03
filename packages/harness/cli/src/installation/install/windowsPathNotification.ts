/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Windows の PATH 変更をシステム全体に通知する
// （WM_SETTINGCHANGE を全ウィンドウへブロードキャストする）。
// - 呼び出し元: install/pathConfigWindows.ts の broadcastSettingChange()。Bun で同梱実行
//   している場合だけ使い、失敗したら呼び出し元が rundll32.exe の方法にフォールバックする。
// - PowerShell の Add-Type を避けるため、Bun の FFI（bun:ffi で user32.dll の関数を直接呼ぶ仕組み）を
//   使う短いスクリプトを、自分自身の実行ファイル（process.execPath）で子プロセスとして実行する。

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 【補足】子プロセスで --eval 実行する Bun 用スクリプト（文字列であり、このファイル内では実行されない）。
// String.raw はエスケープを解釈しないテンプレートリテラルで、'Environment\0' の \0 を
// そのまま子スクリプトに渡すために使う。SendMessageTimeoutW が 0 を返したら終了コード 1 にする。
const NOTIFY_SCRIPT = String.raw`
  import { dlopen } from 'bun:ffi';
  const user32 = dlopen('user32.dll', {
    SendMessageTimeoutW: {
      args: ['u64', 'u32', 'u64', 'ptr', 'u32', 'u32', 'ptr'],
      returns: 'i64',
    },
  });

  try {
    const sent = user32.symbols.SendMessageTimeoutW(
      0xffffn, // HWND_BROADCAST
      0x001a, // WM_SETTINGCHANGE
      0n,
      Buffer.from('Environment\0', 'utf16le'),
      0x0002, // SMTO_ABORTIFHUNG
      100,
      new BigUint64Array(1),
    );
    process.exitCode = sent ? 0 : 1;
  } finally {
    user32.close();
  }
`;

/** Run the fixed script in the bundled Bun runtime without entering the CLI. */
// CLI は起動せず、同梱の Bun ランタイムで固定のスクリプトを実行する。
//
// 【補足】BUN_BE_BUN=1 を設定すると、単体実行ファイルが CLI としてではなく素の Bun として
// 振る舞う【推測】。env には SystemRoot 以外を渡さず、空の一時ディレクトリを cwd にして
// 周囲の設定ファイルの影響を受けないようにしている。子プロセスが失敗すると execFileSync が
// 例外を投げ、呼び出し元（broadcastSettingChange）がフォールバックする。
export function notifyWindowsPathChange(): void {
  const cwd = mkdtempSync(join(tmpdir(), 'qwen-path-notify-'));
  try {
    // Prevent project bunfig, preloads and .env files from running in the child.
    // 子プロセスでプロジェクトの bunfig、事前読み込みモジュール、.env が実行・適用されないようにする。
    const config = join(cwd, 'bunfig.toml');
    writeFileSync(config, '', { flag: 'wx' });
    execFileSync(
      process.execPath,
      [`--config=${config}`, '--no-env-file', '--no-install', '--eval', NOTIFY_SCRIPT],
      {
        cwd,
        env: { BUN_BE_BUN: '1', SystemRoot: process.env['SystemRoot'] },
        // Win32's timeout is per window. Bound the whole broadcast here.
        // Win32 のタイムアウトはウィンドウごとなので、ここで通知全体の待ち時間も制限する。
        timeout: 2_000,
        stdio: 'ignore',
        windowsHide: true,
      },
    );
  } finally {
    try {
      rmSync(cwd, { recursive: true, force: true });
    } catch {
      // Cleanup is best-effort, including after a child timeout.
      // 子プロセスのタイムアウト後も含め、可能な範囲で後片付けを行う。
    }
  }
}
