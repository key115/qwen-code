/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { closeFileWatcher } from '@qwen-code/qwen-code-core/utils/file-watcher-cleanup.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { watch as watchFs, type FSWatcher } from 'chokidar';
import { createDebugLogger } from '@qwen-code/qwen-code-core';
import { type LoadedSettings, SettingScope } from './settings.js';
import { getFlattenedSchema } from './settingsUtils.js';

const debugLogger = createDebugLogger('SETTINGS_WATCHER');

/**
 * Collects the dot-path of every leaf whose value differs between two settings
 * snapshots. Plain objects are recursed into; arrays and primitives are compared
 * whole (via `JSON.stringify`), matching the granularity of schema array keys
 * such as `permissions.allow`. Added/removed keys surface as changed leaves too,
 * so this also covers file creation/deletion.
 *
 * 日本語
 * 二つの設定スナップショットを比較し、値が異なる末端のキーをドット区切りで集める。プレーンオブジェクトは再帰的にたどる。配列と基本型は全体を `JSON.stringify` で比較し、`permissions.allow` のような配列キーの単位に合わせる。追加や削除されたキーも変更として扱うため、ファイルの作成と削除も検出する。
 */
function collectChangedKeys(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  prefix = '',
): string[] {
  const changed: string[] = [];
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of keys) {
    const keyPath = prefix ? `${prefix}.${key}` : key;
    const beforeValue = before[key];
    const afterValue = after[key];
    if (isPlainObject(beforeValue) && isPlainObject(afterValue)) {
      changed.push(...collectChangedKeys(beforeValue, afterValue, keyPath));
    } else if (JSON.stringify(beforeValue) !== JSON.stringify(afterValue)) {
      changed.push(keyPath);
    }
  }
  return changed;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Resolves whether a changed dot-path maps to a restart-required setting, using
 * the longest schema key that is a prefix of (or equal to) the path. Free-form
 * object settings (e.g. `env`, `modelProviders`) are leaf schema keys, so a
 * change to `env.FOO` resolves to the `env` definition. Unknown keys default to
 * NOT restart-required, so a change we cannot classify is never silently
 * suppressed.
 *
 * 日本語
 * 変更されたドット区切りパスが再起動必須の設定に当たるか判断する。パスと一致するか、先頭に一致する最長のスキーマキーを使う。`env` や `modelProviders` のような任意のキーを持つオブジェクトはスキーマの末端なので、`env.FOO` の変更は `env` の定義に対応する。不明なキーは再起動不要として扱い、分類できない変更を黙って抑制しない。
 */
function isRestartRequiredKey(changedPath: string): boolean {
  const flattened = getFlattenedSchema();
  const parts = changedPath.split('.');
  for (let i = parts.length; i > 0; i--) {
    const candidate = parts.slice(0, i).join('.');
    const definition = flattened[candidate];
    if (definition) return definition.requiresRestart === true;
  }
  return false;
}

export interface SettingsChangeEvent {
  scope: SettingScope;
  path: string;
  changeType: 'modified' | 'created' | 'deleted';
}

export type SettingsChangeListener = (
  events: SettingsChangeEvent[],
) => void | Promise<void>;

