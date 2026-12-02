/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 設定ファイル（settings.json）由来ではなく、実行時に
// 特定セッションへ動的に追加されるフック（セッションフック）をメモリ上で保持・検索する。
// 登録元: registerSkillHooks.ts（スキルのフロントマター由来）、hookSystem.ts の
// addFunctionHook 経由（SDK などプログラムからの関数フック）。
// 利用先: hookEventHandler.ts がイベント発火時に getMatchingHooks() で対象フックを取り出す。
// インスタンスは hookSystem.ts の HookSystem コンストラクターで 1 つ生成される。
// 【補足】データ構造: Map<セッションID, { hooks: Map<イベント名, エントリ配列> }> の 2 段 Map。
// 永続化はされず、プロセス終了で消える。

import { createDebugLogger } from '../utils/debugLogger.js';
import type {
  CommandHookConfig,
  HttpHookConfig,
  FunctionHookConfig,
  FunctionHookCallback,
  HookConfig,
  HookExecutionResult,
  HookEventName,
} from './types.js';
import { HookType } from './types.js';
import { getHookMatcherTarget, getToolMatcherTargets } from './hookPlanner.js';
import { matchesHookPattern } from './hook-matcher.js';

const debugLogger = createDebugLogger('SESSION_HOOKS_MANAGER');

// 【補足】そのイベントのマッチャーがツール名を対象とするか（PreToolUse 等）を判定する。
// ツール名の場合は別名（エイリアス）もマッチ対象に含めるために使う。
function isToolMatcherEvent(event: HookEventName): boolean {
  return getHookMatcherTarget(event)?.kind === 'toolName';
}

/**
 * Generate a unique hook ID
 * （一意なフック ID を生成する）
 * 【補足】現在時刻 + 乱数 7 文字（36 進数）。暗号学的な一意性は不要で、衝突しにくければ十分という設計。
 */
