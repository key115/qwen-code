/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { redactServerErrorText as redactQoderApiSensitiveText } from '../../utils/serverErrorRedaction.js';

// 【補足】このファイルの役割: Qoder（Qwen のサーバー側 API ゲートウェイ）が HTTP エラー時に返す
// レスポンス本文（JSON。入れ子になっていることが多い）を解析し、業務エラーコード・メッセージ・
// 再試行可否・再試行までの待ち時間などを取り出して、構造化されたエラー情報（QoderApiErrorDetails）にまとめる。
// 主な利用元: ../../provider/qoder/qoderProvider.ts（エラー情報の構築）、
// ../../client/pipeline/valve/retryValve.ts（isServerRetryDisabled で再試行を止めるか判断）、
// ../../utils/errorParsing.ts / resultErrorCode.ts（表示用のエラーコード抽出）。
// 本文は機密情報（トークン等）を含みうるため、保持する前に redactQoderApiSensitiveText で伏せ字化する。

// 【補足】業務コード '105' = ログイン期限切れ（再ログインが必要）。他ファイルからも判定に使われる。
export const QODER_API_LOGIN_EXPIRED_CODE = '105';

// 【補足】通信層・プロバイダー層の「汎用分類コード」。具体的な業務コードではないので、これが外側に
// 付いている場合は、入れ子の内側にある本当の業務コードを探しに行く（selectBusinessCode 参照）。
const GENERIC_QODER_ERROR_CODES = new Set([
  'auth_error',
  'http_error',
  'protocol_error',
  'provider_error',
  'rate_limit',
  'server_error',
  'stream_error',
]);

// 【補足】既知の Qoder 業務エラーコード。'406' や '430' のように HTTP ステータスと同じ数値帯のコードも
// あるので、4xx/5xx の数値でもこの集合に入っていれば業務コードとして扱う。
const KNOWN_QODER_BUSINESS_CODES = new Set([
  '103',
  QODER_API_LOGIN_EXPIRED_CODE,
  '110',
  '112',
  '114',
  '115',
  '116',
  '117',
  '118',
  '119',
  '122',
  '406',
  '430',
  '10605',
  '80411',
  '80412',
  '100400',
  '100401',
  '100403',
]);

// 【補足】parseApiErrorBody() の解析結果。bodyRecord は JSON として解析した本文の最上位オブジェクト。
export interface ParsedQoderApiErrorBody {
  code?: string;
  message?: string;
  bodyRecord?: Record<string, unknown>;
  subCode?: string;
  retryable?: boolean;
  retryAfterMs?: number;
  upstreamErrorType?: string;
}

/** 结构化的服务端错误元数据；挂在失败对象上供展示层透传原始说明。 （構造化されたサーバー側エラーのメタデータ。失敗オブジェクトに付けておき、表示層がサーバーの元の説明をそのまま伝えられるようにする。） */
// 【補足】項目名が snake_case（status_code 等）なのは、ワイヤー出力・ログにそのまま載せる形式に合わせているため【推測】。
export interface QoderApiErrorDetails {
  source: 'qoder_api';
  subCode?: string;
  /** 服务端明确禁止重试时，优先于传输状态的重试推断。 （サーバーが明示的に再試行を禁止した場合、通信状態から推定した再試行判断よりこちらを優先する。） */
  retryable?: boolean;
  status?: string;
  status_code?: number;
  code?: string;
  message?: string;
  body?: string;
  retry_after_ms?: number;
  upstream_error_type?: string;
}

export { redactServerErrorText as redactQoderApiSensitiveText } from '../../utils/serverErrorRedaction.js';

// 【補足】以下は unknown 型の値を安全に読むための小さなヘルパー群（JSON 解析結果は型が不定なため）。
// isRecord の戻り値型 `value is Record<...>` は型ガード（type guard）で、true を返した分岐では
// TypeScript が value をその型として扱えるようになる（Java の instanceof 後のキャスト不要版に近い）。
// - readString: 空白以外を含む文字列なら trim して返す
// - readCodeString: 文字列または有限の数値をコード文字列として返す（数値 105 → '105'）
export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export function readCodeString(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

/** Whether a code is a transport/provider category rather than a business code. （そのコードが業務コードではなく、通信層/プロバイダー層の分類コードかどうか。大文字小文字は区別しない。） */
export function isGenericErrorCode(value: unknown): boolean {
  const code = readCodeString(value);
  return (
    code !== undefined && GENERIC_QODER_ERROR_CODES.has(code.toLowerCase())
  );
}

// 【補足】有限の数値、または数字だけからなる文字列（'1500' 等）を数値として返す。それ以外は undefined。
export function readFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    return Number(value.trim());
  }
  return undefined;
}

