/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * System Controller
 *
 * Handles system-level control requests:
 * - initialize: Setup session and return system info
 * - interrupt: Cancel current operations
 * - set_model: Switch model (placeholder)
 *
 * 日本語
 * System Controller（システムコントローラー）
 *
 * システムレベルの制御リクエストを処理する:
 * - initialize: セッションをセットアップし、システム情報を返す
 * - interrupt: 現在の処理をキャンセルする
 * - set_model: モデルを切り替える（仮実装）
 *
 * 【注意: 実装との差異】set_model は「仮実装（placeholder）」と書かれているが、実際には
 * handleSetModel() で config.setModel() を呼んで切り替えている。また上の一覧以外に
 * continue_last_turn / get_workflow_mode / set_workflow_mode / set_effort / supported_commands /
 * get_context_usage / get_available_models / get_usage_info も処理する。
 */

// 【補足】このファイルの役割: SDK からの「セッション全体」に関わる制御リクエストを処理する。
// 最重要は initialize で、SDK 接続直後に 1 回送られ、以下を行う:
// SDK モード化、canUseTool タイムアウト・推論の深さ（reasoning effort）の設定、
// SDK 内 MCP サーバーと外部 MCP サーバーの Config への追加、セッション用サブエージェントの登録、
// そして CLI が対応する制御機能（capabilities）を応答として返す。
// 呼び出し元: ControlDispatcher.getControllerForRequest() 経由（packages/cli/src/nonInteractive/session.ts が
// initialize を dispatch(request, true) で最初に処理する）。
import { BaseController } from './baseController.js';
import type {
  ControlRequestPayload,
  CLIControlInitializeRequest,
  CLIControlSetModelRequest,
  CLIControlSetEffortRequest,
  CLIControlGetUsageInfoRequest,
  CLIMcpServerConfig,
  CLIControlGetContextUsageRequest,
} from '../../types.js';
import { getAvailableCommands } from '../../../nonInteractiveCliCommands.js';
import {
  createDebugLogger,
  MCPServerConfig,
  AuthProviderType,
  applyReasoningEffort,
  normalizeReasoningEffort,
  loadUsageDashboard,
  type MCPOAuthConfig,
  type ReasoningEffortOverride,
} from '@qwen-code/qwen-code-core';

const debugLogger = createDebugLogger('SYSTEM_CONTROLLER');

/**
 * Maximum allowed timeout for canUseTool requests (10 minutes).
 * Node.js setTimeout coerces delays > 2^31-1 to 32-bit signed integers,
 * which can cause timeouts to fire immediately or never. This cap prevents
 * such edge cases while still allowing reasonable timeout values.
 *
 * 日本語
 * canUseTool リクエストに許容するタイムアウトの最大値（10 分）。
 * Node.js の setTimeout は 2^31-1 を超える遅延を 32 ビット符号付き整数に丸めてしまい、
 * タイムアウトが即座に発火したり、永遠に発火しなかったりする。この上限でそうした境界ケースを防ぎつつ、
 * 現実的なタイムアウト値は許容する。
 */
const MAX_CAN_USE_TOOL_TIMEOUT_MS = 600_000;

