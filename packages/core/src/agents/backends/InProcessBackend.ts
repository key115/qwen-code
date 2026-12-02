/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 *
 * 日本語
 * InProcessBackend は AgentInteractive を使い、現在のプロセス内でエージェントを動かす Backend の実装です。PTY サブプロセスは起動しません。
 * これにより、tmux などの外部の端末マルチプレクサーなしで Arena を使用できます。
 * @fileoverview InProcessBackend — Backend implementation that runs agents
 * in the current process using AgentInteractive instead of PTY subprocesses.
 *
 * This enables Arena to work without tmux or any external terminal multiplexer.
 */

import path from 'node:path';
import { createDebugLogger } from '../../utils/debugLogger.js';
import {
  ApprovalMode,
  deriveAgentConfig,
  deriveApprovalModeConfig,
  installSessionWorkflowRevisionWriteThrough,
  type Config,
  type DerivedApprovalModeConfigHooks,
} from '../../config/config.js';
import { Storage } from '../../config/storage.js';
import { type ContentGenerator } from '../../core/contentGenerator.js';
import type { RuntimeContentGeneratorView } from '../runtime/agent-context.js';
import type { ToolRegistry } from '../../tools/tool-registry.js';
import { createRuntimeContentGeneratorView } from '../../models/content-generator-config.js';
import { AgentStatus, isTerminalStatus } from '../runtime/agent-types.js';
import { AgentCore } from '../runtime/agent-core.js';
import { AgentEventEmitter } from '../runtime/agent-events.js';
import { ContextState } from '../runtime/agent-headless.js';
import { AgentInteractive } from '../runtime/agent-interactive.js';
import { runWithTeammateIdentity } from '../team/identity.js';
import type {
  Backend,
  AgentSpawnConfig,
  AgentExitCallback,
  InProcessSpawnConfig,
} from './types.js';
import { DISPLAY_MODE } from './types.js';
import { rebuildToolRegistryOnOverride } from '../../tools/agent/agent.js';
import type { AnsiOutput } from '../../utils/terminalSerializer.js';

const debugLogger = createDebugLogger('IN_PROCESS_BACKEND');

/**
 * InProcessBackend runs agents in the current Node.js process.
 *
 * Instead of spawning PTY subprocesses, it creates AgentCore + AgentInteractive
 * instances that execute in-process. Screen capture returns null (the UI reads
 * messages directly from AgentInteractive).
 *
 * 日本語
 * InProcessBackend は現在の Node.js プロセス内でエージェントを実行します。
 * プロセス内に AgentCore と AgentInteractive のインスタンスを作成します。UI は AgentInteractive のメッセージを直接読むため、画面キャプチャーは null を返します。
 */
export class InProcessBackend implements Backend {
  readonly type = DISPLAY_MODE.IN_PROCESS;

  private readonly runtimeContext: Config;
  private readonly agents = new Map<string, AgentInteractive>();
  private readonly agentContentGenerators = new Map<string, ContentGenerator>();
  // Why a dedicated per-agent ContentGenerator could not be created,
  // keyed by agentId. The creation failure is swallowed into a debug
  // log (fallback to the parent generator); spawn callers verifying a
  // requested route need the cause to fail with a useful message.
  //
  // 日本語
  // エージェント専用の ContentGenerator を作成できなかった理由を
  // agentId ごとに保持します。作成に失敗すると親のジェネレーターを使い、エラーの記録はデバッグ
  // ログだけに残るため、指定したルートを検証する起動元が有用な
  // エラーメッセージを報告できるよう、原因を保持します。
  private readonly agentContentGeneratorErrors = new Map<string, string>();
  // Per-agent tool registries keyed by agentId so `stopAgent` can
  // dispose just that agent's registry (releasing tool listeners on
  // shared managers like SkillManager / SubagentManager) without
  // waiting for backend shutdown. The previous flat-array form leaked
  // listeners — every spawn-then-stop cycle accumulated another stale
  // SkillTool listener on the parent SkillManager, and
  // `notifyChangeListeners` (now parallel via Promise.allSettled)
  // still pays a per-listener round trip even when the underlying
  // subagent no longer exists.
  //
  // 日本語
  // エージェント単位のツールレジストリを agentId をキーに管理します。`stopAgent` は
  // そのエージェントのレジストリだけを破棄し、SkillManager や SubagentManager など
  // 共有マネージャーに登録したツールのリスナーを、バックエンド全体の終了を
  // 待たずに解放できます。以前の単一配列ではリスナーが残り、
  // 起動して停止するたび、親の SkillManager に古い SkillTool の
  // リスナーがもう 1 つ蓄積していました。
  // `notifyChangeListeners` は現在 Promise.allSettled で並列処理しますが、
  // 対応するサブエージェントがすでに存在しなくても、リスナーごとに
  // 呼び出して応答を待つコストはかかります。
  private readonly agentRegistries: Map<string, ToolRegistry> = new Map();
  private readonly agentApprovalCleanups = new Map<string, () => void>();
  // Ids whose agent was stopped via stopAgent. The handle stays in
  // `agents` so post-stop readers keep working (ArenaManager resolves
  // transcripts through getAgent after the arena timeout path stops
  // its agents), but spawn, navigation and input treat these ids as
  // gone. The mark is cleared when the id is respawned and in
  // cleanup().
  //
  // 日本語
  // stopAgent で停止したエージェントの ID です。停止後も読み取れるようハンドルは
  // `agents` に保持します。ArenaManager はタイムアウト時にエージェントを停止した後、
  // getAgent を通じてその会話記録を取得するためです。
  // 一方、起動、切り替え、入力ではこれらの ID は存在しないものとして扱います。
  // この印は、同じ ID の再起動時と
  // cleanup() で消去します。
  private readonly stoppedAgentIds = new Set<string>();
  private readonly agentOrder: string[] = [];
  private activeAgentId: string | null = null;
  private exitCallback: AgentExitCallback | null = null;
  private autoApprovalOverrideCount = 0;
  /** Whether cleanup() has been called （cleanup() が呼ばれたかどうかを示します。） */
  private cleanedUp = false;

