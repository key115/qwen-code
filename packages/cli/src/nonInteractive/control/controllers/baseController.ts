/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Base Controller
 *
 * Abstract base class for domain-specific control plane controllers.
 * Provides common functionality for:
 * - Handling incoming control requests (SDK -> CLI)
 * - Sending outgoing control requests (CLI -> SDK)
 * - Request lifecycle management with timeout and cancellation
 * - Integration with central pending request registry
 *
 * 日本語
 * Base Controller（基底コントローラー）
 *
 * 制御プレーンのドメイン別コントローラーのための抽象基底クラス。
 * 以下の共通機能を提供する:
 * - 受信制御リクエストの処理（SDK -> CLI）
 * - 送信制御リクエストの送出（CLI -> SDK）
 * - タイムアウトとキャンセルを伴うリクエストのライフサイクル管理
 * - 中央の保留中リクエスト登録簿（ControlDispatcher）との連携
 */

// 【補足】このファイルの役割: SystemController / PermissionController / SdkMcpController /
// HookController（現状は未使用の雛形）の共通親クラス。Java のテンプレートメソッドパターンに近く、
// handleRequest()（共通のライフサイクル処理）が抽象メソッド handleRequestPayload()（各サブクラスの本処理）を呼ぶ。
// 送信側 sendControlRequest() は「request_id 付きの control_request を stdout に書き、
// 同じ request_id の control_response が届くまで Promise で待つ」という RPC 風の仕組みを提供する。
import { randomUUID } from 'node:crypto';
import type { DebugLogger } from '@qwen-code/qwen-code-core';
import { createDebugLogger } from '@qwen-code/qwen-code-core';
import type { IControlContext } from '../ControlContext.js';
import type {
  ControlRequestPayload,
  ControlResponse,
  CLIControlRequest,
} from '../../types.js';

const DEFAULT_REQUEST_TIMEOUT_MS = 30000; // 30 seconds （30 秒。受信・送信リクエスト共通の既定タイムアウト）

/**
 * Registry interface for controllers to register/deregister pending requests
 * （コントローラーが保留中リクエストを登録・登録解除するための登録簿インターフェース）
 *
 * 【補足】実装は ControlDispatcher。インターフェースに切り出すことで、コントローラーは
 * ディスパッチャー本体に依存せずに済み、テストではモックに差し替えられる。
 */
export interface IPendingRequestRegistry {
  registerIncomingRequest(
    requestId: string,
    controller: string,
    abortController: AbortController,
    timeoutId: NodeJS.Timeout,
  ): void;
  deregisterIncomingRequest(requestId: string): void;

  registerOutgoingRequest(
    requestId: string,
    controller: string,
    resolve: (response: ControlResponse) => void,
    reject: (error: Error) => void,
    timeoutId: NodeJS.Timeout,
  ): void;
  deregisterOutgoingRequest(requestId: string): void;
}

/**
 * Abstract base controller class
 *
 * Subclasses should implement handleRequestPayload() to process specific
 * control request types.
 *
 * 日本語
 * 抽象基底コントローラークラス。
 * サブクラスは handleRequestPayload() を実装し、担当する種類の制御リクエストを処理すること。
 */
export abstract class BaseController {
  protected context: IControlContext;
  protected registry: IPendingRequestRegistry;
  protected controllerName: string;
  protected debugLogger: DebugLogger;

  constructor(
    context: IControlContext,
    registry: IPendingRequestRegistry,
    controllerName: string,
  ) {
    this.context = context;
    this.registry = registry;
    this.controllerName = controllerName;
    this.debugLogger = createDebugLogger();
  }

  /**
   * Capture cancellation for a request owned by the current turn. Session
   * cancellation always applies; when a turn is active, interrupting that
   * turn also cancels the request. Call this when creating each request so a
   * later active turn cannot take ownership of work already in flight.
   *
   * 日本語
   * 現在のターンに属するリクエスト用の中断シグナルを取得する。セッションの中断は常に適用され、
   * ターンが実行中であれば、そのターンの中断（interrupt）でもリクエストがキャンセルされる。
   * 各リクエストの作成時にこれを呼ぶこと。そうすれば、後から始まった別のターンが、
   * すでに進行中の処理の「持ち主」になってしまうことを防げる。
   *
   * 【補足】AbortSignal.any([...]) は複数のシグナルのどれかが中断されたら中断される合成シグナルを作る。
   * 実行時に毎回取得し直すと別ターンのシグナルを拾ってしまうため、作成時に一度だけ捕捉する設計。
   */
  protected getTurnRequestAbortSignal(): AbortSignal {
    const activeTurnSignal = this.context.getActiveTurnAbortSignal?.();
    return activeTurnSignal
      ? AbortSignal.any([this.context.abortSignal, activeTurnSignal])
      : this.context.abortSignal;
  }