export class SystemController extends BaseController {
  /**
   * Handle system control requests
   * （システム関連の制御リクエストを処理する。subtype ごとに各ハンドラーへ振り分ける）
   *
   * 【補足】get_workflow_mode / set_workflow_mode はインラインで処理している。
   * 初期化完了を待つ（await）間にセッションが切り替わる可能性があるため、待機の前後で sessionId を比較し、
   * 変わっていたり中断されていたりしたら古いセッションに対する操作として失敗させる（競合状態への対策）。
   * `{ ...obj }` はスプレッド構文による浅いコピーで、内部状態オブジェクトをそのまま外へ渡さないようにしている。
   */
  protected async handleRequestPayload(
    payload: ControlRequestPayload,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (signal.aborted) {
      throw new Error('Request aborted');
    }

    switch (payload.subtype) {
      case 'initialize':
        return this.handleInitialize(
          payload as CLIControlInitializeRequest,
          signal,
        );

      case 'interrupt':
        return this.handleInterrupt();

      case 'continue_last_turn':
        return this.handleContinueLastTurn();

      case 'set_model':
        return this.handleSetModel(
          payload as CLIControlSetModelRequest,
          signal,
        );

      case 'get_workflow_mode':
      case 'set_workflow_mode': {
        const sessionId = this.context.config.getSessionId();
        await this.context.waitForInitialization?.();
        if (
          signal.aborted ||
          this.context.config.getSessionId() !== sessionId
        ) {
          throw new Error('Session changed or request aborted');
        }
        if (!this.context.config.isWorkflowModeSupported()) {
          throw new Error('Session Workflow mode is unsupported');
        }
        if (payload.subtype === 'set_workflow_mode') {
          const committed = await this.context.config.setWorkflowMode(
            payload.enabled,
          );
          if (
            signal.aborted ||
            this.context.config.getSessionId() !== sessionId
          ) {
            throw new Error('Session changed or request aborted');
          }
          return { ...committed };
        }
        return { ...this.context.config.getWorkflowMode() };
      }

      case 'set_effort':
        return this.handleSetEffort(
          payload as CLIControlSetEffortRequest,
          signal,
        );

      case 'supported_commands':
        return this.handleSupportedCommands(signal);

      case 'get_context_usage':
        return this.handleGetContextUsage(
          payload as CLIControlGetContextUsageRequest,
          signal,
        );

      case 'get_available_models':
        return this.handleGetAvailableModels(signal);

      case 'get_usage_info':
        return this.handleGetUsageInfo(
          payload as CLIControlGetUsageInfoRequest,
          signal,
        );

      default:
        throw new Error(`Unsupported request subtype in SystemController`);
    }
  }

  // 【補足】get_context_usage: コンテキストウィンドウの使用状況（トークン内訳）を返す。
  // /context コマンドの集計関数 collectContextData を動的 import（await import(...)）で読み込んで再利用する。
  // 動的 import にすることで UI 側モジュールの読み込みを必要時まで遅らせている【推測】。
  // `const { type: _type, ...contextData } = item` は分割代入 + 残余（rest）で、type だけを除いた残りを取り出す書き方。
  private async handleGetContextUsage(
    payload: CLIControlGetContextUsageRequest,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (signal.aborted) {
      throw new Error('Request aborted');
    }

    try {
      const mod = await import('../../../ui/commands/contextCommand.js');
      if (signal.aborted) {
        throw new Error('Request aborted');
      }
      if (typeof mod.collectContextData !== 'function') {
        throw new Error('collectContextData is not available');
      }
      const showDetails = payload.show_details ?? false;
      const contextUsageItem = await mod.collectContextData(
        this.context.config,
        showDetails,
      );
      if (signal.aborted) {
        throw new Error('Request aborted');
      }

      const { type: _type, ...contextData } = contextUsageItem;
      return {
        subtype: 'get_context_usage',
        ...contextData,
      };
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : 'Failed to get context usage';
      debugLogger.error(
        '[SystemController] Failed to get context usage:',
        error,
      );
      throw new Error(errorMessage);
    }
  }

