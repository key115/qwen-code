/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen channel reload` / `set` / `status`（reload.ts, set.ts, status.ts）が
// デーモンから受け取ったエラーや「チャネル起動失敗（startup failure）」情報を、安全に端末へ表示するための整形関数群。
// - デーモンの応答は信頼できない入力として扱い、型を 1 つずつ確認してから使う。
// - 表示前に資格情報（トークン等）を伏字化（redact）し、制御文字の除去と長さ制限を行う。
// - 想定外の形の値は例外を出さずに読み飛ばす（表示用の処理で CLI を落とさないため）。
import { redactLogCredentials } from '@qwen-code/acp-bridge/logRedaction';
import { sanitizeLogText } from '@qwen-code/channel-base';
import { normalizeWorkerDiagnostic } from '../../serve/channel-worker-diagnostics.js';
import {
  MAX_CHANNEL_STARTUP_FAILURES,
  MAX_CHANNEL_STARTUP_FAILURE_CHANNEL_LENGTH,
  MAX_CHANNEL_STARTUP_FAILURE_CODE_LENGTH,
  MAX_CHANNEL_STARTUP_FAILURE_MESSAGE_LENGTH,
} from '../../serve/channel-worker-startup-ipc.js';

// 【補足】無害化の 3 段階: (1) ワーカー診断文字列の正規化（serve/channel-worker-diagnostics.ts）→
// (2) URL やヘッダー中の資格情報を伏字化 → (3) 制御文字除去と最大長での切り詰め。
function sanitizeValue(value: string, maxLength: number): string {
  const normalized = normalizeWorkerDiagnostic(value);
  return sanitizeLogText(redactLogCredentials(normalized), maxLength);
}

export function sanitizeChannelCommandValue(
  value: string,
  maxLength = 512,
): string {
  return sanitizeValue(value, maxLength);
}

// 【補足】任意の例外値から表示用メッセージを取り出す。JS では Error 以外（文字列や任意のオブジェクト）も
// throw できるため、message プロパティが無ければ String(error) を使う。Reflect.get() を try で囲むのは、
// getter（プロパティ取得時に実行される関数）が例外を投げる悪意ある・壊れたオブジェクトへの備え。
export function safeChannelCommandErrorMessage(error: unknown): string {
  let value: string;
  try {
    const message =
      error && (typeof error === 'object' || typeof error === 'function')
        ? Reflect.get(error, 'message')
        : undefined;
    value =
      typeof message === 'string' && message.length > 0
        ? message
        : String(error);
  } catch {
    value = 'Unknown error';
  }
  return sanitizeChannelCommandValue(value) || 'Unknown error';
}

// 【補足】SDK が投げた HTTP エラーの body が「チャネルワーカー起動失敗」（code: 'channel_worker_start_failed'）
// の応答本文なら、その本文を返す。それ以外は undefined。結果は formatChannelStartupFailures() に渡す。
export function channelStartupFailureBody(error: unknown): unknown {
  if (!error || (typeof error !== 'object' && typeof error !== 'function')) {
    return undefined;
  }
  try {
    const body = Reflect.get(error, 'body');
    return body &&
      typeof body === 'object' &&
      !Array.isArray(body) &&
      Reflect.get(body, 'code') === 'channel_worker_start_failed'
      ? body
      : undefined;
  } catch {
    return undefined;
  }
}

// 【補足】source（ワーカー状態やエラー本文）の startupFailures 配列を表示行に変換する。
// - 最大 MAX_CHANNEL_STARTUP_FAILURES 件まで。超過または startupFailuresTruncated=true なら「省略あり」の行を追加。
// - phase は 'connect' のみ受け付け、channel・message が空でない文字列であることを確認する。
// - workspace は項目の値、無ければ fallbackWorkspaceCwd（set.ts と status.ts がワーカーのパスを渡す）を使う。
// 出力例: [Channel] Startup failure (workspace=/repo, channel=tg, phase=connect, code=E_AUTH): ...
export function formatChannelStartupFailures(
  source: unknown,
  fallbackWorkspaceCwd?: string,
): string[] {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return [];
  let rawFailures: unknown;
  let rawTruncated: unknown;
  try {
    rawFailures = Reflect.get(source, 'startupFailures');
    rawTruncated = Reflect.get(source, 'startupFailuresTruncated');
  } catch {
    return [];
  }
  if (!Array.isArray(rawFailures)) return [];
  let limitedFailures: unknown[];
  let rawFailureCount: number;
  try {
    limitedFailures = rawFailures.slice(0, MAX_CHANNEL_STARTUP_FAILURES);
    rawFailureCount = rawFailures.length;
  } catch {
    return [];
  }
  const lines: string[] = [];
  for (const raw of limitedFailures) {
    try {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const channel = Reflect.get(raw, 'channel');
      const phase = Reflect.get(raw, 'phase');
      const message = Reflect.get(raw, 'message');
      const rawCode = Reflect.get(raw, 'code');
      const rawWorkspace = Reflect.get(raw, 'workspaceCwd');
      if (
        typeof channel !== 'string' ||
        channel.length === 0 ||
        phase !== 'connect' ||
        typeof message !== 'string' ||
        message.length === 0 ||
        (rawCode !== undefined &&
          (typeof rawCode !== 'string' || rawCode.length === 0)) ||
        (rawWorkspace !== undefined && typeof rawWorkspace !== 'string')
      ) {
        continue;
      }
      const safeChannel = sanitizeValue(
        channel,
        MAX_CHANNEL_STARTUP_FAILURE_CHANNEL_LENGTH,
      );
      const safeMessage = sanitizeValue(
        message,
        MAX_CHANNEL_STARTUP_FAILURE_MESSAGE_LENGTH,
      );
      const workspace = sanitizeValue(
        typeof rawWorkspace === 'string'
          ? rawWorkspace
          : (fallbackWorkspaceCwd ?? ''),
        4096,
      );
      const code =
        typeof rawCode === 'string'
          ? sanitizeValue(rawCode, MAX_CHANNEL_STARTUP_FAILURE_CODE_LENGTH)
          : undefined;
      if (!safeChannel || !safeMessage) continue;
      const fields = [
        ...(workspace ? [`workspace=${workspace}`] : []),
        `channel=${safeChannel}`,
        'phase=connect',
        ...(code ? [`code=${code}`] : []),
      ];
      lines.push(
        `[Channel] Startup failure (${fields.join(', ')}): ${safeMessage}`,
      );
    } catch {
      // Malformed daemon responses are ignored rather than rendered.
      // 形式が不正なデーモンの応答は表示せず読み飛ばす。
    }
  }
  if (rawTruncated === true || rawFailureCount > MAX_CHANNEL_STARTUP_FAILURES) {
    lines.push('[Channel] Additional startup failures were truncated.');
  }
  return lines;
}
