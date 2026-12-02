/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: フック機能全体の司令塔（facade）である HookSystem クラスを定義する。
// 内部で HookRegistry（設定からのフック登録）、HookRunner（コマンド/HTTP/関数/プロンプト型の実行）、
// HookAggregator（複数フック結果の統合）、HookPlanner（実行計画の作成）、HookEventHandler（各イベントの
// 発火処理）、SessionHooksManager（セッションフック）を組み立て、外部には fireXxxEvent() 群と
// セッションフック/非同期フックの API を提供する。FileChanged フック用のファイル監視
// （FileChangedWatcher）の開始・停止・監視パス更新もここで管理する。
// 生成元: packages/core/src/config/config.ts（`new HookSystem(this, options?.managedHookDispatcher)`）。
// 利用先: core/client.ts、ツール実行系、CLI の UI など、`config.getHookSystem()` 経由で各所から呼ばれる。
// 【補足】managedDispatcher（ホスト型サーバー用の管理フック配送）が渡された場合は、ローカルの
// レジストリ初期化・ファイル監視を行わず、フック有無の判定もディスパッチャーへ委ねる。

import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { statSync } from 'node:fs';
import { splitListEntries } from './hook-matcher.js';
import type { Config } from '../config/config.js';
import { HookRegistry } from './hookRegistry.js';
import { HookRunner } from './hookRunner.js';
import { HookAggregator, type AggregatedHookResult } from './hookAggregator.js';
import { HookPlanner } from './hookPlanner.js';
import {
  HookEventHandler,
  type ManagedHookDispatcher,
} from './hookEventHandler.js';
import type { HookRegistryEntry } from './hookRegistry.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import type {
  ContextUsageData,
  DefaultHookOutput,
  HookPhase,
  FileChangeEvent,
  UserPromptSource,
} from './types.js';
import { createHookOutput, PermissionMode, HookEventName } from './types.js';
import type {
  SessionStartSource,
  SessionEndReason,
  AgentType,
  PostToolBatchToolCall,
  PreCompactTrigger,
  PostCompactTrigger,
  NotificationType,
  PermissionDeniedReason,
  PermissionSuggestion,
  FunctionHookCallback,
  CommandHookConfig,
  HttpHookConfig,
  PendingAsyncHook,
  PendingAsyncOutput,
  MessagesProvider,
  StopFailureErrorType,
  TodoItem,
  TodoStatus,
  InstructionMemoryType,
  InstructionLoadReason,
} from './types.js';
import { SessionHooksManager } from './sessionHooksManager.js';
import { resolveHookExecutionOwner } from './hook-execution-context.js';
import type { AsyncHookRegistry } from './asyncHookRegistry.js';
import { FileChangedWatcher } from './file-changed-watcher.js';
import { runWithHookExecutionOwner } from './hook-execution-context.js';
import { runWithInvocationContext } from '../utils/invocation-context.js';
import { promptIdContext } from '../utils/promptIdContext.js';

// Re-export MessagesProvider for external use
// 外部から使えるよう MessagesProvider を再エクスポートする
export type { MessagesProvider } from './types.js';

const debugLogger = createDebugLogger('TRUSTED_HOOKS');

/**
 * Main hook system that coordinates all hook-related functionality
 * （フック関連のすべての機能を取りまとめるメインのフックシステム）
 */

export class HookSystem {
  // 【補足】runtimeId: この HookSystem インスタンスを一意に識別する ID。フック実行の所有者
  // （owner）情報に含め、別ランタイム由来の実行と区別するために使う。
  readonly runtimeId: string = randomUUID();
  private readonly hookRegistry: HookRegistry;
  private readonly hookRunner: HookRunner;
  private readonly hookAggregator: HookAggregator;
  private readonly hookPlanner: HookPlanner;
  private readonly hookEventHandler: HookEventHandler;
  private readonly sessionHooksManager: SessionHooksManager;
  /** Optional provider for automatically fetching conversation history （会話履歴を自動取得するための任意のプロバイダー） */
  private messagesProvider?: MessagesProvider;
  // 【補足】ファイル監視関連の状態:
  //   - fileWatcher: FileChanged フック用の監視インスタンス（必要になったときに遅延生成）。
  //   - dynamicWatchPaths: SessionStart / FileChanged フックの出力 watchPaths で動的に指定された監視パス。
  //   - fileWatchingAllowed: initialize() で skipFileWatching が指定されなければ true。
  //   - fileWatchingSessionId: 監視が属しているセッション ID（セッションが変わったら監視を作り直す）。
  //   - fileWatchingEndedSession: SessionEnd 済みのセッション。次の SessionStart まで監視を再開させない。
  //   - fileWatcherClosing: 監視停止処理の Promise（停止完了を待つために連結していく）。
  //   - closed: close() 済みフラグ。configWarnings: 設定読み込み時の警告メッセージ（重複排除のため Set）。
  private fileWatcher?: FileChangedWatcher;
  private dynamicWatchPaths: string[] = [];
  private fileWatchingAllowed = false;
  private fileWatchingSessionId?: string;
  private fileWatchingEndedSession?: { sessionId: string };
  private fileWatcherClosing: Promise<void> = Promise.resolve();
  private closed = false;
  private readonly configWarnings = new Set<string>();

