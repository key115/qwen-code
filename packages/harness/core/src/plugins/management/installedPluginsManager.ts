/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「どのプラグインがどのスコープにインストール済みか」を記録する
// installed_plugins_v2.json の読み書きを一手に担うモジュール（CLI が所有するファイル）。
// 主な機能:
//   - loadInstalledPluginsFromDisk: キャッシュ付き読み込み（読み取り専用の問い合わせ用）
//   - loadInstalledPluginsFresh: キャッシュを通さない読み込み（書き込み前には必ずこちら）
//   - add/removePluginInstallation 等: 読む → 変更 → アトミック書き込み
// 背景: 旧来は installed_plugins.json を兄弟製品の IDE と共有していたが、形式が衝突するため CLI 専用の
// V2 ファイルに分離した（「2 ファイルプロトコル」）。旧ファイルの配列形式エントリは初回に 1 度だけ移行する。
// 複数の CLI プロセスや IDE が同じファイルを同時に書き換え得るため、キャッシュの鮮度管理（ディスク指紋）と
// 「書き込み前は必ずディスクから読み直す」ことが重要な設計ポイント。
// 主な呼び出し元: management/pluginOperations.ts（install/uninstall/update）、marketplaceManager.ts、
// legacyPluginIdentityMigration.ts など。

import { readFileSync, mkdirSync, statSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import { threadId } from 'node:worker_threads';

import { InstalledPluginsFileSchemaV2, type PluginScope } from '../schemas.js';
import {
  getInstalledPluginsPath,
  getInstalledPluginsV2Path,
} from '../pluginDirectories.js';
import { writeFileSyncAtomic } from '../../utils/fileWriteUtils.js';
import { runLogger } from '../../utils/runLogger.js';
import {
  logPluginStateReadFailure,
  pluginStateWriteDiagnostics,
} from './pluginStateDiagnostics.js';

// ---------------------------------------------------------------------------
// In-memory cache
// ---------------------------------------------------------------------------
// メモリ内キャッシュ

// 【補足】最後に読み込んだ（または書き込んだ）状態のスナップショット。null はキャッシュなし。
let cachedState: InstalledPluginsState | null = null;

/**
 * 缓存建立时刻的两文件磁盘指纹（mtime+size，缺失记 absent）。
 *
 * daemon 是跨安装事件常驻的进程，而 installed_plugins_v2.json 的写者可以在
 * 别的进程里（app main 的插件事务、sibling IDE）——它们没有通道调用
 * invalidateInstalledPluginsCache()。缺少跨进程失效协议时，模块级缓存会在
 * 进程启动后冻结：新会话重跑整条 plugins_load 流程，最后一跳却命中冻结快照。
 * 因此读侧在返回缓存前自校验指纹：变了就重读，把「外部写盘」纳入失效通道。
 *
 * 日本語
 * キャッシュを作った時点の 2 ファイル分のディスク指紋（mtime+size。ファイルが無ければ absent と記録）。
 *
 * daemon（デーモン）はインストールイベントをまたいで常駐するプロセスだが、installed_plugins_v2.json の
 * 書き手は別プロセス（app main のプラグイン処理、兄弟製品の IDE）にもいる — それらには
 * invalidateInstalledPluginsCache() を呼ぶ経路が無い。プロセス間でキャッシュを無効化する仕組みが無いと、
 * モジュールレベルのキャッシュはプロセス起動後に凍結されてしまう: 新しいセッションが plugins_load の流れを
 * 最初からやり直しても、最後の一段で凍結されたスナップショットに当たってしまう。
 * そのため読み取り側はキャッシュを返す前に指紋を自己検証し、変わっていれば読み直す。こうして
 * 「外部からのディスク書き込み」を無効化の経路に組み込んでいる。
 * 【補足】元のコメントは中国語。指紋の例: "1733200000000.5:1234|absent"（V2 ファイルの mtime:size | 旧ファイルなし）。
 */
let cachedFingerprint: string | null = null;

/**
 * 两文件协议的磁盘指纹。任一文件 stat 出现 ENOENT 以外的错误时返回 null：
 * 无法判断新鲜度就信任现有缓存（与读路径对瞬态 IO 错误的降级同向），
 * 不让一次 stat 抖动把满缓存打成空状态。
 *
 * 日本語
 * 2 ファイルプロトコルのディスク指紋。どちらかのファイルの stat で ENOENT 以外のエラーが出たら null を返す:
 * 鮮度が判断できない時は既存のキャッシュを信頼する（読み取り経路が一時的な IO エラーに対して劣化動作するのと同じ方針）。
 * stat が 1 回揺らいだだけで、中身の入ったキャッシュを空の状態にしてしまわないため。
 */
function diskFingerprint(): string | null {
  const segments: string[] = [];
  for (const filePath of [
    getInstalledPluginsV2Path(),
    getInstalledPluginsPath(),
  ]) {
    try {
      const stats = statSync(filePath);
      segments.push(`${stats.mtimeMs}:${stats.size}`);
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        segments.push('absent');
        continue;
      }
      return null;
    }
  }
  return segments.join('|');
}

/**
 * Invalidate the in-memory cache.
 * Call after external writes to installed_plugins.json (e.g., reconciler).
 *
 * 日本語
 * メモリ内キャッシュを無効化する。
 * installed_plugins.json への外部からの書き込み（例: reconciler）の後に呼ぶこと。
 */
