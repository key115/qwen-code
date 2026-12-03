/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { INCOMPLETE_STREAM_CODE } from '../client/clientError.js';
import {
  isTlsCertificateValidationFailure,
  readExplicitNetworkFailurePhase,
} from '../client/utils/networkUtils.js';
import { findModelInferenceError } from '../provider/modelInferenceError.js';
import { isServerRetryDisabled } from '../protocol/provider/qoder-api-error.js';
import {
  collectErrorCodes,
  collectErrorObjects,
  isAbortErrorDeep,
} from '../utils/errors.js';
import { isProtocolLimitError } from '../utils/protocol-limits.js';
import { getErrorStatus } from '../utils/httpErrors.js';

// 【補足】このファイルの役割:
// LLM の応答ストリーム（SSE などで少しずつ届く応答）が途中で途切れたとき、そのエラーが
// 「続きから再開（continue）してよい一時的な障害」かどうかを判定し、モデル向けに短い理由文を作る。
// - isContinuableStreamFailure: core/model-request-execution.ts が、途切れた応答をリトライで
//   続行するかどうかの判断に使う。
// - describeStreamInterruption: event-bus/conversation/presentation.ts が、モデルに渡す
//   「応答が中断された」リマインダーの理由文に使う（機密を含まない定型文だけを返す）。
// 判定の基本方針: 明示的な HTTP エラー（4xx/5xx）や意味の分類されたエラーは再開不可を優先し、
// 「受信中に接続が切れた / 読み取りがタイムアウトした」ものだけを再開可能とする。

// 【補足】Node.js（undici / ソケット）のエラーコード:
// UND_ERR_BODY_TIMEOUT = レスポンス本文の読み取りタイムアウト、
// ECONNRESET = 相手が接続をリセット、EPIPE = 閉じた接続への書き込み、UND_ERR_SOCKET = ソケットエラー。
const STREAM_READ_TIMEOUT_CODES = ['UND_ERR_BODY_TIMEOUT'];
const CONNECTION_CLOSED_CODES = ['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET'];
const RESUMABLE_STREAM_CODES = [
  ...CONNECTION_CLOSED_CODES,
  ...STREAM_READ_TIMEOUT_CODES,
];

/** 沿 cause 链读 inference 的语义分类；链上第一处分类生效。 （cause チェーンに沿って推論エラーの意味的な分類（kind）を読む。チェーン上で最初に見つかった分類を採用する） */
function readInferenceErrorKind(error: unknown): string | undefined {
  const seen = new Set<object>();
  let candidate = error;
  while (candidate && typeof candidate === 'object' && !seen.has(candidate)) {
    seen.add(candidate);
    const kind = (candidate as { kind?: unknown }).kind;
    if (typeof kind === 'string') return kind;
    candidate = (candidate as { cause?: unknown }).cause;
  }
  return undefined;
}

/** Only receiving-phase transport failures may resume with settled tool results. （確定済みのツール結果を保ったまま再開してよいのは、受信フェーズでの通信障害だけ） */
// 【補足】cause チェーンを（循環を避けつつ）たどり、
//   - HTTP ステータス 400 以上や、network 以外の kind が 1 つでもあれば即 false、
//   - フェーズが stream_idle（受信が止まった）または接続切断系のコードがあれば再開可能候補、
// として判定する。「要求送信中」の失敗は、応答を受け取り始めていないので再開の対象外。
export function isResumableStreamFailure(error: unknown): boolean {
  const seen = new Set<object>();
  let candidate = error;
  let resumable = false;
  while (candidate && typeof candidate === 'object' && !seen.has(candidate)) {
    seen.add(candidate);
    const value = candidate as {
      code?: unknown;
      phase?: unknown;
      status?: number;
      httpStatus?: number;
      kind?: unknown;
      cause?: unknown;
    };
    // Provider codes may look like socket codes (even without an HTTP status).
    // Explicit failures anywhere in the cause chain outrank those heuristics.
    // （プロバイダーのエラーコードがソケットのコードに見えることがある（HTTP ステータスが無くても）。
    // cause チェーンのどこかに明示的な失敗があれば、そうした推測より優先する）
    if ((value.httpStatus ?? 0) >= 400 || (value.status ?? 0) >= 400)
      return false;
    // 已按语义分类的推理失败不是本地接收中断；network 分类仍可能源于底层连接
    // 中断，交给下面的 code 判定，避免把请求阶段的连接失败当成可续跑。
    // （意味的に分類済みの推論失敗は、ローカルでの受信中断ではない。network 分類は下位の接続切断に
    // 由来する可能性がまだあるので、下のコード判定に任せる。これにより、要求送信段階の接続失敗を
    // 再開可能と誤判定するのを避ける）
    if (value.kind !== undefined && value.kind !== 'network') return false;
    if (
      value.phase === 'stream_idle' ||
      RESUMABLE_STREAM_CODES.includes(String(value.code))
    )
      resumable = true;
    candidate = value.cause;
  }
  return resumable;
}

