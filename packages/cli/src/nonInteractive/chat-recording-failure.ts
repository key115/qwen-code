/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッション記録（ChatRecordingService による会話の JSONL 保存）が
// 書き込み失敗で停止したときの通知と、終了前の記録フラッシュ待ちを扱うユーティリティ。
// - subscribeToHeadlessChatRecordingFailures(): 非対話モード（headless）で失敗イベントを購読し、
//   TEXT 出力なら stderr に警告、JSON/stream-json なら system メッセージとして出力する。
//   呼び出し元: packages/cli/src/nonInteractiveCli.ts / packages/cli/src/nonInteractive/session.ts
// - settleChatRecording(): プロセス終了前に記録のフラッシュを最大 2 秒待つ。
// - TUI_CHAT_RECORDING_FAILURE_MESSAGE は対話 UI（packages/cli/src/ui/AppContainer.tsx）用の文言。
// - reportChatRecordingFailureToAdapter() は packages/cli/src/dualOutput/DualOutputBridge.ts からも使われる。
import { randomUUID } from 'node:crypto';
import {
  createDebugLogger,
  OutputFormat,
  type ChatRecordingFailureEvent,
  type Config,
} from '@qwen-code/qwen-code-core';
import type { JsonOutputAdapterInterface } from './io/BaseJsonOutputAdapter.js';
import type { CLISystemMessage } from './types.js';
import { t } from '../i18n/index.js';
import { writeStderrLine } from '../utils/stdioHelpers.js';

export const CHAT_RECORDING_FAILURE_MESSAGE =
  'Session recording stopped after a write failure. New messages for the affected session will not be saved. Check disk space and permissions, then start a new session to resume recording. See the debug log for details.';

export const TUI_CHAT_RECORDING_FAILURE_MESSAGE =
  'Session recording stopped after a write failure. New messages for the affected session will not be saved. Check disk space and permissions, then run `/clear` to start a new recorded session. See the debug log for details.';

// 【補足】フラッシュ待ちの上限（ミリ秒）。ディスク I/O が詰まっても終了処理が無限に止まらないようにする。
const CHAT_RECORDING_SETTLE_TIMEOUT_MS = 2000;
const debugLogger = createDebugLogger('CHAT_RECORDING');

// 【補足】記録失敗イベントを SDK 向けの system メッセージ（subtype: 'session_recording_degraded'）に変換する。
// SDK 側はこの subtype を見て「以降の会話が保存されない」状態を検知できる。
export function createChatRecordingFailureSystemMessage(
  event: ChatRecordingFailureEvent,
): CLISystemMessage {
  return {
    type: 'system',
    subtype: 'session_recording_degraded',
    uuid: randomUUID(),
    session_id: event.sessionId,
    parent_tool_use_id: null,
    data: {
      session_id: event.sessionId,
      reason: 'write_failed',
      message: CHAT_RECORDING_FAILURE_MESSAGE,
    },
  };
}

export function reportChatRecordingFailureToAdapter(
  adapter: JsonOutputAdapterInterface,
  event: ChatRecordingFailureEvent,
): void {
  adapter.emitMessage(createChatRecordingFailureSystemMessage(event));
}

export function subscribeToHeadlessChatRecordingFailures(
  config: Config,
  adapter: JsonOutputAdapterInterface,
): () => void {
  // 【補足】戻り値は購読解除関数。テスト用のモック Config など onChatRecordingFailure を持たない場合は
  // 何もしない解除関数を返す（typeof チェックは実行時のダックタイピング）。
  if (typeof config.onChatRecordingFailure !== 'function') return () => {};
  return config.onChatRecordingFailure((event) => {
    if (config.getOutputFormat() === OutputFormat.TEXT) {
      writeStderrLine(`Warning: ${t(CHAT_RECORDING_FAILURE_MESSAGE)}`);
      return;
    }
    reportChatRecordingFailureToAdapter(adapter, event);
  });
}

export async function settleChatRecording(
  config: Config,
  options: { finalize: boolean },
): Promise<'settled' | 'timeout'> {
  // 【補足】手順:
  // 1. finalize=true ならレコーダーを確定（finalize）させる（セッション終了時）。
  // 2. flush() の完了と 2 秒タイマーを Promise.race で競争させ、早い方を返す。
  //    flush() が失敗しても 'settled' 扱い（失敗通知は別経路の onChatRecordingFailure が担う）。
  // 3. finally でタイマーを必ず解除し、イベントループにタイマーが残ってプロセス終了を妨げないようにする。
  // 戻り値の型 'settled' | 'timeout' は文字列リテラル型のユニオン（Java の enum に近い役割）。
  if (typeof config.getChatRecordingService !== 'function') return 'settled';
  const recorder = config.getChatRecordingService();
  if (!recorder) return 'settled';

  if (options.finalize) recorder.finalize();

  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => {
      debugLogger.debug('Timed out waiting for chat recording to flush');
      resolve('timeout');
    }, CHAT_RECORDING_SETTLE_TIMEOUT_MS);
  });
  const settled = recorder.flush().then(
    () => 'settled' as const,
    () => 'settled' as const,
  );

  try {
    return await Promise.race([settled, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
