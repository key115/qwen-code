/**
 * Query class - Main orchestrator for SDK
 *
 * Manages SDK workflow, routes messages, and handles lifecycle.
 * Implements AsyncIterator protocol for message consumption.
 *
 * 日本語
 * SDK の処理をまとめる Query クラス。
 * SDK の処理の進行、メッセージの振り分け、開始と終了を管理する。
 * AsyncIterator を実装し、メッセージを非同期で順に受け取れるようにする。
 */

const DEFAULT_CAN_USE_TOOL_TIMEOUT = 60_000;
const DEFAULT_MCP_REQUEST_TIMEOUT = 60_000;
const DEFAULT_CONTROL_REQUEST_TIMEOUT = 60_000;
const DEFAULT_STREAM_CLOSE_TIMEOUT = 60_000;

import { randomUUID } from 'node:crypto';
import { SdkLogger } from '../utils/logger.js';
import type {
  SDKMessage,
  SDKUserMessage,
  CLIControlRequest,
  CLIControlResponse,
  ControlCancelRequest,
  PermissionSuggestion,
  WireSDKMcpServerConfig,
} from '../types/protocol.js';
import {
  isSDKUserMessage,
  isSDKAssistantMessage,
  isSDKSystemMessage,
  isSDKResultMessage,
  isSDKPartialAssistantMessage,
  isControlRequest,
  isControlResponse,
  isControlCancel,
} from '../types/protocol.js';
import type { Transport } from '../transport/Transport.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type {
  QueryOptions,
  CLIMcpServerConfig,
  EffortOverride,
  EffortStatus,
  EffortTier,
  WorkflowModeState,
} from '../types/types.js';
import { isSdkMcpServerConfig } from '../types/types.js';
import { Stream } from '../utils/Stream.js';
import { serializeJsonLine } from '../utils/jsonLines.js';
import { AbortError } from '../types/errors.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import {
  SdkControlServerTransport,
  type SdkControlServerTransportOptions,
} from '../daemon-mcp/SdkControlServerTransport.js';
import { ControlRequestType } from '../types/protocol.js';
import type { PermissionMode } from '../types/permission-mode.js';

interface PendingControlRequest {
  resolve: (response: Record<string, unknown> | null) => void;
  reject: (error: Error) => void;
  timeout: NodeJS.Timeout;
  abortController: AbortController;
}

interface PendingMcpResponse {
  resolve: (response: JSONRPCMessage) => void;
  reject: (error: Error) => void;
}

interface TransportWithEndInput extends Transport {
  endInput(): void;
}

const logger = SdkLogger.createLogger('Query');

function parseEffortStatus(value: unknown): EffortStatus | undefined {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('applied' in value) ||
    typeof value.applied !== 'boolean'
  ) {
    return undefined;
  }
  const record = value as {
    applied: boolean;
    override?: EffortOverride | null;
    reason?: unknown;
  };
  return {
    applied: record.applied,
    override: record.override ?? null,
    reason: typeof record.reason === 'string' ? record.reason : undefined,
  };
}

function parseWorkflowModeState(
  value: Record<string, unknown> | null,
): WorkflowModeState {
  if (
    !value ||
    typeof value.requested !== 'boolean' ||
    typeof value.available !== 'boolean' ||
    typeof value.effective !== 'boolean' ||
    value.effective !== (value.requested && value.available) ||
    (value.reason !== undefined && typeof value.reason !== 'string')
  ) {
    throw new Error('Invalid Workflow mode response from CLI');
  }
  return {
    requested: value.requested,
    available: value.available,
    effective: value.effective,
    ...(typeof value.reason === 'string' ? { reason: value.reason } : {}),
  };
}

export class Query implements AsyncIterable<SDKMessage> {
  private transport: Transport;
  private options: QueryOptions;
  private sessionId: string;
  private inputStream: Stream<SDKMessage>;
  private sdkMessages: AsyncGenerator<SDKMessage>;
  private abortController: AbortController;
  private pendingControlRequests: Map<string, PendingControlRequest> =
    new Map();
  private pendingMcpResponses: Map<string, PendingMcpResponse> = new Map();
  private sdkMcpTransports: Map<string, SdkControlServerTransport> = new Map();
  private sdkMcpServers: Map<string, McpServer> = new Map();
  readonly initialized: Promise<void>;
  private initialEffortStatus: EffortStatus | undefined;
  private workflowModeSupported = false;
  private closed = false;
  private messageRouterStarted = false;
  private transportReadFinalized = false;

  private firstResultReceivedPromise?: Promise<void>;
  private firstResultReceivedResolve?: () => void;

  private readonly isSingleTurn: boolean;
  private abortHandler: (() => void) | null = null;

