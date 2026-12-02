/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  createDebugLogger,
  ideContextStore,
  Storage,
} from '@qwen-code/qwen-code-core';
import { findEnvFiles, preResolveHomeEnvOverrides } from './environment.js';
import {
  getSystemDefaultsPath,
  getSystemSettingsPath,
  getUserSettingsPath,
  loadSettings,
} from './settings.js';
import type { LoadedSettings } from './settings.js';

/**
 * Process-level cache for `loadSettings()`, keyed by workspace directory.
 *
 * The ACP child under `qwen serve` is long-lived and serves many sessions
 * (often for the same cwd). A full `loadSettings()` runs on the shared event
 * loop for every `session/new` / `session/load`: four settings files read,
 * parsed, migration-checked and structuredClone'd, the `.env` tree walked,
 * home `.env` re-read, `${VAR}` references re-resolved, and all scopes merged.
 * This wrapper serves a previously loaded `LoadedSettings` instance while a
 * stat-based fingerprint of every filesystem input is unchanged.
 *
 * A cache hit still costs ~4 `statSync` + the `.env` discovery walk
 * (`existsSync` per directory level) + 1-2 `realpathSync` — deliberately so:
 * invalidation is deterministic (change a file, next call sees it) rather
 * than time-based. It just skips the much larger read/parse/clone/merge work.
 *
 * Known, accepted differences vs. calling `loadSettings()` every time:
 * 1. Mutating `process.env` directly (no file change) does not re-resolve
 *    `${VAR}` references baked into cached settings values.
 * 2. A `.env` file modified *while* the miss-path `loadSettings()` is running
 *    (and never again afterwards) can be served stale — the microsecond
 *    TOCTOU window shared by every mtime-based cache.
 * 3. An in-place overwrite preserving mtime, size *and* inode is invisible.
 *    Self-writes (`LoadedSettings.setValue`) go through temp-file + rename,
 *    which changes the inode; on filesystems reporting `ino` as 0 (some
 *    Windows setups) this degrades to mtime+size detection, same as tsc's
 *    incremental cache.
 *
 * 日本語
 * ワークスペースディレクトリをキーにする、プロセス単位の `loadSettings()` のキャッシュ。
 * `qwen serve` 配下の ACP 子プロセスは長時間稼働し、多数のセッションを処理する。同じ cwd を使うことも多い。
 * 完全な `loadSettings()` は、共有イベントループ上で `session/new` や `session/load` のたびに
 * 4 つの設定ファイルを読み、解析し、移行チェックと structuredClone を行う。さらに `.env` を探索し、
 * ホームの `.env` を読み直し、`${VAR}` 参照を解決して全スコープをマージする。
 * このラッパーは、すべてのファイル入力の stat に基づくフィンガープリントが変わらない間、
 * 読み込み済みの `LoadedSettings` を返す。
 * ヒット時も約 4 回の `statSync`、ディレクトリごとの `existsSync` による `.env` の探索、
 * 1～2 回の `realpathSync` が必要。意図したコストであり、時間経過ではなく変更されたファイルを
 * 次の呼び出しで検出するため。より大きい読み取り、解析、コピー、マージの負荷を省ける。
 * 毎回 `loadSettings()` を呼ぶ場合との差は次のとおり。
 * 1. ファイルを変更せずに `process.env` を直接変更しても、キャッシュされた設定に入る `${VAR}` は再解決しない。
 * 2. ミス時の `loadSettings()` の処理中にだけ `.env` を変更すると、古い内容を返す場合がある。
 *    mtime ベースのキャッシュに共通する、マイクロ秒単位の TOCTOU の余地。
 * 3. mtime、サイズ、inode をすべて保った上書きは検出できない。`LoadedSettings.setValue` 自身の書き込みは
 *    一時ファイルから名前を変更して inode を変える。inode を 0 と報告するファイルシステム
 *    （一部の Windows 環境）では、tsc の増分キャッシュと同様に mtime とサイズで判定する。
 */

const MAX_CACHE_ENTRIES = 64;

// Matches the SETTINGS / SETTINGS_WATCHER / CONFIG loggers used by the
// neighbouring config modules; enable with the usual DEBUG namespaces to
// trace hit/miss, fail-open degradation and eviction in production.
//
// 日本語
// 近くの設定モジュールで使う SETTINGS、SETTINGS_WATCHER、CONFIG のロガーに合わせる。
// 通常の DEBUG 名前空間で有効にすると、
// 本番環境でヒット、ミス、エラー時の再読み込み、キャッシュからの追い出しを追跡できる。
const debugLogger = createDebugLogger('SETTINGS_CACHE');