  /**
   * Handle initialize request
   *
   * Processes SDK MCP servers config.
   * SDK servers are registered in context.sdkMcpServers
   * and added to config.mcpServers with the sdk type flag.
   * External MCP servers are configured separately in settings.
   *
   * 日本語
   * initialize リクエストを処理する。
   *
   * SDK MCP サーバーの設定を処理する。
   * SDK サーバーは context.sdkMcpServers に登録され、sdk 種別フラグ付きで config.mcpServers に追加される。
   * 外部 MCP サーバーは settings で別途設定される。
   *
   * 【補足】処理手順:
   * 1. config.setSdkMode(true) で SDK モードにし、指定があればワークフローモードの初期値を仮設定する。
   * 2. timeout.canUseTool が 0 より大きく 10 分以下の有限数ならコンテキストに保存する（範囲外は黙って無視）。
   * 3. effort（推論の深さ）が指定されていれば正規化して適用する。不正値なら例外（initialize 自体が失敗）。
   *    適用できなかった理由（thinking 無効や他設定の優先）は effort_status として応答に含める。
   * 4. sdkMcpServers と mcpServers（外部 MCP サーバー。SDK から渡された設定）を MCPServerConfig に変換して追加する。
   *    【注意: 実装との差異】上の英語では「外部 MCP サーバーは settings で別途設定」とあるが、
   *    実装では payload.mcpServers による外部サーバーの追加も行っている。
   * 5. agents があればセッション用サブエージェントとして登録する。
   * 6. session_id と capabilities を返す。
   * 手順 3 以外の失敗はログに残すのみで、initialize 全体は成功させる。
   */
  private async handleInitialize(
    payload: CLIControlInitializeRequest,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (signal.aborted) {
      throw new Error('Request aborted');
    }

    this.context.config.setSdkMode(true);
    if (payload.workflowMode !== undefined) {
      this.context.config.stageInitialWorkflowMode(payload.workflowMode);
    }
    let effortStatus:
      | {
          effort: string;
          applied: boolean;
          override: ReasoningEffortOverride | null;
          reason?: string;
        }
      | undefined;

    const canUseToolTimeout = payload.timeout?.canUseTool;
    if (
      typeof canUseToolTimeout === 'number' &&
      Number.isFinite(canUseToolTimeout) &&
      canUseToolTimeout > 0 &&
      canUseToolTimeout <= MAX_CAN_USE_TOOL_TIMEOUT_MS
    ) {
      this.context.sdkCanUseToolTimeoutMs = canUseToolTimeout;
    }

    if (payload.effort) {
      const normalized = normalizeReasoningEffort(payload.effort);
      if (normalized) {
        try {
          const effortMatches = applyReasoningEffort(
            this.context.config,
            normalized,
          );
          const override =
            this.context.config.getReasoningEffortOverride?.() ?? null;
          const applied = effortMatches && override === null;
          const reason = applied
            ? undefined
            : [
                ...(effortMatches ? [] : ['thinking may be disabled']),
                ...(override
                  ? [`${override.source}.${override.field} takes precedence`]
                  : []),
              ].join('; ');
          effortStatus = { effort: normalized, applied, override, reason };

          if (!applied) {
            debugLogger.warn(
              `[SystemController] Effort '${normalized}' was not applied (${reason})`,
            );
          } else {
            debugLogger.info(
              `[SystemController] Set reasoning effort to: ${normalized}`,
            );
          }
        } catch (error) {
          debugLogger.error(
            '[SystemController] Failed to set reasoning effort:',
            error,
          );
        }
      } else {
        throw new Error(
          'Invalid effort value. Supported: low, medium, high, xhigh, max',
        );
      }
    }

    // Process SDK MCP servers
    // SDK MCP サーバーを処理する（name フィールドが空ならキー名をサーバー名として使う）
    if (
      payload.sdkMcpServers &&
      typeof payload.sdkMcpServers === 'object' &&
      payload.sdkMcpServers !== null
    ) {
      const sdkServers: Record<string, MCPServerConfig> = {};
      for (const [key, wireConfig] of Object.entries(payload.sdkMcpServers)) {
        const name =
          typeof wireConfig?.name === 'string' && wireConfig.name.trim().length
            ? wireConfig.name
            : key;

        this.context.sdkMcpServers.add(name);
        // 【補足】MCPServerConfig は位置引数のコンストラクタなので、各引数の意味を行末コメントで示している。
        // SDK サーバーは接続先（command/url 等）を持たず、type='sdk' によって制御プレーン経由のトランスポートが選ばれる。
        sdkServers[name] = new MCPServerConfig(
          undefined, // command （起動コマンド）
          undefined, // args （コマンド引数）
          undefined, // env （環境変数）
          undefined, // cwd （作業ディレクトリ）
          undefined, // url （SSE の URL）
          undefined, // httpUrl （Streamable HTTP の URL）
          undefined, // headers （HTTP ヘッダー）
          undefined, // tcp （WebSocket トランスポートの接続先）
          undefined, // timeout （タイムアウト）
          true, // trust - SDK servers are trusted （信頼フラグ — SDK サーバーは信頼済みとして扱う）
          undefined, // description （サーバーの説明）
          undefined, // includeTools （公開するツールの許可リスト）
          undefined, // excludeTools （除外するツール）
          undefined, // extensionName （提供元の拡張機能の名前）
          undefined, // oauth （OAuth の設定）
          undefined, // authProviderType （認証プロバイダー種別）
          undefined, // targetAudience （認証の対象オーディエンス）
          undefined, // targetServiceAccount （なりすまし対象のサービスアカウント）
          'sdk', // type （サーバー種別。'sdk' は SDK プロセス内サーバー）
        );
      }

      const sdkServerCount = Object.keys(sdkServers).length;
      if (sdkServerCount > 0) {
        try {
          this.context.config.addMcpServers(sdkServers);
          debugLogger.debug(
            `[SystemController] Added ${sdkServerCount} SDK MCP servers to config`,
          );
        } catch (error) {
          debugLogger.error(
            '[SystemController] Failed to add SDK MCP servers:',
            error,
          );
        }
      }
    }

    if (
      payload.mcpServers &&
      typeof payload.mcpServers === 'object' &&
      payload.mcpServers !== null
    ) {
      const externalServers: Record<string, MCPServerConfig> = {};
      for (const [name, serverConfig] of Object.entries(payload.mcpServers)) {
        const normalized = this.normalizeMcpServerConfig(
          name,
          serverConfig as CLIMcpServerConfig | undefined,
        );
        if (normalized) {
          externalServers[name] = normalized;
        }
      }

      const externalCount = Object.keys(externalServers).length;
      if (externalCount > 0) {
        try {
          this.context.config.addMcpServers(externalServers);
          debugLogger.debug(
            `[SystemController] Added ${externalCount} external MCP servers to config`,
          );
        } catch (error) {
          debugLogger.error(
            '[SystemController] Failed to add external MCP servers:',
            error,
          );
        }
      }
    }

    if (payload.agents && Array.isArray(payload.agents)) {
      try {
        this.context.config.setSessionSubagents(payload.agents);

        debugLogger.debug(
          `[SystemController] Added ${payload.agents.length} session subagents to config`,
        );
      } catch (error) {
        debugLogger.error(
          '[SystemController] Failed to add session subagents:',
          error,
        );
      }
    }

    // Build capabilities for response
    // 応答用の制御能力（capabilities）を組み立てる
    const capabilities = this.buildControlCapabilities();

    debugLogger.debug(
      `[SystemController] Initialized with ${this.context.sdkMcpServers.size} SDK MCP servers`,
    );

    return {
      subtype: 'initialize',
      session_id: this.context.config.getSessionId(),
      capabilities,
      ...(effortStatus ? { effort_status: effortStatus } : {}),
    };
  }

