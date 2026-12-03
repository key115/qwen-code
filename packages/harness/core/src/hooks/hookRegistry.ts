/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: すべてのフック定義を集めて検証・保持する HookRegistry。
// 読み込み元（ConfigSource）: プロジェクト設定 settings.json / settings.local.json、ユーザー設定、
// --settings フラグ、有効なプラグイン、ゴール（goal）機能の内部フック、組み込みプラグイン（builtin plugin）、
// そして実行時に登録される Runtime フックやエージェント単位のセッションフック。
// HookSystem（hookSystem.ts）が生成・初期化し、HookPlanner（hookPlanner.ts）が getHooksForEvent() 等で
// 「このイベントで動かすフック」を問い合わせる。不正な定義は捨てて loadErrors に記録し、
// 診断情報（HookDiagnostic）として UI 等に表示できるようにする。

import {
  createHookConfigurationRef,
  getPluginHookRef,
} from './hookConfigurationRef.js';
import type { HookDiagnostic } from './hookDiagnostics.js';

import type { BuiltinHookDefinition } from '../builtin-plugins/types.js';
import type { Config } from '../config/config.js';
import {
  HookEventName,
  HookType,
  isHookEventName,
  ConfigSource,
  HOOKS_CONFIG_FIELDS,
  getHookDisplayText,
  type CommandHookConfig,
  type HookAction,
  type HookDefinition,
  type HookConfig,
  type RuntimeHookConfig,
} from './types.js';
import { buildPluginId } from '../plugins/pluginIdentifier.js';
import { getGoalHooksConfiguration } from '../goal/registerGoalHooks.js';
import { runLogger } from '../utils/runLogger.js';
import { coreEvents } from '../utils/events.js';
import {
  emitLoadErrorSummary,
  type ConfigLoadError,
} from '../utils/configLoadError.js';

/**
 * Hook registry entry with source information
 *
 * 日本語
 * 読み込み元（source）情報付きのフックレジストリのエントリ。
 * 【補足】matcher はツール名等で対象を絞る条件（例: "Bash"、"Edit|Write"）、sequential は同じグループ内の
 * フックを並列でなく順番に実行するかどうか。
 */
export interface HookRegistryEntry {
  config: HookConfig;
  source: ConfigSource;
  eventName: HookEventName;
  matcher?: string;
  sequential?: boolean;
  /** When true, this hook runs in the background without blocking （true ならこのフックはバックグラウンドで実行され、処理を止めない） */
  async?: boolean;
  enabled: boolean;
}

