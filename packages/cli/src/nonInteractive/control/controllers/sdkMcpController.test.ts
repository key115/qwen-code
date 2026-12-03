/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./sdkMcpController.ts のユニットテスト。
// SDK MCP サーバー（SDK を使うホストアプリ側で動く MCP サーバー）へ CLI から送る MCP リクエストが、
// 「それを発行したターン（1 回のユーザー入力〜応答の単位）」の中断シグナルに結び付けられることを検証する。
// ターンが中断されたら、そのターンで発行した MCP リクエストだけが中断され、次のターンやセッション全体は
// 巻き込まれないこと、セッションが中断されたら進行中のリクエストも中断されることが確認ポイント。
import { describe, expect, it, vi } from 'vitest';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { createMinimalSettings } from '../../../config/settings.js';
import type { StreamJsonOutputAdapter } from '../../io/StreamJsonOutputAdapter.js';
import type { IControlContext } from '../ControlContext.js';
import type { IPendingRequestRegistry } from './baseController.js';
import { SdkMcpController } from './sdkMcpController.js';

// 【補足】保留中リクエストの登録簿（ControlDispatcher が実装）をすべて空のモック関数で置き換える。
// このテストでは登録の中身は検証しないので、呼ばれても何もしないダミーで十分。
function createRegistry(): IPendingRequestRegistry {
  return {
    registerIncomingRequest: vi.fn(),
    deregisterIncomingRequest: vi.fn(),
    registerOutgoingRequest: vi.fn(),
    deregisterOutgoingRequest: vi.fn(),
  };
}

describe('SdkMcpController', () => {
  // 【補足】手順:
  //   1. session / firstTurn / secondTurn の 3 つの AbortController を用意し、getActiveTurnAbortSignal は
  //      変数 activeTurnSignal（最初は firstTurn）を返すようにする
  //   2. sendControlRequest をスパイし、渡された signal を記録して、abort されたら reject する Promise を返す
  //      （SDK への実通信はせず、中断の伝搬だけを観察する）
  //   3. 1 件目のリクエスト送信後、アクティブなターンを secondTurn に切り替えてから firstTurn を中断
  //      → 1 件目は 'Request aborted' で失敗し、セッションと secondTurn は中断されない
  //      （送信時点のターンに結び付いており、「現在の」ターンを後から参照していないことの確認）
  //   4. 2 件目送信後にセッション自体を中断 → 2 件目も中断され、secondTurn は影響を受けない
  // request.then(成功, 失敗) で結果を { status } オブジェクトに変換しているのは、未処理の Promise 拒否
  // （unhandled rejection）警告を避けつつ、後で結果を検証するため。
  it('binds an SDK MCP request to the turn that created it', async () => {
    const session = new AbortController();
    const firstTurn = new AbortController();
    const secondTurn = new AbortController();
    let activeTurnSignal = firstTurn.signal;
    const context: IControlContext = {
      config: {
        getDebugMode: vi.fn().mockReturnValue(false),
      } as unknown as IControlContext['config'],
      streamJson: { send: vi.fn() } as unknown as StreamJsonOutputAdapter,
      sessionId: 'test-session-id',
      abortSignal: session.signal,
      getActiveTurnAbortSignal: () => activeTurnSignal,
      debugMode: false,
      settings: createMinimalSettings(),
      permissionMode: 'default',
      sdkMcpServers: new Set<string>(),
      mcpClients: new Map(),
      inputClosed: false,
    };
    const controller = new SdkMcpController(
      context,
      createRegistry(),
      'SdkMcpController',
    );
    let requestSignal: AbortSignal | undefined;
    vi.spyOn(controller, 'sendControlRequest').mockImplementation(
      (_payload, _timeout, signal) => {
        requestSignal = signal;
        return new Promise((_, reject) => {
          signal?.addEventListener(
            'abort',
            () => reject(new Error('Request aborted')),
            { once: true },
          );
        });
      },
    );
    const sendMcpMessage = controller.createSendSdkMcpMessage();
    const request = sendMcpMessage('sdk-server', {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    } as JSONRPCMessage);
    const result = request.then(
      () => ({ status: 'fulfilled' as const }),
      (error: unknown) => ({ status: 'rejected' as const, error }),
    );

    await vi.waitFor(() => {
      expect(requestSignal).toBeDefined();
    });
    activeTurnSignal = secondTurn.signal;
    firstTurn.abort();

    await expect(result).resolves.toMatchObject({
      status: 'rejected',
      error: expect.objectContaining({ message: 'Request aborted' }),
    });
    expect(requestSignal?.aborted).toBe(true);
    expect(session.signal.aborted).toBe(false);
    expect(secondTurn.signal.aborted).toBe(false);

    requestSignal = undefined;
    const sessionRequest = sendMcpMessage('sdk-server', {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
    } as JSONRPCMessage);
    const sessionResult = sessionRequest.then(
      () => ({ status: 'fulfilled' as const }),
      (error: unknown) => ({ status: 'rejected' as const, error }),
    );
    await vi.waitFor(() => {
      expect(requestSignal).toBeDefined();
    });
    const sessionOwnedSignal = requestSignal as AbortSignal | undefined;
    session.abort();

    await expect(sessionResult).resolves.toMatchObject({
      status: 'rejected',
      error: expect.objectContaining({ message: 'Request aborted' }),
    });
    expect(sessionOwnedSignal?.aborted).toBe(true);
    expect(secondTurn.signal.aborted).toBe(false);
  });
});
