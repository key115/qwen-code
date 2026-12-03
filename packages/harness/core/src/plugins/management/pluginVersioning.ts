/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createGitCommandEnv,
  readGitHead,
  resolveGitRepositoryLayout,
} from '../../utils/gitUtils.js';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { internalGitArgs } from '../../utils/gitCommandPolicy.js';

import { runLogger } from '../../utils/runLogger.js';
import type { PluginManifest, PluginSource } from '../schemas.js';

// 【補足】このファイルの役割: プラグインの「バージョン文字列」を決める。バージョンはインストール先
// キャッシュディレクトリのキーや、更新有無の判定（インストール済みと最新の比較）に使われる。
// plugin.json に version が無いプラグインも多いため、git のコミット SHA などで代替する。
// 主な呼び出し元: management 配下のインストール処理（pluginInstaller 系）【推測】。

// 【補足】promisify はコールバック形式の Node.js API（execFile）を Promise を返す関数に変換する。
// これで `await execFileAsync(...)` と書ける（Java の CompletableFuture を返すラッパーに近い）。
const execFileAsync = promisify(execFile);

/**
 * Calculate the version for a plugin based on its source.
 *
 * Version sources (in order of priority):
 * 1. plugin.json version field (highest priority)
 * 2. Provided version (typically from marketplace entry)
 * 3. Pre-resolved git commit SHA
 * 4. Git commit SHA from install path
 * 5. 'unknown' as last resort
 *
 * 日本語
 * プラグインのソース情報からバージョン文字列を決める。
 *
 * バージョンの決定元（優先度の高い順）:
 * 1. plugin.json の version フィールド（最優先）
 * 2. 呼び出し側から渡されたバージョン（通常はマーケットプレイスのエントリ由来）
 * 3. 事前に解決済みの git コミット SHA
 * 4. インストール先ディレクトリから取得した git コミット SHA
 * 5. 最後の手段として 'unknown'
 *
 * 【補足】SHA は先頭 12 文字に短縮して使う（git の短縮 SHA と同様、実用上衝突しない長さ）。
 *
 * @param pluginId - Plugin identifier (e.g., "plugin@marketplace") （プラグイン ID。例: "plugin@marketplace"）
 * @param source - Plugin source configuration （プラグインのソース設定）
 * @param manifest - Optional plugin manifest with version field （version を含み得るマニフェスト。省略可）
 * @param installPath - Optional path to installed plugin (for git SHA extraction) （インストール先パス。git SHA 取得用。省略可）
 * @param providedVersion - Optional version from marketplace entry or caller （マーケットプレイス or 呼び出し元が指定したバージョン。省略可）
 * @param gitCommitSha - Optional pre-resolved git SHA （解決済みの git SHA。省略可）
 */
