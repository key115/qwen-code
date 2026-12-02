/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Control Dispatcher
 *
 * Layer 2 of the control plane architecture. Routes control requests between
 * SDK and CLI to appropriate controllers, manages pending request registries,
 * and handles cancellation/cleanup. Application code MUST NOT depend on
 * controller instances exposed by this class; instead, use ControlService,
 * which wraps these controllers with a stable programmatic API.
 *
 * Controllers:
 * - SystemController: initialize, interrupt, set_model, set_effort, supported_commands, get_context_usage, get_available_models, get_usage_info
 * - PermissionController: can_use_tool, set_permission_mode
 * - SdkMcpController: mcp_server_status (mcp_message handled via callback)
 *
 * Note: mcp_message requests are NOT routed through the dispatcher. CLI MCP
 * clients send messages via SdkMcpController.createSendSdkMcpMessage() callback.
 *
 * Note: Control request types are centrally defined in the ControlRequestType
 * enum in packages/sdk/typescript/src/types/controlRequests.ts
 *
 * 日本語
 * Control Dispatcher（制御ディスパッチャー）
 *
 * 制御プレーン（control plane）アーキテクチャの第 2 層。SDK と CLI の間の制御リクエストを
 * 適切なコントローラーへ振り分け（ルーティング）、保留中リクエストの登録簿（registry）を管理し、
 * キャンセルや後片付けを処理する。アプリケーションコードはこのクラスが公開するコントローラーの
 * インスタンスに依存してはならない（MUST NOT）。代わりに、これらを安定したプログラム API で包んだ
 * ControlService を使うこと。
 *
 * コントローラー:
 * - SystemController: initialize, interrupt, set_model, set_effort, supported_commands, get_context_usage, get_available_models, get_usage_info
 * - PermissionController: can_use_tool, set_permission_mode
 * - SdkMcpController: mcp_server_status（mcp_message はコールバック経由で処理）
 *
 * 注: mcp_message リクエストはディスパッチャーを経由しない。CLI 側の MCP クライアントは
 * SdkMcpController.createSendSdkMcpMessage() のコールバックを通じてメッセージを送る。
 *
 * 注: 制御リクエストの種類は packages/sdk/typescript/src/types/controlRequests.ts の
 * ControlRequestType 列挙型（enum）で一元的に定義されている。
 *
 * 【注意: 実装との差異】上の SystemController の一覧には continue_last_turn、get_workflow_mode、
 * set_workflow_mode が載っていないが、下の getControllerForRequest() ではこれらも SystemController に
 * ルーティングされている。
 */

// 【補足】このファイルの役割: 制御メッセージの「交通整理」役。
// - 受信（SDK → CLI）: session.ts が stdin から読んだ control_request を dispatch() に渡し、
//   subtype に応じたコントローラーで処理して control_response を stdout（streamJson）に返す。
// - 送信（CLI → SDK）: コントローラーが SDK に問い合わせる（例: can_use_tool による許可確認）とき、
//   応答待ちの Promise の resolve/reject をここの pendingOutgoingRequests に登録し、
//   session.ts が受け取った control_response を handleControlResponse() で該当 Promise に結び付ける。
// - キャンセル: control_cancel_request を handleCancel() で処理する。
// 主な呼び出し元: packages/cli/src/nonInteractive/session.ts（dispatch / handleControlResponse /
// handleCancel / markInputClosed / waitForPendingIncomingRequests）。
import type { IControlContext } from './ControlContext.js';
import type { IPendingRequestRegistry } from './controllers/baseController.js';
import { SystemController } from './controllers/systemController.js';
import { PermissionController } from './controllers/permissionController.js';
import { SdkMcpController } from './controllers/sdkMcpController.js';
import type {
  CLIControlRequest,
  CLIControlResponse,
  ControlResponse,
  ControlRequestPayload,
} from '../types.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';

const debugLogger = createDebugLogger('CONTROL_DISPATCHER');

/**
 * Tracks an incoming request from SDK awaiting CLI response
 * （SDK から届き、CLI の応答待ちになっている受信リクエストを追跡する）
 *
 * 【補足】abortController はキャンセル時に処理を中断するため、timeoutId は登録解除時にタイマーを止めるために保持する。
 */
