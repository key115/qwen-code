/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Plugin auto-update scheduler.
 *
 * Checks for updates to installed plugins from their marketplaces once per
 * interactive session. The timer is unref'd, so a short-lived session exits
 * before it ever fires.
 *
 * There is deliberately no periodic timer. A repeating check, multiplied by
 * every running process, compounds against marketplaces that expose no version
 * for their plugins: every pass looks like "newer available" and reinstalls.
 *
 * Updates are applied silently in the background. The user is notified
 * of available updates but existing loaded plugins continue until restart.
 *
 * 日本語
 * プラグインの自動更新スケジューラー。
 *
 * 対話セッションごとに 1 回だけ、インストール済みプラグインの更新をそのマーケットプレイスから確認する。
 * タイマーは unref されているので、短命なセッションはタイマーが発火する前に終了する。
 *
 * 意図的に定期実行タイマーは設けていない。繰り返しの確認が、動いているプロセスの数だけ掛け算で増えると、
 * プラグインのバージョンを公開していないマーケットプレイスに対して問題が雪だるま式に悪化する:
 * 毎回「新しい版がある」ように見えて再インストールしてしまうため。
 *
 * 更新はバックグラウンドで黙って適用される。ユーザーには利用可能な更新が通知されるが、
 * 読み込み済みのプラグインは再起動までそのまま動き続ける。
 * 【補足】このファイルの役割: 上記のスケジューラー本体と、更新候補の収集・1 件ごとの更新確認処理。
 * 主な呼び出し元: management/pluginManager.ts が startAutoUpdateScheduler({ ...options, manager: this }) を呼ぶ。
 * 処理の流れ: ランダム遅延（0〜10 分）→ 自動更新対象のマーケットプレイスを refresh（最大 3 並列）→
 * 更新候補を収集 → 3 件ずつ並列に checkAndUpdatePlugin → onUpdateResult で結果を通知。
 * 【補足】Node.js の `timer.unref()` は「このタイマーだけが残っている場合はプロセスの終了を妨げない」指定。
 */

import { runLogger } from '../../utils/runLogger.js';
import {
  loadInstalledPluginsFresh,
  type PluginInstallationEntry,
} from './installedPluginsManager.js';
import { updatePluginOp } from './pluginOperations.js';
import { parsePluginIdentifier } from '../pluginIdentifier.js';
import {
  getPluginById,
  loadKnownMarketplacesConfig,
  refreshMarketplace,
} from './marketplaceManager.js';
import { loadPluginFromDirectory } from '../pluginLoader.js';
import { getEffectiveBlockedMarketplaces } from '../pluginPolicy.js';
import { getErrorMessage } from '../../utils/errors.js';
import { ENTERPRISE_MARKETPLACE_PREFIXES } from '../schemas.js';
import type { PluginManager } from './pluginManager.js';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
// 設定値の定義

/**
 * Upper bound for the random delay before the session's single update check.
 * Uniform over [0, this) so concurrent instances don't fetch in lockstep.
 *
 * 日本語
 * セッションで 1 回だけ行う更新確認までのランダム遅延の上限。
 * [0, この値) の一様分布にして、同時に動く複数のインスタンスが一斉に取得しないようにする（ジッター / jitter）。
 */
const MAX_STARTUP_JITTER_MS = 10 * 60 * 1000; // 10 minutes （10 分を表す）

/** Maximum concurrent update operations （同時に実行する更新操作の最大数） */
const MAX_CONCURRENT_UPDATES = 3;

/** Maximum concurrent marketplace refresh operations （同時に実行するマーケットプレイス再取得の最大数） */
const MAX_CONCURRENT_MARKETPLACE_REFRESHES = 3;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
// 型定義

// 【補足】1 つのインストール（プラグイン × スコープ）分の更新確認結果。updated が true なら実際に更新した。
export interface PluginUpdateInfo {
  pluginId: string;
  scope: PluginInstallationEntry['scope'];
  projectPath?: string;
  currentVersion?: string;
  availableVersion?: string;
  updated: boolean;
  error?: string;
}