  constructor(runtimeContext: Config) {
    this.runtimeContext = runtimeContext;
  }

  // ─── Backend Interface ─────────────────────────────────────
  //
  // 日本語
  // ─── バックエンドのインターフェース ───

  async init(): Promise<void> {
    debugLogger.info('InProcessBackend initialized');
  }

  async spawnAgent(config: AgentSpawnConfig): Promise<void> {
    if (this.runtimeContext.getAgentExecutionBackend?.() === 'container') {
      throw new Error(
        'Container execution is required; team and Arena agents are unsupported.',
      );
    }
    const inProcessConfig = config.inProcess;
    if (!inProcessConfig) {
      throw new Error(
        `InProcessBackend requires inProcess config for agent ${config.agentId}`,
      );
    }

    if (
      this.agents.has(config.agentId) &&
      !this.stoppedAgentIds.has(config.agentId)
    ) {
      throw new Error(`Agent "${config.agentId}" already exists.`);
    }
    // Respawn of a stopped id: the retained handle and per-agent
    // records belong to the dead agent. Drop the stale records before
    // the conditional sets below repopulate them (or leave them clear
    // when the respawn requests no dedicated generator); the stopped
    // mark itself is cleared when the respawn commits below.
    //
    // 日本語
    // 停止済み ID の再起動時、保持中のハンドルとエージェントごとの記録は
    // 以前に停止したエージェントのものです。以下の条件付き設定で改めて初期化する前に、
    // 古い記録を取り除きます。専用ジェネレーターを要求しない再起動では空のままにします。
    // 停止済みの印自体は、その後で
    // 再起動が確定した時点で消去します。
    const isRespawnOfStoppedAgent = this.stoppedAgentIds.has(config.agentId);
    if (isRespawnOfStoppedAgent) {
      this.agentContentGenerators.delete(config.agentId);
      this.agentContentGeneratorErrors.delete(config.agentId);
    }

    const { promptConfig, modelConfig, runConfig, toolConfig } =
      inProcessConfig.runtimeConfig;
    const runInContext = createRunInContext(inProcessConfig);
    const runWithContext = <T>(fn: () => T): T =>
      runInContext ? runInContext(fn) : fn();

    const eventEmitter = new AgentEventEmitter();

    // Build a per-agent runtime context with isolated working directory,
    // target directory, workspace context, tool registry, and (optionally)
    // a dedicated ContentGenerator for per-agent auth isolation.
    //
    // 日本語
    // エージェントごとに、作業ディレクトリ、対象ディレクトリ、
    // ワークスペースのコンテキスト、ツールレジストリを分けた実行コンテキストを作ります。
    // 必要なら認証を個別に扱うため、専用の ContentGenerator も用意します。
    const perAgent = await runWithContext(() =>
      createPerAgentConfig(
        this.runtimeContext,
        config.agentId,
        config.cwd,
        inProcessConfig.runtimeConfig.modelConfig.model,
        inProcessConfig.authOverrides,
        inProcessConfig.approvalMode,
        {
          acquireAutoApprovalOverride: () => this.acquireAutoApprovalOverride(),
          releaseAutoApprovalOverride: () => this.releaseAutoApprovalOverride(),
        },
      ),
    );
    const agentContext = perAgent.config;
    if (perAgent.contentGenerator) {
      this.agentContentGenerators.set(
        config.agentId,
        perAgent.contentGenerator,
      );
    }
    if (perAgent.contentGeneratorError) {
      this.agentContentGeneratorErrors.set(
        config.agentId,
        perAgent.contentGeneratorError,
      );
    }

    this.agentRegistries.set(config.agentId, agentContext.getToolRegistry());
    this.agentApprovalCleanups.set(config.agentId, perAgent.cleanup);

    const core = new AgentCore(
      inProcessConfig.agentName,
      agentContext,
      promptConfig,
      modelConfig,
      runConfig,
      toolConfig,
      eventEmitter,
      undefined,
      perAgent.runtimeView,
      inProcessConfig.initialTask,
      config.agentId,
    );

    const interactive = new AgentInteractive(
      {
        agentId: config.agentId,
        agentName: inProcessConfig.agentName,
        initialTask: inProcessConfig.initialTask,
        maxTurnsPerMessage: runConfig.max_turns,
        maxTimeMinutesPerMessage: runConfig.max_time_minutes,
        completeOnIdle: inProcessConfig.completeOnIdle,
        chatHistory: inProcessConfig.chatHistory,
        runInContext,
      },
      core,
    );

    if (isRespawnOfStoppedAgent) {
      this.stoppedAgentIds.delete(config.agentId);
    }
    this.agents.set(config.agentId, interactive);
    this.agentOrder.push(config.agentId);

    // Route owned monitor notifications into this agent's message queue.
    // AgentInteractive frames every tool body under the agent identity, so a
    // `monitor` started by this agent is stamped with its ownerAgentId — and
    // MonitorRegistry.dispatchNotification routes owned monitors ONLY
    // through agentNotificationCallbacks, with no session fallback. Without
    // this registration (the in-process analogue of AgentTool's
    // registerOwnedMonitorNotifications) those notifications are silently
    // dropped and a start-only Monitor can never report back to the agent.
    // enqueueMessage self-wakes the message pump, so no lifecycle callback
    // is needed. Unregistered in releaseAgentResources.
    //
    // 日本語
    // 所有者のあるモニターの通知を、このエージェントのメッセージキューへ渡します。
    // AgentInteractive はすべてのツール本体をエージェントの ID で実行するため、
    // このエージェントが開始した `monitor` には ownerAgentId が付きます。
    // MonitorRegistry.dispatchNotification は所有者のあるモニターの通知を
    // agentNotificationCallbacks だけに渡し、セッションにはフォールバックしません。
    // AgentTool の registerOwnedMonitorNotifications に相当するプロセス内の
    // 登録がなければ、通知は何も告げずに破棄され、
    // 起動だけを行う Monitor がエージェントに結果を報告できません。
    // enqueueMessage は自らメッセージ処理を再開するため、ライフサイクル用の
    // コールバックは不要です。登録は releaseAgentResources で解除します。
    this.runtimeContext
      .getMonitorRegistry()
      .setAgentNotificationCallback(config.agentId, (_displayText, modelText) =>
        interactive.enqueueMessage(modelText),
      );

    // Set first agent as active
    //
    // 日本語
    // 最初のエージェントをアクティブにします。
    if (this.activeAgentId === null) {
      this.activeAgentId = config.agentId;
    }

    try {
      const context = new ContextState();
      await runWithContext(() => interactive.start(context));

      // Watch for completion and fire exit callback — but only for
      // truly terminal statuses. IDLE means the agent is still alive
      // and can accept follow-up messages.
      //
      // 日本語
      // 完了を監視し、終了を示す状態に達した場合だけ
      // 終了コールバックを呼びます。IDLE のエージェントはまだ動作しており、
      // 後続のメッセージを受け付けられます。
      void interactive.waitForCompletion().then(() => {
        const status = interactive.getStatus();
        if (!isTerminalStatus(status)) {
          return;
        }
        const exitCode =
          status === AgentStatus.COMPLETED
            ? 0
            : status === AgentStatus.FAILED
              ? 1
              : null;
        this.releaseAgentResources(config.agentId);
        this.exitCallback?.(config.agentId, exitCode, null);
      });

      debugLogger.info(`Spawned in-process agent: ${config.agentId}`);
    } catch (error) {
      debugLogger.error(
        `Failed to start in-process agent "${config.agentId}":`,
        error,
      );
      this.releaseAgentResources(config.agentId);
      this.agents.delete(config.agentId);
      this.agentContentGenerators.delete(config.agentId);
      this.agentContentGeneratorErrors.delete(config.agentId);
      this.removeFromNavigation(config.agentId);
      this.exitCallback?.(config.agentId, 1, null);
    }
  }