export async function calculatePluginVersion(
  pluginId: string,
  source: PluginSource,
  manifest?: PluginManifest,
  installPath?: string,
  providedVersion?: string,
  gitCommitSha?: string,
): Promise<string> {
  // 1. Use explicit version from plugin.json
  // 1. plugin.json に明示されたバージョンを使う
  if (manifest?.version) {
    runLogger.log(
      `[PluginVersioning] Using manifest version for ${pluginId}: ${manifest.version}`,
    );
    return manifest.version;
  }

  // 2. Use provided version (typically from marketplace entry)
  // 2. 渡されたバージョン（通常はマーケットプレイスのエントリ由来）を使う
  if (providedVersion) {
    runLogger.log(
      `[PluginVersioning] Using provided version for ${pluginId}: ${providedVersion}`,
    );
    return providedVersion;
  }

  // 3. Use pre-resolved git SHA
  // 3. 解決済みの git SHA を使う
  if (gitCommitSha) {
    const shortSha = gitCommitSha.substring(0, 12);
    // For git-subdir sources, encode the subdir path in the version so cache
    // keys differ when the path changes but the monorepo SHA doesn't.
    // git-subdir ソース（モノレポ内のサブディレクトリを 1 プラグインとして使う形式）では、
    // サブディレクトリのパスもバージョンに埋め込む。こうするとモノレポの SHA が同じでも
    // パスが変われば別のキャッシュキーになる。
    // 【補足】パスは区切り文字を / に統一し、先頭の ./ と末尾の / を除いて正規化してから
    // SHA-256 の先頭 8 文字を取る。例: "abc123def456-1a2b3c4d"
    if (typeof source === 'object' && source.source === 'git-subdir') {
      const normPath = source.path
        .replace(/\\/g, '/')
        .replace(/^\.\//, '')
        .replace(/\/+$/, '');
      const pathHash = createHash('sha256')
        .update(normPath)
        .digest('hex')
        .substring(0, 8);
      const v = `${shortSha}-${pathHash}`;
      runLogger.log(
        `[PluginVersioning] Using git-subdir SHA+path for ${pluginId}: ${v}`,
      );
      return v;
    }
    runLogger.log(
      `[PluginVersioning] Using pre-resolved git SHA for ${pluginId}: ${shortSha}`,
    );
    return shortSha;
  }

  // 4. Try to get git SHA from install path
  // 4. インストール先ディレクトリから git SHA の取得を試みる
  if (installPath) {
    const sha = await getGitCommitSha(installPath);
    if (sha) {
      const shortSha = sha.substring(0, 12);
      runLogger.log(
        `[PluginVersioning] Using git SHA for ${pluginId}: ${shortSha}`,
      );
      return shortSha;
    }
  }

  // 5. Return 'unknown' as last resort
  // 5. 最後の手段として 'unknown' を返す
  runLogger.log(
    `[PluginVersioning] No version found for ${pluginId}, using 'unknown'`,
  );
  return 'unknown';
}

/**
 * Get the git commit SHA for a directory.
 *
 * 日本語
 * ディレクトリの git コミット SHA を取得する。
 *
 * 【補足】まず .git をファイルとして直接読む（子プロセスを起動しない高速経路）。
 * 読めない形式（パック化された ref 等）のときだけ `git rev-parse` を 2 秒タイムアウト付きで実行する。
 * 失敗しても例外は投げず null を返す（バージョンは任意情報なのでインストールを止めない）。
 *
 * @param dirPath - Path to directory (should be a git repository) （対象ディレクトリ。git リポジトリであるべき）
 * @returns Full commit SHA, or null when Git metadata is unavailable. （完全なコミット SHA。git 情報が無ければ null）
 */
export async function getGitCommitSha(dirPath: string): Promise<string | null> {
  try {
    const layout = await resolveGitRepositoryLayout(dirPath, {
      throwOnTimeout: true,
    });
    if (!layout) return null;
    const head = await readGitHead(layout, { throwOnTimeout: true });
    if (head?.commit) return head.commit;

    // Ordinary repositories need no Git child. Use a bounded fallback for
    // formats the file reader cannot resolve; version metadata stays optional.
    // 通常のリポジトリなら git の子プロセスは不要。ファイル読み取りで解決できない形式に限り、
    // 時間制限付きのフォールバックを使う。バージョン情報はあくまで任意。
    // 【補足】SIGKILL で確実に終了させ、windowsHide で Windows のコンソール窓表示を抑止する。
    // 最後の正規表現は SHA-1（40 桁）/ SHA-256（64 桁）形式の検証。
    const { stdout } = await execFileAsync(
      'git',
      [...internalGitArgs(), 'rev-parse', '--verify', 'HEAD'],
      {
        cwd: dirPath,
        env: createGitCommandEnv(),
        timeout: 2000,
        killSignal: 'SIGKILL',
        windowsHide: true,
      },
    );
    const sha = stdout.trim();
    return /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(sha) ? sha : null;
  } catch {
    return null;
  }
}
