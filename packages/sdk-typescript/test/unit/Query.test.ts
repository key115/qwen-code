/**
 * Unit tests for Query class
 * Tests message routing, lifecycle, and orchestration
 *
 * 日本語
 * Query クラスのユニットテスト。
 * メッセージの振り分け（routing）、ライフサイクル、全体の制御（orchestration）を検証する。
 */

// 【補足】このファイルの役割: SDK の中心クラス Query（packages/sdk-typescript/src/query/Query.ts）のテスト。
// Query は SDK 利用者が `query()`（src/query/createQuery.ts）で得るオブジェクトで、
//   - CLI（qwen プロセス）から届く JSON メッセージを受信し、会話メッセージ（user/assistant/result 等）を
//     AsyncIterator として利用者に yield する
//   - 制御メッセージ（control_request / control_response / control_cancel_request）をやりとりする
//     「コントロールプレーン」: 初期化（initialize）、ツール実行許可の問い合わせ（can_use_tool）、
//     interrupt / setModel などの API 呼び出し、SDK 内 MCP サーバーへの中継
//   - close() / AbortController による終了処理
// を担う。本テストでは本物の CLI プロセスの代わりに MockTransport を使い、
// 「CLI から届いたメッセージ」を simulateMessage() で注入し、「CLI へ送ったメッセージ」を
// writtenMessages で検査する。
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { Query } from '../../src/query/Query.js';
import type { Transport } from '../../src/transport/Transport.js';
import type {
  SDKMessage,
  SDKUserMessage,
  SDKAssistantMessage,
  SDKSystemMessage,
  SDKResultMessage,
  SDKPartialAssistantMessage,
  CLIControlRequest,
  CLIControlResponse,
  ControlCancelRequest,
  CLIControlInitializeRequest,
} from '../../src/types/protocol.js';
import { ControlRequestType } from '../../src/types/protocol.js';
import { AbortError } from '../../src/types/errors.js';
import { Stream } from '../../src/utils/Stream.js';
import { SdkLogger } from '../../src/utils/logger.js';
import { createSdkMcpServer } from '../../src/daemon-mcp/createSdkMcpServer.js';
import { tool } from '../../src/daemon-mcp/tool.js';

// Mock Transport implementation
// Transport のモック実装
// 【補足】本物は ProcessTransport（CLI 子プロセスの stdin/stdout を使う）。ここでは
// write() で送られた文字列（JSON 1 行）を配列に溜め、readMessages() は内部の Stream から
// simulateMessage() で投入されたメッセージを順に返す。exitError は「CLI プロセスが異常終了した」
// 状態を再現するためのフィールドで、Query が保留中リクエストを失敗させる際のエラーとして参照する。
class MockTransport implements Transport {
  private messageStream = new Stream<unknown>();
  public writtenMessages: string[] = [];
  public closed = false;
  public endInputCalled = false;
  public isReady = true;
  public exitError: Error | null = null;

  write(data: string): void {
    this.writtenMessages.push(data);
  }

  async *readMessages(): AsyncGenerator<unknown, void, unknown> {
    for await (const message of this.messageStream) {
      yield message;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.messageStream.done();
  }

  async waitForExit(): Promise<void> {
    // Mock implementation - do nothing
    // モック実装なので何もしない
  }

  endInput(): void {
    this.endInputCalled = true;
  }

  // Test helper methods
  // テスト用ヘルパーメソッド
  // 【補足】simulateMessage = CLI からの受信を模倣、simulateError = 受信ストリームのエラー、
  // simulateClose = CLI 側が出力を閉じた状態、getLastWrittenMessage/getAllWrittenMessages = 送信内容を JSON として取り出す。
  simulateMessage(message: unknown): void {
    this.messageStream.enqueue(message);
  }

  simulateError(error: Error): void {
    this.messageStream.error(error);
  }

  simulateClose(): void {
    this.messageStream.done();
  }

  getLastWrittenMessage(): unknown {
    if (this.writtenMessages.length === 0) return null;
    return JSON.parse(this.writtenMessages[this.writtenMessages.length - 1]);
  }

  getAllWrittenMessages(): unknown[] {
    return this.writtenMessages.map((msg) => JSON.parse(msg));
  }
}

// Helper function to find control response by request_id
// request_id を指定して control response を探すヘルパー関数
// 【補足】Query が CLI に「返信」した control_response（例: can_use_tool への許可/拒否）を探すのに使う。
// 中身は unknown 型を `'key' in msg` で 1 段ずつ絞り込む型ガード（TypeScript の型の絞り込み）。
function findControlResponse(
  messages: unknown[],
  requestId: string,
): CLIControlResponse | undefined {
  return messages.find(
    (msg: unknown) =>
      typeof msg === 'object' &&
      msg !== null &&
      'type' in msg &&
      msg.type === 'control_response' &&
      'response' in msg &&
      typeof msg.response === 'object' &&
      msg.response !== null &&
      'request_id' in msg.response &&
      msg.response.request_id === requestId,
  ) as CLIControlResponse | undefined;
}

// Helper function to find control request by subtype
// subtype を指定して control request を探すヘルパー関数
// 【補足】Query が CLI に「送った」control_request（initialize / interrupt など）を探すのに使う。
function findControlRequest(
  messages: unknown[],
  subtype: string,
): CLIControlRequest | undefined {
  return messages.find(
    (msg: unknown) =>
      typeof msg === 'object' &&
      msg !== null &&
      'type' in msg &&
      msg.type === 'control_request' &&
      'request' in msg &&
      typeof msg.request === 'object' &&
      msg.request !== null &&
      'subtype' in msg.request &&
      msg.request.subtype === subtype,
  ) as CLIControlRequest | undefined;
}

// Helper function to create test messages
// テスト用メッセージを作るヘルパー関数
// 【補足】以下 createXxx は CLI が出力する各種メッセージ（プロトコルは src/types/protocol.ts）の
// 最小限のダミーを作る。createControlRequest は CLI → SDK 方向の問い合わせ（既定は can_use_tool 用の形）、
// createControlResponse は CLI → SDK 方向の返信（success / error）、createControlCancel は問い合わせの取り消し。
function createUserMessage(
  content: string,
  sessionId = 'test-session',
): SDKUserMessage {
  return {
    type: 'user',
    session_id: sessionId,
    message: {
      role: 'user',
      content,
    },
    parent_tool_use_id: null,
  };
}

function createAssistantMessage(
  content: string,
  sessionId = 'test-session',
): SDKAssistantMessage {
  return {
    type: 'assistant',
    uuid: 'msg-123',
    session_id: sessionId,
    message: {
      id: 'msg-123',
      type: 'message',
      role: 'assistant',
      model: 'test-model',
      content: [{ type: 'text', text: content }],
      usage: { input_tokens: 10, output_tokens: 20 },
    },
    parent_tool_use_id: null,
  };
}

function createSystemMessage(
  subtype: string,
  sessionId = 'test-session',
): SDKSystemMessage {
  return {
    type: 'system',
    subtype,
    uuid: 'sys-123',
    session_id: sessionId,
    cwd: '/test/path',
    tools: ['read_file', 'write_file'],
    model: 'test-model',
  };
}

function createResultMessage(
  success: boolean,
  sessionId = 'test-session',
): SDKResultMessage {
  if (success) {
    return {
      type: 'result',
      subtype: 'success',
      uuid: 'result-123',
      session_id: sessionId,
      is_error: false,
      duration_ms: 1000,
      duration_api_ms: 800,
      num_turns: 1,
      result: 'Success',
      usage: { input_tokens: 10, output_tokens: 20 },
      permission_denials: [],
    };
  } else {
    return {
      type: 'result',
      subtype: 'error_during_execution',
      uuid: 'result-123',
      session_id: sessionId,
      is_error: true,
      duration_ms: 1000,
      duration_api_ms: 800,
      num_turns: 1,
      usage: { input_tokens: 10, output_tokens: 20 },
      permission_denials: [],
      error: { message: 'Test error' },
    };
  }
}

function createPartialMessage(
  sessionId = 'test-session',
): SDKPartialAssistantMessage {
  return {
    type: 'stream_event',
    uuid: 'stream-123',
    session_id: sessionId,
    event: {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: 'Hello' },
    },
    parent_tool_use_id: null,
  };
}