/**
 * Provider 已判为临时故障时可放行的状态码：网关常把上游过载包成通用 400，
 * 但认证、额度、资源不存在等明确语义的 4xx 仍否决续跑。
 *
 * 日本語
 * プロバイダーがすでに一時的な障害と判定している場合に、通してよいステータスコード。
 * ゲートウェイは上流の過負荷を汎用の 400 に包んで返すことが多いためそれは許すが、
 * 認証・利用枠（クォータ）・リソース不存在など意味の明確な 4xx は、引き続き再開を否決する。
 * 【補足】許可: 400 / 408（タイムアウト）/ 429（レート制限）/ 5xx。
 */
function isTransientEnvelopeStatus(status: number): boolean {
  return status === 400 || status === 408 || status === 429 || status >= 500;
}

// 【補足】途切れた応答ストリームを「続き」として再試行してよいかを判定する。
// retryFetchErrors はユーザー設定（retry-context.ts の getRetryFetchErrors）で、通信系エラーの
// 再試行を許すかどうか。判定手順:
//   1. 中断（Abort）・TLS 証明書エラー・プロトコル上限超過・サーバーがリトライ禁止を指示 → 不可。
//   2. 推論エラーが出力前（before_output）の失敗 → 不可（続ける対象の出力が無い）。
//   3. 出力後（after_output）の server / rate_limited 失敗は「一時的（transient）」とみなす。
//   4. cause チェーンを見て、network 以外の kind（transient なら server/rate_limited は許容）や
//      4xx/5xx（transient なら isTransientEnvelopeStatus は許容）があれば不可。
//      INCOMPLETE_STREAM_CODE（ストリームが完了前に終わった）があれば incomplete とする。
//   5. transient なら可。そうでなければ retryFetchErrors が有効で、incomplete か
//      受信中の通信障害（isResumableStreamFailure）なら可。
export function isContinuableStreamFailure(
  error: unknown,
  retryFetchErrors: boolean,
): boolean {
  if (
    isAbortErrorDeep(error) ||
    isTlsCertificateValidationFailure(error) ||
    isProtocolLimitError(error) ||
    isServerRetryDisabled(error)
  )
    return false;
  const failure = findModelInferenceError(error);
  if (failure?.phase === 'before_output') return false;
  const transient =
    failure?.phase === 'after_output' &&
    (failure.kind === 'server' || failure.kind === 'rate_limited');
  let incomplete = false;
  for (const candidate of collectErrorObjects(error)) {
    const value = candidate as {
      code?: unknown;
      status?: number;
      statusCode?: number;
      httpStatus?: number;
      kind?: unknown;
    };
    if (
      (value.kind !== undefined &&
        value.kind !== 'network' &&
        !(
          transient &&
          (value.kind === 'server' || value.kind === 'rate_limited')
        )) ||
      [value.status, value.statusCode, value.httpStatus].some(
        (status) =>
          status !== undefined &&
          status >= 400 &&
          (!transient || !isTransientEnvelopeStatus(status)),
      )
    )
      return false;
    if (value.code === INCOMPLETE_STREAM_CODE) incomplete = true;
  }
  return (
    transient ||
    (retryFetchErrors && (incomplete || isResumableStreamFailure(error)))
  );
}

/** Short, redacted cause for the model-facing interruption reminder. （モデル向けの中断リマインダーに載せる、短く機密を除いた原因説明） */
// 【補足】エラーの生メッセージ（URL やトークンを含み得る）は使わず、エラーコード・フェーズ・
// 分類・HTTP ステータスから決まった英文を選んで返す。優先順位は上から順。
export function describeStreamInterruption(error: unknown): string {
  const codes = new Set(collectErrorCodes(error));
  if (codes.has(INCOMPLETE_STREAM_CODE))
    return 'the response stream ended before completion';
  if (
    STREAM_READ_TIMEOUT_CODES.some((code) => codes.has(code)) ||
    readExplicitNetworkFailurePhase(error) === 'stream_idle'
  )
    return 'the response read timed out';
  if (CONNECTION_CLOSED_CODES.some((code) => codes.has(code)))
    return 'the upstream connection was closed';
  const kind = readInferenceErrorKind(error);
  if (kind === 'server')
    return 'the upstream service was temporarily unavailable';
  if (kind === 'rate_limited')
    return 'the upstream service was temporarily rate limited';
  const status = getErrorStatus(error);
  if (status === 429)
    return 'the upstream service was temporarily rate limited';
  if (status !== undefined && status >= 500)
    return 'the upstream service was temporarily unavailable';
  return 'a transient request failure occurred';
}