  stopAgent(agentId: string): void {
    const agent = this.agents.get(agentId);
    if (agent) {
      agent.abort();
      debugLogger.info(`Stopped agent: ${agentId}`);
    }
    // Release this agent's per-agent tool registry — including its
    // SkillTool's listener registration on the shared SkillManager —
    // immediately, instead of accumulating until backend cleanup() at
    // process exit. Fire-and-forget the async stop(); errors are
    // already logged inside.
    //
    // 日本語
    // このエージェントのツールレジストリを解放します。共有の SkillManager にある
    // SkillTool のリスナー登録も対象です。プロセス終了時のバックエンドの
    // cleanup() まで蓄積させず、ここで直ちに解放します。
    // 非同期の stop() は完了を待たずに呼びます。エラーは
    // 処理の内部ですでにログに記録されます。
    const registry = this.agentRegistries.get(agentId);
    this.releaseAgentResources(agentId, registry);
    // Free the id for respawn — without the stopped mark the
    // `agents.has` gate in spawnAgent would reject it for the life of
    // the backend: a teammate rolled back by TeamManager (route
    // verification failure) could never respawn under the same name,
    // and every retry died with 'Agent "X" already exists.' masking
    // the real cause. The handle itself stays in `this.agents`:
    // ArenaManager still resolves stopped agents through getAgent on
    // the timeout path (transcript, finalText fallback and approach
    // summaries would otherwise degrade silently), and deleting it
    // here dropped those reads. The exit callback is NOT fired here:
    // abort() settles the agent to a terminal status, so the
    // spawn-time completion watcher already reports the exit; firing
    // it again would double-report.
    //
    // 日本語
    // 同じ ID で再起動できるようにします。停止済みの印がなければ、spawnAgent の
    // `agents.has` の判定がバックエンドの存続中ずっとその ID を拒否します。
    // ルートの検証失敗で TeamManager が起動を取り消したチームメイトは
    // 同じ名前で再起動できず、再試行するたびに
    // 'Agent "X" already exists.' と表示され、本来の原因が隠れていました。
    // ハンドル自体は `this.agents` に残します。ArenaManager はタイムアウト時にも
    // getAgent 経由で停止済みのエージェントを参照します。ここで削除すると
    // 会話記録、finalText のフォールバック、アプローチの要約を読み取れず、
    // 知らないうちに結果の情報量が落ちるためです。
    // ここでは終了コールバックを呼びません。
    // abort() によりエージェントが終端状態になると、起動時に登録した
    // 完了監視がすでに終了を通知します。
    // ここでも呼ぶと終了通知が二重になります。
    this.stoppedAgentIds.add(agentId);
    this.removeFromNavigation(agentId);
  }

