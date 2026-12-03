/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import * as os from 'node:os';
import * as fs from 'node:fs';
import * as dotenv from 'dotenv';

// 【補足】このファイルの役割:
// - Qwen のホームディレクトリ（既定 ~/.qwen）とランタイムディレクトリ（ロックファイルやセッション等の置き場）を、
//   CLI と完全に同じ規則で求める。CLI と拡張が別の場所を見ると、IDE 連携用のロックファイルや
//   セッション履歴を互いに見つけられなくなるため。
// - core を import せず、packages/core の Storage と同じロジックを複製している。
// - 呼び出し元: packages/vscode-ide-companion/src/ide-server.ts（IDE ロックファイルの場所）、
//   services/qwenSessionReader.ts、services/qwenSessionManager.ts（セッションファイルの場所）。

/**
 * Expands tilde and resolves relative paths to absolute.
 * Mirrors Storage.resolvePath() in packages/core.
 *
 * 日本語
 * チルダ（~）を展開し、相対パスを絶対パスに解決する。
 * packages/core の Storage.resolvePath() と同じ処理。
 * 【補足】例: "~/foo/bar" → "/home/user/foo/bar"、"rel" → "<カレントディレクトリ>/rel"。
 * Windows 形式の "~\foo" にも対応する。
 */
function resolvePath(dir: string): string {
  let resolved = dir;
  if (
    resolved === '~' ||
    resolved.startsWith('~/') ||
    resolved.startsWith('~\\')
  ) {
    const relativeSegments =
      resolved === '~'
        ? []
        : resolved
            .slice(2)
            .split(/[/\\]+/)
            .filter(Boolean);
    resolved = path.join(os.homedir(), ...relativeSegments);
  }
  if (!path.isAbsolute(resolved)) {
    resolved = path.resolve(resolved);
  }
  return resolved;
}

// 【補足】bootstrapHomeEnvOverrides() を一度だけ実行するためのフラグ（ラッチ）。
let envBootstrapped = false;

/**
 * Pre-resolves QWEN_HOME / QWEN_RUNTIME_DIR from `<homedir>/.qwen/.env` and
 * `<homedir>/.env`. Mirrors the CLI's `preResolveHomeEnvOverrides` so the
 * companion's lock-file location agrees with the CLI even when these vars
 * are only configured via `.env`. Idempotent.
 *
 * 日本語
 * `<homedir>/.qwen/.env` と `<homedir>/.env` から QWEN_HOME / QWEN_RUNTIME_DIR を事前に解決する。
 * CLI の `preResolveHomeEnvOverrides` と同じ処理で、これらの変数が `.env` でしか設定されていない
 * 場合でも、拡張のロックファイルの場所が CLI と一致するようにする。何度呼んでも結果は同じ（冪等）。
 * 【補足】手順:
 * 1. 両方の環境変数が既に設定済みなら何もしない
 * 2. 現在の Qwen ディレクトリ（QWEN_HOME があればそれ、無ければ ~/.qwen）の .env を読む
 * 3. QWEN_HOME が元々未設定なら ~/.env も読む
 * 4. 2〜3 で新たに QWEN_HOME が見つかったら、その新しいディレクトリの .env も読む
 * どの段階でも、既に process.env にあるキーは上書きしない（実際の環境変数が最優先）。
 */
function bootstrapHomeEnvOverrides(): void {
  if (envBootstrapped) {
    return;
  }
  envBootstrapped = true;

  if (process.env['QWEN_HOME'] && process.env['QWEN_RUNTIME_DIR']) {
    return;
  }

  const homeDir = os.homedir();
  if (!homeDir) {
    return;
  }

  const initialQwenHome = process.env['QWEN_HOME'];
  const currentQwenDir = initialQwenHome
    ? resolvePath(initialQwenHome)
    : path.join(homeDir, '.qwen');

  const KEYS = ['QWEN_HOME', 'QWEN_RUNTIME_DIR'] as const;
  const readInto = (file: string) => {
    try {
      const parsed = dotenv.parse(fs.readFileSync(file, 'utf-8'));
      for (const key of KEYS) {
        if (parsed[key] && !Object.hasOwn(process.env, key)) {
          process.env[key] = parsed[key];
        }
      }
    } catch {
      // Match the dotenv quiet-mode behavior used by the CLI.
      // CLI が使っている dotenv の quiet モードと同じ挙動にする（ファイルが無くてもエラーを出さない）。
    }
  };

  readInto(path.join(currentQwenDir, '.env'));
  if (!initialQwenHome) {
    readInto(path.join(homeDir, '.env'));
  }

  // If QWEN_HOME was just discovered, also read <new QWEN_HOME>/.env so
  // QWEN_RUNTIME_DIR can be sourced from there — otherwise the companion
  // would write lock files into a different runtime dir than the CLI reads.
  // QWEN_HOME がたった今見つかった場合は、<新しい QWEN_HOME>/.env も読み、そこから
  // QWEN_RUNTIME_DIR を取得できるようにする。そうしないと、拡張が CLI の読むランタイムディレクトリとは
  // 別の場所にロックファイルを書いてしまう。
  const discoveredQwenHome = process.env['QWEN_HOME'];
  if (discoveredQwenHome && discoveredQwenHome !== initialQwenHome) {
    const discoveredDir = resolvePath(discoveredQwenHome);
    if (discoveredDir !== currentQwenDir) {
      readInto(path.join(discoveredDir, '.env'));
    }
  }
}

/** Test-only: reset the bootstrap latch. （テスト専用: 一度きり実行のフラグをリセットする） */
export function resetEnvBootstrapForTesting(): void {
  envBootstrapped = false;
}

/**
 * Returns the global Qwen home directory (config, credentials, etc.).
 *
 * Priority: QWEN_HOME env var > ~/.qwen
 *
 * 日本語
 * Qwen のグローバルなホームディレクトリ（設定、認証情報など）を返す。
 * 優先順位: 環境変数 QWEN_HOME > ~/.qwen
 * 【補足】ホームディレクトリが取得できない特殊な環境では一時ディレクトリ配下の .qwen を使う。
 */
export function getGlobalQwenDir(): string {
  bootstrapHomeEnvOverrides();
  const envDir = process.env['QWEN_HOME'];
  if (envDir) {
    return resolvePath(envDir);
  }
  const homeDir = os.homedir();
  return homeDir
    ? path.join(homeDir, '.qwen')
    : path.join(os.tmpdir(), '.qwen');
}

/**
 * Returns the runtime base directory for ephemeral data (tmp, debug, IDE
 * lock files, sessions, etc.).
 *
 * Priority: QWEN_RUNTIME_DIR env var > QWEN_HOME env var > ~/.qwen
 *
 * This mirrors the fallback chain in packages/core Storage.getRuntimeBaseDir()
 * without importing from core to avoid cross-package dependencies.
 *
 * 日本語
 * 一時的なデータ（tmp、debug、IDE のロックファイル、セッションなど）を置くランタイムの
 * ベースディレクトリを返す。
 * 優先順位: 環境変数 QWEN_RUNTIME_DIR > 環境変数 QWEN_HOME > ~/.qwen
 * packages/core の Storage.getRuntimeBaseDir() と同じフォールバック順だが、パッケージ間の依存を
 * 避けるため core からは import していない。
 */
export function getRuntimeBaseDir(): string {
  bootstrapHomeEnvOverrides();
  const runtimeDir = process.env['QWEN_RUNTIME_DIR'];
  if (runtimeDir) {
    return resolvePath(runtimeDir);
  }
  return getGlobalQwenDir();
}
