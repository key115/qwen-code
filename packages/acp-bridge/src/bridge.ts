/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ACP セッションブリッジ（qwen serve などの HTTP/SSE 層と、
// 子プロセスとして動く ACP エージェントとの橋渡し）を生成する公開ファクトリの入口。
// - 実体は session-control-plane.ts の createSessionControlPlane() で、
//   チャネル（子プロセスとの接続）の生成方法として channel-harness.ts の createChannelHarness を注入している。
// - packages/cli/src/serve/acp-session-bridge.ts 経由で packages/cli/src/serve/server.ts などから使われる。
// - `import type` は型情報のみの import で、コンパイル後の JS には残らない（Java の import と違い、
//   実行時の依存を生まないことを明示できる）。

import type { BridgeOptions } from './bridgeOptions.js';
import type { AcpSessionBridge } from './bridgeTypes.js';
import { createChannelHarness } from './channel-harness.js';
import { createSessionControlPlane } from './session-control-plane.js';

// 【補足】エラー文字列・エラーコードの抽出や、ターンエラー種別の分類ヘルパーを再エクスポート（re-export）する。
// 利用側が session-control-plane.ts を直接 import しなくて済むようにするため。
export {
  extractErrorMessage,
  extractErrorCode,
  classifyTurnErrorKind,
} from './session-control-plane.js';

// 【補足】ブリッジ本体を生成する。opts（BridgeOptions）には子プロセス起動方法・権限仲介・
// タイムアウトなどの設定が入る。戻り値の AcpSessionBridge がセッション作成・プロンプト送信・
// イベント購読などの操作を提供する。
export function createAcpSessionBridge(opts: BridgeOptions): AcpSessionBridge {
  return createSessionControlPlane(opts, createChannelHarness);
}

/** @deprecated Use `createAcpSessionBridge` instead. （非推奨: 代わりに `createAcpSessionBridge` を使うこと） */
export const createHttpAcpBridge = createAcpSessionBridge;