// 【補足】組み込みプラグインが提供するフック定義（型が緩い）を、検証しつつ正式な HookConfig に変換する。
// 戻り値は「HookConfig（成功）」か「エラーメッセージ文字列（失敗）」のユニオン型で、呼び出し側
// （processHooksFromConfig()）は typeof で判定する。Java なら例外や Result 型を使うところ。
// - type: 'runtime' … JS 関数（action）を直接実行するフック。command は持てない。
//   runAfterCancellation: 'completed-file-write' は「中断後でもファイル書き込みが完了していれば実行する」指定で、
//   PostToolUse のときだけ許される。
// - type 未指定 / 'command' … シェルコマンドを実行するフック。action は持てない。
// `...(cond ? { k: v } : {})` は値があるときだけプロパティを含めるスプレッド構文。
// `satisfies X` は「X 型に適合することを検査するが、推論された型はそのまま保つ」TypeScript の演算子。
function toBuiltinHookConfig(
  contribution: BuiltinHookDefinition,
): HookConfig | string {
  const hook = contribution as {
    type?: unknown;
    command?: unknown;
    name?: unknown;
    action?: unknown;
    timeout?: unknown;
    async?: unknown;
    statusMessage?: unknown;
    env?: unknown;
    if?: unknown;
    args?: unknown;
    shell?: unknown;
    once?: unknown;
    asyncRewake?: unknown;
    rewakeMessage?: unknown;
    rewakeSummary?: unknown;
    runAfterCancellation?: unknown;
  };

  if (hook.type === 'runtime') {
    if (hook.command !== undefined) {
      return 'Runtime hook cannot define command';
    }
    if (typeof hook.name !== 'string' || !hook.name) {
      return 'Runtime hook missing name field';
    }
    if (typeof hook.action !== 'function') {
      return 'Runtime hook missing action function';
    }
    const internal =
      'internal' in contribution && contribution.internal === true;
    const runAfterCancellation = hook.runAfterCancellation;
    if (
      runAfterCancellation !== undefined &&
      runAfterCancellation !== 'completed-file-write'
    ) {
      return 'Runtime hook has invalid runAfterCancellation value';
    }
    if (
      runAfterCancellation === 'completed-file-write' &&
      contribution.event !== HookEventName.PostToolUse
    ) {
      return 'Runtime hook runAfterCancellation requires PostToolUse';
    }
    return {
      type: HookType.Runtime,
      name: hook.name,
      action: hook.action as HookAction,
      ...(internal ? { internal: true } : {}),
      ...(runAfterCancellation === 'completed-file-write'
        ? { runAfterCancellation }
        : {}),
      ...(typeof hook.timeout === 'number' ? { timeout: hook.timeout } : {}),
      ...(typeof hook.statusMessage === 'string'
        ? { statusMessage: hook.statusMessage }
        : {}),
    } satisfies RuntimeHookConfig;
  }

  if (hook.type !== undefined && hook.type !== 'command') {
    return `Unsupported builtin hook type: ${String(hook.type)}`;
  }
  if (typeof hook.command !== 'string' || !hook.command) {
    return 'Command hook missing command field';
  }
  if (hook.action !== undefined) {
    return 'Command hook cannot define action';
  }
  if (
    hook.env !== undefined &&
    typeof hook.env !== 'function' &&
    (!hook.env || typeof hook.env !== 'object' || Array.isArray(hook.env))
  ) {
    return 'Command hook env must be an object or function';
  }

  return {
    type: HookType.Command,
    command: hook.command,
    ...(hook.if !== undefined ? { if: hook.if as string } : {}),
    ...(hook.args !== undefined ? { args: hook.args as string[] } : {}),
    ...(hook.shell !== undefined
      ? { shell: hook.shell as 'bash' | 'powershell' }
      : {}),
    ...(typeof hook.timeout === 'number' ? { timeout: hook.timeout } : {}),
    ...(typeof hook.async === 'boolean' ? { async: hook.async } : {}),
    ...(typeof hook.once === 'boolean' ? { once: hook.once } : {}),
    ...(typeof hook.asyncRewake === 'boolean'
      ? { asyncRewake: hook.asyncRewake }
      : {}),
    ...(hook.rewakeMessage !== undefined
      ? { rewakeMessage: hook.rewakeMessage as string }
      : {}),
    ...(hook.rewakeSummary !== undefined
      ? { rewakeSummary: hook.rewakeSummary as string }
      : {}),
    ...(typeof hook.statusMessage === 'string'
      ? { statusMessage: hook.statusMessage }
      : {}),
    ...(hook.env !== undefined
      ? { env: hook.env as CommandHookConfig['env'] }
      : {}),
  } satisfies CommandHookConfig;
}

/**
 * Hook registry that loads and validates hook definitions from multiple sources
 *
 * 日本語
 * 複数の読み込み元からフック定義を読み込み、検証するフックレジストリ。
 */
export class HookRegistry {
  private readonly config: Config;
  private entries: HookRegistryEntry[] = [];
  /** Per-agent session hooks, keyed by agentId. Cleared when the agent finishes. （エージェント単位のセッションフック。agentId がキー。エージェント終了時に消去される） */
  // 【補足】キーの例: サブエージェントの ID、インラインスキルは "skill:<名前>"、フォーク実行のスキルは "skill:<名前>:fork"。
  private sessionHooks: Map<string, HookRegistryEntry[]> = new Map();
  /** Errors accumulated during the most recent initialize() call （直近の initialize() 呼び出し中に蓄積されたエラー） */
  // 【補足】target は設定ファイル内の位置（イベント名・グループ番号・フック番号）。診断表示でフックを特定するのに使う。
  private loadErrors: Array<
    ConfigLoadError & {
      diagnostic: HookDiagnostic;
      target?: {
        source: ConfigSource;
        event: string;
        groupIndex: number;
        hookIndex: number;
      };
    }
  > = [];

