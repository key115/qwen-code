/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { HookDefinition, HookConfig } from './types.js';
import {
  HookEventName,
  HooksConfigSource,
  HOOKS_CONFIG_FIELDS,
} from './types.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { stripAnsiAndControl } from '../utils/textUtils.js';

// 【補足】このファイルの役割: 各設定ソース（System / User / Project / 拡張機能 / サブエージェント）
// に書かれたフック定義を読み込み、検証し、1 本のエントリー一覧（HookRegistryEntry[]）として保持する
// 「フックの登録簿」。
// - packages/core/src/hooks/hookSystem.ts の HookSystem が生成・初期化（initialize）・再読み込み
//   （reloadConfiguredHooks）・有効/無効切り替え（setHookEnabled）を行う。
// - hookPlanner.ts の HookPlanner が getHooksForEvent() でイベントごとのエントリーを取り出す。
// - packages/core/src/subagents/subagent-manager.ts がサブエージェント起動時に addAgentHooks() で
//   一時的なフックを追加し、終了時に返り値の解除関数で取り除く。
// - 不正な定義は例外にせず警告（feedbackEmitter 経由で UI へ）を出してスキップする方針。
// - hooks-listing.ts は hookRegistryIdentity() / hasUnsupportedCommandHookArgs() を共有し、
//   設定ファイルから直接作る一覧表示とレジストリの判定を一致させている。

const debugLogger = createDebugLogger('HOOK_REGISTRY');

// 【補足】command 型フックに `args`（引数配列。【推測】Claude Code のフック設定由来）が指定されているかを判定する。
// Qwen Code は未対応なので、空配列以外の args を持つ定義は validateHookConfig でスキップされる。
export function hasUnsupportedCommandHookArgs(
  config: Record<string, unknown>,
): boolean {
  const args = config['args'];
  return (
    config['type'] === 'command' &&
    args !== undefined &&
    !(Array.isArray(args) && args.length === 0)
  );
}

/**
 * The identity the registry uses to spot a duplicate hook within one source,
 * event, matcher and `sequential` setting: the hook's name when it has one,
 * otherwise its full command, URL, function id or prompt. Exported so a
 * listing read straight from settings collapses the same entries the registry
 * would.
 *
 * 日本語
 * 同一ソース・イベント・matcher・`sequential` 設定の中で、重複フックを見分けるために
 * レジストリが使う識別子。名前（name）があればそれを、無ければ command 全文・URL・
 * function の id・prompt を使う。設定ファイルから直接読んだ一覧（hooks-listing.ts）でも
 * レジストリと同じエントリーをまとめられるように export している。
 */
export function hookRegistryIdentity(config: HookConfig): string {
  if (config.name) return config.name;
  if (config.type === 'command')
    return (config as { command?: string }).command || 'unknown-command';
  if (config.type === 'http')
    return (config as { url?: string }).url || 'unknown-url';
  if (config.type === 'function')
    return (config as { id?: string }).id || 'unknown-function';
  if (config.type === 'prompt')
    return (config as { prompt?: string }).prompt || 'prompt-hook';
  return 'unknown-hook';
}

/**
 * Extension with hooks support
 * （フックをサポートする拡張機能）
 *
 * 【補足】`{ [K in HookEventName]?: HookDefinition[] }` はマップ型（mapped type）。
 * HookEventName の各値をキーに持つ省略可能プロパティのオブジェクト型で、
 * Java の `Map<HookEventName, List<HookDefinition>>` に近いがキーが型レベルで制限される。
 */
export interface ExtensionWithHooks {
  isActive: boolean;
  hooks?: { [K in HookEventName]?: HookDefinition[] };
}

/**
 * Configuration interface for HookRegistry
 * This abstracts the Config dependency to make the registry more flexible
 *
 * 日本語
 * HookRegistry 用の設定インターフェース。
 * Config への依存を抽象化し、レジストリを柔軟に（テストしやすく）している。
 *
 * 【補足】実運用では packages/core/src/config/config.ts の Config インスタンスがそのまま渡される
 * （TypeScript は構造的型付けなので、implements 宣言が無くてもメソッドが揃っていれば適合する）。
 */
