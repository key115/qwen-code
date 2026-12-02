/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { VoiceStreamSession } from './voice-stream-session.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core';

// 【補足】このファイルの役割: 音声のストリーミング認識セッション（VoiceStreamSession、WebSocket 接続）を開く処理を、
// 一時的な失敗のときだけ 1 回再試行する。呼び出し元: ui/hooks/use-prompt-voice-input.ts、serve/voice/voice-ws.ts。
// 再試行までの待ち時間（ミリ秒）。
const RETRY_DELAY_MS = 200;
const debugLogger = createDebugLogger('VOICE_STREAM');

// 【補足】中断可能な sleep。待機中に abortSignal が発火したらタイマーを止めて reject する。
// 正常に時間が経過した場合は abort リスナーを外してから resolve する（リスナーのリーク防止）。
function delay(ms: number, abortSignal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (abortSignal?.aborted) {
      reject(new Error('Voice stream opening was aborted.'));
      return;
    }
    const timer = setTimeout(() => {
      abortSignal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Voice stream opening was aborted.'));
    };
    abortSignal?.addEventListener('abort', onAbort, { once: true });
  });
}

// 【補足】再試行しても結果が変わらない失敗（認証・権限・存在しない・入力不正・レート制限・モデル非対応）を
// エラーメッセージの文字列から判定し、それ以外（ネットワーク断など）だけを再試行対象にする。
// `\b(400|...)\b` は HTTP ステータスコードが単語として含まれるかを見る正規表現。
function isRetryable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  if (
    /\b(400|401|403|404|410|422|429)\b|unauthori[sz]ed|forbidden|model_not_supported|rate.?limit/i.test(
      message,
    )
  ) {
    return false;
  }
  return true;
}

// 【補足】open は接続を開く関数（呼び出し側が渡す）。最大 2 回（初回 + 再試行 1 回）まで試す。
// 再試行で失敗した場合はその例外がそのまま呼び出し元へ伝わる。中断済みなら試行せずに例外。
export async function openVoiceStreamWithRetry(
  open: () => Promise<VoiceStreamSession>,
  opts: { abortSignal?: AbortSignal } = {},
): Promise<VoiceStreamSession> {
  if (opts.abortSignal?.aborted) {
    throw new Error('Voice stream opening was aborted.');
  }
  try {
    return await open();
  } catch (error) {
    if (!isRetryable(error)) {
      throw error;
    }
    debugLogger.debug('[voice] stream open failed, retrying:', error);
    await delay(RETRY_DELAY_MS, opts.abortSignal);
    if (opts.abortSignal?.aborted) {
      throw new Error('Voice stream opening was aborted.');
    }
    return open();
  }
}
