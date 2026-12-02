/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { coreEvents, BRAND_CLI_BIN } from '@qwen-code/core';
import type { LoadedSettings } from '../settings.js';

/**
 * For UI display - combines file and session state.
 */
// UI 表示用に、ファイルとセッションの状態を合わせる。
export interface McpServerDisplayState {
  /** Effective state (considering session override) */
  // セッションでの上書きを反映した実効状態。
  enabled: boolean;
  /** True if disabled via --session flag */
  // --session フラグで無効にした場合は true。
  isSessionDisabled: boolean;
  /** True if disabled in file */
  // 設定ファイルで無効にしている場合は true。
  isPersistentDisabled: boolean;
}

/**
 * Callback types for enablement checks (passed from CLI to core).
 */
// 有効かどうかを調べるコールバックの型。CLI から Core に渡す。
export interface EnablementCallbacks {
  isSessionDisabled: (serverId: string) => boolean;
  isFileEnabled: (serverId: string) => Promise<boolean>;
}

/**
 * Result of canLoadServer check.
 */
// canLoadServer による確認結果。
export interface ServerLoadResult {
  allowed: boolean;
  reason?: string;
  blockType?:
    | 'allowlist'
    | 'excludelist'
    | 'disabled'
    | 'session'
    | 'enablement';
}

/**
 * Normalize a server ID to canonical lowercase form.
 */
// サーバー ID を正規の小文字表記にそろえる。
export function normalizeServerId(serverId: string): string {
  return serverId.toLowerCase().trim();
}

/**
 * Check if a server ID is in a settings list (with backward compatibility).
 * Handles case-insensitive matching and plain name fallback for ext: servers.
 */
// 後方互換性を保ちながら、設定の一覧にサーバー ID が含まれるか調べる。
// 大文字小文字を区別せず照合する。ext: サーバーでは接頭辞なしの名前でも照合する。
export function isInSettingsList(
  serverId: string,
  list: string[],
): { found: boolean; deprecationWarning?: string } {
  const normalizedId = normalizeServerId(serverId);
  const normalizedList = list.map(normalizeServerId);

  // Exact canonical match
  // 正規化した値の完全一致。
  if (normalizedList.includes(normalizedId)) {
    return { found: true };
  }

  // Backward compat: for ext: servers, check if plain name matches
  // 後方互換のため、ext: サーバーは接頭辞のない名前でも照合する。
  if (normalizedId.startsWith('ext:')) {
    const plainName = normalizedId.split(':').pop();
    if (plainName && normalizedList.includes(plainName)) {
      return {
        found: true,
        deprecationWarning:
          `Settings reference '${plainName}' matches extension server '${serverId}'. ` +
          `Update your settings to use the full identifier '${serverId}' instead.`,
      };
    }
  }

  return { found: false };
}

/**
 * Single source of truth for whether a server can be loaded.
 * Used by: isAllowedMcpServer(), connectServer(), CLI handlers, slash handlers.
 *
 * Uses callbacks instead of direct enablementManager reference to keep
 * packages/core independent of packages/cli.
 */
