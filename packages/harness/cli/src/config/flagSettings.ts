/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import process from 'node:process';
import stripJsonComments from 'strip-json-comments';
import chalk from 'chalk';
import { writeToStderr, sessionLogger } from '@qwen-code/core';
import {
  setFlagSettingsInput,
  type SettingSource,
} from './settings.js';

// 【補足】このファイルの役割: 設定に関わる CLI フラグ `--settings`（追加の設定ファイル／インライン JSON）と
// `--setting-sources`（読み込む設定層の絞り込み）を、commander による本解析より前に
// process.argv から読み取る。TUI の入口 qwen.tsx の起動処理で使われるほか、
// eagerParseSettingSourcesFlag() は createCliSettingsService.ts の resolveCommandSettings() や
// commands/skills/list.ts からも呼ばれる。`--settings` の値は settings.ts の setFlagSettingsInput() で
// 「flag 層」として登録され、最も優先度の高い設定層になる。

// 【補足】エラーメッセージの先頭に赤字太字の "Error:" を付けて整形する。
function formatFlagError(message: string): string {
  return `${chalk.red(chalk.bold('Error:'))} ${message}\n`;
}

/**
 * Process a `--settings` CLI flag value and register it as the active flag
 * settings source. Accepts either:
 *
 *   - A filesystem path (absolute or relative to `cwd`).
 *   - An inline JSON object (starts with `{` and ends with `}`).
 *
 * On invalid input (bad JSON, missing file) writes an error to stderr and
 * exits with code 1 — a malformed settings flag at startup is unrecoverable.
 */
// CLI の `--settings` の値を処理し、有効なフラグ層の設定元として登録する。
// 次のどちらの形式も受け付ける。
// - ファイルシステムのパス（絶対パスまたは `cwd` からの相対パス）。
// - インラインの JSON オブジェクト（`{` で始まり `}` で終わる）。
// 不正な JSON や存在しないファイルなどの入力エラーでは、標準エラー出力に
// 理由を書き、終了コード 1 で終了する。起動時の不正な設定フラグからは回復できない。
export function loadSettingsFromFlag(flagValue: string): void {
  // 【補足】`{` で始まり `}` で終わればインライン JSON、それ以外はファイルパスとして扱う。
  // stripJsonComments により JSON 内の // や /* */ コメントも許容する（JSONC 形式）。
  const trimmed = flagValue.trim();
  const looksLikeJson = trimmed.startsWith('{') && trimmed.endsWith('}');

  if (looksLikeJson) {
    try {
      const parsed = JSON.parse(stripJsonComments(trimmed));
      // 【補足】JSON として正しくても、配列・null・プリミティブ値は設定オブジェクトとして不正なので拒否する
      // （typeof null は 'object' になる JavaScript の仕様のため、null は別途確認している）。
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        Array.isArray(parsed)
      ) {
        writeToStderr(
          formatFlagError('--settings JSON must be an object literal'),
        );
        sessionLogger.setExitContext({
          reason: 'config_error',
          exit_code: 1,
          message: '--settings JSON must be an object literal',
          source: 'flagSettings.validate',
        });
        process.exit(1);
      }
      setFlagSettingsInput(parsed);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      writeToStderr(
        formatFlagError(`Invalid JSON provided to --settings: ${msg}`),
      );
      sessionLogger.setExitContext({
        reason: 'config_error',
        exit_code: 1,
        message: `Invalid JSON provided to --settings: ${msg}`,
        source: 'flagSettings.validate',
        error_name: e instanceof Error ? e.name : undefined,
        error_stack: e instanceof Error ? e.stack : undefined,
      });
      process.exit(1);
    }
  } else {
    const resolvedPath = path.isAbsolute(flagValue)
      ? flagValue
      : path.resolve(process.cwd(), flagValue);
    if (!fs.existsSync(resolvedPath)) {
      writeToStderr(
        formatFlagError(`Settings file not found: ${resolvedPath}`),
      );
      sessionLogger.setExitContext({
        reason: 'config_error',
        exit_code: 1,
        message: `Settings file not found: ${resolvedPath}`,
        source: 'flagSettings.validate',
      });
      process.exit(1);
    }
    try {
      // Validate the file is readable now so we fail fast with a clear error
      // instead of later during loadSettings().
      // 後続の loadSettings() が失敗するまで待たず、ここでファイルが
      // 読めるかを検証し、明確なエラーをすぐに返す。
      fs.readFileSync(resolvedPath, 'utf8');
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      writeToStderr(
        formatFlagError(`Cannot read settings file ${resolvedPath}: ${msg}`),
      );
      sessionLogger.setExitContext({
        reason: 'config_error',
        exit_code: 1,
        message: `Cannot read settings file ${resolvedPath}: ${msg}`,
        source: 'flagSettings.validate',
        error_name: e instanceof Error ? e.name : undefined,
        error_stack: e instanceof Error ? e.stack : undefined,
      });
      process.exit(1);
    }
    setFlagSettingsInput(resolvedPath);
  }
}

/**
 * Scan process.argv for `--settings <value>` or `--settings=<value>`.
 *
 * This runs eagerly — before yargs parses the full argument list — because
 * loadSettings() is invoked early in main() (the TUI entry module) before yargs runs.
 * Without an early parse, the first loadSettings() call would cache a result
 * that does not include the flag source.
 */
// process.argv を調べ、`--settings <value>` または `--settings=<value>` を探す。
// TUI の入口である main() は yargs より先に
// loadSettings() を呼ぶため、ここで引数全体の解析に先立って値を取り出す。
// 事前に解析しないと、最初の loadSettings() が
// フラグ層のない結果をキャッシュする。
export function eagerParseSettingsFlag(
  argv: string[] = process.argv,
): string | undefined {
  // 【補足】最初に見つかった `--settings` の値だけを返す。`--` の扱いや値の欠落は検査しない。
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--settings') {
      return argv[i + 1];
    }
    if (arg.startsWith('--settings=')) {
      return arg.slice('--settings='.length);
    }
  }
  return undefined;
}

/**
 * Scan argv before the full command parser runs so startup settings loading
 * honors --setting-sources on its first (cached) read.
 */
// 設定の初回読み込みでキャッシュが作られる前に --setting-sources を
// 反映するため、コマンド全体の解析前に argv を調べる。
export function eagerParseSettingSourcesFlag(
  argv: string[] = process.argv,
): SettingSource[] | undefined {
  // 【補足】戻り値の意味の違いに注意:
  // - フラグが無い → undefined（全層を読む）
  // - フラグはあるが有効な値が無い → 空配列（どの層も読まない）
  // 複数回の指定・カンマ区切り（例: `--setting-sources user,local`）を合算し、`--` 以降は見ない。
  const values: string[] = [];
  let found = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      break;
    }
    if (arg === '--setting-sources') {
      found = true;
      const value = argv[i + 1];
      if (value !== undefined && !value.startsWith('--')) {
        values.push(value);
        i++;
      }
    } else if (arg.startsWith('--setting-sources=')) {
      found = true;
      values.push(arg.slice('--setting-sources='.length));
    }
  }

  if (!found) {
    return undefined;
  }

  const validSources = new Set<SettingSource>(['user', 'project', 'local']);
  return values
    .flatMap((value) => value.split(','))
    .map((value) => value.trim())
    .filter((value): value is SettingSource =>
      validSources.has(value as SettingSource),
    );
}