/**
 * Watches user and workspace settings.json files for changes and emits
 * change events when the resolved settings content differs from the
 * in-memory state.
 *
 * Uses chokidar to monitor the `.qwen` directory (depth: 0) with strict
 * basename filtering. Self-writes from `LoadedSettings.setValue()` are
 * naturally suppressed via a before/after semantic diff — `setValue()`
 * mutates memory before writing disk, so `reloadScopeFromDisk()` produces
 * no diff.
 *
 * Restart-required settings are filtered out before notifying: if every
 * changed key is `requiresRestart` in the schema (credentials, `env`,
 * providers, MCP servers, …), no event is emitted, since such values are read
 * once at startup and cannot take effect without a restart.
 *
 * The watcher never creates `.qwen` itself. When the directory is missing at
 * startup it bootstrap-watches the parent (depth: 0, `.qwen`-only filter) and
 * promotes to watching `.qwen` once it appears — so a `settings.json` added
 * later in the session is still detected without recursing the project tree.
 *
 * 日本語
 * ユーザーおよびワークスペースの settings.json を監視し、解決後の設定がメモリ上の状態と異なる場合に変更イベントを送る。
 * chokidar で `.qwen` を深さ 0 で監視し、ファイルのベース名で厳密に絞る。`LoadedSettings.setValue()` はディスクに書く前にメモリを更新するため、書き込み前後の設定を比較しても `reloadScopeFromDisk()` に差分が出ず、自身による書き込みは通知されない。
 * 通知前に再起動必須の変更を除く。認証情報、`env`、プロバイダー、MCP サーバーなど、変更された全キーがスキーマで `requiresRestart` ならイベントを送らない。そのような値は起動時に一度だけ読み込み、再起動なしでは反映できない。
 * ウォッチャー自身は `.qwen` を作らない。起動時に存在しなければ親を深さ 0 で監視し、`.qwen` だけを検出する。現れたら `.qwen` 自体の監視に切り替える。プロジェクトツリーを再帰的に走査せず、セッション途中に追加した `settings.json` も検出できる。
 */
export class SettingsWatcher {
  private readonly settings: LoadedSettings;
  private readonly watchers: Map<SettingScope, FSWatcher> = new Map();
  /**
   * Per-scope watch stage. `bootstrap` watches the parent directory waiting
   * for the missing `.qwen` dir to appear; `target` watches `.qwen` itself.
   *
   * 日本語
   * スコープごとの監視段階。`bootstrap` はまだない `.qwen` が現れるまで親ディレクトリを監視し、`target` は `.qwen` 自体を監視する。
   */
  private readonly watchStage: Map<SettingScope, 'bootstrap' | 'target'> =
    new Map();
  /**
   * Per-scope generation token. Bumped on every promote/demote so that a
   * stale `'all'` callback from a watcher being torn down (chokidar `close()`
   * is async) becomes a no-op instead of stacking watchers.
   *
   * 日本語
   * スコープごとの世代トークン。監視対象を切り替えるたびに進める。chokidar の `close()` は非同期なので、終了中のウォッチャーから遅れて届く `'all'` コールバックを無効にし、監視が積み重ならないようにする。
   */
  private readonly watchGeneration: Map<SettingScope, number> = new Map();
  private readonly changeListeners: Set<SettingsChangeListener> = new Set();
  private refreshTimer: NodeJS.Timeout | null = null;
  private readonly pendingScopeChanges: Set<SettingScope> = new Set();
  private processing: boolean = false;
  private started: boolean = false;

  static readonly DEBOUNCE_MS = 300;
  static readonly LISTENER_TIMEOUT_MS = 30_000;

  constructor(settings: LoadedSettings) {
    this.settings = settings;
  }

  startWatching(): void {
    if (this.started) return;
    this.started = true;

    for (const { scope, settingsPath } of this.getScopePaths()) {
      if (!settingsPath) continue;
      const dir = path.dirname(settingsPath);

      // Watch `.qwen` directly when it already exists; otherwise bootstrap on
      // the parent and promote once `.qwen` appears. We never create the
      // directory ourselves — settings persistence (`saveSettings`) does that
      // when the user actually writes settings.
      //
      // 日本語
      // `.qwen` がすでにあれば直接監視し、なければ親の監視から始めて、
      // `.qwen` が現れたら切り替える。監視側はディレクトリを作らない。
      // ユーザーが実際に設定を書き込むときに、
      // 永続化を担当する `saveSettings` が作る。
      if (fs.existsSync(dir)) {
        this.watchTargetDir(scope, settingsPath);
      } else {
        this.watchParentForDir(scope, settingsPath);
      }
    }
  }

