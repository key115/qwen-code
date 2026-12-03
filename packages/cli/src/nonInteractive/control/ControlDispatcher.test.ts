/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./ControlDispatcher.ts（SDK と CLI の間でやり取りする制御メッセージの交通整理役）の
// ユニットテスト。主な検証対象:
//   - dispatch(): SDK → CLI の control_request を subtype に応じてコントローラーへ振り分け、
//     成功/失敗を control_response として streamJson（stdout への JSON 出力）に返すこと
//   - handleControlResponse(): CLI → SDK に送ったリクエスト（outgoing）への応答を、待っている Promise に結び付けること
//   - handleCancel() / markInputClosed() / shutdown(): 保留中リクエストの中断・拒否・タイマー解除
//   - 保留中リクエスト登録簿（register/deregister Incoming/Outgoing）
// 用語: incoming = SDK から届き CLI が処理中のリクエスト（AbortController で中断できる）、
//       outgoing = CLI から SDK へ送って応答待ちのリクエスト（resolve/reject を保持）。
// private メソッドは `dispatcher as unknown as { ... }` で型を付け替えて直接呼んでいる
// （TypeScript の private はコンパイル時のみの制約なので、実行時には呼び出せる）。
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ControlDispatcher } from './ControlDispatcher.js';
import type { IControlContext } from './ControlContext.js';
import { createMinimalSettings } from '../../config/settings.js';
import type { SystemController } from './controllers/systemController.js';
import type { StreamJsonOutputAdapter } from '../io/StreamJsonOutputAdapter.js';
import type {
  CLIControlRequest,
  CLIControlResponse,
  ControlResponse,
  ControlRequestPayload,
  CLIControlInitializeRequest,
  CLIControlInterruptRequest,
  CLIControlSetModelRequest,
  CLIControlSupportedCommandsRequest,
  CLIControlGetContextUsageRequest,
} from '../types.js';

/**
 * Creates a mock control context for testing
 *
 * 日本語
 * テスト用のモック制御コンテキストを作成する。
 * 【補足】debugMode=true でデバッグログ出力経路も通せる。Config は getDebugMode だけを持つ最小モック。
 */
function createMockContext(debugMode: boolean = false): IControlContext {
  const abortController = new AbortController();
  const mockStreamJson = {
    send: vi.fn(),
  } as unknown as StreamJsonOutputAdapter;

  const mockConfig = {
    getDebugMode: vi.fn().mockReturnValue(debugMode),
  };

  return {
    config: mockConfig as unknown as IControlContext['config'],
    streamJson: mockStreamJson,
    sessionId: 'test-session-id',
    abortSignal: abortController.signal,
    debugMode,
    settings: createMinimalSettings(),
    permissionMode: 'default',
    sdkMcpServers: new Set<string>(),
    mcpClients: new Map(),
    inputClosed: false,
  };
}

/**
 * Creates a mock system controller for testing
 *
 * 日本語
 * テスト用のモック SystemController を作成する。
 * 【補足】handleRequest / sendControlRequest / cleanup をモック関数にし、振り分け先として呼ばれたかを検証する。
 */
function createMockSystemController() {
  return {
    handleRequest: vi.fn(),
    sendControlRequest: vi.fn(),
    cleanup: vi.fn(),
  } as unknown as SystemController;
}

