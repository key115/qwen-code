/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: hosted-harness セッションの各 HTTP ルート（./*-routes.ts、./turn.ts、
// ./session-open.ts など）が共通で使う小さなヘルパー群。
//   - エラー応答の統一形式（error / recoveryDeclined / ordinaryAuthorizationError）
//   - リクエストからセッションを引き当てる本人確認（identity: X-Qwen-Client-Id ヘッダーの照合）
//   - セッションストア（Session store）の失敗を名前付きの理由へ分類（namedStoreFailure）・整形（describeManagedError）
//   - ターンが「busy」で拒否された理由の特定（hostedTurnBusyReason）
//   - ジャーナルへ追記する ChatRecord の生成（record）
// ルーティング自体は持たず、純粋な関数だけを export する。Express の Request/Response を直接受け取る
// 関数がある点で、Java でいう Servlet のユーティリティクラスに近い。
import {
  type ManagedSessionLifecycleAuthority,
  ManagedSessionStoreHttpError,
  ManagedSessionStoreTransportError,
} from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import type { HarnessRunAuthorization } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-checkpoint.js';
import {
  ManagedSessionAppendUnsettledError,
  ManagedSessionJournalFencedError,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import type { Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { sanitizeDaemonLogLine } from '../../utils/stdioHelpers.js';
import type { HostedRecoveryDeclineReason } from '../hosted-runtime-recovery.js';
import type { HostedRefusalReason } from '../hosted-tool-approval.js';
import { markAccessLogError } from '../server/access-log.js';
import type { HostedSession } from './session-state.js';

// 【補足】クライアント ID（X-Qwen-Client-Id ヘッダー）に許す文字種と長さ（1〜128 文字）。
// `u` フラグは Unicode モードの正規表現。
const CLIENT = /^[A-Za-z0-9._:-]{1,128}$/u;

/**
 * The wedge family #13800 names: a turn that dies against its Session store
 * ends with a named, caller-visible reason, never a silent freeze. Only
 * transport and server-5xx failures reclassify: per-Session refusals
 * (writer conflicts, recovery blocks) keep their own names. A bounded
 * tenant-guard wait is not an outage either — the store answered it
 * promptly with a retryable contention refusal — so it stays unattributed
 * rather than naming the store unavailable. A stopped writer reads as
 * unattributed here; `blockRecovery` keeps the name it already carries.
 *
 * 日本語
 * #13800 が挙げる「固まり（wedge）」の系統: Session store に対して失敗したターンは、黙って停止する
 * のではなく、呼び出し側から見える名前付きの理由で終わる。再分類するのはトランスポート失敗と
 * サーバー 5xx 失敗だけで、セッション単位の拒否（書き込み権の競合、リカバリーのブロック）は
 * それぞれの名前を保つ。上限付きのテナントガード待ち（tenant-guard wait）も障害ではない
 * （ストアは再試行可能な競合拒否としてすぐ応答している）ので、ストア停止とは名付けず無分類のままにする。
 * 停止した writer（writes stopped）もここでは無分類として扱う。`blockRecovery` はすでに持っている名前を保つ。
 *
 * 【補足】戻り値が 'managed_session_store_unavailable' のとき、呼び出し側（./turn.ts、./takeover-routes.ts、
 * ./session-open.ts、./turn-cancellation.ts）はそれをターン終了理由や拒否理由として使う。
 * undefined は「ストア障害とは判定しない」の意味。
 */
export function namedStoreFailure(cause: unknown): string | undefined {
  if (
    cause instanceof ManagedSessionAppendUnsettledError ||
    cause instanceof ManagedSessionJournalFencedError ||
    cause instanceof ManagedSessionStoreTransportError ||
    (cause instanceof ManagedSessionStoreHttpError &&
      cause.status >= 500 &&
      cause.remoteCode !== 'tenant_guard_contended')
  ) {
    return 'managed_session_store_unavailable';
  }
  return undefined;
}