  /**
   * Watches the resolved `.qwen` directory for changes to `settings.json`.
   * If `.qwen` itself is removed, demotes back to a parent bootstrap watcher
   * so a later re-creation is still caught.
   *
   * 日本語
   * 解決した `.qwen` で `settings.json` の変更を監視する。`.qwen` 自体が削除されたら親の初期監視に戻し、その後の再作成も検出する。
   */
  private watchTargetDir(scope: SettingScope, settingsPath: string): void {
    const dir = path.dirname(settingsPath);
    const targetBasename = path.basename(settingsPath);
    const resolvedDir = path.resolve(dir);
    const resolvedSettingsPath = path.resolve(settingsPath);
    const gen = this.bumpGeneration(scope);

    try {
      const watcher = watchFs(dir, {
        ignoreInitial: true,
        depth: 0,
        ignored: (filePath: string, stats?: fs.Stats) => {
          if (stats && !stats.isFile() && !stats.isDirectory()) return true;
          const resolvedPath = path.resolve(filePath);
          return (
            resolvedPath !== resolvedDir &&
            resolvedPath !== resolvedSettingsPath
          );
        },
      })
        .on('all', (event: string, changedPath: string) => {
          if (this.watchGeneration.get(scope) !== gen) return;
          // The `.qwen` directory itself was removed — demote so we can catch
          // a later re-create instead of holding a stale watcher.
          //
          // 日本語
          // `.qwen` 自体が削除された。古いウォッチャーを保持せず、
          // 再作成を検出できるよう親の監視に戻す。
          if (event === 'unlinkDir' && changedPath === dir) {
            void this.demoteScope(scope, settingsPath);
            return;
          }
          if (path.basename(changedPath) !== targetBasename) return;
          this.scheduleRefresh(scope);
        })
        .on('error', (error: unknown) => {
          debugLogger.warn(`Settings watcher error for ${dir}:`, error);
        });

      this.watchers.set(scope, watcher);
      this.watchStage.set(scope, 'target');
    } catch (error) {
      debugLogger.warn(
        `Failed to start settings watcher for ${scope} (${dir}):`,
        error,
      );
    }
  }

  /**
   * Bootstrap watcher: monitors the parent directory (depth 0) with a strict
   * predicate that only allows the `.qwen` entry through, so unrelated
   * top-level churn is suppressed and the project tree is never recursed.
   * Promotes to a target watcher once `.qwen` appears.
   *
   * 日本語
   * 初期ウォッチャーは親ディレクトリを深さ 0 で監視し、`.qwen` 項目だけを通す厳密な判定を行う。無関係なトップレベルの変更は無視し、プロジェクトツリーも再帰的に探索しない。`.qwen` が現れたら直接監視に切り替える。
   */
  private watchParentForDir(scope: SettingScope, settingsPath: string): void {
    const dir = path.dirname(settingsPath);
    const parentDir = path.dirname(dir);
    const dirBasename = path.basename(dir);
    const gen = this.bumpGeneration(scope);

    try {
      const watcher = watchFs(parentDir, {
        ignoreInitial: true,
        depth: 0,
        ignored: (filePath: string) =>
          filePath !== parentDir && path.basename(filePath) !== dirBasename,
      })
        .on('all', (_event: string, changedPath: string) => {
          if (this.watchGeneration.get(scope) !== gen) return;
          if (path.basename(changedPath) !== dirBasename) return;
          void this.promoteScope(scope, settingsPath);
        })
        .on('error', (error: unknown) => {
          debugLogger.warn(
            `Settings bootstrap watcher error for ${parentDir}:`,
            error,
          );
        });

      this.watchers.set(scope, watcher);
      this.watchStage.set(scope, 'bootstrap');
    } catch (error) {
      debugLogger.warn(
        `Failed to start settings bootstrap watcher for ${scope} (${parentDir}):`,
        error,
      );
      return;
    }

    // Close the TOCTOU gap: `.qwen` may have been created between the
    // existence check and the watcher arming (bootstrap uses ignoreInitial).
    //
    // 日本語
    // TOCTOU の隙間を埋める。存在確認と監視開始の間に
    // `.qwen` が作られる場合がある。初期監視では ignoreInitial を使う。
    if (fs.existsSync(dir)) {
      void this.promoteScope(scope, settingsPath);
    }
  }