export function readBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function parseJsonRecord(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim();
  // Skip the throw/catch on plain human-readable messages — only objects can
  // ever be records, and the SSE error path sees many such strings.
  // 人間向けの普通のメッセージ文字列では throw/catch を省く。レコード（オブジェクト）になりうるのは
  // '{' か '[' で始まる文字列だけで、SSE のエラー経路ではそうでない文字列を大量に扱うため。
  // 【補足】JSON.parse の例外は比較的重いので、明らかに JSON でないものは先に弾いて性能を保つ。
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

// 【補足】エラー本文の入れ子構造を幅優先探索（BFS）でたどり、出会ったオブジェクトを外側から順に集める。
// 次のキーの値を調べ、オブジェクトならキューに入れ、文字列なら JSON として解析できればキューに入れる
// （ゲートウェイがエラー本文を文字列化して別の JSON に埋め込むことがあるため）。
// 例: {"code":"server_error","error":"{\"code\":\"105\",\"message\":\"login expired\"}"}
//   → [外側オブジェクト, {code:'105', message:'login expired'}]
// seenObjects / seenStrings で同じオブジェクト・文字列を二度処理しない（循環参照対策）。
function collectNestedRecords(
  root: Record<string, unknown>,
): Array<Record<string, unknown>> {
  const records: Array<Record<string, unknown>> = [];
  const seenObjects = new Set<Record<string, unknown>>();
  const seenStrings = new Set<string>();
  const queue: Array<Record<string, unknown>> = [root];

  while (queue.length > 0) {
    const record = queue.shift()!;
    if (seenObjects.has(record)) continue;
    seenObjects.add(record);
    records.push(record);

    for (const key of [
      'error',
      'data',
      'body',
      'message',
      'cause',
      'details',
      'qoderApiError',
      'providerError',
      'responseBody',
    ]) {
      const nested = record[key];
      if (isRecord(nested)) {
        queue.push(nested);
      } else if (typeof nested === 'string' && !seenStrings.has(nested)) {
        seenStrings.add(nested);
        const parsed = parseJsonRecord(nested);
        if (parsed) queue.push(parsed);
      }
    }
  }

  return records;
}

function selectBusinessCode(
  records: ReadonlyArray<Record<string, unknown>>,
): string | undefined {
  const codes = records
    .map((record) => readCodeString(record['code']))
    .filter((code): code is string => code !== undefined);
  // 外层业务码是网关契约；仅通用包装码或 HTTP 状态允许向内查找。
  // 外側の業務コードはゲートウェイとの契約（優先して信頼する）。内側を探しに行ってよいのは、
  // 外側が汎用の包装コードか HTTP ステータスのときだけ。
  // 【補足】判定手順:
  // 1. 最も外側のコード outer が「汎用コードでなく」かつ「400〜599 の数値でない、または既知業務コード」
  //    なら outer を採用
  // 2. そうでなければ、内側から既知の業務コードを探し、見つからなければ outer を返す
  const outer = codes[0];
  if (
    outer &&
    !isGenericErrorCode(outer) &&
    (!/^\d+$/.test(outer) ||
      Number(outer) < 400 ||
      Number(outer) > 599 ||
      KNOWN_QODER_BUSINESS_CODES.has(outer))
  ) {
    return outer;
  }
  return codes.find((code) => KNOWN_QODER_BUSINESS_CODES.has(code)) ?? outer;
}

function recordForCode(
  records: ReadonlyArray<Record<string, unknown>>,
  code: string | undefined,
): Record<string, unknown> | undefined {
  if (!code) return undefined;
  return records.find((record) => readCodeString(record['code']) === code);
}

// 【補足】HTTP エラー本文（文字列）を解析する。JSON オブジェクトでなければ undefined。
// 1. 入れ子のオブジェクトをすべて集め、業務コードを選ぶ
// 2. その業務コードを持つオブジェクト（なければ最上位）から message を取る
// 3. 全オブジェクトを走査して、最初に見つかった再試行待ち時間（retry_after_ms / retryAfterMs /
//    retryAfterSeconds×1000）と、details 内の上流エラー種別（type または code）を取る
//    （`??=` は「左辺が null/undefined のときだけ代入」する演算子で、最初に見つかった値を保持する）
// 4. どこかに subCode 'MODEL_PAID_CONFIRM_REQUIRED'（有料モデル利用の確認が必要）があれば付ける
// 5. retryable は最上位 → 選ばれたオブジェクトの順で真偽値を探す
export function parseApiErrorBody(
  body: string,
): ParsedQoderApiErrorBody | undefined {
  const bodyRecord = parseJsonRecord(body);
  if (!bodyRecord) return undefined;

  const records = collectNestedRecords(bodyRecord);
  const code = selectBusinessCode(records);
  const selectedRecord = recordForCode(records, code) ?? bodyRecord;
  const message =
    readString(selectedRecord['message']) ?? readString(bodyRecord['message']);
  let retryAfterMs: number | undefined;
  let upstreamErrorType: string | undefined;
  for (const record of records) {
    retryAfterMs ??=
      readFiniteNumber(record['retry_after_ms']) ??
      readFiniteNumber(record['retryAfterMs']) ??
      (readFiniteNumber(record['retryAfterSeconds']) === undefined
        ? undefined
        : readFiniteNumber(record['retryAfterSeconds'])! * 1000);
    const details = record['details'];
    const detailsRecord = isRecord(details)
      ? details
      : typeof details === 'string'
        ? parseJsonRecord(details)
        : undefined;
    if (detailsRecord) {
      const upstream = isRecord(detailsRecord['error'])
        ? detailsRecord['error']
        : detailsRecord;
      upstreamErrorType ??=
        readString(upstream['type']) ?? readString(upstream['code']);
    }
  }
  return {
    code,
    message,
    bodyRecord,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    ...(upstreamErrorType !== undefined ? { upstreamErrorType } : {}),
    ...(records.some(
      (record) => record['subCode'] === 'MODEL_PAID_CONFIRM_REQUIRED',
    )
      ? { subCode: 'MODEL_PAID_CONFIRM_REQUIRED' }
      : {}),
    retryable:
      readBoolean(bodyRecord['retryable']) ??
      readBoolean(selectedRecord['retryable']),
  };
}

/**
 * 把一次 HTTP 失败的响应体整理成结构化错误元数据：业务码与说明单独成字段，
 * 原始 body 脱敏后保留，HTTP 状态不覆盖服务端业务码。
 *
 * 日本語
 * 1 回の HTTP 失敗のレスポンス本文を、構造化されたエラーメタデータに整理する。業務コードと説明は
 * 個別の項目にし、元の本文は伏せ字化（redact）したうえで残す。HTTP ステータスでサーバーの業務コードを上書きしない。
 * 【補足】status / statusCode は HTTP 層の情報、code はサーバーの業務コードで、別項目として両方保持する。
 */
export function buildApiErrorDetails(params: {
  status?: string;
  statusCode?: number;
  body: string;
}): QoderApiErrorDetails {
  const parsed = parseApiErrorBody(params.body);
  return {
    source: 'qoder_api',
    status: params.status,
    status_code: params.statusCode,
    code: parsed?.code,
    ...(parsed?.subCode ? { subCode: parsed.subCode } : {}),
    ...(parsed?.retryable !== undefined ? { retryable: parsed.retryable } : {}),
    ...(parsed?.retryAfterMs !== undefined
      ? { retry_after_ms: parsed.retryAfterMs }
      : {}),
    ...(parsed?.upstreamErrorType !== undefined
      ? { upstream_error_type: parsed.upstreamErrorType }
      : {}),
    message:
      parsed?.message === undefined
        ? undefined
        : redactQoderApiSensitiveText(parsed.message),
    body: redactQoderApiSensitiveText(params.body),
  };
}

/** 只信任结构化服务端布尔值；字符串和本地异常字段不改变重试策略。 （構造化されたサーバー由来の真偽値だけを信頼する。文字列やローカルの例外の項目では再試行方針を変えない。） */
// 【補足】エラーオブジェクトの cause チェーン（原因となった例外の連鎖。Java の getCause() に相当）を
// 最大 16 段までたどり、qoderApiError / providerError に retryable === false が付いていれば true を返す。
// ../../client/pipeline/valve/retryValve.ts が、サーバーが再試行を禁止したエラーで無駄な再試行をしないために使う。
export function isServerRetryDisabled(error: unknown): boolean {
  const seen = new Set<object>();
  let current = error;
  while (isRecord(current) && !seen.has(current) && seen.size < 16) {
    seen.add(current);
    for (const key of ['qoderApiError', 'providerError']) {
      const details = current[key];
      if (isRecord(details) && details['retryable'] === false) return true;
    }
    current = current['cause'];
  }
  return false;
}