  /**
   * Build control capabilities for initialize control response
   *
   * This method constructs the control capabilities object that indicates
   * what control features are available. It is used exclusively in the
   * initialize control response.
   *
   * 日本語
   * initialize 制御応答用の制御能力（capabilities）を組み立てる。
   *
   * このメソッドは、どの制御機能が利用可能かを示す capabilities オブジェクトを構築する。
   * initialize の制御応答でのみ使われる。
   *
   * 【補足】多くの項目は `typeof config.xxx === 'function'` で Config がそのメソッドを持つかを実行時に確かめて決める。
   * SDK 側はこの値を見て、対応していない制御リクエストを送らないようにできる。
   * ControlService.system.getControlCapabilities() からも呼ばれる。
   */
  buildControlCapabilities(): Record<string, unknown> {
    const capabilities: Record<string, unknown> = {
      can_handle_can_use_tool: true,
      can_handle_hook_callback: false,
      can_set_permission_mode:
        typeof this.context.config.setApprovalMode === 'function',
      can_set_model: typeof this.context.config.setModel === 'function',
      can_set_effort:
        typeof this.context.config.setReasoningEffort === 'function',
      ...(this.context.config.isWorkflowModeSupported?.()
        ? { can_set_workflow_mode: true, can_get_workflow_mode: true }
        : {}),
      can_get_context_usage: true,
      can_get_available_models:
        typeof this.context.config.getAvailableModels === 'function',
      can_get_usage_info: true,
      // SDK MCP servers are supported - messages routed through control plane
      // SDK MCP サーバーに対応している — メッセージは制御プレーン経由で転送される
      can_handle_mcp_message: true,
    };

    return capabilities;
  }