  stopAll(): void {
    for (const [agentId, agent] of this.agents.entries()) {
      agent.abort();
      this.releaseAgentResources(agentId);
    }
    debugLogger.info('Stopped all in-process agents');
  }

  async cleanup(): Promise<void> {
    this.cleanedUp = true;

    for (const agent of this.agents.values()) {
      agent.abort();
    }
    // Wait for loops to settle, but cap at 3s so CLI exit isn't blocked
    // if an agent's reasoning loop doesn't terminate promptly after abort.
    //
    // 日本語
    // ループが終了するのを待ちます。中止後もエージェントの推論ループがすぐに終わらない場合に
    // CLI の終了を妨げないよう、待機は 3 秒までとします。
    const CLEANUP_TIMEOUT_MS = 3000;
    const promises = Array.from(this.agents.values()).map((a) =>
      a.waitForCompletion().catch(() => {}),
    );
    let timerId: ReturnType<typeof setTimeout>;
    const timeout = new Promise<void>((resolve) => {
      timerId = setTimeout(resolve, CLEANUP_TIMEOUT_MS);
    });
    await Promise.race([Promise.allSettled(promises), timeout]);
    clearTimeout(timerId!);

    // Stop any still-attached per-agent tool registries so tools like
    // AgentTool / SkillTool release listeners registered on shared
    // managers (SubagentManager / SkillManager). `stopAgent` already
    // releases registries for cleanly stopped agents; this loop covers
    // the fast-path shutdown case where agents are still in flight.
    //
    // 日本語
    // エージェント固有のツールレジストリがまだ登録されていれば停止し、
    // AgentTool や SkillTool が共有の SubagentManager や SkillManager に
    // 登録したリスナーを解放できるようにします。通常どおり停止したエージェントの
    // レジストリは stopAgent がすでに解放しています。このループは、
    // エージェントが実行中のまま簡略化したシャットダウンに入った場合を扱います。
    for (const registry of this.agentRegistries.values()) {
      await registry.stop().catch(() => {});
    }
    this.agentRegistries.clear();
    for (const cleanup of this.agentApprovalCleanups.values()) {
      cleanup();
    }
    this.agentApprovalCleanups.clear();

    this.agents.clear();
    this.agentContentGenerators.clear();
    this.agentContentGeneratorErrors.clear();
    this.stoppedAgentIds.clear();
    this.agentOrder.length = 0;
    this.activeAgentId = null;
    debugLogger.info('InProcessBackend cleaned up');
  }

