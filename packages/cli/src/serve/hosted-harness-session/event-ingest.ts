/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: hosted-harness セッションのイベント（ターン中にジャーナルへコミットされた
// メッセージ・ツール呼び出し等）を、コントロールプレーンへ「プッシュ」で送り届ける仕組み（event ingest）。
// 通常クライアントは SSE でイベントを取りに来る（pull）が、work poll 経由でしか到達できない
// セッションでは、このハーネス側が定期的に stores.ingestEvents() で送る（push）。
// 主な利用箇所:
//   - ./turn.ts: プロンプト要求がイベント配送（eventDelivery、push 指定）を含むとき startHostedEventIngest() を呼ぶ
//   - ./session-suspension.ts: アイドル停止時に pause() し、flush()/park() で残りを送り切る
//   - ../hosted-harness-session.ts: registerHostedEventPushRoute() で POST /session/:id/events/push を登録
import {
  ManagedSessionStoreHttpError,
  ManagedSessionStoreTransportError,
  type ManagedEventIngestRequest,
} from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import type { Application } from 'express';
import { writeStderrLineSafe } from '../../utils/stdioHelpers.js';
import { HOSTED_UUID } from '../hosted-file-history.js';
import { eventEnvelope } from './observation-routes.js';
import { error, identity, object } from './session-http.js';
import type { HostedSession } from './session-state.js';

// 【補足】1 回の送信に含める最大イベント数、ingest が not_ready を返し続けたときに諦めるまでの時間、
// リース更新（何も送るものが無くても空送信して生存を伝える）間隔の既定値。
const MAX_EVENTS = 64;
const NOT_READY_LIMIT_MS = 60_000;
const DEFAULT_RENEW_AFTER_MS = 20_000;

/** Pushes one admitted Turn's committed envelopes to the control plane. （受理された 1 ターン分のコミット済みイベント封筒（envelope）をコントロールプレーンへプッシュする。） */
export interface HostedEventIngest {
  /** Stops pushing and waits for a request in flight. （プッシュを止め、送信中のリクエストの完了を待つ。） */
  pause(): Promise<void>;
  /** Drains committed events after pause and before sealing the writer. （pause の後、書き込み側を封印（seal）する前に、コミット済みイベントを送り切る。） */
  flush(): Promise<void>;
  /** After a clean seal: posts the remaining tail with the park marker. （正常に封印できた後、残りの末尾イベントを park（停止）マーカー付きで送る。） */
  park(): Promise<void>;
  stop(): void;
}