export interface HookRegistryConfig {
  getProjectRoot(): string;
  isTrustedFolder(): boolean;
  getSystemHooks(): { [K in HookEventName]?: HookDefinition[] } | undefined;
  getUserHooks(): { [K in HookEventName]?: HookDefinition[] } | undefined;
  getProjectHooks(): { [K in HookEventName]?: HookDefinition[] } | undefined;
  getExtensions(): ExtensionWithHooks[];
}

/**
 * Feedback emitter interface for warning/info messages
 * （警告/情報メッセージを通知するためのインターフェース）
 *
 * 【補足】hookSystem.ts では警告を configWarnings に溜め、後でユーザーに表示する実装が渡される。
 */
export interface FeedbackEmitter {
  emitFeedback(type: 'warning' | 'info' | 'error', message: string): void;
}

/**
 * Hook registry entry with source information
 * （出所（ソース）情報付きのフックレジストリエントリー）
 *
 * 【補足】設定ファイル上の 1 つの HookDefinition（matcher + hooks 配列）は、hooks 配列の要素ごとに
 * 1 エントリーへ展開される。matcher / sequential は定義側の値を各エントリーにコピーしたもの。
 */
export interface HookRegistryEntry {
  config: HookConfig;
  source: HooksConfigSource;
  eventName: HookEventName;
  matcher?: string;
  sequential?: boolean;
  enabled: boolean;
  /**
   * Identifier for ephemeral entries attached at runtime by a specific
   * subagent (via {@link HookRegistry.addAgentHooks}). Used by the matching
   * unregister callback to remove the entries when the subagent ends. Plain
   * (session/user/project/extension) entries leave this undefined.
   *
   * 日本語
   * 特定のサブエージェントが実行時に（{@link HookRegistry.addAgentHooks} 経由で）追加した
   * 一時的なエントリーの識別子。サブエージェント終了時に、対応する登録解除コールバックが
   * これを使ってエントリーを取り除く。通常の（session/user/project/extension）エントリーでは undefined。
   */
  agentScope?: string;
  // 【補足】agentScope 付きエントリーを登録したセッション/エージェント。HookPlanner はこれが
  // 発火元と一致するときだけそのエントリーを実行対象にする（他のサブエージェントへの漏れ防止）。
  owner?: Readonly<{ sessionId: string; agentId: string }>;
  // 【補足】エージェント定義の出所が今も信頼されているかを返す関数。プロジェクトレベルの
  // エージェントではフォルダー信頼（folder trust）状態を毎回確認し、信頼が外れたら実行しない。
  isSourceTrusted?: () => boolean;
}

// 【補足】addAgentHooks() に渡す登録情報（所有者と、出所の信頼判定関数）。
export interface AgentHookRegistration {
  owner: Readonly<{ sessionId: string; agentId: string }>;
  isSourceTrusted?: () => boolean;
}

/**
 * Hook registry that loads and validates hook definitions from multiple sources
 * （複数のソースからフック定義を読み込み、検証するフックレジストリ）
 */
export class HookRegistry {
  private readonly config: HookRegistryConfig;
  private readonly feedbackEmitter?: FeedbackEmitter;
  private entries: HookRegistryEntry[] = [];

  constructor(config: HookRegistryConfig, feedbackEmitter?: FeedbackEmitter) {
    this.config = config;
    this.feedbackEmitter = feedbackEmitter;
  }

  /**
   * Initialize the registry by processing hooks from config
   * （設定のフックを処理してレジストリを初期化する）
   *
   * 【補足】既存エントリー（サブエージェントのものも含む）をすべて捨てて作り直す。
   * async だが内部は同期処理のみ。呼び出し元は hookSystem.ts の HookSystem.initialize()。
   */
  async initialize(): Promise<void> {
    this.entries = [];
    this.processHooksFromConfig();

    debugLogger.debug(
      `Hook registry initialized with ${this.entries.length} hook entries`,
    );
  }