describe('ControlDispatcher', () => {
  let dispatcher: ControlDispatcher;
  let mockContext: IControlContext;
  let mockSystemController: SystemController;

  beforeEach(() => {
    mockContext = createMockContext();
    mockSystemController = createMockSystemController();

    // Mock SystemController constructor
    // SystemController のコンストラクターをモックする
    // 【補足】vi.doMock は以後の動的 import にしか効かず、このファイルは ControlDispatcher を先頭で静的 import
    // 済みなので、このモックは実質的に効いていない【推測】。実際の差し替えは下の代入で行っている。
    vi.doMock('./controllers/systemController.js', () => ({
      SystemController: vi.fn().mockImplementation(() => mockSystemController),
    }));

    dispatcher = new ControlDispatcher(mockContext);
    // Replace with mock controller for easier testing
    // テストしやすくするため、モックのコントローラーに置き換える
    (
      dispatcher as unknown as { systemController: SystemController }
    ).systemController = mockSystemController;
  });

  // 【補足】コンストラクターがコントローラーを生成すること、セッションの abortSignal が中断されたら
  // 自動的に shutdown() することを確認する。
  describe('constructor', () => {
    it('should initialize with context and create controllers', () => {
      expect(dispatcher).toBeDefined();
      expect(dispatcher.systemController).toBeDefined();
    });

    it('should listen to abort signal and shutdown when aborted', () => {
      const abortController = new AbortController();

      const context = {
        ...createMockContext(),
        abortSignal: abortController.signal,
      };

      const newDispatcher = new ControlDispatcher(context);
      vi.spyOn(newDispatcher, 'shutdown');

      abortController.abort();

      // Give event loop a chance to process
      // イベントループに処理の機会を与える
      // 【補足】setImmediate はイベントループの現在のフェーズ後に実行される。abort イベントのリスナー処理が
      // 済んだ後で shutdown の呼び出しを検証するため、Promise を返してテストの完了を遅らせている。
      return new Promise<void>((resolve) => {
        setImmediate(() => {
          expect(newDispatcher.shutdown).toHaveBeenCalled();
          resolve();
        });
      });
    });
  });

  // 【補足】dispatch の振り分けテスト。initialize / interrupt / continue_last_turn / set_model / supported_commands /
  // get_context_usage がすべて SystemController に渡され、結果が { subtype: 'success', request_id, response } の
  // 形で SDK に返ることを確認する。後半はエラー時（Error / 文字列の throw / 未知の subtype）に
  // 例外を投げず { subtype: 'error', error: メッセージ } の応答を返すことを確認する。
  describe('dispatch', () => {
    it('should route initialize request to system controller', async () => {
      const request: CLIControlRequest = {
        type: 'control_request',
        request_id: 'req-1',
        request: {
          subtype: 'initialize',
        } as CLIControlInitializeRequest,
      };

      const mockResponse = {
        subtype: 'initialize',
        capabilities: { test: true },
      };

      vi.mocked(mockSystemController.handleRequest).mockResolvedValue(
        mockResponse,
      );

      await dispatcher.dispatch(request);

      expect(mockSystemController.handleRequest).toHaveBeenCalledWith(
        request.request,
        'req-1',
      );
      expect(mockContext.streamJson.send).toHaveBeenCalledWith({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: 'req-1',
          response: mockResponse,
        },
      });
    });

    it('should route interrupt request to system controller', async () => {
      const request: CLIControlRequest = {
        type: 'control_request',
        request_id: 'req-2',
        request: {
          subtype: 'interrupt',
        } as CLIControlInterruptRequest,
      };

      const mockResponse = { subtype: 'interrupt' };

      vi.mocked(mockSystemController.handleRequest).mockResolvedValue(
        mockResponse,
      );

      await dispatcher.dispatch(request);

      expect(mockSystemController.handleRequest).toHaveBeenCalledWith(
        request.request,
        'req-2',
      );
      expect(mockContext.streamJson.send).toHaveBeenCalledWith({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: 'req-2',
          response: mockResponse,
        },
      });
    });

    it('should route continue_last_turn request to system controller', async () => {
      const request: CLIControlRequest = {
        type: 'control_request',
        request_id: 'req-continue',
        request: {
          subtype: 'continue_last_turn',
        },
      };

      const mockResponse = {
        subtype: 'continue_last_turn',
        accepted: true,
        interruption: 'interrupted_prompt',
      };

      vi.mocked(mockSystemController.handleRequest).mockResolvedValue(
        mockResponse,
      );

      await dispatcher.dispatch(request);

      expect(mockSystemController.handleRequest).toHaveBeenCalledWith(
        request.request,
        'req-continue',
      );
      expect(mockContext.streamJson.send).toHaveBeenCalledWith({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: 'req-continue',
          response: mockResponse,
        },
      });
    });

    it('should route set_model request to system controller', async () => {
      const request: CLIControlRequest = {
        type: 'control_request',
        request_id: 'req-3',
        request: {
          subtype: 'set_model',
          model: 'test-model',
        } as CLIControlSetModelRequest,
      };

      const mockResponse = {
        subtype: 'set_model',
        model: 'test-model',
      };

      vi.mocked(mockSystemController.handleRequest).mockResolvedValue(
        mockResponse,
      );

      await dispatcher.dispatch(request);

      expect(mockSystemController.handleRequest).toHaveBeenCalledWith(
        request.request,
        'req-3',
      );
      expect(mockContext.streamJson.send).toHaveBeenCalledWith({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: 'req-3',
          response: mockResponse,
        },
      });
    });

    it('should route supported_commands request to system controller', async () => {
      const request: CLIControlRequest = {
        type: 'control_request',
        request_id: 'req-4',
        request: {
          subtype: 'supported_commands',
        } as CLIControlSupportedCommandsRequest,
      };

      const mockResponse = {
        subtype: 'supported_commands',
        commands: ['initialize', 'interrupt'],
      };

      vi.mocked(mockSystemController.handleRequest).mockResolvedValue(
        mockResponse,
      );

      await dispatcher.dispatch(request);

      expect(mockSystemController.handleRequest).toHaveBeenCalledWith(
        request.request,
        'req-4',
      );
      expect(mockContext.streamJson.send).toHaveBeenCalledWith({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: 'req-4',
          response: mockResponse,
        },
      });
    });

    it('should route get_context_usage request to system controller', async () => {
      const request: CLIControlRequest = {
        type: 'control_request',
        request_id: 'req-ctx',
        request: {
          subtype: 'get_context_usage',
          show_details: false,
        } as CLIControlGetContextUsageRequest,
      };

      const mockResponse = {
        subtype: 'get_context_usage',
        totalTokens: 1000,
      };

      vi.mocked(mockSystemController.handleRequest).mockResolvedValue(
        mockResponse,
      );

      await dispatcher.dispatch(request);

      expect(mockSystemController.handleRequest).toHaveBeenCalledWith(
        request.request,
        'req-ctx',
      );
      expect(mockContext.streamJson.send).toHaveBeenCalledWith({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: 'req-ctx',
          response: mockResponse,
        },
      });
    });

    it('should send error response when controller throws error', async () => {
      const request: CLIControlRequest = {
        type: 'control_request',
        request_id: 'req-5',
        request: {
          subtype: 'initialize',
        } as CLIControlInitializeRequest,
      };

      const error = new Error('Test error');
      vi.mocked(mockSystemController.handleRequest).mockRejectedValue(error);

      await dispatcher.dispatch(request);

      expect(mockContext.streamJson.send).toHaveBeenCalledWith({
        type: 'control_response',
        response: {
          subtype: 'error',
          request_id: 'req-5',
          error: 'Test error',
        },
      });
    });

    it('should handle non-Error thrown values', async () => {
      const request: CLIControlRequest = {
        type: 'control_request',
        request_id: 'req-6',
        request: {
          subtype: 'initialize',
        } as CLIControlInitializeRequest,
      };

      vi.mocked(mockSystemController.handleRequest).mockRejectedValue(
        'String error',
      );

      await dispatcher.dispatch(request);

      expect(mockContext.streamJson.send).toHaveBeenCalledWith({
        type: 'control_response',
        response: {
          subtype: 'error',
          request_id: 'req-6',
          error: 'String error',
        },
      });
    });

    it('should send error response for unknown request subtype', async () => {
      const request = {
        type: 'control_request' as const,
        request_id: 'req-7',
        request: {
          subtype: 'unknown_subtype',
        } as unknown as ControlRequestPayload,
      };

      await dispatcher.dispatch(request);

      // Dispatch catches errors and sends error response instead of throwing
      // dispatch はエラーを捕捉し、例外を投げる代わりにエラー応答を送る
      expect(mockContext.streamJson.send).toHaveBeenCalledWith({
        type: 'control_response',
        response: {
          subtype: 'error',
          request_id: 'req-7',
          error: 'Unknown control request subtype: unknown_subtype',
        },
      });
    });
  });

  // 【補足】SDK からの control_response を、登録済みの outgoing リクエストに結び付けるテスト。
  // success なら resolve、error なら reject（error が文字列でも { message } オブジェクトでも Error に変換）。
  // 該当するリクエストが無い応答（タイムアウト済みなど）は例外にせず無視する。
  describe('handleControlResponse', () => {
    it('should resolve pending outgoing request on success response', () => {
      const requestId = 'outgoing-req-1';
      const response: CLIControlResponse = {
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: requestId,
          response: { result: 'success' },
        },
      };

      // Register a pending outgoing request
      // 保留中の送信（outgoing）リクエストを登録する
      const resolve = vi.fn();
      const reject = vi.fn();
      const timeoutId = setTimeout(() => {}, 1000);

      // Access private method through type casting
      // 型キャストを通して private メソッドにアクセスする
      (
        dispatcher as unknown as {
          registerOutgoingRequest: (
            id: string,
            controller: string,
            resolve: (r: ControlResponse) => void,
            reject: (e: Error) => void,
            timeoutId: NodeJS.Timeout,
          ) => void;
        }
      ).registerOutgoingRequest(
        requestId,
        'SystemController',
        resolve,
        reject,
        timeoutId,
      );

      dispatcher.handleControlResponse(response);

      expect(resolve).toHaveBeenCalledWith(response.response);
      expect(reject).not.toHaveBeenCalled();
    });

    it('should reject pending outgoing request on error response', () => {
      const requestId = 'outgoing-req-2';
      const response: CLIControlResponse = {
        type: 'control_response',
        response: {
          subtype: 'error',
          request_id: requestId,
          error: 'Request failed',
        },
      };

      const resolve = vi.fn();
      const reject = vi.fn();
      const timeoutId = setTimeout(() => {}, 1000);

      (
        dispatcher as unknown as {
          registerOutgoingRequest: (
            id: string,
            controller: string,
            resolve: (r: ControlResponse) => void,
            reject: (e: Error) => void,
            timeoutId: NodeJS.Timeout,
          ) => void;
        }
      ).registerOutgoingRequest(
        requestId,
        'SystemController',
        resolve,
        reject,
        timeoutId,
      );

      dispatcher.handleControlResponse(response);

      expect(reject).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Request failed',
        }),
      );
      expect(resolve).not.toHaveBeenCalled();
    });

    it('should handle error object in error response', () => {
      const requestId = 'outgoing-req-3';
      const response: CLIControlResponse = {
        type: 'control_response',
        response: {
          subtype: 'error',
          request_id: requestId,
          error: { message: 'Detailed error', code: 500 },
        },
      };

      const resolve = vi.fn();
      const reject = vi.fn();
      const timeoutId = setTimeout(() => {}, 1000);

      (
        dispatcher as unknown as {
          registerOutgoingRequest: (
            id: string,
            controller: string,
            resolve: (r: ControlResponse) => void,
            reject: (e: Error) => void,
            timeoutId: NodeJS.Timeout,
          ) => void;
        }
      ).registerOutgoingRequest(
        requestId,
        'SystemController',
        resolve,
        reject,
        timeoutId,
      );

      dispatcher.handleControlResponse(response);

      expect(reject).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Detailed error',
        }),
      );
    });

    it('should handle response for non-existent pending request gracefully', () => {
      const response: CLIControlResponse = {
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: 'non-existent',
          response: {},
        },
      };

      // Should not throw
      // 例外を投げないこと
      expect(() => dispatcher.handleControlResponse(response)).not.toThrow();
    });

    it('should handle response for non-existent request in debug mode', () => {
      const context = createMockContext(true);

      const dispatcherWithDebug = new ControlDispatcher(context);
      const response: CLIControlResponse = {
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: 'non-existent',
          response: {},
        },
      };

      // Should not throw in debug mode
      // デバッグモードでも例外を投げないこと
      expect(() =>
        dispatcherWithDebug.handleControlResponse(response),
      ).not.toThrow();
    });
  });

  // 【補足】dispatcher.sendControlRequest（CLI → SDK への問い合わせ）は SystemController に委譲されることを確認する。
  describe('sendControlRequest', () => {
    it('should delegate to system controller sendControlRequest', async () => {
      const payload: ControlRequestPayload = {
        subtype: 'initialize',
      } as CLIControlInitializeRequest;

      const expectedResponse: ControlResponse = {
        subtype: 'success',
        request_id: 'test-id',
        response: {},
      };

      vi.mocked(mockSystemController.sendControlRequest).mockResolvedValue(
        expectedResponse,
      );

      const result = await dispatcher.sendControlRequest(payload, 5000);

      expect(mockSystemController.sendControlRequest).toHaveBeenCalledWith(
        payload,
        5000,
      );
      expect(result).toBe(expectedResponse);
    });
  });

  // 【補足】SDK からのキャンセル要求の処理。ID 指定ならその incoming リクエストだけを中断して 'Request cancelled' を返し、
  // ID 省略なら全件を中断してそれぞれに 'All requests cancelled' を返す。存在しない ID でも例外にしない。
  describe('handleCancel', () => {
    it('should cancel specific incoming request', () => {
      const requestId = 'cancel-req-1';
      const abortController = new AbortController();
      const timeoutId = setTimeout(() => {}, 1000);

      const abortSpy = vi.spyOn(abortController, 'abort');

      (
        dispatcher as unknown as {
          registerIncomingRequest: (
            id: string,
            controller: string,
            abortController: AbortController,
            timeoutId: NodeJS.Timeout,
          ) => void;
        }
      ).registerIncomingRequest(
        requestId,
        'SystemController',
        abortController,
        timeoutId,
      );

      dispatcher.handleCancel(requestId);

      expect(abortSpy).toHaveBeenCalled();
      expect(mockContext.streamJson.send).toHaveBeenCalledWith({
        type: 'control_response',
        response: {
          subtype: 'error',
          request_id: requestId,
          error: 'Request cancelled',
        },
      });
    });

    it('should cancel all incoming requests when no requestId provided', () => {
      const requestId1 = 'cancel-req-2';
      const requestId2 = 'cancel-req-3';

      const abortController1 = new AbortController();
      const abortController2 = new AbortController();
      const timeoutId1 = setTimeout(() => {}, 1000);
      const timeoutId2 = setTimeout(() => {}, 1000);

      const abortSpy1 = vi.spyOn(abortController1, 'abort');
      const abortSpy2 = vi.spyOn(abortController2, 'abort');

      const register = (
        dispatcher as unknown as {
          registerIncomingRequest: (
            id: string,
            controller: string,
            abortController: AbortController,
            timeoutId: NodeJS.Timeout,
          ) => void;
        }
      ).registerIncomingRequest.bind(dispatcher);

      register(requestId1, 'SystemController', abortController1, timeoutId1);
      register(requestId2, 'SystemController', abortController2, timeoutId2);

      dispatcher.handleCancel();

      expect(abortSpy1).toHaveBeenCalled();
      expect(abortSpy2).toHaveBeenCalled();
      expect(mockContext.streamJson.send).toHaveBeenCalledTimes(2);
      expect(mockContext.streamJson.send).toHaveBeenCalledWith({
        type: 'control_response',
        response: {
          subtype: 'error',
          request_id: requestId1,
          error: 'All requests cancelled',
        },
      });
      expect(mockContext.streamJson.send).toHaveBeenCalledWith({
        type: 'control_response',
        response: {
          subtype: 'error',
          request_id: requestId2,
          error: 'All requests cancelled',
        },
      });
    });

    it('should handle cancel of non-existent request gracefully', () => {
      expect(() => dispatcher.handleCancel('non-existent')).not.toThrow();
    });

    it('should cancel request in debug mode without throwing', () => {
      const context = createMockContext(true);

      const dispatcherWithDebug = new ControlDispatcher(context);
      const requestId = 'cancel-req-debug';
      const abortController = new AbortController();
      const timeoutId = setTimeout(() => {}, 1000);

      (
        dispatcherWithDebug as unknown as {
          registerIncomingRequest: (
            id: string,
            controller: string,
            abortController: AbortController,
            timeoutId: NodeJS.Timeout,
          ) => void;
        }
      ).registerIncomingRequest(
        requestId,
        'SystemController',
        abortController,
        timeoutId,
      );

      expect(() => dispatcherWithDebug.handleCancel(requestId)).not.toThrow();
    });
  });

  // 【補足】入力（stdin）が閉じられた＝SDK からもう応答が来ないので、応答待ちの outgoing リクエストを
  // すべて 'Input closed' で reject し、タイムアウト用タイマーも解除する。context.inputClosed を true にし、
  // 2 回呼んでも二重に reject しない（冪等）ことも確認する。これが無いと応答待ちの Promise が永久に残る。
  describe('markInputClosed', () => {
    it('should reject all pending outgoing requests when input closes', () => {
      const requestId1 = 'reject-req-1';
      const requestId2 = 'reject-req-2';
      const resolve1 = vi.fn();
      const resolve2 = vi.fn();
      const reject1 = vi.fn();
      const reject2 = vi.fn();
      const timeoutId1 = setTimeout(() => {}, 1000);
      const timeoutId2 = setTimeout(() => {}, 1000);
      const clearTimeoutSpy = vi.spyOn(global, 'clearTimeout');

      const register = (
        dispatcher as unknown as {
          registerOutgoingRequest: (
            id: string,
            controller: string,
            resolve: (response: ControlResponse) => void,
            reject: (error: Error) => void,
            timeoutId: NodeJS.Timeout,
          ) => void;
        }
      ).registerOutgoingRequest.bind(dispatcher);

      register(requestId1, 'SystemController', resolve1, reject1, timeoutId1);
      register(requestId2, 'SystemController', resolve2, reject2, timeoutId2);

      dispatcher.markInputClosed();

      expect(reject1).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Input closed' }),
      );
      expect(reject2).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Input closed' }),
      );
      expect(clearTimeoutSpy).toHaveBeenCalledWith(timeoutId1);
      expect(clearTimeoutSpy).toHaveBeenCalledWith(timeoutId2);
    });

    it('should mark input as closed on context', () => {
      dispatcher.markInputClosed();
      expect(mockContext.inputClosed).toBe(true);
    });

    it('should handle empty pending requests gracefully', () => {
      expect(() => dispatcher.markInputClosed()).not.toThrow();
    });

    it('should be idempotent when called multiple times', () => {
      const requestId = 'idempotent-req';
      const resolve = vi.fn();
      const reject = vi.fn();
      const timeoutId = setTimeout(() => {}, 1000);

      (
        dispatcher as unknown as {
          registerOutgoingRequest: (
            id: string,
            controller: string,
            resolve: (response: ControlResponse) => void,
            reject: (error: Error) => void,
            timeoutId: NodeJS.Timeout,
          ) => void;
        }
      ).registerOutgoingRequest(
        requestId,
        'SystemController',
        resolve,
        reject,
        timeoutId,
      );

      dispatcher.markInputClosed();
      const firstRejectCount = vi.mocked(reject).mock.calls.length;

      // Call again - should not reject again
      // もう一度呼ぶ。再度 reject されないこと
      dispatcher.markInputClosed();
      const secondRejectCount = vi.mocked(reject).mock.calls.length;

      expect(secondRejectCount).toBe(firstRejectCount);
    });

    it('should mark input closed in debug mode without throwing', () => {
      const context = createMockContext(true);

      const dispatcherWithDebug = new ControlDispatcher(context);
      const requestId = 'reject-req-debug';
      const resolve = vi.fn();
      const reject = vi.fn();
      const timeoutId = setTimeout(() => {}, 1000);

      (
        dispatcherWithDebug as unknown as {
          registerOutgoingRequest: (
            id: string,
            controller: string,
            resolve: (response: ControlResponse) => void,
            reject: (error: Error) => void,
            timeoutId: NodeJS.Timeout,
          ) => void;
        }
      ).registerOutgoingRequest(
        requestId,
        'SystemController',
        resolve,
        reject,
        timeoutId,
      );

      expect(() => dispatcherWithDebug.markInputClosed()).not.toThrow();
    });
  });

  // 【補足】shutdown は incoming を中断し、outgoing を 'Dispatcher shutdown' で reject し、全タイマーを解除し、
  // 各コントローラーの cleanup を呼ぶ。2 回呼んでも cleanup は 1 回だけ（冪等）であることも確認する。
  describe('shutdown', () => {
    it('should cancel all pending incoming requests', () => {
      const requestId1 = 'shutdown-req-1';
      const requestId2 = 'shutdown-req-2';

      const abortController1 = new AbortController();
      const abortController2 = new AbortController();
      const timeoutId1 = setTimeout(() => {}, 1000);
      const timeoutId2 = setTimeout(() => {}, 1000);

      const abortSpy1 = vi.spyOn(abortController1, 'abort');
      const abortSpy2 = vi.spyOn(abortController2, 'abort');
      const clearTimeoutSpy = vi.spyOn(global, 'clearTimeout');

      const register = (
        dispatcher as unknown as {
          registerIncomingRequest: (
            id: string,
            controller: string,
            abortController: AbortController,
            timeoutId: NodeJS.Timeout,
          ) => void;
        }
      ).registerIncomingRequest.bind(dispatcher);

      register(requestId1, 'SystemController', abortController1, timeoutId1);
      register(requestId2, 'SystemController', abortController2, timeoutId2);

      dispatcher.shutdown();

      expect(abortSpy1).toHaveBeenCalled();
      expect(abortSpy2).toHaveBeenCalled();
      expect(clearTimeoutSpy).toHaveBeenCalledWith(timeoutId1);
      expect(clearTimeoutSpy).toHaveBeenCalledWith(timeoutId2);
    });

    it('should reject all pending outgoing requests', () => {
      const requestId1 = 'outgoing-shutdown-1';
      const requestId2 = 'outgoing-shutdown-2';

      const reject1 = vi.fn();
      const reject2 = vi.fn();
      const timeoutId1 = setTimeout(() => {}, 1000);
      const timeoutId2 = setTimeout(() => {}, 1000);

      const clearTimeoutSpy = vi.spyOn(global, 'clearTimeout');

      const register = (
        dispatcher as unknown as {
          registerOutgoingRequest: (
            id: string,
            controller: string,
            resolve: (r: ControlResponse) => void,
            reject: (e: Error) => void,
            timeoutId: NodeJS.Timeout,
          ) => void;
        }
      ).registerOutgoingRequest.bind(dispatcher);

      register(requestId1, 'SystemController', vi.fn(), reject1, timeoutId1);
      register(requestId2, 'SystemController', vi.fn(), reject2, timeoutId2);

      dispatcher.shutdown();

      expect(reject1).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Dispatcher shutdown',
        }),
      );
      expect(reject2).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Dispatcher shutdown',
        }),
      );
      expect(clearTimeoutSpy).toHaveBeenCalledWith(timeoutId1);
      expect(clearTimeoutSpy).toHaveBeenCalledWith(timeoutId2);
    });

    it('should cleanup all controllers', () => {
      vi.mocked(mockSystemController.cleanup).mockImplementation(() => {});

      dispatcher.shutdown();
      dispatcher.shutdown();

      expect(mockSystemController.cleanup).toHaveBeenCalledTimes(1);
    });

    it('should shutdown in debug mode without throwing', () => {
      const context = createMockContext(true);

      const dispatcherWithDebug = new ControlDispatcher(context);

      expect(() => dispatcherWithDebug.shutdown()).not.toThrow();
    });
  });

  // 【補足】保留中リクエスト登録簿の単体テスト。登録できたかは handleCancel / handleControlResponse が
  // 見つけられるかで間接的に確認し、登録解除時にはタイムアウト用タイマーが clearTimeout されることを確認する。
  describe('pending request registry', () => {
    describe('registerIncomingRequest', () => {
      it('should register incoming request', () => {
        const requestId = 'reg-incoming-1';
        const abortController = new AbortController();
        const timeoutId = setTimeout(() => {}, 1000);

        (
          dispatcher as unknown as {
            registerIncomingRequest: (
              id: string,
              controller: string,
              abortController: AbortController,
              timeoutId: NodeJS.Timeout,
            ) => void;
          }
        ).registerIncomingRequest(
          requestId,
          'SystemController',
          abortController,
          timeoutId,
        );

        // Verify it was registered by trying to cancel it
        // キャンセルを試みて、登録されていたことを確かめる
        dispatcher.handleCancel(requestId);
        expect(abortController.signal.aborted).toBe(true);
      });
    });

    describe('deregisterIncomingRequest', () => {
      it('should deregister incoming request', () => {
        const requestId = 'dereg-incoming-1';
        const abortController = new AbortController();
        const timeoutId = setTimeout(() => {}, 1000);

        const clearTimeoutSpy = vi.spyOn(global, 'clearTimeout');

        (
          dispatcher as unknown as {
            registerIncomingRequest: (
              id: string,
              controller: string,
              abortController: AbortController,
              timeoutId: NodeJS.Timeout,
            ) => void;
            deregisterIncomingRequest: (id: string) => void;
          }
        ).registerIncomingRequest(
          requestId,
          'SystemController',
          abortController,
          timeoutId,
        );

        (
          dispatcher as unknown as {
            deregisterIncomingRequest: (id: string) => void;
          }
        ).deregisterIncomingRequest(requestId);

        // Verify it was deregistered - cancel should not find it
        // 登録解除されたことを確かめる。キャンセルしても見つからないはず
        const sendMock = vi.mocked(mockContext.streamJson.send);
        const sendCallCount = sendMock.mock.calls.length;
        dispatcher.handleCancel(requestId);
        // Should not send cancel response for non-existent request
        // 存在しないリクエストに対してキャンセル応答を送らないこと
        expect(sendMock.mock.calls.length).toBe(sendCallCount);
        expect(clearTimeoutSpy).toHaveBeenCalledWith(timeoutId);
      });

      it('should handle deregister of non-existent request gracefully', () => {
        expect(() => {
          (
            dispatcher as unknown as {
              deregisterIncomingRequest: (id: string) => void;
            }
          ).deregisterIncomingRequest('non-existent');
        }).not.toThrow();
      });
    });

    describe('registerOutgoingRequest', () => {
      it('should register outgoing request', () => {
        const requestId = 'reg-outgoing-1';
        const resolve = vi.fn();
        const reject = vi.fn();
        const timeoutId = setTimeout(() => {}, 1000);

        (
          dispatcher as unknown as {
            registerOutgoingRequest: (
              id: string,
              controller: string,
              resolve: (r: ControlResponse) => void,
              reject: (e: Error) => void,
              timeoutId: NodeJS.Timeout,
            ) => void;
          }
        ).registerOutgoingRequest(
          requestId,
          'SystemController',
          resolve,
          reject,
          timeoutId,
        );

        // Verify it was registered by handling a response
        // 応答を処理させて、登録されていたことを確かめる
        const response: CLIControlResponse = {
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: requestId,
            response: {},
          },
        };

        dispatcher.handleControlResponse(response);
        expect(resolve).toHaveBeenCalled();
      });
    });

    describe('deregisterOutgoingRequest', () => {
      it('should deregister outgoing request', () => {
        const requestId = 'dereg-outgoing-1';
        const resolve = vi.fn();
        const reject = vi.fn();
        const timeoutId = setTimeout(() => {}, 1000);

        const clearTimeoutSpy = vi.spyOn(global, 'clearTimeout');

        (
          dispatcher as unknown as {
            registerOutgoingRequest: (
              id: string,
              controller: string,
              resolve: (r: ControlResponse) => void,
              reject: (e: Error) => void,
              timeoutId: NodeJS.Timeout,
            ) => void;
            deregisterOutgoingRequest: (id: string) => void;
          }
        ).registerOutgoingRequest(
          requestId,
          'SystemController',
          resolve,
          reject,
          timeoutId,
        );

        (
          dispatcher as unknown as {
            deregisterOutgoingRequest: (id: string) => void;
          }
        ).deregisterOutgoingRequest(requestId);

        // Verify it was deregistered - response should not find it
        // 登録解除されたことを確かめる。応答が来ても該当リクエストは見つからないはず
        const response: CLIControlResponse = {
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: requestId,
            response: {},
          },
        };

        dispatcher.handleControlResponse(response);
        expect(resolve).not.toHaveBeenCalled();
        expect(clearTimeoutSpy).toHaveBeenCalledWith(timeoutId);
      });

      it('should handle deregister of non-existent request gracefully', () => {
        expect(() => {
          (
            dispatcher as unknown as {
              deregisterOutgoingRequest: (id: string) => void;
            }
          ).deregisterOutgoingRequest('non-existent');
        }).not.toThrow();
      });
    });
  });
});