  constructor(
    private readonly config: Config,
    private readonly managedDispatcher?: ManagedHookDispatcher,
  ) {
    // Get allowed HTTP URLs from config
    // Config から HTTP フックの許可 URL を取得する
    const allowedHttpUrls = config.getAllowedHttpHookUrls();

    // Initialize components
    // 構成要素を初期化する
    this.hookRegistry = new HookRegistry(config, {
      emitFeedback: (_type, message) => this.configWarnings.add(message),
    });
    this.hookRunner = new HookRunner(allowedHttpUrls, config); // Pass config for prompt hooks （プロンプトフック用に config を渡す）
    this.hookAggregator = new HookAggregator();
    this.hookPlanner = new HookPlanner(this.hookRegistry);
    // 【補足】セッションフックが増減したら、現在のセッションに関するものに限りファイル監視対象を
    // バックグラウンドで再計算する（FileChanged のセッションフックが監視パスに影響するため）。
    this.sessionHooksManager = new SessionHooksManager((sessionId) => {
      if (sessionId === this.config.getSessionId())
        this.refreshFileWatchingInBackground();
    });
    this.hookEventHandler = new HookEventHandler(
      config,
      this.hookPlanner,
      this.hookRunner,
      this.hookAggregator,
      this.sessionHooksManager,
      undefined,
      this.runtimeId,
      this.managedDispatcher,
    );
  }

  /**
   * Initialize the hook system
   * （フックシステムを初期化する）
   * 【補足】設定ファイル・拡張機能からフックを読み込んでレジストリを構築し、FileChanged 用の
   * ファイル監視を開始する。managedDispatcher がある場合は何もしない。
   * skipFileWatching は初期化専用の Config 向け（例: cli の acp-integration/acpAgent.ts の
   * ブートストラップや commands/mcp/reconnect.ts が true を渡す）。
   */
  async initialize(options?: { skipFileWatching?: boolean }): Promise<void> {
    if (this.managedDispatcher) return;
    this.configWarnings.clear();
    await this.hookRegistry.initialize();
    this.fileWatchingAllowed = !options?.skipFileWatching;
    this.fileWatchingSessionId = this.config.getSessionId();
    await this.refreshFileWatching();
    debugLogger.debug('Hook system initialized successfully');
  }

  // 【補足】設定変更後にフック設定を読み直し、ファイル監視対象を更新する。
  async reload(): Promise<void> {
    if (this.managedDispatcher) return;
    this.configWarnings.clear();
    await this.hookRegistry.reloadConfiguredHooks();
    await this.refreshFileWatching();
    debugLogger.debug('Hook system reloaded successfully');
  }

  /** Hooks from settings and extensions that were skipped or partly ignored. （settings と拡張機能のフックのうち、スキップされた・一部無視されたものに関する警告） */
  getConfigWarnings(): string[] {
    return [...this.configWarnings];
  }

  /**
   * Set the messages provider for automatic conversation history passing
   * to function hooks during execution
   *
   * 日本語
   * 実行中に関数フックへ会話履歴を自動で渡すためのメッセージプロバイダーを設定する。
   */
  setMessagesProvider(provider: MessagesProvider): void {
    this.messagesProvider = provider;
    this.hookEventHandler.setMessagesProvider(provider);
  }

  /**
   * Get the current messages provider
   * （現在のメッセージプロバイダーを取得する）
   */
  getMessagesProvider(): MessagesProvider | undefined {
    return this.messagesProvider;
  }

  /**
   * Get the hook event bus for firing events
   * （イベント発火用のフックイベントバスを取得する）
   * 【補足】実体は HookEventHandler。HookSystem の fireXxx() を経由せず直接使う呼び出し元向け。
   */
  getEventHandler(): HookEventHandler {
    return this.hookEventHandler;
  }

  /**
   * Get hook registry for management operations
   * （管理操作用にフックレジストリを取得する）
   */
  getRegistry(): HookRegistry {
    return this.hookRegistry;
  }

  /**
   * Enable or disable a hook
   * （フックを有効化または無効化する）
   * 【補足】FileChanged フックの有効/無効は監視対象に影響するため、監視パスも再計算する。
   */
  setHookEnabled(hookName: string, enabled: boolean): void {
    this.hookRegistry.setHookEnabled(hookName, enabled);
    this.refreshFileWatchingInBackground();
  }

  // 【補足】HookSystem の終了処理。closed を立ててファイル監視を停止する（以後の監視再開を防ぐ）。
  async close(): Promise<void> {
    this.closed = true;
    await this.stopFileWatching();
  }

  // 【補足】ファイル監視を停止する。監視インスタンスを即座に切り離し、close() の完了は
  // fileWatcherClosing に連結して後から待てるようにする（停止が重なっても全部を待てる）。
  private stopFileWatching(): Promise<void> {
    this.fileWatchingSessionId = undefined;
    this.dynamicWatchPaths = [];
    const watcher = this.fileWatcher;
    this.fileWatcher = undefined;
    if (watcher) {
      this.fileWatcherClosing = Promise.all([
        this.fileWatcherClosing,
        watcher.close(),
      ]).then(() => undefined);
    }
    return this.fileWatcherClosing;
  }

