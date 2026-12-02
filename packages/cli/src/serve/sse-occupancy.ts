/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: qwen serve の長時間接続ストリーム（SSE と ACP WebSocket）の
// 同時接続数（占有数、occupancy）を数え、上限に達したら新規接続を 503 で拒否する受け入れ制御
// （admission control）を提供する。HTTP リスナーのスロットを長時間占有する接続が増えすぎると、
// 通常の短いリクエストが処理できなくなるのを防ぐ。
// - countSseStream(): 接続を数え、解放関数を返す。
// - checkSseAdmission()/evaluateSseAdmission(): 上限チェック。
// - getSseOccupancy(): 現在値のスナップショット（ステータス API で公開）。
// 呼び出し元: routes/sse-events.ts、routes/session.ts、routes/session-agents.ts、
// acp-http/index.ts（WS アップグレード時は evaluateSseAdmission を直接使用）、
// workspace-generation.ts、hosted-harness-session/observation-routes.ts、server.ts、run-qwen-serve.ts。

import type { Request, Response } from 'express';
import { writeStderrLine } from '../utils/stdioHelpers.js';
import type { DaemonLogger } from './daemon-logger.js';
import type { SseAdmissionCaps } from './daemon-status.js';
import {
  listenerIdentityOf,
  type ListenerKind,
} from './local-control/listener-identity.js';
import { markAccessLogError } from './server/access-log.js';

/**
 * Long-lived stream surfaces that pin one HTTP listener slot per connection
 * (issue #17554). `restEvents` is the original `GET /session/:id/events`
 * stream; the rest were invisible to the SSE occupancy gauge and admission
 * cap before this module unified them. `acpWs` is not SSE, but a WebSocket
 * connection pins a listener slot exactly like a stream, so it counts here
 * too — the gauge measures slots, not frames.
 *
 * 日本語
 * 接続ごとに HTTP リスナーのスロットを 1 つ占有し続ける長時間ストリームの種類（issue #17554）。
 * `restEvents` は元からある `GET /session/:id/events` のストリーム。それ以外は、このモジュールが
 * 統合するまで SSE 占有ゲージと受け入れ上限から見えていなかった。`acpWs` は SSE ではないが、
 * WebSocket 接続もストリームとまったく同じようにリスナーのスロットを占有するのでここで数える —
 * ゲージが測るのはフレームではなくスロットである。
 */
export type SseStreamSurface =
  | 'restEvents'
  | 'agentEvents'
  | 'generation'
  | 'artifactLibrary'
  | 'hostedEvents'
  | 'acpSse'
  | 'acpWs';

// 【補足】占有数のスナップショット。`Record<K, V>` は K の全キーを持つ辞書型（Java の
// EnumMap<K, Integer> に近い）。
export interface StreamOccupancySnapshot {
  total: number;
  bySurface: Record<SseStreamSurface, number>;
  byListener: Record<ListenerKind, number>;
}

// Module-level state, matching the placement of the `activeSseCount` this
// module generalizes: direct embeds in one process share the counters, and
// tests assert before/after deltas.
// モジュールレベルの状態。このモジュールが一般化した元の `activeSseCount` と同じ置き場所にしている:
// 1 プロセス内に直接埋め込まれた複数のサーバーはカウンターを共有し、テストは前後の差分を検証する。
// 【補足】ES モジュールの最上位変数はプロセス内でシングルトン（Java の static フィールドに相当）。
const bySurface: Record<SseStreamSurface, number> = {
  restEvents: 0,
  agentEvents: 0,
  generation: 0,
  artifactLibrary: 0,
  hostedEvents: 0,
  acpSse: 0,
  acpWs: 0,
};
const byListener: Record<ListenerKind, number> = {
  primary: 0,
  'local-control': 0,
  'remote-access': 0,
};
let total = 0;

// 【補足】現在の占有数のコピーを返す（スプレッド `{ ...x }` で複製し、呼び出し側から内部状態を変更できなくする）。
export function getSseOccupancy(): StreamOccupancySnapshot {
  return {
    total,
    bySurface: { ...bySurface },
    byListener: { ...byListener },
  };
}