interface PendingIncomingRequest {
  controller: string;
  abortController: AbortController;
  timeoutId: NodeJS.Timeout;
}

/**
 * Tracks an outgoing request from CLI awaiting SDK response
 * （CLI から送信し、SDK の応答待ちになっている送信リクエストを追跡する）
 *
 * 【補足】resolve/reject は BaseController.sendControlRequest() が作った Promise の決着関数。
 * 応答が届いたら handleControlResponse() がこれを呼んで待機中の呼び出し元を再開させる。
 */
interface PendingOutgoingRequest {
  controller: string;
  resolve: (response: ControlResponse) => void;
  reject: (error: Error) => void;
  timeoutId: NodeJS.Timeout;
}

/**
 * Central coordinator for control plane communication.
 * Routes requests to controllers and manages request lifecycle.
 *
 * 日本語
 * 制御プレーン通信の中央コーディネーター。
 * リクエストをコントローラーに振り分け、リクエストのライフサイクルを管理する。
 *
 * 【補足】IPendingRequestRegistry を実装しており、各コントローラーには自分自身（this）を
 * 「登録簿」として渡す。これにより保留中リクエストの一覧がディスパッチャーに一元化され、
 * キャンセル・シャットダウン時にまとめて処理できる。
 */
export class ControlDispatcher implements IPendingRequestRegistry {
  private context: IControlContext;

  // Make controllers publicly accessible
  // コントローラーを外部から参照可能にする（ただし利用は ControlService 経由が原則）
  readonly systemController: SystemController;
  readonly permissionController: PermissionController;
  readonly sdkMcpController: SdkMcpController;

  // Central pending request registries
  // 保留中リクエストの中央登録簿（キーは request_id）
  private pendingIncomingRequests: Map<string, PendingIncomingRequest> =
    new Map();
  private pendingOutgoingRequests: Map<string, PendingOutgoingRequest> =
    new Map();

  private abortHandler: (() => void) | null = null;
  private isShutdown = false;

  constructor(context: IControlContext) {
    this.context = context;

    // Create domain controllers with context and registry
    // コンテキストと登録簿（this）を渡してドメイン別コントローラーを生成する
    this.systemController = new SystemController(
      context,
      this,
      'SystemController',
    );
    this.permissionController = new PermissionController(
      context,
      this,
      'PermissionController',
    );
    this.sdkMcpController = new SdkMcpController(
      context,
      this,
      'SdkMcpController',
    );

    // Listen for main abort signal
    // セッション全体の中断シグナルを監視し、中断されたら shutdown() する
    this.abortHandler = () => {
      this.shutdown();
    };
    this.context.abortSignal.addEventListener('abort', this.abortHandler);
  }

  /**
   * Routes an incoming request to the appropriate controller and sends response
   * （受信リクエストを適切なコントローラーへ振り分け、応答を送信する）
   *
   * 【補足】処理結果は戻り値ではなく control_response として streamJson（stdout）に書き出される。
   * 失敗時もエラー応答を送ったうえで、propagateError=true のときだけ例外を呼び出し元へ再送出する
   * （呼び出し側が失敗を検知したい場合用）。`const { request_id, request: payload } = request` は
   * 分割代入（destructuring）で、`request` プロパティを `payload` という名前で取り出している。
   */
  async dispatch(
    request: CLIControlRequest,
    propagateError = false,
  ): Promise<void> {
    const { request_id, request: payload } = request;

    try {
      // Route to appropriate controller
      // 適切なコントローラーへ振り分ける
      const controller = this.getControllerForRequest(payload.subtype);
      const response = await controller.handleRequest(payload, request_id);

      // Send success response
      // 成功応答を送信する
      this.sendSuccessResponse(request_id, response);
    } catch (error) {
      // Send error response
      // エラー応答を送信する
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      this.sendErrorResponse(request_id, errorMessage);
      if (propagateError) throw error;
    }
  }

