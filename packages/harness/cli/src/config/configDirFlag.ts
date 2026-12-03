/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import path from 'node:path';

// 【補足】このファイルの役割: `--config-dir <path>` フラグと環境変数 `<接頭辞>CONFIG_DIR_NAME` を、
// 通常の引数解析（commander）より前に process.argv から直接読み取り、設定ディレクトリの
// 上書き先を検証して globalThis に記録する。startup/runCli.ts と worker/workerRuntime.ts の
// 起動直後に applyConfigDirFlagFromArgv() が呼ばれ、core 側（utils/paths.ts）が同じ
// Symbol キーで上書き先を参照する。不正な値は即座にエラー表示して終了する。

// Keep this key in sync with packages/core/src/utils/paths.ts.
// This file intentionally avoids importing core because it runs before core
// modules can safely read the config directory.
// このキーは packages/core/src/utils/paths.ts と一致させる。
// Core のモジュールが設定ディレクトリを安全に読める段階より前に実行されるため、
// このファイルは意図的に Core をインポートしない。
const CONFIG_HOME_DIR_OVERRIDE_KEY = Symbol.for('cli.configHomeDirOverride');
// 【補足】環境変数の接頭辞。製品（ブランド）ごとのビルドで Bun が置換する前提で、
// 既定は 'QWEN_'。下の @ts-expect-error は型定義に無いプロパティアクセスを許すための特殊コメント。
const CONFIG_ENV_PREFIX =
  // @ts-expect-error Bun replaces this exact dot-access expression per brand.
  process.env.BRAND_ENV_PREFIX || 'QWEN_';

// Keep this validation in sync with packages/core/src/config/configDirectory.ts.
// Importing core here is unsafe because this module runs before core startup.
// この検証条件は packages/core/src/config/configDirectory.ts と一致させる。
// このモジュールは Core の起動前に実行されるため、ここで Core をインポートすると安全に初期化できない。
const MAX_CONFIG_DIRECTORY_NAME_LENGTH = 64;
const CONFIG_DIRECTORY_NAME_PATTERN = /^[\p{L}\p{N}\p{M}._ -]+$/u;
const RESERVED_CONFIG_DIRECTORY_NAME_PATTERN =
  /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu;
const CONFIG_DIRECTORY_NAME_REQUIREMENTS =
  'must be a valid directory name after NFC normalization: 1-64 Unicode characters using letters, numbers, combining marks, ".", "_", "-", or internal spaces; it must not start or end with a space, end with ".", or use a reserved name';
// 【補足】設定ディレクトリ名として使わせない名前（VCS・IDE・依存パッケージ用のディレクトリ）。
// これらを設定ディレクトリにすると既存ツールのファイルと衝突・上書きする恐れがあるため。
const PROTECTED_CONFIG_DIRECTORY_NAMES = [
  '.git',
  '.svn',
  '.hg',
  '.vscode',
  '.idea',
  '.husky',
  '.github',
  'node_modules',
  'bower_components',
] as const;
const PROTECTED_CONFIG_DIRECTORY_NAMES_LOWER = new Set(
  PROTECTED_CONFIG_DIRECTORY_NAMES.map((name) => name.toLowerCase()),
);
const PROTECTED_CONFIG_DIRECTORY_NAME_REQUIREMENTS =
  `must not use protected directory name; protected names are ${PROTECTED_CONFIG_DIRECTORY_NAMES.join(', ')}`;

// 【補足】ディレクトリ名の妥当性検査。Array.from(value).length でサロゲートペアも 1 文字として
// コードポイント単位で数える（String.length は UTF-16 単位なので絵文字等で 2 になる）。
// 先頭/末尾の空白、末尾の '.'、'.' / '..'、Windows の予約名（CON、NUL、COM1 など）を拒否する。
function isValidConfigDirectoryName(value: string): boolean {
  const codePointLength = Array.from(value).length;
  return (
    codePointLength >= 1 &&
    codePointLength <= MAX_CONFIG_DIRECTORY_NAME_LENGTH &&
    !value.startsWith(' ') &&
    !value.endsWith(' ') &&
    !value.endsWith('.') &&
    value !== '.' &&
    value !== '..' &&
    CONFIG_DIRECTORY_NAME_PATTERN.test(value) &&
    !RESERVED_CONFIG_DIRECTORY_NAME_PATTERN.test(value)
  );
}