  constructor(
    transport: Transport,
    options: QueryOptions,
    singleTurn: boolean = false,
  ) {
    this.transport = transport;
    this.options = options;
    // When forkSession is true, sessionId is a fresh UUID (computed in createQuery)
    // that should be used instead of the resume (source) session ID
    //
    // 日本語
    // forkSession が true なら、createQuery で新しく生成した UUID を sessionId に使う。
    // resume で指定した分岐元のセッション ID は引き継がない。
    this.sessionId = options.forkSession
      ? (options.sessionId ?? randomUUID())
      : (options.resume ?? options.sessionId ?? randomUUID());
    this.inputStream = new Stream<SDKMessage>();
    this.abortController = options.abortController ?? new AbortController();
    this.isSingleTurn = singleTurn;

    /**
     * Create async generator proxy to ensure stream.next() is called at least once.
     * The generator will start iterating when the user begins iteration.
     * This ensures readResolve/readReject are set up as soon as iteration starts.
     * If errors occur before iteration starts, they'll be stored in hasError and
     * properly rejected when the user starts iterating.
     *
     * 日本語
     * 非同期ジェネレーターで仲介し、反復の開始時に stream.next() を少なくとも 1 回呼ぶ。
     * この時点で readResolve と readReject が設定される。
     * 反復の開始前に発生したエラーは hasError に保持し、開始時にエラーとして返す。
     */
    this.sdkMessages = this.readSdkMessages();

    /**
     * Promise that resolves when the first SDKResultMessage is received.
     * Used to coordinate endInput() timing - ensures all initialization
     * (SDK MCP servers, control responses) is complete before closing CLI stdin.
     *
     * 日本語
     * 最初の SDKResultMessage を受け取ると完了する Promise。
     * endInput() を呼ぶタイミングの調整に使う。SDK 内の MCP サーバーや制御応答などの
     * 初期化が済んでから、CLI の標準入力を閉じる。
     */
    this.firstResultReceivedPromise = new Promise((resolve) => {
      this.firstResultReceivedResolve = resolve;
    });

    /**
     * Handle abort signal if controller is provided and already aborted or will be aborted.
     * If already aborted, set error immediately. Otherwise, listen for abort events
     * and set abort error on the stream before closing.
     *
     * 日本語
     * AbortController が渡された場合に中断を処理する。すでに中断済みならすぐにエラーにする。
     * まだなら中断イベントを購読し、ストリームを閉じる前に中断エラーを設定する。
     */
    if (this.abortController.signal.aborted) {
      this.inputStream.error(new AbortError('Query aborted by user'));
      this.close().catch((err) => {
        logger.error('Error during abort cleanup:', err);
      });
    } else {
      this.abortHandler = () => {
        this.inputStream.error(new AbortError('Query aborted by user'));
        this.close().catch((err) => {
          logger.error('Error during abort cleanup:', err);
        });
      };
      this.abortController.signal.addEventListener('abort', this.abortHandler);
    }

    this.initialized = this.initialize();
    this.initialized.catch((error) => {
      // Propagate initialization errors to inputStream so users can catch them
      //
      // 日本語
      // 初期化エラーを inputStream に伝えて、呼び出し側が捕捉できるようにする。
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      if (
        errorMessage.includes('Query is closed') &&
        this.transport.exitError
      ) {
        // If query was closed due to transport error, propagate the transport error
        //
        // 日本語
        // トランスポートのエラーでクエリが閉じた場合は、元のエラーを伝える。
        this.inputStream.error(this.transport.exitError);
      } else {
        this.inputStream.error(
          error instanceof Error ? error : new Error(errorMessage),
        );
      }
      this.close().catch((cleanupError) => {
        logger.error('Error during initialization cleanup:', cleanupError);
      });
    });

    this.startMessageRouter();
  }

  private async initializeSdkMcpServers(): Promise<void> {
    if (!this.options.mcpServers) {
      return;
    }

    const connectionPromises: Array<Promise<void>> = [];

    // Extract SDK MCP servers from the unified mcpServers config
    //
    // 日本語
    // 共通の mcpServers 設定から、SDK に組み込まれた MCP サーバーを取り出す。
    for (const [key, config] of Object.entries(this.options.mcpServers)) {
      if (!isSdkMcpServerConfig(config)) {
        continue; // Skip external MCP servers（外部の MCP サーバーは対象外。）
      }

      // Use the name from SDKMcpServerConfig, fallback to key for backwards compatibility
      //
      // 日本語
      // SDKMcpServerConfig の名前を使う。互換性のため、省略時は設定のキーを使用する。
      const serverName = config.name || key;
      const server = config.instance;

      // Create transport options with callback to route MCP server responses
      //
      // 日本語
      // MCP サーバーからの応答を振り分けるコールバックを設定する。
      const transportOptions: SdkControlServerTransportOptions = {
        sendToQuery: async (message: JSONRPCMessage) => {
          this.handleMcpServerResponse(serverName, message);
        },
        serverName,
      };

      const sdkTransport = new SdkControlServerTransport(transportOptions);

      // Connect server to transport and only register on success
      //
      // 日本語
      // サーバーをトランスポートに接続し、成功した場合に登録する。
      const connectionPromise = server
        .connect(sdkTransport)
        .then(() => {
          // Only add to maps after successful connection
          //
          // 日本語
          // マップへの追加は接続に成功してから行う。
          this.sdkMcpServers.set(serverName, server);
          this.sdkMcpTransports.set(serverName, sdkTransport);
          logger.debug(`SDK MCP server '${serverName}' connected to transport`);
        })
        .catch((error) => {
          logger.error(
            `Failed to connect SDK MCP server '${serverName}' to transport:`,
            error,
          );
          // Don't throw - one failed server shouldn't prevent others
          //
          // 日本語
          // 一つのサーバーへの接続に失敗しても、ほかの接続を続ける。
        });

      connectionPromises.push(connectionPromise);
    }

    // Wait for all connection attempts to complete
    //
    // 日本語
    // すべての接続処理が終わるまで待つ。
    await Promise.all(connectionPromises);

    if (this.sdkMcpServers.size > 0) {
      logger.info(
        `Initialized ${this.sdkMcpServers.size} SDK MCP server(s): ${Array.from(this.sdkMcpServers.keys()).join(', ')}`,
      );
    }
  }