  /**
   * Processes response from SDK for an outgoing request
   * （CLI が送った送信リクエストに対する SDK からの応答を処理する）
   */
  handleControlResponse(response: CLIControlResponse): void {
    const responsePayload = response.response;
    const requestId = responsePayload.request_id;

    const pending = this.pendingOutgoingRequests.get(requestId);
    if (!pending) {
      // No pending request found - may have timed out or been cancelled
      // 保留中リクエストが見つからない — タイムアウト済みかキャンセル済みの可能性がある
      debugLogger.debug(
        `[ControlDispatcher] No pending outgoing request for: ${requestId}`,
      );
      return;
    }

    // Deregister
    // 登録を解除する（タイムアウト用タイマーもここで止まる）
    this.deregisterOutgoingRequest(requestId);

    // Resolve or reject based on response type
    // 応答の種類に応じて resolve か reject する
    // 【補足】error は文字列またはオブジェクト（{ message }）のどちらでも来うるため両対応している。
    if (responsePayload.subtype === 'success') {
      pending.resolve(responsePayload);
    } else {
      const errorMessage =
        typeof responsePayload.error === 'string'
          ? responsePayload.error
          : (responsePayload.error?.message ?? 'Unknown error');
      pending.reject(new Error(errorMessage));
    }
  }

  /**
   * Sends a control request to SDK and waits for response
   * （SDK に制御リクエストを送信し、応答を待つ）
   */
  async sendControlRequest(
    payload: ControlRequestPayload,
    timeoutMs?: number,
  ): Promise<ControlResponse> {
    // Delegate to system controller (or any controller, they all have the same method)
    // SystemController に委譲する（どのコントローラーも BaseController 由来の同じメソッドを持つので、どれでもよい）
    return this.systemController.sendControlRequest(payload, timeoutMs);
  }

  /**
   * Cancels a specific request or all pending requests
   * （特定のリクエスト、またはすべての保留中リクエストをキャンセルする）
   *
   * 【補足】対象は受信リクエスト（SDK → CLI）のみ。AbortController.abort() で処理中のハンドラーに
   * 中断を伝え、SDK にはエラー応答を返す（個別指定時は 'Request cancelled'、requestId 省略時は
   * 全件キャンセルして各リクエストに 'All requests cancelled'）。
   */
  handleCancel(requestId?: string): void {
    if (requestId) {
      // Cancel specific incoming request
      // 指定された受信リクエストをキャンセルする
      const pending = this.pendingIncomingRequests.get(requestId);
      if (pending) {
        pending.abortController.abort();
        this.deregisterIncomingRequest(requestId);
        this.sendErrorResponse(requestId, 'Request cancelled');

        debugLogger.debug(
          `[ControlDispatcher] Cancelled incoming request: ${requestId}`,
        );
      }
    } else {
      // Cancel ALL pending incoming requests
      // すべての保留中受信リクエストをキャンセルする
      // 【補足】ループ中に Map を削除するため、先にキー一覧を配列へコピーしている。
      const requestIds = Array.from(this.pendingIncomingRequests.keys());
      for (const id of requestIds) {
        const pending = this.pendingIncomingRequests.get(id);
        if (pending) {
          pending.abortController.abort();
          this.deregisterIncomingRequest(id);
          this.sendErrorResponse(id, 'All requests cancelled');
        }
      }

      debugLogger.debug(
        `[ControlDispatcher] Cancelled all ${requestIds.length} pending incoming requests`,
      );
    }
  }