  constructor(config: Config) {
    this.config = config;
  }

  /**
   * Get load errors collected during the most recent initialize() call.
   *
   * 日本語
   * 直近の initialize() で収集した読み込みエラーを返す。
   * 【補足】分割代入の残余（`...error`）で内部用の diagnostic / target を取り除き、公開用の形にしている。
   */
  getLoadErrors(): readonly ConfigLoadError[] {
    return this.loadErrors.map(
      ({ diagnostic: _diagnostic, target: _target, ...error }) => error,
    );
  }

  // 【補足】読み込みエラーを診断情報として返す。resolveReference が渡されれば、設定上の位置から
  // フックの参照 ID（hook_ref）を解決し直して上書きする（呼び出し側が持つ正確な参照に合わせるため）。
  getDiagnostics(
    resolveReference?: (
      source: ConfigSource,
      event: string,
      groupIndex: number,
      hookIndex: number,
    ) => string | undefined,
  ): HookDiagnostic[] {
    return this.loadErrors.map(({ diagnostic, target }) => ({
      ...diagnostic,
      ...(target && resolveReference
        ? {
            hook_ref:
              resolveReference(
                target.source,
                target.event,
                target.groupIndex,
                target.hookIndex,
              ) ?? diagnostic.hook_ref,
          }
        : {}),
    }));
  }

  /**
   * Register a new hook programmatically
   *
   * 日本語
   * 新しいフックをプログラムから登録する。source の既定は Runtime。検証に失敗すると例外を投げる
   * （設定ファイル由来の場合と違い、呼び出し側のバグなので即座に知らせる）。
   */
  registerHook(
    config: HookConfig,
    eventName: HookEventName,
    options?: { matcher?: string; sequential?: boolean; source?: ConfigSource },
  ): void {
    const source = options?.source ?? ConfigSource.Runtime;

    const validationError = this.validateHookConfig(config, eventName, source);
    if (validationError !== null) {
      throw new Error(
        `Invalid hook configuration for ${eventName} from ${source}: ${validationError}`,
      );
    }

    this.entries.push({
      config,
      source,
      eventName,
      matcher: options?.matcher,
      sequential: options?.sequential,
      enabled: true,
    });
  }

  /**
   * Initialize the registry by processing hooks from config
   *
   * 日本語
   * 設定からフックを処理してレジストリを初期化する。
   * 【補足】再初期化（設定のリロード）にも使われる。プログラムから登録した Runtime フックだけを残し、
   * 設定由来のエントリとエラーを作り直す。
   */
  async initialize(opts: { emitToFeed?: boolean } = {}): Promise<void> {
    const { emitToFeed = true } = opts;
    const runtimeHooks = this.entries.filter(
      (entry) => entry.source === ConfigSource.Runtime,
    );
    this.entries = [...runtimeHooks];
    this.loadErrors = [];
    this.processHooksFromConfig();

    // Emit a summarized feed-stream warning for any load errors (only on initial load)
    // 読み込みエラーがあれば、要約した警告をフィード（UI のメッセージ欄）に出す（初回読み込み時のみ）
    if (emitToFeed) {
      emitLoadErrorSummary(this.loadErrors, 'hook', (severity, message) =>
        coreEvents.emitFeedback(severity, message),
      );
    }

    runLogger.debug(
      `Hook registry initialized with ${this.entries.length} hook entries`,
    );
  }

  /**
   * Get all hook entries for a specific event
   *
   * 日本語
   * 指定したイベントの（有効な）フックエントリをすべて返す。読み込み元の優先度順に並べる。
   * 【補足】主に hookPlanner.ts が実行計画の作成時に呼ぶ。セッションフックはここには含まれない。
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
   *
   * 日本語
   * 登録済みのフックをすべて返す（内部配列を守るためコピーを返す）。
   */
  getAllHooks(): HookRegistryEntry[] {
    return [...this.entries];
  }