  // 【補足】設定変更後にフックを読み直す（hookSystem.ts から呼ばれる）。initialize() との違い:
  // 1. 実行中サブエージェントの一時エントリー（agentScope 付き）は残す。
  // 2. ユーザーが切り替えた enabled 状態を、getHookStateKey() のキーで新エントリーへ引き継ぐ。
  //    引き継げなかった「無効化済み」フックは警告ログを出す（名前変更などで再度有効になりうるため）。
  // 3. 途中で例外が起きたら元のエントリー一覧に戻す（ロールバック）ので、中途半端な状態が残らない。
  async reloadConfiguredHooks(): Promise<void> {
    const previousEntries = this.entries;
    const enabledSnapshot = new Map(
      previousEntries.map((entry) => [
        this.getHookStateKey(entry),
        entry.enabled,
      ]),
    );
    const agentEntries = this.entries.filter(
      (entry) => entry.agentScope !== undefined,
    );

    try {
      this.entries = [...agentEntries];
      this.processHooksFromConfig();
      const restoredKeys = new Set<string>();
      for (const entry of this.entries) {
        const key = this.getHookStateKey(entry);
        const enabled = enabledSnapshot.get(key);
        if (enabled !== undefined) {
          entry.enabled = enabled;
          restoredKeys.add(key);
        }
      }

      for (const [key, enabled] of enabledSnapshot) {
        if (!enabled && !restoredKeys.has(key)) {
          debugLogger.warn(
            `A previously disabled hook (key=${key}) did not match any entry ` +
              'after reload; its enabled state was not carried over. If the ' +
              'hook still exists, re-disable it by name.',
          );
        }
      }
    } catch (err) {
      this.entries = previousEntries;
      throw err;
    }

    debugLogger.debug(
      `Hook registry reloaded with ${this.entries.length} hook entries`,
    );
  }

  /**
   * Get all hook entries for a specific event
   * （特定イベントのフックエントリーをすべて取得する）
   *
   * 【補足】無効化（enabled=false）されたものは除外し、ソース優先度順（getSourcePriority）に並べ替える。
   * filter が新しい配列を返すので、sort しても内部の entries は変わらない。
   */
  getHooksForEvent(eventName: HookEventName): HookRegistryEntry[] {
    return this.entries
      .filter((entry) => entry.eventName === eventName && entry.enabled)
      .sort(
        (a, b) =>
          this.getSourcePriority(a.source) - this.getSourcePriority(b.source),
      );
  }

  /**
   * Get all registered hooks
   * （登録済みの全フックを取得する。配列はコピーだが要素オブジェクトは共有される）
   */
  getAllHooks(): HookRegistryEntry[] {
    return [...this.entries];
  }