/**
 * Renders a store refusal with its stable status, remote code, refusing
 * route and any writer-vs-store-head pairing captured at the refusal
 * (review #14522): the store's public refusal text is shared across
 * server predicates, so the printable error has to name which operation
 * with which grant was refused (a grant never re-acquired vs one the
 * store already judged superseded).
 *
 * 日本語
 * ストアの拒否を、安定したステータス、リモートコード、拒否したルート、および拒否時点で捕捉した
 * 「writer 対 ストア先頭（store head）」の組（レビュー #14522）とともに文字列化する。ストアが公開する
 * 拒否文はサーバー側の複数の判定で共有されているため、出力されるエラーには「どの操作が、どの
 * 許可（grant）で拒否されたか」（再取得されていない grant か、ストアが既に置き換え済みと判定した grant か）
 * を明記する必要がある。
 *
 * 【補足】処理手順:
 *   1. cause から `.cause` を辿り、最初に見つかった ManagedSessionStoreHttpError を探す
 *      （Java の例外チェーン getCause() を辿るのと同じ）。
 *   2. 見つからなければ String(cause) をそのまま返す。
 *   3. 見つかれば "元のメッセージ (status=… code=… route=… [writer-context: …])" 形式で返す。
 *      `...(cond ? [] : [x])` は条件付きで配列要素を追加するスプレッド構文の定番パターン。
 * 主にログ（stderr）出力用で、./turn.ts と ./takeover-routes.ts から呼ばれる。
 */
export function describeManagedError(cause: unknown): string {
  let store: ManagedSessionStoreHttpError | undefined;
  for (
    let current: unknown = cause;
    current instanceof Error;
    current = (current as Error & { cause?: unknown }).cause
  ) {
    if (current instanceof ManagedSessionStoreHttpError) {
      store = current;
      break;
    }
  }
  if (store === undefined) return String(cause);
  const details = [
    `status=${store.status}`,
    `code=${store.remoteCode}`,
    ...(store.route === undefined ? [] : [`route=${store.route}`]),
    ...(store.writerRefusalContext === undefined
      ? []
      : [`[writer-context: ${store.writerRefusalContext}]`]),
  ];
  return `${String(cause)} (${details.join(' ')})`;
}

// 【補足】unknown な値が「プレーンなオブジェクト」（null でも配列でもない object）なら
// Record<string, unknown> として返し、そうでなければ null を返す。JSON リクエストボディの
// 安全な取り出しに各ルートで使われる。Record<K, V> は Java の Map<K, V> に相当する型。
export function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

// 【補足】リクエストボディ中のライフサイクル権限（lifecycle authority）を厳密に検証して取り出す。
// 形は { operationId, claimGeneration } のちょうど 2 キーのみ（キーを sort して結合した文字列で
// 余計なキーが無いことを確認）。operationId は 1〜128 文字の安全な文字種、claimGeneration は 1 以上の
// 安全な整数でなければ例外を投げる。値が undefined（未指定）なら undefined を返す（権限なしの通常要求）。
// 呼び出し元: ./lifecycle-routes.ts（authority フィールド）、./session-open.ts（lifecycleAuthority フィールド）。
// 呼び出し側は例外を 400 応答（invalid_hosted_lifecycle_authority 等）に変換する。
export function lifecycleAuthority(
  value: unknown,
): ManagedSessionLifecycleAuthority | undefined {
  if (value === undefined) return undefined;
  const fields = object(value);
  if (
    !fields ||
    Object.keys(fields).sort().join(',') !== 'claimGeneration,operationId' ||
    typeof fields['operationId'] !== 'string' ||
    !/^[A-Za-z0-9._:-]{1,128}$/u.test(fields['operationId']) ||
    !Number.isSafeInteger(fields['claimGeneration']) ||
    (fields['claimGeneration'] as number) < 1
  )
    throw new Error('Invalid lifecycle authority.');
  return {
    operationId: fields['operationId'],
    claimGeneration: fields['claimGeneration'] as number,
  };
}

// 【補足】統一形式のエラー JSON を返す。{ error, code, reason?, message? } の形で、error と code は
// 同じ値（互換性のため両方返していると思われる【推測】）。先に markAccessLogError() でアクセスログ用に
// コードと理由を res.locals へ記録しておくので、アクセスログに拒否理由が残る。
// reason は閉じた語彙（HostedRefusalReason のユニオン型）に限定される。
export function error(
  res: Response,
  status: number,
  code: string,
  reason?: HostedRefusalReason,
  message?: string,
): void {
  markAccessLogError(res, code, reason);
  res.status(status).json({
    error: code,
    code,
    ...(reason === undefined ? {} : { reason }),
    ...(message === undefined ? {} : { message }),
  });
}