  /**
   * Marks stdin as closed and rejects all pending outgoing requests.
   * After this is called, new outgoing requests will be rejected immediately.
   * This should be called when stdin closes to avoid waiting for responses.
   *
   * 日本語
   * stdin を閉じた状態として記録し、保留中の送信リクエストをすべて reject する。
   * これを呼んだ後の新しい送信リクエストは即座に reject される。
   * 応答を待ち続けないよう、stdin が閉じたときに呼ぶこと。
   *
   * 【補足】stdin が閉じると SDK からの control_response を受け取る経路がなくなるため、
   * 待ち続けるとタイムアウト（既定 30 秒）までハングしてしまう。
   * 呼び出し元: packages/cli/src/nonInteractive/session.ts（入力ストリーム終了時）。
   * 新規リクエストの即時 reject は BaseController.sendControlRequest() 冒頭の inputClosed チェックで行われる。
   */
  markInputClosed(): void {
    if (this.context.inputClosed) {
      return; // Already marked as closed （すでに閉じた状態として記録済み）
    }

    this.context.inputClosed = true;

    const requestIds = Array.from(this.pendingOutgoingRequests.keys());

    if (this.context.debugMode) {
      debugLogger.debug(
        `[ControlDispatcher] Input closed, rejecting ${requestIds.length} pending outgoing requests`,
      );
    }

    // Reject all currently pending outgoing requests
    // 現在保留中の送信リクエストをすべて reject する
    for (const id of requestIds) {
      const pending = this.pendingOutgoingRequests.get(id);
      if (pending) {
        this.deregisterOutgoingRequest(id);
        pending.reject(new Error('Input closed'));
      }
    }
  }

  /**
   * Stops all pending requests and cleans up all controllers
   * （すべての保留中リクエストを停止し、全コントローラーを後片付けする）
   *
   * 【補足】isShutdown フラグで冪等（何度呼んでも 1 回分の効果）にしている。
   * abortSignal の abort イベントと ControlService.cleanup() の両方から呼ばれうるため。
   */
  shutdown(): void {
    if (this.isShutdown) {
      return;
    }
    this.isShutdown = true;
    debugLogger.debug('[ControlDispatcher] Shutting down');

    // Remove abort listener to prevent memory leak
    // メモリリークを防ぐため abort リスナーを解除する
    if (this.abortHandler) {
      this.context.abortSignal.removeEventListener('abort', this.abortHandler);
      this.abortHandler = null;
    }

    // Cancel all incoming requests
    // すべての受信リクエストをキャンセルする（SDK へのエラー応答は送らない点が handleCancel() と異なる）
    for (const [
      _requestId,
      pending,
    ] of this.pendingIncomingRequests.entries()) {
      pending.abortController.abort();
      clearTimeout(pending.timeoutId);
    }
    this.pendingIncomingRequests.clear();

    // Cancel all outgoing requests
    // すべての送信リクエストをキャンセルする（待機中の Promise は 'Dispatcher shutdown' で reject）
    for (const [
      _requestId,
      pending,
    ] of this.pendingOutgoingRequests.entries()) {
      clearTimeout(pending.timeoutId);
      pending.reject(new Error('Dispatcher shutdown'));
    }
    this.pendingOutgoingRequests.clear();

    // Cleanup controllers
    // 各コントローラーの後片付け
    this.systemController.cleanup();
    this.permissionController.cleanup();
    this.sdkMcpController.cleanup();
  }

  /**
   * Registers an incoming request in the pending registry.
   * （受信リクエストを保留中登録簿に登録する。BaseController.handleRequest() から呼ばれる）
   */
  registerIncomingRequest(
    requestId: string,
    controller: string,
    abortController: AbortController,
    timeoutId: NodeJS.Timeout,
  ): void {
    this.pendingIncomingRequests.set(requestId, {
      controller,
      abortController,
      timeoutId,
    });
  }

  /**
   * Removes an incoming request from the pending registry
   * （受信リクエストを保留中登録簿から削除する。タイムアウト用タイマーも解除する）
   */
  deregisterIncomingRequest(requestId: string): void {
    const pending = this.pendingIncomingRequests.get(requestId);
    if (pending) {
      clearTimeout(pending.timeoutId);
      this.pendingIncomingRequests.delete(requestId);
    }
  }

  /**
   * Registers an outgoing request in the pending registry
   * （送信リクエストを保留中登録簿に登録する。BaseController.sendControlRequest() から呼ばれる）
   */
  registerOutgoingRequest(
    requestId: string,
    controller: string,
    resolve: (response: ControlResponse) => void,
    reject: (error: Error) => void,
    timeoutId: NodeJS.Timeout,
  ): void {
    this.pendingOutgoingRequests.set(requestId, {
      controller,
      resolve,
      reject,
      timeoutId,
    });
  }