  /**
   * Append ephemeral hook entries scoped to a specific subagent. Used by
   * `SubagentManager` to wire the `hooks` field from a declarative agent
   * frontmatter into the live registry when the subagent spawns.
   *
   * The hooks are validated through the same per-definition pipeline as
   * session/user/project hooks (`processHookDefinition`), so a malformed
   * entry is logged and dropped instead of breaking the spawn. Returns an
   * unregister callback that removes exactly the entries added by this call;
   * the caller is responsible for invoking it when the subagent finishes.
   *
   * 日本語
   * 特定のサブエージェントにスコープされた一時的なフックエントリーを追加する。
   * `SubagentManager`（packages/core/src/subagents/subagent-manager.ts）が、宣言的エージェント定義の
   * frontmatter にある `hooks` フィールドを、サブエージェント起動時に稼働中のレジストリへ接続するのに使う。
   *
   * フックは session/user/project のフックと同じ定義単位の検証パイプライン（`processHookDefinition`）を
   * 通るので、不正なエントリーは起動を壊さずにログを出して捨てられる。この呼び出しで追加した
   * エントリーだけを取り除く登録解除コールバックを返す。サブエージェント終了時にそれを呼ぶのは呼び出し側の責任。
   *
   * 【補足】agentScope は呼び出し側で `agent:<名前>:<UUID>` のように一意に作られるため、
   * 同名エージェントが並行実行されてもエントリーが混ざらない。ソースは Session 扱いで登録される。
   * 登録途中で例外が出た場合は splice で追加分を巻き戻してから再送出する。
   */
  addAgentHooks(
    hooks: { [K in HookEventName]?: HookDefinition[] },
    agentScope: string,
    registration: AgentHookRegistration,
  ): () => void {
    const before = this.entries.length;
    try {
      this.processHooksConfiguration(hooks, HooksConfigSource.Session, {
        agentScope,
      });
      for (const entry of this.entries.slice(before)) {
        entry.owner = Object.freeze({ ...registration.owner });
        entry.isSourceTrusted = registration.isSourceTrusted;
      }
    } catch (error) {
      this.entries.splice(before);
      throw error;
    }
    const addedCount = this.entries.length - before;
    debugLogger.debug(
      `Registered ${addedCount} ephemeral hook entries for agent scope "${agentScope}"`,
    );
    // 【補足】返す解除関数はクロージャーで agentScope を捕捉している。agentScope 一致で消すので、
    // 2 回呼んでも 2 回目は何も消えず、冪等（idempotent）に動く。
    return () => {
      const sizeBefore = this.entries.length;
      this.entries = this.entries.filter(
        (entry) => entry.agentScope !== agentScope,
      );
      const removed = sizeBefore - this.entries.length;
      if (removed > 0) {
        debugLogger.debug(
          `Removed ${removed} ephemeral hook entries for agent scope "${agentScope}"`,
        );
      }
    };
  }

  /**
   * Enable or disable a specific hook
   * （特定のフックを有効化/無効化する）
   *
   * 【補足】name フィールドを持つフックだけが対象。同名のエントリーは（ソースやイベントを問わず）
   * すべて切り替わる。filter の中で entry.enabled を書き換える副作用付きの書き方で、
   * 戻り値の配列は「更新した件数」を数えるためだけに使っている。
   */
  setHookEnabled(hookName: string, enabled: boolean): void {
    const updated = this.entries.filter((entry) => {
      if (!entry.config.name) {
        return false;
      }
      if (entry.config.name === hookName) {
        entry.enabled = enabled;
        return true;
      }
      return false;
    });

    if (updated.length > 0) {
      debugLogger.info(
        `${enabled ? 'Enabled' : 'Disabled'} ${updated.length} hook(s) matching "${hookName}"`,
      );
    } else {
      debugLogger.warn(
        `No hooks found matching "${hookName}" to ${enabled ? 'enable' : 'disable'}. ` +
          'Only hooks with a "name" field can be toggled individually; add a ' +
          '"name" to the hook definition if it is unnamed.',
      );
    }
  }

  /**
   * Get a stable unique identity for duplicate detection.
   * Uses full values (not truncated) to ensure accurate duplicate detection.
   *
   * 日本語
   * 重複検出用の安定した一意な識別子を取得する。
   * 正確に重複を検出するため、（切り詰めない）完全な値を使う。
   */
  private getHookIdentity(
    entry: HookRegistryEntry | { config: HookConfig },
  ): string {
    return hookRegistryIdentity(entry.config);
  }

  /**
   * Get hook name for display purposes (may be truncated for readability).
   * （表示用のフック名を取得する。読みやすさのため切り詰めることがある）
   */
  private getHookName(
    entry: HookRegistryEntry | { config: HookConfig },
  ): string {
    const identity = this.getHookIdentity(entry);
    // Truncate prompt identities for display
    // 表示用に prompt 由来の識別子を切り詰める（プロンプト全文は長くなりがちなため 30 文字まで）
    const config = entry.config;
    if (!config.name && config.type === 'prompt') {
      return identity.length > 30 ? identity.slice(0, 30) + '...' : identity;
    }
    return identity;
  }

