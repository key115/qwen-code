/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: フック機能全体の入口（facade）となる HookSystem クラス。
// config/config.ts が `new HookSystem(this)` でセッションごとに 1 つ生成し、config.getHookSystem() で
// 各所（ツール実行、エージェントループ、圧縮、通知、権限確認など）から参照される。
// 内部構成:
//   HookRegistry    … 設定・プラグイン・セッションから集めたフック定義の保持
//   HookPlanner     … イベントに一致するフックを選び実行計画を作る
//   HookRunner      … コマンド/HTTP/プロンプト等の各フックを実際に実行する
//   HookAggregator  … 複数フックの結果を 1 つにまとめる
//   HookEventHandler… 上記を使って各イベント（PreToolUse, SessionStart …）を発火する
// HookSystem の fireXxxEvent() 群は多くが HookEventHandler への薄い委譲で、
// タイムアウトの付与や結果の取り出しなど呼び出し側の都合を吸収している。

import { CoreEvent, coreEvents } from '../utils/events.js';
import type { Config } from '../config/config.js';
import { HookRegistry, type HookRegistryEntry } from './hookRegistry.js';
import { HookRunner } from './hookRunner.js';
import type { ImagePrepareRequest } from './imagePrepare.js';
import type {
  HookRequestAttribution,
  SkillHookContext,
  SubagentHookContext,
} from './types.js';
import {
  HookAggregator,
  EMPTY_FAILED_HOOK_RESULT,
  buildPreToolUseDenyResult,
  type AggregatedHookResult,
} from './hookAggregator.js';
import { HookPlanner } from './hookPlanner.js';
import { HookEventHandler } from './hookEventHandler.js';
import { runLogger } from '../utils/runLogger.js';
import { backgroundContinuationRegistry } from '../tasks/background-continuation-registry.js';
import { initAutoDream } from '../services/autoDream/index.js';
import { createFileChangedWatcher } from './fileChangedWatcher.js';
import {
  NotificationType,
  type SessionStartSource,
  type SetupTrigger,
  type SessionEndReason,
  type PreCompactTrigger,
  type DefaultHookOutput,
  type McpToolContext,
  type HookConfig,
  HookEventName,
  type ConfigSource,
  type ConfigChangeSource,
  type InstructionsLoadReason,
  type FileChangeEventType,
  type ElicitationAction,
  type StopFailureErrorType,
  type StopFailureOptions,
  type PermissionSuggestion,
  type PostToolUseInput,
  type QueryEndReason,
} from './types.js';

/**
 * Main hook system that coordinates all hook-related functionality
 *
 * 日本語
 * フック関連のすべての機能を取りまとめるメインのフックシステム。
 */

/**
 * SessionEnd hook timeout bounds. Clamps so that shutdown
 * waits at least 1.5s (best-effort cleanup) but never more than 60s (UX bound),
 * regardless of what a hook declares in its `timeout` field.
 *
 * 日本語
 * SessionEnd フックのタイムアウトの上下限。フックが `timeout` フィールドに何を宣言していても、
 * 終了処理では最低 1.5 秒（ベストエフォートの後片付け用）は待ち、最大でも 60 秒（UX 上の上限）を
 * 超えないように丸める（clamp する）。
 * 【補足】QUERY_END_* は QueryEnd（1 回の問い合わせ終了）フック用の同様の上下限（5〜15 秒）。
 */
const SESSION_END_HOOK_TIMEOUT_MIN_MS = 1500;
const SESSION_END_HOOK_TIMEOUT_MAX_MS = 60_000;
const QUERY_END_HOOK_TIMEOUT_MIN_MS = 5_000;
const QUERY_END_HOOK_TIMEOUT_MAX_MS = 15_000;

export class HookSystem {
  private static readonly runnerFactories: Array<{
    factory: (config: Config) => HookRunner;
  }> = [];

  // 【補足】static フィールドはクラス全体で共有（Java の static と同じ）。CLI 側
  // （packages/cli/src/framework/appFramework.ts）がホスト固有の HookRunner 実装を差し込むために使う。
  // 最後に登録されたファクトリが優先され、戻り値の関数を呼ぶと登録を解除できる。
  /** Install the runner for future sessions in this application process. （このアプリケーションプロセスで今後作られるセッション用の HookRunner を差し込む） */
  static setRunnerFactory(factory: (config: Config) => HookRunner): () => void {
    const registration = { factory };
    this.runnerFactories.push(registration);
    return () => {
      const index = this.runnerFactories.indexOf(registration);
      if (index !== -1) this.runnerFactories.splice(index, 1);
    };
  }