// 【補足】parseConfigDirFlag() の戻り値の型。判別可能なユニオン型（discriminated union）で、
// 「値あり」「エラーあり」「どちらも無し（フラグ未指定）」の 3 状態を表す。
// `error?: undefined` のように相手側のプロパティを undefined 固定にして、両方同時に持てないようにしている。
export type ConfigDirFlagParseResult =
  | { value: string; error?: undefined }
  | { value?: undefined; error: string }
  | { value?: undefined; error?: undefined };

// 【補足】環境変数 `<接頭辞>CONFIG_DIR_NAME`（設定ディレクトリ名の上書き）を検証し、
// 問題があればエラーメッセージ、無ければ undefined を返す。NFC 正規化後の値で検査する。
export function getConfigDirNameEnvError(
  env: NodeJS.ProcessEnv = process.env,
  envPrefix: string = CONFIG_ENV_PREFIX,
): string | undefined {
  const name = `${envPrefix}CONFIG_DIR_NAME`;
  const value = env[name];
  if (value === undefined || value === '') {
    return undefined;
  }
  const normalizedValue = value.normalize('NFC');
  if (!isValidConfigDirectoryName(normalizedValue)) {
    return `${name} ${CONFIG_DIRECTORY_NAME_REQUIREMENTS}; received ${JSON.stringify(value)}`;
  }
  if (
    PROTECTED_CONFIG_DIRECTORY_NAMES_LOWER.has(normalizedValue.toLowerCase())
  ) {
    return `${name} ${PROTECTED_CONFIG_DIRECTORY_NAME_REQUIREMENTS}; received ${JSON.stringify(value)}`;
  }
  return undefined;
}

// 【補足】argv から `--config-dir <path>` / `--config-dir=<path>` を探す。`--` 以降は位置引数なので見ない。
// 値が欠けている・次の引数がフラグ（`--` で始まる）場合はエラーを返す。
export function parseConfigDirFlag(
  argv: readonly string[] = process.argv,
): ConfigDirFlagParseResult {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      break;
    }
    if (arg === '--config-dir') {
      const value = argv[i + 1];
      if (!value || value === '--' || value.startsWith('--')) {
        return { error: '--config-dir requires a directory path' };
      }
      return { value };
    }
    if (arg.startsWith('--config-dir=')) {
      const value = arg.slice('--config-dir='.length);
      if (!value) {
        return { error: '--config-dir requires a directory path' };
      }
      return { value };
    }
  }
  return {};
}

// 【補足】起動時の入口。手順:
//   1. 環境変数 CONFIG_DIR_NAME を検証（不正なら終了コード 1）。
//   2. `--config-dir` を解析（不正なら終了コード 1、未指定なら undefined を返して終了）。
//   3. 絶対パスに解決し、既存のパスがディレクトリ以外なら終了コード 1。
//      statSync はシンボリックリンクの先を、lstatSync はリンク自体を調べる（リンク切れでも検出するため）。
//   4. globalThis[Symbol.for(...)] に保存し、core 側から参照できるようにする。
// Symbol.for() はプロセス全体で共有されるグローバルなシンボルなので、モジュール間で import せずに値を受け渡せる。
export function applyConfigDirFlagFromArgv(
  argv: readonly string[] = process.argv,
): string | undefined {
  const configDirNameError = getConfigDirNameEnvError();
  if (configDirNameError) {
    process.stderr.write(`Error: ${configDirNameError}\n`);
    process.exit(1);
  }

  const parsed = parseConfigDirFlag(argv);
  if (parsed.error) {
    process.stderr.write(`Error: ${parsed.error}\n`);
    process.exit(1);
  }
  if (!parsed.value) {
    return undefined;
  }

  const resolvedPath = path.resolve(parsed.value).normalize('NFC');
  try {
    const existing =
      fs.statSync(resolvedPath, { throwIfNoEntry: false }) ??
      fs.lstatSync(resolvedPath, { throwIfNoEntry: false });
    if (existing && !existing.isDirectory()) {
      throw new Error('path exists but is not a directory');
    }
  } catch (error) {
    process.stderr.write(
      `Error: Failed to initialize --config-dir ${JSON.stringify(resolvedPath)}: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(1);
  }
  const global = globalThis as Record<symbol, string | undefined>;
  global[CONFIG_HOME_DIR_OVERRIDE_KEY] = resolvedPath;
  return resolvedPath;
}

// 【補足】テスト専用: globalThis に保存した上書き先を消して、テスト間の状態漏れを防ぐ。
export function clearConfigDirFlagOverrideForTest(): void {
  const global = globalThis as Record<symbol, string | undefined>;
  delete global[CONFIG_HOME_DIR_OVERRIDE_KEY];
}
