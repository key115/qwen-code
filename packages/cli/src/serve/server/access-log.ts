/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { performance } from 'node:perf_hooks';
import { context, ROOT_CONTEXT } from '@opentelemetry/api';
import type { Application, Response } from 'express';
import type { DaemonLogContext, DaemonLogger } from '../daemon-logger.js';
import { getDaemonTelemetryInboundTraceId } from './telemetry-context.js';

// 【補足】このファイルの役割: qwen serve の HTTP アクセスログ用 Express ミドルウェア。
// レスポンス完了（'finish' イベント）時にルート・ステータス・所要時間などを DaemonLogger に出す。
// ログの洪水を防ぐため、トークンバケット（token bucket）方式でレート制限し、超過分は
// 件数だけ集計して後で「access logs suppressed」としてまとめて警告する。
// 認証前のゲート（Host 許可リスト、CORS、同一オリジン検査）で拒否したリクエストは、
// 別の小さな予算で数える（下の英語コメント参照）。
// 呼び出し元: packages/cli/src/serve/server.ts の installAccessLogMiddleware(app, daemonLog)。
// 終了時は packages/cli/src/serve/run-qwen-serve.ts が sealAndFlushSuppressed() を呼ぶ。
// 拒否マークは auth.ts / server/self-origin.ts / routes/web-shell-pairing.ts が res.locals に付ける。

// 【補足】パスからセッション ID を抜き出す正規表現。トークンバケットの設定値:
// 通常は最大 60 件まで連続で出せ（BURST）、毎秒 2 件ずつ回復する（REFILL）。
const SESSION_ID_RE = /\/session\/([^/]+)/;
const ACCESS_LOG_BURST = 60;
const ACCESS_LOG_REFILL_PER_SECOND = 2;
// Gate rejects rejected before authentication (Host allowlist, the CORS
// wall, the remote same-origin credential check) draw from a separate,
// smaller budget AND count suppression into a separate accumulator. They
// share this middleware only because the walls moved above it; without the
// split a credential-less host sustaining >2 req/s of rejected traffic
// drains the burst in ~30 s and holds the OPERATOR's own authenticated
// lines suppressed behind the aggregate warning. bearerAuth's 401s are
// deliberately NOT marked: they were charged below the access log
// pre-change too, so a no-Origin flood starves the operator budget exactly
// as before — the split covers only the reject classes this reorder moved.
//
// 日本語
// 認証前に拒否されたゲート拒否（Host 許可リスト、CORS の壁、リモートの同一オリジン認証情報
// チェック）は、別のより小さな予算から消費し、抑制件数も別の集計器に数える。これらがこの
// ミドルウェアを共有しているのは、壁（ゲート）がこれより上（前段）に移動したからにすぎない。
// 分けないと、認証情報を持たないホストが毎秒 2 件超の拒否トラフィックを流し続けるだけで、
// 約 30 秒でバースト予算を使い切り、運用者（OPERATOR）自身の認証済みリクエストのログ行が
// 集計警告の陰に抑制され続けてしまう。bearerAuth の 401 は意図的にマークしていない。
// それらは変更前もアクセスログより下（後段）で課金されていたので、Origin 無しの洪水は以前と
// まったく同じく運用者の予算を枯渇させる — この分割は、今回の並べ替えで移動した拒否種別だけを対象にする。
const ACCESS_LOG_REJECT_BURST = 30;
const ACCESS_LOG_REJECT_REFILL_PER_SECOND = 1;
// 【補足】ログに出す各値の最大バイト数（巨大な URL やヘッダーによるログ肥大化を防ぐ）。
const ROUTE_MAX_BYTES = 2 * 1024;
const SESSION_ID_MAX_BYTES = 256;
const CLIENT_ID_MAX_BYTES = 256;

// 【補足】app.locals にコントローラーを置くときのキー名。
export const ACCESS_LOG_CONTROLLER_LOCAL = 'accessLogController';

/** res.locals key the pre-auth gates set on their reject path. （認証前ゲートが拒否経路で設定する res.locals のキー） */
export const ACCESS_LOG_REJECT_LOCAL = 'accessLogPreAuthReject';