  /** Swaps a scope's bootstrap watcher for a target watcher on `.qwen`. （スコープの親監視を閉じ、`.qwen` を直接監視する。） */
  private async promoteScope(
    scope: SettingScope,
    settingsPath: string,
  ): Promise<void> {
    if (this.watchStage.get(scope) !== 'bootstrap') return;
    await this.replaceWatcher(scope);
    if (!this.started) return;
    this.watchTargetDir(scope, settingsPath);
    // Pick up a settings.json that already exists inside the new `.qwen`.
    //
    // 日本語
    // 新しい `.qwen` にすでに存在する settings.json を検出する。
    this.scheduleRefresh(scope);
  }

  /** Swaps a scope's target watcher back to a parent bootstrap watcher. （スコープの直接監視を閉じ、親ディレクトリの初期監視に戻す。） */
  private async demoteScope(
    scope: SettingScope,
    settingsPath: string,
  ): Promise<void> {
    if (this.watchStage.get(scope) !== 'target') return;
    await this.replaceWatcher(scope);
    if (!this.started) return;
    this.watchParentForDir(scope, settingsPath);
    // Surface the deletion (rawJson goes undefined) to listeners.
    //
    // 日本語
    // rawJson が undefined になった削除を、リスナーに通知する。
    this.scheduleRefresh(scope);
  }

  /**
   * Bumps the scope generation and closes its current watcher, clearing the
   * map entries before the caller opens the next watcher. Bumping first makes
   * any in-flight callback from the closing watcher a no-op.
   *
   * 日本語
   * スコープの世代を進め、現在のウォッチャーを閉じる。呼び出し元が次の監視を開く前に、マップの項目を消す。世代を先に進めるので、終了中のウォッチャーから届いたコールバックは何もしない。
   */
  private async replaceWatcher(scope: SettingScope): Promise<void> {
    this.bumpGeneration(scope);
    const watcher = this.watchers.get(scope);
    this.watchers.delete(scope);
    this.watchStage.delete(scope);
    if (watcher) {
      try {
        await closeFileWatcher(watcher);
      } catch (err) {
        debugLogger.warn('Settings watcher close error:', err);
      }
    }
  }

  private bumpGeneration(scope: SettingScope): number {
    const next = (this.watchGeneration.get(scope) ?? 0) + 1;
    this.watchGeneration.set(scope, next);
    return next;
  }

  stopWatching(): void {
    if (!this.started) return;
    this.started = false;
    for (const [, watcher] of this.watchers) {
      closeFileWatcher(watcher).catch((err) => {
        debugLogger.warn('Settings watcher close error:', err);
      });
    }
    this.watchers.clear();
    this.watchStage.clear();
    // Bump every scope so any in-flight promote/demote becomes a no-op.
    //
    // 日本語
    // 全スコープの世代を進め、処理中の監視切り替えを無効にする。
    for (const scope of this.watchGeneration.keys()) {
      this.bumpGeneration(scope);
    }
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    this.pendingScopeChanges.clear();
  }

  addChangeListener(listener: SettingsChangeListener): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  private getScopePaths(): Array<{
    scope: SettingScope;
    settingsPath: string;
  }> {
    const paths: Array<{
      scope: SettingScope;
      settingsPath: string;
    }> = [
      {
        scope: SettingScope.User,
        settingsPath: this.settings.user.path,
      },
    ];

    if (this.settings.workspaceSettingsActive) {
      paths.push({
        scope: SettingScope.Workspace,
        settingsPath: this.settings.workspace.path,
      });
    }

    return paths;
  }

