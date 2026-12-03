/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// モデルリクエストの観測（observation: ログ・テレメトリ用の計測記録）に載せるエラー情報を、
// 安全で大きさに上限のある形に変換する。core/model-request-execution.ts から呼ばれる。
// 「安全」とは: (1) 元の Error オブジェクトを共有しない（参照を持ち続けない）、
// (2) API キー等の機密を redactQoderApiSensitiveText で伏せる、(3) 文字列は 2048 文字まで、
// (4) 例外を投げる getter など異常なオブジェクトでも絶対に throw しない、こと。
import { redactQoderApiSensitiveText } from '../protocol/provider/qoder-api-error.js';
import { classifyStopFailureError } from '../core/stream-errors.js';

// 【補足】計測用の時計関数（単調増加時刻など）を、利用者がここから import できるよう再エクスポートしている。
export {
  observationMonotonicNow,
  observationElapsedMs,
  observationWaitFailureStatus,
} from '../utils/observation-clock.js';

// 【補足】任意の値からプロパティを安全に読む。オブジェクト/関数以外なら undefined、
// getter が例外を投げても undefined を返す（Proxy などの「敵対的な」オブジェクト対策）。
function read(value: unknown, key: string): unknown {
  try {
    return value !== null &&
      (typeof value === 'object' || typeof value === 'function')
      ? (value as Record<string, unknown>)[key]
      : undefined;
  } catch {
    return undefined;
  }
}

// 【補足】以下は値の検証・整形ヘルパー: safeText=機密を伏せて 2048 文字に切った文字列、
// safeCode=数値または文字列のエラーコード、safeNumber=有限の数値（HTTP ステータス等）。
function safeText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return redactQoderApiSensitiveText(value).slice(0, 2_048);
}

function safeCode(value: unknown): string | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? String(value)
    : safeText(value);
}

function safeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

/** Bounded error metadata, including causes, without sharing the original Error. （元の Error を共有せずに、原因（cause）も含めた上限付きのエラーメタデータを作る） */
// 【補足】処理の流れ:
//   1. error から cause を最大 4 段までたどる（循環参照は seen で検出して打ち切る）。
//   2. 各段で error_type（name）/ error_code / error_message / status_code を抽出する。
//      プロバイダー固有の詳細（qoderApiError / providerError）があればそちらのコードも見る。
//   3. classifyStopFailureError で失敗理由の分類（failure_reason）を付ける。
//   4. 最初の段をトップレベルに展開し、2 段目以降は error_causes 配列に入れる。
// 何が起きても例外を投げず、最悪でも {} を返す（観測処理が本処理を壊さないため）。
export function modelRequestObservationError(
  error: unknown,
): Record<string, unknown> {
  try {
    if (error === undefined || error === null) return {};
    const chain: Array<Record<string, unknown>> = [];
    const seen = new Set<unknown>();
    let current: unknown = error;
    for (
      let depth = 0;
      current !== undefined && current !== null && depth < 4;
      depth++
    ) {
      if (seen.has(current)) break;
      seen.add(current);
      const details =
        read(current, 'qoderApiError') ?? read(current, 'providerError');
      chain.push({
        error_type: safeText(read(current, 'name')),
        error_code:
          safeCode(read(details, 'code')) ??
          safeCode(read(current, 'code')) ??
          safeCode(read(current, 'error_code')),
        error_message: safeText(read(current, 'message')) ?? safeText(current),
        status_code:
          safeNumber(read(current, 'httpStatus')) ??
          safeNumber(read(current, 'status')) ??
          safeNumber(read(current, 'statusCode')) ??
          safeNumber(read(details, 'status_code')) ??
          safeNumber(read(details, 'statusCode')),
      });
      current = read(current, 'cause');
    }
    let failureReason: string | undefined;
    try {
      failureReason = classifyStopFailureError(error);
    } catch {
      // Hostile getters or unusual errors must not suppress the safe fields.
      // （敵対的な getter や特殊なエラーのせいで、安全に取れたフィールドまで失われてはならない）
    }
    const first = chain[0] ?? {};
    return {
      ...first,
      failure_reason: failureReason,
      ...(chain.length > 1 ? { error_causes: chain.slice(1) } : {}),
    };
  } catch {
    return {};
  }
}