/**
 * res.locals keys an entity that rejects a request with an `{error, code}`
 * body — a route helper's `error()` or app-level middleware such as the
 * Hosted Harness contract gate: without these the access log records the
 * status but never the branch that produced it.
 *
 * 日本語
 * `{error, code}` 形式のボディでリクエストを拒否する主体 — ルートヘルパーの `error()` や、
 * Hosted Harness の契約ゲートのようなアプリレベルのミドルウェア — が使う res.locals のキー。
 * これが無いと、アクセスログはステータスを記録できても、それを生んだ分岐（理由）を記録できない。
 */
export const ACCESS_LOG_ERROR_CODE_LOCAL = 'accessLogErrorCode';
export const ACCESS_LOG_ERROR_REASON_LOCAL = 'accessLogErrorReason';

/**
 * Records the rejecting branch of an `{error, code}` refusal so the access
 * log can attribute every status >= 400: every emitter calls this, never
 * each wires the locals itself.
 *
 * 日本語
 * `{error, code}` 形式の拒否を行った分岐を記録し、アクセスログがステータス 400 以上の全件に
 * 原因を紐付けられるようにする。拒否を出す側はみなこの関数を呼び、各自で locals を直接
 * 配線しないこと。
 * 【補足】呼び出し元の例: packages/cli/src/serve/hosted-harness-contract.ts、sse-occupancy.ts。
 */
export function markAccessLogError(
  res: Response,
  code: string,
  reason?: string,
): void {
  const locals = res.locals as Record<string, unknown> | undefined;
  if (!locals) return;
  locals[ACCESS_LOG_ERROR_CODE_LOCAL] = code;
  if (reason !== undefined) locals[ACCESS_LOG_ERROR_REASON_LOCAL] = reason;
}

// 【補足】シャットダウン時に使う操作。sealAndFlushSuppressed() は以降のログ出力を止め（seal）、
// 溜まっている抑制件数を最後に 1 回だけ警告として書き出す。
export interface AccessLogController {
  sealAndFlushSuppressed(): void;
}

export interface AccessLogAppLocals {
  [ACCESS_LOG_CONTROLLER_LOCAL]?: AccessLogController;
}

// 【補足】抑制したログの件数をステータスクラス別に集計する入れ物。DaemonLogContext を拡張して
// いるので、そのままログのコンテキスト（構造化フィールド）として渡せる。
interface SuppressedCounts extends DaemonLogContext {
  suppressed: number;
  status2xx: number;
  status3xx: number;
  status4xx: number;
  status5xx: number;
  statusOther: number;
}

function emptySuppressedCounts(): SuppressedCounts {
  return {
    suppressed: 0,
    status2xx: 0,
    status3xx: 0,
    status4xx: 0,
    status5xx: 0,
    statusOther: 0,
  };
}

function countSuppressed(counts: SuppressedCounts, status: number): void {
  counts.suppressed += 1;
  if (status >= 200 && status < 300) counts.status2xx += 1;
  else if (status >= 300 && status < 400) counts.status3xx += 1;
  else if (status >= 400 && status < 500) counts.status4xx += 1;
  else if (status >= 500 && status < 600) counts.status5xx += 1;
  else counts.statusOther += 1;
}

// 【補足】req.rawHeaders は [名前, 値, 名前, 値, ...] の平坦な配列（Node の生ヘッダー）。
// 同名ヘッダーが複数あっても最初の 1 つだけを返す（req.headers だと結合されるため、生の値を使う）。
// targetName は小文字で渡す前提。
function firstRawHeader(
  rawHeaders: readonly string[],
  targetName: string,
): string | undefined {
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    if (rawHeaders[i]?.toLowerCase() === targetName) return rawHeaders[i + 1];
  }
  return undefined;
}

// 【補足】文字列を UTF-8 で maxBytes 以下に切り詰める。切り詰めた場合は元のバイト数も返す。
// `(byte & 0xc0) === 0x80` は UTF-8 の継続バイト（マルチバイト文字の 2 バイト目以降）の判定。
// 切断位置が文字の途中にならないよう、継続バイトでなくなるまで後退する。
function truncateUtf8(
  value: string,
  maxBytes: number,
): { value: string; originalBytes?: number } {
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.length <= maxBytes) return { value };
  let end = maxBytes;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return {
    value: bytes.subarray(0, end).toString('utf8'),
    originalBytes: bytes.length,
  };
}