  // 【補足】SDK から JSON で届いた外部 MCP サーバー設定（CLIMcpServerConfig）を、コアの MCPServerConfig クラスに変換する。
  // オブジェクトでなければ警告して null（=追加しない）。認証プロバイダー種別と OAuth 設定は個別に検証・正規化する。
  // SDK から指定できない項目（type, discoveryTimeoutMs など）は undefined を渡している。
  private normalizeMcpServerConfig(
    serverName: string,
    config?: CLIMcpServerConfig,
  ): MCPServerConfig | null {
    if (!config || typeof config !== 'object') {
      debugLogger.warn(
        `[SystemController] Ignoring invalid MCP server config for '${serverName}'`,
      );
      return null;
    }

    const authProvider = this.normalizeAuthProviderType(
      config.authProviderType,
    );
    const oauthConfig = this.normalizeOAuthConfig(config.oauth);

    return new MCPServerConfig(
      config.command,
      config.args,
      config.env,
      config.cwd,
      config.url,
      config.httpUrl,
      config.headers,
      config.tcp,
      config.timeout,
      config.trust,
      config.description,
      config.includeTools,
      config.excludeTools,
      config.extensionName,
      oauthConfig,
      authProvider,
      config.targetAudience,
      config.targetServiceAccount,
      undefined, // type （サーバー種別）
      undefined, // discoveryTimeoutMs （ツール探索のタイムアウト）
      undefined, // scope （設定のスコープ）
      undefined, // alwaysLoadTools （ツールを常に読み込むか）
      undefined, // agentPluginV1 （エージェントプラグイン v1 関連）
      config.versionNegotiation,
      config.appResourceMaxBytes,
      config.appResourceTimeoutMs,
    );
  }

  // 【補足】文字列を AuthProviderType 列挙値に検証する。既知の 3 種類以外は警告して undefined（指定なし扱い）にする。
  private normalizeAuthProviderType(
    value?: string,
  ): AuthProviderType | undefined {
    if (!value) {
      return undefined;
    }

    switch (value) {
      case AuthProviderType.DYNAMIC_DISCOVERY:
      case AuthProviderType.GOOGLE_CREDENTIALS:
      case AuthProviderType.SERVICE_ACCOUNT_IMPERSONATION:
        return value;
      default:
        debugLogger.warn(
          `[SystemController] Unsupported authProviderType '${value}', skipping`,
        );
        return undefined;
    }
  }

  // 【補足】SDK から届いた OAuth 設定から、既知のフィールドだけを取り出して MCPOAuthConfig を作り直す
  // （未知のフィールドを持ち込まないためのホワイトリスト的コピー）。
  private normalizeOAuthConfig(
    oauth?: CLIMcpServerConfig['oauth'],
  ): MCPOAuthConfig | undefined {
    if (!oauth) {
      return undefined;
    }

    return {
      enabled: oauth.enabled,
      clientId: oauth.clientId,
      clientSecret: oauth.clientSecret,
      authorizationUrl: oauth.authorizationUrl,
      tokenUrl: oauth.tokenUrl,
      scopes: oauth.scopes,
      audiences: oauth.audiences,
      redirectUri: oauth.redirectUri,
      tokenParamName: oauth.tokenParamName,
      registrationUrl: oauth.registrationUrl,
    };
  }