  // 【補足】reloadConfiguredHooks() で enabled 状態を引き継ぐためのキー。
  // 複数の値を配列にして JSON.stringify することで、区切り文字の衝突が起きない複合キーを作っている
  // （Java ならレコード型を Map のキーにするのに相当）。名前の無いフックは name が null になるため、
  // イベント/ソース/agentScope/matcher/sequential がすべて同じ無名フック同士は区別できない点に注意。
  private getHookStateKey(entry: HookRegistryEntry): string {
    return JSON.stringify([
      entry.eventName,
      entry.source,
      entry.agentScope ?? null,
      entry.config.name ?? null,
      entry.matcher ?? null,
      entry.sequential ?? null,
    ]);
  }

  /**
   * Process hooks from the config that was already loaded by the CLI
   * （CLI が読み込み済みの設定からフックを処理する）
   */
  private processHooksFromConfig(): void {
    // System hooks, from the System and SystemDefaults settings files. Like
    // user hooks they load regardless of folder trust. Registration order does
    // not decide execution order: getHooksForEvent sorts by source priority
    // (Project, User, System, Extensions).
    //
    // 日本語
    // System および SystemDefaults の設定ファイルから来るシステムフック。ユーザーフックと同様、
    // フォルダー信頼（folder trust）に関係なく読み込む。登録順は実行順を決めない。
    // getHooksForEvent がソース優先度（Project, User, System, Extensions）で並べ替える。
    const systemHooks = this.config.getSystemHooks();
    if (systemHooks) {
      this.processHooksConfiguration(systemHooks, HooksConfigSource.System);
    }

    // Load user hooks (always available, regardless of folder trust)
    // ユーザーフックを読み込む（フォルダー信頼に関係なく常に利用可能）
    const userHooks = this.config.getUserHooks();
    if (userHooks) {
      this.processHooksConfiguration(userHooks, HooksConfigSource.User);
    }

    // Load project hooks (only in explicitly trusted folders)
    // The config.getProjectHooks() already checks trust status internally
    // プロジェクトフックを読み込む（明示的に信頼されたフォルダーでのみ）。
    // config.getProjectHooks() が内部で信頼状態をすでに確認している。
    // 【補足】リポジトリに置かれた設定で任意コマンドが実行されるのを防ぐセキュリティ上の制約。
    const projectHooks = this.config.getProjectHooks();
    if (projectHooks) {
      this.processHooksConfiguration(projectHooks, HooksConfigSource.Project);
    }

    // Extension hooks are always loaded
    // 拡張機能のフックは常に読み込む（ただし isActive な拡張機能のみ）
    const extensions = this.config.getExtensions() || [];
    for (const [index, extension] of extensions.entries()) {
      if (extension.isActive && extension.hooks) {
        this.processHooksConfiguration(
          extension.hooks,
          HooksConfigSource.Extensions,
          { sourceLabel: `extension config #${index + 1}` },
        );
      }
    }
  }

  /**
   * Process hooks configuration and add entries
   * （フック設定を処理してエントリーを追加する）
   *
   * 【補足】第 3 引数はデフォルト値付きの分割代入（destructuring）。sourceLabel のデフォルトは
   * 同じ関数の引数 source を参照しており、警告メッセージで「どの設定由来か」を示すのに使う。
   * 設定オブジェクトのキーのうち、イベント名ではない予約フィールド（HOOKS_CONFIG_FIELDS:
   * enabled / disabled / notifications）は飛ばし、未知のイベント名は警告してスキップする。
   */
  private processHooksConfiguration(
    hooksConfig: { [K in HookEventName]?: HookDefinition[] },
    source: HooksConfigSource,
    {
      agentScope,
      sourceLabel = `${source} config`,
    }: { agentScope?: string; sourceLabel?: string } = {},
  ): void {
    for (const [eventName, definitions] of Object.entries(hooksConfig)) {
      if (HOOKS_CONFIG_FIELDS.includes(eventName)) {
        continue;
      }

      if (!this.isValidEventName(eventName)) {
        // Match Unicode code points so the limit cannot split a surrogate pair.
        // Unicode コードポイント単位でマッチさせ、文字数制限でサロゲートペアが分断されないようにする。
        // 【補足】正規表現の `u` フラグでコードポイント単位、`s` フラグで `.` が改行にもマッチする。
        // 制御文字/ANSI エスケープを除去した上で 60 文字に切り詰め、ログ汚染や端末操作を防いでいる。
        const displayEvent = stripAnsiAndControl(eventName).replace(
          /^(.{60}).+/su,
          '$1...',
        );
        this.warn(
          `Hook event "${displayEvent}" from ${sourceLabel} is not supported and was skipped.`,
        );
        continue;
      }

      const location = `for ${eventName} from ${sourceLabel}`;
      if (!Array.isArray(definitions)) {
        this.warn(`Hooks ${location} must be a list and were skipped.`);
        continue;
      }

      for (const [index, definition] of definitions.entries()) {
        this.processHookDefinition(
          definition,
          eventName,
          source,
          `entry #${index + 1} ${location}`,
          agentScope,
        );
      }
    }
  }