  // 【補足】画像をモデル送信前に加工させる ImagePrepare イベント（imagePrepare.ts の prepareImageBlocks() から呼ばれる）。
  async fireImagePrepareEvent(input: ImagePrepareRequest, signal?: AbortSignal) {
    return this.hookEventHandler.fireImagePrepareEvent(input, signal);
  }

  // 【補足】FileChanged フック用のファイル監視。cwdRevision は cwd 変更のたびに増える世代番号で、
  // 非同期に返ってきた古い CwdChanged フックの結果を捨てるために使う。
  private readonly fileWatcher = createFileChangedWatcher();
  private cwdRevision = 0;
  private watcherCwd?: string;
  private disposed = false;
  private readonly config: Config;
  private readonly hookRegistry: HookRegistry;
  private readonly hookRunner: HookRunner;
  private readonly hookAggregator: HookAggregator;
  private readonly hookPlanner: HookPlanner;
  private readonly hookEventHandler: HookEventHandler;

  // 【補足】各コンポーネントを組み立てる（Java の手動 DI に近い）。setRunnerFactory() で登録があればそれを使う。
  constructor(config: Config) {
    this.config = config;
    this.hookRegistry = new HookRegistry(config);
    const factory = HookSystem.runnerFactories.at(-1)?.factory;
    this.hookRunner = factory ? factory(config) : new HookRunner(config);
    this.hookAggregator = new HookAggregator();
    this.hookPlanner = new HookPlanner(this.hookRegistry);
    this.hookEventHandler = new HookEventHandler(
      config,
      this.hookPlanner,
      this.hookRunner,
      this.hookAggregator,
      this.hookRegistry,
    );
  }

  /**
   * Initialize the hook system
   *
   * 日本語
   * フックシステムを初期化する。
   * 【補足】設定からフックを読み込み → 診断情報変更イベントを通知 → autoDream 初期化 → FileChanged 監視開始。
   * レジストリ初期化の await 中に dispose() された場合はそこで打ち切る。
   */
  async initialize(opts?: { emitToFeed?: boolean }): Promise<void> {
    await this.hookRegistry.initialize(opts);
    if (this.disposed) return;
    coreEvents.emit(CoreEvent.HookDiagnosticsChanged, {
      sessionId: this.config.getSessionId(),
    });
    initAutoDream(this.config);
    runLogger.debug('Hook system initialized successfully');

    // Start watching files referenced by FileChanged hook matchers
    // FileChanged フックの matcher が参照するファイルの監視を開始する
    try {
      this.fileWatcher.initializeFileChangedWatcher(
        this.watcherCwd ?? this.config.getWorkingDir(),
        this.hookRegistry,
        this.hookEventHandler,
      );
    } catch (error) {
      runLogger.debug('[HookSystem] Failed to initialize file watcher:', error);
    }
  }

  /**
   * Dispose hook system resources (file watcher, etc.)
   *
   * 日本語
   * フックシステムのリソース（ファイル監視など）を解放する。二重呼び出しは無視する。
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cwdRevision++;
    this.fileWatcher.disposeFileChangedWatcher();
  }

  // 【補足】ファイル監視の基準ディレクトリを変更する。世代番号を進め、進行中の CwdChanged 結果を無効にする。
  updateFileWatcherCwd(cwd: string): void {
    if (this.disposed) return;
    this.cwdRevision++;
    this.watcherCwd = cwd;
    this.fileWatcher.updateFileWatcherCwd(cwd);
  }

  /** Update dynamic watch paths for this session only. （このセッションに限って動的な監視パスを更新する） */
  updateFileWatcherPaths(paths: string[]): void {
    if (this.disposed) return;
    this.fileWatcher.updateWatchPaths(paths);
  }