  /**
   * Handle response messages from SDK MCP servers
   *
   * When an MCP server sends a response via transport.send(), this callback
   * routes it back to the pending request that's waiting for it.
   *
   * 日本語
   * SDK 内の MCP サーバーからの応答を処理する。
   * MCP サーバーが transport.send() で応答を送ると、このコールバックが
   * 応答を待っている要求に振り分ける。
   */
  private handleMcpServerResponse(
    serverName: string,
    message: JSONRPCMessage,
  ): void {
    // Check if this is a response with an id
    //
    // 日本語
    // ID を持つ応答かどうかを確認する。
    if ('id' in message && message.id !== null && message.id !== undefined) {
      const key = `${serverName}:${message.id}`;
      const pending = this.pendingMcpResponses.get(key);
      if (pending) {
        logger.debug(
          `Routing MCP response for server '${serverName}', id: ${message.id}`,
        );
        pending.resolve(message);
        this.pendingMcpResponses.delete(key);
        return;
      }
    }

    // If no pending request found, log a warning (this shouldn't happen normally)
    //
    // 日本語
    // 通常は対応する保留中の要求がある。見つからなければ警告を記録する。
    logger.warn(
      `Received MCP server response with no pending request: server='${serverName}'`,
      message,
    );
  }

  /**
   * Get SDK MCP servers config for CLI initialization
   *
   * Only SDK servers are sent in the initialize request.
   *
   * 日本語
   * CLI の初期化に渡す MCP サーバー設定を取得する。
   * 初期化要求には SDK 内で動くサーバーだけを含める。
   */
  private getSdkMcpServersForCli(): Record<string, WireSDKMcpServerConfig> {
    const sdkServers: Record<string, WireSDKMcpServerConfig> = {};

    for (const [name] of this.sdkMcpServers.entries()) {
      sdkServers[name] = { type: 'sdk', name };
    }

    return sdkServers;
  }

  /**
   * Get external MCP servers (non-SDK) that should be managed by the CLI
   *
   * 日本語
   * CLI が管理する外部 MCP サーバーの設定を取得する。
   */
  private getMcpServersForCli(): Record<string, CLIMcpServerConfig> {
    if (!this.options.mcpServers) {
      return {};
    }

    const externalServers: Record<string, CLIMcpServerConfig> = {};

    for (const [name, config] of Object.entries(this.options.mcpServers)) {
      if (isSdkMcpServerConfig(config)) {
        continue;
      }
      externalServers[name] = config as CLIMcpServerConfig;
    }

    return externalServers;
  }

  private async initialize(): Promise<void> {
    try {
      logger.debug('Initializing Query');

      // Initialize SDK MCP servers and wait for connections
      //
      // 日本語
      // SDK 内の MCP サーバーを初期化し、接続が終わるまで待つ。
      await this.initializeSdkMcpServers();

      // Get only successfully connected SDK servers for CLI
      //
      // 日本語
      // 接続に成功した SDK 内の MCP サーバーだけを CLI に渡す。
      const sdkMcpServersForCli = this.getSdkMcpServersForCli();
      const mcpServersForCli = this.getMcpServersForCli();

      const response = await this.sendControlRequest(
        ControlRequestType.INITIALIZE,
        {
          hooks: null,
          timeout: this.options.timeout?.canUseTool
            ? { canUseTool: this.options.timeout.canUseTool }
            : undefined,
          sdkMcpServers:
            Object.keys(sdkMcpServersForCli).length > 0
              ? sdkMcpServersForCli
              : undefined,
          mcpServers:
            Object.keys(mcpServersForCli).length > 0
              ? mcpServersForCli
              : undefined,
          agents: this.options.agents,
          effort: this.options.effort,
          workflowMode: this.options.workflowMode,
        },
      );
      const capabilities = response?.['capabilities'];
      this.workflowModeSupported =
        typeof capabilities === 'object' &&
        capabilities !== null &&
        'can_set_workflow_mode' in capabilities &&
        capabilities.can_set_workflow_mode === true;
      if (
        this.options.workflowMode !== undefined &&
        !this.workflowModeSupported
      ) {
        throw new Error('The CLI does not support session Workflow mode');
      }
      this.initialEffortStatus = parseEffortStatus(response?.['effort_status']);
      if (this.initialEffortStatus?.applied === false) {
        // The CLI-side reason joins every cause that holds; prefer it over
        // re-deriving one so no cause is silently dropped here.
        //
        // 日本語
        // CLI が返す理由には該当した原因がすべて含まれる。
        // 原因の取りこぼしを防ぐため、SDK 側で理由を再構成せずにそのまま使う。
        const reason =
          this.initialEffortStatus.reason ??
          (this.initialEffortStatus.override
            ? `${this.initialEffortStatus.override.source}.${this.initialEffortStatus.override.field} takes precedence`
            : 'thinking may be disabled');
        logger.warn(`Initial reasoning effort was not applied (${reason})`);
      }
      logger.info('Query initialized successfully');
    } catch (error) {
      logger.error('Initialization error:', error);
      throw error;
    }
  }