  setOnAgentExit(callback: AgentExitCallback): void {
    this.exitCallback = callback;
  }

  async waitForAll(timeoutMs?: number): Promise<boolean> {
    if (this.cleanedUp) return true;

    const promises = Array.from(this.agents.values()).map((a) =>
      a.waitForCompletion(),
    );

    if (timeoutMs === undefined) {
      await Promise.allSettled(promises);
      return true;
    }

    let timerId: ReturnType<typeof setTimeout>;
    const timeout = new Promise<'timeout'>((resolve) => {
      timerId = setTimeout(() => resolve('timeout'), timeoutMs);
    });

    const result = await Promise.race([
      Promise.allSettled(promises).then(() => 'done' as const),
      timeout,
    ]);

    clearTimeout(timerId!);
    return result === 'done';
  }

  // ─── Navigation ────────────────────────────────────────────
  //
  // 日本語
  // ─── エージェントの切り替え ───

  switchTo(agentId: string): void {
    if (this.agents.has(agentId) && !this.stoppedAgentIds.has(agentId)) {
      this.activeAgentId = agentId;
    }
  }

  switchToNext(): void {
    this.activeAgentId = this.navigate(1);
  }

  switchToPrevious(): void {
    this.activeAgentId = this.navigate(-1);
  }

  getActiveAgentId(): string | null {
    return this.activeAgentId;
  }

  // ─── Screen Capture (no-op for in-process) ─────────────────
  //
  // 日本語
  // ─── 画面のキャプチャー（プロセス内では何もしません） ───

  getActiveSnapshot(): AnsiOutput | null {
    return null;
  }

  getAgentSnapshot(
    _agentId: string,
    _scrollOffset?: number,
  ): AnsiOutput | null {
    return null;
  }

  getAgentScrollbackLength(_agentId: string): number {
    return 0;
  }

  // ─── Input ─────────────────────────────────────────────────
  //
  // 日本語
  // ─── 入力 ───

  forwardInput(data: string): boolean {
    if (!this.activeAgentId) return false;
    return this.writeToAgent(this.activeAgentId, data);
  }

  writeToAgent(agentId: string, data: string): boolean {
    const agent = this.agents.get(agentId);
    if (!agent || this.stoppedAgentIds.has(agentId)) return false;

    agent.enqueueMessage(data);
    return true;
  }

  // ─── Resize (no-op) ───────────────────────────────────────
  //
  // 日本語
  // ─── サイズ変更（何もしません） ───

  resizeAll(_cols: number, _rows: number): void {
    // No terminals to resize in-process
    //
    // 日本語
    // プロセス内実行ではサイズ変更の対象となる端末はありません。
  }

  // ─── External Session ──────────────────────────────────────
  //
  // 日本語
  // ─── 外部セッション ───

  getAttachHint(): string | null {
    return null;
  }

  // ─── Extra: Direct Access ──────────────────────────────────
  //
  // 日本語
  // ─── 追加機能としての直接アクセス ───

  /**
   * Get an AgentInteractive instance by agent ID.
   * Used by ArenaManager for direct event subscription.
   *
   * 日本語
   * エージェント ID に対応する AgentInteractive インスタンスを返します。ArenaManager がイベントを直接購読するために使います。
   */
  getAgent(agentId: string): AgentInteractive | undefined {
    return this.agents.get(agentId);
  }

  /**
   * Get the ContentGenerator this agent can use for summary generation.
   * If auth overrides created an isolated generator, this returns that
   * generator. If no override was requested, this returns the inherited
   * generator the agent already runs with. If override creation failed, this is
   * undefined so callers can avoid sending agent data through a fallback
   * provider.
   *
   * 日本語
   * このエージェントが要約の生成に使える ContentGenerator を返します。認証の上書きによって専用のジェネレーターを作成した場合は、そのジェネレーターを返します。上書きの指定がなければ、エージェントがすでに実行に使っている継承元のジェネレーターを返します。作成に失敗した場合は undefined を返し、呼び出し元がフォールバック先のプロバイダーにエージェントのデータを送らずに済むようにします。
   */
  getAgentContentGenerator(agentId: string): ContentGenerator | undefined {
    return this.agentContentGenerators.get(agentId);
  }