export function getSurfaceCount(surface: SseStreamSurface): number {
  return bySurface[surface];
}

// 【補足】拒否の詳細。scope は daemon（デーモン全体の合計上限）か listener（そのリスナー個別の上限）か。
export interface SseAdmissionRefusal {
  listener: ListenerKind;
  scope: 'daemon' | 'listener';
  active: number;
  limit: number;
}

/**
 * Pure admission decision shared by the HTTP gate and the WS upgrade gate
 * (which has no Express response to refuse on). Returns the refusal details
 * when the stream must be shed, `undefined` when it may proceed. Checks the
 * daemon-wide aggregate cap first, then the arriving listener's clamp, so
 * the pairing listeners keep the same short-request headroom guarantee as
 * the primary listener.
 *
 * No reservation is taken (same window as the original REST cap): concurrent
 * handshakes already past this point can overshoot the cap by the number of
 * in-flight admissions. The listener's `maxConnections` remains the hard
 * backstop; the cap's job is to stop gradual accumulation from consuming the
 * headroom, which a reservation-free check does.
 *
 * 日本語
 * HTTP の受け入れ判定と WS アップグレードの受け入れ判定（こちらは拒否に使える Express の
 * レスポンスを持たない）で共有する、副作用のない判定処理。ストリームを切り捨てるべきときは
 * 拒否の詳細を、続行してよいときは `undefined` を返す。まずデーモン全体の合計上限を確認し、
 * 次に到着したリスナー個別の上限を確認する。これによりペアリング用リスナーも、プライマリ
 * リスナーと同じ「短いリクエスト用の余裕（headroom）」の保証を保てる。
 *
 * 予約は取らない（元の REST の上限と同じ時間窓）: この時点を既に通過した同時ハンドシェイクは、
 * 処理中の受け入れ数の分だけ上限を超えうる。最終的な歯止めはリスナーの `maxConnections` であり、
 * この上限の役割は徐々に積み重なる接続が余裕を食い潰すのを止めることで、それは予約なしの確認で
 * 十分果たせる。
 */
export function evaluateSseAdmission(
  listener: ListenerKind,
  caps: SseAdmissionCaps | undefined,
): SseAdmissionRefusal | undefined {
  if (!caps) return undefined;
  if (caps.aggregate !== undefined && total >= caps.aggregate) {
    return { listener, scope: 'daemon', active: total, limit: caps.aggregate };
  }
  const listenerCap = caps.byListener[listener];
  if (listenerCap !== undefined && byListener[listener] >= listenerCap) {
    return {
      listener,
      scope: 'listener',
      active: byListener[listener],
      limit: listenerCap,
    };
  }
  return undefined;
}

export interface SseAdmissionCheck {
  surface: SseStreamSurface;
  req: Request;
  res: Response;
  /** Absent caps (direct embeds / unit fixtures) mean unlimited. （caps が無い場合（直接埋め込みやユニットテスト用の構成）は無制限。） */
  caps: SseAdmissionCaps | undefined;
  daemonLog?: DaemonLogger;
  /** Extra structured-log context, e.g. the REST route's `sessionId`. （構造化ログに加える追加情報。例: REST ルートの `sessionId`。） */
  logContext?: Record<string, unknown>;
}

/**
 * Admission gate shared by every HTTP stream surface. Returns `true` when
 * the stream may proceed; on saturation it sends the `503 + Retry-After: 5`
 * refusal itself and returns `false`.
 *
 * 日本語
 * すべての HTTP ストリームで共有する受け入れゲート。ストリームを続行してよければ `true` を返す。
 * 飽和している場合は自ら `503 + Retry-After: 5` の拒否応答を送り、`false` を返す。
 *
 * 【補足】listenerIdentityOf(req) で、リクエストがどのリスナー（primary / local-control /
 * remote-access）に届いたかを判定している。
 */
export function checkSseAdmission(check: SseAdmissionCheck): boolean {
  const { surface, req, res, caps, daemonLog, logContext } = check;
  const refusal = evaluateSseAdmission(listenerIdentityOf(req).kind, caps);
  if (!refusal) return true;
  refuseSseAdmission(res, { surface, ...refusal, daemonLog, logContext });
  return false;
}