  /**
   * Handle interrupt request
   *
   * Triggers the interrupt callback to cancel current operations
   *
   * 日本語
   * interrupt リクエストを処理する。
   * 中断コールバックを起動し、現在の処理をキャンセルさせる。
   * 【補足】実際の中断処理は session.ts が ControlContext に登録した onInterrupt に任せている。
   */
  private async handleInterrupt(): Promise<Record<string, unknown>> {
    // Trigger interrupt callback if available
    // 中断コールバックがあれば起動する
    if (this.context.onInterrupt) {
      this.context.onInterrupt();
    }

    // Abort the main signal to cancel ongoing operations
    // 進行中の処理をキャンセルするためにメインのシグナルを中断する
    // 【注意: 実装との差異】このブロックは実際には中断せず、デバッグログを出すだけ（直下のコメントのとおり）。
    if (this.context.abortSignal && !this.context.abortSignal.aborted) {
      // Note: We can't directly abort the signal, but the onInterrupt callback should handle this
      // 注: ここからシグナルを直接中断することはできない（AbortSignal は読み取り専用で、中断は AbortController 側の操作）。
      // 代わりに onInterrupt コールバックがそれを担うはず。
      debugLogger.debug('[SystemController] Interrupt signal triggered');
    }

    debugLogger.debug('[SystemController] Interrupt handled');

    return { subtype: 'interrupt' };
  }

  /**
   * Handle continue_last_turn request
   *
   * Delegates to the session-provided callback, which classifies the last
   * turn from chat history and (when interrupted) schedules a continuation
   * turn. The response reports `{ accepted, interruption }`; the resumed
   * turn's output flows as regular stream messages afterwards.
   *
   * 日本語
   * continue_last_turn リクエストを処理する。
   *
   * セッションが提供するコールバックに委譲する。そのコールバックはチャット履歴から直前のターンを分類し、
   * （中断されていた場合は）続きのターンをスケジュールする。応答は `{ accepted, interruption }` を報告し、
   * 再開したターンの出力はその後、通常のストリームメッセージとして流れる。
   * 【補足】コールバックが未登録なのは配線ミスなので、原因が分かるメッセージ付きで例外にしている。
   */
  private async handleContinueLastTurn(): Promise<Record<string, unknown>> {
    if (!this.context.onContinueLastTurn) {
      throw new Error(
        'continue_last_turn callback (onContinueLastTurn) was not registered on ' +
          'ControlContext — check session wiring',
      );
    }

    const result = await this.context.onContinueLastTurn();
    debugLogger.debug('[SystemController] continue_last_turn handled:', result);

    return { subtype: 'continue_last_turn', ...result };
  }

  /**
   * Handle set_model request
   *
   * Implements actual model switching with validation and error handling
   *
   * 日本語
   * set_model リクエストを処理する。
   * 検証とエラー処理を伴って、実際にモデルを切り替える。
   */
  private async handleSetModel(
    payload: CLIControlSetModelRequest,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (signal.aborted) {
      throw new Error('Request aborted');
    }

    const model = payload.model;

    // Validate model parameter
    // model パラメーターを検証する
    if (typeof model !== 'string' || model.trim() === '') {
      throw new Error('Invalid model specified for set_model request');
    }

    try {
      // Attempt to set the model using config
      // Config を使ってモデルの設定を試みる
      await this.context.config.setModel(model);

      debugLogger.info(`[SystemController] Model switched to: ${model}`);

      return {
        subtype: 'set_model',
        model,
      };
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : 'Failed to set model';

      debugLogger.error(
        `[SystemController] Failed to set model ${model}:`,
        error,
      );

      throw new Error(errorMessage);
    }
  }

  /**
   * Handle set_effort request
   *
   * Sets the reasoning effort tier at runtime.
   *
   * 日本語
   * set_effort リクエストを処理する。
   * 実行時に推論の深さ（reasoning effort）の段階を設定する。
   * 【補足】applied は「指定どおり有効になったか」。thinking が無効、または他の設定（override）が優先される場合は false。
   */
  private async handleSetEffort(
    payload: CLIControlSetEffortRequest,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (signal.aborted) {
      throw new Error('Request aborted');
    }

    const effort = payload.effort;
    if (typeof effort !== 'string' || effort.trim() === '') {
      throw new Error('Invalid effort specified for set_effort request');
    }

    const normalized = normalizeReasoningEffort(effort);
    if (!normalized) {
      throw new Error(
        'Invalid effort value. Supported: low, medium, high, xhigh, max',
      );
    }

    try {
      const effortMatches = applyReasoningEffort(
        this.context.config,
        normalized,
      );
      const override =
        this.context.config.getReasoningEffortOverride?.() ?? null;
      const applied = effortMatches && override === null;

      debugLogger.info(
        `[SystemController] Reasoning effort set to: ${normalized} (applied: ${applied})`,
      );

      return {
        subtype: 'set_effort',
        effort: normalized,
        applied,
        override,
      };
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : 'Failed to set effort';

      debugLogger.error(
        `[SystemController] Failed to set effort ${effort}:`,
        error,
      );

      throw new Error(errorMessage);
    }
  }