  /**
   * Why the dedicated ContentGenerator could not be created for this
   * agent, when creation failed and the agent fell back to the parent's
   * generator. Undefined when a dedicated generator exists or none was
   * requested.
   *
   * 日本語
   * 専用の ContentGenerator を作成できず親のジェネレーターにフォールバックした場合に、その原因を返します。専用のジェネレーターが存在する場合や、要求されていない場合は undefined です。
   */
  getAgentContentGeneratorError(agentId: string): string | undefined {
    return this.agentContentGeneratorErrors.get(agentId);
  }

  // ─── Private ───────────────────────────────────────────────
  //
  // 日本語
  // ─── 非公開の実装 ───

  private navigate(direction: 1 | -1): string | null {
    if (this.agentOrder.length === 0) return null;
    if (!this.activeAgentId) return this.agentOrder[0] ?? null;

    const currentIndex = this.agentOrder.indexOf(this.activeAgentId);
    if (currentIndex === -1) return this.agentOrder[0] ?? null;

    const nextIndex =
      (currentIndex + direction + this.agentOrder.length) %
      this.agentOrder.length;
    return this.agentOrder[nextIndex] ?? null;
  }

  /**
   * Roster bookkeeping shared by every path that removes an agent —
   * the spawn-start-failure rollback and stopAgent. Kept in one place
   * so the two teardown paths cannot drift on navigation state.
   *
   * 日本語
   * エージェントの起動開始に失敗して取り消す経路と、stopAgent で停止する経路に共通の一覧更新処理です。1 か所にまとめ、取り除き方によって切り替え状態が食い違わないようにします。
   */
  private removeFromNavigation(agentId: string): void {
    const index = this.agentOrder.indexOf(agentId);
    if (index >= 0) {
      this.agentOrder.splice(index, 1);
    }
    if (this.activeAgentId === agentId) {
      this.activeAgentId = this.agentOrder[0] ?? null;
    }
  }

  private releaseAgentResources(
    agentId: string,
    registry = this.agentRegistries.get(agentId),
  ): void {
    // Tear down monitor routing registered in spawnAgent: stop any monitors
    // the agent left running and drop its notification callback. Safe to
    // run twice (the terminal watcher and stopAgent both funnel here).
    //
    // 日本語
    // spawnAgent で登録したモニター通知経路を解除します。エージェントが残した
    // 実行中のモニターを停止し、通知コールバックを削除します。終端状態の監視と
    // stopAgent の両方がここを通るため、2 回実行しても問題はありません。
    const monitorRegistry = this.runtimeContext.getMonitorRegistry();
    monitorRegistry.cancelRunningForOwner(agentId, { notify: false });
    monitorRegistry.setAgentNotificationCallback(agentId, undefined);

    const cleanup = this.agentApprovalCleanups.get(agentId);
    if (cleanup) {
      this.agentApprovalCleanups.delete(agentId);
      cleanup();
    }

    if (registry) {
      this.agentRegistries.delete(agentId);
      void registry.stop().catch((error) => {
        debugLogger.error(
          `Failed to stop tool registry for agent "${agentId}":`,
          error,
        );
      });
    }
  }

  private acquireAutoApprovalOverride(): boolean {
    if (this.runtimeContext.getApprovalMode() === ApprovalMode.AUTO) {
      return false;
    }
    if (this.autoApprovalOverrideCount === 0) {
      this.runtimeContext
        .getPermissionManager?.()
        ?.stripDangerousRulesForAutoMode();
    }
    this.autoApprovalOverrideCount++;
    return true;
  }

  private releaseAutoApprovalOverride(): void {
    if (this.autoApprovalOverrideCount === 0) {
      return;
    }
    this.autoApprovalOverrideCount--;
    if (
      this.autoApprovalOverrideCount === 0 &&
      this.runtimeContext.getApprovalMode() !== ApprovalMode.AUTO
    ) {
      this.runtimeContext.getPermissionManager?.()?.restoreDangerousRules();
    }
  }
}

