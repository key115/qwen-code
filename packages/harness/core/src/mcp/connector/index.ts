/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: mcp/connector ディレクトリの公開窓口（バレルファイル）。
// 各種コネクター、接続関数 connectToMcpServer()、HTTP 認証処理などをまとめて再 export する。
// 外部（ホストアプリや他モジュール）はここから import すれば、ファイル構成を意識せずに済む。
export * from './types.js';
export * from './httpAuthentication.js';
export * from './connectMcpServer.js';
export * from './transportType.js';
export { withConnectorOverrides } from './connectorOverrides.js';
export { HttpMcpConnector } from './httpConnector.js';
export { prepareHttpConnection } from './httpPreparation.js';
export { WebsocketMcpConnector } from './websocketConnector.js';
export { StdioMcpConnector } from './stdioConnector.js';
export { XcodeMcpConnector } from './xcodeConnector.js';
export { SdkHostedMcpConnector } from './sdkHostedConnector.js';
export { createDefaultMcpConnectorMap } from './defaultConnectorMap.js';
export { createUrlTransport } from './transport/url.js';
export * from './transport/sdk-control.js';