// 【補足】1 ターン分のイベントプッシュを開始し、制御用ハンドルを返す。
// options:
//   - afterSequence: この番号より後のイベントから送る（コントロールプレーンが既に消費した位置）
//   - intervalMs: ポーリング間隔（既定 250ms）
// 状態変数:
//   - cursor: コントロールプレーンが受け取り済みのシーケンス番号（receipt やエラー応答で補正される）
//   - streamedDeltaIds / seededThrough: 既に delta として送ったメッセージ ID の集合と、その集合を
//     計算した時点のシーケンス。cursor が動いたら再計算する
//   - renewAfterMs / lastSentAt: 空送信によるリース更新のタイミング管理
//   - notReadySince: not_ready が続いた開始時刻
//   - stopped / paused / inFlight: 停止・一時停止・送信中 Promise（多重送信の防止）
export function startHostedEventIngest(options: {
  readonly session: HostedSession;
  readonly sessionId: string;
  readonly epoch: string;
  readonly promptId: string;
  readonly turnId: string;
  readonly afterSequence: number;
  readonly intervalMs?: number;
}): HostedEventIngest {
  const { session, sessionId, epoch, promptId, turnId } = options;
  const stores = session.stores!;
  const authority = session.managed.authority;
  let cursor = options.afterSequence;
  // The deltas already streamed through `seededThrough`, as the events
  // route keeps them, so a committed message never projects a second chunk.
  // `seededThrough` までにストリーム済みの delta（events ルートが保持するのと同じもの）。
  // これにより、コミット済みメッセージが 2 つ目のチャンクとして重複して射影されない。
  let streamedDeltaIds = new Set<string>();
  let seededThrough = -1;
  let renewAfterMs = DEFAULT_RENEW_AFTER_MS;
  let lastSentAt = 0;
  let notReadySince: number | undefined;
  let stopped = false;
  let paused = false;
  let inFlight: Promise<void> | undefined;

  // 【補足】finish: 恒久停止。タイマー解除、session.streams からの登録解除、
  // eventIngests マップからの自分自身の削除（後から別ハンドルに置き換わっていれば消さない）を行う。
  const finish = (): void => {
    stopped = true;
    clearInterval(timer);
    session.streams.delete(stop);
    if (session.eventIngests?.get(promptId) === handle)
      session.eventIngests.delete(promptId);
  };
  const stop = (): void => finish();

  // 【補足】batch: cursor より後のコミット済みイベントを最大 MAX_EVENTS 件読み、
  // observation-routes.ts の eventEnvelope() で SSE と同じ形式の封筒に変換する。
  // through は今回含めた最後のシーケンス番号。
  const batch = async (): Promise<{ events: unknown[]; through: number }> => {
    if (seededThrough !== cursor) {
      streamedDeltaIds = new Set(
        authority
          .eventsInSequenceRange(1, cursor)
          .filter((event) => event.kind === 'message.delta')
          .map((event) => event.payload['messageId'] as string),
      );
    }
    const events: unknown[] = [];
    let through = cursor;
    for (const event of authority.readEvents({
      afterSequence: cursor,
      limit: MAX_EVENTS,
    })) {
      events.push(await eventEnvelope(session, event, streamedDeltaIds));
      through = event.sequence;
    }
    seededThrough = through;
    return { events, through };
  };

  // 【補足】send: ストアの ingestEvents へ送信し、エラー種別ごとに扱いを分ける。
  //   - 成功: cursor とリース更新間隔を受領書（receipt）で更新。終端なら finish()
  //   - 通信障害（Transport）: 何もせず次の tick で再試行
  //   - cursor_mismatch: 相手が報告した cursor に合わせて再送
  //   - not_ready: 最大 NOT_READY_LIMIT_MS（60 秒）まで再試行
  //   - 5xx / 競合リトライ枯渇 / recovery_blocked の終了拒否: 再試行
  //   - それ以外: ログを出して恒久停止
  // `??=` は「左辺が null/undefined のときだけ代入」する演算子。
  const send = async (request: ManagedEventIngestRequest): Promise<void> => {
    try {
      const receipt = await stores.ingestEvents(request);
      notReadySince = undefined;
      lastSentAt = Date.now();
      cursor = receipt.cursor;
      renewAfterMs = receipt.leaseRenewAfterMillis;
      if (receipt.terminal || request.end !== undefined) finish();
      return;
    } catch (cause) {
      if (cause instanceof ManagedSessionStoreTransportError) return;
      if (cause instanceof ManagedSessionStoreHttpError) {
        const reported = cause.details?.['cursor'];
        if (
          cause.remoteCode === 'managed_event_ingest_cursor_mismatch' &&
          typeof reported === 'number'
        ) {
          cursor = reported;
          return;
        }
        if (cause.remoteCode === 'managed_event_ingest_not_ready') {
          notReadySince ??= Date.now();
          if (Date.now() - notReadySince < NOT_READY_LIMIT_MS) return;
        } else if (
          cause.status >= 500 ||
          cause.contentionExhausted ||
          (request.end === 'recovery_blocked' &&
            cause.remoteCode === 'managed_event_ingest_end_refused')
        ) {
          return;
        }
      }
      writeStderrLineSafe(
        `qwen serve: Hosted Session ${sessionId} stopped event ingest for ${promptId}: ${String(cause)}`,
      );
      finish();
    }
  };

  // The control plane's recovery probe, evaluated where its evidence lives.
  // コントロールプレーン向けのリカバリー判定。判断材料（証拠）があるこの場所で評価する。
  // 【補足】実行中ターンも回復中ターンも無いのに、セッションがブロック・MCP リカバリーブロック・
  // 未完了フック操作のいずれかを抱えている状態を「recovery_blocked」とみなす。
  const recoveryBlocked = (): boolean =>
    session.active === undefined &&
    session.recoveredTurn === undefined &&
    (session.blocked ||
      (session.mcp?.recoveryBlocked ?? false) ||
      (session.hooks?.hasPendingOperations ?? false));

  // 【補足】tick: タイマーから定期的に呼ばれる 1 回分の送信。新しいイベントが無く、ブロック状態でもなく、
  // リース更新時刻にも達していなければ何も送らない。全コミット分を読み終えて recovery_blocked なら
  // end: 'recovery_blocked' を付けて送る。送信 Promise を inFlight に保持して多重実行を防ぎ、
  // finally で解放する。
  const tick = async (): Promise<void> => {
    if (stopped || paused || inFlight) return;
    inFlight = (async () => {
      const { events, through } = await batch();
      const blocked =
        through === authority.committedSequence && recoveryBlocked();
      if (
        events.length === 0 &&
        !blocked &&
        Date.now() - lastSentAt < renewAfterMs
      )
        return;
      await send({
        eventEpoch: epoch,
        turnId,
        promptId,
        afterSequence: cursor,
        throughSequence: through,
        events,
        ...(blocked ? { end: 'recovery_blocked' as const } : {}),
      });
    })()
      .catch((cause: unknown) => {
        writeStderrLineSafe(
          `qwen serve: Hosted Session ${sessionId} event ingest failed: ${String(cause)}`,
        );
      })
      .finally(() => {
        inFlight = undefined;
      });
    await inFlight;
  };

  // 【補足】外部に返す制御ハンドル。flush は cursor が進まなくなるか全件送り終えるまでループする。
  // park は pause → 全コミット分を読み切れた場合のみ end: 'parked' を付けて送信 → finish の順。
  const handle: HostedEventIngest = {
    async pause() {
      paused = true;
      clearInterval(timer);
      await inFlight;
    },
    async flush() {
      try {
        while (!stopped && cursor < authority.committedSequence) {
          const before = cursor;
          const { events, through } = await batch();
          if (events.length === 0) return;
          await send({
            eventEpoch: epoch,
            turnId,
            promptId,
            afterSequence: before,
            throughSequence: through,
            events,
          });
          if (cursor <= before) return;
        }
      } catch (cause) {
        writeStderrLineSafe(
          `qwen serve: Hosted Session ${sessionId} event ingest flush failed: ${String(cause)}`,
        );
      }
    },
    async park() {
      await handle.pause();
      if (stopped) return;
      try {
        const { events, through } = await batch();
        if (through === authority.committedSequence)
          await send({
            eventEpoch: epoch,
            turnId,
            promptId,
            afterSequence: cursor,
            throughSequence: through,
            events,
            end: 'parked',
          });
      } catch (cause) {
        writeStderrLineSafe(
          `qwen serve: Hosted Session ${sessionId} park marker failed: ${String(cause)}`,
        );
      } finally {
        finish();
      }
    },
    stop,
  };

  // 【補足】開始処理: タイマー起動（unref でプロセス終了を妨げない）、同じ promptId の既存 ingest を停止して
  // 置き換え、セッションの streams に stop を登録（セッション close 時に一緒に止まる）、初回 tick を即実行。
  // なお timer / handle は上の関数内で参照されているが、呼ばれるのはこれらの初期化後なので問題ない。
  const timer = setInterval(() => void tick(), options.intervalMs ?? 250);
  timer.unref();
  session.eventIngests?.get(promptId)?.stop();
  session.eventIngests ??= new Map();
  session.eventIngests.set(promptId, handle);
  session.streams.add(stop);
  void tick();
  return handle;
}