  /**
   * Remove entries matching the given hook name from the in-memory registry.
   * Returns the number of entries removed.
   *
   * 日本語
   * 指定したフック名（表示用テキスト）に一致するエントリをメモリ上のレジストリから削除する。
   * 削除したエントリ数を返す。設定ファイルは変更しない。
   */
  removeEntry(hookName: string): number {
    const before = this.entries.length;
    this.entries = this.entries.filter(
      (entry) => getHookDisplayText(entry.config) !== hookName,
    );
    const removed = before - this.entries.length;

    if (removed > 0) {
      runLogger.log(
        `Removed ${removed} hook entry(ies) matching "${hookName}"`,
      );
    } else {
      runLogger.warn(`No hooks found matching "${hookName}" for removal`);
    }

    return removed;
  }

  /**
   * Register a session-scoped hook for a specific agent.
   * Session hooks are active only while the agent is running and are
   * cleared via {@link clearSessionHooks} when the agent finishes.
   *
   * 日本語
   * 特定のエージェント用にセッションスコープのフックを登録する。
   * セッションフックはそのエージェントの実行中だけ有効で、終了時に {@link clearSessionHooks} で消去される。
   */
  registerSessionHook(
    agentId: string,
    config: HookConfig,
    eventName: HookEventName,
    options?: { matcher?: string; sequential?: boolean },
  ): void {
    const entry: HookRegistryEntry = {
      config,
      source: ConfigSource.Runtime,
      eventName,
      matcher: options?.matcher,
      sequential: options?.sequential,
      enabled: true,
    };
    const existing = this.sessionHooks.get(agentId) || [];
    existing.push(entry);
    this.sessionHooks.set(agentId, existing);

    runLogger.debug(
      `Registered session hook for agent "${agentId}" on event "${eventName}"`,
    );
  }

  /**
   * Remove all session hooks registered for the given agent.
   *
   * 日本語
   * 指定したエージェントに登録されたセッションフックをすべて削除する。
   */
  clearSessionHooks(agentId: string): void {
    const count = this.sessionHooks.get(agentId)?.length ?? 0;
    this.sessionHooks.delete(agentId);
    if (count > 0) {
      runLogger.debug(
        `Cleared ${count} session hook(s) for agent "${agentId}"`,
      );
    }
  }

  /**
   * Remove a specific session hook entry for the given agent.
   * Used by the `once` mechanism to remove a hook after its first execution.
   * Returns true if a hook was found and removed.
   *
   * 日本語
   * 指定したエージェントのセッションフックのうち、特定の 1 件を削除する。
   * `once`（初回実行後に削除）の仕組みで使われる。見つかって削除できたら true を返す。
   * 【補足】比較は `===` によるオブジェクト参照の同一性（Java の == と同じ）で、内容の等価性ではない。
   */
  removeSessionHook(agentId: string, config: HookConfig): boolean {
    const entries = this.sessionHooks.get(agentId);
    if (!entries) return false;

    const idx = entries.findIndex((e) => e.config === config);
    if (idx === -1) return false;

    const removed = entries[idx];
    entries.splice(idx, 1);
    runLogger.debug(
      `Removed once-hook for agent "${agentId}" on event "${removed.eventName}"`,
    );
    return true;
  }

  /**
   * Remove session hook entries matching the given config (by reference)
   * across all inline skill buckets ("skill:<name>", without ":fork").
   *
   * Inline skill hooks fire in the main agent context, which carries no
   * agentId, so the `once` mechanism cannot address them through
   * {@link removeSessionHook}. This method covers that case.
   * Returns true if at least one entry was removed.
   *
   * 日本語
   * 与えられた config と（参照で）一致するセッションフックを、すべてのインラインスキルのバケット
   * （"skill:<名前>"、":fork" なし）から削除する。
   * インラインスキルのフックは agentId を持たないメインエージェントの文脈で発火するため、`once` の仕組みは
   * {@link removeSessionHook} で対象を指定できない。このメソッドはそのケースを扱う。
   * 1 件以上削除したら true を返す。
   */
  removeInlineSkillSessionHooks(config: HookConfig): boolean {
    let removed = false;
    for (const [id, entries] of this.sessionHooks) {
      if (!id.startsWith('skill:') || id.endsWith(':fork')) continue;

      const before = entries.length;
      const remaining = entries.filter((e) => e.config !== config);
      if (remaining.length === before) continue;

      removed = true;
      if (remaining.length === 0) {
        this.sessionHooks.delete(id);
      } else {
        this.sessionHooks.set(id, remaining);
      }
      runLogger.debug(
        `Removed ${before - remaining.length} once-hook(s) for "${id}"`,
      );
    }
    return removed;
  }