  /**
   * Handle an incoming control request
   *
   * Manages lifecycle: register -> process -> deregister
   *
   * 日本語
   * 受信した制御リクエストを処理する。
   * ライフサイクル: 登録 -> 処理 -> 登録解除 を管理する。
   *
   * 【補足】ControlDispatcher.dispatch() から呼ばれる。
   * 【注意】タイムアウト時は AbortController を中断して登録解除するだけで、この Promise 自体は reject しない。
   * サブクラスが signal を見て処理を打ち切らない限り、ハンドラーはタイムアウト後も動き続けうる。
   */
  async handleRequest(
    payload: ControlRequestPayload,
    requestId: string,
  ): Promise<Record<string, unknown>> {
    const requestAbortController = new AbortController();

    // Setup timeout
    // タイムアウトを設定する
    const timeoutId = setTimeout(() => {
      requestAbortController.abort();
      this.registry.deregisterIncomingRequest(requestId);
      this.debugLogger.warn(
        `[${this.controllerName}] Request timeout: ${requestId}`,
      );
    }, DEFAULT_REQUEST_TIMEOUT_MS);

    // Register with central registry
    // 中央の登録簿に登録する（キャンセル要求で abort できるようにする）
    this.registry.registerIncomingRequest(
      requestId,
      this.controllerName,
      requestAbortController,
      timeoutId,
    );

    try {
      const response = await this.handleRequestPayload(
        payload,
        requestAbortController.signal,
      );

      // Success - deregister
      // 成功したので登録を解除する
      this.registry.deregisterIncomingRequest(requestId);

      return response;
    } catch (error) {
      // Error - deregister
      // エラー — 登録解除して例外を再送出（dispatch() がエラー応答に変換する）
      this.registry.deregisterIncomingRequest(requestId);
      throw error;
    }
  }

  /**
   * Send an outgoing control request to SDK
   *
   * Manages lifecycle: register -> send -> wait for response -> deregister
   * Respects the provided AbortSignal for cancellation.
   *
   * 日本語
   * SDK へ送信制御リクエストを送る。
   * ライフサイクル: 登録 -> 送信 -> 応答待ち -> 登録解除 を管理する。
   * 渡された AbortSignal によるキャンセルに従う。
   *
   * 【補足】処理の流れ:
   * 1. stdin が閉じている / すでに中断済みなら即座に失敗させる。
   * 2. randomUUID() で request_id を採番し、resolve/reject を登録簿（ControlDispatcher）に預ける。
   * 3. control_request を streamJson（stdout）へ書き出す。
   * 4. SDK の応答が届くと ControlDispatcher.handleControlResponse() が預けた resolve/reject を呼ぶ。
   *    タイムアウト・中断・送信失敗のいずれでも reject され、abort リスナーは必ず外される。
   * 主な利用例: PermissionController が can_use_tool で SDK にツール実行の可否を問い合わせる。
   */
  async sendControlRequest(
    payload: ControlRequestPayload,
    timeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS,
    signal?: AbortSignal,
  ): Promise<ControlResponse> {
    // Check if stream is closed
    // ストリーム（stdin）が閉じていないか確認する
    if (this.context.inputClosed) {
      throw new Error('Input closed');
    }

    // Check if already aborted
    // すでに中断されていないか確認する
    if (signal?.aborted) {
      throw new Error('Request aborted');
    }

    const requestId = randomUUID();

    return new Promise<ControlResponse>((resolve, reject) => {
      // Setup abort handler
      // 中断ハンドラーを設定する
      const abortHandler = () => {
        this.registry.deregisterOutgoingRequest(requestId);
        reject(new Error('Request aborted'));
        this.debugLogger.warn(
          `[${this.controllerName}] Outgoing request aborted: ${requestId}`,
        );
      };

      if (signal) {
        signal.addEventListener('abort', abortHandler, { once: true });
      }

      // Setup timeout
      // タイムアウトを設定する
      const timeoutId = setTimeout(() => {
        if (signal) {
          signal.removeEventListener('abort', abortHandler);
        }
        this.registry.deregisterOutgoingRequest(requestId);
        reject(new Error('Control request timeout'));
        this.debugLogger.warn(
          `[${this.controllerName}] Outgoing request timeout: ${requestId}`,
        );
      }, timeoutMs);

      // Wrap resolve/reject to clean up abort listener
      // 決着時に abort リスナーを外すよう resolve/reject をラップする
      const wrappedResolve = (response: ControlResponse) => {
        if (signal) {
          signal.removeEventListener('abort', abortHandler);
        }
        resolve(response);
      };

      const wrappedReject = (error: Error) => {
        if (signal) {
          signal.removeEventListener('abort', abortHandler);
        }
        reject(error);
      };

      // Register with central registry
      // 中央の登録簿に登録する
      this.registry.registerOutgoingRequest(
        requestId,
        this.controllerName,
        wrappedResolve,
        wrappedReject,
        timeoutId,
      );

      // Send control request
      // 制御リクエストを送信する
      const request: CLIControlRequest = {
        type: 'control_request',
        request_id: requestId,
        request: payload,
      };

      try {
        this.context.streamJson.send(request);
      } catch (error) {
        if (signal) {
          signal.removeEventListener('abort', abortHandler);
        }
        this.registry.deregisterOutgoingRequest(requestId);
        reject(error);
      }
    });
  }

  /**
   * Abstract method: Handle specific request payload
   *
   * Subclasses must implement this to process their domain-specific requests.
   *
   * 日本語
   * 抽象メソッド: 個別のリクエストペイロードを処理する。
   * サブクラスはこれを実装し、担当ドメインのリクエストを処理しなければならない。
   * 【補足】戻り値のオブジェクトは control_response の response フィールドとして SDK に返る。
   */
  protected abstract handleRequestPayload(
    payload: ControlRequestPayload,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>>;

  /**
   * Cleanup resources
   * （リソースを後片付けする。既定は何もしない。ControlDispatcher.shutdown() から呼ばれ、必要なサブクラスがオーバーライドする）
   */
  cleanup(): void {}
}