export function invalidateInstalledPluginsCache(): void {
  cachedState = null;
  cachedFingerprint = null;
}

/**
 * V2 installation entry for a single scope of a plugin.
 *
 * NOTE: `installed_plugins_v2.json` is shared with the sibling IDE, which may
 * write extra fields the CLI does not model (e.g. `source`). Those unknown
 * fields are intentionally NOT typed here, but are preserved at runtime by the
 * `.passthrough()` on `PluginInstallationEntrySchema` so a whole-state rewrite
 * in `saveInstalledPluginsToDisk` doesn't silently drop them.
 *
 * 日本語
 * プラグインの 1 つのスコープ分の V2 インストールエントリ。
 *
 * 注意: `installed_plugins_v2.json` は兄弟製品の IDE と共有されており、IDE は CLI が型として扱わない
 * 追加フィールド（例: `source`）を書くことがある。そうした未知のフィールドは意図的にここでは型定義しないが、
 * `PluginInstallationEntrySchema` の `.passthrough()` によって実行時には保持されるので、
 * `saveInstalledPluginsToDisk` で状態全体を書き直しても黙って消えることはない。
 * 【補足】フィールドの意味: scope = インストール先スコープ（user/project/local/managed 等）、installPath = 展開先ディレクトリ、
 * version / gitCommitSha = インストールしたバージョン、installedAt / lastUpdated = ISO 日時文字列。
 */
export interface PluginInstallationEntry {
  scope: PluginScope;
  installPath: string;
  version?: string;
  installedAt?: string;
  lastUpdated?: string;
  gitCommitSha?: string;
  /** Required for project/local scopes （project / local スコープでは必須） */
  projectPath?: string;
  // ── Enterprise-managed (scope='managed') metadata ── （エンタープライズ管理（scope='managed'）用のメタデータ）
  /** Organization ID this enterprise plugin belongs to. （このエンタープライズプラグインが属する組織 ID。） */
  orgId?: string;
  /** Display name from the installed manifest or enterprise administrator. （インストール済みマニフェスト、またはエンタープライズ管理者が付けた表示名。） */
  displayName?: string;
  /** Missing → visible. （未指定 → 表示する。） */
  userVisible?: boolean;
  /** Missing → toggleable. （未指定 → ユーザーが有効/無効を切り替え可能。） */
  userCanDisable?: boolean;
  /** Package hash as `"sha256:..."`. （パッケージのハッシュ。`"sha256:..."` 形式。） */
  fileHash?: string;
  /** Downloaded zip size in bytes (informational). （ダウンロードした zip のサイズ（バイト、情報表示用）。） */
  fileSize?: number;
}

/**
 * Full installed plugins state (V2 format).
 *
 * 日本語
 * インストール済みプラグインの状態全体（V2 形式）。
 * 【補足】plugins のキーはプラグイン ID（"name@marketplace"）、値はスコープごとのインストールエントリ配列。
 */
export interface InstalledPluginsState {
  version: 2;
  plugins: Record<string, PluginInstallationEntry[]>;
}

/**
 * Load CLI-owned installed plugins state from disk.
 *
 * Two-file protocol (see `pluginDirectories.getInstalledPluginsV2Path` for
 * the why):
 *
 *  1. **V2 file exists** (`installed_plugins_v2.json`) → parse and return.
 *  2. **V2 missing** → read the legacy shared `installed_plugins.json` ONCE
 *     and migrate **only the array-valued entries** out into V2. Object
 *     entries (written by sibling IDE in V1 shape) are left strictly
 *     untouched in the legacy file. After migration the legacy file is
 *     never written to again.
 *  3. Either file invalid or absent → empty state.
 *
 * Returns empty state on any error so the caller never has to special-case.
 *
 * 日本語
 * CLI が所有するインストール済みプラグインの状態をディスクから読み込む。
 *
 * 2 ファイルプロトコル（理由は `pluginDirectories.getInstalledPluginsV2Path` を参照）:
 *
 *  1. **V2 ファイルがある**（`installed_plugins_v2.json`）→ 解析して返す。
 *  2. **V2 が無い** → 旧来の共有ファイル `installed_plugins.json` を 1 度だけ読み、
 *     **配列形式のエントリだけ** を V2 へ移行する。オブジェクト形式のエントリ（兄弟製品の IDE が
 *     V1 形式で書いたもの）は旧ファイル内に一切手を付けずに残す。移行後、旧ファイルへは二度と書き込まない。
 *  3. どちらのファイルも不正または存在しない → 空の状態。
 *
 * どんなエラーでも空の状態を返すので、呼び出し側は特別扱いをしなくてよい。
 * 【補足】キャッシュがあればディスク指紋を比べ、変わっていなければキャッシュを返す。'loaded' の結果だけをキャッシュし、
 * 'reset'（壊れたファイル）はキャッシュしない（後で修復されたファイルを拾えるように）。
 * 書き込み処理の土台には使わないこと（loadInstalledPluginsFresh を使う）。
 */