// サーバーを読み込めるか判定する共通の処理。
// isAllowedMcpServer()、connectServer()、CLI とスラッシュコマンドの各ハンドラーが使う。
// packages/core が packages/cli に依存しないよう、
// enablementManager の直接参照ではなくコールバックを使う。
export async function canLoadServer(
  serverId: string,
  config: {
    allowedList?: string[];
    excludedList?: string[];
    enablement?: EnablementCallbacks;
    serverDisabled?: boolean;
  },
): Promise<ServerLoadResult> {
  const normalizedId = normalizeServerId(serverId);

  // 1. Allowlist check
  // 1. 許可リストを確認する。
  if (config.allowedList && config.allowedList.length > 0) {
    const { found, deprecationWarning } = isInSettingsList(
      normalizedId,
      config.allowedList,
    );
    if (deprecationWarning) {
      coreEvents.emitFeedback('warning', deprecationWarning);
    }
    if (!found) {
      return {
        allowed: false,
        reason: `Server '${serverId}' is not in mcp.allowed list. Add it to settings.json mcp.allowed array to enable.`,
        blockType: 'allowlist',
      };
    }
  }

  // 2. Excludelist check
  // 2. 除外リストを確認する。
  if (config.excludedList) {
    const { found, deprecationWarning } = isInSettingsList(
      normalizedId,
      config.excludedList,
    );
    if (deprecationWarning) {
      coreEvents.emitFeedback('warning', deprecationWarning);
    }
    if (found) {
      return {
        allowed: false,
        reason: `Server '${serverId}' is blocked by mcp.excluded. Remove it from settings.json mcp.excluded array to enable.`,
        blockType: 'excludelist',
      };
    }
  }

  // 3. Config-level disabled field
  // 3. 設定レベルの disabled フィールド。
  if (config.serverDisabled) {
    return {
      allowed: false,
      reason: `Server '${serverId}' is disabled. Run '${BRAND_CLI_BIN} mcp enable ${serverId}' to enable.`,
      blockType: 'disabled',
    };
  }

  // 4. Session disable check
  // 4. このセッションで無効にしているか確認する。
  if (config.enablement?.isSessionDisabled(normalizedId)) {
    return {
      allowed: false,
      reason: `Server '${serverId}' is disabled for this session. Run '${BRAND_CLI_BIN} mcp enable ${serverId} --session' to clear.`,
      blockType: 'session',
    };
  }

  // 5. File-based enablement check (legacy)
  // 5. ファイルに保存した有効・無効の確認（旧形式）。
  if (
    config.enablement &&
    !(await config.enablement.isFileEnabled(normalizedId))
  ) {
    return {
      allowed: false,
      reason: `Server '${serverId}' is disabled. Run '${BRAND_CLI_BIN} mcp enable ${serverId}' to enable.`,
      blockType: 'enablement',
    };
  }

  return { allowed: true };
}

/**
 * Look up the merged settings.json view for a server, matching by
 * normalized name. Returns `undefined` if no server with that name is
 * configured. Callers supply their current settings instance.
 */
// settings.json をマージしたビューを正規化した
// サーバー名で検索する。その名前のサーバーが未設定なら `undefined` を返す。
// 利用側が現在の設定インスタンスを渡す。
function findConfiguredServer(
  serverName: string,
  settings: LoadedSettings,
): { name: string; disabled?: boolean } | undefined {
  const merged = settings.merged;
  const servers = merged.mcpServers ?? {};
  const target = normalizeServerId(serverName);
  for (const [name, config] of Object.entries(servers)) {
    if (normalizeServerId(name) === target) {
      return { name, disabled: config.disabled };
    }
  }
  return undefined;
}

/**
 * Read the persistent (file-backed) enabled state for a server. Backed
 * by settings.json's `mcpServers[name].disabled` field — there used to
 * be a separate `mcp-server-enablement.json` file but it has been
 * removed in favour of a single source of truth.
 */
// サーバーの有効・無効を示す永続設定を読み込む。settings.json の
// `mcpServers[name].disabled` が保存先。
// 以前は別の `mcp-server-enablement.json` を
// 使っていたが、値を一元管理するため廃止した。
function isPersistentlyEnabled(
  serverName: string,
  settings: LoadedSettings,
): boolean {
  const found = findConfiguredServer(serverName, settings);
  if (!found) return true; // unknown server defaults to enabled （未知のサーバーは既定で有効にする。）
  return found.disabled !== true;
}

/**
 * McpServerEnablementManager
 *
 * Owns the in-memory session-disable state for MCP servers and exposes
 * a small API for UI/runtime checks. Persistent enable/disable goes
 * through `persistentEnableMcpServer` / `persistentDisableMcpServer`,
 * which write the `disabled` field directly into settings.json.
 *
 * NOTE: Use getInstance() to get the singleton instance. This ensures
 * session state (sessionDisabled Set) is shared across all code paths.
 */
// MCP サーバーのセッション限りの無効化状態をメモリーで管理し、UI や実行時の確認用に
// 小さな API を公開する。永続的な有効・無効は `persistentEnableMcpServer` と
// `persistentDisableMcpServer` が
// settings.json の `disabled` フィールドに直接書き込む。
// NOTE: 共有インスタンスは getInstance() で取得する。これにより、
// すべての経路が同じセッション状態（sessionDisabled の Set）を参照する。
export class McpServerEnablementManager {
  private static instance: McpServerEnablementManager | null = null;

  private readonly sessionDisabled = new Set<string>();

