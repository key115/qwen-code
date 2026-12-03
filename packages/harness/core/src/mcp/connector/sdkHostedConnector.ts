/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「SDK ホスト型」MCP サーバー用のコネクター（McpConnector 実装）。
// SDK ホスト型とは、Qwen Code を SDK（TypeScript/Python SDK など）経由で組み込んだ利用側プロセスの
// 中に MCP サーバー本体があるケース。別プロセス起動も URL 接続もせず、SDK との間の既存の
// 制御プロトコル（control protocol）チャネルで JSON-RPC メッセージを中継する。
// - 生成元: ../mcpManager.ts（登録情報に sdkBridge があればそれを渡して生成）、
//   ./defaultConnectorMap.ts（ブリッジなしの既定インスタンス）。
// - 実際の中継処理は ./transport/sdk-control.ts の SdkControlClientTransport。
import { SdkControlClientTransport } from './transport/sdk-control.js';
import { runLogger } from '../../utils/runLogger.js';
import type { SendMcpMessageCallback } from './transport/sdk-control.js';
import type {
  McpConnectOutcome,
  McpConnectRequest,
  McpConnector,
  McpConnectorContext,
} from './types.js';

/**
 * SDK-hosted connector: no process to spawn and no URL to dial. JSON-RPC is
 * ferried back to the SDK process over the existing control-protocol channel.
 *
 * 日本語
 * SDK ホスト型コネクター: 起動するプロセスも接続する URL もない。JSON-RPC は既存の
 * 制御プロトコルのチャネルを通じて SDK プロセスへ送り返される。
 * 【補足】コンストラクタ引数の `private readonly sdkBridge` は TypeScript の
 * 「パラメータプロパティ」構文で、宣言と代入を同時に行う（Java でフィールド宣言 +
 * this.sdkBridge = sdkBridge を書くのと同じ）。
 */
export class SdkHostedMcpConnector implements McpConnector {
  constructor(private readonly sdkBridge?: SendMcpMessageCallback) {}

  async connect(
    request: McpConnectRequest,
    _ctx: McpConnectorContext,
  ): Promise<McpConnectOutcome> {
    // 【補足】ブリッジがない（SDK 経由で起動されていない等）と中継先が無いので接続不能。
    // 黙って失敗させず、原因が分かるエラーを投げる。
    if (!this.sdkBridge) {
      runLogger.warn(
        `[mcp] transport selected server=${request.serverName} kind=sdk-hosted bridge=missing`,
      );
      throw new Error(
        `MCP server '${request.serverName}' is SDK-hosted but no control-protocol bridge is available`,
      );
    }
    runLogger.log(
      `[mcp] transport selected server=${request.serverName} kind=sdk-hosted bridge=yes`,
    );
    return {
      transport: new SdkControlClientTransport(
        request.serverName,
        this.sdkBridge,
      ),
    };
  }
}