/**
 * Where the control plane would open an event stream for a Session it reaches
 * only through this Harness's work poll, it hands the Turn's dispatch lease to
 * this Harness first and asks it to push from the consumed cursor instead.
 *
 * 日本語
 * コントロールプレーンが、このハーネスの work poll 経由でしか到達できないセッションに対して
 * イベントストリームを開くような場面では、代わりにまずターンの投入リース（dispatch lease）を
 * このハーネスに渡し、消費済みの cursor からプッシュするよう依頼する。
 *
 * 【補足】POST /session/:id/events/push の検証:
 *   - turnId（1〜64 文字）、promptId（UUID）、eventEpoch（文字列）、afterSequence（0 以上の整数）
 *   - eventEpoch がこのブートの epoch と違えば 409（別ブートの古い依頼を拒否）
 *   - afterSequence がコミット済み位置を超えていれば 400
 *   - ストアが無ければ 409
 * 受理すると startHostedEventIngest を開始し、202 を即返す（送信は非同期に続く）。
 */
export function registerHostedEventPushRoute(
  app: Application,
  sessions: Map<string, HostedSession>,
  epoch: string,
): void {
  app.post('/session/:id/events/push', (req, res) => {
    const session = identity(req, sessions);
    if (!session) return error(res, 404, 'hosted_session_not_found');
    const body = object(req.body);
    const turnId = body?.['turnId'];
    const promptId = body?.['promptId'];
    const afterSequence = body?.['afterSequence'];
    if (
      typeof turnId !== 'string' ||
      turnId.length === 0 ||
      turnId.length > 64 ||
      typeof promptId !== 'string' ||
      !HOSTED_UUID.test(promptId) ||
      typeof body?.['eventEpoch'] !== 'string' ||
      !Number.isSafeInteger(afterSequence) ||
      (afterSequence as number) < 0
    )
      return error(res, 400, 'invalid_hosted_event_delivery');
    if (body['eventEpoch'] !== epoch)
      return error(res, 409, 'hosted_event_epoch_mismatch');
    if ((afterSequence as number) > session.managed.authority.committedSequence)
      return error(res, 400, 'invalid_event_cursor');
    if (!session.stores)
      return error(res, 409, 'hosted_event_ingest_unavailable');
    startHostedEventIngest({
      session,
      sessionId: req.params['id'],
      epoch,
      promptId,
      turnId,
      afterSequence: afterSequence as number,
    });
    res.status(202).json({ accepted: true, promptId });
  });
}
