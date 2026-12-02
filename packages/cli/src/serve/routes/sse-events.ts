/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve`（デーモン）の REST 版イベント購読ルート
// `GET /session/:id/events` を登録する。セッションのブリッジイベント（BridgeEvent: モデル出力、
// ツール呼び出し、状態変化など）を Server-Sent Events（SSE）形式でクライアント（Web Shell や SDK）へ配信する。
// 主な責務:
// 1. 接続受け入れ制御（admission cap）と購読上限（429）によるデーモン保護
// 2. Last-Event-ID / エポック（epoch）を使った再接続時のイベント再送（resume）
// 3. 背圧（backpressure: 送信バッファ満杯）を考慮した直列書き込みと 15 秒ごとのハートビート
// 4. 書き込みが詰まったクライアントを強制切断する「writer-stall reaper」
// 5. 接続のライフサイクル（開始・終了理由・遅延など）のログ／テレメトリ送出
// 登録元: packages/cli/src/serve/server.ts の registerSseEventsRoutes(app, {...}) 呼び出し。
// getActiveSseCount() は server.ts と run-qwen-serve.ts からデーモン状態表示・停止判定に使われる。
// 受信側の SSE パーサは packages/sdk-typescript/src/daemon/sse.ts。

import { randomUUID } from 'node:crypto';
import type { Socket } from 'node:net';
import { performance } from 'node:perf_hooks';
import {
  addDaemonRequestAttribute,
  captureDaemonTelemetryContext,
  emitDaemonLog,
  runWithDaemonTelemetryContext,
} from '@qwen-code/qwen-code-core';
import { mapDomainErrorToErrorKind } from '@qwen-code/acp-bridge';
import type { Application, Response } from 'express';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import type { ConversationRuntimeActivityGate } from '../conversations/conversation-runtime-activity.js';
import type { DaemonLogger } from '../daemon-logger.js';
import {
  SubscriberLimitExceededError,
  type BridgeEvent,
  type EventBusSubscriberDiagnostic,
} from '@qwen-code/acp-bridge/eventBus';
import {
  errorMessage,
  type SendBridgeError,
} from '../server/error-response.js';
import {
  CLIENT_ID_RE,
  MAX_CLIENT_ID_LENGTH,
  parseLastEventId,
  parseMaxQueuedQuery,
} from '../server/request-helpers.js';
import { parseEventEpochHeader } from '../sse-last-event-id.js';
import { omitSkillDetailsForSdkSurface } from '../skill-details-redaction.js';
import { redactWorkflowsFromAvailableCommandsEvent } from '../workflow-session-gate.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import { isInternalWorkspaceRuntime } from '../workspace-runtime-visibility.js';
import type { ResolveSubagentSessionRuntime } from './session.js';
import { requireSessionRuntime } from './session-runtime.js';
import {
  parseVirtualSubagentSessionId,
  type VirtualSubagentSessions,
} from '../virtual-subagent-sessions.js';

// The writer-stall budget constant/resolver live in daemon-status.ts so
// status surfaces can report the effective budget without importing route
// code; re-exported here for the route's callers and tests.
//
// 日本語
// 書き込み停滞（writer-stall）の時間予算の定数と解決関数は daemon-status.ts に置かれている。
// これにより状態表示側はルートのコードを import せずに有効な予算値を報告できる。
// ここではルートの呼び出し元やテストのために再エクスポートしている。
import {
  resolveWriterIdleBudgetMs,
  type SseAdmissionCaps,
} from '../daemon-status.js';
export {
  DEFAULT_WRITER_IDLE_TIMEOUT_MS,
  resolveWriterIdleBudgetMs,
} from '../daemon-status.js';
import {
  checkSseAdmission,
  countSseStream,
  getSurfaceCount,
} from '../sse-occupancy.js';

// 【補足】ストリームごとに発行する UUID を返すレスポンスヘッダー名。クライアントは再接続時に
// previousStreamId クエリとして送り返し、ログ上で接続の連続性を追跡できるようにする。
const SSE_STREAM_ID_HEADER = 'X-Qwen-SSE-Stream-Id';
// Keep in sync with the REST transport's response-header validator.
// REST トランスポート側のレスポンスヘッダー検証（正規表現）と常に一致させること。
const SSE_STREAM_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// 【補足】クライアントが申告する「接続理由」の許可リスト。`as const` で文字列リテラルの読み取り専用タプルにし、
// 下の `(typeof SSE_CONNECT_REASONS)[number]` で 'initial' | 'resume' | ... のユニオン型を自動生成している
// （Java の enum に近い役割を、配列 1 つから型と実行時の値の両方として得る TypeScript の定番パターン）。
const SSE_CONNECT_REASONS = [
  'initial',
  'resume',
  'prompt_restart',
  'stream_end',
  'transport_error',
  'state_resync',
  'unknown',
] as const;
const SSE_CONNECT_REASON_SET: ReadonlySet<string> = new Set(
  SSE_CONNECT_REASONS,
);

type SseConnectReason = (typeof SSE_CONNECT_REASONS)[number];

// 【補足】ストリームが閉じた理由（テレメトリ・ログ用）。finalize() で closeReason → terminalCandidate →
// 'client_disconnect' の順に決まる。
type SseCloseReason =
  | 'writer_idle_timeout'
  | 'socket_error'
  | 'iterator_error'
  | 'event_bus_evicted'
  | 'session_terminal'
  | 'source_complete'
  | 'client_disconnect';

function parseSseConnectReason(raw: unknown): SseConnectReason {
  return typeof raw === 'string' && SSE_CONNECT_REASON_SET.has(raw)
    ? (raw as SseConnectReason)
    : 'unknown';
}

function parsePreviousSseStreamId(raw: unknown): string | undefined {
  return typeof raw === 'string' && SSE_STREAM_ID_RE.test(raw)
    ? raw.toLowerCase()
    : undefined;
}

function parseSseClientId(raw: unknown): string | undefined {
  // Observability hints are best-effort and must not reject an SSE handshake.
  // 観測用のヒントはベストエフォートであり、不正値でも SSE のハンドシェイクを拒否してはならない（無視するだけ）。
  return typeof raw === 'string' &&
    raw.length > 0 &&
    raw.length <= MAX_CLIENT_ID_LENGTH &&
    CLIENT_ID_RE.test(raw)
    ? raw
    : undefined;
}

// 【補足】クライアント由来の文字列をログに安全に書けるよう整形する。最大 128 コードポイントに切り詰め、
// 制御文字・行区切り（U+2028/2029）・双方向テキスト制御文字（U+202A〜202E, U+2066〜2069）を空白に置換する。
// ログ偽装（改行注入）や表示上の文字列並べ替え攻撃（Trojan Source 型）を防ぐためのセキュリティ対策。
// Array.from() を使うのはサロゲートペア（絵文字など）を 1 文字として扱うため。
function boundedDiagnosticString(value: string): string {
  return Array.from(value.slice(0, 256))
    .slice(0, 128)
    .map((character) => {
      const codePoint = character.codePointAt(0) ?? 0;
      return codePoint <= 0x1f ||
        (codePoint >= 0x7f && codePoint <= 0x9f) ||
        codePoint === 0x2028 ||
        codePoint === 0x2029 ||
        (codePoint >= 0x202a && codePoint <= 0x202e) ||
        (codePoint >= 0x2066 && codePoint <= 0x2069)
        ? ' '
        : character;
    })
    .join('');
}

// 【補足】現在開いている REST SSE ストリーム数（sse-occupancy.ts の 'restEvents' 面のカウント）を返す。
export function getActiveSseCount(): number {
  return getSurfaceCount('restEvents');
}

/**
 * Force-close an SSE response so the listener slot is actually freed.
 * A plain res.destroy() / socket close() with unsent data in the kernel
 * send buffer performs a GRACEFUL shutdown: the FIN queues behind the
 * unsent bytes and a stalled peer (zero receive window) never ACKs it,
 * leaving the socket in FIN-WAIT-1 indefinitely — Node still counts it
 * against server.maxConnections. resetAndDestroy() sends RST instead,
 * dropping the connection immediately (Node >= 18.3; engines >= 22).
 *
 * TLS caveat: TLSSocket inherits resetAndDestroy from net.Socket, but its
 * TLSWrap handle rejects the call with ERR_INVALID_HANDLE_TYPE WITHOUT
 * closing anything. The RST must be sent on the underlying TCP socket
 * (TLSSocket._parent); a final destroy() fallback guarantees the close
 * is at least attempted if both reset paths fail.
 *
 * 日本語
 * SSE レスポンスを強制的に閉じ、リスナーの接続枠（slot）を確実に解放する。
 * カーネルの送信バッファに未送信データが残った状態で単純に res.destroy() やソケットの close() を
 * 行うと「グレースフルな」切断になる。FIN は未送信バイトの後ろに並び、受信ウィンドウが 0 で停止した相手は
 * それを ACK しないため、ソケットは FIN-WAIT-1 状態のまま無期限に残り、Node は server.maxConnections の
 * 枠としてカウントし続ける。resetAndDestroy() は代わりに RST を送り、接続を即座に破棄する
 * （Node >= 18.3。本パッケージの engines は >= 22）。
 *
 * TLS の注意点: TLSSocket は net.Socket から resetAndDestroy を継承しているが、その TLSWrap ハンドルは
 * 何も閉じないまま ERR_INVALID_HANDLE_TYPE でこの呼び出しを拒否する。RST は下層の TCP ソケット
 * （TLSSocket._parent）に送る必要がある。両方のリセット経路が失敗した場合でも、最後の destroy() による
 * フォールバックで少なくとも切断を試みることを保証する。
 */
function forceCloseSseResponse(res: Response): void {
  const socket = res.socket;
  if (!socket || socket.destroyed) {
    try {
      res.destroy();
    } catch {
      /* already destroyed */
      // 既に破棄済み
    }
    return;
  }
  try {
    socket.resetAndDestroy();
    return;
  } catch {
    // Expected on TLSSocket (ERR_INVALID_HANDLE_TYPE); fall through to
    // the underlying TCP socket below.
    // TLSSocket では想定どおりの失敗（ERR_INVALID_HANDLE_TYPE）。下の TCP ソケットでの処理へ進む。
  }
  // 【補足】_parent は Node の非公開プロパティなので、`as unknown as {...}` という二段キャストで型を付けている
  // （TypeScript では無関係な型への直接キャストが禁止されるため、一度 unknown を経由する）。
  const parent = (socket as unknown as { _parent?: Socket })._parent;
  try {
    if (
      parent &&
      !parent.destroyed &&
      typeof parent.resetAndDestroy === 'function'
    ) {
      parent.resetAndDestroy();
      return;
    }
  } catch {
    /* fall through to the graceful destroy fallback */
    // グレースフルな destroy によるフォールバックへ進む
  }
  try {
    socket.destroy();
  } catch {
    /* already destroyed */
    // 既に破棄済み
  }
}

// 【補足】ルート登録に必要な依存関係（server.ts から注入される）。DI コンテナを使わず、
// 関数引数のオブジェクトで依存を渡すのがこのコードベースの流儀。
// - workspaceRegistry: セッション ID から所属ワークスペースのランタイム（bridge）を解決する。
// - writerIdleTimeoutMs: 書き込み停滞で強制切断するまでの時間（CLI の --writer-idle-timeout-ms）。
// - virtualSubagentSessions / resolveSubagentSessionRuntime: サブエージェントの仮想セッション用。
// - conversationRuntimeActivity: 内部ランタイム（Conversations 用）の活動ゲート。
interface RegisterSseEventsRoutesDeps {
  bridge: AcpSessionBridge;
  workspaceRegistry: WorkspaceRegistry;
  daemonLog?: DaemonLogger;
  writerIdleTimeoutMs?: number;
  /**
   * Admission caps shared by every stream surface (issue #17554). Absent
   * means unlimited. Enforced BEFORE the subscription handshake so a
   * saturated SSE fleet is rejected with an explicit `503` while short
   * requests (`/health`, static assets) still reach the listener.
   *
   * 日本語
   * すべてのストリーム面で共有される受け入れ上限（issue #17554）。未指定なら無制限。
   * 購読ハンドシェイクより前に適用されるため、SSE 接続が飽和したときは明示的な `503` で拒否され、
   * 短いリクエスト（`/health` や静的アセット）は引き続きリスナーに届く。
   */
  admissionCaps?: SseAdmissionCaps;
  sendBridgeError: SendBridgeError;
  virtualSubagentSessions?: VirtualSubagentSessions;
  resolveSubagentSessionRuntime: ResolveSubagentSessionRuntime;
  conversationRuntimeActivity?: ConversationRuntimeActivityGate;
}

// 【補足】型 T から 'id' プロパティを除いた型（ユーティリティ型 Omit）。id を持たない合成フレーム用。
type OmitId<T> = Omit<T, 'id'>;

// 【補足】BridgeEvent を SSE のテキストフレーム（`id: ...\nevent: ...\ndata: {...}\n\n`）に整形する。
// workspaceTrusted=false（信頼されていないワークスペース）のときは利用可能コマンド一覧から
// ワークフローを伏せる。SDK 向けのスキル詳細の省略（omitSkillDetailsForSdkSurface）は信頼状態に関係なく常に行う。
function formatSseFrame(
  event: BridgeEvent | OmitId<BridgeEvent>,
  workspaceTrusted = false,
): string {
  const shaped = omitSkillDetailsForSdkSurface(
    workspaceTrusted ? event : redactWorkflowsFromAvailableCommandsEvent(event),
  );
  // SSE format: id (optional), event (optional), data, blank line.
  // The `id:` line is intentionally omitted when `event.id` is absent —
  // terminal/synthetic frames (e.g. daemon-side `stream_error`) must not
  // burn a slot in the per-session monotonic sequence the client uses for
  // `Last-Event-ID` reconnect tracking.
  //
  // We always emit the payload as a single `data:` line. The EventSource
  // spec also allows a frame to span multiple `data:` lines (which a
  // conformant parser joins with `\n`); we don't emit that form because
  // our payload is JSON without embedded newlines after `JSON.stringify`.
  // The SDK parser at `sdk-typescript/src/daemon/sse.ts` handles the
  // multi-line variant on the receive side — input/output asymmetry is
  // intentional.
  //
  // `_meta.serverTimestamp`: EventBus stamps normal session frames when they
  // are published so SSE and load/replay share the same event time. Keep this
  // fallback for synthetic frames that do not pass through EventBus.
  //
  // 日本語
  // SSE の形式: id（省略可）、event（省略可）、data、空行。
  // `event.id` が無い場合は `id:` 行を意図的に出さない。終端用・合成フレーム（例: デーモン側の
  // `stream_error`）が、クライアントが `Last-Event-ID` による再接続追跡に使うセッション単位の
  // 単調増加シーケンスの番号を消費してはならないため。
  //
  // ペイロードは常に 1 行の `data:` で出力する。EventSource 仕様では 1 フレームを複数の `data:` 行に
  // 分けることも許されている（準拠パーサは `\n` で連結する）が、`JSON.stringify` 後の JSON は改行を
  // 含まないので、その形式は出力しない。受信側の SDK パーサ `sdk-typescript/src/daemon/sse.ts` は
  // 複数行形式も扱える。入出力の非対称は意図的である。
  //
  // `_meta.serverTimestamp`: EventBus は通常のセッションフレームに公開（publish）時点で時刻を付与し、
  // SSE と load/replay が同じイベント時刻を共有するようにしている。EventBus を経由しない合成フレームのために、
  // ここでのフォールバック（現在時刻の付与）を残している。
  const existingMeta = (shaped as { _meta?: Record<string, unknown> })._meta;
  const existingServerTimestamp = existingMeta?.['serverTimestamp'];
  const serverTimestamp =
    typeof existingServerTimestamp === 'number' &&
    Number.isFinite(existingServerTimestamp)
      ? existingServerTimestamp
      : Date.now();
  const stamped = {
    ...shaped,
    _meta: { ...(existingMeta ?? {}), serverTimestamp },
  };
  const dataJson = JSON.stringify(stamped);
  const idLine =
    'id' in shaped && shaped.id !== undefined ? `id: ${shaped.id}\n` : '';
  return `${idLine}event: ${shaped.type}\ndata: ${dataJson}\n\n`;
}

// 【補足】`GET /session/:id/events` を Express アプリに登録する。ハンドラ全体の流れ:
// 1. 受け入れ上限チェック（超過なら 503 で即終了）
// 2. 観測用パラメータ（clientId / connectReason / previousStreamId）とテレメトリ文脈の取得
// 3. 再接続パラメータ（Last-Event-ID / X-Qwen-Event-Epoch / maxQueued）の解析
// 4. セッションのランタイムを解決し、EventBus を購読（失敗時は 404 / 429 / ブリッジエラー）
// 5. SSE ヘッダーを送出して接続を確定し、ハートビート・停滞監視タイマーを開始
// 6. 非同期ループでイベントを取り出して背圧を守りながら書き込み、終了時に後片付け
export function registerSseEventsRoutes(
  app: Application,
  deps: RegisterSseEventsRoutesDeps,
): void {
  const {
    workspaceRegistry,
    daemonLog,
    sendBridgeError,
    writerIdleTimeoutMs,
    admissionCaps,
  } = deps;

  app.get('/session/:id/events', async (req, res) => {
    const sessionId = req.params['id'];
    const diagnosticSessionId = boundedDiagnosticString(sessionId);
    // SSE admission cap, shared with every other stream surface
    // (issue #17554). Long-lived streams share the listener's
    // `server.maxConnections` quota with every short request; once the
    // listener is full Node closes new sockets at accept time WITHOUT an
    // HTTP response, so `/health` and the Web Shell go dark with no 503,
    // no log line, and no metric. Rejecting here — before the subscription
    // handshake — keeps the failure explicit (503 + Retry-After) and keeps
    // listener headroom for short requests. `EventSource` treats 5xx as
    // terminal and does not auto-reconnect, so a rejected client backs off
    // instead of amplifying the load (same rationale as the per-session
    // 429 below). The reservation-free overshoot window is documented on
    // `checkSseAdmission`.
    //
    // 日本語
    // SSE の受け入れ上限。他のすべてのストリーム面と共有する（issue #17554）。長時間接続のストリームは、
    // リスナーの `server.maxConnections` の枠をすべての短いリクエストと共有している。リスナーが満杯になると、
    // Node は新しいソケットを accept 時点で HTTP レスポンス無しに閉じてしまうため、`/health` も Web Shell も
    // 503 もログも指標も無いまま応答しなくなる。ここ（購読ハンドシェイク前）で拒否することで、失敗を明示的
    // （503 + Retry-After）にし、短いリクエスト用の余裕を残す。`EventSource` は 5xx を終端扱いにして自動再接続
    // しないため、拒否されたクライアントは負荷を増幅させずに引き下がる（下のセッション単位 429 と同じ理屈）。
    // 予約を伴わないことによる超過の可能性（overshoot）については `checkSseAdmission` 側に記載がある。
    if (
      !checkSseAdmission({
        surface: 'restEvents',
        req,
        res,
        caps: admissionCaps,
        daemonLog,
        logContext: { sessionId: diagnosticSessionId },
      })
    ) {
      return;
    }
    const streamId = randomUUID();
    const clientId = parseSseClientId(req.headers['x-qwen-client-id']);
    const connectReason = parseSseConnectReason(req.query['connectReason']);
    const previousStreamId = parsePreviousSseStreamId(
      req.query['previousStreamId'],
    );
    // 【補足】現在のリクエストのテレメトリ文脈（トレース情報）を捕捉しておき、後で非同期コールバックから
    // ログを出すときに runWithDaemonTelemetryContext() で同じ文脈を復元する（ストリームは長寿命で、
    // 元のリクエスト処理の非同期文脈から外れた場所でログを出すため）。
    const telemetryContext = captureDaemonTelemetryContext();
    const telemetryBaseAttributes: Record<string, string | number | boolean> = {
      'session.id': sessionId,
      'qwen-code.daemon.sse.stream_id': streamId,
      'qwen-code.daemon.sse.client_reported_connect_reason': connectReason,
      ...(clientId ? { 'qwen-code.client_id': clientId } : {}),
      ...(previousStreamId
        ? {
            'qwen-code.daemon.sse.client_reported_previous_stream_id':
              previousStreamId,
          }
        : {}),
    };
    const emitLifecycleLog = (
      eventName: string,
      body: string,
      attributes: Record<string, string | number | boolean> = {},
    ) => {
      void runWithDaemonTelemetryContext(telemetryContext, async () => {
        emitDaemonLog(
          body,
          { ...telemetryBaseAttributes, ...attributes },
          { eventName },
        );
      }).catch(() => {});
    };
    let slowWarningCount = 0;
    let eventBusEvictionReason: string | undefined;
    let closeReason: SseCloseReason | undefined;
    let terminalEventType: string | undefined;
    // 【補足】EventBus（packages/acp-bridge の eventBus）から購読者ごとの診断通知を受け取るコールバック。
    // - 'slow_client_warning': キューが閾値を超えた（遅いクライアント）。警告ログのみ。
    // - それ以外（追い出し / eviction）: キューのフレーム数またはバイト数が上限を超えたので、
    //   `client_evicted` フレームを書いてから RST で強制切断する。クライアントは再接続して再送を受ける。
    // 戻り値 true はログ出力に成功したこと。false なら EventBus（packages/acp-bridge/src/eventBus.ts）が
    // 従来の stderr 出力にフォールバックする。
    const onSubscriberDiagnostic = (
      diagnostic: EventBusSubscriberDiagnostic,
    ): boolean => {
      const triggerEventType = boundedDiagnosticString(
        diagnostic.data.triggerEventType,
      );
      const common = {
        queueSize: diagnostic.data.queueSize,
        maxQueued: diagnostic.data.maxQueued,
        queuedBytes: diagnostic.data.queuedBytes,
        maxQueuedBytes: diagnostic.data.maxQueuedBytes,
        triggerEventType,
        triggerEventBytes: diagnostic.data.triggerEventBytes,
      };
      const telemetryCommon = {
        'qwen-code.daemon.sse.queue_size': common.queueSize,
        'qwen-code.daemon.sse.max_queued': common.maxQueued,
        'qwen-code.daemon.sse.queued_bytes': common.queuedBytes,
        'qwen-code.daemon.sse.max_queued_bytes': common.maxQueuedBytes,
        'qwen-code.daemon.sse.trigger_event_type': common.triggerEventType,
        'qwen-code.daemon.sse.trigger_event_bytes': common.triggerEventBytes,
      };
      let handled = false;
      if (diagnostic.type === 'slow_client_warning') {
        slowWarningCount += 1;
        const context = {
          sessionId: diagnosticSessionId,
          clientId,
          streamId,
          connectReason,
          previousStreamId,
          ...common,
          threshold: diagnostic.data.threshold,
          lastEventId: diagnostic.data.lastEventId,
        };
        try {
          if (daemonLog) {
            daemonLog.warn('SSE slow client warning', context);
          } else {
            writeStderrLine(
              `qwen serve: SSE slow client warning ${JSON.stringify(context)}`,
            );
          }
          handled = true;
        } catch {
          handled = false;
        }
        emitLifecycleLog(
          'qwen-code.daemon.sse.slow_client_warning',
          'Daemon SSE slow client warning.',
          {
            ...telemetryCommon,
            'qwen-code.daemon.sse.threshold': diagnostic.data.threshold,
            'qwen-code.daemon.sse.last_event_id': diagnostic.data.lastEventId,
          },
        );
      } else {
        eventBusEvictionReason = boundedDiagnosticString(
          diagnostic.data.reason,
        );
        const threshold =
          diagnostic.data.reason === 'queue_bytes_overflow'
            ? 'bytes'
            : 'frames';
        const context = {
          sessionId: diagnosticSessionId,
          clientId,
          streamId,
          connectReason,
          previousStreamId,
          ...common,
          threshold,
          reason: eventBusEvictionReason,
          droppedAfter: diagnostic.data.droppedAfter,
          ...(diagnostic.data.eventBytes !== undefined
            ? { eventBytes: diagnostic.data.eventBytes }
            : {}),
        };
        try {
          if (daemonLog) {
            daemonLog.warn('SSE client evicted', context);
          } else {
            writeStderrLine(
              `qwen serve: SSE client evicted ${JSON.stringify(context)}`,
            );
          }
          handled = true;
        } catch {
          handled = false;
        }
        emitLifecycleLog(
          'qwen-code.daemon.sse.client_evicted',
          'Daemon SSE client evicted.',
          {
            ...telemetryCommon,
            'qwen-code.daemon.sse.threshold': threshold,
            'qwen-code.daemon.sse.event_bus_eviction_reason':
              eventBusEvictionReason,
            'qwen-code.daemon.sse.dropped_after_event_id':
              diagnostic.data.droppedAfter,
            ...(diagnostic.data.eventBytes !== undefined
              ? {
                  'qwen-code.daemon.sse.rejected_event_bytes':
                    diagnostic.data.eventBytes,
                }
              : {}),
          },
        );
        closeReason = 'event_bus_evicted';
        terminalEventType = 'client_evicted';
        const evictionData = { ...diagnostic.data };
        Reflect.deleteProperty(evictionData, 'triggerEventType');
        Reflect.deleteProperty(evictionData, 'triggerEventBytes');
        try {
          res.write(
            formatSseFrame({
              v: 1,
              type: 'client_evicted',
              data: evictionData,
            }),
          );
        } catch {
          /* socket already destroyed; reconnect still proceeds. */
          // ソケットは既に破棄済み。クライアントの再接続はそのまま進む。
        }
        forceCloseSseResponse(res);
      }
      return handled;
    };
    // 【補足】Last-Event-ID は EventSource が再接続時に自動で送るヘッダーで、最後に受け取ったイベント ID。
    // これ以降のイベントを EventBus のリングバッファから再送（replay）してもらうための再開カーソル。
    const lastEventId = parseLastEventId(req.headers['last-event-id']);
    // Epoch token accompanying the resume cursor (DAEMON-001). Invalid
    // values degrade to "not provided" so the bus falls back to the
    // numeric stale-cursor heuristic.
    // 再開カーソルに付随するエポック（epoch）トークン（DAEMON-001）。不正な値は「未指定」扱いになり、
    // EventBus は数値ベースの古いカーソル判定（ヒューリスティック）にフォールバックする。
    // 【補足】エポックはデーモン再起動で変わる値で、再起動後に古い ID で再開してしまう事故を検出するためのもの。
    const eventEpoch = parseEventEpochHeader(req.headers['x-qwen-event-epoch']);
    const maxQueued = parseMaxQueuedQuery(req.query['maxQueued'], res);
    // `parseMaxQueuedQuery` sends its own 400 + JSON body on rejection
    // (returns `null`) so the SSE handshake doesn't get half-written.
    // `undefined` means "client didn't ask for an override; use bus
    // default 256" — proceed as before.
    // `parseMaxQueuedQuery` は不正値のとき自分で 400 + JSON 本文を返し（戻り値 `null`）、SSE の
    // ハンドシェイクが中途半端に書かれないようにする。`undefined` は「クライアントが上書きを求めていないので
    // EventBus の既定値 256 を使う」という意味で、そのまま進む。
    if (maxQueued === null) return;

    let iter: AsyncIterator<BridgeEvent> | undefined;
    let busEpoch: string | undefined;
    let workspaceTrusted = false;
    // 【補足】この AbortController の signal を購読に渡し、接続終了時（cleanup()）に abort() して
    // EventBus 側の購読を解除する。
    const abort = new AbortController();
    try {
      // 【補足】セッション ID がサブエージェントの「仮想セッション」形式なら親セッションのランタイムを、
      // そうでなければ通常のセッションのランタイムを解決する。見つからなければ各関数がエラー応答を返し undefined。
      const virtualKey = parseVirtualSubagentSessionId(sessionId);
      const runtime = virtualKey
        ? await deps.resolveSubagentSessionRuntime(
            res,
            'GET /session/:id/events',
            virtualKey.parentSessionId,
          )
        : requireSessionRuntime({
            sessionId,
            route: 'GET /session/:id/events',
            res,
            workspaceRegistry,
            daemonLog,
          });
      if (!runtime) return;
      workspaceTrusted = runtime.trusted;
      const snapshot = req.query['snapshot'] === '1';
      // 【補足】EventBus を購読して非同期イテレータ（AsyncIterator: `for await` で 1 件ずつ取り出せる列）を開く。
      // 通常セッションの場合は、現在のバスのエポックも併せて取得する。
      const openSubscription = async (): Promise<
        { iter: AsyncIterator<BridgeEvent>; busEpoch?: string } | undefined
      > => {
        const iterable = virtualKey
          ? await deps.virtualSubagentSessions?.subscribe(runtime, sessionId, {
              signal: abort.signal,
              lastEventId,
              ...(maxQueued !== undefined ? { maxQueued } : {}),
              onSubscriberDiagnostic,
            })
          : runtime.bridge.subscribeEvents(sessionId, {
              signal: abort.signal,
              lastEventId,
              ...(eventEpoch !== undefined ? { epoch: eventEpoch } : {}),
              ...(maxQueued !== undefined ? { maxQueued } : {}),
              ...(snapshot ? { snapshot: true } : {}),
              onSubscriberDiagnostic,
            });
        if (!iterable) return undefined;
        const opened = { iter: iterable[Symbol.asyncIterator]() };
        if (!virtualKey) {
          try {
            return {
              ...opened,
              busEpoch: runtime.bridge.getSessionEventEpoch(sessionId),
            };
          } catch {
            // A session torn down after subscription degrades to a headerless
            // stream; the iterator itself will surface the terminal event.
            // 購読直後にセッションが破棄された場合はエポックヘッダー無しのストリームに格下げする。
            // 終端イベントはイテレータ自身が通知する。
          }
        }
        return opened;
      };
      // 【補足】内部用ワークスペースランタイム（Conversations 機能用）では、活動ゲート経由で購読を開き、
      // 購読中にランタイムが停止・回収されないようにする【推測】。`!`（非 null アサーション）は直前の
      // チェックで存在が保証されていることをコンパイラに伝える記法。
      const internalRuntime = isInternalWorkspaceRuntime(runtime);
      if (internalRuntime && !deps.conversationRuntimeActivity) {
        throw new Error('Conversations runtime activity gate is unavailable.');
      }
      const opened = internalRuntime
        ? await deps.conversationRuntimeActivity!.run(openSubscription)
        : await openSubscription();
      if (!opened) {
        res.status(404).json({
          error: 'Subagent session not found',
          code: 'session_not_found',
          sessionId,
        });
        return;
      }
      iter = opened.iter;
      // Captured while the session entry is known to exist so the header
      // block below can advertise the current epoch without a throwing
      // lookup after the stream is already committed. Virtual subagent
      // sessions ride their own bus with no epoch/resume mechanism (same
      // rationale the WS transport documents for ignoring the epoch), and
      // their compound ids are not in the bridge's byId map — a direct
      // lookup would throw and abort the subscription. A real session torn
      // down between subscribeEvents and this lookup degrades to a
      // headerless stream rather than an error (mirrors the /acp route).
      //
      // 日本語
      // セッションのエントリが確実に存在する時点でエポックを取得しておくことで、ストリーム確定後に
      // 例外を投げうる検索をせずに、下のヘッダー送出部で現在のエポックを通知できる。仮想サブエージェント
      // セッションはエポック／再開の仕組みを持たない独自のバスに乗っており（WS トランスポートがエポックを
      // 無視する理由として記載しているのと同じ）、その複合 ID はブリッジの byId マップに無いので、直接検索すると
      // 例外になり購読が中断してしまう。subscribeEvents とこの検索の間に破棄された実セッションは、エラーではなく
      // ヘッダー無しのストリームに格下げされる（/acp ルートと同じ挙動）。
      busEpoch = opened.busEpoch;
    } catch (err) {
      // `EventBus` throws `SubscriberLimitExceededError` when the
      // per-session subscriber cap (default 64) is reached.
      //
      // Surface as `429 Too Many Requests` + `Retry-After`
      // header rather than `200 + stream_error`. The previous
      // SSE-shaped response triggered `EventSource`'s
      // auto-reconnect (which honors the `retry:` directive AND
      // default-reconnects on any closed stream). The reconnect hit
      // the same cap, looped, amplifying the exact load the limit
      // exists to prevent.
      //
      // `429` is the standard "back off" signal — browsers'
      // `EventSource` treats `4xx` as terminal and does NOT
      // auto-reconnect on it, unlike `200 + close` which DOES
      // reconnect. Body shape mirrors the SSE frame's data field so
      // a raw-fetch client gets the same structured error.
      //
      // 日本語
      // セッション単位の購読者上限（既定 64）に達すると `EventBus` は `SubscriberLimitExceededError` を投げる。
      //
      // これを `200 + stream_error` ではなく `429 Too Many Requests` + `Retry-After` ヘッダーとして返す。
      // 以前の SSE 形式の応答は `EventSource` の自動再接続を引き起こしていた（`retry:` 指示に従い、
      // かつ閉じたストリームには既定で再接続する）。再接続は同じ上限に当たってループし、上限が防ごうとしている
      // 負荷そのものを増幅させていた。
      //
      // `429` は標準的な「引き下がれ」の合図で、ブラウザの `EventSource` は `4xx` を終端扱いにして自動再接続
      // しない（`200 + close` は再接続する）。本文の形は SSE フレームの data フィールドに合わせてあり、
      // 素の fetch を使うクライアントも同じ構造化エラーを受け取れる。
      if (err instanceof SubscriberLimitExceededError) {
        writeStderrLine(
          `qwen serve: subscriber limit reached for session ${diagnosticSessionId} (limit=${err.limit}); rejecting new SSE client with 429`,
        );
        res.setHeader('Retry-After', '5');
        res.status(429).json({
          error: err.message,
          code: 'subscriber_limit_exceeded',
          limit: err.limit,
        });
        return;
      }
      sendBridgeError(res, err, {
        route: 'GET /session/:id/events',
        sessionId,
      });
      return;
    }

    // 【補足】ここから下はストリーム確立後の計測用の状態変数。
    // - liveTimingEnabled: 再送（replay）中の古いイベントで遅延計測が歪まないよう、再開カーソルが無い場合か、
    //   `replay_complete` を書いた後だけ「公開→書き込み完了」の遅延を計測する。
    // - finalize(): 'finish' と 'close' のどちらが先に来ても一度だけ実行される終了処理（ログ送出と枠の解放）。
    const openedAt = performance.now();
    let terminalCandidate: SseCloseReason | undefined;
    let eventFramesWriteSettled = 0;
    let lastEventIdWritten: number | undefined;
    let backpressureCount = 0;
    let maxDrainWaitMs = 0;
    let activeDrainStartedAt: number | undefined;
    let maxLivePublishToWriteSettledMs = 0;
    let liveTimingEnabled = lastEventId === undefined;
    let finalized = false;
    let releaseSseCount: (() => void) | undefined = undefined;
    const finalize = () => {
      if (finalized) return;
      finalized = true;
      if (activeDrainStartedAt !== undefined) {
        maxDrainWaitMs = Math.max(
          maxDrainWaitMs,
          performance.now() - activeDrainStartedAt,
        );
      }
      const durationMs = Math.max(0, performance.now() - openedAt);
      const resolvedCloseReason =
        closeReason ?? terminalCandidate ?? 'client_disconnect';
      const closeAttributes: Record<string, string | number | boolean> = {
        'qwen-code.daemon.sse.duration_ms': durationMs,
        'qwen-code.daemon.sse.event_frames_write_settled':
          eventFramesWriteSettled,
        'qwen-code.daemon.sse.backpressure_count': backpressureCount,
        'qwen-code.daemon.sse.max_drain_wait_ms': maxDrainWaitMs,
        'qwen-code.daemon.sse.max_live_publish_to_write_settled_ms':
          maxLivePublishToWriteSettledMs,
        'qwen-code.daemon.sse.slow_warning_count': slowWarningCount,
        'qwen-code.daemon.sse.close_reason': resolvedCloseReason,
        ...(lastEventIdWritten !== undefined
          ? {
              'qwen-code.daemon.sse.last_event_id_written': lastEventIdWritten,
            }
          : {}),
        ...(eventBusEvictionReason
          ? {
              'qwen-code.daemon.sse.event_bus_eviction_reason':
                eventBusEvictionReason,
            }
          : {}),
        ...(terminalEventType
          ? {
              'qwen-code.daemon.sse.terminal_event_type': terminalEventType,
            }
          : {}),
      };
      void runWithDaemonTelemetryContext(telemetryContext, async () => {
        for (const [key, value] of Object.entries(closeAttributes)) {
          addDaemonRequestAttribute(key, value);
        }
        emitDaemonLog(
          'Daemon SSE stream closed.',
          { ...telemetryBaseAttributes, ...closeAttributes },
          { eventName: 'qwen-code.daemon.sse.closed' },
        );
      }).catch(() => {});
      try {
        daemonLog?.info('SSE stream closed', {
          sessionId: diagnosticSessionId,
          clientId,
          streamId,
          connectReason,
          previousStreamId,
          closeReason: resolvedCloseReason,
          durationMs,
          eventFramesWriteSettled,
          lastEventIdWritten,
          backpressureCount,
          maxDrainWaitMs,
          maxLivePublishToWriteSettledMs,
          slowWarningCount,
          eventBusEvictionReason,
          terminalEventType,
        });
      } catch {
        // Diagnostics must not interfere with stream cleanup.
        // 診断ログの失敗がストリームの後片付けを妨げてはならない。
      }
      releaseSseCount?.();
    };

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    // Disable proxy buffering (nginx); event-stream content type alone
    // doesn't always reach the client through every proxy.
    // プロキシ（nginx）のバッファリングを無効化する。event-stream の Content-Type だけでは、
    // すべてのプロキシでバッファリングなしにクライアントへ届くとは限らないため。
    res.setHeader('X-Accel-Buffering', 'no');
    // Advertise the bus epoch on EVERY subscription (including the first,
    // cursor-less one) so clients can pair it with their resume cursor and
    // detect a daemon restart on reconnect (DAEMON-001).
    // すべての購読（カーソル無しの初回も含む）でバスのエポックを通知し、クライアントが再開カーソルと
    // 組にして保持し、再接続時にデーモンの再起動を検出できるようにする（DAEMON-001）。
    if (busEpoch !== undefined) {
      res.setHeader('X-Qwen-Event-Epoch', busEpoch);
    }
    res.setHeader(SSE_STREAM_ID_HEADER, streamId);
    res.prependOnceListener('finish', finalize);
    res.prependOnceListener('close', finalize);
    // Pass res so the module's destroyed-guard/close-hook backstop covers a
    // client abort inside the async handshake window above: 'close' can fire
    // before the finalize listeners register, and without the backstop the
    // shared slot would leak permanently (finalize never runs on that path).
    // res を渡すことで、モジュール側の「破棄済みチェック／close フック」による保険が、上の非同期ハンドシェイク
    // 期間中のクライアント中断もカバーする。finalize のリスナー登録前に 'close' が発火することがあり、
    // 保険が無いと共有の接続枠が永久にリークする（その経路では finalize が実行されない）。
    releaseSseCount = countSseStream('restEvents', req, res);
    for (const [key, value] of Object.entries(telemetryBaseAttributes)) {
      addDaemonRequestAttribute(key, value);
    }
    try {
      daemonLog?.info('SSE stream opened', {
        sessionId: diagnosticSessionId,
        clientId,
        streamId,
        connectReason,
        previousStreamId,
        lastEventId,
      });
    } catch {
      // Diagnostics must not interfere with the stream handshake.
      // 診断ログの失敗がストリームのハンドシェイクを妨げてはならない。
    }
    emitLifecycleLog(
      'qwen-code.daemon.sse.opened',
      'Daemon SSE stream opened.',
      {
        ...(lastEventId !== undefined
          ? { 'qwen-code.daemon.sse.resume_from_event_id': lastEventId }
          : {}),
      },
    );
    // Always present on the supported Node versions (engines.node >=22).
    // （flushHeaders は）サポート対象の Node バージョン（engines.node >=22）では常に存在する。
    // 【補足】flushHeaders() でヘッダーを即送信し、ここで HTTP 200 のストリームが確定する。
    // 以後はエラーを HTTP ステータスで返せないため、エラーは SSE フレーム（stream_error 等）で伝える。
    try {
      res.flushHeaders();
    } catch {
      closeReason = 'socket_error';
      abort.abort();
      finalize();
      try {
        if (!res.writableEnded) res.end();
      } catch {
        // The handshake socket is already unusable.
        // ハンドシェイク中のソケットは既に使用不能。
      }
      return;
    }

    // Backpressure helper: `res.write` returns false when the kernel send
    // buffer is full. Without awaiting `drain` Node accumulates the
    // payload in user-space memory unboundedly — a slow consumer on a
    // chatty session can balloon daemon RSS. Wait for `drain` (or
    // close/error) before scheduling the next write.
    //
    // Concurrency: serialize ALL writes through a per-connection chain
    // so the heartbeat (fire-and-forget interval, see below) can't
    // interleave with the main event-write loop. Without serialization,
    // the heartbeat firing while the main loop is mid-`drain` await
    // would issue a second `res.write()` that bypasses the
    // backpressure guard — and could even interleave bytes between two
    // SSE frames on the wire. The chain is single-flight: each call
    // waits for the previous write to settle before scheduling its own.
    //
    // 日本語
    // 背圧（backpressure）対応ヘルパー: カーネルの送信バッファが満杯だと `res.write` は false を返す。
    // `drain` を待たないと Node はペイロードをユーザー空間のメモリに無制限に溜め込み、出力の多いセッションで
    // 遅いクライアントがいるとデーモンの RSS（常駐メモリ）が膨れ上がる。次の書き込みを予約する前に
    // `drain`（または close/error）を待つ。
    //
    // 並行性: 接続ごとのチェーン（Promise の連鎖）ですべての書き込みを直列化し、ハートビート（後述の
    // 投げっぱなしの interval）がメインのイベント書き込みループと割り込み合わないようにする。直列化しないと、
    // メインループが `drain` を await している最中にハートビートが発火して背圧ガードを迂回する 2 つ目の
    // `res.write()` を発行し、通信路上で 2 つの SSE フレームの間にバイトが混ざることさえありうる。
    // チェーンは同時に 1 つだけ実行（single-flight）で、各呼び出しは前の書き込みの完了を待ってから自分の書き込みを予約する。
    type WriteOutcome = 'settled' | 'closed';
    let writeChain: Promise<void> = Promise.resolve();
    // Writer-stall reaper budget. Enabled BY DEFAULT (60s) — a writer
    // stuck on `drain` pins a listener slot indefinitely otherwise, and
    // enough stalled writers take the whole HTTP surface down at accept
    // time (see the admission cap above). An explicit flag value wins;
    // direct embeds may pass 0 to disable.
    //
    // Zero per-chunk overhead: the reaper keys on `activeDrainStartedAt`,
    // which the backpressure branch below ALREADY stamps when
    // `res.write()` returns false and `settleDrainMeasurement()` clears
    // when `drain` (or close/error) fires. A healthy stream — including
    // an idle one whose 15s heartbeats keep flushing — never enters that
    // branch, so the timer finds no unresolved stall and does nothing.
    // No `Date.now()` on the normal write path.
    //
    // 日本語
    // 書き込み停滞の回収（writer-stall reaper）の時間予算。既定で有効（60 秒）。`drain` 待ちで止まった
    // 書き込みは放置するとリスナーの接続枠を無期限に占有し、そうした停滞が十分溜まると HTTP の受け付け全体が
    // accept 時点で落ちる（上の受け入れ上限の説明を参照）。明示的なフラグ値が優先され、直接組み込む場合は
    // 0 を渡して無効化できる。
    //
    // チャンクごとのオーバーヘッドはゼロ: 回収処理は `activeDrainStartedAt` をキーにしており、これは下の背圧分岐で
    // `res.write()` が false を返したときに既に記録され、`drain`（または close/error）で
    // `settleDrainMeasurement()` がクリアする値である。健全なストリーム（15 秒ごとのハートビートが流れ続ける
    // アイドル状態のものも含む）はこの分岐に入らないので、タイマーは未解決の停滞を見つけず何もしない。
    // 通常の書き込み経路では `Date.now()` を呼ばない。
    const writerIdleBudgetMs = resolveWriterIdleBudgetMs(writerIdleTimeoutMs);
    const settleDrainMeasurement = () => {
      if (activeDrainStartedAt === undefined) return;
      maxDrainWaitMs = Math.max(
        maxDrainWaitMs,
        performance.now() - activeDrainStartedAt,
      );
      activeDrainStartedAt = undefined;
    };
    const doWrite = (chunk: string): Promise<WriteOutcome> =>
      new Promise((resolve, reject) => {
        if (res.writableEnded) {
          resolve('closed');
          return;
        }
        // `res.write` can throw synchronously when the socket is
        // already destroyed (typical EPIPE shape). Wrap in try/catch
        // so that surfaces as a rejection on this promise instead of
        // escaping the executor and turning into an unhandled
        // exception. Async failures still arrive via the `'error'`
        // event handler below — Node's Writable.write callback isn't
        // documented to receive an error argument (errors come on
        // the event), so we don't rely on it.
        // ソケットが既に破棄されていると `res.write` は同期的に例外を投げることがある（典型的には EPIPE）。
        // try/catch で包み、Promise の executor から例外が漏れて未処理例外になるのではなく、この Promise の
        // reject として扱われるようにする。非同期の失敗は引き続き下の `'error'` イベントハンドラで届く。
        // Node の Writable.write のコールバックがエラー引数を受け取ることは文書化されていない（エラーはイベントで
        // 来る）ので、それには頼らない。
        let ok: boolean;
        try {
          ok = res.write(chunk);
        } catch (err) {
          if (!closeReason) closeReason = 'socket_error';
          reject(err);
          return;
        }
        if (ok) {
          resolve('settled');
          return;
        }
        backpressureCount += 1;
        // Stall start stamp — the ONLY timestamp the idle reaper reads.
        // If `drain` never fires (consumer stopped reading, kernel send
        // buffer full), this stays set and the reaper evicts after the
        // budget. Cleared by settleDrainMeasurement() on drain/close/error.
        // 停滞開始の時刻記録。停滞回収処理が読む唯一のタイムスタンプ。`drain` が発火しない場合（相手が読むのを
        // やめ、カーネルの送信バッファが満杯）はこの値が残り続け、予算を超えると回収処理が追い出す。
        // drain/close/error 時に settleDrainMeasurement() がクリアする。
        activeDrainStartedAt = performance.now();
        const onDrain = () => {
          res.off('close', onClose);
          res.off('error', onError);
          settleDrainMeasurement();
          resolve('settled');
        };
        const onClose = () => {
          res.off('drain', onDrain);
          res.off('error', onError);
          settleDrainMeasurement();
          resolve('closed');
        };
        const onError = (err: Error) => {
          res.off('drain', onDrain);
          res.off('close', onClose);
          settleDrainMeasurement();
          reject(err);
        };
        res.once('drain', onDrain);
        res.once('close', onClose);
        res.once('error', onError);
      });
    const writeWithBackpressure = (chunk: string): Promise<WriteOutcome> => {
      const next = writeChain.then(() => doWrite(chunk));
      // Tail-swallow rejections on the chain itself so a single failed
      // write doesn't poison every subsequent call. The CALLER's
      // returned promise still rejects — chain-internal failures are
      // someone else's problem, not blockers for queueing.
      // チェーン自体では末尾で reject を握りつぶし、1 回の書き込み失敗が以降のすべての呼び出しを
      // 巻き込まないようにする。呼び出し側に返す Promise は引き続き reject される。チェーン内部の失敗は
      // 呼び出し側が扱う問題であって、キューイングを止める理由ではない。
      writeChain = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    };

    // Tell EventSource to retry after 3s on disconnect. Awaiting drain on
    // the very first write is overkill but cheap — `ok` is true the
    // overwhelming majority of the time. Always swallow rejection: a
    // socket that errors before the very first write would otherwise
    // surface as an unhandled promise rejection (the `res.on('error')`
    // hook below is what we actually rely on for cleanup).
    // 切断時は 3 秒後に再試行するよう EventSource に伝える（`retry:` 指示）。最初の書き込みで drain を待つのは
    // 過剰だがコストは小さい（ほとんどの場合 `ok` は true）。reject は常に握りつぶす。最初の書き込み前に
    // エラーになったソケットは、そうしないと未処理の Promise reject として表面化する（後片付けで実際に
    // 頼っているのは下の `res.on('error')` フック）。
    // 【補足】`void` 演算子は「Promise の結果を意図的に待たない」ことを示し、lint の floating-promise 警告を避ける。
    void writeWithBackpressure('retry: 3000\n\n').catch(() => {});

    // Heartbeat keeps NAT/proxy connections alive and lets the server
    // notice a dead client through write-back-pressure. Comment frame is
    // ignored by EventSource.
    //
    // The 15s heartbeat keeps attempting writes even on an idle stream,
    // which is what lets the writer-stall reaper below observe a dead
    // consumer: once the kernel send buffer fills, the heartbeat's
    // `res.write()` returns false and the stall stamp is set. The reaper
    // (default 60s, `--writer-idle-timeout-ms` to override) then forces a
    // terminal `client_evicted` frame + cleanup if the stall outlives the
    // budget.
    //
    // 日本語
    // ハートビートは NAT やプロキシの接続を維持し、書き込みの背圧を通じてサーバーが死んだクライアントに気づけるようにする。
    // コメントフレーム（`:` で始まる行）は EventSource に無視される。
    //
    // 15 秒ごとのハートビートはアイドルなストリームでも書き込みを試み続ける。これにより下の停滞回収処理が
    // 死んだ受信側を観測できる。カーネルの送信バッファが満杯になるとハートビートの `res.write()` が false を返し、
    // 停滞の時刻が記録される。停滞が予算（既定 60 秒、`--writer-idle-timeout-ms` で上書き）を超えると、
    // 回収処理が終端の `client_evicted` フレームと後片付けを強制する。
    const heartbeatTimer = setInterval(() => {
      if (!res.writableEnded) {
        // Heartbeat writes are best-effort; failure swallowed via the
        // `res.on('error')` hook below.
        // ハートビートの書き込みはベストエフォート。失敗は下の `res.on('error')` フック経由で握りつぶされる。
        void writeWithBackpressure(': heartbeat\n\n').catch(() => {});
      }
    }, 15_000);
    heartbeatTimer.unref();

    // Declare the idle-timer slot up-front so `cleanup` below can clear
    // it unconditionally. Armed whenever the stall budget is positive
    // (the default) — see writerIdleBudgetMs above.
    // `cleanup` が無条件にクリアできるよう、アイドルタイマーの変数を先に宣言しておく。停滞予算が正の値
    // （既定）なら設定される。上の writerIdleBudgetMs を参照。
    let idleTimer: NodeJS.Timeout | undefined;

    const cleanup = () => {
      clearInterval(heartbeatTimer);
      if (idleTimer !== undefined) clearInterval(idleTimer);
      abort.abort();
    };

    // Arm the writer-stall reaper. Distinct from the heartbeat above:
    // heartbeat = "try to ping every 15s"; this = "if a write has been
    // stuck waiting for `drain` for N ms, force-evict." The check keys
    // on the unresolved-stall stamp (`activeDrainStartedAt`), NOT on the
    // last successful flush, so healthy idle streams are never evicted
    // at any budget — only genuinely stuck writers are reaped. The
    // interval polls at 1/4 the budget (bounded by [250ms, 5s]) so tests
    // using short budgets still detect promptly, while long production
    // budgets stay cheap. Values below roughly 1000ms all use the 250ms
    // polling floor, so eviction can lag until the next tick instead of
    // landing at exact millisecond precision.
    //
    // 日本語
    // 書き込み停滞の回収処理を起動する。上のハートビートとは別物: ハートビート =「15 秒ごとに ping を試みる」、
    // こちら =「書き込みが `drain` 待ちで N ミリ秒止まっていたら強制的に追い出す」。判定は最後に成功した
    // フラッシュ時刻ではなく未解決の停滞時刻（`activeDrainStartedAt`）を基準にするので、健全なアイドル
    // ストリームはどんな予算でも追い出されず、本当に詰まった書き込みだけが回収される。ポーリング間隔は予算の
    // 1/4（[250ms, 5s] の範囲に制限）なので、短い予算のテストでも速やかに検出でき、本番の長い予算では低コストに
    // 保たれる。約 1000ms 未満の値はすべて 250ms の下限間隔になるため、追い出しはミリ秒単位で正確ではなく
    // 次の tick まで遅れることがある。
    if (writerIdleBudgetMs > 0) {
      const writerIdleTimeoutMsValue = writerIdleBudgetMs;
      const checkIntervalMs = Math.max(
        250,
        Math.min(5_000, Math.floor(writerIdleTimeoutMsValue / 4)),
      );
      idleTimer = setInterval(() => {
        if (res.writableEnded) return;
        // No unresolved drain stall ⇒ the writer is healthy (idle or
        // flushing); nothing to reap. This is the zero-overhead default
        // path: no per-chunk timestamps are taken anywhere.
        // 未解決の drain 停滞が無い ⇒ 書き込みは健全（アイドルまたはフラッシュ中）で回収対象なし。
        // これがオーバーヘッドゼロの既定経路で、チャンクごとのタイムスタンプはどこでも取らない。
        if (activeDrainStartedAt === undefined) return;
        const idleForMs = performance.now() - activeDrainStartedAt;
        if (idleForMs < writerIdleTimeoutMsValue) return;
        closeReason = 'writer_idle_timeout';
        terminalEventType = 'client_evicted';
        // Reuse the existing `client_evicted` taxonomy from the bridge event
        // bus so SDK reducers branch on the same frame type they already
        // handle for queue-overflow eviction; the new `reason` slot is the
        // differentiator. Write DIRECTLY here
        // (bypassing `writeWithBackpressure`) because the chain may
        // already be stuck on a `drain` that will never come — which
        // is the exact scenario this timer exists to catch. The frame
        // is buffered even when the write returns false; the close
        // below is bounded so a peer that never resumes cannot pin the
        // slot indefinitely.
        // `res.write` returning false does NOT mean the frame was lost:
        // the chunk is buffered and the buffer is at/above the high-water
        // mark. Only a THROW means the frame could not be queued. Branch
        // on the throw so a consumer that resumes reading still receives
        // the terminal frame (review R1-7).
        //
        // 日本語
        // ブリッジの EventBus にある既存の `client_evicted` の分類を再利用し、SDK のリデューサーがキュー溢れによる
        // 追い出しで既に扱っているのと同じフレーム種別で分岐できるようにする。新しい `reason` 欄が区別点になる。
        // ここでは（`writeWithBackpressure` を迂回して）直接書き込む。チェーンが決して来ない `drain` で既に
        // 詰まっている可能性があり、それこそがこのタイマーが捕まえるべき状況だからである。書き込みが false を
        // 返してもフレームはバッファに積まれる。下の切断処理には時間制限があり、読み込みを再開しない相手が
        // 接続枠を無期限に占有することはない。
        // `res.write` が false を返してもフレームが失われたわけではない。チャンクはバッファされ、バッファが
        // high-water mark（しきい値）以上になっているだけである。フレームを積めなかったことを意味するのは
        // 例外が投げられた場合のみ。例外の有無で分岐し、読み込みを再開した受信側が終端フレームを受け取れるようにする
        // （レビュー R1-7）。
        let evictionFrameFailed = false;
        try {
          const evictionFrameSettled = res.write(
            formatSseFrame({
              v: 1,
              type: 'client_evicted',
              data: {
                reason: 'writer_idle_timeout',
                errorKind: 'writer_idle_timeout',
                idleForMs,
                timeoutMs: writerIdleTimeoutMsValue,
              },
            }),
          );
          // Same accounting as the main write loop's immediate-settle
          // branch: a true return means the frame flushed below the
          // high-water mark. A false return still QUEUES the frame
          // (drain pending), so it is not counted as settled here.
          // メインの書き込みループの即時完了分岐と同じ集計: true はフレームが high-water mark 未満で
          // フラッシュされたことを意味する。false でもフレームはキューに積まれる（drain 待ち）が、
          // ここでは完了としてカウントしない。
          if (evictionFrameSettled) eventFramesWriteSettled += 1;
        } catch {
          evictionFrameFailed = true;
        }
        // Wrap stderr + res.end so an
        // EPIPE on the stderr pipe (or a synchronous throw from
        // `res.end()` against a destroyed socket) can't escape this
        // interval callback. If it did, `cleanup()` wouldn't run, the
        // heartbeat + idle timers would never clear, and every
        // subsequent tick would re-throw — turning one transient
        // failure into a permanent uncaughtException loop.
        // stderr への出力と res.end を try で包み、stderr パイプの EPIPE（あるいは破棄済みソケットに対する
        // `res.end()` の同期例外）がこの interval コールバックから漏れないようにする。漏れると `cleanup()` が
        // 実行されず、ハートビートとアイドルの両タイマーが解除されないまま、以後の tick ごとに例外が再発し、
        // 一時的な失敗が恒久的な uncaughtException のループになってしまう。
        const idleContext = {
          sessionId: diagnosticSessionId,
          clientId,
          streamId,
          connectReason,
          previousStreamId,
          idleForMs,
          timeoutMs: writerIdleTimeoutMsValue,
        };
        try {
          if (daemonLog) {
            daemonLog.warn('SSE writer idle timeout', idleContext);
          } else {
            writeStderrLine(
              `qwen serve: evicting SSE client (session ${diagnosticSessionId}) — ` +
                `writer idle for ${idleForMs}ms > ${writerIdleTimeoutMsValue}ms timeout ` +
                `(streamId=${streamId}${clientId ? `, clientId=${clientId}` : ''})`,
            );
          }
        } catch {
          /* stderr pipe closed; eviction is still happening. */
          // stderr パイプが閉じている。追い出し自体はこのまま続行する。
        }
        emitLifecycleLog(
          'qwen-code.daemon.sse.client_evicted',
          'Daemon SSE client evicted by writer idle timeout.',
          {
            'qwen-code.daemon.sse.writer_idle_for_ms': idleForMs,
            'qwen-code.daemon.sse.writer_idle_timeout_ms':
              writerIdleTimeoutMsValue,
            'qwen-code.daemon.sse.eviction_reason': 'writer_idle_timeout',
          },
        );
        cleanup();
        // Closing must actually free the listener slot. A graceful
        // res.end() queues a FIN BEHIND the unsent data in a full kernel
        // send buffer — exactly the state this reaper exists for — so
        // the FIN can never be sent and the connection lingers in
        // FIN-WAIT-1 until the peer disconnects. When the terminal frame
        // could not be queued at all (write threw), RST the socket
        // immediately: 'close' → finalize → occupancy release frees the
        // slot, matching the bus-eviction path above. When the frame WAS
        // buffered (write returned true OR false), end gracefully so a
        // consumer that resumes reading still sees the terminal frame,
        // with a bounded RST fallback in case the peer never resumes and
        // the FIN lingers anyway.
        //
        // 日本語
        // 切断によって実際にリスナーの接続枠を解放しなければならない。グレースフルな res.end() は、満杯の
        // カーネル送信バッファ内の未送信データの後ろに FIN を並べる。この回収処理が対象とするのはまさにその状態
        // なので、FIN は決して送られず、相手が切断するまで接続は FIN-WAIT-1 に残る。終端フレームをまったく
        // キューに積めなかった（write が例外を投げた）場合は即座にソケットを RST する: 'close' → finalize →
        // 占有数の解放で枠が空く（上の EventBus による追い出し経路と同じ）。フレームがバッファされた
        // （write が true または false を返した）場合は、読み込みを再開した受信側が終端フレームを見られるよう
        // グレースフルに終了し、相手が再開せず FIN が残り続ける場合に備えて時間制限付き（5 秒）の RST
        // フォールバックを用意する。
        try {
          if (!evictionFrameFailed) {
            if (!res.writableEnded) res.end();
            const forceCloseTimer = setTimeout(() => {
              forceCloseSseResponse(res);
            }, 5_000);
            forceCloseTimer.unref();
            res.once('close', () => clearTimeout(forceCloseTimer));
          } else {
            forceCloseSseResponse(res);
          }
        } catch {
          /* socket already destroyed; nothing more to do. */
          // ソケットは既に破棄済み。これ以上することはない。
        }
      }, checkIntervalMs);
      idleTimer.unref();
    }
    req.on('close', cleanup);
    // Swallow socket-level write errors. When the underlying TCP connection
    // dies (RST, mid-flight kill -9), the next `res.write` throws EPIPE.
    // Without an `error` listener Express forwards it to its default error
    // handler which logs noisily. The req.on('close') path above is what we
    // actually rely on to tear down the subscription; this listener just
    // suppresses the noise + ensures cleanup runs even if for some reason
    // the close event doesn't fire first.
    // ソケットレベルの書き込みエラーを握りつぶす。下層の TCP 接続が死ぬと（RST、通信中の kill -9）、次の
    // `res.write` が EPIPE を投げる。`error` リスナーが無いと Express が既定のエラーハンドラに転送し、
    // 騒がしくログを出す。購読の解除で実際に頼っているのは上の req.on('close') 経路で、このリスナーは
    // ノイズを抑えるとともに、何らかの理由で close イベントが先に発火しない場合でも cleanup が実行されることを保証する。
    res.on('error', (err) => {
      if (!closeReason) closeReason = 'socket_error';
      // Without this log the daemon side is blind to SSE disconnects
      // (RST, mid-flight kill -9, network blip). Cleanup still runs —
      // the listener exists primarily so Node doesn't crash on EPIPE
      // — but operators get a breadcrumb when chasing flaky clients.
      // このログが無いと、デーモン側は SSE の切断（RST、通信中の kill -9、ネットワークの瞬断）を把握できない。
      // 後片付けはいずれにせよ実行される（このリスナーは主に EPIPE で Node がクラッシュしないために存在する）が、
      // 不安定なクライアントを調査する運用者にとって手がかりになる。
      try {
        if (daemonLog) {
          daemonLog.error('SSE socket error', err, {
            sessionId: diagnosticSessionId,
            clientId,
            streamId,
            connectReason,
            previousStreamId,
          });
        } else {
          writeStderrLine(
            `qwen serve: SSE socket error (session ${diagnosticSessionId}): ${err.message} ` +
              `(streamId=${streamId}${clientId ? `, clientId=${clientId}` : ''})`,
          );
        }
      } catch {
        // Socket cleanup must proceed even when diagnostics fail.
        // 診断ログが失敗してもソケットの後片付けは進めなければならない。
      }
      cleanup();
    });

    // 【補足】イベント配信のメインループ。即時実行される async 関数（IIFE）で、ハンドラ自体は待たずに戻る。
    // iter.next() でイベントを 1 件ずつ待ち受け、終端系イベント（client_evicted / session_died /
    // session_closed）は終了理由の候補として記録しつつ、そのフレーム自体もクライアントへ書き出す。
    // イテレータが完了（done）するか、書き込み先が閉じたらループを抜ける。
    void (async () => {
      try {
        while (true) {
          const next = await iter!.next();
          if (next.done) {
            if (!closeReason) {
              closeReason = terminalCandidate ?? 'source_complete';
            }
            break;
          }
          if (res.writableEnded) break;
          if (next.value.type === 'client_evicted') {
            terminalCandidate = 'event_bus_evicted';
            terminalEventType = next.value.type;
            const reason = (next.value.data as { reason?: unknown } | null)
              ?.reason;
            if (typeof reason === 'string') {
              eventBusEvictionReason = boundedDiagnosticString(reason);
            }
          } else if (
            next.value.type === 'session_died' ||
            next.value.type === 'session_closed'
          ) {
            terminalCandidate = 'session_terminal';
            terminalEventType = next.value.type;
          }
          // Log ring eviction events for operator observability.
          // 運用者が観測できるよう、リングバッファからの追い出し（再送できない欠落）イベントをログに出す。
          // 【補足】`state_resync_required` は、再開カーソル以降のイベントを再送できない（リングバッファから既に
          // 消えた、エポック不一致、再送予算超過など）ことを示す。クライアントは loadSession で状態を読み直して回復する。
          if (next.value.type === 'state_resync_required') {
            const data = next.value.data as {
              lastDeliveredId?: number;
              earliestAvailableId?: number;
              reason?: string;
              detail?: string;
            };
            const gap =
              typeof data.earliestAvailableId === 'number' &&
              typeof data.lastDeliveredId === 'number'
                ? data.earliestAvailableId - data.lastDeliveredId - 1
                : undefined;
            const reason =
              typeof data.reason === 'string'
                ? boundedDiagnosticString(data.reason)
                : 'unknown';
            const detail =
              typeof data.detail === 'string'
                ? boundedDiagnosticString(data.detail)
                : undefined;
            const context = {
              sessionId: diagnosticSessionId,
              clientId,
              streamId,
              connectReason,
              previousStreamId,
              lastEventId: data.lastDeliveredId,
              earliestInRing: data.earliestAvailableId,
              gap,
              reason,
              detail,
            };
            try {
              if (daemonLog) {
                daemonLog.warn(
                  'SSE ring eviction detected; consumer must call loadSession to recover',
                  context,
                );
              } else {
                writeStderrLine(
                  `qwen serve: SSE ring eviction detected (session ${diagnosticSessionId}): ` +
                    `lastEventId=${data.lastDeliveredId ?? '?'}, ` +
                    `earliestInRing=${data.earliestAvailableId ?? '?'}, ` +
                    `gap=${gap ?? '?'} events, ` +
                    `reason=${typeof data.reason === 'string' ? reason : '?'}` +
                    (detail ? `, detail=${detail}` : '') +
                    `, streamId=${streamId}` +
                    (clientId ? `, clientId=${clientId}` : '') +
                    `. Consumer must call loadSession to recover.`,
                );
              }
            } catch {
              // The recovery frame must still reach the client.
              // ログが失敗しても、復旧用のフレームはクライアントに届けなければならない。
            }
            emitLifecycleLog(
              'qwen-code.daemon.sse.state_resync_required',
              'Daemon SSE state resync required.',
              {
                'qwen-code.daemon.sse.resync_reason': reason,
                ...(detail
                  ? { 'qwen-code.daemon.sse.resync_detail': detail }
                  : {}),
                ...(typeof data.lastDeliveredId === 'number'
                  ? {
                      'qwen-code.daemon.sse.resync_last_delivered_id':
                        data.lastDeliveredId,
                    }
                  : {}),
                ...(typeof data.earliestAvailableId === 'number'
                  ? {
                      'qwen-code.daemon.sse.resync_earliest_available_id':
                        data.earliestAvailableId,
                    }
                  : {}),
                ...(gap !== undefined
                  ? { 'qwen-code.daemon.sse.resync_gap_events': gap }
                  : {}),
              },
            );
          }
          const liveEvent = liveTimingEnabled;
          const serverTimestamp = next.value._meta?.['serverTimestamp'];
          const outcome = await writeWithBackpressure(
            formatSseFrame(next.value, workspaceTrusted),
          );
          if (outcome === 'closed') break;
          eventFramesWriteSettled += 1;
          if (typeof next.value.id === 'number') {
            lastEventIdWritten = next.value.id;
          }
          if (
            liveEvent &&
            typeof serverTimestamp === 'number' &&
            Number.isFinite(serverTimestamp)
          ) {
            maxLivePublishToWriteSettledMs = Math.max(
              maxLivePublishToWriteSettledMs,
              Math.max(0, Date.now() - serverTimestamp),
            );
          }
          if (next.value.type === 'replay_complete') {
            liveTimingEnabled = true;
          }
        }
      } catch (err) {
        if (!closeReason) {
          closeReason = 'iterator_error';
        }
        if (!res.writableEnded && closeReason !== 'socket_error') {
          // Don't burn an `id:` slot — `stream_error` is a terminal frame
          // emitted on the daemon side when the bridge iterator throws, so
          // it has no place in the per-session monotonic sequence and a
          // hard-coded `id: 0` would regress the client's `Last-Event-ID`
          // tracker. `formatSseFrame` omits the `id:` line when the input
          // event has no id.
          //
          // Stamp the classified error kind so UIs can render typed responses
          // (auth retry / file picker / proxy hint / etc.) rather than
          // regex-matching the human-readable `error` string. Returns
          // `undefined` for unclassified errors — SDK falls back to
          // rendering `error` text as before, so adding `errorKind` is
          // strictly additive / backward-compatible.
          //
          // 日本語
          // `id:` の番号を消費しない。`stream_error` はブリッジのイテレータが例外を投げたときにデーモン側で出す
          // 終端フレームなので、セッション単位の単調増加シーケンスには属さず、`id: 0` のように固定値を書くと
          // クライアントの `Last-Event-ID` 追跡が後退してしまう。`formatSseFrame` は入力イベントに id が無ければ
          // `id:` 行を省く。
          //
          // 分類済みのエラー種別（errorKind）を付与し、UI が人間向けの `error` 文字列を正規表現で照合するのではなく、
          // 型付きの応答（認証のやり直し / ファイル選択 / プロキシのヒント など）を表示できるようにする。
          // 分類できないエラーでは `undefined` を返し、SDK は従来どおり `error` テキストの表示にフォールバックするので、
          // `errorKind` の追加は純粋に追加的で後方互換である。
          const errorKind = mapDomainErrorToErrorKind(err);
          // Log bridge iterator errors to daemon stderr for
          // operator observability.
          // 運用者が観測できるよう、ブリッジのイテレータのエラーをデーモンの stderr に出す。
          writeStderrLine(
            `qwen serve: bridge iterator error (session ${diagnosticSessionId}): ` +
              `${errorMessage(err)}` +
              (errorKind ? ` [${errorKind}]` : ''),
          );
          const outcome = await writeWithBackpressure(
            formatSseFrame({
              v: 1,
              type: 'stream_error',
              data: {
                error: errorMessage(err),
                ...(errorKind ? { errorKind } : {}),
              },
            }),
          ).catch(() => 'closed' as const);
          if (outcome === 'settled') eventFramesWriteSettled += 1;
        }
      } finally {
        cleanup();
        if (!res.destroyed && !res.writableEnded) res.end();
      }
    })();
  });
}