  /**
   * Handle get_available_models request
   *
   * Returns the list of models available for the current auth type.
   *
   * 日本語
   * get_available_models リクエストを処理する。
   * 現在の認証タイプで利用可能なモデルの一覧を返す。
   * 【補足】画像専用モデル（imageOnly）は除外し、id / label / capabilities / contextWindowSize だけを返す。
   */
  private async handleGetAvailableModels(
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (signal.aborted) {
      throw new Error('Request aborted');
    }

    try {
      const models = this.context.config
        .getAvailableModels()
        .filter((model) => !model.imageOnly)
        .map(({ id, label, capabilities, contextWindowSize }) => ({
          id,
          label,
          capabilities,
          contextWindowSize,
        }));

      return {
        subtype: 'get_available_models',
        models,
      };
    } catch (error) {
      const errorMessage =
        error instanceof Error
          ? error.message
          : 'Failed to get available models';

      debugLogger.error(
        '[SystemController] Failed to get available models:',
        error,
      );

      throw new Error(errorMessage);
    }
  }

  /**
   * Handle get_usage_info request
   *
   * Returns usage dashboard data for the specified time range.
   *
   * 日本語
   * get_usage_info リクエストを処理する。
   * 指定された期間の利用状況ダッシュボードのデータを返す。
   * 【補足】`...dashboard` の後に subtype を書いているので、dashboard 側に同名キーがあっても subtype が優先される。
   */
  private async handleGetUsageInfo(
    payload: CLIControlGetUsageInfoRequest,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (signal.aborted) {
      throw new Error('Request aborted');
    }

    try {
      const range = payload.range;
      const dashboard = await loadUsageDashboard(range ? { range } : undefined);

      return {
        ...dashboard,
        subtype: 'get_usage_info',
      };
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : 'Failed to get usage info';

      debugLogger.error('[SystemController] Failed to get usage info:', error);

      throw new Error(errorMessage);
    }
  }

  /**
   * Handle supported_commands request
   *
   * Returns list of supported slash commands loaded dynamically
   *
   * 日本語
   * supported_commands リクエストを処理する。
   * 動的に読み込んだ、対応しているスラッシュコマンドの一覧を返す。
   */
  private async handleSupportedCommands(
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (signal.aborted) {
      throw new Error('Request aborted');
    }

    const slashCommands = await this.loadSlashCommandNames(signal);

    return {
      subtype: 'supported_commands',
      commands: slashCommands,
    };
  }

  /**
   * Load slash command names using getAvailableCommands
   *
   * 日本語
   * getAvailableCommands を使ってスラッシュコマンド名を読み込む。
   * 【補足】非対話モード（'non_interactive'）で使えるコマンドだけを対象にする
   * （実体は packages/cli/src/nonInteractiveCliCommands.ts）。失敗や中断時は例外にせず空配列を返す。
   *
   * @param signal - AbortSignal to respect for cancellation（キャンセルに従うための中断シグナル）
   * @returns Promise resolving to array of slash command names（スラッシュコマンド名の配列で解決する Promise）
   */
  private async loadSlashCommandNames(signal: AbortSignal): Promise<string[]> {
    if (signal.aborted) {
      return [];
    }

    try {
      const commands = await getAvailableCommands(
        this.context.config,
        signal,
        'non_interactive',
        this.context.settings,
      );

      if (signal.aborted) {
        return [];
      }

      // Extract command names and sort
      // コマンド名を取り出して並べ替える
      return commands.map((cmd) => cmd.name).sort();
    } catch (error) {
      // Check if the error is due to abort
      // エラーが中断によるものか確認する
      if (signal.aborted) {
        return [];
      }

      debugLogger.error(
        '[SystemController] Failed to load slash commands:',
        error,
      );
      return [];
    }
  }
}