  /**
   * Get session hooks for a specific agent and event.
   *
   * 日本語
   * 特定のエージェントとイベントに対応するセッションフックを返す。
   */
  getSessionHooksForEvent(
    agentId: string,
    eventName: HookEventName,
  ): HookRegistryEntry[] {
    return (this.sessionHooks.get(agentId) || []).filter(
      (e) => e.eventName === eventName && e.enabled,
    );
  }

  /**
   * Get session hooks from all active inline skills for a given event.
   * Inline skill hooks are registered under "skill:<name>" (without ":fork").
   * Called by the planner when the main agent (no agentId) executes tools.
   *
   * 日本語
   * 指定イベントについて、有効なすべてのインラインスキルのセッションフックを返す。
   * インラインスキルのフックは "skill:<名前>"（":fork" なし）で登録されている。
   * メインエージェント（agentId なし）がツールを実行するときにプランナーから呼ばれる。
   * 【補足】":fork" はスキルを別エージェントとして分岐実行する場合で、そちらは agentId 経由で扱われる。
   */
  getInlineSkillSessionHooksForEvent(
    eventName: HookEventName,
  ): HookRegistryEntry[] {
    const results: HookRegistryEntry[] = [];
    for (const [id, entries] of this.sessionHooks) {
      if (id.startsWith('skill:') && !id.endsWith(':fork')) {
        for (const e of entries) {
          if (e.eventName === eventName && e.enabled) {
            results.push(e);
          }
        }
      }
    }
    return results;
  }

