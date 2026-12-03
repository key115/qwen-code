/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 補助スクリプト（scripts/sandbox_command.js、
// scripts/telemetry.js、scripts/telemetry_utils.js）が、CLI 本体と同じ
// 設定ディレクトリ（QWEN_HOME、既定は ~/.qwen）とランタイムディレクトリ
// （QWEN_RUNTIME_DIR）を参照できるよう、環境変数を事前に解決する。
// これらのスクリプトは packages/core のビルド前にも動くため core を import できず、
// 同等のロジックをここに複製している。
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import dotenv from 'dotenv';

/**
 * Expands tilde and resolves relative paths to absolute. Mirrors
 * `Storage.resolvePath` in packages/core (kept in sync — these scripts run
 * before the core bundle is built and cannot import from it).
 *
 * 日本語
 * チルダ（~）を展開し、相対パスを絶対パスに解決する。packages/core の
 * `Storage.resolvePath` と同じ動作にしている（同期を保つこと。これらの
 * スクリプトは core のバンドルがビルドされる前に動くため、core から import できない）。
 * 【補足】例: "~/qwen" → "/home/me/qwen"、"~\qwen"（Windows 形式）も同様。
 * "foo" のような相対パスはカレントディレクトリ基準で絶対パス化される。
 */
export function resolvePath(dir) {
  let resolved = dir;
  if (
    resolved === '~' ||
    resolved.startsWith('~/') ||
    resolved.startsWith('~\\')
  ) {
    const segments =
      resolved === '~'
        ? []
        : resolved
            .slice(2)
            .split(/[/\\]+/)
            .filter(Boolean);
    resolved = path.join(os.homedir(), ...segments);
  }
  if (!path.isAbsolute(resolved)) {
    resolved = path.resolve(resolved);
  }
  return resolved;
}

/**
 * Pre-resolves QWEN_HOME / QWEN_RUNTIME_DIR from home-scoped `.env` files so
 * that helper scripts (sandbox launcher, telemetry) agree with the main CLI's
 * `preResolveHomeEnvOverrides`. Without this, the CLI may route to a custom
 * config dir via `~/.env` while these scripts still read `~/.qwen/...`,
 * splitting global state across two locations.
 *
 * Project `.env` files are deliberately excluded — only home-scoped files are
 * consulted so a project repo can never redirect global state through this
 * back door (consistent with `PROJECT_ENV_HARDCODED_EXCLUSIONS` in the CLI).
 *
 * Idempotent: safe to call from multiple scripts in the same process.
 *
 * 日本語
 * ホーム配下の `.env` ファイルから QWEN_HOME / QWEN_RUNTIME_DIR を事前に解決し、
 * 補助スクリプト（サンドボックス起動、テレメトリ）が CLI 本体の
 * `preResolveHomeEnvOverrides` と同じ結論になるようにする。これがないと、
 * CLI は `~/.env` の設定でカスタムの設定ディレクトリを使う一方で、これらの
 * スクリプトは `~/.qwen/...` を読み続け、グローバルな状態が 2 か所に分裂してしまう。
 *
 * プロジェクトの `.env` は意図的に対象外。ホーム配下のファイルだけを参照するので、
 * プロジェクトのリポジトリがこの抜け道を使ってグローバル状態の場所を
 * 書き換えることはできない（CLI の `PROJECT_ENV_HARDCODED_EXCLUSIONS` と同じ方針）。
 *
 * 冪等（idempotent）: 同じプロセス内の複数スクリプトから呼んでも安全。
 *
 * 【補足】探索順:
 * 1. 両方の環境変数が既に設定済みなら何もしない。
 * 2. `<QWEN_HOME または ~/.qwen>/.env` を読む。QWEN_HOME 未設定なら `~/.env` も読む。
 * 3. 2 で新たに QWEN_HOME が見つかったら、その `<新 QWEN_HOME>/.env` も読み、
 *    QWEN_RUNTIME_DIR をそこから取得できるようにする。
 * どの段階でも既存の環境変数は上書きしない（readEnvInto 参照）。
 */
export function bootstrapHomeEnv() {
  if (process.env.QWEN_HOME && process.env.QWEN_RUNTIME_DIR) {
    return;
  }
  const initialQwenHome = process.env.QWEN_HOME;
  const initialQwenDir = initialQwenHome
    ? resolvePath(initialQwenHome)
    : path.join(os.homedir(), '.qwen');
  const candidates = [path.join(initialQwenDir, '.env')];
  if (!initialQwenHome) {
    candidates.push(path.join(os.homedir(), '.env'));
  }
  for (const candidate of candidates) {
    readEnvInto(candidate);
  }

  // If QWEN_HOME was just discovered, also read <new QWEN_HOME>/.env so
  // QWEN_RUNTIME_DIR can be sourced from there (mirrors the VS Code
  // companion's bootstrapHomeEnvOverrides).
  // 今回の読み込みで QWEN_HOME が新たに見つかった場合は、<新しい QWEN_HOME>/.env も読み、
  // QWEN_RUNTIME_DIR をそこから取得できるようにする（VS Code companion の
  // bootstrapHomeEnvOverrides と同じ動作）。
  const discoveredQwenHome = process.env.QWEN_HOME;
  if (discoveredQwenHome && discoveredQwenHome !== initialQwenHome) {
    const discoveredDir = resolvePath(discoveredQwenHome);
    if (discoveredDir !== initialQwenDir) {
      readEnvInto(path.join(discoveredDir, '.env'));
    }
  }
}

// 【補足】指定された .env を dotenv でパースし、QWEN_HOME と QWEN_RUNTIME_DIR の
// 2 キーだけを process.env に取り込む。既に環境変数として存在するキー
// （Object.hasOwn で判定。空文字で明示設定されている場合も含む）は上書きしない。
// それ以外のキー（API キーなど）はここでは一切取り込まない。
function readEnvInto(file) {
  if (!existsSync(file)) {
    return;
  }
  try {
    const parsed = dotenv.parse(readFileSync(file, 'utf-8'));
    for (const key of ['QWEN_HOME', 'QWEN_RUNTIME_DIR']) {
      if (parsed[key] && !Object.hasOwn(process.env, key)) {
        process.env[key] = parsed[key];
      }
    }
  } catch {
    // Match dotenv's quiet-mode behavior used elsewhere.
    // 他の箇所で使っている dotenv の quiet モードに合わせ、読み込み失敗は黙って無視する。
  }
}