export interface AutoUpdateOptions {
  /** Product manager for candidate selection and per-installation updates. （候補選択と、インストールごとの更新を担う製品側のマネージャー。） */
  // 【補足】`Pick<PluginManager, ...>` で必要な 2 メソッドだけを要求する。省略時はこのファイル内の
  // collectUpdateCandidates / checkAndUpdatePlugin が使われる（runUpdateCheck 参照）。
  manager?: Pick<
    PluginManager,
    'collectAutoUpdateCandidates' | 'checkAndUpdatePlugin'
  >;
  /** Whether auto-update is enabled (from settings) （自動更新が有効か（settings から）） */
  enabled: boolean;
  /** Blocked marketplace names （ブロックされたマーケットプレイス名） */
  blockedMarketplaces?: string[];
  /** Strict known marketplaces policy （既知マーケットプレイスの厳格ポリシー） */
  strictKnownMarketplaces?: boolean;
  /** Callback when updates are found/applied （更新が見つかった/適用された時のコールバック） */
  onUpdateResult?: (results: PluginUpdateInfo[]) => void;
}

// ---------------------------------------------------------------------------
// Scheduler
// ---------------------------------------------------------------------------
// スケジューラー

// 【補足】モジュールレベルの状態（Java でいう static フィールドに相当）。プロセス内で 1 つだけ。
//   - schedulerTimer: 予約中のタイマー（発火後は null）
//   - hasScheduled: このプロセスで予約済みか（1 プロセス 1 回の制御）
//   - isRunning: 更新確認の実行中か（二重実行防止）
//   - stopped: 停止要求があったか（実行中のループを途中で止めるため）
// `ReturnType<typeof setTimeout>` は setTimeout の戻り値の型（Node.js と ブラウザで型が違うのを吸収する書き方）。
let schedulerTimer: ReturnType<typeof setTimeout> | null = null;
let hasScheduled = false;
let isRunning = false;
let stopped = false;

/**
 * Schedule this session's single auto-update check.
 * Safe to call multiple times; subsequent calls are no-ops.
 *
 * 日本語
 * このセッションでの 1 回だけの自動更新確認を予約する。
 * 何度呼んでも安全で、2 回目以降の呼び出しは何もしない。
 */
export function startAutoUpdateScheduler(options: AutoUpdateOptions): void {
  if (!options.enabled) {
    runLogger.log('[Plugin AutoUpdate] Disabled by settings.');
    return;
  }

  // One shot per process. `schedulerTimer` is cleared once the timer fires, so
  // it can't stand in for "already ran".
  // 【訳】プロセスごとに 1 回だけ。`schedulerTimer` はタイマー発火時にクリアされるので、
  // 「すでに実行済み」の代わりには使えない（そのため hasScheduled を別に持つ）。
  if (hasScheduled) {
    runLogger.log('[Plugin AutoUpdate] Already scheduled.');
    return;
  }

  hasScheduled = true;
  stopped = false;
  const delayMs = Math.floor(Math.random() * MAX_STARTUP_JITTER_MS);
  runLogger.log(
    `[Plugin AutoUpdate] Scheduling check in ${Math.round(delayMs / 1000)}s`,
  );

  schedulerTimer = setTimeout(async () => {
    schedulerTimer = null;
    // A timer that already fired can't be cleared, so re-check on entry.
    // 【訳】すでに発火したタイマーはクリアできないので、入口で改めて停止状態を確認する。
    if (stopped) return;
    await runUpdateCheck(options);
  }, delayMs);
  schedulerTimer.unref?.();
}

/**
 * Stop the auto-update scheduler.
 *
 * 日本語
 * 自動更新スケジューラーを停止する。
 * 【補足】予約中のタイマーを取り消し、stopped を立てて実行中のループも次のバッチ前に止める。
 * hasScheduled を戻すので、停止後に再度 startAutoUpdateScheduler を呼べば再予約できる。
 */
export function stopAutoUpdateScheduler(): void {
  stopped = true;
  hasScheduled = false;
  if (schedulerTimer) {
    clearTimeout(schedulerTimer);
    schedulerTimer = null;
  }
  runLogger.log('[Plugin AutoUpdate] Stopped.');
}

// ---------------------------------------------------------------------------
// Core update logic
// 更新処理の中核ロジック
// ---------------------------------------------------------------------------

// 【補足】更新候補: プラグイン ID と、更新対象のインストールエントリ（スコープ単位）。
export interface PluginUpdateCandidate {
  pluginId: string;
  entry: PluginInstallationEntry;
}