  private scheduleRefresh(scope: SettingScope): void {
    this.pendingScopeChanges.add(scope);
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      void this.drainPendingChanges().catch((err) => {
        debugLogger.warn('Settings watcher refresh error:', err);
      });
    }, SettingsWatcher.DEBOUNCE_MS);
  }

  private async drainPendingChanges(): Promise<void> {
    if (this.processing) return;
    this.processing = true;
    try {
      while (this.pendingScopeChanges.size > 0) {
        const scopes = new Set(this.pendingScopeChanges);
        this.pendingScopeChanges.clear();
        await this.handleChange(scopes);
      }
    } finally {
      this.processing = false;
    }
  }

  private async handleChange(changedScopes: Set<SettingScope>): Promise<void> {
    const events: SettingsChangeEvent[] = [];

    for (const scope of changedScopes) {
      const file = this.settings.forScope(scope);

      // Snapshot the in-memory state before reload (already includes any
      // setValue() self-write, so self-writes diff to nothing below).
      //
      // 日本語
      // 再読み込み前にメモリ上の状態を記録する。自身の setValue() による
      // 書き込みはすでに含まれるので、後の比較では差分が出ない。
      const before = structuredClone(file.settings ?? {}) as Record<
        string,
        unknown
      >;
      const existedBefore = file.rawJson !== undefined;

      this.settings.reloadScopeFromDisk(scope);

      const after = (file.settings ?? {}) as Record<string, unknown>;
      const existsNow = file.rawJson !== undefined;

      // Which leaf keys actually changed. Empty => self-write, no-op, or a
      // parse failure that preserved the old state — nothing to notify.
      //
      // 日本語
      // 実際に変更された末端のキー。空なら、自身による書き込み、変更なし、
      // または解析に失敗して旧状態を保持した場合なので、通知は不要。
      const changedKeys = collectChangedKeys(before, after);
      if (changedKeys.length === 0) {
        continue;
      }

      // Suppress hot-reload when every changed key is restart-required (e.g.
      // credentials, `env`, providers, MCP servers). These are read once at
      // startup, so emitting an event would mislead listeners into "refreshing"
      // a value that cannot actually take effect without a restart. We reuse the
      // schema's `requiresRestart` flag as the single source of truth — notify
      // only when at least one changed key is genuinely hot-reloadable.
      //
      // 日本語
      // すべての変更に再起動が必要ならホットリロードを抑制する。
      // 認証情報、`env`、プロバイダー、MCP サーバーなどは起動時に一度だけ読む。
      // イベントを送ると、再起動まで反映できない値をリスナーが
      // 更新できるように見えてしまう。スキーマの `requiresRestart` を
      // 唯一の判定基準にし、少なくとも一つの変更キーが
      // 本当にホットリロード可能な場合だけ通知する。
      const hasHotReloadableChange = changedKeys.some(
        (key) => !isRestartRequiredKey(key),
      );
      if (!hasHotReloadableChange) {
        continue;
      }

      events.push({
        scope,
        path: file.path,
        changeType:
          !existedBefore && existsNow
            ? 'created'
            : existedBefore && !existsNow
              ? 'deleted'
              : 'modified',
      });
    }

    if (events.length > 0) {
      await this.notifyListeners(events);
    }
  }

  private async notifyListeners(events: SettingsChangeEvent[]): Promise<void> {
    const TIMEOUT_MS = SettingsWatcher.LISTENER_TIMEOUT_MS;
    const withTimeout = (p: Promise<unknown>): Promise<unknown> => {
      let timerId: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise((_, reject) => {
        timerId = setTimeout(
          () =>
            reject(
              new Error(
                `settings change listener timeout after ${TIMEOUT_MS}ms`,
              ),
            ),
          TIMEOUT_MS,
        );
        if (
          typeof timerId === 'object' &&
          timerId !== null &&
          'unref' in timerId
        ) {
          (timerId as { unref: () => void }).unref();
        }
      });
      return Promise.race([p, timeoutPromise]).finally(() => {
        if (timerId !== undefined) clearTimeout(timerId);
      });
    };

    const results = await Promise.allSettled(
      Array.from(this.changeListeners).map((listener) =>
        withTimeout(Promise.resolve().then(() => listener(events))),
      ),
    );

    for (const result of results) {
      if (result.status === 'rejected') {
        debugLogger.warn('Settings change listener error:', result.reason);
      }
    }
  }
}