  // 【補足】作業ディレクトリが変わったときに呼ばれ、相対ファイル名の監視対象を再解決する。
  async refreshFileWatchingForWorkingDirectory(): Promise<void> {
    await this.refreshFileWatching();
  }

  // 【補足】監視パスの再計算を待たずに起動する（fire-and-forget）。`void` 演算子で Promise を
  // 意図的に放置していることを示し、失敗は警告ログだけにとどめる。
  private refreshFileWatchingInBackground(): void {
    void this.refreshFileWatching().catch((error: unknown) => {
      debugLogger.warn(`Failed to update FileChanged watch paths: ${error}`);
    });
  }

  // 【補足】FileChanged フック用の監視対象を計算し直し、FileChangedWatcher に反映する中核処理。
  //   1. 監視が許可されていない・終了済み・セッション終了済みなら何もしない。
  //   2. 管理実行・リモート実行環境・シェルサンドボックス利用時は監視しない（ローカルのファイルを
  //      見ても意味が無い、または見るべきでないため【推測】）。
  //   3. セッションが切り替わっていたら古い監視を止めてから続行する。
  //   4. result（フック出力）に watchPaths があれば、絶対パスの配列に限り動的監視パスとして採用する。
  //   5. 信頼されたレジストリエントリとセッションエントリの matcher から、正規表現でない
  //      単純なファイル名（例: ".env|package.json"）を取り出し、作業ディレクトリ基準の絶対パスにする。
  //      存在するファイル、またはまだ存在しない（ENOENT）ものだけを静的監視対象とする。
  //   6. 該当フックが 1 つも無いか全フック無効なら監視パスは空にする。
  //   7. 監視パスがあり監視インスタンスが無ければ生成し、setPaths() で反映する。
  private async refreshFileWatching(
    result?: AggregatedHookResult,
    eventName?: HookEventName,
  ): Promise<void> {
    const sessionId = this.config.getSessionId();
    if (
      !this.fileWatchingAllowed ||
      this.closed ||
      this.fileWatchingEndedSession?.sessionId === sessionId
    )
      return;
    if (
      this.managedDispatcher ||
      this.config.getSessionExecutionEngine?.() === 'managed' ||
      this.config.getExecutionEnvironment?.() ||
      this.config.getShellExecutionSandbox?.()
    ) {
      return;
    }
    if (this.fileWatchingSessionId !== sessionId) {
      await this.stopFileWatching();
      if (
        this.closed ||
        sessionId !== this.config.getSessionId() ||
        this.fileWatchingEndedSession?.sessionId === sessionId
      )
        return;
      this.fileWatchingSessionId = sessionId;
    }
    for (const output of result?.allOutputs ?? []) {
      const specific = output.hookSpecificOutput;
      if (!specific || specific['hookEventName'] !== eventName) continue;
      const paths = specific['watchPaths'];
      if (paths === undefined) continue;
      if (
        !Array.isArray(paths) ||
        !paths.every(
          (value: unknown): value is string =>
            typeof value === 'string' && path.isAbsolute(value),
        )
      ) {
        debugLogger.warn('FileChanged watchPaths must be absolute paths');
        continue;
      }
      this.dynamicWatchPaths = paths;
    }
    const entries = this.hookRegistry
      .getHooksForEvent(HookEventName.FileChanged)
      .filter(
        (entry) =>
          entry.agentScope === undefined && (entry.isSourceTrusted?.() ?? true),
      );
    const sessionEntries = this.sessionHooksManager
      .getHooksForEvent(this.config.getSessionId(), HookEventName.FileChanged)
      .filter((entry) => !entry.trustGated || this.config.isTrustedFolder());
    const staticFiles = [...entries, ...sessionEntries].flatMap((entry) =>
      (/^[\^(]/.test((entry.matcher ?? '').trimStart())
        ? []
        : splitListEntries(entry.matcher ?? '')
      )
        .map((filename) => filename.trim())
        .filter(
          (filename) =>
            filename !== '' &&
            !/[\\^$|?*+()[\]{}]/.test(filename) &&
            path.basename(filename) === filename &&
            filename !== '.' &&
            filename !== '..',
        )
        .map((filename) => path.resolve(this.config.getWorkingDir(), filename))
        .filter((filename) => {
          try {
            return statSync(filename).isFile();
          } catch (error) {
            return (error as NodeJS.ErrnoException).code === 'ENOENT';
          }
        }),
    );
    const paths =
      this.config.getDisableAllHooks?.() ||
      entries.length + sessionEntries.length === 0
        ? []
        : [...this.dynamicWatchPaths, ...staticFiles];
    // 【補足】owner は監視コールバック内でフックを実行する際の所有者情報。Object.freeze で不変にする。
    // コールバックでは呼び出し文脈（invocation context / promptId）を切り離した上で
    // runWithHookExecutionOwner により所有者を設定し、セッションが変わっていれば発火しない。
    if (!this.fileWatcher && paths.length > 0) {
      const owner = Object.freeze({
        runtimeId: this.runtimeId,
        sessionId: this.config.getSessionId(),
        agentId: null,
      });
      this.fileWatcher = new FileChangedWatcher((filePath, event, signal) =>
        runWithInvocationContext(undefined, () =>
          promptIdContext.exit(() =>
            runWithHookExecutionOwner(owner, async () => {
              if (owner.sessionId !== this.config.getSessionId()) return;
              await this.fireFileChangedEvent(filePath, event, signal);
            }),
          ),
        ),
      );
    }
    const dynamicPaths = new Set(
      this.dynamicWatchPaths.map((file) => path.resolve(file)),
    );
    await this.fileWatcher?.setPaths(
      paths,
      staticFiles.filter((file) => !dynamicPaths.has(file)),
    );
  }

  // 【補足】FileChanged イベントを発火し、結果の watchPaths を監視対象へ反映する。
  // 呼び出し元: 上の FileChangedWatcher のコールバック。
  async fireFileChangedEvent(
    filePath: string,
    event: FileChangeEvent,
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    const sessionId = this.config.getSessionId();
    const result = await this.hookEventHandler.fireFileChangedEvent(
      filePath,
      event,
      signal,
    );
    if (!signal?.aborted && sessionId === this.config.getSessionId()) {
      await this.refreshFileWatching(result, HookEventName.FileChanged);
    }
    return result;
  }

  /**
   * Get all registered hooks for display/management
   * （表示・管理用に、登録済みのすべてのフックを取得する）
   * 【補足】hooks-listing.ts の buildHooksListing() から使われる。
   */
  getAllHooks(): HookRegistryEntry[] {
    return this.hookRegistry.getAllHooks();
  }

  /**
   * Check if there are any enabled hooks registered for a specific event.
   * This is a fast-path check to avoid expensive MessageBus round-trips
   * when no hooks are configured for a given event.
   *
   * 日本語
   * 特定のイベントに対して有効なフックが登録されているかを確認する。
   * あるイベントにフックが 1 つも設定されていないときに、コストの高い MessageBus の往復を
   * 避けるための高速経路のチェックである。
   * 【補足】レジストリ（設定由来）にあれば true、無ければセッションフックを確認する。
   */
  hasHooksForEvent(eventName: string, sessionId?: string): boolean {
    if (this.managedDispatcher)
      return this.managedDispatcher.hasHooksForEvent(eventName);
    const event = eventName as HookEventName;
    if (this.hookRegistry.getHooksForEvent(event).length > 0) return true;
    return this.sessionHooksManager.hasHooksForEvent(event, sessionId);
  }

  // 【補足】指定ツール名にマッチするフックが実際にあるか（イベント登録だけでなくマッチャーまで
  // 評価する）を判定する。セッションフックのうち信頼ゲート付きのものは、フォルダーが明示的に
  // 信頼されている場合だけ数える。core/llm-chat.ts で、PreToolUse / PermissionRequest フックが
  // ツール引数（読み取り先パス）を書き換えた可能性があるかを判定するために使われる。
  hasHooksMatchingTool(
    eventName: string,
    toolName: string,
    sessionId?: string,
  ): boolean {
    if (this.managedDispatcher)
      return this.managedDispatcher.hasHooksForEvent(eventName);
    const event = eventName as HookEventName;
    const owner = resolveHookExecutionOwner(
      this.runtimeId,
      sessionId ?? this.config.getSessionId(),
    );
    return Boolean(
      this.hookPlanner.createExecutionPlan(event, { toolName }, owner)
        ?.hookConfigs.length ||
        this.sessionHooksManager
          .getMatchingHooks(owner.sessionId, event, toolName)
          .some(
            (entry) =>
              !entry.trustGated || this.config.isExplicitlyTrustedFolder(),
          ),
    );
  }

  // 【補足】管理フックディスパッチャー（ホスト型サーバー）経由で動作しているか。
  isManaged(): boolean {
    return this.managedDispatcher !== undefined;
  }

  // 【補足】以下の fireXxxEvent() 群は、ほぼ HookEventHandler への委譲である。多くは集約結果の
  // finalOutput を createHookOutput() でイベント種別ごとの出力クラス（DefaultHookOutput の派生）に
  // 包んで返し、フックが何も出力しなければ undefined を返す。Stop 系・Todo 系などは集約結果
  // （AggregatedHookResult）をそのまま返す。
  // UserPromptSubmit: ユーザーがプロンプトを送信した直後（モデル送信前）に発火。ブロックや
  // 追加コンテキストの注入ができる。
  async fireUserPromptSubmitEvent(
    prompt: string,
    signal?: AbortSignal,
    submittedPrompt?: string,
    source?: UserPromptSource,
  ): Promise<DefaultHookOutput | undefined> {
    const result = await this.hookEventHandler.fireUserPromptSubmitEvent(
      prompt,
      signal,
      submittedPrompt,
      source,
    );
    return result.finalOutput
      ? createHookOutput('UserPromptSubmit', result.finalOutput)
      : undefined;
  }

  // 【補足】InstructionsLoaded: QWEN.md 等の指示ファイルが読み込まれたときに発火（情報通知のみ）。
  // instructionsLoadedCallback.ts から呼ばれる。
  async fireInstructionsLoadedEvent(
    filePath: string,
    memoryType: InstructionMemoryType,
    loadReason: InstructionLoadReason,
    options: {
      triggerFilePath?: string;
      parentFilePath?: string;
    } = {},
    signal?: AbortSignal,
  ): Promise<DefaultHookOutput | undefined> {
    const result = await this.hookEventHandler.fireInstructionsLoadedEvent(
      filePath,
      memoryType,
      loadReason,
      options,
      signal,
    );
    return result.finalOutput
      ? createHookOutput('InstructionsLoaded', result.finalOutput)
      : undefined;
  }

  /**
   * Fire a UserPromptExpansion event after a slash command returns a prompt and
   * before that expanded prompt is submitted to the model.
   *
   * 日本語
   * スラッシュコマンドがプロンプトを返した後、その展開済みプロンプトがモデルへ送信される前に
   * UserPromptExpansion イベントを発火する。
   */
  async fireUserPromptExpansionEvent(
    commandName: string,
    commandArgs: string,
    prompt: string,
    signal?: AbortSignal,
  ): Promise<DefaultHookOutput | undefined> {
    const result = await this.hookEventHandler.fireUserPromptExpansionEvent(
      commandName,
      commandArgs,
      prompt,
      signal,
    );
    return result.finalOutput
      ? createHookOutput('UserPromptExpansion', result.finalOutput)
      : undefined;
  }

  // 【補足】Stop: メインエージェントが応答を終えようとするときに発火。フックがブロックすると
  // モデルに続行させられる（stopHookActive は、既に Stop フックによる継続中かどうか）。
  // 連続ブロック回数の上限は stopHookCap.ts を参照。
  async fireStopEvent(
    stopHookActive: boolean = false,
    lastAssistantMessage: string = '',
    contextUsage?: ContextUsageData,
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    return this.hookEventHandler.fireStopEvent(
      stopHookActive,
      lastAssistantMessage,
      contextUsage,
      signal,
    );
  }

  /**
   * Fire a MessageDisplay event - called repeatedly as the assistant's reply streams
   * （MessageDisplay イベントを発火する — アシスタントの応答がストリーミングされる間、繰り返し呼ばれる）
   */
  async fireMessageDisplayEvent(
    messageId: string,
    displayedText: string,
    isFinal: boolean,
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    return this.hookEventHandler.fireMessageDisplayEvent(
      messageId,
      displayedText,
      isFinal,
      signal,
    );
  }

  // 【補足】SessionStart: セッション開始時（新規・再開・クリア後など）に発火。
  // 手順: (1) 別セッションの監視が残っていれば止める → (2) 停止完了を待つ → (3) 待つ間に
  // close やセッション切り替え・終了が起きていたら中止 → (4) フック実行 → (5) 状態が変わっていなければ
  // 「終了済み」状態を解除して監視を再開し、出力の watchPaths を反映する。
  // await を挟むたびに状態を再確認しているのは、非同期処理の間に別の処理が状態を変え得るため
  // （競合状態 / race condition 対策）。
  async fireSessionStartEvent(
    source: SessionStartSource,
    model: string,
    permissionMode?: PermissionMode,
    agentType?: AgentType,
    signal?: AbortSignal,
  ): Promise<DefaultHookOutput | undefined> {
    const sessionId = this.config.getSessionId();
    const endedSession = this.fileWatchingEndedSession;
    if (
      this.fileWatchingSessionId !== undefined &&
      this.fileWatchingSessionId !== sessionId
    ) {
      await this.stopFileWatching();
    }
    await this.fileWatcherClosing;
    if (
      this.closed ||
      sessionId !== this.config.getSessionId() ||
      this.fileWatchingEndedSession !== endedSession
    )
      return undefined;
    const result = await this.hookEventHandler.fireSessionStartEvent(
      source,
      model,
      permissionMode,
      agentType,
      signal,
    );
    if (
      !signal?.aborted &&
      !this.closed &&
      sessionId === this.config.getSessionId() &&
      this.fileWatchingEndedSession === endedSession
    ) {
      this.fileWatchingEndedSession = undefined;
      this.fileWatchingAllowed = true;
      this.fileWatchingSessionId = sessionId;
      await this.refreshFileWatching(result, HookEventName.SessionStart);
    }
    return result.finalOutput
      ? createHookOutput('SessionStart', result.finalOutput)
      : undefined;
  }

  // 【補足】SessionEnd: セッション終了時に発火。終了済みとして記録し、フック実行とファイル監視の
  // 停止を並行して進め（両方の Promise を先に作ってから await）、両方の完了を待つ。
  async fireSessionEndEvent(
    reason: SessionEndReason,
    signal?: AbortSignal,
  ): Promise<DefaultHookOutput | undefined> {
    this.fileWatchingEndedSession = { sessionId: this.config.getSessionId() };
    const ended = this.hookEventHandler.fireSessionEndEvent(reason, signal);
    const stopped = this.stopFileWatching();
    const result = await ended;
    await stopped;
    return result.finalOutput
      ? createHookOutput('SessionEnd', result.finalOutput)
      : undefined;
  }

  // 【補足】SessionDelete: 保存済みセッションが削除されたときに発火。
  async fireSessionDeleteEvent(
    deletedSessionId: string,
    signal?: AbortSignal,
  ): Promise<DefaultHookOutput | undefined> {
    const result = await this.hookEventHandler.fireSessionDeleteEvent(
      deletedSessionId,
      signal,
    );
    return result.finalOutput
      ? createHookOutput('SessionDelete', result.finalOutput)
      : undefined;
  }

  /**
   * Fire a PreToolUse event - called before tool execution
   * （PreToolUse イベントを発火する — ツール実行前に呼ばれる）
   * 【補足】フックはツール呼び出しの拒否（deny）・許可・入力の書き換え（updatedInput）ができる。
   */
  async firePreToolUseEvent(
    toolName: string,
    toolInput: Record<string, unknown>,
    toolUseId: string,
    permissionMode: PermissionMode,
    signal?: AbortSignal,
    tool_call_id?: string,
  ): Promise<DefaultHookOutput | undefined> {
    const result = await this.hookEventHandler.firePreToolUseEvent(
      toolName,
      toolInput,
      toolUseId,
      permissionMode,
      signal,
      tool_call_id,
    );
    return result.finalOutput
      ? createHookOutput('PreToolUse', result.finalOutput)
      : undefined;
  }

  /**
   * Fire a PostToolUse event - called after successful tool execution
   * （PostToolUse イベントを発火する — ツール実行が成功した後に呼ばれる）
   */
  async firePostToolUseEvent(
    toolName: string,
    toolInput: Record<string, unknown>,
    toolResponse: Record<string, unknown>,
    toolUseId: string,
    permissionMode: PermissionMode,
    signal?: AbortSignal,
    tool_call_id?: string,
    durationMs?: number,
  ): Promise<DefaultHookOutput | undefined> {
    const result = await this.hookEventHandler.firePostToolUseEvent(
      toolName,
      toolInput,
      toolResponse,
      toolUseId,
      permissionMode,
      signal,
      tool_call_id,
      durationMs,
    );
    return result.finalOutput
      ? createHookOutput('PostToolUse', result.finalOutput)
      : undefined;
  }

  /**
   * Fire a PostToolUseFailure event - called when tool execution fails
   * （PostToolUseFailure イベントを発火する — ツール実行が失敗したときに呼ばれる）
   */
  async firePostToolUseFailureEvent(
    toolUseId: string,
    toolName: string,
    toolInput: Record<string, unknown>,
    errorMessage: string,
    isInterrupt?: boolean,
    permissionMode?: PermissionMode,
    signal?: AbortSignal,
    tool_call_id?: string,
    durationMs?: number,
  ): Promise<DefaultHookOutput | undefined> {
    const result = await this.hookEventHandler.firePostToolUseFailureEvent(
      toolUseId,
      toolName,
      toolInput,
      errorMessage,
      isInterrupt,
      permissionMode,
      signal,
      tool_call_id,
      durationMs,
    );
    return result.finalOutput
      ? createHookOutput('PostToolUseFailure', result.finalOutput)
      : undefined;
  }

  /**
   * Fire a PostToolBatch event - called once after a tool-call batch resolves
   * （PostToolBatch イベントを発火する — ツール呼び出しのバッチ全体が完了した後に 1 回呼ばれる）
   */
  async firePostToolBatchEvent(
    toolCalls: PostToolBatchToolCall[],
    permissionMode: PermissionMode = PermissionMode.Default,
    signal?: AbortSignal,
  ): Promise<DefaultHookOutput | undefined> {
    const result = await this.hookEventHandler.firePostToolBatchEvent(
      toolCalls,
      permissionMode,
      signal,
    );
    return result.finalOutput
      ? createHookOutput('PostToolBatch', result.finalOutput)
      : undefined;
  }

  /**
   * Fire a PreCompact event - called before conversation compaction
   * （PreCompact イベントを発火する — 会話の圧縮（compaction）の前に呼ばれる）
   * 【補足】圧縮はコンテキストウィンドウ節約のため履歴を要約に置き換える処理。
   */
  async firePreCompactEvent(
    trigger: PreCompactTrigger,
    customInstructions: string = '',
    signal?: AbortSignal,
  ): Promise<DefaultHookOutput | undefined> {
    const result = await this.hookEventHandler.firePreCompactEvent(
      trigger,
      customInstructions,
      signal,
    );
    return result.finalOutput
      ? createHookOutput('PreCompact', result.finalOutput)
      : undefined;
  }

  /**
   * Fire a Notification event
   * （Notification イベントを発火する。例: 権限確認待ち・入力待ちの通知）
   */
  async fireNotificationEvent(
    message: string,
    notificationType: NotificationType,
    title?: string,
    signal?: AbortSignal,
  ): Promise<DefaultHookOutput | undefined> {
    const result = await this.hookEventHandler.fireNotificationEvent(
      message,
      notificationType,
      title,
      signal,
    );
    return result.finalOutput
      ? createHookOutput('Notification', result.finalOutput)
      : undefined;
  }

  /**
   * Fire a SubagentStart event - called when a subagent is spawned
   * （SubagentStart イベントを発火する — サブエージェントが起動されたときに呼ばれる）
   */
  async fireSubagentStartEvent(
    agentId: string,
    agentType: AgentType | string,
    permissionMode: PermissionMode,
    signal?: AbortSignal,
  ): Promise<DefaultHookOutput | undefined> {
    const result = await this.hookEventHandler.fireSubagentStartEvent(
      agentId,
      agentType,
      permissionMode,
      signal,
    );
    return result.finalOutput
      ? createHookOutput('SubagentStart', result.finalOutput)
      : undefined;
  }

  /**
   * Fire a SubagentStop event - called when a subagent finishes
   * （SubagentStop イベントを発火する — サブエージェントが終了するときに呼ばれる）
   */
  async fireSubagentStopEvent(
    agentId: string,
    agentType: AgentType | string,
    agentTranscriptPath: string,
    lastAssistantMessage: string,
    stopHookActive: boolean,
    permissionMode: PermissionMode,
    signal?: AbortSignal,
  ): Promise<DefaultHookOutput | undefined> {
    const result = await this.hookEventHandler.fireSubagentStopEvent(
      agentId,
      agentType,
      agentTranscriptPath,
      lastAssistantMessage,
      stopHookActive,
      permissionMode,
      signal,
    );
    return result.finalOutput
      ? createHookOutput('SubagentStop', result.finalOutput)
      : undefined;
  }

  /**
   * Fire a StopFailure event - called when an API error ends the turn
   * Fire-and-forget: output and exit codes are ignored
   *
   * 日本語
   * StopFailure イベントを発火する — API エラーでターンが終了したときに呼ばれる。
   * 撃ちっぱなし（fire-and-forget）: 出力と終了コードは無視される。
   */
  async fireStopFailureEvent(
    error: StopFailureErrorType,
    errorDetails?: string,
    lastAssistantMessage?: string,
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    return this.hookEventHandler.fireStopFailureEvent(
      error,
      errorDetails,
      lastAssistantMessage,
      signal,
    );
  }

  /**
   * Fire a PostCompact event - called after conversation compaction completes
   * （PostCompact イベントを発火する — 会話の圧縮が完了した後に呼ばれる）
   */
  async firePostCompactEvent(
    trigger: PostCompactTrigger,
    compactSummary: string,
    signal?: AbortSignal,
  ): Promise<DefaultHookOutput | undefined> {
    const result = await this.hookEventHandler.firePostCompactEvent(
      trigger,
      compactSummary,
      signal,
    );
    return result.finalOutput
      ? createHookOutput('PostCompact', result.finalOutput)
      : undefined;
  }

  /**
   * Fire a PermissionRequest event
   * （PermissionRequest イベントを発火する。ツール実行の権限確認ダイアログを出す前に、フックが許可/拒否を代行できる）
   */
  async firePermissionRequestEvent(
    toolName: string,
    toolInput: Record<string, unknown>,
    permissionMode: PermissionMode,
    permissionSuggestions?: PermissionSuggestion[],
    signal?: AbortSignal,
  ): Promise<DefaultHookOutput | undefined> {
    const result = await this.hookEventHandler.firePermissionRequestEvent(
      toolName,
      toolInput,
      permissionMode,
      permissionSuggestions,
      signal,
    );
    return result.finalOutput
      ? createHookOutput('PermissionRequest', result.finalOutput)
      : undefined;
  }

  /**
   * Fire a PermissionDenied event
   * （PermissionDenied イベントを発火する。ツール実行の権限が拒否されたときの通知）
   */
  async firePermissionDeniedEvent(
    toolName: string,
    toolInput: Record<string, unknown>,
    toolUseId: string,
    reason: PermissionDeniedReason,
    signal?: AbortSignal,
    tool_call_id?: string,
  ): Promise<DefaultHookOutput | undefined> {
    const result = await this.hookEventHandler.firePermissionDeniedEvent(
      toolName,
      toolInput,
      toolUseId,
      reason,
      signal,
      tool_call_id,
    );
    return result.finalOutput
      ? createHookOutput('PermissionDenied', result.finalOutput)
      : undefined;
  }

  /**
   * Fire a TodoCreated event
   * Called when a new todo item is added to the list
   *
   * 日本語
   * TodoCreated イベントを発火する。
   * 新しい ToDo 項目がリストに追加されたときに呼ばれる。
   */
  async fireTodoCreatedEvent(
    todoId: string,
    todoContent: string,
    todoStatus: TodoStatus,
    allTodos: TodoItem[],
    phase: HookPhase,
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    return this.hookEventHandler.fireTodoCreatedEvent(
      todoId,
      todoContent,
      todoStatus,
      allTodos,
      phase,
      signal,
    );
  }

  /**
   * Fire a TodoCompleted event
   * Called when a todo item's status changes to 'completed'
   *
   * 日本語
   * TodoCompleted イベントを発火する。
   * ToDo 項目の状態が 'completed' に変わったときに呼ばれる。
   */
  async fireTodoCompletedEvent(
    todoId: string,
    todoContent: string,
    previousStatus: 'pending' | 'in_progress',
    allTodos: TodoItem[],
    phase: HookPhase,
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    return this.hookEventHandler.fireTodoCompletedEvent(
      todoId,
      todoContent,
      previousStatus,
      allTodos,
      phase,
      signal,
    );
  }

  // ==================== Session Hooks API ====================
  // ==================== セッションフック API ====================
  // 【補足】以下は SessionHooksManager への薄い委譲。SDK 連携やスキルから使われる。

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
      skillRoot?: string;
    },
  ): string {
    const id = this.sessionHooksManager.addFunctionHook(
      sessionId,
      event,
      matcher,
      callback,
      errorMessage,
      options,
    );
    return id;
  }

  /**
   * Add a command or HTTP hook for a session
   * @param sessionId Session ID
   * @param event Hook event name
   * @param matcher Matcher pattern
   * @param hook Hook configuration (command or HTTP)
   * @param options Additional options
   * @returns Hook ID
   *
   * 日本語
   * セッションにコマンド型または HTTP 型のフックを追加する。
   * 引数: sessionId = セッション ID、event = フックイベント名、matcher = マッチャーパターン、
   * hook = フック設定（コマンド型または HTTP 型）、options = 追加オプション。戻り値: フック ID。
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
    const id = this.sessionHooksManager.addSessionHook(
      sessionId,
      event,
      matcher,
      hook,
      options,
    );
    return id;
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
   */
  removeFunctionHook(
    sessionId: string,
    event: HookEventName,
    hookId: string,
  ): boolean {
    const removed = this.sessionHooksManager.removeFunctionHook(
      sessionId,
      event,
      hookId,
    );
    return removed;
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
  removeSessionHook(sessionId: string, hookId: string): boolean {
    const removed = this.sessionHooksManager.removeHook(sessionId, hookId);
    return removed;
  }

  /**
   * Check if a session has any hooks registered
   * @param sessionId Session ID
   * @returns True if session has hooks
   *
   * 日本語
   * セッションにフックが 1 つでも登録されているか確認する。
   * 引数: sessionId = セッション ID。戻り値: フックがあれば true。
   */
  hasSessionHooks(sessionId: string): boolean {
    return this.sessionHooksManager.hasSessionHooks(sessionId);
  }

  /**
   * Clear all hooks for a session
   * @param sessionId Session ID
   *
   * 日本語
   * セッションのフックをすべて消去する。引数: sessionId = セッション ID。
   */
  clearSessionHooks(sessionId: string): void {
    this.sessionHooksManager.clearSessionHooks(sessionId);
    // Also clear async hooks for this session
    // このセッションの非同期フックもあわせて消去する
    this.getAsyncRegistry().clearSession(sessionId);
  }

  /**
   * Get the session hooks manager
   * （セッションフックマネージャーを取得する）
   */
  getSessionHooksManager(): SessionHooksManager {
    return this.sessionHooksManager;
  }

  // ==================== Async Hooks API ====================
  // ==================== 非同期フック API ====================
  // 【補足】非同期フック = `async: true` のコマンドフック。バックグラウンドで実行され、
  // その出力は次のターンでモデルに届けられる。管理は AsyncHookRegistry（HookRunner が保持）。

  /**
   * Get the async hook registry
   * （非同期フックのレジストリを取得する）
   */
  getAsyncRegistry(): AsyncHookRegistry {
    return this.hookRunner.getAsyncRegistry();
  }

  /**
   * Get all pending async hooks
   * （保留中（実行中）のすべての非同期フックを取得する）
   */
  getPendingAsyncHooks(): PendingAsyncHook[] {
    return this.getAsyncRegistry().getPendingHooks();
  }

  /**
   * Get pending async hooks for a specific session
   * （特定セッションの保留中の非同期フックを取得する）
   */
  getPendingAsyncHooksForSession(sessionId: string): PendingAsyncHook[] {
    return this.getAsyncRegistry().getPendingHooksForSession(sessionId);
  }

  /**
   * Get and clear pending async output for delivery to the next turn
   * （次のターンに届けるため、保留中の非同期出力を取得して消去する）
   */
  getPendingAsyncOutput(): PendingAsyncOutput {
    return this.getAsyncRegistry().getPendingOutput();
  }

  /**
   * Check if there are any pending async outputs
   * （保留中の非同期出力があるか確認する）
   */
  hasPendingAsyncOutput(): boolean {
    return this.getAsyncRegistry().hasPendingOutput();
  }

  /**
   * Check if there are any running async hooks
   * （実行中の非同期フックがあるか確認する）
   */
  hasRunningAsyncHooks(): boolean {
    return this.getAsyncRegistry().hasRunningHooks();
  }

  /**
   * Check for timed out async hooks and mark them
   * （タイムアウトした非同期フックを調べて印を付ける）
   */
  checkAsyncHookTimeouts(): void {
    this.getAsyncRegistry().checkTimeouts();
  }

  /**
   * Update allowed HTTP hook URLs
   * （HTTP フックの許可 URL を更新する）
   */
  updateAllowedHttpUrls(allowedUrls: string[]): void {
    this.hookRunner.updateAllowedHttpUrls(allowedUrls);
  }
}
