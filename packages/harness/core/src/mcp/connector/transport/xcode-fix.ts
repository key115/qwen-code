/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Xcode に同梱される MCP ブリッジ（mcpbridge）の仕様違反レスポンスを
// 補正するラッパートランスポート。../xcodeConnector.ts が stdio トランスポートをこのクラスで包んで返す。
// デコレーターパターン（Java の FilterInputStream のように内側のオブジェクトへ処理を委譲しつつ一部を加工）。
import type { Transport  } from '@modelcontextprotocol/client';
import type { JSONRPCMessage, JSONRPCResponse } from '@modelcontextprotocol/client';
import { EventEmitter } from 'node:events';

/**
 * A wrapper transport that intercepts messages from Xcode's mcpbridge and fixes
 * non-compliant responses.
 *
 * Issue: Xcode 26.3's mcpbridge returns tool results in `content` but misses
 * `structuredContent` when the tool has an output schema.
 *
 * Fix: Parse the text content as JSON and populate `structuredContent`.
 *
 * 日本語
 * Xcode の mcpbridge から届くメッセージを横取りし、仕様に準拠していないレスポンスを補正する
 * ラッパートランスポート。
 *
 * 問題: Xcode 26.3 の mcpbridge は、ツールに出力スキーマ（output schema）があるのに
 * ツール結果を `content` にだけ入れ、`structuredContent` を欠落させる。
 *
 * 対処: テキストの content を JSON としてパースし、`structuredContent` に設定する。
 * 【補足】MCP SDK のクライアントは出力スキーマ付きツールの結果に structuredContent が無いと
 * エラーにするため、この補正が無いと Xcode のツールが使えなくなる【推測】。
 */
export class XcodeMcpBridgeFixTransport
  extends EventEmitter
  implements Transport
{
  constructor(private readonly transport: Transport) {
    super();

    // Forward messages from the underlying transport
    // 日本語: 内側のトランスポートからのメッセージ・クローズ・エラーを、このラッパーへ転送する。
    this.transport.onmessage = (message) => {
      this.handleMessage(message);
    };

    this.transport.onclose = () => {
      this.onclose?.();
    };

    this.transport.onerror = (error) => {
      this.onerror?.(error);
    };
  }

  // Transport interface implementation
  // 日本語: Transport インターフェースの実装（利用側の MCP クライアントが代入するコールバック）。
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;

  async start(): Promise<void> {
    await this.transport.start();
  }

  async close(): Promise<void> {
    await this.transport.close();
  }

  async send(message: JSONRPCMessage): Promise<void> {
    await this.transport.send(message);
  }

  private handleMessage(message: JSONRPCMessage) {
    if (this.isJsonResponse(message)) {
      this.fixStructuredContent(message);
    }
    this.onmessage?.(message);
  }

  // 【補足】'result' か 'error' を持つメッセージをレスポンスとみなす型ガード。
  private isJsonResponse(message: JSONRPCMessage): message is JSONRPCResponse {
    return 'result' in message || 'error' in message;
  }

  private fixStructuredContent(response: JSONRPCResponse) {
    if (!('result' in response)) return;

    // We can cast because we verified 'result' is in response,
    // but TS might still be picky if the type is a strict union.
    // Let's treat it safely.
    //
    // 日本語
    // 'result' があることは確認済みなのでキャストできるが、型が厳密なユニオン型だと
    // TS がそれでも文句を言う可能性がある。安全に扱うことにする。
    // 【補足】実際には any にキャストして自由にプロパティへアクセスしている（下の eslint-disable はそのため）。
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = response.result as any;

    // Check if we have content but missing structuredContent
    // 日本語: content はあるのに structuredContent が欠けているか確認する。
    // 【補足】先頭要素が text 型のときだけ、その文字列を JSON として解釈を試みる。
    // オブジェクトを直接書き換える（新しいメッセージは作らない）。
    if (
      result.content &&
      Array.isArray(result.content) &&
      result.content.length > 0 &&
      !result.structuredContent
    ) {
      const firstItem = result.content[0];
      if (firstItem.type === 'text' && typeof firstItem.text === 'string') {
        try {
          // Attempt to parse the text as JSON
          // 日本語: テキストを JSON としてパースしてみる
          const parsed = JSON.parse(firstItem.text);
          // If successful, populate structuredContent
          // 日本語: 成功したら structuredContent に設定する
          result.structuredContent = parsed;
        } catch {
          // Ignored: Content is likely plain text, not JSON.
          // 日本語: 無視する。内容は JSON ではなくただのテキストである可能性が高い。
        }
      }
    }
  }
}