// 【補足】アクセスログミドルウェアを登録し、コントローラーを返す。daemonLog が無い場合は
// ミドルウェアを登録せずコントローラーだけ返す（ログ無効時）。monotonicNow は単調増加時計
// （performance.now()）で、テストで時間を差し替えられるよう引数になっている。
// 【補足】トークンバケット: tokens は残り予算。refill() が経過時間に応じて回復させ（上限 BURST）、
// 1 行出すごとに 1 消費する。1 未満なら出力せず抑制件数として数える。
export function installAccessLogMiddleware(
  app: Application,
  daemonLog: DaemonLogger | undefined,
  monotonicNow: () => number = () => performance.now(),
): AccessLogController {
  let sealed = false;
  let tokens = ACCESS_LOG_BURST;
  let refillBaseline = monotonicNow();
  let rejectTokens = ACCESS_LOG_REJECT_BURST;
  let rejectRefillBaseline = refillBaseline;
  const suppressed = emptySuppressedCounts();
  const suppressedRejects = emptySuppressedCounts();

  // 【補足】Math.max で時計の後退を無視する（負の経過時間で予算が減らないように）。
  const refill = (): void => {
    const now = Math.max(monotonicNow(), refillBaseline);
    tokens = Math.min(
      ACCESS_LOG_BURST,
      tokens + ((now - refillBaseline) / 1_000) * ACCESS_LOG_REFILL_PER_SECOND,
    );
    refillBaseline = now;
  };

  const refillReject = (): void => {
    const now = Math.max(monotonicNow(), rejectRefillBaseline);
    rejectTokens = Math.min(
      ACCESS_LOG_REJECT_BURST,
      rejectTokens +
        ((now - rejectRefillBaseline) / 1_000) *
          ACCESS_LOG_REJECT_REFILL_PER_SECOND,
    );
    rejectRefillBaseline = now;
  };

  // 【補足】抑制件数があれば警告ログとして書き出し、集計をリセットする。
  // context.with(ROOT_CONTEXT, ...) は OpenTelemetry のアクティブコンテキストを空にして実行する。
  // 集計警告が、たまたま処理中だったリクエストのトレース（span）に紐付かないようにするため。
  const flushSuppressed = (counts: SuppressedCounts): boolean => {
    if (!daemonLog || counts.suppressed === 0) return false;
    context.with(ROOT_CONTEXT, () => {
      // Snapshot before reset: the logger may read the bag asynchronously.
      // リセット前にスナップショットを取る（`{ ...counts }` でコピー）。ロガーが値の入れ物を
      // 非同期に読む可能性があるため。
      daemonLog.warn('access logs suppressed', { ...counts });
    });
    Object.assign(counts, emptySuppressedCounts());
    return true;
  };

  const controller: AccessLogController = {
    sealAndFlushSuppressed: () => {
      if (sealed) return;
      sealed = true;
      try {
        flushSuppressed(suppressed);
        flushSuppressed(suppressedRejects);
      } catch {
        // Diagnostic logging must not prevent daemon shutdown.
        // 診断ログの失敗がデーモンのシャットダウンを妨げてはならない。
      }
    },
  };
  (app.locals as AccessLogAppLocals)[ACCESS_LOG_CONTROLLER_LOCAL] = controller;

  if (!daemonLog) return controller;

  // 【補足】本体のミドルウェア。除外対象:
  //   - GET /health と POST .../heartbeat（頻繁なポーリングでログが埋まるのを防ぐ）
  //   - 正常（200）に終わった GET .../events（SSE の長時間接続。完了時のログは不要と判断）
  // ログはレスポンス送信完了（res の 'finish'）時に出すので、ステータスと所要時間が確定している。
  // `const { method, path: reqPath } = req` は分割代入で、path を reqPath という名前で取り出している。
  app.use((req, res, next) => {
    const { method, path: reqPath } = req;
    if (
      (method === 'GET' && reqPath === '/health') ||
      (method === 'POST' && reqPath.endsWith('/heartbeat'))
    ) {
      return next();
    }
    const startMs = monotonicNow();
    res.on('finish', () => {
      try {
        if (sealed) return;
        const status = res.statusCode;
        if (method === 'GET' && reqPath.endsWith('/events') && status === 200) {
          return;
        }
        refill();
        refillReject();
        const isPreAuthReject = Boolean(
          (res.locals as Record<string, unknown> | undefined)?.[
            ACCESS_LOG_REJECT_LOCAL
          ],
        );
        // Select the accumulator and the budget BEFORE flushing: a reject
        // flood must never spend an operator token, not even on the flush.
        // フラッシュより前に集計器と予算を選ぶ。拒否の洪水が運用者用のトークンを、
        // たとえフラッシュのためであっても消費してはならない。
        // 【補足】各予算で: (1) 抑制件数が溜まっていて予算があれば 1 トークン使って集計警告を出す、
        // (2) 予算が尽きていれば今回の行も抑制件数に数えて終了、(3) 予算があれば 1 消費して通常行を出す。
        if (isPreAuthReject) {
          if (suppressedRejects.suppressed > 0 && rejectTokens >= 1) {
            rejectTokens -= 1;
            flushSuppressed(suppressedRejects);
          }
          if (rejectTokens < 1) {
            countSuppressed(suppressedRejects, status);
            return;
          }
          rejectTokens -= 1;
        } else {
          if (suppressed.suppressed > 0 && tokens >= 1) {
            tokens -= 1;
            flushSuppressed(suppressed);
          }
          if (tokens < 1) {
            countSuppressed(suppressed, status);
            return;
          }
          tokens -= 1;
        }

        const route = truncateUtf8(`${method} ${reqPath}`, ROUTE_MAX_BYTES);
        const sessionMatch = reqPath.match(SESSION_ID_RE);
        const sessionId = sessionMatch?.[1]
          ? truncateUtf8(sessionMatch[1], SESSION_ID_MAX_BYTES)
          : undefined;
        const rawClientId = firstRawHeader(req.rawHeaders, 'x-qwen-client-id');
        const clientId = rawClientId
          ? truncateUtf8(rawClientId, CLIENT_ID_MAX_BYTES)
          : undefined;
        // With telemetry on, the daemon request span stamps the trace prefix
        // on this line already; this field covers telemetry-off deployments,
        // where it is the only traceId link between a daemon log line and the
        // caller that sent the traceparent header.
        // テレメトリ有効時は、デーモンのリクエスト span がこの行に既にトレースの接頭辞を付けている。
        // このフィールドはテレメトリ無効の環境向けで、そこではデーモンのログ行と、traceparent
        // ヘッダーを送った呼び出し元とを結ぶ唯一の traceId の手がかりになる。
        const inboundTraceId = getDaemonTelemetryInboundTraceId(res);
        const locals = res.locals as Record<string, unknown> | undefined;
        const errorCode =
          status >= 400 &&
          typeof locals?.[ACCESS_LOG_ERROR_CODE_LOCAL] === 'string'
            ? (locals[ACCESS_LOG_ERROR_CODE_LOCAL] as string)
            : undefined;
        const errorReason =
          status >= 400 &&
          typeof locals?.[ACCESS_LOG_ERROR_REASON_LOCAL] === 'string'
            ? (locals[ACCESS_LOG_ERROR_REASON_LOCAL] as string)
            : undefined;
        // 【補足】構造化ログのフィールドを組み立てる。条件付きスプレッド `...(cond ? {...} : {})` で、
        // 値があるフィールドだけを含める（切り詰めた場合は元のバイト数も添える）。
        // 400 以上は warn、それ未満は info レベルで出す。
        const ctx = {
          route: route.value,
          ...(route.originalBytes
            ? { routeOriginalBytes: route.originalBytes }
            : {}),
          ...(sessionId
            ? {
                sessionId: sessionId.value,
                ...(sessionId.originalBytes
                  ? { sessionIdOriginalBytes: sessionId.originalBytes }
                  : {}),
              }
            : {}),
          ...(clientId
            ? {
                clientId: clientId.value,
                ...(clientId.originalBytes
                  ? { clientIdOriginalBytes: clientId.originalBytes }
                  : {}),
              }
            : {}),
          ...(inboundTraceId ? { traceId: inboundTraceId } : {}),
          ...(errorCode ? { code: errorCode } : {}),
          ...(errorReason ? { reason: errorReason } : {}),
          status,
          durationMs: Math.max(0, Math.round(monotonicNow() - startMs)),
        };
        if (status >= 400) daemonLog.warn('request completed', ctx);
        else daemonLog.info('request completed', ctx);
      } catch {
        // Logging failure must not affect the request.
        // ログ出力の失敗がリクエストに影響してはならない。
      }
    });
    next();
  });

  return controller;
}
