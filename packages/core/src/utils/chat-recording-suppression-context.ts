/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';

// 【補足】このファイルの役割: 「この非同期処理の範囲ではチャット記録（セッションの永続ログへの書き込み。
// 例: UI テレメトリイベントの記録）を抑止する」というフラグを AsyncLocalStorage で伝搬させる。
// AsyncLocalStorage は Java の ThreadLocal に相当するが、await 等の非同期チェーン単位で値が引き継がれる。
// 主な利用箇所:
// - packages/core/src/agents/forkedAgent.ts: params.suppressChatRecording 指定時に、フォークしたエージェントの
//   実行を runWithChatRecordingSuppressed() で包み、本体セッションの記録に混ざらないようにする。
// - packages/core/src/telemetry/loggers.ts（recordUiTelemetryEventToChat）、tool-lifecycle.ts など:
//   isChatRecordingSuppressed() が true ならチャット記録への書き込みをスキップ。
const chatRecordingSuppressionContext = new AsyncLocalStorage<boolean>();

// 【補足】現在の非同期コンテキストで記録抑止が有効か。run() の外では getStore() が undefined なので false。
export function isChatRecordingSuppressed(): boolean {
  return chatRecordingSuppressionContext.getStore() === true;
}

// 【補足】fn を記録抑止状態で実行し、その戻り値（Promise ならその Promise）をそのまま返す。
// ジェネリクス <T> により呼び出し側の戻り値型が保たれる。
export function runWithChatRecordingSuppressed<T>(fn: () => T): T {
  return chatRecordingSuppressionContext.run(true, fn);
}