/**
 * Create a per-agent Config that delegates to the shared base Config but
 * overrides key methods to provide per-agent isolation:
 *
 * - `getWorkingDir()` / `getTargetDir()` → agent's worktree cwd
 * - `getWorkspaceContext()` → WorkspaceContext rooted at agent's cwd
 * - `getFileService()` → FileDiscoveryService rooted at agent's cwd
 * - `getToolRegistry()` → per-agent tool registry with core tools bound to
 *   the agent Config
 *
 * When `authOverrides` is provided, also returns a `runtimeView` describing
 * the per-agent ContentGenerator. The agent runtime publishes the view via
 * AsyncLocalStorage so the CG-related Config getters resolve to the
 * agent's values during the run.
 *
 * 日本語
 * 共有のベース Config に処理を委譲しつつ、エージェントごとに分ける必要のあるメソッドを上書きした Config を作成します。
 * - `getWorkingDir()` と `getTargetDir()` はエージェントの worktree の作業ディレクトリを返します。
 * - `getWorkspaceContext()` はそのディレクトリをルートとする WorkspaceContext を返します。
 * - `getFileService()` は同じディレクトリをルートとする FileDiscoveryService を返します。
 * - `getToolRegistry()` は、コアのツールをそのエージェントの Config に結び付けた専用レジストリを返します。
 * `authOverrides` を指定した場合は、専用の ContentGenerator の情報を持つ `runtimeView` も返します。ランタイムが AsyncLocalStorage を通じてこのビューを公開するため、実行中に ContentGenerator 関連の Config の getter を呼ぶと、そのエージェントの値が返ります。
 */