  /**
   * Process hooks from the config that was already loaded by the CLI.
   * Each source (project, local, user, extensions) is processed separately
   * to preserve the correct ConfigSource tagging.
   *
   * 日本語
   * CLI がすでに読み込んだ設定からフックを処理する。
   * 正しい ConfigSource のタグ付けを保つため、各読み込み元（project, local, user, extensions）を個別に処理する。
   * 【補足】処理順: 1) プロジェクト 2) ローカル 3) ユーザー 4) --settings フラグ 5) プラグイン
   * 6) ゴールループ用の内部フック 7) 組み込みプラグインのフック。実行順は後で getSourcePriority() で並べ直す。
   * プロジェクト系（1, 2）は第 3 引数 requiresTrust=true で、信頼されていないフォルダーでは読み込まない
   * （clone しただけのリポジトリの設定で任意コマンドが実行される攻撃を防ぐため）。
   */
  private processHooksFromConfig(): void {
    // 1) Project hooks (workspace settings.json)
    // 1) プロジェクトのフック（ワークスペースの settings.json）
    this.loadHooksFromSource(
      this.config.getProjectHooks(),
      ConfigSource.Project,
      true,
    );

    // 2) Local hooks (workspace settings.local.json)
    // 2) ローカルのフック（ワークスペースの settings.local.json）
    this.loadHooksFromSource(
      this.config.getLocalHooks(),
      ConfigSource.Local,
      true,
    );

    // 3) User hooks (user settings)
    // 3) ユーザーのフック（ユーザー設定）
    this.loadHooksFromSource(
      this.config.getUserHooks(),
      ConfigSource.User,
      false,
    );

    // 4) Flag hooks (--settings CLI flag)
    // 4) フラグのフック（CLI の --settings フラグ）
    this.loadHooksFromSource(
      this.config.getFlagHooks(),
      ConfigSource.Flag,
      false, // requiresTrust = false: user explicitly opted in via --settings （ユーザーが --settings で明示的に指定したので信頼チェック不要）
    );

    // 5) Plugin hooks
    // 5) プラグインのフック（--setting-sources で plugin が許可されている場合のみ）
    if (!this.config.isSettingSourceAllowed('plugin')) {
      runLogger.log(
        'Plugin hooks skipped: source "plugin" not in --setting-sources',
      );
    } else {
      const plugins = this.config.getEnabledPlugins();
      for (const plugin of plugins) {
        if (plugin.hooksConfig) {
          this.processHooksConfiguration(
            plugin.hooksConfig,
            ConfigSource.Plugins,
            {
              pluginRoot: plugin.path,
              pluginId: buildPluginId(plugin.name, plugin.source),
            },
          );
        }
      }
    }

    // 6) Goal-loop runtime hooks (first-party, always mounted; the hook
    //    itself no-ops when no goal exists on disk)
    // 6) ゴールループ（goal-loop）の実行時フック（自社製で常に組み込まれる。ディスク上にゴールが
    //    無ければフック自体は何もしない）
    this.processHooksConfiguration(
      getGoalHooksConfiguration(this.config) ?? {},
      ConfigSource.System,
    );

    // 【補足】7) 組み込みプラグインのフック。準備完了（isReady）のときだけ取得し、イベント名が不正なものや
    // 変換に失敗したものは警告ログを出して飛ばす。コマンドフックには builtinPlugin: true の印を付ける。
    const builtinContributions = this.config.getBuiltinPluginContributions();
    const contributionContext = {
      getSettings: () => this.config.getSettings(),
    };
    for (const contribution of builtinContributions?.isReady()
      ? builtinContributions.getHooks(contributionContext)
      : []) {
      const { event, matcher, sequential, pluginRoot, pluginId } = contribution;
      if (!isHookEventName(event)) {
        runLogger.warn(`[builtin-plugins] Unsupported hook event: ${event}`);
        continue;
      }
      const hookConfig = toBuiltinHookConfig(contribution);
      if (typeof hookConfig === 'string') {
        runLogger.warn(
          `[builtin-plugins] Invalid hook for ${event}: ${hookConfig}`,
        );
        continue;
      }
      this.processHooksConfiguration(
        {
          [event]: [
            {
              matcher,
              sequential,
              hooks: [
                hookConfig.type === HookType.Command
                  ? { ...hookConfig, builtinPlugin: true }
                  : hookConfig,
              ],
            },
          ],
        },
        ConfigSource.System,
        pluginRoot && pluginId ? { pluginRoot, pluginId } : undefined,
      );
    }
  }

  /**
   * Loads hooks from a single config source, applying --setting-sources
   * filtering and folder trust checks.
   *
   * 日本語
   * 1 つの設定の読み込み元からフックを読み込む。--setting-sources による絞り込みと、
   * フォルダーの信頼（folder trust）チェックを適用する。
   * 【補足】`{ [K in HookEventName]?: HookDefinition[] }` は「HookEventName の各値をキーに持つ（省略可能な）
   * オブジェクト」を表すマップ型（mapped type）。
   */
  private loadHooksFromSource(
    hooks: { [K in HookEventName]?: HookDefinition[] } | undefined,
    source: ConfigSource,
    requiresTrust: boolean,
  ): void {
    if (!hooks) return;
    const label = source.charAt(0).toUpperCase() + source.slice(1);
    if (!this.config.isSettingSourceAllowed(source)) {
      runLogger.log(`${label} hooks skipped: not in --setting-sources`);
      return;
    }
    if (requiresTrust && !this.config.isTrustedFolder()) {
      runLogger.warn(
        `${label} hooks disabled because the folder is not trusted.`,
      );
      return;
    }
    this.processHooksConfiguration(hooks, source);
  }