  private startMessageRouter(): void {
    if (this.messageRouterStarted) {
      return;
    }

    this.messageRouterStarted = true;

    (async () => {
      try {
        for await (const message of this.transport.readMessages()) {
          await this.routeMessage(message);

          if (this.closed) {
            break;
          }
        }

        this.finishTransportRead();
      } catch (error) {
        // A transport-level crash (not clean EOF) must still reject every
        // pending control + MCP request, otherwise continueLastTurn() and MCP
        // callers hang until their timeout (MCP responses have none). Route
        // through finishTransportRead so the real error propagates.
        //
        // 日本語
        // 正常な EOF とは異なり、トランスポートが異常終了した場合は、
        // 保留中の制御要求と MCP 要求をすべてエラーとして終える。
        // そうしないと continueLastTurn() などはタイムアウトまで待ち続ける。MCP の応答にはタイムアウトがない。
        // finishTransportRead を経由して元のエラーを伝える。
        this.finishTransportRead(
          error instanceof Error ? error : new Error(String(error)),
        );
      }
    })();
  }

  private async routeMessage(message: unknown): Promise<void> {
    if (isControlRequest(message)) {
      await this.handleControlRequest(message);
      return;
    }

    if (isControlResponse(message)) {
      this.handleControlResponse(message);
      return;
    }

    if (isControlCancel(message)) {
      this.handleControlCancelRequest(message);
      return;
    }

    if (isSDKSystemMessage(message)) {
      /**
       * SystemMessage contains session info (cwd, tools, model, etc.)
       * that should be passed to user.
       *
       * 日本語
       * SystemMessage に含まれる作業ディレクトリ、ツール、モデルなどのセッション情報を
       * 呼び出し側に渡す。
       */
      this.inputStream.enqueue(message);
      return;
    }

    if (isSDKResultMessage(message)) {
      if (this.firstResultReceivedResolve) {
        this.firstResultReceivedResolve();
      }
      /**
       * In single-turn mode, automatically close input after receiving result
       * to signal completion to the CLI.
       *
       * 日本語
       * 1 ターンのモードでは、結果を受信すると入力を自動で閉じ、CLI に完了を知らせる。
       */
      if (this.isSingleTurn && 'endInput' in this.transport) {
        (this.transport as TransportWithEndInput).endInput();
      }
      this.inputStream.enqueue(message);
      return;
    }

    if (
      isSDKAssistantMessage(message) ||
      isSDKUserMessage(message) ||
      isSDKPartialAssistantMessage(message)
    ) {
      this.inputStream.enqueue(message);
      return;
    }

    logger.warn('Unknown message type:', message);
    this.inputStream.enqueue(message as SDKMessage);
  }

  private finishTransportRead(error?: Error): void {
    // Idempotent: close() and the transport-read loop can both reach here.
    //
    // 日本語
    // close() とトランスポートを読むループの両方から呼ばれるため、複数回実行しても結果は同じ。
    if (this.transportReadFinalized) {
      return;
    }
    this.transportReadFinalized = true;

    const rejectionError =
      error ??
      this.transport.exitError ??
      new Error('Transport closed before control response');

    // Surface a single correlatable line when the transport dies with work
    // still in flight (e.g. the CLI subprocess crashes mid-continuation):
    // otherwise oncall sees only scattered rejected promises with no anchor.
    //
    // 日本語
    // トランスポートが処理途中で異常終了した場合、対応する障害を特定できるログを 1 行残す。
    // たとえば、ターンを再開した直後に CLI の子プロセスが落ちる場合がある。
    // ログがなければ、運用担当者は個々の Promise のエラーを共通の原因と結び付けられない。
    const pendingCount =
      this.pendingControlRequests.size + this.pendingMcpResponses.size;
    if (pendingCount > 0) {
      logger.error('Transport finalized with pending requests rejected', {
        pendingControl: this.pendingControlRequests.size,
        pendingMcp: this.pendingMcpResponses.size,
        error: rejectionError.message,
      });
    }

    for (const pending of this.pendingControlRequests.values()) {
      pending.abortController.abort();
      clearTimeout(pending.timeout);
      pending.reject(rejectionError);
    }
    this.pendingControlRequests.clear();

    for (const pending of this.pendingMcpResponses.values()) {
      pending.reject(rejectionError);
    }
    this.pendingMcpResponses.clear();

    // Skip stream finalization if close() already settled the stream.
    //
    // 日本語
    // close() がすでにストリームを終了していれば、ここでの終了処理は省く。
    if (this.inputStream.hasError === undefined) {
      if (this.abortController.signal.aborted) {
        this.inputStream.error(new AbortError('Query aborted'));
      } else if (error) {
        this.inputStream.error(error);
      } else {
        this.inputStream.done();
      }
    }
  }

  private async handleControlRequest(
    request: CLIControlRequest,
  ): Promise<void> {
    const { request_id, request: payload } = request;

    logger.debug(`Handling control request: ${payload.subtype}`);
    const requestAbortController = new AbortController();

    try {
      let response: Record<string, unknown> | null = null;

      switch (payload.subtype) {
        case 'can_use_tool':
          response = await this.handlePermissionRequest(
            payload.tool_name,
            payload.input as Record<string, unknown>,
            payload.permission_suggestions,
            requestAbortController.signal,
          );
          break;

        case 'mcp_message':
          response = await this.handleMcpMessage(
            payload.server_name,
            payload.message as unknown as JSONRPCMessage,
          );
          break;

        default:
          throw new Error(
            `Unknown control request subtype: ${payload.subtype}`,
          );
      }

      await this.sendControlResponse(request_id, true, response);
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      logger.error(`Control request error (${payload.subtype}):`, errorMessage);
      await this.sendControlResponse(request_id, false, errorMessage);
    }
  }