export function loadInstalledPluginsFromDisk(): InstalledPluginsState {
  if (cachedState) {
    const fingerprint = diskFingerprint();
    if (fingerprint === null || fingerprint === cachedFingerprint) {
      return cachedState;
    }
    // 磁盘被本进程之外的写者改过：快照作废，走下面的重读。 （訳: ディスクがこのプロセス以外の書き手によって変更された — スナップショットを破棄し、下の再読み込みへ進む。）
    cachedState = null;
    cachedFingerprint = null;
  }

  const read = readStateFromDisk();
  if (read.status === 'loaded') {
    cachedState = read.state;
    cachedFingerprint = diskFingerprint();
    return read.state;
  }
  return read.status === 'reset' ? read.state : emptyState();
}

/**
 * Read state straight from disk, bypassing the cached snapshot.
 *
 * Every **write** path must use this. `installed_plugins_v2.json` is shared
 * across concurrently running CLI processes (and the sibling IDE), so a write
 * built on top of `cachedState` can resurrect entries another process already
 * removed: the stale snapshot gets written back wholesale.
 *
 * Returns `null` when the file is present but unreadable. Callers must abandon
 * the write in that case — persisting an empty state would erase every install
 * record over a transient IO error.
 *
 * Note this only bypasses the cache on the way *in*;
 * `saveInstalledPluginsToDisk` still refreshes `cachedState` afterwards.
 *
 * 日本語
 * キャッシュ済みスナップショットを経由せず、ディスクから直接状態を読む。
 *
 * **書き込み** の経路はすべてこれを使うこと。`installed_plugins_v2.json` は同時に動く複数の CLI プロセス
 * （と兄弟製品の IDE）で共有されているので、`cachedState` を土台に書き込むと、別プロセスがすでに
 * 削除したエントリを復活させてしまう: 古いスナップショットが丸ごと書き戻されるため。
 *
 * ファイルは存在するが読めない場合は `null` を返す。その場合、呼び出し側は書き込みを中止しなければならない
 * — 空の状態を保存すると、一時的な IO エラーのせいで全インストール記録が消えてしまう。
 *
 * なお、キャッシュを迂回するのは読み込み時だけ。`saveInstalledPluginsToDisk` は書き込み後に
 * 引き続き `cachedState` を更新する。
 */
export function loadInstalledPluginsFresh(): InstalledPluginsState | null {
  const read = readStateFromDisk();
  return read.status === 'unreadable' ? null : read.state;
}

/**
 * `loaded`   — parsed cleanly; safe to cache and to build a write on.
 * `reset`    — file holds nothing recoverable, so overwriting loses nothing,
 *              but don't cache it: a repaired file should be picked up later.
 * `unreadable` — the bytes may be fine and simply couldn't be read right now.
 *
 * 日本語
 * `loaded`   — 正常に解析できた。キャッシュしてよく、書き込みの土台にしてもよい。
 * `reset`    — ファイルに復元できる内容が無い。上書きしても失うものは無いが、キャッシュはしない:
 *              修復されたファイルを後で拾えるようにするため。
 * `unreadable` — 中身は正常かもしれないが、今は読めなかっただけ（書き込みを中止すべき）。
 * 【補足】`status` の値で型が絞り込まれる「判別可能なユニオン型（discriminated union）」。
 * `read.status === 'loaded'` と判定した後は `read.state` に安全にアクセスできる（Java の sealed interface + パターンマッチに近い）。
 */
type DiskRead =
  | { status: 'loaded'; state: InstalledPluginsState }
  | { status: 'reset'; state: InstalledPluginsState }
  | { status: 'unreadable' };

// 【補足】V2 ファイルを読み、結果を DiskRead の 3 状態に分類する。V2 が無ければ旧ファイルからの移行を試みる。
function readStateFromDisk(): DiskRead {
  const v2Path = getInstalledPluginsV2Path();

  let raw: string | undefined;
  // Single try/catch with ENOENT recovery — no separate `existsSync` (the
  // TOCTOU window between stat and read is the same code path either way).
  // 【訳】ENOENT から回復する try/catch を 1 つだけ使う — 別途 `existsSync` は使わない
  // （stat と read の間の TOCTOU（チェックと使用の時間差）の隙はどちらにしても同じコード経路になるため）。
  try {
    raw = readFileSync(v2Path, 'utf-8');
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      logPluginStateReadFailure(v2Path, undefined, code ?? 'UNKNOWN');
      runLogger.warn(
        `[InstalledPlugins] Failed to load V2: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { status: 'unreadable' };
    }
    // ENOENT → fall through to one-time legacy migration. （ENOENT → 1 回限りの旧ファイルからの移行処理へ進む。）
  }

  if (raw !== undefined) {
    // Parse failures are classified separately from read failures: content we
    // can't parse holds nothing worth preserving, so writes may heal the file.
    // 【訳】解析失敗は読み込み失敗とは別に分類する: 解析できない内容には保持する価値が無いので、
    // 書き込みでファイルを修復してよい。
    let json: unknown;
    try {
      json = JSON.parse(raw) as unknown;
    } catch (error: unknown) {
      logPluginStateReadFailure(v2Path, raw, 'JSON_INVALID');
      runLogger.warn(
        `[InstalledPlugins] V2 file is not valid JSON, starting fresh: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { status: 'reset', state: emptyState() };
    }

    const v2Result = InstalledPluginsFileSchemaV2.safeParse(json);
    if (v2Result.success) {
      return {
        status: 'loaded',
        state: v2Result.data as InstalledPluginsState,
      };
    }
    // Whole-file parse failed. A single invalid key or entry must NOT wipe
    // every install record ("starting fresh") — salvage the valid ones and
    // only skip the offending keys. See salvageV2State for details.
    // 【訳】ファイル全体の解析に失敗した。不正なキーやエントリが 1 つあるだけで全インストール記録を消してはならない
    // （"starting fresh"）— 有効なものを救出し、問題のあるキーだけ飛ばす。詳細は salvageV2State を参照。
    logPluginStateReadFailure(v2Path, raw, 'V2_INVALID');
    const salvaged = salvageV2State(json, v2Path);
    if (salvaged) {
      return { status: 'loaded', state: salvaged };
    }
    runLogger.warn(
      `[InstalledPlugins] V2 file present but unparseable, starting fresh: ${v2Path}`,
    );
    return { status: 'reset', state: emptyState() };
  }

  // ── one-time migration from the legacy shared file ──
  // 【訳】── 旧来の共有ファイルからの 1 回限りの移行 ──
  const migrated = migrateLegacyArrayEntriesToV2();
  if (migrated !== null) {
    saveInstalledPluginsToDisk(migrated, 'legacy-migration');
    return { status: 'loaded', state: migrated };
  }

  // No V2, nothing to migrate from legacy. Cache empty state so the next
  // call (and there are many — every plugin install/list/sync query goes
  // through here) doesn't re-issue ENOENT syscalls for both files. CLI only
  // ever writes V2 in this process, so the legacy file can't grow new
  // array-shaped entries we'd want to migrate later.
  // 【訳】V2 が無く、旧ファイルから移行するものも無い。空の状態をキャッシュし、次の呼び出し
  // （呼び出しは多い — プラグインのインストール/一覧/同期の問い合わせはすべてここを通る）で
  // 両ファイルへの ENOENT システムコールを再発行しないようにする。このプロセスで CLI が書くのは V2 だけなので、
  // 旧ファイルに後から移行したくなるような配列形式のエントリが新たに増えることはない。
  return { status: 'loaded', state: emptyState() };
}