  /**
   * Process hooks configuration and add entries
   *
   * 日本語
   * フック設定（イベント名 → 定義グループの配列）を処理してエントリを追加する。
   * 【補足】HOOKS_CONFIG_FIELDS に含まれるキー（フック定義ではない設定項目）は飛ばす。
   * 不正なイベント名や配列でない定義は loadErrors に記録してスキップする。
   */
  private processHooksConfiguration(
    hooksConfig: { [K in HookEventName]?: HookDefinition[] },
    source: ConfigSource,
    pluginContext?: { pluginRoot: string; pluginId: string },
  ): void {
    for (const [eventName, definitions] of Object.entries(hooksConfig)) {
      if (HOOKS_CONFIG_FIELDS.includes(eventName)) {
        continue;
      }

      if (!this.isValidEventName(eventName)) {
        const msg = `Invalid hook event name: "${eventName}" from ${source} config. Skipping.`;
        this.loadErrors.push({
          filePath: `${source} config`,
          message: msg,
          diagnostic: {
            code: 'hook_validation_error',
            event: eventName,
            message: 'Invalid hook event name.',
          },
          configType: 'hook',
          source,
        });
        continue;
      }

      const typedEventName = eventName;

      if (!Array.isArray(definitions)) {
        const msg = `Hook definitions for event "${eventName}" from source "${source}" is not an array. Skipping.`;
        this.loadErrors.push({
          filePath: `${source} config`,
          message: msg,
          diagnostic: {
            code: 'hook_validation_error',
            event: eventName,
            message: 'Hook definitions must be an array.',
          },
          configType: 'hook',
          source,
        });
        continue;
      }

      for (const [groupIndex, definition] of definitions.entries()) {
        this.processHookDefinition(
          definition,
          typedEventName,
          source,
          groupIndex,
          pluginContext,
        );
      }
    }
  }

  /**
   * Process a single hook definition
   *
   * 日本語
   * 1 つのフック定義（matcher と hooks 配列を持つグループ）を処理する。
   */
  private processHookDefinition(
    definition: HookDefinition,
    eventName: HookEventName,
    source: ConfigSource,
    groupIndex: number,
    pluginContext?: { pluginRoot: string; pluginId: string },
  ): void {
    if (
      !definition ||
      typeof definition !== 'object' ||
      !Array.isArray(definition.hooks)
    ) {
      const msg = `Discarding invalid hook definition for ${eventName} from ${source}: missing or invalid "hooks" array.`;
      this.loadErrors.push({
        filePath: `${source} config`,
        message: msg,
        diagnostic: {
          code: 'hook_validation_error',
          event: eventName,
          field: 'hooks',
          message: 'Missing or invalid hooks array.',
        },
        configType: 'hook',
        source,
      });
      return;
    }

    for (const [hookIndex, hookConfig] of definition.hooks.entries()) {
      if (
        hookConfig &&
        typeof hookConfig === 'object' &&
        this.validateHookConfig(hookConfig, eventName, source) === null
      ) {
        // Add source to hook config
        // フック設定に読み込み元（source）を書き込む
        hookConfig.source = source;

        // Inject plugin context into command hooks so it flows through
        // planner → executor → runner without changing intermediate signatures.
        // コマンドフックにプラグインの情報（ルートパスと ID）を注入する。これにより、途中の関数シグネチャを
        // 変えずに planner → executor → runner へと情報が流れる。
        // 【補足】hookRunner.ts はこれを使ってプラグインルートを環境変数としてフックに渡す。
        if (pluginContext && hookConfig.type === 'command') {
          hookConfig.pluginRoot = pluginContext.pluginRoot;
          hookConfig.pluginId = pluginContext.pluginId;
        }

        // Per-hook async override takes precedence over definition-level async.
        // Only CommandHookConfig has the per-hook `async` field.
        // フック単位の async 指定は、定義（グループ）単位の async より優先される。
        // フック単位の `async` フィールドを持つのは CommandHookConfig だけ。
        const perHookAsync =
          hookConfig.type === 'command' ? hookConfig.async : undefined;
        const effectiveAsync = perHookAsync ?? definition.async;

        this.entries.push({
          config: hookConfig,
          source,
          eventName,
          matcher: definition.matcher,
          sequential: definition.sequential,
          async: effectiveAsync,
          enabled: true,
        });
      } else {
        // Invalid hooks are logged and discarded here, they won't reach HookRunner
        // 不正なフックはここで記録して捨てる。HookRunner までは届かない。
        // 【補足】診断用に、プラグイン由来ならプラグインのフック参照、それ以外は settings 上の位置から参照 ID を作る。
        const reason =
          hookConfig && typeof hookConfig === 'object'
            ? this.validateHookConfig(hookConfig, eventName, source)
            : null;
        const msg = reason
          ? `Discarding invalid hook for ${eventName} from ${source}: ${reason}`
          : `Discarding invalid hook configuration for ${eventName} from ${source}.`;
        this.loadErrors.push({
          filePath: `${source} config`,
          message: msg,
          target: { source, event: eventName, groupIndex, hookIndex },
          diagnostic: {
            code: 'hook_validation_error',
            event: eventName,
            hook_ref:
              source === ConfigSource.Plugins
                ? getPluginHookRef(definition, hookIndex)
                : createHookConfigurationRef(
                    `settings:${source}`,
                    eventName,
                    groupIndex,
                    hookIndex,
                    hookConfig,
                  ),
            message: reason?.startsWith('Invalid hook type:')
              ? 'Invalid hook type.'
              : (reason ?? 'Invalid hook configuration.'),
          },
          configType: 'hook',
          source,
        });
      }
    }
  }