  /**
   * Process a single hook definition
   * （単一のフック定義を処理する）
   *
   * 【補足】設定ファイルは JSON 由来で型が保証されないため、型上は HookDefinition でも
   * 実行時に null・非オブジェクト・hooks が配列でない等をチェックしている。
   */
  private processHookDefinition(
    definition: HookDefinition,
    eventName: HookEventName,
    source: HooksConfigSource,
    location: string,
    agentScope?: string,
  ): void {
    if (
      !definition ||
      typeof definition !== 'object' ||
      !Array.isArray(definition.hooks)
    ) {
      this.warn(`Hook ${location} has no "hooks" list and was skipped.`);
      return;
    }

    for (const [index, hookConfig] of definition.hooks.entries()) {
      const where = `Hook #${index + 1} in ${location}`;
      if (!hookConfig || typeof hookConfig !== 'object') {
        this.warn(`${where} must be an object and was skipped.`);
        continue;
      }
      if (!this.validateHookConfig(hookConfig, where)) continue;

      const hookIdentity = this.getHookIdentity({ config: hookConfig });
      const hookName = this.getHookName({ config: hookConfig });

      // Check for duplicate hooks. `agentScope` participates in the key so
      // a per-agent hook does not get swallowed when an identical
      // session/user/project hook already exists, and so two concurrent
      // subagents declaring the same hook each keep their own copy.
      //
      // 日本語
      // 重複フックを確認する。`agentScope` をキーに含めることで、同一の session/user/project フックが
      // 既にあってもエージェント単位のフックが吸収されず、また同じフックを宣言する 2 つの並行
      // サブエージェントがそれぞれ自分のコピーを保持できる。
      const isDuplicate = this.entries.some(
        (existing) =>
          existing.eventName === eventName &&
          existing.source === source &&
          existing.agentScope === agentScope &&
          this.getHookIdentity(existing) === hookIdentity &&
          existing.matcher === definition.matcher &&
          existing.sequential === definition.sequential,
      );
      if (isDuplicate) {
        debugLogger.debug(
          `Skipping duplicate hook "${hookName}" for ${eventName} from ${source}`,
        );
        continue;
      }

      // Add source to hook config (only for command and http hooks)
      // フック設定にソースを付与する（command と http フックのみ）
      // 【注意: 実装との差異】条件は `type !== 'function'` なので、実際には prompt フックにも source が付く。
      // 【補足】設定オブジェクト自体を書き換えている点に注意（型上は source? を持つ command/http 用）。
      // 【推測】HookConfig 単体からも出所を辿れるようにするため。現状、core 内で config.source を
      // 読む箇所は見当たらず、実行計画では HookExecutionPlan.hookSources（hookPlanner.ts）が使われる。
      if (hookConfig.type !== 'function') {
        (hookConfig as { source?: HooksConfigSource }).source = source;
      }

      this.entries.push({
        config: hookConfig,
        source,
        eventName,
        matcher: definition.matcher,
        sequential: definition.sequential,
        enabled: true,
        // 【補足】条件付きスプレッド。agentScope があるときだけプロパティを追加し、
        // 無いときは「undefined 値のプロパティ」すら作らない（`'agentScope' in entry` が false のまま）。
        ...(agentScope !== undefined ? { agentScope } : {}),
      });
    }
  }