// 【補足】既定の更新候補収集。次の条件をすべて満たすインストールが候補になる:
//   - マーケットプレイス由来（'local' や素の名前ではない）
//   - マーケットプレイスがブロックされていない
//   - 今回の確認で再取得（refresh）に成功したマーケットプレイスに属する
//   - managed（組織管理）スコープではない
// インストール状態は書き込み判断に使うためキャッシュを通さず loadInstalledPluginsFresh() で読む。
export function collectUpdateCandidates(
  options: AutoUpdateOptions,
  refreshedMarketplaces: ReadonlySet<string>,
): PluginUpdateCandidate[] {
  const state = loadInstalledPluginsFresh();
  if (!state) return [];

  const blockedSet = new Set(
    getEffectiveBlockedMarketplaces(options.blockedMarketplaces),
  );

  const candidates: PluginUpdateCandidate[] = [];
  for (const [pluginId, entries] of Object.entries(state.plugins)) {
    const { marketplace } = parsePluginIdentifier(pluginId);

    if (!marketplace || marketplace === 'local') continue;
    if (blockedSet.has(marketplace.toLowerCase())) continue;
    if (!refreshedMarketplaces.has(marketplace)) continue;

    // Managed installs are never updated from a marketplace: that would
    // overwrite entries the organization controls. `uninstallPluginOp` rejects
    // managed scope for the same reason.
    // 【訳】managed（組織管理）のインストールはマーケットプレイスから決して更新しない: 組織が管理するエントリを
    // 上書きしてしまうため。`uninstallPluginOp` が managed スコープを拒否するのも同じ理由。
    for (const entry of entries) {
      if (entry.scope !== 'managed') {
        candidates.push({ pluginId, entry });
      }
    }
  }

  return candidates;
}

// 【補足】エンタープライズ用マーケットプレイス（名前が所定の接頭辞で始まる）かどうか。これらは自動更新の対象外。
function isEnterpriseMarketplace(name: string): boolean {
  const normalized = name.toLowerCase();
  return ENTERPRISE_MARKETPLACE_PREFIXES.some((prefix) =>
    normalized.startsWith(prefix),
  );
}

// 【補足】自動更新対象のマーケットプレイス（autoUpdate が false でない・ブロックされていない・エンタープライズでない）を
// MAX_CONCURRENT_MARKETPLACE_REFRESHES 件ずつのバッチで並列に再取得し、成功した名前の集合を返す。
// 失敗したマーケットプレイスは警告を出すだけで、そのプラグインは今回の更新候補から外れる。
async function refreshAutoUpdateMarketplaces(
  options: AutoUpdateOptions,
): Promise<Set<string>> {
  const config = loadKnownMarketplacesConfig();
  const blockedSet = new Set(
    getEffectiveBlockedMarketplaces(options.blockedMarketplaces),
  );
  const names = Object.entries(config)
    .filter(
      ([name, entry]) =>
        entry.autoUpdate !== false &&
        !blockedSet.has(name.toLowerCase()) &&
        !isEnterpriseMarketplace(name),
    )
    .map(([name]) => name);

  const refreshed = new Set<string>();
  for (
    let i = 0;
    i < names.length;
    i += MAX_CONCURRENT_MARKETPLACE_REFRESHES
  ) {
    const batch = names.slice(i, i + MAX_CONCURRENT_MARKETPLACE_REFRESHES);
    const results = await Promise.allSettled(
      batch.map((name) => refreshMarketplace(name)),
    );
    for (let j = 0; j < results.length; j++) {
      const result = results[j];
      const name = batch[j];
      if (result.status === 'fulfilled') {
        refreshed.add(name);
      } else {
        runLogger.warn(
          `[Plugin AutoUpdate] Failed to refresh marketplace "${name}": ${getErrorMessage(result.reason)}`,
        );
      }
    }
  }

  return refreshed;
}

