/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: bridge サブモジュールの公開窓口（バレル, barrel）。
// エラー型・プロトコル定義・ChromeExtensionTransport・フレーム符号化をまとめて再エクスポートする。
// 利用者: src/runtime.ts、src/playwright/*.ts、src/core/errors.ts、scripts/*.ts。
// `type X` 付きの再エクスポートは型だけを公開し、JS 出力からは消える（verbatimModuleSyntax 対応）。
export { BrowserRuntimeError, type RuntimeErrorCode } from './errors.js';
export {
  CHROME_BRIDGE_PROTOCOL_VERSION,
  CHROME_EXTENSION_ID,
  CHROME_NATIVE_HOST_NAME,
  MAX_BRIDGE_FRAME_BYTES,
  defaultChromeBridgeSocketPath,
  type BridgeEvent,
  type BridgeHello,
  type BridgeMessage,
  type BridgeRequest,
  type BridgeResponse,
} from './protocol.js';
export {
  ChromeExtensionTransport,
  type BridgeConnectionListener,
  type BridgeEventListener,
  type ChromeBridge,
  type ChromeExtensionTransportOptions,
} from './transport/chrome-extension-transport.js';
export { encodeFrame, FrameDecoder } from './transport/framing.js';