  /**
   * Validate a hook configuration
   * （フック設定を検証する）
   *
   * 【補足】検証手順:
   * 1. type が command / http / function / prompt のいずれかであること。
   * 2. type ごとの必須フィールド（command→command, http→url, prompt→prompt）があること。
   * 3. function 型は callback が関数であること。
   * 4. 未対応の `args` を持つ command 型は不可。
   * 5. Qwen Code が未対応のフィールド（onFailure, asyncRewake, if, once。【推測】Claude Code のフック仕様由来）は、
   *    既定値（no-op）以外が設定されていれば警告だけ出して読み込みは続行する
   *    （http 型の once は例外的に警告しない）。
   * false を返すとそのフックはスキップされる。
   */
  private validateHookConfig(config: HookConfig, where: string): boolean {
    const raw = config as unknown as Record<string, unknown>;
    if (
      !config.type ||
      !['command', 'http', 'function', 'prompt'].includes(config.type)
    ) {
      this.warn(
        `${where} has a missing or unsupported "type" and was skipped.`,
      );
      return false;
    }

    const requiredField = { command: 'command', http: 'url', prompt: 'prompt' }[
      config.type as 'command' | 'http' | 'prompt'
    ];
    if (requiredField && !raw[requiredField]) {
      this.warn(`${where} has no "${requiredField}" and was skipped.`);
      return false;
    }

    if (config.type === 'function' && typeof config.callback !== 'function') {
      this.warn(`${where} has no valid "callback" and was skipped.`);
      return false;
    }

    if (hasUnsupportedCommandHookArgs(raw)) {
      this.warn(
        `${where} uses "args", which Qwen Code does not support yet, and was skipped.`,
      );
      return false;
    }

    const ignored = Object.entries({
      onFailure: undefined,
      asyncRewake: false,
      if: '',
      once: false,
    })
      .filter(
        ([field, noOp]) =>
          raw[field] !== undefined &&
          raw[field] !== noOp &&
          !(field === 'once' && config.type === 'http'),
      )
      .map(([field]) => `"${field}"`);
    if (ignored.length > 0) {
      this.warn(
        `${where} sets ${ignored.join(', ')}, which Qwen Code does not support yet; ignored.`,
      );
    }

    return true;
  }

  // 【補足】警告をデバッグログと UI 向けフィードバックの両方に出す。
  private warn(message: string): void {
    debugLogger.warn(message);
    this.feedbackEmitter?.emitFeedback('warning', message);
  }

  /**
   * Check if an event name is valid
   * （イベント名が有効か確認する）
   *
   * 【補足】戻り値の `eventName is HookEventName` は型ガード（type guard）。true を返した分岐では
   * 呼び出し側で eventName が string から HookEventName 型に絞り込まれる（Java の instanceof パターンに近い）。
   */
  private isValidEventName(eventName: string): eventName is HookEventName {
    const validEventNames: string[] = Object.values(HookEventName);
    return validEventNames.includes(eventName);
  }

  /**
   * Get source priority (lower number = higher priority)
   * （ソースの優先度を取得する。数値が小さいほど優先度が高い）
   *
   * 【補足】Session ソース（addAgentHooks で追加されたサブエージェント用フック）は default に
   * 落ちて 999、つまり最後に並ぶ。
   */
  private getSourcePriority(source: HooksConfigSource): number {
    switch (source) {
      case HooksConfigSource.Project:
        return 1;
      case HooksConfigSource.User:
        return 2;
      case HooksConfigSource.System:
        return 3;
      case HooksConfigSource.Extensions:
        return 4;
      default:
        return 999;
    }
  }
}