// 【補足】拒否応答を送る。ログ出力（デーモンロガーがあれば構造化ログ、無ければ stderr）→
// アクセスログへのエラー付与 → 503 + Retry-After ヘッダー + JSON 本文、の順。
function refuseSseAdmission(
  res: Response,
  refusal: SseAdmissionRefusal & {
    surface: SseStreamSurface;
    daemonLog?: DaemonLogger;
    logContext?: Record<string, unknown>;
  },
): void {
  const { surface, listener, scope, active, limit, daemonLog, logContext } =
    refusal;
  try {
    if (daemonLog) {
      daemonLog.warn('SSE connection limit reached', {
        surface,
        listener,
        scope,
        activeSseCount: active,
        limit,
        ...logContext,
      });
    } else {
      writeStderrLine(
        `qwen serve: SSE connection limit reached ` +
          `(active=${active}, limit=${limit}); ` +
          `rejecting new SSE client with 503`,
      );
    }
  } catch {
    // Diagnostics must not interfere with the rejection.
    // 診断出力（ログ）の失敗が拒否処理の邪魔をしてはならない。
  }
  // Attribute the refusal in the access log (the {error, code} convention).
  // The ACP WS refusal writes the raw socket pre-upgrade and has no access
  // log line, so this one call covers every HTTP surface.
  // アクセスログに拒否の理由を記録する（{error, code} の慣例）。ACP WS の拒否はアップグレード前に
  // 生ソケットへ書き込み、アクセスログ行を持たないので、この 1 回の呼び出しで全 HTTP 面をカバーする。
  markAccessLogError(res, 'sse_connection_limit_exceeded', scope);
  res.setHeader('Retry-After', '5');
  res.status(503).json({
    error:
      `Daemon SSE connection limit reached (${active}/${limit}). ` +
      `Retry after the Retry-After interval.`,
    code: 'sse_connection_limit_exceeded',
    limit,
    active,
    scope,
    ...(scope === 'listener' ? { listener } : {}),
  });
}

/**
 * Count one open stream against the shared occupancy. Returns an idempotent
 * `release()`. When `res` is provided the release is also hooked on
 * `res.once('close')` so the slot frees on every teardown path without
 * threading a release call through each surface's cleanup. Every HTTP
 * surface passes `res`; the REST events route additionally releases
 * explicitly in its `finalize` (idempotent, so the double path is safe) —
 * the explicit release keeps its counting timing, the close hook backstops
 * a client abort whose 'close' fired before the route's own listeners
 * registered.
 *
 * 日本語
 * 開いたストリーム 1 本を共有の占有数に計上する。冪等な `release()` を返す。`res` が渡された場合は
 * `res.once('close')` にも release を登録するので、各ストリームの後始末処理に release 呼び出しを
 * 通さなくても、どの終了経路でもスロットが解放される。すべての HTTP 面は `res` を渡す。REST の
 * events ルートはさらに自身の `finalize` で明示的に解放する（冪等なので二重経路でも安全）—
 * 明示的な解放は従来の計数タイミングを保ち、close フックは、ルート自身のリスナー登録より前に
 * 'close' が発火したクライアント中断の場合の保険となる。
 *
 * 【補足】WS（acpWs）では res を渡さず、呼び出し側（acp-http/index.ts）が WS の 'close' 時に
 * 返された release() を呼ぶ。
 */
export function countSseStream(
  surface: SseStreamSurface,
  req: Request,
  res?: Response,
): () => void {
  const listener = listenerIdentityOf(req).kind;
  bySurface[surface] += 1;
  byListener[listener] += 1;
  total += 1;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    bySurface[surface] -= 1;
    byListener[listener] -= 1;
    total -= 1;
  };
  if (res) {
    res.once('close', release);
    // 'close' already fired before registration (socket died between the
    // handshake and the count): release now instead of leaking the slot.
    // 登録前に 'close' が既に発火していた（ハンドシェイクから計上までの間にソケットが切れた）場合は、
    // スロットをリークさせずに今すぐ解放する。
    if (res.destroyed) release();
  }
  return release;
}
