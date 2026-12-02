/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** ACP 产品扩展面：基类 AcpServer 与少量可复用助手。 */
// 日本語訳: ACP の製品向け拡張面（公開エントリー）。基底クラス AcpServer と、少数の再利用可能なヘルパーを公開する。
// 【補足】このファイルの役割: package.json の exports "./acp"（`@qwen-code/cli/acp`）の実体。
// ACP（Agent Client Protocol: エディタ等のクライアントと JSON-RPC over stdio で話すプロトコル）の
// サーバー実装 src/acp/acpServer.ts の AcpServer を、製品パッケージ（商用版など）が継承・拡張できるよう再公開する。
// ルートエントリー（index.ts）を重くしないため、ACP 関連はこの専用サブパスに分けている。
// `type AcpServerParams` のように `type` 付きで再エクスポートしたものは型情報のみで、実行時の JS には残らない
// （Java の import と違い、TS では値と型を区別して export できる）。
export { AcpServer, type AcpServerParams } from './src/acp/acpServer.js';
export {
  formatReasoningEffortName,
  type AcpModelAdapter,
} from './src/acp/acpSupport.js';
export { getAcpErrorMessage } from './src/acp/acpErrors.js';
export { getStructuredAuthErrorCode } from './src/utils/errors.js';