interface FileSig {
  filePath: string;
  sig: string;
}

interface CacheFingerprint {
  settingsFiles: FileSig[];
  envFiles: FileSig[];
  ideTrust: boolean | undefined;
  realCwd: string;
  homeDir: string;
}

interface CacheEntry {
  settings: LoadedSettings;
  fingerprint: CacheFingerprint;
}

const cache = new Map<string, CacheEntry>();

function statSig(filePath: string): string {
  const st = fs.statSync(filePath, { throwIfNoEntry: false });
  return st ? `${st.mtimeMs}:${st.size}:${st.ino}` : 'missing';
}

function realpathOr(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    // Match loadSettings(): fall back to the resolved path.
    //
    // 日本語
    // loadSettings() と同様に、解決済みのパスにフォールバックする。
    return path.resolve(p);
  }
}

/**
 * Paths are recomputed on every call (not stored once): they depend on
 * QWEN_HOME / HOME and the test-only system-path overrides, so a changed
 * environment shows up as a path mismatch and invalidates the entry.
 *
 * IMPORTANT: this list MUST stay in sync with the settings files that
 * `loadSettings()` reads. Unlike `envFileSigs`, which structurally reuses the
 * same `findEnvFiles()` that `loadEnvironment()` calls, these four scopes are
 * enumerated independently. If a future PR adds a new settings scope to
 * `loadSettings()`, add its path here too — otherwise the cache would serve a
 * stale `LoadedSettings` with no test or compile-time signal.
 *
 * 日本語
 * パスは呼び出しのたびに計算する。QWEN_HOME や HOME、テスト専用のシステムパス上書きに依存するため、環境が変わるとパスの不一致でキャッシュが無効になる。
 * この一覧は `loadSettings()` が読む設定ファイルに合わせること。`envFileSigs` は `loadEnvironment()` と同じ `findEnvFiles()` を使うが、ここでは四つのスコープを個別に列挙している。`loadSettings()` に設定スコープを追加したときは、ここにもパスを加える。漏れると、テストやコンパイルでは検出されず、古い `LoadedSettings` が返る。
 */
function settingsFileSigs(workspaceDir: string): FileSig[] {
  const filePaths = [
    getSystemSettingsPath(),
    getSystemDefaultsPath(),
    getUserSettingsPath(),
    new Storage(workspaceDir).getWorkspaceSettingsPath(),
  ];
  return filePaths.map((filePath) => ({ filePath, sig: statSig(filePath) }));
}

/**
 * Re-runs `.env` discovery and signs the result. Discovery only returns
 * files that exist, so a new `.env` appearing closer to the workspace (or a
 * discovered one disappearing) changes the path list itself, while edits to
 * a discovered file change its signature. Trust changes that would alter
 * discovery are covered by the settingsFiles / ideTrust components.
 *
 * 日本語
 * `.env` を検索し直し、検出結果のシグネチャを作る。検索結果に含むのは存在するファイルだけなので、ワークスペースに近い場所に新規ファイルができたり検出済みのファイルが消えたりすると、パス一覧自体が変わる。検出済みファイルへの編集はシグネチャに表れる。検索結果に影響する信頼設定の変更は settingsFiles と ideTrust で追跡する。
 */
function envFileSigs(
  settings: LoadedSettings,
  workspaceDir: string,
): FileSig[] {
  return findEnvFiles(settings.merged, workspaceDir).map((filePath) => ({
    filePath,
    sig: statSig(filePath),
  }));
}