async function createPerAgentConfig(
  base: Config,
  agentId: string,
  cwd: string,
  modelId?: string,
  authOverrides?: InProcessSpawnConfig['authOverrides'],
  approvalMode?: ApprovalMode,
  approvalModeHooks?: DerivedApprovalModeConfigHooks,
): Promise<{
  config: Config;
  contentGenerator?: ContentGenerator;
  contentGeneratorError?: string;
  runtimeView?: RuntimeContentGeneratorView;
  cleanup: () => void;
}> {
  // Every per-agent config needs child-local approval state, not just the
  // ones spawned with an explicit mode: tools bind to this config, and
  // teammate mode switches (Shift+Tab) plus "Proceed always" confirmations
  // call `setApprovalMode` on it — which the derived-Config guard rejects
  // unless an approval profile owns the transition. When no mode was
  // requested, snapshot the base's current mode: the initial mode equals
  // the base mode, so no AUTO strip is acquired and cleanup stays a no-op.
  //
  // 日本語
  // 明示的なモードで起動するかにかかわらず、すべてのエージェントの設定には子に固有の
  // 承認状態が必要です。ツールはこの設定に結び付けられ、チームメイトのモード切り替え
  // （Shift+Tab）や "Proceed always" による確認は、この設定の
  // `setApprovalMode` を呼びます。派生 Config に対する保護処理は、
  // 承認プロファイルが管理する変更だけを認めます。モードの指定がなければ
  // ベースの現在のモードを取得して初期状態にします。初期モードはベースと一致するため、
  // AUTO 用の権限の取り外しは発生せず、後始末でも何もする必要はありません。
  const approvalHandle = deriveApprovalModeConfig(
    base,
    approvalMode ?? base.getApprovalMode(),
    { hooks: approvalModeHooks },
  );
  const handle = deriveAgentConfig(approvalHandle.config, cwd, {
    customIgnoreFiles: base.getFileFilteringOptions().customIgnoreFiles,
    getPlanFilePath: () => {
      const sessionId = Storage.sanitizePlanSessionId(base.getSessionId());
      const scopedAgentId = Storage.sanitizePlanSessionId(agentId);
      return path.join(base.getPlansDir(), `${sessionId}-${scopedAgentId}.md`);
    },
  });
  const override = handle.config;
  const cleanup = approvalHandle.cleanup;
  // Session Workflow plan-revision state is session-global on the root
  // Config; the registry rebuilt below binds TodoWriteTool to this
  // wrapper, so a divergent todo_write would shadow the revision here
  // unless the shim forwards to the base (see
  // installSessionWorkflowRevisionWriteThrough).
  //
  // 日本語
  // Session Workflow の計画リビジョンはルートの Config に置く、セッション全体の状態です。
  // 以下で再構築するレジストリでは TodoWriteTool をこのラッパーに結び付けるため、
  // 現在の計画と異なる todo_write がリビジョンを書き換えると、ラッパーの値が元の値を隠してしまいます。
  // これを防ぐため、書き込みをベースへ転送します。
  // installSessionWorkflowRevisionWriteThrough を参照してください。
  installSessionWorkflowRevisionWriteThrough(override, base);
  let dedicatedContentGenerator: ContentGenerator | undefined;
  let contentGeneratorError: string | undefined;
  let runtimeView: RuntimeContentGeneratorView | undefined;
  let agentRegistry: ToolRegistry | undefined;

  try {
    // Delegated rather than re-enacted. The three steps below used to be
    // inlined here, identical to the shared helper — and a second copy is a
    // second place for an invariant to be broken: a change sharing the
    // parent's `McpClientManager`, or propagating server instructions during
    // the copy, would leak them into every in-process-spawned agent's first
    // message while the tests covering the other spawn path stayed green.
    //
    // `markRebuilt: false` keeps the delegation behaviour-identical to the
    // block it replaced. This config is LONG-LIVED — the agent keeps it — and
    // the marker is read through the prototype chain, so stamping it would
    // hand "you may skip your rebuild" to every wrapper built on it later. A
    // dir-scoped workflow dispatch rebinds only the dir getters; its rebuild
    // is the sole re-anchoring that lifts the subagent's tools above the
    // wrapper, and skipping it resolves relative paths against the parent's
    // working directory instead of the provisioned worktree.
    //
    // 日本語
    // 同じ処理をここで書き直さず、共通のヘルパーに委譲します。以下の 3 段階は
    // 以前はここにも直接書かれていました。実装を 2 か所に持てば、
    // 一方だけで守るべき条件を壊すおそれがあります。例えば、親の
    // `McpClientManager` を共有したり、コピー時にサーバーの指示まで引き継いだりすると、
    // プロセス内で起動する全エージェントの最初のメッセージにそれらの指示が紛れ込みます。
    // 別の起動経路を検証するテストだけでは検出できません。
    //
    // `markRebuilt: false` によって、委譲後も元のブロックと同じ動作を保ちます。
    // エージェントはこの設定を長く保持します。印はプロトタイプチェーンを通じて読まれるので、
    // ここに印を付けると、その後に上に作るすべてのラッパーに、
    // 自分自身の再構築を省いてよいと伝わってしまいます。
    // ディレクトリを限定するワークフローのディスパッチは、ディレクトリの getter だけを結び直します。
    // サブエージェントのツールをラッパーより上に結び直すのはレジストリの再構築だけです。
    // これを省くと、相対パスは用意した worktree ではなく、
    // 親の作業ディレクトリを基準に解決されます。
    await rebuildToolRegistryOnOverride(override as Config, base, {
      markRebuilt: false,
    });
    agentRegistry = override.getToolRegistry();

    if (authOverrides?.authType) {
      try {
        runtimeView = await createRuntimeContentGeneratorView(
          base,
          override as Config,
          modelId,
          authOverrides,
        );
        dedicatedContentGenerator = runtimeView.contentGenerator;

        debugLogger.info(
          `Created per-agent ContentGenerator: authType=${authOverrides.authType}, model=${runtimeView.contentGeneratorConfig.model}`,
        );
      } catch (error) {
        debugLogger.error(
          'Failed to create per-agent ContentGenerator, falling back to parent:',
          error,
        );
        // The debug log above is a no-op unless QWEN_DEBUG_LOG_FILE is
        // set; keep the cause so spawn callers verifying a requested
        // route can report it (missing API key, bad base URL, ...)
        // instead of a bare "route did not materialize" (#10071).
        //
        // 日本語
        // 上のデバッグログは QWEN_DEBUG_LOG_FILE を設定したときだけ出力されます。そのため、
        // 起動元が要求したルートを検証するときに、単に "route did not materialize" と報告するだけでなく、
        // API キーの不足や不正なベース URL といった原因を伝えられるよう、
        // ここで原因を保持します（#10071）。
        contentGeneratorError =
          error instanceof Error ? error.message : String(error);
      }
    }

    return {
      config: override as Config,
      contentGenerator:
        dedicatedContentGenerator ??
        (authOverrides?.authType
          ? undefined
          : base.getContentGenerator({ allowUninitialized: true })),
      contentGeneratorError,
      runtimeView,
      cleanup,
    };
  } catch (error) {
    cleanup();
    if (agentRegistry) {
      void agentRegistry.stop().catch((stopError) => {
        debugLogger.error(
          'Failed to stop partially created agent tool registry:',
          stopError,
        );
      });
    }
    throw error;
  }
}

function createRunInContext(
  inProcessConfig: InProcessSpawnConfig,
): AgentInteractive['config']['runInContext'] {
  const identity = inProcessConfig.teammateIdentity;
  if (!identity) {
    return undefined;
  }
  return <T>(fn: () => T): T => runWithTeammateIdentity(identity, fn);
}