  /**
   * Validate a hook configuration.
   * Returns null if valid, or a string describing the validation error.
   *
   * 日本語
   * フック設定を検証する。正しければ null、そうでなければ検証エラーを説明する文字列を返す。
   * 【補足】種類（type）ごとの必須フィールド: command → command、runtime → name、http → url、
   * prompt/agent → prompt。引数名の先頭 `_` は「未使用」を示す慣習（lint の未使用警告を避ける）。
   */
  private validateHookConfig(
    config: HookConfig,
    _eventName: HookEventName,
    _source: ConfigSource,
  ): string | null {
    if (
      !config.type ||
      !Object.values(HookType).includes(config.type as HookType)
    ) {
      return `Invalid hook type: ${config.type}`;
    }

    if (config.type === 'command' && !config.command) {
      return `Command hook missing command field`;
    }

    if (config.type === 'command' && config.args !== undefined) {
      if (!Array.isArray(config.args)) {
        return `Command hook 'args' must be an array of strings`;
      }
      for (const arg of config.args) {
        if (typeof arg !== 'string') {
          return `Command hook 'args' must contain only strings`;
        }
      }
    }

    if (config.type === 'runtime' && !config.name) {
      return `Runtime hook missing name field`;
    }

    if (config.type === 'http' && !config.url) {
      return `HTTP hook missing url field`;
    }

    if (
      (config.type === 'prompt' || config.type === 'agent') &&
      !config.prompt
    ) {
      const label = config.type === 'prompt' ? 'Prompt' : 'Agent';
      return `${label} hook missing prompt field`;
    }

    return null;
  }

  /**
   * Check if an event name is valid
   *
   * 日本語
   * イベント名が正しいかを確認する。
   * 【補足】戻り値型 `eventName is HookEventName` は型ガード（type guard）。true を返した後の呼び出し側では
   * eventName が HookEventName 型として扱われる（Java の instanceof 後の自動キャストに近い）。
   */
  private isValidEventName(eventName: string): eventName is HookEventName {
    const validEventNames = Object.values(HookEventName);

    return validEventNames.includes(eventName as HookEventName);
  }

  /**
   * Get source priority (lower number = higher priority)
   *
   * 日本語
   * 読み込み元の優先度を返す（数値が小さいほど優先度が高い）。
   * 【補足】getHooksForEvent() の並び順に使われる。Runtime > Flag > Project > Local > User > System > Plugins。
   */
  private getSourcePriority(source: ConfigSource): number {
    switch (source) {
      case ConfigSource.Runtime:
        return 0; // Highest （最も優先される）
      case ConfigSource.Flag:
        return 0.5;
      case ConfigSource.Project:
        return 1;
      case ConfigSource.Local:
        return 1.5;
      case ConfigSource.User:
        return 2;
      case ConfigSource.System:
        return 3;
      case ConfigSource.Plugins:
        return 4;
      default:
        return 999;
    }
  }
}