/**
 * Read the legacy `installed_plugins.json` once and pick out **only** the
 * entries whose value is an array — those are CLI-style V2 records left
 * behind by an earlier session before the V2 file split. Object-valued
 * entries (IDE / V1 shape) are intentionally skipped and remain in the
 * legacy file. Returns `null` if there is nothing to migrate.
 *
 * **Critical**: do NOT guess record ownership by pluginId / marketplace /
 * version field — IDE and CLI may share those — only by the runtime shape.
 *
 * 日本語
 * 旧来の `installed_plugins.json` を 1 度だけ読み、値が配列のエントリ **だけ** を取り出す — それらは
 * V2 ファイル分離以前のセッションが残した CLI 形式の V2 レコードである。オブジェクト値のエントリ
 * （IDE / V1 形式）は意図的にスキップし、旧ファイルに残す。移行するものが無ければ `null` を返す。
 *
 * **重要**: レコードの所有者を pluginId / marketplace / version フィールドで推測してはならない
 * — IDE と CLI でそれらが共通の場合がある — 実行時の形（配列かオブジェクトか）だけで判断する。
 */
function migrateLegacyArrayEntriesToV2(): InstalledPluginsState | null {
  const legacyPath = getInstalledPluginsPath();
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(legacyPath, 'utf-8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    runLogger.warn(
      `[InstalledPlugins] Legacy file unreadable, skipping migration: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }

  const root = json as { plugins?: Record<string, unknown> } | null;
  const legacyPlugins = root?.plugins;
  if (!legacyPlugins || typeof legacyPlugins !== 'object') return null;

  const state = emptyState();
  let migratedCount = 0;
  for (const [pluginId, value] of Object.entries(legacyPlugins)) {
    if (Array.isArray(value)) {
      // V2-shaped record left in the shared file by an older CLI build.
      // Re-parse defensively via the schema; drop entries the schema rejects.
      // 【訳】古い CLI ビルドが共有ファイルに残した V2 形式のレコード。
      // 念のためスキーマで再検証し、スキーマに通らないエントリは捨てる。
      const parsed = InstalledPluginsFileSchemaV2.safeParse({
        version: 2,
        plugins: { [pluginId]: value },
      });
      if (parsed.success) {
        state.plugins[pluginId] = parsed.data.plugins[pluginId] as
          | PluginInstallationEntry[];
        migratedCount++;
      } else {
        runLogger.warn(
          `[InstalledPlugins] Legacy array entry for "${pluginId}" failed V2 schema; skipping`,
        );
      }
    } else if (value && typeof value === 'object') {
      // IDE / V1 plain-object record — leave for IDE.
    // 【訳】IDE / V1 のプレーンオブジェクト形式のレコード — IDE のために残しておく（何もしない）。
    } else {
      runLogger.warn(
        `[InstalledPlugins] Legacy entry for "${pluginId}" has unexpected shape (${typeof value}); skipping`,
      );
    }
  }

  if (migratedCount === 0) return null;
  runLogger.debug(
    `[InstalledPlugins] Migrated ${migratedCount} array-shaped entries from legacy file to V2`,
  );
  return state;
}

/**
 * Best-effort recovery when the whole-file V2 schema parse fails.
 *
 * A malformed or forward-written plugin id / entry must not make one bad key
 * erase the entire installed state. Rejecting the whole file caused startup
 * reconciliation to treat every enabled plugin as missing and reinstall it.
 *
 * Strategy: if the root still looks like a V2 state (`version: 2` plus a
 * `plugins` object), re-validate each key individually through the schema
 * and keep the valid ones. Invalid keys are skipped (with a warning) but are
 * NOT deleted from disk here — they survive until the next legitimate
 * whole-state save.
 *
 * Returns `null` when the root shape is not V2-like or nothing is
 * salvageable, in which case the caller falls back to "starting fresh".
 *
 * 日本語
 * ファイル全体の V2 スキーマ解析が失敗した時の、ベストエフォートでの復旧処理。
 *
 * 不正な、あるいは新しいバージョンが書いた（forward-written）プラグイン ID / エントリが 1 つあるだけで、
 * インストール状態全体を消してはならない。以前はファイル全体を拒否していたため、起動時の reconcile が
 * 有効なプラグインすべてを「未インストール」と見なして再インストールしていた。
 *
 * 方針: ルートがまだ V2 状態らしく見える（`version: 2` と `plugins` オブジェクトがある）なら、各キーを
 * 個別にスキーマで再検証し、有効なものを残す。無効なキーは（警告付きで）スキップするが、ここでディスクからは
 * 削除しない — 次の正当な状態全体の保存までは残る。
 *
 * ルートの形が V2 らしくない、または救出できるものが無い場合は `null` を返し、呼び出し側は「最初から
 * やり直し（starting fresh）」にフォールバックする。
 */
function salvageV2State(
  json: unknown,
  filePath: string,
): InstalledPluginsState | null {
  const root = json as { version?: unknown; plugins?: unknown } | null;
  if (
    !root ||
    typeof root !== 'object' ||
    root.version !== 2 ||
    !root.plugins ||
    typeof root.plugins !== 'object' ||
    Array.isArray(root.plugins)
  ) {
    return null;
  }

  const state = emptyState();
  const skipped: string[] = [];
  for (const [pluginId, value] of Object.entries(
    root.plugins as Record<string, unknown>,
  )) {
    const parsed = InstalledPluginsFileSchemaV2.safeParse({
      version: 2,
      plugins: { [pluginId]: value },
    });
    if (parsed.success) {
      state.plugins[pluginId] = parsed.data.plugins[
        pluginId
      ] as PluginInstallationEntry[];
    } else {
      skipped.push(pluginId);
    }
  }

  if (Object.keys(state.plugins).length === 0) return null;
  if (skipped.length > 0) {
    runLogger.warn(
      `[InstalledPlugins] V2 file has ${skipped.length} invalid entr${skipped.length === 1 ? 'y' : 'ies'} (${skipped.join(', ')}); keeping the ${Object.keys(state.plugins).length} valid one(s): ${filePath}`,
    );
  }
  return state;
}

/**
 * Save installed plugins state to the CLI-owned V2 file.
 *
 * **Never writes to `installed_plugins.json`** — that file is owned by the
 * sibling IDE product (see `loadInstalledPluginsFromDisk` for the rationale).
 *
 * 日本語
 * インストール済みプラグインの状態を、CLI 所有の V2 ファイルに保存する。
 *
 * **`installed_plugins.json` には決して書き込まない** — そのファイルは兄弟製品の IDE が所有している
 * （理由は `loadInstalledPluginsFromDisk` を参照）。
 * 【補足】`reason` は診断ログ用の書き込み理由（'plugin-install' 等）。失敗しても例外は投げず警告ログのみ。
 * 書き込み成功後はキャッシュと指紋を更新する（自分の書き込みでキャッシュが無効扱いにならないように）。
 */
export function saveInstalledPluginsToDisk(
  state: InstalledPluginsState,
  reason = 'direct-save',
): void {
  const filePath = getInstalledPluginsV2Path();
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    // Atomic write (temp + rename) — the V2 file is the canonical CLI plugin
    // state. A crash mid-write would otherwise truncate it and trigger the
    // "V2 unparseable, starting fresh" branch in `loadInstalledPluginsFromDisk`,
    // silently wiping every install record.
    // 【訳】アトミック書き込み（一時ファイル + リネーム）— V2 ファイルは CLI のプラグイン状態の正本である。
    // そうしないと書き込み途中のクラッシュでファイルが切り詰められ、`loadInstalledPluginsFromDisk` の
    // 「V2 が解析不能なので最初からやり直す」分岐に入り、全インストール記録が黙って消えてしまう。
    writeFileSyncAtomic(filePath, JSON.stringify(state, null, 2), {
      encoding: 'utf8',
      onDiagnostic: pluginStateWriteDiagnostics(reason),
    });
    cachedState = state;
    cachedFingerprint = diskFingerprint();
  } catch (error) {
    runLogger.warn(
      `[InstalledPlugins] Failed to save: ${error instanceof Error ? error.message : String(error)}`,
      {
        reason,
        pid: process.pid,
        threadId,
        errorCode: (error as NodeJS.ErrnoException)?.code ?? 'UNKNOWN',
      },
    );
  }
}

/**
 * Add or update a plugin installation entry.
 *
 * If the plugin already has an entry at the same scope (and projectPath
 * for project/local scopes), it is replaced. Otherwise a new entry is added.
 *
 * 日本語
 * プラグインのインストールエントリを追加または更新する。
 *
 * そのプラグインに同じスコープ（project/local スコープでは projectPath も同じ）のエントリが既にあれば
 * 置き換える。無ければ新しいエントリを追加する。
 * 【補足】保存時の reason は、新規なら 'plugin-install'、バージョンかパスが変わったら 'plugin-update'、
 * それ以外は 'plugin-metadata'（managed スコープなら 'enterprise-' を前置）。
 *
 * @returns false when the state file could not be read, meaning nothing was
 * recorded. Callers reporting installation success must not swallow this.
 * （訳: 状態ファイルが読めず何も記録されなかった場合は false を返す。インストール成功を報告する呼び出し側は、これを無視してはならない。）
 */
export function addPluginInstallation(
  pluginId: string,
  entry: PluginInstallationEntry,
): boolean {
  const state = loadInstalledPluginsFresh();
  if (!state) return false;

  if (!state.plugins[pluginId]) {
    state.plugins[pluginId] = [];
  }

  const entries = state.plugins[pluginId];

  // Find existing entry for same scope+projectPath
  // 【訳】同じ scope + projectPath の既存エントリを探す。
  const existingIdx = entries.findIndex(
    (e) =>
      e.scope === entry.scope &&
      (entry.scope === 'project' || entry.scope === 'local'
        ? e.projectPath === entry.projectPath
        : true),
  );

  const previous = entries[existingIdx];
  const reason = !previous
    ? 'plugin-install'
    : previous.version !== entry.version ||
        previous.installPath !== entry.installPath
      ? 'plugin-update'
      : 'plugin-metadata';
  if (existingIdx >= 0) {
    entries[existingIdx] = entry;
  } else {
    entries.push(entry);
  }

  saveInstalledPluginsToDisk(
    state,
    entry.scope === 'managed' ? `enterprise-${reason}` : reason,
  );
  return true;
}

/**
 * Remove a plugin installation entry.
 *
 * 日本語
 * プラグインのインストールエントリを削除する。
 * 【補足】状態ファイルが読めない場合は何もせず false を返す。
 *
 * @returns true if the plugin has no more installations (fully uninstalled)
 * （訳: そのプラグインのインストールがもう残っていない（完全にアンインストールされた）場合に true を返す。）
 */
export function removePluginInstallation(
  pluginId: string,
  scope: PluginScope,
  projectPath?: string,
): boolean {
  const state = loadInstalledPluginsFresh();
  if (!state) return false;

  if (!state.plugins[pluginId]) return true;

  const entries = state.plugins[pluginId];
  const filtered = entries.filter(
    (e) =>
      !(
        e.scope === scope &&
        (scope === 'project' || scope === 'local'
          ? e.projectPath === projectPath
          : true)
      ),
  );

  if (filtered.length === 0) {
    delete state.plugins[pluginId];
  } else {
    state.plugins[pluginId] = filtered;
  }

  saveInstalledPluginsToDisk(
    state,
    scope === 'managed' ? 'enterprise-uninstall' : 'plugin-uninstall',
  );
  return filtered.length === 0;
}

/**
 * Remove every installed plugin whose id belongs to a marketplace.
 *
 * 日本語
 * 指定マーケットプレイスに属する ID（`...@marketplace`）のインストール済みプラグインをすべて削除する。
 * 【補足】isPluginExcluded が true を返すプラグインは削除対象から外す。マーケットプレイス削除時に
 * marketplaceManager.ts から呼ばれる。
 *
 * @returns removed plugin ids and install paths that should be marked orphaned,
 * or `null` when the state file could not be read. `null` must not be treated
 * as "this marketplace had no plugins": callers that go on to forget the
 * marketplace would leave records behind that nothing ever cleans up.
 * （訳: 削除したプラグイン ID と、孤立（orphaned）として印を付けるべきインストールパスを返す。
 * 状態ファイルが読めなかった場合は `null`。`null` を「このマーケットプレイスにはプラグインが無かった」と
 * 扱ってはならない: その後マーケットプレイスを忘れる（登録解除する）呼び出し側は、誰も掃除しない記録を残してしまうため。）
 */
export function removeAllPluginsForMarketplace(
  marketplace: string,
  isPluginExcluded: (pluginId: string) => boolean = () => false,
): {
  removedPluginIds: string[];
  orphanedPaths: string[];
} | null {
  const state = loadInstalledPluginsFresh();
  if (!state) return null;

  const suffix = `@${marketplace}`;
  const { pluginIds: removedPluginIds, orphanedPaths } =
    getInstalledPluginsForMarketplaceFromState(
      state,
      marketplace,
      isPluginExcluded,
    );

  for (const pluginId of Object.keys(state.plugins)) {
    if (!pluginId.endsWith(suffix)) continue;
    if (isPluginExcluded(pluginId)) continue;

    delete state.plugins[pluginId];
  }

  if (removedPluginIds.length > 0) {
    saveInstalledPluginsToDisk(state, 'marketplace-remove');
  }

  return { removedPluginIds, orphanedPaths };
}

// 【補足】指定マーケットプレイスに属するインストール済みプラグインの ID、インストールパス、インストール件数を返す
// （キャッシュ付き読み込みを使う読み取り専用版）。
export function getInstalledPluginsForMarketplace(
  marketplace: string,
  isPluginExcluded: (pluginId: string) => boolean = () => false,
): {
  pluginIds: string[];
  orphanedPaths: string[];
  installationCount: number;
} {
  return getInstalledPluginsForMarketplaceFromState(
    loadInstalledPluginsFromDisk(),
    marketplace,
    isPluginExcluded,
  );
}

// 【補足】上 2 つの関数の共通処理。ID の末尾が `@marketplace` のものを集める。
// 同じパスが複数スコープで共有されることがあるため、Set で重複を除いてから配列にする。
function getInstalledPluginsForMarketplaceFromState(
  state: InstalledPluginsState,
  marketplace: string,
  isPluginExcluded: (pluginId: string) => boolean,
): {
  pluginIds: string[];
  orphanedPaths: string[];
  installationCount: number;
} {
  const suffix = `@${marketplace}`;
  const pluginIds: string[] = [];
  const orphanedPaths = new Set<string>();
  let installationCount = 0;

  for (const [pluginId, entries] of Object.entries(state.plugins)) {
    if (!pluginId.endsWith(suffix)) continue;
    if (isPluginExcluded(pluginId)) continue;

    pluginIds.push(pluginId);
    installationCount += entries.length;
    for (const entry of entries) {
      if (entry.installPath) {
        orphanedPaths.add(entry.installPath);
      }
    }
  }

  return {
    pluginIds,
    orphanedPaths: [...orphanedPaths],
    installationCount,
  };
}

/**
 * Check if a plugin is installed at any scope.
 *
 * 日本語
 * プラグインがいずれかのスコープでインストールされているか確認する。
 */
export function isPluginInstalled(pluginId: string): boolean {
  const state = loadInstalledPluginsFromDisk();
  return !!state.plugins[pluginId] && state.plugins[pluginId].length > 0;
}

/**
 * Check if a plugin is installed with a scope applicable to the given cwd.
 *
 * Unlike {@link isPluginInstalled} which returns true for ANY record
 * regardless of scope/projectPath, this function only returns true when at
 * least one installation entry applies to the current working directory:
 *  - `user` / `managed` / `builtin` / `flag` entries always apply
 *  - `project` / `local` entries apply only when their `projectPath` matches
 *    (or is a parent of) `cwd`
 *
 * This is used by the Discover tab and `plugins list` available-rows builder
 * so that a plugin installed with `-s local` in project A is NOT hidden from
 * Discover in project B (it is only "installed" for project A, not B).
 *
 * 日本語
 * 指定した cwd（カレントディレクトリ）に当てはまるスコープでプラグインがインストールされているか確認する。
 *
 * スコープや projectPath に関係なく、記録が 1 つでもあれば true を返す {@link isPluginInstalled} と違い、
 * この関数は少なくとも 1 つのインストールエントリが現在の作業ディレクトリに当てはまる場合だけ true を返す:
 *  - `user` / `managed` / `builtin` / `flag` のエントリは常に当てはまる
 *  - `project` / `local` のエントリは、その `projectPath` が `cwd` と一致する（または親である）場合だけ当てはまる
 *
 * Discover タブと `plugins list` の「インストール可能」行の組み立てで使う。これにより、プロジェクト A で
 * `-s local` を指定してインストールしたプラグインが、プロジェクト B の Discover から隠れなくなる
 * （そのプラグインはプロジェクト A にだけ「インストール済み」で、B ではない）。
 */
export function isPluginInstalledForCwd(
  pluginId: string,
  cwd: string,
): boolean {
  const state = loadInstalledPluginsFromDisk();
  const entries = state.plugins[pluginId];
  if (!entries || entries.length === 0) return false;
  return entries.some((entry) => {
    if (entry.scope !== 'project' && entry.scope !== 'local') return true;
    return projectPathMatches(entry.projectPath, cwd);
  });
}

/**
 * Get all installation entries for a plugin.
 *
 * 日本語
 * プラグインのインストールエントリをすべて取得する（キャッシュ付き読み込み）。
 */
export function getPluginInstallations(
  pluginId: string,
): PluginInstallationEntry[] {
  const state = loadInstalledPluginsFromDisk();
  return state.plugins[pluginId] ?? [];
}

/**
 * Mutation entrypoints must gate on this: deciding whether to update or
 * uninstall from a cached snapshot can act on a plugin another process already
 * removed.
 *
 * 日本語
 * 変更系の入口（update / uninstall など）は必ずこれで判定すること: キャッシュ済みスナップショットから
 * 更新やアンインストールの可否を決めると、別プロセスがすでに削除したプラグインに対して操作してしまう恐れがある。
 */
export function getPluginInstallationsFresh(
  pluginId: string,
): PluginInstallationEntry[] {
  return loadInstalledPluginsFresh()?.plugins[pluginId] ?? [];
}

// ---------------------------------------------------------------------------
// Enterprise plugin helpers
// ---------------------------------------------------------------------------
// エンタープライズプラグイン用ヘルパー

/**
 * Whether a plugin entry should appear in user-facing plugin lists.
 *
 * Enterprise plugins with `userVisible === false` are silently active —
 * hooks/rules/MCP run, but they don't show up in the TUI plugin browser
 * or `plugins list`.
 *
 * 日本語
 * プラグインエントリをユーザー向けのプラグイン一覧に表示すべきかどうか。
 *
 * `userVisible === false` のエンタープライズプラグインは見えないまま有効になる —
 * フック/ルール/MCP は動くが、TUI のプラグインブラウザや `plugins list` には表示されない。
 */
export function isPluginUserVisibleInList(
  entry: PluginInstallationEntry,
): boolean {
  if (entry.scope !== 'managed') return true;
  return entry.userVisible !== false;
}

/**
 * Whether a managed plugin entry is "locked" — i.e. the user has no way to
 * toggle its disabled state.
 *
 * `userVisible=false` implies locked because there's no UI affordance to
 * re-enable it; `userCanDisable=false` is the explicit admin signal.
 * For non-managed entries this always returns false.
 *
 * Single source of truth for the rule applied by the loader (force enabled),
 * `setPluginEnabledOp` (reject disable), and the list renderers (show as
 * "enabled" regardless of settings).
 *
 * 日本語
 * managed（組織管理）プラグインのエントリが「ロック」されているか — つまりユーザーが無効化状態を
 * 切り替える手段が無いか。
 *
 * `userVisible=false` はロックを意味する（再度有効化する UI が無いため）。`userCanDisable=false` は
 * 管理者による明示的な指定。managed 以外のエントリでは常に false を返す。
 *
 * ローダー（強制的に有効化）、`setPluginEnabledOp`（無効化を拒否）、一覧表示（settings に関係なく
 * 「有効」と表示）の 3 か所で適用するルールの、唯一の情報源（single source of truth）。
 */
export function isManagedLocked(entry: PluginInstallationEntry): boolean {
  if (entry.scope !== 'managed') return false;
  return entry.userCanDisable === false || entry.userVisible === false;
}

/**
 * Bare names ("foo" in `foo@marketplace`) that are claimed by a managed entry
 * for the given `(orgId, enterpriseMarketplace)` namespace.
 *
 * Used by list renderers to hide user/project plugins that are shadowed by an
 * enterprise plugin of the same bare name (the user copy is inert because
 * `loadEnterprisePluginForCurrentOrg` always wins). Returns an empty set when
 * `orgId` is null so the caller can short-circuit the filter.
 *
 * 日本語
 * 指定の `(orgId, enterpriseMarketplace)` 名前空間で、managed エントリが確保している素の名前
 * （`foo@marketplace` の "foo"）の集合。
 *
 * 一覧表示で、同じ素の名前を持つエンタープライズプラグインに隠される（shadowed）user/project プラグインを
 * 非表示にするために使う（`loadEnterprisePluginForCurrentOrg` が常に優先されるので、ユーザー側のコピーは
 * 何もしない）。`orgId` が null なら空集合を返し、呼び出し側がフィルター処理を省略できるようにする。
 * 【補足】引数 `state = loadInstalledPluginsFromDisk()` はデフォルト引数。省略時は呼び出し時点で評価される。
 */
export function getManagedShadowedNames(
  orgId: string | null,
  enterpriseMarketplace: string | null,
  state = loadInstalledPluginsFromDisk(),
): Set<string> {
  const names = new Set<string>();
  if (!orgId || !enterpriseMarketplace) return names;
  const suffix = `@${enterpriseMarketplace}`;
  for (const [pluginId, entries] of Object.entries(state.plugins)) {
    if (!pluginId.endsWith(suffix)) continue;
    if (!entries.some((e) => e.scope === 'managed' && e.orgId === orgId))
      continue;
    names.add(pluginId.slice(0, pluginId.length - suffix.length));
  }
  return names;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------
// 内部ヘルパー

/**
 * Check whether an installation entry's projectPath applies to the given cwd.
 *
 * Mirrors the `projectPathApplies` logic in `pluginRuntimeState.ts`:
 * `undefined` projectPath → applies everywhere; otherwise the cwd must be
 * equal to or a subdirectory of the entry's projectPath.
 *
 * 日本語
 * インストールエントリの projectPath が、指定の cwd に当てはまるか確認する。
 *
 * `pluginRuntimeState.ts` の `projectPathApplies` のロジックと同じ: projectPath が `undefined` なら
 * どこでも当てはまる。それ以外は cwd がエントリの projectPath と同じか、そのサブディレクトリである必要がある。
 * 【補足】`startsWith(entryPath + sep)` とするのは、/a/b が /a/bc に誤って一致しないようにするため。
 */
function projectPathMatches(
  entryProjectPath: string | undefined,
  cwd: string,
): boolean {
  if (!entryProjectPath) return true;
  const entryPath = resolve(entryProjectPath);
  const currentPath = resolve(cwd);
  return (
    currentPath === entryPath ||
    currentPath.startsWith(`${entryPath}${sep}`)
  );
}

function emptyState(): InstalledPluginsState {
  return { version: 2, plugins: {} };
}

/** Refresh metadata without replacing concurrently updated installation records. （並行して更新されたインストール記録を置き換えずに、メタデータ（表示名）だけを更新する。） */
// 【補足】書き込み前なのでキャッシュを使わず loadInstalledPluginsFresh() で最新を読み、
// installPath が一致する非 managed エントリの displayName だけを変更する。変化が無ければ保存しない。
export function refreshPluginDisplayName(
  pluginId: string,
  installPath: string,
  displayName: string | undefined,
): void {
  const state = loadInstalledPluginsFresh();
  if (!state) return;
  let changed = false;
  for (const entry of state.plugins[pluginId] ?? []) {
    if (
      entry.scope === 'managed' ||
      entry.installPath !== installPath ||
      entry.displayName === displayName
    )
      continue;
    if (displayName === undefined) delete entry.displayName;
    else entry.displayName = displayName;
    changed = true;
  }
  if (changed) saveInstalledPluginsToDisk(state, 'display-name-refresh');
}