  // 【補足】作業ディレクトリ（cwd）が変わったときのコールバック。config/config.ts や utils/workspaceTransition.ts が
  // シェル実行（utils/Shell.ts）の cwd 変更通知として登録する。アロー関数のプロパティにしているのは、
  // コールバックとして渡しても this が HookSystem に固定されるため（通常メソッドだと this が外れる）。
  // 処理: 監視の基準を同期的に移す → CwdChanged フックを非同期で発火（void で待たない）→
  // 結果の watchPaths があれば監視パスを更新。ただしその間に別の cwd 変更や dispose があれば結果を捨てる。
  /** Rebase synchronously; ignore late hook output after another change or disposal. （基準の移し替えは同期で行い、別の変更や破棄の後に遅れて届いたフック出力は無視する） */
  readonly onCwdChanged = (oldCwd: string, newCwd: string): void => {
    if (this.disposed || oldCwd === newCwd) return;
    this.updateFileWatcherCwd(newCwd);
    const revision = this.cwdRevision;
    void this.fireCwdChangedEvent(oldCwd, newCwd)
      .then((result) => {
        if (this.disposed || revision !== this.cwdRevision) return;
        const paths = result?.finalOutput?.hookSpecificOutput?.['watchPaths'];
        if (Array.isArray(paths))
          this.updateFileWatcherPaths(paths as string[]);
      })
      .catch((error) => {
        runLogger.debug('[HookSystem] CwdChanged hook failed:', error);
      });
  };

  /**
   * Get the hook event bus for firing events
   *
   * 日本語
   * イベント発火用のフックイベントバス（HookEventHandler）を返す。
   */
  getEventHandler(): HookEventHandler {
    return this.hookEventHandler;
  }

  /**
   * Get the Config bound to this hook system.
   *
   * 日本語
   * このフックシステムに紐づく Config を返す。
   */
  getConfig(): Config {
    return this.config;
  }

  /**
   * Drain all accumulated async hook context strings.
   *
   * Call this before the next model turn to retrieve any context that
   * background (async) hooks produced since the last drain.
   * Returns `undefined` if no async hooks completed.
   *
   * 日本語
   * 蓄積された非同期フックのコンテキスト文字列をすべて取り出す（取り出したものは消える）。
   * 次のモデルターンの前に呼び、前回取り出して以降にバックグラウンド（async）フックが生成した
   * コンテキストを回収する。完了した非同期フックが無ければ `undefined` を返す。
   */
  drainPendingAsyncContext(): string | undefined {
    return this.hookEventHandler.drainPendingAsyncContext();
  }

  /**
   * Get hook registry for management operations
   *
   * 日本語
   * 管理操作（一覧表示・有効/無効の切り替えなど）用にフックレジストリを返す。
   */
  getRegistry(): HookRegistry {
    return this.hookRegistry;
  }

  /**
   * Get load errors collected during the most recent initialize() call.
   *
   * 日本語
   * 直近の initialize() 呼び出しで収集した読み込みエラーを返す。
   * 【補足】戻り値型の `import('...').ConfigLoadError` は、import 文を書かずに型だけを参照する TypeScript の書き方。
   */
  getLoadErrors(): ReadonlyArray<
    import('../utils/configLoadError.js').ConfigLoadError
  > {
    return this.hookRegistry.getLoadErrors();
  }

  /**
   * Remove a hook from the in-memory registry by name.
   * Returns the number of entries removed.
   *
   * 日本語
   * メモリ上のレジストリから名前でフックを削除する。削除したエントリ数を返す。
   */
  removeEntry(hookName: string): number {
    return this.hookRegistry.removeEntry(hookName);
  }

  /**
   * Get all registered hooks for display/management
   *
   * 日本語
   * 表示・管理用に、登録済みのすべてのフックを返す。
   */
  getAllHooks(): HookRegistryEntry[] {
    return this.hookRegistry.getAllHooks();
  }

  /**
   * Register a new hook programmatically
   *
   * 日本語
   * 新しいフックをプログラムから登録する（設定ファイル経由ではなく SDK 等から）。
   */
  registerHook(
    config: HookConfig,
    eventName: HookEventName,
    options?: { matcher?: string; sequential?: boolean; source?: ConfigSource },
  ): void {
    this.hookRegistry.registerHook(config, eventName, options);
  }

  /**
   * Refresh the file changed watcher to pick up newly registered hooks.
   * Call this after registering FileChanged hooks at runtime (e.g. SDK hooks).
   *
   * 日本語
   * 新たに登録されたフックを反映するため、ファイル変更監視を更新する。
   * 実行時に FileChanged フックを登録した後（例: SDK からのフック）に呼ぶこと。
   */
  refreshFileWatcher(): void {
    this.fileWatcher.refreshFileChangedWatcher();
  }