/**
 * Names the first predicate of a turn-busy gate that fired, so its refusals
 * are attributable: a stopped writer admits no retry at all, a blocked
 * Session never recovers alone, an inactive Activation needs re-acquiring,
 * and pending MCP or Hook operations settle and retry clean. Call it only
 * after one of the predicates is known true.
 *
 * 日本語
 * ターン busy ゲートのどの判定が最初に成立したかを名前で返し、拒否の原因を特定できるようにする:
 * writer が停止していればいかなる再試行も受け付けない、ブロックされた Session は自力では回復しない、
 * 非アクティブな Activation は再取得が必要、保留中の MCP または Hook の操作は落ち着けば
 * クリーンに再試行できる。いずれかの判定が真だと分かった後でのみ呼ぶこと。
 *
 * 【補足】判定順が優先順位になっている。どれにも当てはまらなければ最後の 'hook_operations_pending'
 * を返すため、「busy と分かった後でのみ呼ぶ」前提が重要（そうでないと誤った理由を返す）。
 * `?.` はオプショナルチェーン（null/undefined なら評価を打ち切り undefined になる）。
 */
export function hostedTurnBusyReason(
  session: HostedSession,
): HostedRefusalReason {
  if (session.managed.authority.writesStopped) return 'writes_stopped';
  if (session.blocked) return 'turn_blocked';
  if (session.managed.authority.currentActivation?.phase !== 'active')
    return 'activation_inactive';
  if (session.mcp?.hasPendingOperations()) return 'mcp_operations_pending';
  return 'hook_operations_pending';
}

/**
 * Renders the sub-cause of an unusable run authorization for stderr: the
 * five-way blocked reason plus, when core recorded one, the specific message.
 * The response body's reason stays inside the closed refusal vocabulary. The
 * message is Store-influenced free text, so it is stripped and capped like
 * the load gate's other single-line tags.
 *
 * 日本語
 * 使用できない実行許可（run authorization）の副原因を stderr 用に文字列化する: 5 通りのブロック理由と、
 * core が記録していればその具体的なメッセージ。レスポンスボディの reason は閉じた拒否語彙の中に留める。
 * メッセージはストアの影響を受ける自由文なので、ロードゲートの他の 1 行タグと同様に
 * サニタイズ（制御文字除去）し長さを制限する。
 *
 * 【補足】引数型の `Exclude<Union, { status: 'runnable' }>` は「ユニオン型から runnable の場合を除いた型」。
 * つまり実行可能でない許可だけを受け取ることを型で保証している。呼び出し元は ./takeover-routes.ts。
 */
export function harnessAuthorizationDetail(
  authorization: Exclude<HarnessRunAuthorization, { status: 'runnable' }>,
): string {
  if (authorization.status !== 'blocked') return authorization.status;
  return authorization.message === undefined
    ? authorization.reason
    : `${authorization.reason}: ${sanitizeDaemonLogLine(authorization.message)}`;
}

/** The fence codes a close in flight raises under either lifecycle
 * protocol: the v1 lifecycle fence or the v2 claim fence (files-on-v2).
 * Shared by ordinaryAuthorizationError and the children/operations claim
 * gate so the two cannot drift apart.
 *
 * 日本語
 * どちらのライフサイクルプロトコルでも、進行中の close が発生させるフェンス（fence）コード:
 * v1 のライフサイクルフェンス、または v2 の claim フェンス（files-on-v2）。
 * ordinaryAuthorizationError と children/operations の claim ゲートで共有し、両者がずれないようにする。
 * 【補足】ここでの「フェンス」は、close 処理中のセッションへ新たな操作を入れないための排他の仕組み。 */
export function isLifecycleFenceRemoteCode(code: unknown): boolean {
  return (
    code === 'managed_session_lifecycle_active' ||
    code === 'workspace_lifecycle_claim_fenced'
  );
}