  private async handlePermissionRequest(
    toolName: string,
    toolInput: Record<string, unknown>,
    permissionSuggestions: PermissionSuggestion[] | null,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    /* Default deny all wildcard tool requests （ワイルドカードでツール全体を指定した権限要求は既定で拒否する。） */
    if (!this.options.canUseTool) {
      return { behavior: 'deny', message: 'Denied' };
    }

    let timeoutId: NodeJS.Timeout | undefined;
    try {
      const canUseToolTimeout =
        this.options.timeout?.canUseTool ?? DEFAULT_CAN_USE_TOOL_TIMEOUT;
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutId = setTimeout(
          () => reject(new Error('Permission callback timeout')),
          canUseToolTimeout,
        );
      });

      const result = await Promise.race([
        Promise.resolve(
          this.options.canUseTool(toolName, toolInput, {
            signal,
            suggestions: permissionSuggestions,
          }),
        ),
        timeoutPromise,
      ]);

      if (result.behavior === 'allow') {
        return {
          behavior: 'allow',
          updatedInput: result.updatedInput ?? toolInput,
        };
      } else {
        return {
          behavior: 'deny',
          message: result.message ?? 'Denied',
          ...(result.interrupt !== undefined
            ? { interrupt: result.interrupt }
            : {}),
        };
      }
    } catch (error) {
      /**
       * Timeout or error → deny (fail-safe).
       * This ensures that any issues with the permission callback
       * result in a safe default of denying access.
       *
       * 日本語
       * 権限確認のコールバックが時間内に完了しないか、エラーになった場合はアクセスを拒否する。
       */
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      logger.warn(
        'Permission callback error (denying by default):',
        errorMessage,
      );
      return {
        behavior: 'deny',
        message: `Permission check failed: ${errorMessage}`,
      };
    } finally {
      if (timeoutId) {
        clearTimeout(timeoutId);
      }
    }
  }

  private async handleMcpMessage(
    serverName: string,
    message: JSONRPCMessage,
  ): Promise<Record<string, unknown>> {
    const transport = this.sdkMcpTransports.get(serverName);
    if (!transport) {
      throw new Error(
        `MCP server '${serverName}' not found in SDK-embedded servers`,
      );
    }

    /**
     * Check if this is a request (has method and id) or notification.
     * Requests need to wait for a response, while notifications are just routed.
     *
     * 日本語
     * method と id を持つ要求か、通知かを確認する。
     * 要求では応答を待ち、通知は送り先に転送する。
     */
    const isRequest =
      'method' in message && 'id' in message && message.id !== null;

    if (isRequest) {
      const response = await this.handleMcpRequest(
        serverName,
        message,
        transport,
      );
      return { mcp_response: response };
    } else {
      transport.handleMessage(message);
      return { mcp_response: { jsonrpc: '2.0', result: {}, id: 0 } };
    }
  }

  private handleMcpRequest(
    serverName: string,
    message: JSONRPCMessage,
    transport: SdkControlServerTransport,
  ): Promise<JSONRPCMessage> {
    const messageId = 'id' in message ? message.id : null;
    const key = `${serverName}:${messageId}`;

    return new Promise((resolve, reject) => {
      const mcpRequestTimeout =
        this.options.timeout?.mcpRequest ?? DEFAULT_MCP_REQUEST_TIMEOUT;
      const timeout = setTimeout(() => {
        this.pendingMcpResponses.delete(key);
        reject(new Error('MCP request timeout'));
      }, mcpRequestTimeout);

      const cleanup = () => {
        clearTimeout(timeout);
        this.pendingMcpResponses.delete(key);
      };

      const resolveAndCleanup = (response: JSONRPCMessage) => {
        cleanup();
        resolve(response);
      };

      const rejectAndCleanup = (error: Error) => {
        cleanup();
        reject(error);
      };

      // Register pending response handler
      //
      // 日本語
      // 保留中の応答を受け取る処理を登録する。
      this.pendingMcpResponses.set(key, {
        resolve: resolveAndCleanup,
        reject: rejectAndCleanup,
      });

      // Deliver message to MCP server via transport.onmessage
      // The server will process it and call transport.send() with the response,
      // which triggers handleMcpServerResponse to resolve our pending promise
      //
      // 日本語
      // transport.onmessage から MCP サーバーにメッセージを届ける。
      // サーバーがメッセージを処理し、transport.send() を呼んで応答を返す。
      // その応答を handleMcpServerResponse が受け取り、待機中の Promise が完了する。
      transport.handleMessage(message);
    });
  }

  private handleControlResponse(response: CLIControlResponse): void {
    const { response: payload } = response;
    const request_id = payload.request_id;

    const pending = this.pendingControlRequests.get(request_id);
    if (!pending) {
      logger.warn(
        'Received response for unknown request:',
        request_id,
        JSON.stringify(payload),
      );
      return;
    }

    clearTimeout(pending.timeout);
    this.pendingControlRequests.delete(request_id);

    if (payload.subtype === 'success') {
      logger.debug(
        `Control response success for request: ${request_id}: ${JSON.stringify(payload.response)}`,
      );
      pending.resolve(payload.response as Record<string, unknown> | null);
    } else {
      /**
       * Extract error message from error field.
       * Error can be either a string or an object with a message property.
       *
       * 日本語
       * error フィールドからエラーメッセージを取り出す。
       * エラーは文字列か、message プロパティを持つオブジェクトで返る。
       */
      const errorMessage =
        typeof payload.error === 'string'
          ? payload.error
          : (payload.error?.message ?? 'Unknown error');
      logger.error(
        `Control response error for request ${request_id}:`,
        errorMessage,
      );
      pending.reject(new Error(errorMessage));
    }
  }

  private handleControlCancelRequest(request: ControlCancelRequest): void {
    const { request_id } = request;

    if (!request_id) {
      logger.warn('Received cancel request without request_id');
      return;
    }

    const pending = this.pendingControlRequests.get(request_id);
    if (pending) {
      logger.debug(`Cancelling control request: ${request_id}`);
      pending.abortController.abort();
      clearTimeout(pending.timeout);
      this.pendingControlRequests.delete(request_id);
      pending.reject(new AbortError('Request cancelled'));
    }
  }

  private async sendControlRequest(
    subtype: string,
    data: Record<string, unknown> = {},
  ): Promise<Record<string, unknown> | null> {
    if (this.closed) {
      return Promise.reject(new Error('Query is closed'));
    }

    // Check if transport has already exited with an error
    //
    // 日本語
    // トランスポートがすでにエラーで終了していないか確認する。
    if (this.transport.exitError) {
      return Promise.reject(this.transport.exitError);
    }

    if (subtype !== ControlRequestType.INITIALIZE) {
      // Ensure all other control requests get processed after initialization
      //
      // 日本語
      // 初期化を終えてから、そのほかの制御要求を処理する。
      await this.initialized;
    }

    const requestId = randomUUID();

    const request: CLIControlRequest = {
      type: 'control_request',
      request_id: requestId,
      request: {
        subtype: subtype as never,
        ...data,
      } as CLIControlRequest['request'],
    };

    const responsePromise = new Promise<Record<string, unknown> | null>(
      (resolve, reject) => {
        const abortController = new AbortController();
        const controlRequestTimeout =
          this.options.timeout?.controlRequest ??
          DEFAULT_CONTROL_REQUEST_TIMEOUT;
        const timeout = setTimeout(() => {
          this.pendingControlRequests.delete(requestId);
          reject(new Error(`Control request timeout: ${subtype}`));
        }, controlRequestTimeout);

        this.pendingControlRequests.set(requestId, {
          resolve,
          reject,
          timeout,
          abortController,
        });
      },
    );

    try {
      this.transport.write(serializeJsonLine(request));
    } catch (error) {
      const pending = this.pendingControlRequests.get(requestId);
      if (pending) {
        clearTimeout(pending.timeout);
        this.pendingControlRequests.delete(requestId);
      }
      const errorMsg = error instanceof Error ? error.message : String(error);
      logger.error(`Failed to send control request: ${errorMsg}`);
      return Promise.reject(
        new Error(`Failed to send control request: ${errorMsg}`),
      );
    }

    return responsePromise;
  }

  private async sendControlResponse(
    requestId: string,
    success: boolean,
    responseOrError: Record<string, unknown> | null | string,
  ): Promise<void> {
    const response: CLIControlResponse = {
      type: 'control_response',
      response: success
        ? {
            subtype: 'success',
            request_id: requestId,
            response: responseOrError as Record<string, unknown> | null,
          }
        : {
            subtype: 'error',
            request_id: requestId,
            error: responseOrError as string,
          },
    };

    try {
      this.transport.write(serializeJsonLine(response));
    } catch (error) {
      // Write failed - log and ignore since response cannot be delivered
      //
      // 日本語
      // 書き込みに失敗した場合、応答は送れないためログに記録して処理を続ける。
      const errorMsg = error instanceof Error ? error.message : String(error);
      logger.warn(
        `Failed to send control response for request ${requestId}: ${errorMsg}`,
      );
    }
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }

    this.closed = true;

    // Remove abort listener to prevent memory leak
    //
    // 日本語
    // メモリリークを防ぐため、中断イベントの購読を解除する。
    if (this.abortHandler) {
      this.abortController.signal.removeEventListener(
        'abort',
        this.abortHandler,
      );
      this.abortHandler = null;
    }

    // Start teardown so the transport can record an already-visible exit
    // failure before we settle pending requests. Still clean them up if a
    // transport throws synchronously instead of returning a rejected promise.
    //
    // 日本語
    // 先に終了処理を開始し、保留中の要求を終える前に、
    // すでに発生した終了エラーをトランスポートが記録できるようにする。
    // トランスポートが Promise を返さず同期的に例外を送出した場合も、保留中の要求を片付ける。
    let closing: Promise<void>;
    try {
      closing = this.transport.close();
    } catch (error) {
      closing = Promise.reject(error);
    }

    // Use transport's exit error if available, otherwise use generic error
    //
    // 日本語
    // トランスポートの終了エラーがあれば使い、取得できなければ汎用エラーを使う。
    const transportError = this.transport.exitError;
    const rejectionError = transportError ?? new Error('Query is closed');

    for (const pending of this.pendingControlRequests.values()) {
      pending.abortController.abort();
      clearTimeout(pending.timeout);
      pending.reject(rejectionError);
    }
    this.pendingControlRequests.clear();

    // Clean up pending MCP responses
    //
    // 日本語
    // 応答待ちの MCP 要求を片付ける。
    for (const pending of this.pendingMcpResponses.values()) {
      pending.reject(rejectionError);
    }
    this.pendingMcpResponses.clear();

    await closing;

    /**
     * Complete input stream - check if aborted first.
     * Only set error/done if stream doesn't already have an error state.
     *
     * 日本語
     * 中断されていないか確認してから入力ストリームを終了する。
     * error と done は、ストリームにまだエラーが設定されていない場合だけ設定する。
     */
    if (this.inputStream.hasError === undefined) {
      if (this.abortController.signal.aborted) {
        this.inputStream.error(new AbortError('Query aborted'));
      } else {
        this.inputStream.done();
      }
    }

    for (const transport of this.sdkMcpTransports.values()) {
      try {
        await transport.close();
      } catch (error) {
        logger.error('Error closing MCP transport:', error);
      }
    }
    this.sdkMcpTransports.clear();
    logger.info('Query is closed');
  }

  private async *readSdkMessages(): AsyncGenerator<SDKMessage> {
    for await (const message of this.inputStream) {
      yield message;
    }
  }

  async next(...args: [] | [unknown]): Promise<IteratorResult<SDKMessage>> {
    return this.sdkMessages.next(...args);
  }

  async return(value?: unknown): Promise<IteratorResult<SDKMessage>> {
    return this.sdkMessages.return(value);
  }

  async throw(e?: unknown): Promise<IteratorResult<SDKMessage>> {
    return this.sdkMessages.throw(e);
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKMessage> {
    return this.sdkMessages;
  }

  async streamInput(messages: AsyncIterable<SDKUserMessage>): Promise<void> {
    if (this.closed) {
      throw new Error('Query is closed');
    }

    try {
      /**
       * Wait for initialization to complete before sending messages.
       * This prevents "write after end" errors when streamInput is called
       * with an empty iterable before initialization finishes.
       *
       * 日本語
       * メッセージを送る前に初期化の完了を待つ。
       * 初期化完了前に空のイテラブルを渡して streamInput を呼ぶと、閉じたストリームへの
       * 書き込みを試みることがあるためである。
       */
      await this.initialized;

      for await (const message of messages) {
        if (this.abortController.signal.aborted) {
          break;
        }
        this.transport.write(serializeJsonLine(message));
      }

      /**
       * After all user messages are sent (for-await loop ended), determine when to
       * close the CLI's stdin via endInput().
       *
       * - If a result message was already received: All initialization (SDK MCP servers,
       *   control responses, etc.) is complete, safe to close stdin immediately.
       * - If no result yet: Wait for either the result to arrive, or the timeout to expire.
       *   This gives pending control_responses from SDK MCP servers or other modules
       *   time to complete their initialization before we close the input stream.
       *
       * The timeout ensures we don't hang indefinitely - either the turn proceeds
       * normally, or it fails with a timeout, but Promise.race will always resolve.
       *
       * 日本語
       * ユーザーメッセージをすべて送信し、for-await ループが終わったら、
       * endInput() で CLI の標準入力を閉じる時点を決める。
       * - 結果メッセージを受信済みなら、SDK 内の MCP サーバーや制御応答などの初期化はすべて完了しているため、すぐに閉じられる。
       * - 結果をまだ受信していなければ、結果の受信かタイムアウトを待つ。
       *   その間に、SDK 内の MCP サーバーなどから保留中の control_responses が届き、初期化を終えられる。
       * ターンが通常どおり進むか、タイムアウトで終了する。どちらの場合も Promise.race が完了するため、待機は無期限に続かない。
       */
      if (this.firstResultReceivedPromise) {
        const streamCloseTimeout =
          this.options.timeout?.streamClose ?? DEFAULT_STREAM_CLOSE_TIMEOUT;
        let timeoutId: NodeJS.Timeout | undefined;

        const timeoutPromise = new Promise<void>((resolve) => {
          timeoutId = setTimeout(() => {
            logger.info('streamCloseTimeout resolved');
            resolve();
          }, streamCloseTimeout);
        });

        await Promise.race([this.firstResultReceivedPromise, timeoutPromise]);

        if (timeoutId) {
          clearTimeout(timeoutId);
        }
      }

      this.endInput();
    } catch (error) {
      if (this.abortController.signal.aborted) {
        logger.info('Aborted during input streaming');
        this.inputStream.error(
          new AbortError('Query aborted during input streaming'),
        );
        return;
      }
      throw error;
    }
  }

  endInput(): void {
    if (this.closed) {
      throw new Error('Query is closed');
    }

    if (
      'endInput' in this.transport &&
      typeof this.transport.endInput === 'function'
    ) {
      (this.transport as TransportWithEndInput).endInput();
    }
  }

  async interrupt(): Promise<void> {
    await this.sendControlRequest(ControlRequestType.INTERRUPT);
  }

  /**
   * Continue the most recent unfinished turn without appending a synthetic user
   * message. Output arrives as regular messages on this Query's async iterator.
   *
   * 日本語
   * 人工的なユーザーメッセージを履歴に追加せず、直近の未完了ターンを再開する。
   * 出力はこの Query の非同期イテレーターから通常のメッセージとして届く。
   */
  async continueLastTurn(): Promise<Record<string, unknown> | null> {
    return this.sendControlRequest(ControlRequestType.CONTINUE_LAST_TURN);
  }

  async setPermissionMode(mode: PermissionMode): Promise<void> {
    await this.sendControlRequest(ControlRequestType.SET_PERMISSION_MODE, {
      mode,
    });
  }

  async setModel(model: string): Promise<void> {
    await this.sendControlRequest(ControlRequestType.SET_MODEL, { model });
  }

  async getWorkflowMode(): Promise<WorkflowModeState> {
    await this.initialized;
    if (!this.workflowModeSupported) {
      throw new Error('The CLI does not support session Workflow mode');
    }
    return parseWorkflowModeState(
      await this.sendControlRequest(ControlRequestType.GET_WORKFLOW_MODE),
    );
  }

  async setWorkflowMode(enabled: boolean): Promise<WorkflowModeState> {
    if (typeof enabled !== 'boolean') {
      throw new Error('Workflow mode must be a boolean');
    }
    await this.initialized;
    if (!this.workflowModeSupported) {
      throw new Error('The CLI does not support session Workflow mode');
    }
    return parseWorkflowModeState(
      await this.sendControlRequest(ControlRequestType.SET_WORKFLOW_MODE, {
        enabled,
      }),
    );
  }

  /**
   * Get context usage breakdown from the CLI
   *
   *
   * 日本語
   * コンテキスト使用量の内訳を CLI から取得する。
   * @param showDetails Display hint for per-item breakdowns (data is always complete)
   *
   * 項目別の表示を指定するヒント。取得するデータには常にすべての項目が含まれる
   * @returns Promise resolving to context usage data
   *
   * コンテキスト使用量のデータを返す Promise
   * @throws Error if query is closed
   *
   * Error クエリが閉じている場合
   */
  async getContextUsage(
    showDetails: boolean = false,
  ): Promise<Record<string, unknown> | null> {
    return this.sendControlRequest(ControlRequestType.GET_CONTEXT_USAGE, {
      show_details: showDetails,
    });
  }

  /**
   * Set the reasoning effort tier at runtime.
   *
   *
   * 日本語
   * 実行中の推論レベルを変更する。
   * @param effort - One of 'low', 'medium', 'high', 'xhigh', 'max'
   *
   * 'low'、'medium'、'high'、'xhigh'、'max' のいずれか
   * @returns `true` when the tier is active. Use {@link setEffortStatus} to
   * distinguish disabled thinking from a higher-priority wire override.
   *
   * 指定のレベルが有効なら `true`。推論自体の無効化と、要求時により優先される設定が適用された場合とを区別するには {@link setEffortStatus} を使う。
   */
  async setEffort(effort: EffortTier): Promise<boolean> {
    return (await this.setEffortStatus(effort)).applied;
  }

  /** Set the reasoning effort and return the effective wire status. （推論レベルを設定し、モデルへの要求に適用される状態を返す。） */
  async setEffortStatus(effort: EffortTier): Promise<EffortStatus> {
    const response = await this.sendControlRequest(
      ControlRequestType.SET_EFFORT,
      { effort },
    );
    return parseEffortStatus(response) ?? { applied: false, override: null };
  }

  /** Return the server-reported status for the initial effort request. （セッション開始時に要求した推論レベルについて、サーバーが返した状態を取得する。） */
  getInitialEffortStatus(): EffortStatus | undefined {
    return this.initialEffortStatus;
  }

  /**
   * Get the list of models available for the current auth type.
   *
   *
   * 日本語
   * 現在の認証方式で利用可能なモデルの一覧を取得する。
   * @returns Promise resolving to available models data
   *
   * 利用可能なモデルの情報を返す Promise
   * @throws Error if query is closed
   *
   * Error クエリが閉じている場合
   */
  async getAvailableModels(): Promise<Record<string, unknown> | null> {
    return this.sendControlRequest(ControlRequestType.GET_AVAILABLE_MODELS);
  }

  /**
   * Get usage dashboard data from the CLI.
   *
   *
   * 日本語
   * 使用量ダッシュボードのデータを CLI から取得する。
   * @param range - Time range for usage data: 'today' (default), 'week', 'month', 'all'
   *
   * 対象期間。'today'（既定値）、'week'、'month'、'all' のいずれか
   * @returns Promise resolving to usage dashboard data
   *
   * 使用量ダッシュボードのデータを返す Promise
   * @throws Error if query is closed
   *
   * Error クエリが閉じている場合
   */
  async getUsageInfo(
    range?: 'today' | 'week' | 'month' | 'all',
  ): Promise<Record<string, unknown> | null> {
    return this.sendControlRequest(ControlRequestType.GET_USAGE_INFO, {
      ...(range ? { range } : {}),
    });
  }

  /**
   * Get list of control commands supported by the CLI
   *
   *
   * 日本語
   * CLI が対応する制御コマンドの一覧を取得する。
   * @returns Promise resolving to list of supported command names
   *
   * 対応するコマンド名の一覧を返す Promise
   * @throws Error if query is closed
   *
   * Error クエリが閉じている場合
   */
  async supportedCommands(): Promise<Record<string, unknown> | null> {
    return this.sendControlRequest(ControlRequestType.SUPPORTED_COMMANDS);
  }

  /**
   * Get the status of MCP servers
   *
   *
   * 日本語
   * MCP サーバーの状態を取得する。
   * @returns Promise resolving to MCP server status information
   *
   * MCP サーバーの状態を返す Promise
   * @throws Error if query is closed
   *
   * Error クエリが閉じている場合
   */
  async mcpServerStatus(): Promise<Record<string, unknown> | null> {
    return this.sendControlRequest(ControlRequestType.MCP_SERVER_STATUS);
  }

  getSessionId(): string {
    return this.sessionId;
  }

  isClosed(): boolean {
    return this.closed;
  }
}
