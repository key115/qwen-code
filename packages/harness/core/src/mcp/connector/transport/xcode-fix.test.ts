/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: ./xcode-fix.ts の XcodeMcpBridgeFixTransport を検証する。
// Xcode 同梱の MCP ブリッジ（mcpbridge）は、出力スキーマ付きツールの結果に
// `structuredContent` を含めない仕様違反をする。このラッパーが content のテキスト（JSON）を
// パースして structuredContent を補うこと、正常な応答や JSON でない応答は変えないことを確認する。
import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'node:events';
import { XcodeMcpBridgeFixTransport } from './xcode-fix.js';
import type { Transport  } from '@modelcontextprotocol/client';
import type { JSONRPCMessage } from '@modelcontextprotocol/client';

// Mock Transport that simulates the mcpbridge behavior
// mcpbridge の振る舞いを模したモックのトランスポート
// 【補足】emitMessage() で「内側のトランスポートがメッセージを受信した」状況を作り、
// ラッパーが onmessage を差し替えて横取りしているかを確かめる。
class MockBadMcpBridgeTransport extends EventEmitter implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;

  async start() {}
  async close() {}
  async send(_message: JSONRPCMessage) {}

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  emitMessage(msg: any) {
    this.onmessage?.(msg);
  }
}

describe('Xcode MCP Bridge Fix', () => {
  it('intercepts and fixes the non-compliant mcpbridge response', async () => {
    const mockTransport = new MockBadMcpBridgeTransport();
    const fixTransport = new XcodeMcpBridgeFixTransport(mockTransport);

    // We need to capture what the fixTransport emits to its listeners
    // fixTransport がリスナーに渡すメッセージを捕まえておく必要がある
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const messages: any[] = [];
    fixTransport.onmessage = (msg) => {
      messages.push(msg);
    };

    await fixTransport.start();

    // SCENARIO 1: Bad response from Xcode
    // It has `content` stringified JSON, but misses `structuredContent`
    // シナリオ 1: Xcode からの不正な応答
    // `content` に JSON 文字列はあるが、`structuredContent` が欠けている
    const badPayload = {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              windows: [{ title: 'HelloWorld', path: '/path/to/project' }],
            }),
          },
        ],
        // Missing: structuredContent
        // structuredContent が欠けている
      },
    };

    mockTransport.emitMessage(badPayload);

    // Verify the message received by the client (listener of fixTransport)
    // クライアント（fixTransport のリスナー）が受け取ったメッセージを確認する
    // 【補足】content[0].text の JSON がパースされ、structuredContent.windows として読めること。
    const fixedMsg = messages.find((m) => m.id === 1);
    expect(fixedMsg).toBeDefined();
    expect(fixedMsg.result.structuredContent).toBeDefined();
    expect(fixedMsg.result.structuredContent.windows[0].title).toBe(
      'HelloWorld',
    );

    // SCENARIO 2: Good response (should be untouched)
    // シナリオ 2: 正しい応答（手を加えてはいけない）
    // 【補足】既に structuredContent があるなら上書きしない。
    const goodPayload = {
      jsonrpc: '2.0',
      id: 2,
      result: {
        content: [{ type: 'text', text: 'normal text' }],
        structuredContent: { some: 'data' },
      },
    };
    mockTransport.emitMessage(goodPayload);

    const goodMsg = messages.find((m) => m.id === 2);
    expect(goodMsg).toBeDefined();
    expect(goodMsg.result.structuredContent).toEqual({ some: 'data' });
  });

  // 【補足】テキストが JSON でなければ補正せず、パースエラーでメッセージを落とさずにそのまま届けること。
  it('ignores responses that cannot be parsed as JSON', async () => {
    const mockTransport = new MockBadMcpBridgeTransport();
    const fixTransport = new XcodeMcpBridgeFixTransport(mockTransport);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const messages: any[] = [];
    fixTransport.onmessage = (msg) => {
      messages.push(msg);
    };

    await fixTransport.start();

    const nonJsonPayload = {
      jsonrpc: '2.0',
      id: 3,
      result: {
        content: [
          {
            type: 'text',
            text: "Just some plain text that isn't JSON",
          },
        ],
      },
    };

    mockTransport.emitMessage(nonJsonPayload);

    const msg = messages.find((m) => m.id === 3);
    expect(msg).toBeDefined();
    expect(msg.result.structuredContent).toBeUndefined();
    expect(msg.result.content[0].text).toBe(
      "Just some plain text that isn't JSON",
    );
  });
});
