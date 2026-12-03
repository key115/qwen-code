/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { win32 } from 'node:path';

export {
  isUiLanguagePreference,
  normalizeUiLanguagePreference,
  resolveUiLocale,
} from '@qwen-code/core';

// 【補足】このファイルの役割: OS の UI 言語を検出する detectSystemUiLocale() と、
// ui.language 設定値を解釈する関数群（実体は core の packages/harness/core/src/i18n/ui-locale.ts）の再エクスポート。
// detectSystemUiLocale() は packages/harness/cli/src/interactiveCli.tsx の起動時に 1 回呼ばれ、
// 結果は bindI18nSettings() の systemLocale として ui.language が 'auto' のときの判定に使われる。
// 環境変数 LANG 等だけでは macOS/Windows の表示言語を取りこぼすことがあるため、OS のコマンドを直接実行している。

// 【補足】OS コマンドの実行タイムアウト（ミリ秒）。起動を遅らせないよう短めにしている。
const SYSTEM_LOCALE_COMMAND_TIMEOUT_MS = 1000;

// 【補足】コマンド実行関数の型。テストでは偽の実装を注入して OS に依存せず検証できる。
type LocaleCommandRunner = (
  executable: string,
  args: string[],
) => string | undefined;

// 【補足】コマンドを同期実行して標準出力を返す。シェルを介さない execFileSync なので
// 引数のインジェクションの心配がない。stdin/stderr は捨て、Windows ではコンソール窓を出さない。
// 失敗・タイムアウト・出力が空なら undefined（言語検出は「できれば」でよいので例外は握りつぶす）。
function runLocaleCommand(
  executable: string,
  args: string[],
): string | undefined {
  try {
    return (
      execFileSync(executable, args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: SYSTEM_LOCALE_COMMAND_TIMEOUT_MS,
        windowsHide: true,
      }).trim() || undefined
    );
  } catch {
    return undefined;
  }
}

// 【補足】macOS の `defaults read -g AppleLanguages` の出力（例: '(\n    "ja-JP",\n    "en-US"\n)'）
// から先頭の言語（優先言語）を取り出す。手順: 前後の括弧を除去 → カンマで分割 → 先頭要素の空白と引用符を除去。
function firstAppleLanguage(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const listBody = value.replace(/^\s*\(\s*/u, '').replace(/\s*\)\s*$/u, '');
  const language = listBody.split(',')[0]?.trim().replace(/^"|"$/gu, '');
  return language || undefined;
}

/** Read the operating system's current UI language, when available. */
// 取得できる場合は、オペレーティングシステムの現在の UI 言語を読む。
export function detectSystemUiLocale(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  runCommand: LocaleCommandRunner = runLocaleCommand,
): string | undefined {
  // 【補足】macOS: まず優先言語リスト AppleLanguages、取れなければ AppleLocale を使う。
  if (platform === 'darwin') {
    return (
      firstAppleLanguage(
        runCommand('/usr/bin/defaults', ['read', '-g', 'AppleLanguages']),
      ) ?? runCommand('/usr/bin/defaults', ['read', '-g', 'AppleLocale'])
    );
  }

  // 【補足】Windows: PowerShell の (Get-UICulture).Name（例: 'ja-JP'）で表示言語を取得する。
  // PATH 上の powershell を探すと偽の実行ファイルを掴まされる恐れがあるため、SystemRoot 環境変数から
  // 絶対パスを組み立て、絶対パスでない値は信用しない。
  if (platform === 'win32') {
    const windowsRoot =
      env['SystemRoot'] ?? env['SYSTEMROOT'] ?? env['windir'] ?? env['WINDIR'];
    if (!windowsRoot || !win32.isAbsolute(windowsRoot)) return undefined;

    return runCommand(
      win32.join(
        windowsRoot,
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe',
      ),
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '(Get-UICulture).Name',
      ],
    );
  }

  // 【補足】Linux などは環境変数（LANG/LC_ALL 等）で十分なので、ここでは検出しない
  // （resolveUiLocale() が環境変数を見る）。
  return undefined;
}
