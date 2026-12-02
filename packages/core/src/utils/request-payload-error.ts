/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: モデル生成リクエストが HTTP 413（リクエスト本文が大きすぎる）で
// 拒否されたかを判定し、ユーザー向けの復旧メッセージ定数を提供する。
// 主な呼び出し元: packages/core/src/core/llm-chat.ts の送信時 catch（413 を検知すると
// 一度だけ反応的コンパクション（reactive compaction: 会話履歴の圧縮）を試み、
// それでも駄目なら下記の *_MESSAGE を表示する）。
import { getErrorStatus } from './errors.js';

/**
 * Typed detection of an HTTP 413 request-body overflow for *model
 * generation* requests.
 *
 * This is deliberately separate from `contextLengthError.ts`: that module
 * matches provider token-wording (`context_length_exceeded`, `prompt too
 * long`, ...), but a reverse proxy in front of an OpenAI-compatible
 * endpoint rejects an oversized serialized request with a bare HTTP 413 —
 * often an HTML error page — that matches no token wording (#10380).
 *
 * Equally important, a 413 must NOT be classified globally as context
 * overflow: upload/file endpoints also legitimately return 413. This
 * detector is therefore only consulted on the model-request path
 * (`llm-chat.ts`'s send catch), never in shared error helpers.
 *
 * 日本語
 * *モデル生成*リクエストに対する HTTP 413（リクエスト本文の超過）を型付きで検出する。
 *
 * これは意図的に `contextLengthError.ts` とは分けている。あちらはプロバイダー固有のトークン関連の
 * 文言（`context_length_exceeded`、`prompt too long` など）に一致させるが、OpenAI 互換エンドポイントの
 * 前段にあるリバースプロキシは、シリアライズ後に大きすぎるリクエストを素の HTTP 413
 * （多くは HTML のエラーページ）で拒否し、それはどのトークン文言にも一致しない（#10380）。
 *
 * 同様に重要なのは、413 を全体的にコンテキスト超過と分類してはならないこと: アップロード/ファイル系の
 * エンドポイントも正当に 413 を返す。そのためこの検出器はモデルリクエストの経路
 * （`llm-chat.ts` の送信時 catch）でのみ参照し、共有のエラーヘルパーでは使わない。
 */
export interface RequestPayloadTooLargeInfo {
  // 【補足】isTooLarge: 413 と判定したか。message: 元エラーのメッセージ文字列。
  isTooLarge: boolean;
  message: string;
  /**
   * The HTTP status found by the same cause-aware walk (`findStatus`) that
   * classified the 413, when any level of the chain carries one. Callers
   * copying a status onto a re-thrown error MUST use this instead of a
   * top-level-only lookup, or a cause-wrapped 413 loses its status and
   * downstream status bucketing records unknown (#10380).
   *
   * 日本語
   * 413 の分類に使ったのと同じ cause（原因チェーン）を辿る探索（`findStatus`）で見つかった
   * HTTP ステータス。チェーンのどこかの階層が持っていれば設定される。再送出するエラーに
   * ステータスをコピーする呼び出し側は、最上位だけを見る取得ではなく必ずこれを使うこと。
   * さもないと cause に包まれた 413 がステータスを失い、後段のステータス集計が unknown と記録してしまう（#10380）。
   */
  status?: number;
}

/**
 * Conservative wording fallback for wrapped errors that lost their numeric
 * status. Anchored to the standard HTTP 413 reason phrases (nginx et al.
 * serve "413 Request Entity Too Large", newer specs "Content Too Large")
 * so unrelated messages containing "413" do not match.
 *
 * 日本語
 * 数値ステータスを失ったラップ済みエラーのための、保守的な文言ベースのフォールバック。
 * 標準的な HTTP 413 の理由句（nginx などは "413 Request Entity Too Large"、新しい仕様では
 * "Content Too Large"）に限定しているので、"413" を含むだけの無関係なメッセージには一致しない。
 */
const PAYLOAD_TOO_LARGE_PATTERNS = [
  /\brequest entity too large\b/i,
  /\brequest (?:body|payload|size)\s+(?:is\s+)?too large\b/i,
  /\bpayload too large\b/i,
  /\bcontent too large\b/i,
];

// 【補足】cause チェーンを辿る最大深さ。循環参照（a.cause === b, b.cause === a）でも無限ループしないための上限。
const MAX_CAUSE_DEPTH = 5;

// 【補足】エラー自身 → error.cause → error.cause.cause … の順に HTTP ステータスを探し、
// 最初に見つかったものを返す（Java の Throwable.getCause() を辿るのと同じ発想）。
function findStatus(error: unknown): number | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth++) {
    if (!current || typeof current !== 'object') {
      return undefined;
    }
    const status = getErrorStatus(current);
    if (status !== undefined) {
      return status;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

// 【補足】413 判定の本体。ステータスが 413、またはメッセージが上記パターンに一致すれば isTooLarge=true。
// オブジェクトでない値（文字列が throw された場合など）は常に false 扱い。
export function getRequestPayloadTooLargeInfo(
  error: unknown,
): RequestPayloadTooLargeInfo {
  if (!error || typeof error !== 'object') {
    return {
      isTooLarge: false,
      message: typeof error === 'string' ? error : '',
    };
  }

  const message =
    typeof (error as { message?: unknown }).message === 'string'
      ? ((error as { message?: string }).message as string)
      : String(error);

  const status = findStatus(error);
  const isTooLarge =
    status === 413 ||
    PAYLOAD_TOO_LARGE_PATTERNS.some((pattern) => pattern.test(message));

  return { isTooLarge, message, status };
}

/**
 * Actionable error surfaced when a model request still exceeds the
 * gateway's request-body limit after the one-shot reactive compaction
 * (#10380). Tells the user how to recover instead of repeating a generic
 * failure on every prompt.
 *
 * 日本語
 * 1 回限りの反応的コンパクション（reactive compaction）を行った後でも、モデルリクエストが
 * ゲートウェイのリクエスト本文上限を超えている場合に表示する、対処方法を示すエラー（#10380）。
 * プロンプトのたびに汎用的な失敗を繰り返すのではなく、復旧方法をユーザーに伝える。
 */
export const REQUEST_PAYLOAD_TOO_LARGE_RECOVERY_MESSAGE =
  'Model request exceeds the endpoint request-body limit (HTTP 413) and ' +
  'automatic compaction could not reduce it enough. Start a new session ' +
  '(e.g. /clear) and retry.';

/**
 * Actionable error surfaced when a 413-driven reactive compaction NOOPed:
 * there was no earlier conversation history to compress, so the oversize
 * sits in the current request itself (first-turn prompt/attachments, or
 * system prompt/tools). Starting a new session would reproduce the
 * identical failure — tell the user to reduce the current request instead
 * (#10380).
 *
 * 日本語
 * 413 をきっかけにした反応的コンパクションが何もしなかった（NOOP）場合に表示する、対処方法を示すエラー:
 * 圧縮できる過去の会話履歴が無く、超過の原因は現在のリクエスト自体（初回ターンのプロンプト/添付、
 * またはシステムプロンプト/ツール定義）にある。新しいセッションを始めても同じ失敗が再現するだけなので、
 * 代わりに現在のリクエストを小さくするようユーザーに伝える（#10380）。
 */
export const REQUEST_PAYLOAD_TOO_LARGE_NOOP_MESSAGE =
  'Model request exceeds the endpoint request-body limit (HTTP 413) and ' +
  'there is no earlier conversation history to compress. Reduce the ' +
  'current request (smaller message or smaller/fewer attachments) and ' +
  'retry.';