  /**
   * Removes an outgoing request from the pending registry
   * （送信リクエストを保留中登録簿から削除する。タイムアウト用タイマーも解除する）
   */
  deregisterOutgoingRequest(requestId: string): void {
    const pending = this.pendingOutgoingRequests.get(requestId);
    if (pending) {
      clearTimeout(pending.timeoutId);
      this.pendingOutgoingRequests.delete(requestId);
    }
  }

  /**
   * Get count of pending incoming requests (for debugging)
   * （保留中の受信リクエスト数を返す。デバッグ用。session.ts の終了処理でも参照される）
   */
  getPendingIncomingRequestCount(): number {
    return this.pendingIncomingRequests.size;
  }

  /**
   * Wait for all incoming request handlers to complete.
   *
   * Uses polling since we don't have direct Promise references to handlers.
   * The pendingIncomingRequests map is managed by BaseController:
   * - Registered when handler starts (in handleRequest)
   * - Deregistered when handler completes (success or error)
   *
   * 日本語
   * すべての受信リクエストのハンドラーが完了するまで待つ。
   *
   * ハンドラーの Promise への直接参照を持たないため、ポーリングで確認する。
   * pendingIncomingRequests の Map は BaseController が管理する:
   * - ハンドラー開始時（handleRequest 内）に登録される
   * - ハンドラー完了時（成功・失敗とも）に登録解除される
   *
   * 【補足】タイムアウトしても例外は投げず、警告ログを出して戻るだけ。
   * 呼び出し元: packages/cli/src/nonInteractive/session.ts の終了処理（未処理の制御リクエストを待ってから終える）。
   *
   * @param pollIntervalMs - How often to check (default 50ms)（確認間隔。既定 50ms）
   * @param timeoutMs - Maximum wait time (default 30s)（最大待ち時間。既定 30 秒）
   */
  async waitForPendingIncomingRequests(
    pollIntervalMs: number = 50,
    timeoutMs: number = 30000,
  ): Promise<void> {
    const startTime = Date.now();

    while (this.pendingIncomingRequests.size > 0) {
      if (Date.now() - startTime > timeoutMs) {
        debugLogger.warn(
          `[ControlDispatcher] Timeout waiting for ${this.pendingIncomingRequests.size} pending incoming requests`,
        );
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }

    if (this.pendingIncomingRequests.size === 0) {
      debugLogger.debug('[ControlDispatcher] All incoming requests completed');
    }
  }

  /**
   * Returns the controller that handles the given request subtype
   * （指定された subtype を処理するコントローラーを返す）
   *
   * 【補足】ここが subtype → コントローラーの対応表の実体。未知の subtype は例外となり、
   * dispatch() の catch で SDK にエラー応答が返る。新しい制御リクエストを追加する場合はここにも case が必要。
   */
  private getControllerForRequest(subtype: string) {
    switch (subtype) {
      case 'initialize':
      case 'interrupt':
      case 'continue_last_turn':
      case 'set_model':
      case 'get_workflow_mode':
      case 'set_workflow_mode':
      case 'set_effort':
      case 'supported_commands':
      case 'get_context_usage':
      case 'get_available_models':
      case 'get_usage_info':
        return this.systemController;

      case 'can_use_tool':
      case 'set_permission_mode':
        return this.permissionController;

      case 'mcp_server_status':
        return this.sdkMcpController;

      default:
        throw new Error(`Unknown control request subtype: ${subtype}`);
    }
  }

  /**
   * Sends a success response back to SDK
   * （SDK へ成功応答を返す）
   */
  private sendSuccessResponse(
    requestId: string,
    response: Record<string, unknown>,
  ): void {
    const controlResponse: CLIControlResponse = {
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: requestId,
        response,
      },
    };
    this.context.streamJson.send(controlResponse);
  }

  /**
   * Sends an error response back to SDK
   * （SDK へエラー応答を返す）
   */
  private sendErrorResponse(requestId: string, error: string): void {
    const controlResponse: CLIControlResponse = {
      type: 'control_response',
      response: {
        subtype: 'error',
        request_id: requestId,
        error,
      },
    };
    this.context.streamJson.send(controlResponse);
  }
}