// 【補足】通常の（ライフサイクル権限を持たない）実行許可取得が失敗したときの応答を決める。
// close 進行中によるフェンスなら 409 hosted_lifecycle_operation_active、それ以外は
// 503 hosted_execution_authorization_unavailable（ストア側の一時的な問題として扱う）。
// 呼び出し元: ./lifecycle-routes.ts、./session-open.ts。
export function ordinaryAuthorizationError(
  res: Response,
  cause: unknown,
): void {
  // A close in flight fences ordinary admission under either protocol:
  // the v1 lifecycle fence or the v2 claim fence (files-on-v2). Both are
  // conflicts that retry cannot clear until the close finishes.
  // close 進行中は、どちらのプロトコルでも通常の受け付けがフェンスされる: v1 のライフサイクル
  // フェンス、または v2 の claim フェンス（files-on-v2）。いずれも close が終わるまで再試行では
  // 解消しない競合（409）である。
  if (
    cause instanceof ManagedSessionStoreHttpError &&
    cause.status === 409 &&
    isLifecycleFenceRemoteCode(cause.remoteCode)
  )
    return error(res, 409, 'hosted_lifecycle_operation_active');
  error(res, 503, 'hosted_execution_authorization_unavailable');
}

/** A takeover refusal that cannot change under retry: distinct from
 * `hosted_turn_recovery_required`, which stays retriable.
 *
 * 日本語
 * 再試行しても結果が変わらない引き継ぎ（takeover）の拒否。再試行可能なままの
 * `hosted_turn_recovery_required` とは区別される。
 * 【補足】呼び出し元は ./session-open.ts。reason は HostedRecoveryDeclineReason（hosted-runtime-recovery.ts）。 */
export function recoveryDeclined(
  res: Response,
  reason: HostedRecoveryDeclineReason,
): void {
  // Its reason vocabulary is separate, so it marks the locals itself rather
  // than routing through error()'s HostedRefusalReason parameter.
  // この拒否は理由の語彙が別なので、error() の HostedRefusalReason 引数を経由せず、
  // アクセスログ用の locals を自分で記録する。
  markAccessLogError(res, 'hosted_turn_recovery_declined', reason);
  res.status(409).json({
    error: 'hosted_turn_recovery_declined',
    code: 'hosted_turn_recovery_declined',
    reason,
  });
}

// 【補足】リクエストの :id パスパラメータでセッションを引き、X-Qwen-Client-Id ヘッダーが
// セッションを開いたクライアントの ID と一致する場合だけ返す（他クライアントからの操作を防ぐ簡易な本人確認）。
// 一致しない・形式不正・セッション無しはすべて undefined となり、呼び出し側は通常 404 を返す
// （存在するかどうかを漏らさないためと思われる【推測】）。
// allowMissingClientId=true のときはヘッダーが無ければ照合を省略する（ヘッダーがあれば照合する）。
// 主な呼び出し元: ./observation-routes.ts、./event-ingest.ts、./automation-routes.ts、./lifecycle-routes.ts など。
export function identity(
  req: Request,
  sessions: Map<string, HostedSession>,
  allowMissingClientId = false,
): HostedSession | undefined {
  const session = sessions.get(req.params['id']);
  const clientId = req.get('X-Qwen-Client-Id');
  if (allowMissingClientId && !clientId) return session;
  return session &&
    clientId &&
    CLIENT.test(clientId) &&
    clientId === session.clientId
    ? session
    : undefined;
}

// 【補足】セッションのジャーナル（会話記録）へ追記する ChatRecord を 1 件生成する。
// uuid は新規採番、parentUuid で直前の記録とつないで会話のツリー（連鎖）を作る。
// timestamp は ISO 8601、cwd はセッションの作業ディレクトリ、version は 'hosted-harness/1' 固定。
// 最後の `...fields` で呼び出し側の個別フィールド（message、toolCallResult 等）を上書き・追加する。
// Partial<ChatRecord> は「ChatRecord の全プロパティを省略可能にした型」。
export function record(
  session: HostedSession,
  sessionId: string,
  type: ChatRecord['type'],
  parentUuid: string | null,
  fields: Partial<ChatRecord>,
): ChatRecord {
  return {
    uuid: randomUUID(),
    parentUuid,
    sessionId,
    timestamp: new Date().toISOString(),
    type,
    cwd: session.cwd,
    version: 'hosted-harness/1',
    ...fields,
  };
}