// 【補足】1 回分の更新確認の本体（setTimeout のコールバックから呼ばれる）。
// manager が渡されていればその実装を、無ければこのファイルの既定実装を使う（依存性の注入 / DI 的な切り替え）。
// 例外は外に投げず警告ログにとどめる。
async function runUpdateCheck(
  options: AutoUpdateOptions,
): Promise<PluginUpdateInfo[]> {
  if (isRunning) {
    runLogger.log('[Plugin AutoUpdate] Check already in progress, skipping.');
    return [];
  }

  isRunning = true;
  const results: PluginUpdateInfo[] = [];

  try {
    runLogger.log('[Plugin AutoUpdate] Checking for updates...');

    const refreshedMarketplaces = await refreshAutoUpdateMarketplaces(options);
    const updateCandidates = options.manager
      ? options.manager.collectAutoUpdateCandidates(
          options,
          refreshedMarketplaces,
        )
      : collectUpdateCandidates(options, refreshedMarketplaces);

    if (updateCandidates.length === 0) {
      runLogger.log('[Plugin AutoUpdate] No updatable plugins found.');
      return results;
    }

    runLogger.log(
      `[Plugin AutoUpdate] Checking ${updateCandidates.length} plugin installation(s)...`,
    );

    for (let i = 0; i < updateCandidates.length; i += MAX_CONCURRENT_UPDATES) {
      // Shutdown mid-run: stop installing rather than racing process exit.
      // 【訳】実行途中でのシャットダウン: プロセス終了と競合しないよう、インストールを中止する。
      if (stopped) break;

      const batch = updateCandidates.slice(i, i + MAX_CONCURRENT_UPDATES);
      const batchResults = await Promise.allSettled(
        batch.map((candidate) =>
          options.manager
            ? options.manager.checkAndUpdatePlugin(candidate)
            : checkAndUpdatePlugin(candidate.pluginId, candidate.entry),
        ),
      );

      for (const result of batchResults) {
        if (result.status === 'fulfilled' && result.value) {
          results.push(result.value);
        }
      }
    }

    const updated = results.filter((r) => r.updated);
    if (updated.length > 0) {
      runLogger.log(
        `[Plugin AutoUpdate] Updated ${updated.length} plugin installation(s): ${updated.map((r) => `${r.pluginId} (${r.scope})`).join(', ')}`,
      );
    } else {
      runLogger.log('[Plugin AutoUpdate] All plugins up to date.');
    }

    options.onUpdateResult?.(results);
  } catch (e) {
    runLogger.warn(`[Plugin AutoUpdate] Check failed: ${getErrorMessage(e)}`);
  } finally {
    isRunning = false;
  }

  return results;
}

// 【補足】1 つのインストールについて更新を確認し、必要なら更新する既定実装。
//   1. getPluginById でマーケットプレイスのカタログから最新エントリを取得（無ければ null = 対象外）
//   2. 記録に現在バージョンが無ければ、インストール先の plugin.json を読んで補う
//   3. 現在と最新のバージョンが両方分かっていて同じなら「更新なし」
//   4. それ以外（不明を含む）は updatePluginOp で更新を試みる
// 引数 `update` はテストで差し替えるための注入ポイント（既定は本物の updatePluginOp）。
export async function checkAndUpdatePlugin(
  pluginId: string,
  entry: PluginInstallationEntry,
  update: typeof updatePluginOp = updatePluginOp,
): Promise<PluginUpdateInfo | null> {
  try {
    const lookup = await getPluginById(pluginId);
    if (!lookup) return null;

    let currentVersion = entry.version;
    if (!currentVersion && entry.installPath) {
      try {
        const loadResult = await loadPluginFromDirectory(
          entry.installPath,
          'check',
          'check',
        );
        if (loadResult.ok) {
          currentVersion = loadResult.plugin.manifest.version;
        }
      } catch {
        // Can't read current, try updating anyway
        // 【訳】現在のバージョンを読めない場合でも、とにかく更新を試みる。
      }
    }

    // Compare versions — if we can't determine, attempt update
    // 【訳】バージョンを比較する — 判断できなければ更新を試みる。
    const latestVersion = lookup.entry.version;
    if (currentVersion && latestVersion && currentVersion === latestVersion) {
      return {
        pluginId,
        scope: entry.scope,
        projectPath: entry.projectPath,
        currentVersion,
        availableVersion: latestVersion,
        updated: false,
      };
    }

    // Attempt update
    // 【訳】更新を試みる。
    const updateResult = await update(
      pluginId,
      entry.scope as 'user' | 'project' | 'local',
      {
        projectPath: entry.projectPath,
      },
    );

    if (updateResult.ok) {
      return {
        pluginId,
        scope: entry.scope,
        projectPath: entry.projectPath,
        currentVersion,
        availableVersion: updateResult.version ?? latestVersion,
        updated: true,
      };
    } else {
      return {
        pluginId,
        scope: entry.scope,
        projectPath: entry.projectPath,
        currentVersion,
        updated: false,
        error: `Update failed`,
      };
    }
  } catch (e) {
    return {
      pluginId,
      scope: entry.scope,
      projectPath: entry.projectPath,
      currentVersion: entry.version,
      updated: false,
      error: getErrorMessage(e),
    };
  }
}