function generateHookId(): string {
  return `session_hook_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
}

/**
 * Session hook entry with matcher and configuration
 * （マッチャーと設定を持つセッションフックのエントリ）
 */
export interface SessionHookEntry {
  hookId: string;
  eventName: HookEventName;
  matcher: string;
  config: HookConfig;
  sequential?: boolean;
  /** Optional skill root path for skill-scoped hooks （スキル由来のフックの場合のスキルのルートパス。任意） */
  skillRoot?: string;
  /**
   * Registered from repository-controlled configuration — a project
   * skill's frontmatter — and therefore executed only while the folder is
   * trusted: the event handler re-reads `Config.isTrustedFolder()` at fire
   * time, so a trust revoked mid-session silences the hook without a
   * restart, and a trust granted again lets it fire.
   *
   * 日本語
   * リポジトリが制御する設定（プロジェクトスキルのフロントマター）から登録されたことを示す。
   * そのためフォルダーが信頼されている間だけ実行される。イベントハンドラーは発火時に
   * `Config.isTrustedFolder()` を読み直すので、セッション途中で信頼が取り消されれば再起動なしで
   * フックは沈黙し、再び信頼されれば発火するようになる。
   * 【注意: 実装との差異】hookEventHandler.ts の発火時チェックが実際に読むのは
   * `Config.isExplicitlyTrustedFolder()`（明示的な信頼）であり、`isTrustedFolder()` ではない。
   */
  trustGated?: boolean;
}

/**
 * Session hooks storage per session
 * （セッションごとのセッションフック格納領域）
 */
interface SessionHooksStorage {
  hooks: Map<HookEventName, SessionHookEntry[]>;
}

/**
 * Session Hooks Manager - manages hooks registered at runtime for specific sessions
 * Used primarily for SDK integration where hooks are registered programmatically
 *
 * 日本語
 * セッションフックマネージャー — 特定のセッションに対して実行時に登録されたフックを管理する。
 * 主に、フックがプログラムから登録される SDK 連携で使われる。
 */
export class SessionHooksManager {
  private readonly sessions: Map<string, SessionHooksStorage> = new Map();

  // 【補足】`private readonly onHooksChanged` はパラメータプロパティ（TypeScript 固有の構文）で、
  // 引数宣言と同時にフィールド定義・代入を行う。フックが追加・削除されるたびに呼ばれる
  // 変更通知コールバック。hookSystem.ts では、現在のセッションのフックが変わったときに
  // ファイル監視（FileChanged 系フック用）の再設定 refreshFileWatchingInBackground() を行う。
  constructor(private readonly onHooksChanged?: (sessionId: string) => void) {}

  /**
   * Get or create session storage
   * （セッションの格納領域を取得し、無ければ作成する）
   */
  private getSessionStorage(sessionId: string): SessionHooksStorage {
    let storage = this.sessions.get(sessionId);
    if (!storage) {
      storage = { hooks: new Map() };
      this.sessions.set(sessionId, storage);
    }
    return storage;
  }

  /**
   * Add a function hook for a session
   * @param sessionId Session ID
   * @param event Hook event name
   * @param matcher Matcher pattern (e.g., 'Bash', '*', 'Write|Edit', or regex)
   * @param callback Function callback to execute
   * @param errorMessage Error message to display on failure
   * @param options Additional options
   * @returns Hook ID for later removal
   *
   * 日本語
   * セッションに関数フックを追加する。
   * 引数: sessionId = セッション ID、event = フックイベント名、matcher = マッチャーパターン
   * （例: 'Bash'、'*'、'Write|Edit'、または正規表現）、callback = 実行する関数コールバック、
   * errorMessage = 失敗時に表示するエラーメッセージ、options = 追加オプション。
   * 戻り値: 後で削除するためのフック ID。
   * 【補足】options.id を指定すれば呼び出し側が ID を決められる（`||` で未指定・空文字なら自動生成）。
   */
  addFunctionHook(
    sessionId: string,
    event: HookEventName,
    matcher: string,
    callback: FunctionHookCallback,
    errorMessage: string,
    options?: {
      timeout?: number;
      id?: string;
      name?: string;
      description?: string;
      statusMessage?: string;
      onHookSuccess?: (result: HookExecutionResult) => void;
      skillRoot?: string;
    },
  ): string {
    const hookId = options?.id || generateHookId();

    const config: FunctionHookConfig = {
      type: HookType.Function,
      id: hookId,
      name: options?.name,
      description: options?.description,
      timeout: options?.timeout,
      callback,
      errorMessage,
      statusMessage: options?.statusMessage,
      onHookSuccess: options?.onHookSuccess,
    };

    const entry: SessionHookEntry = {
      hookId,
      eventName: event,
      matcher,
      config,
      skillRoot: options?.skillRoot,
    };

    const storage = this.getSessionStorage(sessionId);
    const eventHooks = storage.hooks.get(event) || [];
    eventHooks.push(entry);
    storage.hooks.set(event, eventHooks);
    this.onHooksChanged?.(sessionId);

    debugLogger.debug(
      `Added function hook ${hookId} for session ${sessionId} on event ${event}`,
    );

    return hookId;
  }

  /**
   * Add a command or HTTP hook for a session
   * @param sessionId Session ID
   * @param event Hook event name
   * @param matcher Matcher pattern
   * @param hook Hook configuration (command or HTTP)
   * @param options Additional options
   *
   * 日本語
   * セッションにコマンド型または HTTP 型のフックを追加する。
   * 引数: sessionId = セッション ID、event = フックイベント名、matcher = マッチャーパターン、
   * hook = フック設定（コマンド型または HTTP 型）、options = 追加オプション。
   * 【補足】戻り値は生成したフック ID。sequential は同一イベント内で直列実行させる指定。
   */
  addSessionHook(
    sessionId: string,
    event: HookEventName,
    matcher: string,
    hook: CommandHookConfig | HttpHookConfig,
    options?: {
      sequential?: boolean;
      skillRoot?: string;
      trustGated?: boolean;
    },
  ): string {
    const hookId = generateHookId();

    const entry: SessionHookEntry = {
      hookId,
      eventName: event,
      matcher,
      config: hook,
      sequential: options?.sequential,
      skillRoot: options?.skillRoot,
      // 【補足】条件付きスプレッド: trustGated が真のときだけプロパティを追加し、偽なら
      // キー自体を作らない（`trustGated: undefined` を残さないため。JSON 比較や表示に影響しない）。
      ...(options?.trustGated ? { trustGated: true } : {}),
    };

    const storage = this.getSessionStorage(sessionId);
    const eventHooks = storage.hooks.get(event) || [];
    eventHooks.push(entry);
    storage.hooks.set(event, eventHooks);
    this.onHooksChanged?.(sessionId);

    debugLogger.debug(
      `Added session hook ${hookId} for session ${sessionId} on event ${event}`,
    );

    return hookId;
  }

  /**
   * Remove a function hook by ID
   * @param sessionId Session ID
   * @param event Hook event name
   * @param hookId Hook ID to remove
   * @returns True if hook was found and removed
   *
   * 日本語
   * ID を指定して関数フックを削除する。
   * 引数: sessionId = セッション ID、event = フックイベント名、hookId = 削除するフック ID。
   * 戻り値: フックが見つかって削除できれば true。
   * 【補足】名前に Function とあるが、実装上はイベント内の任意種別のエントリを ID で削除できる。
   */
  removeFunctionHook(
    sessionId: string,
    event: HookEventName,
    hookId: string,
  ): boolean {
    const storage = this.sessions.get(sessionId);
    if (!storage) {
      return false;
    }

    const eventHooks = storage.hooks.get(event);
    if (!eventHooks) {
      return false;
    }

    const index = eventHooks.findIndex((entry) => entry.hookId === hookId);
    if (index === -1) {
      return false;
    }

    eventHooks.splice(index, 1);
    this.onHooksChanged?.(sessionId);
    debugLogger.debug(
      `Removed hook ${hookId} from session ${sessionId} on event ${event}`,
    );

    return true;
  }

  /**
   * Remove a hook by ID (searches all events)
   * @param sessionId Session ID
   * @param hookId Hook ID to remove
   * @returns True if hook was found and removed
   *
   * 日本語
   * ID を指定してフックを削除する（全イベントを検索する）。
   * 引数: sessionId = セッション ID、hookId = 削除するフック ID。
   * 戻り値: フックが見つかって削除できれば true。
   */
  removeHook(sessionId: string, hookId: string): boolean {
    const storage = this.sessions.get(sessionId);
    if (!storage) {
      return false;
    }

    for (const [event, eventHooks] of storage.hooks.entries()) {
      const index = eventHooks.findIndex((entry) => entry.hookId === hookId);
      if (index !== -1) {
        eventHooks.splice(index, 1);
        this.onHooksChanged?.(sessionId);
        debugLogger.debug(
          `Removed hook ${hookId} from session ${sessionId} on event ${event}`,
        );
        return true;
      }
    }

    return false;
  }

  /**
   * Get all hooks for a session and event
   * @param sessionId Session ID
   * @param event Hook event name
   * @returns Array of session hook entries
   *
   * 日本語
   * セッションとイベントに対応するすべてのフックを取得する。
   * 引数: sessionId = セッション ID、event = フックイベント名。戻り値: セッションフックエントリの配列。
   * 【補足】内部配列をそのまま返す（コピーしない）ため、呼び出し側で変更すると格納データに影響する。
   */
  getHooksForEvent(
    sessionId: string,
    event: HookEventName,
  ): SessionHookEntry[] {
    const storage = this.sessions.get(sessionId);
    if (!storage) {
      return [];
    }

    return storage.hooks.get(event) || [];
  }

  /**
   * Returns true when any session (or just `sessionId`, when provided) has at
   * least one hook registered for `event`. Used as the fast-path skip check by
   * the turn engine so it knows to actually fire the event for session-scoped
   * hooks, such as a skill's.
   *
   * 日本語
   * いずれかのセッション（`sessionId` 指定時はそのセッションのみ）に、`event` 用のフックが
   * 1 つ以上登録されていれば true を返す。ターンエンジンが高速経路のスキップ判定として使い、
   * スキルのフックのようなセッションスコープのフックのためにイベントを実際に発火すべきかを知る。
   * 【補足】`?.length ?? 0` は「配列が無ければ 0 とみなす」という null 安全な書き方。
   */
  hasHooksForEvent(event: HookEventName, sessionId?: string): boolean {
    if (sessionId !== undefined) {
      const storage = this.sessions.get(sessionId);
      return (storage?.hooks.get(event)?.length ?? 0) > 0;
    }
    for (const storage of this.sessions.values()) {
      if ((storage.hooks.get(event)?.length ?? 0) > 0) return true;
    }
    return false;
  }

  /**
   * Get hooks that match a specific tool/target
   * @param sessionId Session ID
   * @param event Hook event name
   * @param target Target to match (e.g., tool name)
   * @returns Array of matching hook entries
   *
   * 日本語
   * 特定のツール／対象に一致するフックを取得する。
   * 引数: sessionId = セッション ID、event = フックイベント名、target = 照合対象（例: ツール名）。
   * 戻り値: 一致したフックエントリの配列。
   * 【補足】ツール名系イベントでは getToolMatcherTargets() でツール名の別名一覧を得て、
   * マッチャーがどれかの別名に一致すれば対象とする（旧名で書かれた設定も効くようにするため【推測】）。
   * hookEventHandler.ts のほか、hookSystem.ts の hasHooksMatchingTool() や
   * core/coreToolScheduler.ts（PreToolUse の判定）からも呼ばれる。
   */
  getMatchingHooks(
    sessionId: string,
    event: HookEventName,
    target: string,
  ): SessionHookEntry[] {
    const hooks = this.getHooksForEvent(sessionId, event);

    const aliases = isToolMatcherEvent(event)
      ? getToolMatcherTargets(target)
      : undefined;
    return hooks.filter((entry) =>
      matchesHookPattern(entry.matcher, target, { aliases }),
    );
  }

  /**
   * Check if a session has any hooks registered
   * @param sessionId Session ID
   * @returns True if session has hooks
   *
   * 日本語
   * セッションにフックが 1 つでも登録されているかを確認する。
   * 引数: sessionId = セッション ID。戻り値: フックがあれば true。
   */
  hasSessionHooks(sessionId: string): boolean {
    const storage = this.sessions.get(sessionId);
    if (!storage) {
      return false;
    }

    for (const eventHooks of storage.hooks.values()) {
      if (eventHooks.length > 0) {
        return true;
      }
    }

    return false;
  }

  /**
   * Clear all hooks for a session
   * @param sessionId Session ID
   *
   * 日本語
   * セッションのフックをすべて消去する。引数: sessionId = セッション ID。
   */
  clearSessionHooks(sessionId: string): void {
    this.sessions.delete(sessionId);
    this.onHooksChanged?.(sessionId);
    debugLogger.debug(`Cleared all hooks for session ${sessionId}`);
  }

  /**
   * Get all session IDs with registered hooks
   * （フックが登録されたことのあるすべてのセッション ID を取得する）
   * 【補足】格納領域は削除後も空 Map として残り得るため、フック 0 件のセッションも含まれうる。
   */
  getActiveSessions(): string[] {
    return Array.from(this.sessions.keys());
  }

  /**
   * Get hook count for a session
   * （セッションのフック件数を取得する）
   */
  getHookCount(sessionId: string): number {
    const storage = this.sessions.get(sessionId);
    if (!storage) {
      return 0;
    }

    let count = 0;
    for (const eventHooks of storage.hooks.values()) {
      count += eventHooks.length;
    }
    return count;
  }

  /**
   * Get all hooks for a session across all events
   * @param sessionId Session ID
   * @returns Array of all session hook entries
   *
   * 日本語
   * 全イベントにわたるセッションのすべてのフックを取得する。
   * 引数: sessionId = セッション ID。戻り値: 全セッションフックエントリの配列（新しい配列）。
   */
  getAllSessionHooks(sessionId: string): SessionHookEntry[] {
    const storage = this.sessions.get(sessionId);
    if (!storage) {
      return [];
    }

    const allHooks: SessionHookEntry[] = [];
    for (const eventHooks of storage.hooks.values()) {
      allHooks.push(...eventHooks);
    }
    return allHooks;
  }
}