  /**
   * Listeners notified when *session* enablement state changes. Consumers
   * (e.g. the MCP browser TUI) use this to re-render without polling.
   *
   * Note: persistent (settings.json) changes go through
   * `persistentEnable/DisableMcpServer` in `localSettings.ts` and do NOT
   * trigger this bus directly. Callers that mutate persistent state
   * should usually follow up with `restartServer()`, which fires the
   * core MCP status listener — UIs should subscribe to both buses.
   */
  // セッション単位の有効・無効が変わったときに通知するリスナー。
  // MCP ブラウザー TUI などはポーリングなしに再描画できる。
  // 永続設定（settings.json）の変更では
  // `localSettings.ts` の `persistentEnable/DisableMcpServer` を
  // 通り、この通知経路は直接発火しない。
  // 通常、変更した側は続けて `restartServer()` を呼び、
  // Core の MCP 状態リスナーに通知する。UI は両方を購読する。
  private readonly listeners = new Set<() => void>();

  /**
   * Get the singleton instance.
   */
  // 共有インスタンスを取得する。
  static getInstance(): McpServerEnablementManager {
    if (!McpServerEnablementManager.instance) {
      McpServerEnablementManager.instance = new McpServerEnablementManager();
    }
    return McpServerEnablementManager.instance;
  }

  /**
   * Reset the singleton instance (for testing only).
   */
  // 共有インスタンスをリセットする。テスト専用。
  static resetInstance(): void {
    McpServerEnablementManager.instance = null;
  }

  /**
   * Subscribe to session enablement changes. Returns an unsubscribe fn.
   */
  // セッション限りの有効・無効の変更を購読し、購読解除用の関数を返す。
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }

  /**
   * Check if server is session-disabled.
   */
  // このセッションでサーバーを無効にしたか確認する。
  isSessionDisabled(serverName: string): boolean {
    return this.sessionDisabled.has(normalizeServerId(serverName));
  }

  /**
   * Disable a server for current session only (in-memory).
   */
  // メモリー上で、このセッションに限ってサーバーを無効にする。
  disableForSession(serverName: string): void {
    const id = normalizeServerId(serverName);
    if (this.sessionDisabled.has(id)) return;
    this.sessionDisabled.add(id);
    this.notify();
  }

  /**
   * Clear session disable for a server.
   */
  // このセッションでのサーバーの無効化を解除する。
  clearSessionDisable(serverName: string): void {
    const id = normalizeServerId(serverName);
    if (!this.sessionDisabled.has(id)) return;
    this.sessionDisabled.delete(id);
    this.notify();
  }

  /**
   * Get display state for a specific server (for UI).
   */
  // UI に表示する、指定したサーバーの状態を取得する。
  getDisplayState(
    serverName: string,
    settings: LoadedSettings,
  ): McpServerDisplayState {
    const isSessionDisabled = this.isSessionDisabled(serverName);
    const isPersistentDisabled = !isPersistentlyEnabled(serverName, settings);

    return {
      enabled: !isSessionDisabled && !isPersistentDisabled,
      isSessionDisabled,
      isPersistentDisabled,
    };
  }

  /**
   * Get all display states (for UI listing).
   */
  // UI の一覧に表示する、全サーバーの状態を取得する。
  getAllDisplayStates(
    serverIds: string[],
    settings: LoadedSettings,
  ): Record<string, McpServerDisplayState> {
    const result: Record<string, McpServerDisplayState> = {};
    for (const serverId of serverIds) {
      result[normalizeServerId(serverId)] = this.getDisplayState(
        serverId,
        settings,
      );
    }
    return result;
  }

  /**
   * Get enablement callbacks for passing to core.
   *
   * `isFileEnabled` is kept for callback-shape compatibility with the
   * core's mcp-client-manager — it now reads the merged settings.json
   * `disabled` field instead of the legacy enablement.json file.
   */
  // Core に渡す有効・無効の判定用コールバックを取得する。
  // Core の mcp-client-manager が受け取るコールバックとの互換性のため、
  // `isFileEnabled` を残す。旧 enablement.json ではなく、
  // マージした settings.json の `disabled` フィールドを読む。
  getEnablementCallbacks(settings: LoadedSettings): EnablementCallbacks {
    // 回调延迟执行时仍读取创建 Config 时的原项目，不能跟随 Worktree 切换。
    return {
      isSessionDisabled: (id) => this.isSessionDisabled(id),
      isFileEnabled: (id) =>
        Promise.resolve(isPersistentlyEnabled(id, settings)),
    };
  }
}