function createControlRequest(
  subtype: string,
  requestId = 'req-123',
): CLIControlRequest {
  return {
    type: 'control_request',
    request_id: requestId,
    request: {
      subtype,
      tool_name: 'test_tool',
      input: { arg: 'value' },
      permission_suggestions: null,
      blocked_path: null,
    } as CLIControlRequest['request'],
  };
}

function createControlResponse(
  requestId: string,
  success: boolean,
  data?: unknown,
): CLIControlResponse {
  return {
    type: 'control_response',
    response: success
      ? {
          subtype: 'success',
          request_id: requestId,
          response: data ?? null,
        }
      : {
          subtype: 'error',
          request_id: requestId,
          error: 'Test error',
        },
  };
}

function createControlCancel(requestId: string): ControlCancelRequest {
  return {
    type: 'control_cancel_request',
    request_id: requestId,
  };
}

// 【補足】Query は生成直後に initialize の control_request を CLI へ送り、その応答を待ってから
// `query.initialized`（Promise）を解決する。このヘルパーは「CLI 役」としてその initialize に成功応答を返し、
// 初期化完了まで待つ。ほぼ全テストの前準備として使われる。
// vi.waitFor は条件（中の expect）が通るまで短い間隔で再試行する vitest のユーティリティ。
async function respondToInitialize(
  transport: MockTransport,
  query: Query,
): Promise<void> {
  await vi.waitFor(() => {
    expect(transport.writtenMessages.length).toBeGreaterThan(0);
  });
  const initRequest = transport.getLastWrittenMessage() as CLIControlRequest;
  transport.simulateMessage(
    createControlResponse(initRequest.request_id, true, {}),
  );
  await query.initialized;
}