function sameFileSigs(a: FileSig[], b: FileSig[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  return a.every(
    (sig, i) => sig.filePath === b[i]!.filePath && sig.sig === b[i]!.sig,
  );
}

function isEntryFresh(key: string, entry: CacheEntry): boolean {
  const fp = entry.fingerprint;
  return (
    ideContextStore.get()?.workspaceState?.isTrusted === fp.ideTrust &&
    realpathOr(key) === fp.realCwd &&
    // homeDir guards the corner where nothing else moves: QWEN_HOME set (so
    // settings paths don't follow HOME), no .env files anywhere, and the new
    // home equals the workspace dir — which flips workspaceSettingsActive.
    //
    // 日本語
    // homeDir はほかの条件が変わらない場合に備える。QWEN_HOME が設定され、
    // 設定パスが HOME に連動せず、どこにも .env がなく、新しい
    // ホームがワークスペースと同じになると、workspaceSettingsActive が切り替わる。
    realpathOr(os.homedir()) === fp.homeDir &&
    sameFileSigs(settingsFileSigs(key), fp.settingsFiles) &&
    sameFileSigs(envFileSigs(entry.settings, key), fp.envFiles)
  );
}

/**
 * Drop-in replacement for `loadSettings(workspaceDir)` on hot paths that use
 * its default options. Callers needing `LoadSettingsOptions` must keep using
 * `loadSettings()` directly.
 *
 * 日本語
 * 既定オプションで `loadSettings(workspaceDir)` を呼び出す頻度の高い箇所で、そのまま置き換えられる。`LoadSettingsOptions` が必要な呼び出し元では引き続き `loadSettings()` を直接使う。
 */
export function loadSettingsCached(workspaceDir: string): LoadedSettings {
  // Idempotent process-level latch (loadSettings runs it internally too);
  // running it up front makes the QWEN_HOME-derived paths below stable from
  // the very first call instead of only after the first miss.
  //
  // 日本語
  // プロセス単位の初期化で、繰り返しても同じ結果になる。loadSettings の内部でも実行する。
  // 先に実行すると、以下の QWEN_HOME 由来のパスが
  // 最初のキャッシュミスを待たず、初回呼び出しから安定する。
  preResolveHomeEnvOverrides();
  const key = path.resolve(workspaceDir);

  const entry = cache.get(key);
  if (entry) {
    let isFresh = false;
    try {
      isFresh = isEntryFresh(key, entry);
    } catch (error) {
      // Fail open: any unexpected fingerprint error (EACCES, EIO, ...) is
      // treated as a miss so the cache never becomes a new failure source.
      //
      // 日本語
      // 指紋の取得で予期せぬエラー（EACCES や EIO など）が出たら、
      // キャッシュミスとして扱い、キャッシュが新たな障害原因になるのを防ぐ。
      debugLogger.warn(
        `fingerprint check failed for ${key}; reloading:`,
        error,
      );
    }
    if (isFresh) {
      // Refresh LRU position (Map preserves insertion order).
      //
      // 日本語
      // LRU 上での位置を更新する。Map は挿入順を保持する。
      cache.delete(key);
      cache.set(key, entry);
      debugLogger.debug(`hit ${key}`);
      return entry.settings;
    }
    cache.delete(key);
  }
  debugLogger.debug(`miss ${key}`);

  // Sign the settings files BEFORE loading: if one changes while
  // loadSettings() runs, the stored signature is already stale and the next
  // call reloads. Conservative — may reload once too often, never serves
  // stale data.
  //
  // 日本語
  // 読み込み前に設定ファイルのシグネチャを作る。ファイルが
  // loadSettings() の実行中に変わると、保存したシグネチャはすでに古く、
  // 次の呼び出しで再読み込みされる。余分に一度読み込む場合はあっても、
  // 古い設定を返すことはない。
  let preLoadSigs: FileSig[] | undefined;
  try {
    preLoadSigs = settingsFileSigs(key);
  } catch (error) {
    // Fail open: cache nothing this round.
    //
    // 日本語
    // 処理は続け、今回はキャッシュに入れない。
    debugLogger.warn(`pre-load signing failed for ${key}; not caching:`, error);
  }

  // Load errors (FatalConfigError etc.) propagate unchanged and uncached;
  // the stale entry was already dropped above.
  //
  // 日本語
  // 読み込みエラー（FatalConfigError など）はそのまま伝播し、キャッシュしない。
  // 古いエントリは上ですでに削除している。
  const settings = loadSettings(key);

  if (preLoadSigs) {
    try {
      cache.set(key, {
        settings,
        fingerprint: {
          settingsFiles: preLoadSigs,
          // .env discovery needs the merged settings (trust), so it can only
          // be signed after the load — see difference (2) in the module doc.
          //
          // 日本語
          // .env の探索にはマージ済み設定の信頼情報が必要なので、
          // シグネチャの作成は読み込み後に行う。モジュール説明の相違点 (2) を参照。
          envFiles: envFileSigs(settings, key),
          ideTrust: ideContextStore.get()?.workspaceState?.isTrusted,
          realCwd: realpathOr(key),
          homeDir: realpathOr(os.homedir()),
        },
      });
      if (cache.size > MAX_CACHE_ENTRIES) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) {
          cache.delete(oldest);
          debugLogger.debug(`evicted LRU entry ${oldest}`);
        }
      }
    } catch (error) {
      // Fail open: serve the freshly loaded settings uncached.
      //
      // 日本語
      // 処理は続け、読み込んだばかりの設定をキャッシュせずに返す。
      cache.delete(key);
      debugLogger.warn(`caching failed for ${key}; serving uncached:`, error);
    }
  }

  return settings;
}

export function clearSettingsCacheForTesting(): void {
  cache.clear();
}
