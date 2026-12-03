/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { getTranslator } from '../i18n';

// Keep the transport vocabulary compatible with existing daemons.
// 通信で使われる語彙（英語のエラーメッセージ）は既存のデーモンとの互換を保つこと。
//
// 【補足】このファイルの役割: デーモンやブラウザから届く英語のエラーメッセージ文字列を
// i18n キーへ対応付け、利用者の言語で表示できるようにする。voice/VoiceButton.tsx が
// formatVoiceError() を呼ぶ。デーモンはエラーを英語の文字列で返すため、その文字列自体を
// キーにして翻訳キーを引く設計（文言を変えるとデーモンと食い違うので注意）。
const ERROR_KEYS: Record<string, string> = {
  'Cannot reach the service.': 'daemon.connection.unavailable',
  'No voice model is configured for this workspace.': 'voice.error.noModel',
  'Voice transcription failed. Please try again.': 'voice.error.transcription',
  'Voice transcription failed.': 'voice.error.transcription',
  'Too many voice sessions in progress; try again shortly.':
    'voice.error.tooManySessions',
  'Microphone blocked. Click the camera/lock icon in the address bar to allow the mic for this site, and enable your browser under System Settings → Privacy → Microphone, then retry.':
    'voice.error.microphoneBlocked',
  'No microphone found. Connect one and retry.': 'voice.error.noMicrophone',
  'Microphone is in use by another app. Close it and retry.':
    'voice.error.microphoneInUse',
  'Microphone capture is not supported in this browser.':
    'voice.error.unsupportedBrowser',
  'Microphone needs a secure context — open the Web Shell via localhost/127.0.0.1 or https.':
    'voice.error.insecureContext',
  'Voice capture timed out while starting.': 'voice.error.startTimeout',
  'Voice capture buffer limit reached while starting.':
    'voice.error.bufferLimit',
  'No response from server. Check that the voice model is running.':
    'voice.error.noResponse',
  'Voice capacity is temporarily unavailable. Retry shortly.':
    'voice.error.capacityUnavailable',
  'Transcription timed out.': 'voice.error.transcriptionTimeout',
  'Failed to finalize voice transcription.': 'voice.error.finalize',
  'Voice session exceeded the time limit.': 'voice.error.sessionTimeLimit',
  'Recording is too long for transcription (max ~5 minutes).':
    'voice.error.recordingTooLong',
  'Queued voice audio exceeded the memory limit.': 'voice.error.queueLimit',
  'Voice error': 'voice.error',
};

// 【補足】WebSocket の close フレームの reason 文字列 → i18n キー。
const CLOSE_REASON_KEYS: Record<string, string> = {
  none: 'voice.closeReason.none',
  busy: 'voice.closeReason.busy',
  'Connection cap': 'voice.closeReason.connectionLimit',
  'Server shutting down': 'voice.closeReason.serverShutdown',
  'Workspace removed': 'voice.closeReason.workspaceRemoved',
  'Workspace trust reconfigured': 'voice.closeReason.trustChanged',
  'Workspace runtime reconfigured': 'voice.closeReason.runtimeChanged',
  'voice error': 'voice.closeReason.voiceError',
};

// 【補足】エラー文字列を翻訳済みメッセージに変換する。判定順:
//   1. undefined → 汎用の 'voice.error'
//   2. ERROR_KEYS / CLOSE_REASON_KEYS に完全一致 → 対応キー
//      （Object.hasOwn でプロトタイプ由来のキー（'toString' 等）を誤検出しない）
//   3. 「Browser audio rate X Hz is not the required Y Hz.」→ 変数付きでサンプルレートエラー
//   4. 「Voice connection closed (code=N, reason=R).」→ close コードと翻訳済み理由
//   5. それ以外 → 汎用の文字起こし失敗メッセージ（未知の英語文をそのまま見せない）
// t は getTranslator() の戻り値の型（ReturnType<typeof ...> で関数の戻り値型を取り出している）。
export function formatVoiceError(
  message: string | undefined,
  t: ReturnType<typeof getTranslator>,
): string {
  if (message === undefined) return t('voice.error');
  const key = Object.hasOwn(ERROR_KEYS, message)
    ? ERROR_KEYS[message]
    : Object.hasOwn(CLOSE_REASON_KEYS, message)
      ? CLOSE_REASON_KEYS[message]
      : undefined;
  if (key) return t(key);

  const rate =
    /^Browser audio rate (\d+) Hz is not the required (\d+) Hz\.$/.exec(
      message,
    );
  if (rate) {
    return t('voice.error.sampleRate', { actual: rate[1], required: rate[2] });
  }

  const close =
    /^Voice connection closed \(code=(\d+), reason=([\s\S]*)\)\.$/.exec(
      message,
    );
  if (close) {
    const reasonKey = Object.hasOwn(CLOSE_REASON_KEYS, close[2])
      ? CLOSE_REASON_KEYS[close[2]]
      : 'voice.closeReason.unknown';
    return t('voice.error.connectionClosed', {
      code: close[1],
      reason: t(reasonKey),
    });
  }
  return t('voice.error.transcription');
}