describe('Query', () => {
  let transport: MockTransport;

  // 【補足】各テストごとに新しい MockTransport を作り、テスト後に閉じ忘れがあれば閉じる（テスト間の干渉防止）。
  beforeEach(() => {
    transport = new MockTransport();
    vi.clearAllMocks();
  });

  afterEach(async () => {
    if (!transport.closed) {
      await transport.close();
    }
  });

  // 【補足】Workflow モード（ワークフローモード）のオン/オフ設定のテスト。
  // - 初期値は initialize リクエストの workflowMode に載せて送り、別途 setter を送らないこと
  // - CLI が対応能力（capabilities.can_set_workflow_mode）を返さない＝指定が無視された場合は、
  //   入力・出力の両方をエラーにして Query を閉じること（黙って無効のまま進めない）
  // - setWorkflowMode は厳密に boolean だけを受け付け、不正な状態応答は「オフ」と推測せずエラーにすること
  describe('session Workflow mode', () => {
    // 【補足】initialize に workflowMode が期待値どおり載っていることを確認し、対応能力ありで応答するヘルパー。
    async function initializeMode(query: Query, expected: boolean) {
      await vi.waitFor(() =>
        expect(transport.writtenMessages.length).toBeGreaterThan(0),
      );
      const request = transport.getLastWrittenMessage() as CLIControlRequest;
      expect(request.request).toMatchObject({
        subtype: 'initialize',
        workflowMode: expected,
      });
      transport.simulateMessage(
        createControlResponse(request.request_id, true, {
          capabilities: { can_set_workflow_mode: true },
        }),
      );
      await query.initialized;
    }

    it.each([true, false])(
      'stages explicit %s over a custom transport without sending a setter',
      async (enabled) => {
        const query = new Query(transport, { workflowMode: enabled });
        await initializeMode(query, enabled);
        expect(transport.getAllWrittenMessages()).toHaveLength(1);
        const get = query.getWorkflowMode();
        await vi.waitFor(() =>
          expect(transport.writtenMessages).toHaveLength(2),
        );
        const request = transport.getLastWrittenMessage() as CLIControlRequest;
        expect(request.request.subtype).toBe('get_workflow_mode');
        // 【補足】応答前に get の Promise が解決していないこと（CLI の応答を本当に待っていること）を確認する。
        let settled = false;
        void get.then(() => {
          settled = true;
        });
        await Promise.resolve();
        expect(settled).toBe(false);
        const state = {
          requested: enabled,
          available: true,
          effective: enabled,
        };
        transport.simulateMessage(
          createControlResponse(request.request_id, true, state),
        );
        await expect(get).resolves.toEqual(state);
        await query.close();
      },
    );

    it.each([true, false])(
      'closes after rejecting an ignored initial choice (%s)',
      async (workflowMode) => {
        const query = new Query(transport, { workflowMode });
        const output = query.next().catch((error: unknown) => error);
        const input = query.streamInput(
          (async function* () {
            yield createUserMessage('ordinary prompt');
          })(),
        );
        const result = input.catch((error: unknown) => error);
        await vi.waitFor(() =>
          expect(transport.writtenMessages).toHaveLength(1),
        );
        const request = transport.getLastWrittenMessage() as CLIControlRequest;
        transport.simulateMessage(
          createControlResponse(request.request_id, true, {}),
        );
        expect(await result).toEqual(
          expect.objectContaining({
            message: expect.stringContaining('does not support'),
          }),
        );
        expect(transport.getAllWrittenMessages()).toHaveLength(1);
        expect(await output).toEqual(await result);
        expect(query.isClosed()).toBe(true);
        expect(transport.closed).toBe(true);
      },
    );

    it('sends strict Boolean setters and rejects malformed status instead of assuming off', async () => {
      const query = new Query(transport, { workflowMode: false });
      await initializeMode(query, false);
      const set = query.setWorkflowMode(true);
      const result = set.catch((error: unknown) => error);
      await vi.waitFor(() => expect(transport.writtenMessages).toHaveLength(2));
      const request = transport.getLastWrittenMessage() as CLIControlRequest;
      expect(request.request).toEqual({
        subtype: 'set_workflow_mode',
        enabled: true,
      });
      transport.simulateMessage(
        createControlResponse(request.request_id, true, {
          requested: true,
          available: false,
          effective: true,
        }),
      );
      expect(await result).toEqual(
        expect.objectContaining({
          message: expect.stringContaining('Invalid Workflow mode response'),
        }),
      );
      await expect(
        query.setWorkflowMode('on' as unknown as boolean),
      ).rejects.toThrow('boolean');
      expect(transport.writtenMessages).toHaveLength(2);
      await query.close();
    });
  });

  // 【補足】生成と初期化のテスト。initialize リクエストの内容（タイムアウト設定、effort）、
  // CLI が返す effort_status（推論の強さ effort が別設定 extra_body.thinking_budget に上書きされて
  // 適用されなかった等）の公開と警告ログ、セッション ID の決め方（新規生成 / resume / forkSession）、
  // 初期化失敗時に Query とトランスポートを閉じることを検証する。
  describe('Construction and Initialization', () => {
    it('should create Query with transport and options', async () => {
      const query = new Query(transport, {
        cwd: '/test',
      });

      expect(query).toBeDefined();
      expect(query.getSessionId()).toBeTruthy();
      expect(query.isClosed()).toBe(false);

      // Should send initialize control request
      // initialize の control request を送っているはず
      await vi.waitFor(() => {
        expect(transport.writtenMessages.length).toBeGreaterThan(0);
      });

      const initRequest =
        transport.getLastWrittenMessage() as CLIControlRequest;
      expect(initRequest.type).toBe('control_request');
      expect(initRequest.request.subtype).toBe('initialize');

      await respondToInitialize(transport, query);
      await query.close();
    });

    it('should include canUseTool timeout in initialize request', async () => {
      const query = new Query(transport, {
        cwd: '/test',
        timeout: {
          canUseTool: 120_000,
        },
      });

      await vi.waitFor(() => {
        expect(transport.writtenMessages.length).toBeGreaterThan(0);
      });

      const initRequest =
        transport.getLastWrittenMessage() as CLIControlRequest;
      expect(initRequest.request.subtype).toBe('initialize');
      expect(
        (initRequest.request as CLIControlInitializeRequest).timeout,
      ).toEqual({ canUseTool: 120_000 });

      await respondToInitialize(transport, query);
      await query.close();
    });

    it('should expose a shadowed initial effort status', async () => {
      const query = new Query(transport, {
        cwd: '/test',
        effort: 'high',
      });

      await vi.waitFor(() => {
        expect(transport.writtenMessages.length).toBeGreaterThan(0);
      });
      const initRequest =
        transport.getLastWrittenMessage() as CLIControlRequest;
      transport.simulateMessage(
        createControlResponse(initRequest.request_id, true, {
          effort_status: {
            effort: 'high',
            applied: false,
            override: {
              source: 'extra_body',
              field: 'thinking_budget',
            },
          },
        }),
      );

      await query.initialized;
      expect(query.getInitialEffortStatus()).toEqual({
        applied: false,
        override: {
          source: 'extra_body',
          field: 'thinking_budget',
        },
      });
      await query.close();
    });

    it('should expose the CLI reason on a shadowed initial effort status', async () => {
      const query = new Query(transport, {
        cwd: '/test',
        effort: 'high',
      });

      await vi.waitFor(() => {
        expect(transport.writtenMessages.length).toBeGreaterThan(0);
      });
      const initRequest =
        transport.getLastWrittenMessage() as CLIControlRequest;
      transport.simulateMessage(
        createControlResponse(initRequest.request_id, true, {
          effort_status: {
            effort: 'high',
            applied: false,
            override: {
              source: 'extra_body',
              field: 'thinking_budget',
            },
            reason:
              'thinking may be disabled; extra_body.thinking_budget takes precedence',
          },
        }),
      );

      await query.initialized;
      expect(query.getInitialEffortStatus()).toEqual({
        applied: false,
        override: {
          source: 'extra_body',
          field: 'thinking_budget',
        },
        reason:
          'thinking may be disabled; extra_body.thinking_budget takes precedence',
      });
      await query.close();
    });

    // 【補足】SdkLogger の出力先を配列に差し替えて警告文を捕まえる。finally で設定を戻し、他テストへ影響させない。
    it('should warn with the CLI-assembled reason when the effort is not applied', async () => {
      const logged: string[] = [];
      SdkLogger.configure({
        logLevel: 'warn',
        stderr: (message) => logged.push(message),
      });
      try {
        const query = new Query(transport, { cwd: '/test', effort: 'high' });

        await vi.waitFor(() => {
          expect(transport.writtenMessages.length).toBeGreaterThan(0);
        });
        const initRequest =
          transport.getLastWrittenMessage() as CLIControlRequest;
        transport.simulateMessage(
          createControlResponse(initRequest.request_id, true, {
            effort_status: {
              effort: 'high',
              applied: false,
              override: {
                source: 'extra_body',
                field: 'thinking_budget',
              },
              reason:
                'thinking may be disabled; extra_body.thinking_budget takes precedence',
            },
          }),
        );

        await query.initialized;
        expect(
          logged.some((line) =>
            line.includes(
              'Initial reasoning effort was not applied (thinking may be disabled; extra_body.thinking_budget takes precedence)',
            ),
          ),
        ).toBe(true);
        await query.close();
      } finally {
        SdkLogger.configure({});
      }
    });

    it('should fall back to a derived reason when the CLI sends none', async () => {
      const logged: string[] = [];
      SdkLogger.configure({
        logLevel: 'warn',
        stderr: (message) => logged.push(message),
      });
      try {
        const query = new Query(transport, { cwd: '/test', effort: 'high' });

        await vi.waitFor(() => {
          expect(transport.writtenMessages.length).toBeGreaterThan(0);
        });
        const initRequest =
          transport.getLastWrittenMessage() as CLIControlRequest;
        transport.simulateMessage(
          createControlResponse(initRequest.request_id, true, {
            effort_status: {
              effort: 'high',
              applied: false,
              override: {
                source: 'extra_body',
                field: 'thinking_budget',
              },
            },
          }),
        );

        await query.initialized;
        expect(
          logged.some((line) =>
            line.includes(
              'Initial reasoning effort was not applied (extra_body.thinking_budget takes precedence)',
            ),
          ),
        ).toBe(true);
        await query.close();
      } finally {
        SdkLogger.configure({});
      }
    });

    it('should generate unique session ID', async () => {
      const transport2 = new MockTransport();
      const query1 = new Query(transport, { cwd: '/test' });
      const query2 = new Query(transport2, {
        cwd: '/test',
      });

      expect(query1.getSessionId()).not.toBe(query2.getSessionId());

      await respondToInitialize(transport, query1);
      await respondToInitialize(transport2, query2);
      await query1.close();
      await query2.close();
      await transport2.close();
    });

    it('should use resume parameter as session ID if provided', async () => {
      const resumeId = '123e4567-e89b-12d3-a456-426614174000';
      const query = new Query(transport, {
        cwd: '/test',
        resume: resumeId,
      });

      expect(query.getSessionId()).toBe(resumeId);

      await respondToInitialize(transport, query);
      await query.close();
    });

    // 【補足】forkSession は「既存セッションを再開せず、その内容を引き継いだ別セッションとして分岐する」指定。
    // そのため resume の ID ではなく新しい UUID がセッション ID になる。
    it('should use new session ID when forkSession is true', async () => {
      const resumeId = '123e4567-e89b-12d3-a456-426614174000';
      const query = new Query(transport, {
        cwd: '/test',
        forkSession: true,
        resume: resumeId,
      });

      expect(query.getSessionId()).not.toBe(resumeId);
      expect(query.getSessionId()).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      );

      await respondToInitialize(transport, query);
      await query.close();
    });

    it('should use explicit sessionId when forkSession is true', async () => {
      const resumeId = '123e4567-e89b-12d3-a456-426614174000';
      const forkId = '234e5678-e89b-12d3-a456-426614174001';
      const query = new Query(transport, {
        cwd: '/test',
        forkSession: true,
        resume: resumeId,
        sessionId: forkId,
      });

      expect(query.getSessionId()).toBe(forkId);
      expect(query.getSessionId()).not.toBe(resumeId);

      await respondToInitialize(transport, query);
      await query.close();
    });

    it('should handle initialization errors', async () => {
      const query = new Query(transport, {
        cwd: '/test',
      });

      // Simulate initialization failure
      // 初期化失敗を再現する
      await vi.waitFor(() => {
        expect(transport.writtenMessages.length).toBeGreaterThan(0);
      });

      const initRequest =
        transport.getLastWrittenMessage() as CLIControlRequest;
      transport.simulateMessage(
        createControlResponse(initRequest.request_id, false),
      );

      await expect(query.initialized).rejects.toThrow();
      expect(query.isClosed()).toBe(true);
      expect(transport.closed).toBe(true);
    });

    // 【補足】初期化失敗後の後始末（transport.close）自体が失敗しても、利用者に見えるエラーは
    // 後始末のエラーではなく元の初期化エラーであること（原因を隠さないため）。
    it('preserves the initialization error when cleanup rejects', async () => {
      vi.spyOn(transport, 'close').mockRejectedValueOnce(
        new Error('cleanup failed'),
      );
      const query = new Query(transport, {});
      const output = query.next().catch((error: unknown) => error);
      await vi.waitFor(() => expect(transport.writtenMessages).toHaveLength(1));
      const request = transport.getLastWrittenMessage() as CLIControlRequest;
      transport.simulateMessage(
        createControlResponse(request.request_id, false),
      );

      const error = await query.initialized.catch((error: unknown) => error);
      expect(await output).toBe(error);
      expect(transport.close).toHaveBeenCalledOnce();
      expect(query.isClosed()).toBe(true);
    });
  });

  // 【補足】CLI から届いた会話メッセージ（user / assistant / system / result / stream_event、未知の型も）が
  // 加工されずに出力ストリーム（query.next()）へ順番どおり流れることを検証する。
  describe('Message Routing', () => {
    it('should route user messages to output stream', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const userMsg = createUserMessage('Hello');
      transport.simulateMessage(userMsg);

      const result = await query.next();
      expect(result.done).toBe(false);
      expect(result.value).toEqual(userMsg);

      await query.close();
    });

    it('should route assistant messages to output stream', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const assistantMsg = createAssistantMessage('Response');
      transport.simulateMessage(assistantMsg);

      const result = await query.next();
      expect(result.done).toBe(false);
      expect(result.value).toEqual(assistantMsg);

      await query.close();
    });

    it('should route system messages to output stream', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const systemMsg = createSystemMessage('session_start');
      transport.simulateMessage(systemMsg);

      const result = await query.next();
      expect(result.done).toBe(false);
      expect(result.value).toEqual(systemMsg);

      await query.close();
    });

    it('should route result messages to output stream', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const resultMsg = createResultMessage(true);
      transport.simulateMessage(resultMsg);

      const result = await query.next();
      expect(result.done).toBe(false);
      expect(result.value).toEqual(resultMsg);

      await query.close();
    });

    it('should route partial assistant messages to output stream', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const partialMsg = createPartialMessage();
      transport.simulateMessage(partialMsg);

      const result = await query.next();
      expect(result.done).toBe(false);
      expect(result.value).toEqual(partialMsg);

      await query.close();
    });

    it('should handle unknown message types', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const unknownMsg = { type: 'unknown', data: 'test' };
      transport.simulateMessage(unknownMsg);

      const result = await query.next();
      expect(result.done).toBe(false);
      expect(result.value).toEqual(unknownMsg);

      await query.close();
    });

    it('should yield messages in order', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const msg1 = createUserMessage('First');
      const msg2 = createAssistantMessage('Second');
      const msg3 = createResultMessage(true);

      transport.simulateMessage(msg1);
      transport.simulateMessage(msg2);
      transport.simulateMessage(msg3);

      const result1 = await query.next();
      expect(result1.value).toEqual(msg1);

      const result2 = await query.next();
      expect(result2.value).toEqual(msg2);

      const result3 = await query.next();
      expect(result3.value).toEqual(msg3);

      await query.close();
    });
  });

  // 【補足】ツール実行許可（can_use_tool）のテスト。CLI はツールを実行する前に SDK へ
  // 「このツールを実行してよいか」を control_request で問い合わせ、Query は利用者の canUseTool コールバックを
  // 呼んで結果（behavior: 'allow' | 'deny'）を control_response で返す。安全側に倒す設計として、
  // コールバック未指定・タイムアウト・例外のいずれでも 'deny'（拒否）を返すことを確認する。
  describe('Control Plane - Permission Control', () => {
    it('should handle can_use_tool control requests', async () => {
      const canUseTool = vi.fn().mockResolvedValue({ behavior: 'allow' });
      const query = new Query(transport, {
        cwd: '/test',
        canUseTool,
      });

      await respondToInitialize(transport, query);

      const controlReq = createControlRequest('can_use_tool');
      transport.simulateMessage(controlReq);

      await vi.waitFor(() => {
        expect(canUseTool).toHaveBeenCalledWith(
          'test_tool',
          { arg: 'value' },
          expect.objectContaining({
            signal: expect.any(AbortSignal),
            suggestions: null,
          }),
        );
      });

      await query.close();
    });

    it('should send control response with permission result - allow', async () => {
      const canUseTool = vi.fn().mockResolvedValue({ behavior: 'allow' });
      const query = new Query(transport, {
        cwd: '/test',
        canUseTool,
      });

      await respondToInitialize(transport, query);

      const controlReq = createControlRequest('can_use_tool', 'perm-req-1');
      transport.simulateMessage(controlReq);

      await vi.waitFor(() => {
        const responses = transport.getAllWrittenMessages();
        const response = findControlResponse(responses, 'perm-req-1');

        expect(response).toBeDefined();
        expect(response?.response.subtype).toBe('success');
        if (response?.response.subtype === 'success') {
          expect(response.response.response).toMatchObject({
            behavior: 'allow',
          });
        }
      });

      await query.close();
    });

    it('should send control response with permission result - deny', async () => {
      const canUseTool = vi.fn().mockResolvedValue({ behavior: 'deny' });
      const query = new Query(transport, {
        cwd: '/test',
        canUseTool,
      });

      await respondToInitialize(transport, query);

      const controlReq = createControlRequest('can_use_tool', 'perm-req-2');
      transport.simulateMessage(controlReq);

      await vi.waitFor(() => {
        const responses = transport.getAllWrittenMessages();
        const response = findControlResponse(responses, 'perm-req-2');

        expect(response).toBeDefined();
        expect(response?.response.subtype).toBe('success');
        if (response?.response.subtype === 'success') {
          expect(response.response.response).toMatchObject({
            behavior: 'deny',
          });
        }
      });

      await query.close();
    });

    it('should default to denying tools if no callback', async () => {
      const query = new Query(transport, {
        cwd: '/test',
      });

      await respondToInitialize(transport, query);

      const controlReq = createControlRequest('can_use_tool', 'perm-req-3');
      transport.simulateMessage(controlReq);

      await vi.waitFor(() => {
        const responses = transport.getAllWrittenMessages();
        const response = findControlResponse(responses, 'perm-req-3');

        expect(response).toBeDefined();
        expect(response?.response.subtype).toBe('success');
        if (response?.response.subtype === 'success') {
          expect(response.response.response).toMatchObject({
            behavior: 'deny',
          });
        }
      });

      await query.close();
    });

    // 【補足】コールバックが 15 秒かかるのに対しタイムアウトを 10 秒に設定 → 時間切れで deny が返ること。
    // 実時間で待つため vi.waitFor の timeout を 15 秒に延ばしている。
    it('should handle permission callback timeout', async () => {
      const canUseTool = vi.fn().mockImplementation(
        () =>
          new Promise((resolve) => {
            setTimeout(() => resolve({ behavior: 'allow' }), 15000);
          }),
      );

      const query = new Query(transport, {
        cwd: '/test',
        canUseTool,
        timeout: {
          canUseTool: 10000,
        },
      });

      await respondToInitialize(transport, query);

      const controlReq = createControlRequest('can_use_tool', 'perm-req-4');
      transport.simulateMessage(controlReq);

      await vi.waitFor(
        () => {
          const responses = transport.getAllWrittenMessages();
          const response = findControlResponse(responses, 'perm-req-4');

          expect(response).toBeDefined();
          expect(response?.response.subtype).toBe('success');
          if (response?.response.subtype === 'success') {
            expect(response.response.response).toMatchObject({
              behavior: 'deny',
            });
          }
        },
        { timeout: 15000 },
      );

      await query.close();
    });

    it('should handle permission callback errors', async () => {
      const canUseTool = vi.fn().mockRejectedValue(new Error('Callback error'));
      const query = new Query(transport, {
        cwd: '/test',
        canUseTool,
      });

      await respondToInitialize(transport, query);

      const controlReq = createControlRequest('can_use_tool', 'perm-req-5');
      transport.simulateMessage(controlReq);

      await vi.waitFor(() => {
        const responses = transport.getAllWrittenMessages();
        const response = findControlResponse(responses, 'perm-req-5');

        expect(response).toBeDefined();
        expect(response?.response.subtype).toBe('success');
        if (response?.response.subtype === 'success') {
          expect(response.response.response).toMatchObject({
            behavior: 'deny',
          });
        }
      });

      await query.close();
    });

    it.each([
      {
        label: 'allow',
        run: async () => ({ behavior: 'allow' as const, updatedInput: {} }),
        response: { behavior: 'allow', updatedInput: {} },
      },
      {
        label: 'deny',
        run: async () => ({ behavior: 'deny' as const, message: 'Denied' }),
        response: { behavior: 'deny', message: 'Denied' },
      },
      {
        label: 'throw',
        run: () => {
          throw new Error('Callback error');
        },
        response: {
          behavior: 'deny',
          message: 'Permission check failed: Callback error',
        },
      },
      {
        label: 'reject',
        run: () => Promise.reject(new Error('Callback error')),
        response: {
          behavior: 'deny',
          message: 'Permission check failed: Callback error',
        },
      },
    ])(
      // 【補足】タイムアウト未指定時は既定の 60 秒（60_000ms）の期限タイマーを仕掛け、コールバックが
      // allow / deny / 同期 throw / reject のどれで終わってもタイマーを解除する（getTimerCount() が 0）こと。
      // 偽タイマー（vi.useFakeTimers）と setTimeout のスパイで確認する。解除漏れがあると
      // 不要なタイマーが残りプロセス終了を妨げる。
      'arms and clears the default permission deadline on $label',
      async ({ run, response: expectedResponse }) => {
        const query = new Query(transport, {
          cwd: '/test',
          canUseTool: run,
        });
        await respondToInitialize(transport, query);
        vi.useFakeTimers();
        const timeoutSpy = vi.spyOn(globalThis, 'setTimeout');
        try {
          transport.simulateMessage(
            createControlRequest('can_use_tool', 'deadline-permission'),
          );
          await vi.waitFor(() => {
            const response = findControlResponse(
              transport.getAllWrittenMessages(),
              'deadline-permission',
            );
            expect(response?.response).toMatchObject({
              subtype: 'success',
              response: expectedResponse,
            });
          });
          expect(timeoutSpy).toHaveBeenCalledWith(expect.any(Function), 60_000);
          expect(vi.getTimerCount()).toBe(0);
        } finally {
          await query.close();
          vi.clearAllTimers();
          timeoutSpy.mockRestore();
          vi.useRealTimers();
        }
      },
    );

    // 【補足】許可時にツール入力を書き換える updatedInput や、拒否時に処理全体を止める interrupt フラグが CLI へそのまま伝わること。
    it('should handle PermissionResult format with updatedInput', async () => {
      const canUseTool = vi.fn().mockResolvedValue({
        behavior: 'allow',
        updatedInput: { arg: 'modified' },
      });

      const query = new Query(transport, {
        cwd: '/test',
        canUseTool,
      });

      await respondToInitialize(transport, query);

      const controlReq = createControlRequest('can_use_tool', 'perm-req-6');
      transport.simulateMessage(controlReq);

      await vi.waitFor(() => {
        const responses = transport.getAllWrittenMessages();
        const response = findControlResponse(responses, 'perm-req-6');

        expect(response).toBeDefined();
        if (response?.response.subtype === 'success') {
          expect(response.response.response).toMatchObject({
            behavior: 'allow',
            updatedInput: { arg: 'modified' },
          });
        }
      });

      await query.close();
    });

    it('should handle permission denial with interrupt flag', async () => {
      const canUseTool = vi.fn().mockResolvedValue({
        behavior: 'deny',
        message: 'Denied by user',
        interrupt: true,
      });

      const query = new Query(transport, {
        cwd: '/test',
        canUseTool,
      });

      await respondToInitialize(transport, query);

      const controlReq = createControlRequest('can_use_tool', 'perm-req-7');
      transport.simulateMessage(controlReq);

      await vi.waitFor(() => {
        const responses = transport.getAllWrittenMessages();
        const response = findControlResponse(responses, 'perm-req-7');

        expect(response).toBeDefined();
        if (response?.response.subtype === 'success') {
          expect(response.response.response).toMatchObject({
            behavior: 'deny',
            message: 'Denied by user',
            interrupt: true,
          });
        }
      });

      await query.close();
    });
  });

  // 【補足】CLI が問い合わせを取り消す control_cancel_request のテスト。取り消されると、
  // canUseTool に渡した AbortSignal が abort される（コールバック側が処理を中断できる）。
  // 未知の request_id の取り消しは無視して問題を起こさないこと。
  describe('Control Plane - Control Cancel', () => {
    it('should handle control cancel requests', async () => {
      const canUseTool = vi.fn().mockImplementation(
        (
          _toolName: string,
          _toolInput: unknown,
          { signal }: { signal: AbortSignal },
        ) =>
          new Promise((resolve, reject) => {
            signal.addEventListener('abort', () => reject(new AbortError()));
            setTimeout(() => resolve({ behavior: 'allow' }), 5000);
          }),
      );

      const query = new Query(transport, {
        cwd: '/test',
        canUseTool,
      });

      await respondToInitialize(transport, query);

      const controlReq = createControlRequest('can_use_tool', 'cancel-req-1');
      transport.simulateMessage(controlReq);

      // Wait a bit then send cancel
      // 少し待ってから取り消しを送る
      await new Promise((resolve) => setTimeout(resolve, 100));
      transport.simulateMessage(createControlCancel('cancel-req-1'));

      await vi.waitFor(() => {
        expect(canUseTool).toHaveBeenCalled();
      });

      await query.close();
    });

    it('should ignore cancel for unknown request_id', async () => {
      const query = new Query(transport, {
        cwd: '/test',
      });

      await respondToInitialize(transport, query);

      // Send cancel for non-existent request
      // 存在しないリクエストに対する取り消しを送る
      transport.simulateMessage(createControlCancel('unknown-req'));

      // Should not throw or cause issues
      // 例外や不具合が起きないこと
      await new Promise((resolve) => setTimeout(resolve, 100));

      await query.close();
    });
  });

  // 【補足】streamInput() で複数のユーザーメッセージ（AsyncGenerator）を CLI へ送る複数ターン会話のテスト。
  // 送信メッセージの origin（人間由来か）を明示されたものだけに付けること、セッション ID の維持、
  // 閉じた Query への送信エラー、送信途中の abort を確認する。
  describe('Multi-Turn Conversation', () => {
    it('serializes human origin only on the explicitly declared message', async () => {
      const query = new Query(transport, { cwd: '/test' });
      await respondToInitialize(transport, query);
      const human = createUserMessage('ultracode declared');
      human.origin = { kind: 'human' };

      async function* messages() {
        yield createUserMessage('ultracode unknown before');
        yield human;
        yield createUserMessage('ultracode unknown after');
      }

      const stream = query.streamInput(messages());
      transport.simulateMessage(createResultMessage(true));
      await stream;

      const userMessages = transport
        .getAllWrittenMessages()
        .filter(
          (message): message is SDKUserMessage =>
            typeof message === 'object' &&
            message !== null &&
            'type' in message &&
            message.type === 'user',
        );
      expect(userMessages.map((message) => message.origin)).toEqual([
        undefined,
        { kind: 'human' },
        undefined,
      ]);
      await query.close();
    });

    it('should support streamInput() for follow-up messages', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      async function* messageGenerator() {
        yield createUserMessage('Follow-up 1');
        yield createUserMessage('Follow-up 2');
      }

      const streamPromise = query.streamInput(messageGenerator());
      transport.simulateMessage(createResultMessage(true));
      await streamPromise;

      const messages = transport.getAllWrittenMessages();
      const userMessages = messages.filter(
        (msg: unknown) =>
          typeof msg === 'object' &&
          msg !== null &&
          'type' in msg &&
          msg.type === 'user',
      );
      expect(userMessages.length).toBeGreaterThanOrEqual(2);

      await query.close();
    });

    it('should maintain session context across turns', async () => {
      const query = new Query(transport, { cwd: '/test' });
      const sessionId = query.getSessionId();

      await respondToInitialize(transport, query);

      async function* messageGenerator() {
        yield createUserMessage('Turn 1', sessionId);
        yield createUserMessage('Turn 2', sessionId);
      }

      const streamPromise = query.streamInput(messageGenerator());
      transport.simulateMessage(createResultMessage(true));
      await streamPromise;

      const messages = transport.getAllWrittenMessages();
      const userMessages = messages.filter(
        (msg: unknown) =>
          typeof msg === 'object' &&
          msg !== null &&
          'type' in msg &&
          msg.type === 'user',
      ) as SDKUserMessage[];

      userMessages.forEach((msg) => {
        expect(msg.session_id).toBe(sessionId);
      });

      await query.close();
    });

    it('should throw if streamInput() called on closed query', async () => {
      const query = new Query(transport, { cwd: '/test' });
      await respondToInitialize(transport, query);
      await query.close();

      async function* messageGenerator() {
        yield createUserMessage('Test');
      }

      await expect(query.streamInput(messageGenerator())).rejects.toThrow(
        'Query is closed',
      );
    });

    it('should handle abort during streamInput', async () => {
      const abortController = new AbortController();
      const query = new Query(transport, {
        cwd: '/test',
        abortController,
      });

      await respondToInitialize(transport, query);

      async function* messageGenerator() {
        yield createUserMessage('Message 1');
        abortController.abort();
        yield createUserMessage('Message 2'); // Should not be sent （abort 後なので送信されないはず）
      }

      const streamPromise = query.streamInput(messageGenerator());
      transport.simulateMessage(createResultMessage(true));
      await streamPromise;

      await query.close();
    });
  });

  // 【補足】close() と中断のテスト。重要な観点:
  // 1. close 時、応答待ちの control_request（例: continueLastTurn）を 'Query is closed' 等で失敗させ、
  //    待ち続ける Promise を残さない。トランスポートの close が失敗してもこの後始末は行う。
  // 2. CLI プロセスが異常終了していた場合（transport.exitError）、その終了エラーを保留中リクエストに渡す
  //    （SDK 内 MCP サーバーへの tools/call 中継も同様にエラー応答する）。
  // 3. 保留中リクエストを拒否した後も、トランスポートの破棄完了まで close() は待つ。
  // 4. close は冪等。AbortController の abort（事前 abort 含む）でも Query が閉じる。
  describe('Lifecycle Management', () => {
    it.each(['throw', 'reject'])(
      'cleans pending requests when transport close fails by %s',
      async (failure) => {
        const query = new Query(transport, { cwd: '/test' });
        await respondToInitialize(transport, query);
        const pending = query.continueLastTurn().catch((error: Error) => error);
        await vi.waitFor(() => {
          expect(
            findControlRequest(
              transport.getAllWrittenMessages(),
              ControlRequestType.CONTINUE_LAST_TURN,
            ),
          ).toBeDefined();
        });
        const closeError = new Error('transport teardown failed');
        vi.spyOn(transport, 'close').mockImplementationOnce(() => {
          if (failure === 'throw') throw closeError;
          return Promise.reject(closeError);
        });

        await expect(query.close()).rejects.toBe(closeError);
        expect(await pending).toEqual(new Error('Query is closed'));
      },
    );

    it('passes the close-time exit snapshot to pending control requests', async () => {
      const query = new Query(transport, { cwd: '/test' });
      await respondToInitialize(transport, query);
      const pending = query.continueLastTurn().catch((error: Error) => error);
      await vi.waitFor(() => {
        expect(
          findControlRequest(
            transport.getAllWrittenMessages(),
            ControlRequestType.CONTINUE_LAST_TURN,
          ),
        ).toBeDefined();
      });

      const exitError = new Error('CLI process exited with code 1');
      const originalClose = transport.close.bind(transport);
      vi.spyOn(transport, 'close').mockImplementation(async () => {
        transport.exitError = exitError;
        await originalClose();
      });

      await query.close();
      expect(await pending).toBe(exitError);
    });

    it('passes the close-time exit snapshot to pending SDK MCP requests', async () => {
      let releaseTool = () => {};
      const toolRelease = new Promise<void>((resolve) => {
        releaseTool = resolve;
      });
      let toolStarted = false;
      const server = createSdkMcpServer({
        name: 'held-server',
        tools: [
          tool('held', 'Wait for shutdown', {}, async () => {
            toolStarted = true;
            await toolRelease;
            return { content: [] };
          }),
        ],
      });
      const query = new Query(transport, {
        cwd: '/test',
        mcpServers: { 'held-server': server },
      });
      try {
        await respondToInitialize(transport, query);
        transport.simulateMessage({
          type: 'control_request',
          request_id: 'pending-mcp',
          request: {
            subtype: 'mcp_message',
            server_name: 'held-server',
            message: {
              jsonrpc: '2.0',
              id: 1,
              method: 'tools/call',
              params: { name: 'held', arguments: {} },
            },
          },
        });
        await vi.waitFor(() => expect(toolStarted).toBe(true));

        const exitError = new Error('CLI process exited with code 1');
        const originalClose = transport.close.bind(transport);
        vi.spyOn(transport, 'close').mockImplementation(async () => {
          transport.exitError = exitError;
          await originalClose();
        });
        await query.close();
        await vi.waitFor(() => {
          expect(
            findControlResponse(
              transport.getAllWrittenMessages(),
              'pending-mcp',
            )?.response,
          ).toEqual({
            subtype: 'error',
            request_id: 'pending-mcp',
            error: exitError.message,
          });
        });
      } finally {
        releaseTool();
        await query.close();
      }
    });

    it('still awaits transport teardown after rejecting pending requests', async () => {
      const query = new Query(transport, { cwd: '/test' });
      await respondToInitialize(transport, query);
      let releaseClose = () => {};
      const closeRelease = new Promise<void>((resolve) => {
        releaseClose = resolve;
      });
      const originalClose = transport.close.bind(transport);
      vi.spyOn(transport, 'close').mockImplementation(async () => {
        await closeRelease;
        await originalClose();
      });
      let settled = false;
      const closing = query.close().then(() => {
        settled = true;
      });
      await Promise.resolve();
      expect(settled).toBe(false);
      expect(transport.closed).toBe(false);
      releaseClose();
      await closing;
      expect(transport.closed).toBe(true);
    });

    it('should close transport on close()', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);
      await query.close();

      expect(transport.closed).toBe(true);
    });

    it('should mark query as closed', async () => {
      const query = new Query(transport, { cwd: '/test' });
      await respondToInitialize(transport, query);
      expect(query.isClosed()).toBe(false);

      await query.close();
      expect(query.isClosed()).toBe(true);
    });

    it('should complete output stream on close()', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const iterationPromise = (async () => {
        const messages: SDKMessage[] = [];
        for await (const msg of query) {
          messages.push(msg);
        }
        return messages;
      })();

      await query.close();
      transport.simulateClose();

      const messages = await iterationPromise;
      expect(Array.isArray(messages)).toBe(true);
    });

    it('should be idempotent when closing multiple times', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      await query.close();
      await query.close();
      await query.close();

      expect(query.isClosed()).toBe(true);
    });

    it('should handle abort signal cancellation', async () => {
      const abortController = new AbortController();
      const query = new Query(transport, {
        cwd: '/test',
        abortController,
      });

      await respondToInitialize(transport, query);

      abortController.abort();

      await vi.waitFor(() => {
        expect(query.isClosed()).toBe(true);
      });
    });

    it('should handle pre-aborted signal', async () => {
      const abortController = new AbortController();
      abortController.abort();

      const query = new Query(transport, {
        cwd: '/test',
        abortController,
      });

      await vi.waitFor(() => {
        expect(query.isClosed()).toBe(true);
      });
    });
  });

  // 【補足】Query 自体が AsyncIterable なので `for await (const msg of query)` で読めること、終了・エラー伝搬を確認する。
  describe('Async Iteration', () => {
    it('should support for await loop', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const messages: SDKMessage[] = [];
      const iterationPromise = (async () => {
        for await (const msg of query) {
          messages.push(msg);
          if (messages.length >= 2) break;
        }
      })();

      transport.simulateMessage(createUserMessage('First'));
      transport.simulateMessage(createAssistantMessage('Second'));

      await iterationPromise;

      expect(messages).toHaveLength(2);
      expect((messages[0] as SDKUserMessage).message.content).toBe('First');

      await query.close();
    });

    it('should complete iteration when query closes', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const messages: SDKMessage[] = [];
      const iterationPromise = (async () => {
        for await (const msg of query) {
          messages.push(msg);
        }
      })();

      transport.simulateMessage(createUserMessage('Test'));

      // Give time for message to be processed
      // メッセージが処理されるまで少し待つ
      await new Promise((resolve) => setTimeout(resolve, 10));

      await query.close();
      transport.simulateClose();

      await iterationPromise;
      expect(messages.length).toBeGreaterThanOrEqual(1);
    });

    it('should propagate transport errors', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const iterationPromise = (async () => {
        for await (const msg of query) {
          void msg;
        }
      })();

      transport.simulateError(new Error('Transport error'));

      await expect(iterationPromise).rejects.toThrow('Transport error');

      await query.close();
    });
  });

  // 【補足】利用者向け API（interrupt / setPermissionMode / setModel / supportedCommands / mcpServerStatus /
  // getContextUsage / setEffort / getAvailableModels / getUsageInfo）のテスト。どれも
  //   1. 対応する control_request を CLI へ送る
  //   2. テスト側が CLI 役として control_response を返す
  //   3. API の Promise がその応答内容で解決する
  // という同じ流れ。閉じた Query で呼ぶと 'Query is closed' で失敗することも確認する。
  describe('Public API Methods', () => {
    it('should provide interrupt() method', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const interruptPromise = query.interrupt();

      await vi.waitFor(() => {
        const messages = transport.getAllWrittenMessages();
        const interruptMsg = findControlRequest(
          messages,
          ControlRequestType.INTERRUPT,
        );
        expect(interruptMsg).toBeDefined();
      });

      // Respond to interrupt
      // interrupt に応答する
      const messages = transport.getAllWrittenMessages();
      const interruptMsg = findControlRequest(
        messages,
        ControlRequestType.INTERRUPT,
      )!;
      transport.simulateMessage(
        createControlResponse(interruptMsg.request_id, true, {}),
      );

      await interruptPromise;
      await query.close();
    });

    it('should provide setPermissionMode() method', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const setModePromise = query.setPermissionMode('yolo');

      await vi.waitFor(() => {
        const messages = transport.getAllWrittenMessages();
        const setModeMsg = findControlRequest(
          messages,
          ControlRequestType.SET_PERMISSION_MODE,
        );
        expect(setModeMsg).toBeDefined();
      });

      // Respond to set permission mode
      // 権限モード設定に応答する
      const messages = transport.getAllWrittenMessages();
      const setModeMsg = findControlRequest(
        messages,
        ControlRequestType.SET_PERMISSION_MODE,
      )!;
      transport.simulateMessage(
        createControlResponse(setModeMsg.request_id, true, {}),
      );

      await setModePromise;
      await query.close();
    });

    it('should provide setModel() method', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const setModelPromise = query.setModel('new-model');

      await vi.waitFor(() => {
        const messages = transport.getAllWrittenMessages();
        const setModelMsg = findControlRequest(
          messages,
          ControlRequestType.SET_MODEL,
        );
        expect(setModelMsg).toBeDefined();
      });

      // Respond to set model
      // モデル設定に応答する
      const messages = transport.getAllWrittenMessages();
      const setModelMsg = findControlRequest(
        messages,
        ControlRequestType.SET_MODEL,
      )!;
      transport.simulateMessage(
        createControlResponse(setModelMsg.request_id, true, {}),
      );

      await setModelPromise;
      await query.close();
    });

    it('should provide supportedCommands() method', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const commandsPromise = query.supportedCommands();

      await vi.waitFor(() => {
        const messages = transport.getAllWrittenMessages();
        const commandsMsg = findControlRequest(
          messages,
          ControlRequestType.SUPPORTED_COMMANDS,
        );
        expect(commandsMsg).toBeDefined();
      });

      // Respond with commands
      // コマンド一覧で応答する
      const messages = transport.getAllWrittenMessages();
      const commandsMsg = findControlRequest(
        messages,
        ControlRequestType.SUPPORTED_COMMANDS,
      )!;
      transport.simulateMessage(
        createControlResponse(commandsMsg.request_id, true, {
          commands: ['interrupt', 'set_model'],
        }),
      );

      const result = await commandsPromise;
      expect(result).toMatchObject({ commands: ['interrupt', 'set_model'] });

      await query.close();
    });

    it('should provide mcpServerStatus() method', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const statusPromise = query.mcpServerStatus();

      await vi.waitFor(() => {
        const messages = transport.getAllWrittenMessages();
        const statusMsg = findControlRequest(
          messages,
          ControlRequestType.MCP_SERVER_STATUS,
        );
        expect(statusMsg).toBeDefined();
      });

      // Respond with status
      // ステータスで応答する
      const messages = transport.getAllWrittenMessages();
      const statusMsg = findControlRequest(
        messages,
        ControlRequestType.MCP_SERVER_STATUS,
      )!;
      transport.simulateMessage(
        createControlResponse(statusMsg.request_id, true, {
          servers: [{ name: 'test', status: 'connected' }],
        }),
      );

      const result = await statusPromise;
      expect(result).toMatchObject({
        servers: [{ name: 'test', status: 'connected' }],
      });

      await query.close();
    });

    it('should provide getContextUsage() method', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const usagePromise = query.getContextUsage(true);

      await vi.waitFor(() => {
        const messages = transport.getAllWrittenMessages();
        const usageMsg = findControlRequest(
          messages,
          ControlRequestType.GET_CONTEXT_USAGE,
        );
        expect(usageMsg).toBeDefined();
      });

      // Respond with context usage data
      // コンテキスト使用量のデータで応答する
      // 【補足】コンテキストウィンドウ（モデルが一度に扱えるトークン数）の内訳: システムプロンプト、
      // ツール定義、メモリファイル、会話履歴、空き容量、自動圧縮用の予備（autocompactBuffer）など。
      const messages = transport.getAllWrittenMessages();
      const usageMsg = findControlRequest(
        messages,
        ControlRequestType.GET_CONTEXT_USAGE,
      )!;

      expect((usageMsg.request as Record<string, unknown>).show_details).toBe(
        true,
      );

      transport.simulateMessage(
        createControlResponse(usageMsg.request_id, true, {
          subtype: 'get_context_usage',
          modelName: 'test-model',
          totalTokens: 50000,
          contextWindowSize: 200000,
          breakdown: {
            systemPrompt: 5000,
            builtinTools: 10000,
            mcpTools: 0,
            memoryFiles: 2000,
            skills: 3000,
            messages: 25000,
            freeSpace: 145000,
            autocompactBuffer: 10000,
          },
          builtinTools: [{ name: 'Read', tokens: 500 }],
          mcpTools: [],
          memoryFiles: [],
          skills: [],
          showDetails: true,
        }),
      );

      const result = await usagePromise;
      expect(result).toMatchObject({
        modelName: 'test-model',
        totalTokens: 50000,
        contextWindowSize: 200000,
        showDetails: true,
      });

      await query.close();
    });

    it('should provide setEffort() method', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const setEffortPromise = query.setEffort('high');

      await vi.waitFor(() => {
        const messages = transport.getAllWrittenMessages();
        const setEffortMsg = findControlRequest(
          messages,
          ControlRequestType.SET_EFFORT,
        );
        expect(setEffortMsg).toBeDefined();
      });

      const messages = transport.getAllWrittenMessages();
      const setEffortMsg = findControlRequest(
        messages,
        ControlRequestType.SET_EFFORT,
      )!;

      expect((setEffortMsg.request as Record<string, unknown>).effort).toBe(
        'high',
      );

      transport.simulateMessage(
        createControlResponse(setEffortMsg.request_id, true, {
          subtype: 'set_effort',
          effort: 'high',
          applied: true,
        }),
      );

      const result = await setEffortPromise;
      expect(result).toBe(true);

      await query.close();
    });

    it('should expose the setEffort override status', async () => {
      const query = new Query(transport, { cwd: '/test' });
      await respondToInitialize(transport, query);

      const statusPromise = query.setEffortStatus('max');
      await vi.waitFor(() => {
        expect(
          findControlRequest(
            transport.getAllWrittenMessages(),
            ControlRequestType.SET_EFFORT,
          ),
        ).toBeDefined();
      });
      const request = findControlRequest(
        transport.getAllWrittenMessages(),
        ControlRequestType.SET_EFFORT,
      )!;
      transport.simulateMessage(
        createControlResponse(request.request_id, true, {
          subtype: 'set_effort',
          effort: 'max',
          applied: false,
          override: {
            source: 'extra_body',
            field: 'thinking_budget',
          },
        }),
      );

      await expect(statusPromise).resolves.toEqual({
        applied: false,
        override: {
          source: 'extra_body',
          field: 'thinking_budget',
        },
      });
      await query.close();
    });

    it('should provide getAvailableModels() method', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const modelsPromise = query.getAvailableModels();

      await vi.waitFor(() => {
        const messages = transport.getAllWrittenMessages();
        const modelsMsg = findControlRequest(
          messages,
          ControlRequestType.GET_AVAILABLE_MODELS,
        );
        expect(modelsMsg).toBeDefined();
      });

      const messages = transport.getAllWrittenMessages();
      const modelsMsg = findControlRequest(
        messages,
        ControlRequestType.GET_AVAILABLE_MODELS,
      )!;

      transport.simulateMessage(
        createControlResponse(modelsMsg.request_id, true, {
          subtype: 'get_available_models',
          models: [{ id: 'qwen-max', label: 'Qwen Max' }],
        }),
      );

      const result = await modelsPromise;
      expect(result).toMatchObject({
        subtype: 'get_available_models',
        models: [{ id: 'qwen-max', label: 'Qwen Max' }],
      });

      await query.close();
    });

    it('should provide getUsageInfo() method', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const usagePromise = query.getUsageInfo('week');

      await vi.waitFor(() => {
        const messages = transport.getAllWrittenMessages();
        const usageMsg = findControlRequest(
          messages,
          ControlRequestType.GET_USAGE_INFO,
        );
        expect(usageMsg).toBeDefined();
      });

      const messages = transport.getAllWrittenMessages();
      const usageMsg = findControlRequest(
        messages,
        ControlRequestType.GET_USAGE_INFO,
      )!;

      expect((usageMsg.request as Record<string, unknown>).range).toBe('week');

      transport.simulateMessage(
        createControlResponse(usageMsg.request_id, true, {
          range: 'week',
          summary: { totalTokens: 50000 },
        }),
      );

      const result = await usagePromise;
      expect(result).toMatchObject({
        range: 'week',
        summary: { totalTokens: 50000 },
      });

      await query.close();
    });

    it('should throw if methods called on closed query', async () => {
      const query = new Query(transport, { cwd: '/test' });
      await respondToInitialize(transport, query);
      await query.close();

      await expect(query.interrupt()).rejects.toThrow('Query is closed');
      await expect(query.setPermissionMode('yolo')).rejects.toThrow(
        'Query is closed',
      );
      await expect(query.setModel('model')).rejects.toThrow('Query is closed');
      await expect(query.supportedCommands()).rejects.toThrow(
        'Query is closed',
      );
      await expect(query.mcpServerStatus()).rejects.toThrow('Query is closed');
      await expect(query.getContextUsage()).rejects.toThrow('Query is closed');
      await expect(query.setEffort('high')).rejects.toThrow('Query is closed');
      await expect(query.getAvailableModels()).rejects.toThrow(
        'Query is closed',
      );
      await expect(query.getUsageInfo()).rejects.toThrow('Query is closed');
    });

    it('should send effort in initialize payload when provided in options', async () => {
      const query = new Query(transport, { cwd: '/test', effort: 'high' });

      await respondToInitialize(transport, query);

      const messages = transport.getAllWrittenMessages();
      const initMsg = findControlRequest(
        messages,
        ControlRequestType.INITIALIZE,
      );
      expect(initMsg).toBeDefined();
      expect((initMsg!.request as Record<string, unknown>).effort).toBe('high');

      await query.close();
    });
  });

  // 【補足】エラー処理: トランスポートのエラーが next() に伝わる、control_request が時間内に応答されなければ
  // タイムアウトエラー、error 応答の error がオブジェクト形式でもメッセージを取り出す、
  // is_error な result メッセージはエラーにせず通常メッセージとして流す。
  describe('Error Handling', () => {
    it('should propagate transport errors to stream', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const error = new Error('Transport failure');
      transport.simulateError(error);

      await expect(query.next()).rejects.toThrow('Transport failure');

      await query.close();
    });

    it('should handle control request timeout', async () => {
      const query = new Query(transport, {
        cwd: '/test',
        timeout: {
          controlRequest: 10000,
        },
      });

      await respondToInitialize(transport, query);

      // Call interrupt but don't respond - should timeout
      // interrupt を呼ぶが応答しない → タイムアウトになるはず
      const interruptPromise = query.interrupt();

      await expect(interruptPromise).rejects.toThrow(/timeout/i);

      await query.close();
    }, 15000);

    it('should handle malformed control responses', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const interruptPromise = query.interrupt();

      await vi.waitFor(() => {
        const messages = transport.getAllWrittenMessages();
        const interruptMsg = findControlRequest(
          messages,
          ControlRequestType.INTERRUPT,
        );
        expect(interruptMsg).toBeDefined();
      });

      // Send malformed response
      // 形式の崩れた応答を送る
      const messages = transport.getAllWrittenMessages();
      const interruptMsg = findControlRequest(
        messages,
        ControlRequestType.INTERRUPT,
      )!;

      transport.simulateMessage({
        type: 'control_response',
        response: {
          subtype: 'error',
          request_id: interruptMsg.request_id,
          error: { message: 'Malformed error' },
        },
      });

      await expect(interruptPromise).rejects.toThrow('Malformed error');

      await query.close();
    });

    it('should handle CLI sending error result message', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const errorResult = createResultMessage(false);
      transport.simulateMessage(errorResult);

      const result = await query.next();
      expect(result.done).toBe(false);
      expect((result.value as SDKResultMessage).is_error).toBe(true);

      await query.close();
    });
  });

  // 【補足】Query コンストラクタの第 3 引数 singleTurn のテスト。単発モードでは result（1 ターン完了）を
  // 受け取ったら CLI への入力（stdin）を自動で閉じて（endInput）、CLI が終了できるようにする。
  // 複数ターンモードでは次の入力が来るので閉じない。
  describe('Single-Turn Mode', () => {
    it('should auto-close input after result in single-turn mode', async () => {
      const query = new Query(
        transport,
        { cwd: '/test' },
        true, // singleTurn = true （単発モード）
      );

      await respondToInitialize(transport, query);

      const resultMsg = createResultMessage(true);
      transport.simulateMessage(resultMsg);

      await query.next();

      expect(transport.endInputCalled).toBe(true);

      await query.close();
    });

    it('should not auto-close input in multi-turn mode', async () => {
      const query = new Query(
        transport,
        { cwd: '/test' },
        false, // singleTurn = false （複数ターンモード）
      );

      await respondToInitialize(transport, query);

      const resultMsg = createResultMessage(true);
      transport.simulateMessage(resultMsg);

      await query.next();

      expect(transport.endInputCalled).toBe(false);

      await query.close();
    });
  });

  // 【補足】セッション ID・closed 状態の保持と、endInput()（CLI への入力終了の明示）のテスト。
  describe('State Management', () => {
    it('should track session ID', async () => {
      const query = new Query(transport, { cwd: '/test' });
      const sessionId = query.getSessionId();

      expect(sessionId).toBeTruthy();
      expect(typeof sessionId).toBe('string');
      expect(sessionId.length).toBeGreaterThan(0);

      await respondToInitialize(transport, query);
      await query.close();
    });

    it('should track closed state', async () => {
      const query = new Query(transport, { cwd: '/test' });

      expect(query.isClosed()).toBe(false);
      await respondToInitialize(transport, query);
      await query.close();
      expect(query.isClosed()).toBe(true);
    });

    it('should provide endInput() method', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      query.endInput();
      expect(transport.endInputCalled).toBe(true);

      await query.close();
    });

    it('should throw if endInput() called on closed query', async () => {
      const query = new Query(transport, { cwd: '/test' });
      await respondToInitialize(transport, query);
      await query.close();

      expect(() => query.endInput()).toThrow('Query is closed');
    });
  });

  // 【補足】境界ケース: 空のストリーム、大量メッセージの取りこぼし無し、イテレーション中の close。
  describe('Edge Cases', () => {
    it('should handle empty message stream', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      transport.simulateClose();

      const result = await query.next();
      expect(result.done).toBe(true);

      await query.close();
    });

    it('should handle rapid message flow', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      // Simulate rapid messages
      // 短時間に大量のメッセージが届く状況を再現する
      for (let i = 0; i < 100; i++) {
        transport.simulateMessage(createUserMessage(`Message ${i}`));
      }

      const messages: SDKMessage[] = [];
      for (let i = 0; i < 100; i++) {
        const result = await query.next();
        if (!result.done) {
          messages.push(result.value);
        }
      }

      expect(messages.length).toBe(100);

      await query.close();
    });

    it('should handle close during message iteration', async () => {
      const query = new Query(transport, { cwd: '/test' });

      await respondToInitialize(transport, query);

      const iterationPromise = (async () => {
        const messages: SDKMessage[] = [];
        for await (const msg of query) {
          messages.push(msg);
          if (messages.length === 2) {
            await query.close();
          }
        }
        return messages;
      })();

      transport.simulateMessage(createUserMessage('First'));
      transport.simulateMessage(createUserMessage('Second'));
      transport.simulateMessage(createUserMessage('Third'));
      transport.simulateClose();

      const messages = await iterationPromise;
      expect(messages.length).toBeGreaterThanOrEqual(2);
    });
  });
});