  /**
   * Register a session-scoped hook for a specific agent.
   * Delegates to {@link HookRegistry.registerSessionHook}.
   *
   * 日本語
   * 特定のエージェント用に、セッションスコープのフックを登録する。
   * {@link HookRegistry.registerSessionHook} に委譲する。
   * 【補足】サブエージェントやスキルのフロントマターで定義されたフックが、そのエージェントの実行中だけ有効になる。
   */
  registerSessionHook(
    agentId: string,
    config: HookConfig,
    eventName: HookEventName,
    options?: { matcher?: string; sequential?: boolean },
  ): void {
    this.hookRegistry.registerSessionHook(agentId, config, eventName, options);
  }

  /**
   * Clear all session-scoped hooks for a specific agent.
   * Should be called in the agent's finally block.
   *
   * 日本語
   * 特定のエージェントのセッションスコープのフックをすべて消去する。
   * エージェント実行の finally ブロックで呼ぶべきもの（例外時もフックが残らないように）。
   */
  clearSessionHooks(agentId: string): void {
    this.hookRegistry.clearSessionHooks(agentId);
  }

  /**
   * Remove inline skill session hooks matching the given config (by
   * reference) across all skill buckets. Used by the `once` mechanism for
   * hooks that fire in the main agent context, which carries no agentId.
   *
   * 日本語
   * 与えられた config と（参照が）一致するインラインスキルのセッションフックを、全スキルのバケットから削除する。
   * `once`（1 回だけ実行）の仕組みで使われる。対象は、agentId を持たないメインエージェントの文脈で
   * 発火するフック。
   */
  removeInlineSkillSessionHooks(config: HookConfig): boolean {
    return this.hookRegistry.removeInlineSkillSessionHooks(config);
  }

  /**
   * Fire hook events directly
   *
   * 日本語
   * ここから下は、各フックイベントを直接発火するメソッド群。
   * 【補足】多くは HookEventHandler に委譲し、呼び出し側が使いやすい形（finalOutput だけ、など）に変換して返す。
   * fireSessionStartEvent はセッション開始（起動・再開・/clear・圧縮後）に呼ばれ、フックが追加した
   * コンテキストなどを含む集約済み出力を返す。
   */
  async fireSessionStartEvent(
    source: SessionStartSource,
    model?: string,
    signal?: AbortSignal,
  ): Promise<DefaultHookOutput | undefined> {
    const result = await this.hookEventHandler.fireSessionStartEvent(
      source,
      model,
      signal,
    );
    return result.finalOutput;
  }

  async fireSetupEvent(
    trigger: SetupTrigger,
    signal?: AbortSignal,
  ): Promise<DefaultHookOutput | undefined> {
    const result = await this.hookEventHandler.fireSetupEvent(trigger, signal);
    return result.finalOutput;
  }

