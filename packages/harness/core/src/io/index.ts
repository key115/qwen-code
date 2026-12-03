/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Public API for the StructuredIO module.
 *
 * StructuredIO provides bidirectional NDJSON communication between the
 * TS Agent SDK (parent process) and the CLI (child process) via stdin/stdout.
 *
 * The reader parses inbound NDJSON messages from stdin and routes them by type.
 * Outbound messages are written directly to stdout by the consumer.
 *
 * 日本語
 * @fileoverview StructuredIO モジュールの公開 API。
 *
 * StructuredIO は、TS Agent SDK（親プロセス）と CLI（子プロセス）の間で、
 * stdin/stdout を介した双方向の NDJSON（改行区切り JSON）通信を提供する。
 *
 * リーダー（reader）は stdin から届く NDJSON メッセージをパースし、種類ごとに振り分ける。
 * 送信側のメッセージは、利用側が直接 stdout に書き込む。
 *
 * 【補足】このファイルの役割: io モジュールの barrel ファイル。
 * packages/harness/core/src/index.ts の `export * from './io/index.js'` から再エクスポートされ、
 * SDK モード（ヘッドレスで外部プログラムから CLI を制御する使い方）の実装が利用する。
 * NDJSON は「1 行 = 1 つの JSON オブジェクト」の形式で、ストリームで逐次パースしやすい。
 */

export {
  parseInboundUserMessage,
  StructuredIOReader,
  StructuredInputError,
  extractPromptText,
} from './structured-io-reader.js';

export type {
  StructuredIOReaderOptions,
  InboundMessage,
  InboundUserMessage,
  InboundControlRequest,
  InboundControlResponse,
  InboundControlCancelRequest,
  InboundKeepAlive,
} from './structured-io-reader.js';

// PendingRequestManager — bidirectional control protocol support
// PendingRequestManager — 双方向の制御プロトコル（CLI から SDK への問い合わせ）を支える
export { PendingRequestManager } from './pending-requests.js';