  // 【補足】セッション終了時の SessionEnd フック。処理:
  // 1. 理由（reason）とフック設定からタイムアウトを計算し、AbortSignal.timeout() で時限シグナルを作る。
  // 2. 呼び出し元の signal があれば AbortSignal.any() で合成（どちらかが中断されれば中断）。
  // 3. 失敗してもシャットダウンを妨げないよう、例外は握りつぶして EMPTY_FAILED_HOOK_RESULT を返す。
  // 4. finally で、このセッションが所有するバックグラウンド継続タスクの登録を必ず消す。
  async fireSessionEndEvent(
    reason: SessionEndReason,
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult | undefined> {
    const sessionOwner = this.config.getBuiltinSessionContext();
    try {
      const computedTimeoutMs = this.getSessionEndTimeoutMs(reason);
      const timeoutSignal = AbortSignal.timeout(computedTimeoutMs);
      const combinedSignal = signal
        ? AbortSignal.any([signal, timeoutSignal])
        : timeoutSignal;

      return await this.hookEventHandler.fireSessionEndEvent(
        reason,
        combinedSignal,
      );
    } catch (error) {
      runLogger.debug(`SessionEndEvent failed for ${reason}:`, error);
      return EMPTY_FAILED_HOOK_RESULT;
    } finally {
      backgroundContinuationRegistry.clearOwner(sessionOwner);
    }
  }

  /**
   * Compute SessionEnd hook timeout, clamped to [1500ms, 60000ms].
   *
   * Honors each configured SessionEnd hook's `timeout` field as a hint for the
   * upper bound, but shutdown UX requires a hard cap so a slow hook cannot
   * stall exit.
   *
   * 日本語
   * SessionEnd フックのタイムアウトを計算し、[1500ms, 60000ms] の範囲に丸める。
   * 設定された各 SessionEnd フックの `timeout` フィールドは上限の目安として尊重するが、
   * 終了時の UX のためにハードな上限が必要（遅いフックが終了を止めてしまわないように）。
   * 【補足】フック設定の timeout は「秒」単位なので * 1000 してミリ秒に直している。
   * 例: timeout: 120 のフックがあっても 60 秒、フックに timeout 指定が無ければ 1.5 秒になる。
   */
  getSessionEndTimeoutMs(reason: SessionEndReason): number {
    const plan = this.hookPlanner.createExecutionPlan(
      HookEventName.SessionEnd,
      { trigger: reason },
      this.config.canRunAsyncRewakeHooks(),
    );

    let maxConfiguredMs = 0;
    const allConfigs = [
      ...(plan?.hookConfigs ?? []),
      ...(plan?.asyncHookConfigs ?? []),
    ];
    for (const config of allConfigs) {
      const t = config.timeout;
      if (typeof t === 'number' && t > 0 && t * 1000 > maxConfiguredMs) {
        maxConfiguredMs = t * 1000;
      }
    }

    return Math.max(
      SESSION_END_HOOK_TIMEOUT_MIN_MS,
      Math.min(maxConfiguredMs, SESSION_END_HOOK_TIMEOUT_MAX_MS),
    );
  }

  // 【補足】会話履歴の圧縮（compaction）直前に発火。フックは圧縮の指示を追加したり阻止したりできる。
  async firePreCompactEvent(
    trigger: PreCompactTrigger,
    customInstructions: string,
    signal?: AbortSignal,
    model?: string,
  ): Promise<AggregatedHookResult | undefined> {
    return this.hookEventHandler.firePreCompactEvent(
      trigger,
      customInstructions,
      signal,
      model,
    );
  }

  // 【補足】サブエージェント（Task ツール等で起動される子エージェント）の開始/終了時に発火する。
  async fireSubagentStartEvent(
    agentId: string,
    agentType: string,
    signal?: AbortSignal,
    model?: string,
  ): Promise<DefaultHookOutput | undefined> {
    const result = await this.hookEventHandler.fireSubagentStartEvent(
      agentId,
      agentType,
      signal,
      model,
    );
    return result.finalOutput;
  }

  async fireSubagentStopEvent(
    agentId: string,
    agentType: string,
    stopHookActive: boolean = false,
    agentTranscriptPath?: string,
    lastAssistantMessage?: string,
    signal?: AbortSignal,
    model?: string,
  ): Promise<AggregatedHookResult> {
    return this.hookEventHandler.fireSubagentStopEvent(
      agentId,
      agentType,
      stopHookActive,
      agentTranscriptPath,
      lastAssistantMessage,
      signal,
      model,
    );
  }

  // 【補足】ツール実行直前の PreToolUse フック（preToolUseEvaluation.ts から呼ばれる）。
  // 重要: フックシステム自体が例外を投げた場合は「拒否（deny）」として扱う（fail-closed）。
  // セキュリティ用途のフックが壊れているときにツールが素通りで実行されるのを防ぐための設計。
  async firePreToolUseEvent(
    toolName: string,
    toolInput: Record<string, unknown>,
    toolUseId: string,
    mcpContext?: McpToolContext,
    originalRequestName?: string,
    signal?: AbortSignal,
    model?: string,
    skillContext?: SkillHookContext,
  ): Promise<AggregatedHookResult> {
    try {
      return await this.hookEventHandler.firePreToolUseEvent(
        toolName,
        toolInput,
        toolUseId,
        mcpContext,
        originalRequestName,
        signal,
        model,
        skillContext,
      );
    } catch (error) {
      runLogger.error(`PreToolUseEvent failed for ${toolName}:`, error);
      return buildPreToolUseDenyResult(
        `PreToolUse hook system error: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  // 【補足】ツール実行成功後の PostToolUse フック。こちらは失敗しても実行済みの結果を守るため、
  // 例外時は EMPTY_FAILED_HOOK_RESULT を返して処理を続ける（PreToolUse とは逆の fail-open）。
  // `...(cond ? [x] : [])` はスプレッド構文で「値があるときだけ引数を 1 つ追加する」書き方。
  async firePostToolUseEvent(
    toolName: string,
    toolInput: Record<string, unknown>,
    toolResponse: unknown,
    toolUseId: string,
    mcpContext?: McpToolContext,
    originalRequestName?: string,
    signal?: AbortSignal,
    model?: string,
    fileWrite?: PostToolUseInput['file_write'],
    skillContext?: SkillHookContext,
    subagentContext?: SubagentHookContext,
    requestAttribution?: HookRequestAttribution,
  ): Promise<AggregatedHookResult> {
    try {
      return await this.hookEventHandler.firePostToolUseEvent(
        toolName,
        toolInput,
        toolResponse,
        toolUseId,
        mcpContext,
        originalRequestName,
        signal,
        model,
        fileWrite,
        skillContext,
        subagentContext,
        ...(requestAttribution ? [requestAttribution] : []),
      );
    } catch (error) {
      runLogger.debug(`PostToolUseEvent failed for ${toolName}:`, error);
      return EMPTY_FAILED_HOOK_RESULT;
    }
  }

  /**
   * Fire a generic Notification hook event for any NotificationType.
   * This enables hooks to react to idle prompts, auth success,
   * elicitation dialogs, and other notification scenarios.
   *
   * 日本語
   * 任意の NotificationType について、汎用の Notification フックイベントを発火する。
   * これによりフックは、入力待ち（アイドル）状態のプロンプト、認証成功、エリシテーション（elicitation、
   * MCP サーバーがユーザーへ追加入力を求めること）ダイアログなどの通知場面に反応できる。
   * 【補足】通知は補助的なものなので、失敗しても undefined を返すだけで呼び出し元に例外を伝えない。
   */
  async fireNotificationEvent(
    type: NotificationType,
    message: string,
    details: Record<string, unknown>,
    title?: string,
    signal?: AbortSignal,
  ): Promise<DefaultHookOutput | undefined> {
    try {
      const result = await this.hookEventHandler.fireNotificationEvent(
        type,
        message,
        details,
        title,
        signal,
      );
      return result.finalOutput;
    } catch (error) {
      runLogger.debug(`NotificationEvent (${type}) failed:`, error);
      return undefined;
    }
  }

  // 【補足】ツールが失敗（エラー・中断）したときのフック。isInterrupt はユーザー中断かどうか。
  // 【補足】HookEventHandler 側は引数順が異なる（isInterrupt が signal より前）ので、並べ替えて渡している。
  async firePostToolUseFailureEvent(
    toolName: string,
    toolInput: Record<string, unknown>,
    errorMessage: string,
    toolUseId: string,
    errorType?: string,
    mcpContext?: McpToolContext,
    originalRequestName?: string,
    signal?: AbortSignal,
    model?: string,
    skillContext?: SkillHookContext,
    isInterrupt?: boolean,
    subagentContext?: SubagentHookContext,
    requestAttribution?: HookRequestAttribution,
  ): Promise<AggregatedHookResult> {
    return this.hookEventHandler.firePostToolUseFailureEvent(
      toolName,
      toolInput,
      errorMessage,
      toolUseId,
      errorType,
      mcpContext,
      originalRequestName,
      isInterrupt,
      signal,
      model,
      skillContext,
      subagentContext,
      requestAttribution,
    );
  }

  // 【補足】圧縮完了後に発火。compactSummary は生成された要約文。
  async firePostCompactEvent(
    trigger: PreCompactTrigger,
    compactSummary: string,
    signal?: AbortSignal,
    model?: string,
  ): Promise<AggregatedHookResult> {
    return this.hookEventHandler.firePostCompactEvent(
      trigger,
      compactSummary,
      signal,
      model,
    );
  }

  /**
   * Fires the Stop event for the main agent loop, returning DefaultHookOutput
   * for stop/block/clearContext semantics. Accepts prompt and response context
   * so downstream hooks can inspect them.
   *
   * 日本語
   * メインのエージェントループ用に Stop イベントを発火し、停止/ブロック/コンテキスト消去
   * （clearContext）の意味を持つ出力を返す。プロンプトと応答のコンテキストを受け取り、
   * 後段のフックがそれらを参照できるようにする。
   * 【補足】Stop フックは「エージェントが応答を終えようとしたとき」に呼ばれ、block を返すと
   * 理由をモデルに渡して作業を続行させられる。stopHookActive は、Stop フックによる続行中かどうか
   * （無限ループ防止の判断材料としてフックに渡す）。
   */
  async fireStopEvent(
    prompt: string,
    response: string,
    stopHookActive: boolean = false,
    lifecycleContext?: {
      requestId?: string;
      parentRequestSetId?: string;
      parentBusinessInfo?: Readonly<
        import('../qoder/business-info.js').BusinessInfo
      >;
      customContext?: Readonly<Record<string, string>>;
    },
    signal?: AbortSignal,
    model?: string,
  ): Promise<AggregatedHookResult> {
    return this.hookEventHandler.fireStopEventWithContext(
      prompt,
      response,
      stopHookActive,
      lifecycleContext,
      signal,
      model,
    );
  }

  /**
   * QueryEnd owns one outer finishing deadline around the whole hook batch.
   * It must not undercut a hook's own declared timeout, but remains bounded by
   * the same 15-second maximum used by query lifecycle finalization.
   *
   * 日本語
   * QueryEnd はフック群全体を囲む外側の締め切りを 1 つだけ持つ。個々のフックが宣言した
   * タイムアウトより短くしてはならないが、問い合わせのライフサイクル終了処理と同じ最大 15 秒で頭打ちにする。
   * 【補足】結果は max(5 秒, 宣言の最大値) を 15 秒で切ったもの。reduce は配列を 1 つの値に畳み込む関数。
   */
  private getQueryEndTimeoutMs(): number {
    const declaredMs = this.hookRegistry
      .getHooksForEvent(HookEventName.QueryEnd)
      .reduce(
        (maximum, entry) =>
          Math.max(maximum, (entry.config.timeout ?? 0) * 1000),
        0,
      );
    return Math.min(
      QUERY_END_HOOK_TIMEOUT_MAX_MS,
      Math.max(QUERY_END_HOOK_TIMEOUT_MIN_MS, declaredMs),
    );
  }

  /** Fires notification-only QueryEnd hooks within the finishing deadline. （通知専用の QueryEnd フックを終了処理の締め切り内で発火する。結果は使わず、失敗は警告ログのみ） */
  async fireQueryEndEvent(
    requestSetId: string,
    businessId: string | undefined,
    model: string,
    reason: QueryEndReason,
    requestAttribution?: HookRequestAttribution,
  ): Promise<void> {
    try {
      await this.hookEventHandler.fireQueryEndEvent(
        requestSetId,
        businessId,
        model,
        reason,
        AbortSignal.timeout(this.getQueryEndTimeoutMs()),
        ...(requestAttribution ? [requestAttribution] : []),
      );
    } catch (error) {
      runLogger.warn(`QueryEnd hook failed for ${requestSetId}: ${error}`);
    }
  }

  /**
   * Fires the UserPromptSubmit event for the main agent loop, returning
   * DefaultHookOutput for stop/block/context injection semantics.
   *
   * 日本語
   * メインのエージェントループ用に UserPromptSubmit イベントを発火し、停止/ブロック/コンテキスト注入の
   * 意味を持つ出力を返す。
   * 【補足】ユーザーがプロンプトを送信した直後、モデルへ送る前に呼ばれる。フックは送信を拒否したり、
   * 追加コンテキスト（例: 現在のブランチ名）を差し込んだりできる。
   */
  async fireUserPromptSubmitEvent(
    prompt: string,
    signal?: AbortSignal,
    imageUrls?: readonly string[],
    requestSetId?: string,
    requestAttribution?: HookRequestAttribution,
  ): Promise<AggregatedHookResult> {
    const result = await this.hookEventHandler.fireUserPromptSubmitEvent(
      prompt,
      signal,
      imageUrls,
      requestSetId,
      ...(requestAttribution ? [requestAttribution] : []),
    );
    return result;
  }

  // 【補足】ここから下は、各種ライフサイクルイベント（設定変更、停止失敗、チームメイトのアイドル、
  // 指示ファイル（QWEN.md 等）読み込み、cwd/ファイル変更、worktree 作成/削除、エリシテーション、
  // タスク作成/完了、権限要求/拒否）を HookEventHandler にそのまま委譲する薄いラッパー。
  async fireConfigChangeEvent(
    source: ConfigChangeSource,
    filePath?: string,
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    return this.hookEventHandler.fireConfigChangeEvent(
      source,
      filePath,
      signal,
    );
  }

  async fireStopFailureEvent(
    error: StopFailureErrorType,
    options?: StopFailureOptions,
    signal?: AbortSignal,
    model?: string,
  ): Promise<AggregatedHookResult> {
    return this.hookEventHandler.fireStopFailureEvent(
      error,
      options,
      signal,
      model,
    );
  }

  async fireTeammateIdleEvent(
    teammateName: string,
    teamName?: string,
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    return this.hookEventHandler.fireTeammateIdleEvent(
      teammateName,
      teamName,
      signal,
    );
  }

  async fireInstructionsLoadedEvent(
    filePath: string,
    memoryType: string,
    loadReason: InstructionsLoadReason,
    options?: {
      globs?: string[];
      triggerFilePath?: string;
      parentFilePath?: string;
    },
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    return this.hookEventHandler.fireInstructionsLoadedEvent(
      filePath,
      memoryType,
      loadReason,
      options,
      signal,
    );
  }

  async fireCwdChangedEvent(
    oldCwd: string,
    newCwd: string,
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    return this.hookEventHandler.fireCwdChangedEvent(oldCwd, newCwd, signal);
  }

  async fireFileChangedEvent(
    filePath: string,
    event: FileChangeEventType,
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    return this.hookEventHandler.fireFileChangedEvent(filePath, event, signal);
  }

  async fireWorktreeCreateEvent(
    name: string,
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    return this.hookEventHandler.fireWorktreeCreateEvent(name, signal);
  }

  async fireWorktreeRemoveEvent(
    worktreePath: string,
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    return this.hookEventHandler.fireWorktreeRemoveEvent(worktreePath, signal);
  }

  async fireElicitationEvent(
    mcpServerName: string,
    message: string,
    options?: {
      mode?: string;
      url?: string;
      elicitationId?: string;
      requestedSchema?: Record<string, unknown>;
    },
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    // Also fire an ElicitationDialog notification so notification hooks can react
    // 通知フックも反応できるよう、ElicitationDialog 通知もあわせて発火する
    // 【補足】void は Promise を待たない（fire-and-forget）ことを明示する。`...(cond && {k: v})` は条件が真のときだけプロパティを追加する書き方。
    void this.fireNotificationEvent(
      NotificationType.ElicitationDialog,
      message,
      {
        mcpServerName,
        ...(options?.elicitationId && {
          elicitationId: options.elicitationId,
        }),
        ...(options?.mode && { mode: options.mode }),
      },
      undefined,
      signal,
    );

    return this.hookEventHandler.fireElicitationEvent(
      mcpServerName,
      message,
      options,
      signal,
    );
  }

  async fireElicitationResultEvent(
    mcpServerName: string,
    action: ElicitationAction,
    options?: {
      content?: Record<string, unknown>;
      mode?: string;
      elicitationId?: string;
    },
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    // Also fire an ElicitationResponse notification so notification hooks can react
    // 通知フックも反応できるよう、ElicitationResponse 通知もあわせて発火する（待たない）
    void this.fireNotificationEvent(
      NotificationType.ElicitationResponse,
      `Elicitation response for server "${mcpServerName}": ${action}`,
      {
        mcpServerName,
        action,
        ...(options?.elicitationId && { elicitationId: options.elicitationId }),
        ...(options?.mode && { mode: options.mode }),
      },
      undefined,
      signal,
    );

    return this.hookEventHandler.fireElicitationResultEvent(
      mcpServerName,
      action,
      options,
      signal,
    );
  }

  async fireTaskCreatedEvent(
    taskId: string,
    taskSubject: string,
    options?: {
      taskDescription?: string;
      teammateName?: string;
      teamName?: string;
    },
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    return this.hookEventHandler.fireTaskCreatedEvent(
      taskId,
      taskSubject,
      options,
      signal,
    );
  }

  async fireTaskCompletedEvent(
    taskId: string,
    taskSubject: string,
    options?: {
      taskDescription?: string;
      teammateName?: string;
      teamName?: string;
    },
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    return this.hookEventHandler.fireTaskCompletedEvent(
      taskId,
      taskSubject,
      options,
      signal,
    );
  }

  // 【補足】ツール実行の許可をユーザーに求める直前に発火。フックが allow/deny を返せば確認ダイアログを省略できる。
  async firePermissionRequestEvent(
    toolName: string,
    toolInput: Record<string, unknown>,
    permissionSuggestions?: PermissionSuggestion[],
    signal?: AbortSignal,
    model?: string,
  ): Promise<AggregatedHookResult> {
    return this.hookEventHandler.firePermissionRequestEvent(
      toolName,
      toolInput,
      permissionSuggestions,
      signal,
      model,
    );
  }

  async firePermissionDeniedEvent(
    toolName: string,
    toolInput: Record<string, unknown>,
    toolUseId: string,
    reason: string,
    signal?: AbortSignal,
    model?: string,
  ): Promise<AggregatedHookResult> {
    return this.hookEventHandler.firePermissionDeniedEvent(
      toolName,
      toolInput,
      toolUseId,
      reason,
      signal,
      model,
    );
  }
}
