/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: hosted-harness セッションの「観測（読み取り）系」HTTP ルートを登録する。
//   - GET  /session/:id/events: ジャーナルのイベントを SSE（Server-Sent Events）でストリーム配信
//   - GET  /session/:id/status: 実行中ターンの有無、リカバリーブロック状態、リカバリー状況
//   - POST /session/:id/recovery/recheck: 回収した元ターンの後始末を再確認・完了させる
//   - GET  /session/:id/transcript: イベントのページ単位取得（カーソル方式）
//   - POST /session/:id/heartbeat: クライアントの生存通知
// また、ジャーナルの内部イベント（ManagedSessionEvent）をクライアント向けの封筒（envelope）形式へ
// 変換する eventEnvelope() を export し、./event-ingest.ts からも再利用される。
// 登録元: ../hosted-harness-session.ts の registerHostedHarnessSessionRoutes()。
import { readManagedMessageBody } from '@qwen-code/qwen-code-core/managed-runtime/managed-message-chunks.js';
import type {
  ManagedSessionDurableRef,
  ManagedSessionEvent,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import type { Application } from 'express';
import { writeStderrLineSafe } from '../../utils/stdioHelpers.js';
import { HOSTED_UUID } from '../hosted-file-history.js';
import { HOSTED_MODEL_API_ERROR_MESSAGES } from '../hosted-harness-model.js';
import { inspectHostedRecovery } from '../hosted-recovery-status.js';
import { hostedToolProgress } from '../hosted-tool-progress.js';
import { checkSseAdmission, countSseStream } from '../sse-occupancy.js';
import type { HostedRuntimeOwnership } from './runtime-ownership.js';
import { error, identity, object } from './session-http.js';
import type {
  HostedHarnessSessionOptions,
  HostedSession,
} from './session-state.js';

// 【補足】ジャーナルのイベント 1 件を、クライアント（コントロールプレーン、Java SDK など）向けの
// 封筒 { v: 1, id: シーケンス番号, type, data, promptId? } に変換する。type ごとの対応:
//   - ツール進捗があるイベント → 'session_update'（ツール呼び出しの進捗更新）
//   - message.delta → 'session_update' / agent_message_chunk（ストリーミング中のテキスト断片）
//   - message.retracted → 'message_retracted'（再試行で破棄された出力の取り消し）
//   - ユーザーの割り込みメッセージ（mid_turn_user_message）の確定 → 'user_message_consumed'
//   - アシスタント/ツール結果の確定 → 既に delta で流れていれば 'managed_journal_event'（記録のみ）、
//     そうでなければ本文を 'session_update' のチャンクとして 1 回だけ出す
//   - turn.settled → 'turn_complete'（完了・キャンセル）または 'turn_error'（コード付きの失敗）
//   - その他 → 'managed_journal_event'（中身無しの通知）
// streamedDeltaIds は「既に delta として流した messageId」の集合で、同じ本文の二重出力を防ぐ。
// 呼び出し元: このファイルの /events と /transcript、./event-ingest.ts。
export async function eventEnvelope(
  session: HostedSession,
  event: ManagedSessionEvent,
  streamedDeltaIds: Set<string>,
): Promise<{
  v: 1;
  id: number;
  type: string;
  data: Record<string, unknown>;
  promptId?: string;
}> {
  const sessionId =
    session.managed.authority.sessionHeader.sessionKey.sessionId;
  const progress = await hostedToolProgress(session.managed, event);
  if (progress && event.kind !== 'message.committed') {
    return {
      v: 1,
      id: event.sequence,
      type: 'session_update',
      promptId: progress.promptId,
      data: { sessionId, update: progress.update },
    };
  }
  if (event.kind === 'message.delta') {
    const text = event.payload['text'];
    const turnId = event.payload['turnId'];
    const messageId = event.payload['messageId'];
    if (typeof messageId === 'string') streamedDeltaIds.add(messageId);
    return {
      v: 1,
      id: event.sequence,
      type: 'session_update',
      ...(typeof turnId === 'string' ? { promptId: turnId } : {}),
      data: {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: typeof text === 'string' ? text : '',
          },
        },
      },
    };
  }
  if (event.kind === 'message.retracted') {
    // A restarted model attempt retracts the orphaned prefix it published
    // (#13319). The coordinator blanks the turn's deltas from
    // `fromSequence` onward and announces the repair as `stream.reconciled`.
    // 再開されたモデル試行は、自分が公開済みだった孤立した前半部分を取り消す（#13319）。
    // コーディネーターはそのターンの delta を `fromSequence` 以降空にし、修復を
    // `stream.reconciled` として通知する。
    const turnId = event.payload['turnId'];
    return {
      v: 1,
      id: event.sequence,
      type: 'message_retracted',
      ...(typeof turnId === 'string' ? { promptId: turnId } : {}),
      data: {
        sessionId,
        turnId: event.payload['turnId'],
        messageId: event.payload['messageId'],
        fromSequence: event.payload['fromSequence'],
        ...(event.payload['throughSequence'] !== undefined
          ? {
              throughSequence: event.payload['throughSequence'],
              sourceBootId: event.payload['sourceBootId'],
              sourceEventEpoch: event.payload['sourceEventEpoch'],
            }
          : {}),
      },
    };
  }
  // 【補足】'umsg_' で始まる messageId のユーザーメッセージ確定。本文はジャーナル本体ではなく
  // 永続リソース（contentRef）に別保存されているので、readManagedMessageBody() で読み出して JSON を復元する。
  // `as unknown as T` は型を強制的に変換する二段階のアサーション（実行時の検査は無い）。
  if (
    event.kind === 'message.committed' &&
    event.payload['role'] === 'user' &&
    String(event.payload['messageId']).startsWith('umsg_')
  ) {
    const message = JSON.parse(
      (
        await readManagedMessageBody(
          (ref) => session.managed.resources.read(ref),
          event.payload['contentRef'] as unknown as ManagedSessionDurableRef,
        )
      ).toString('utf8'),
    ) as ChatRecord;
    if (message.subtype !== 'mid_turn_user_message')
      return {
        v: 1,
        id: event.sequence,
        type: 'managed_journal_event',
        data: { sessionId },
      };
    return {
      v: 1,
      id: event.sequence,
      type: 'user_message_consumed',
      promptId: message.daemonPromptId,
      data: {
        sessionId,
        messageId: message.uuid,
        parts: message.message?.parts ?? [],
      },
    };
  }
  if (
    event.kind === 'message.committed' &&
    (event.payload['role'] === 'assistant' ||
      event.payload['role'] === 'tool_result')
  ) {
    const ref = event.payload['contentRef'];
    if (ref && typeof ref === 'object') {
      const message = JSON.parse(
        (
          await readManagedMessageBody(
            (bodyRef) => session.managed.resources.read(bodyRef),
            ref as unknown as ManagedSessionDurableRef,
          )
        ).toString('utf8'),
      ) as ChatRecord;
      const text =
        message.message?.parts
          ?.filter((part) => !part.thought)
          .map((part) => part.text ?? '')
          .join('') ?? '';
      // A message whose text already streamed as message.delta events must not
      // project a second chunk, or from-scratch consumers would see it twice.
      // 本文が既に message.delta イベントとして流れたメッセージは、2 つ目のチャンクを出してはならない。
      // さもないと最初から読み直す利用者には同じ本文が 2 回見えてしまう。
      // 【補足】ツール結果や functionCall（ツール呼び出し）を含むメッセージも、チャンクではなく
      // 記録（record）そのものとして渡す。
      const streamed = streamedDeltaIds.has(message.uuid);
      if (
        message.type === 'tool_result' ||
        message.message?.parts?.some((part) => part.functionCall) ||
        streamed
      ) {
        return {
          v: 1,
          id: event.sequence,
          type: 'managed_journal_event',
          ...(message.daemonPromptId
            ? { promptId: message.daemonPromptId }
            : {}),
          data: {
            sessionId,
            record: message,
            ...(progress ? { update: progress.update } : {}),
          },
        };
      }
      return {
        v: 1,
        id: event.sequence,
        type: 'session_update',
        ...(message.daemonPromptId ? { promptId: message.daemonPromptId } : {}),
        data: {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text },
          },
        },
      };
    }
  }
  if (event.kind === 'turn.settled') {
    const promptId = event.payload['turnId'] as string;
    const outcome = event.payload['outcome'];
    if (outcome === 'completed' || outcome === 'cancelled') {
      return {
        v: 1,
        id: event.sequence,
        type: 'turn_complete',
        promptId,
        data: {
          sessionId,
          promptId,
          stopReason: event.payload['stopReason'] ?? 'end_turn',
        },
      };
    }
    // A deadline expiry keeps its own error code so the coordinator's
    // projection stays distinguishable from both a cancellation and an
    // unattributed failure.
    // 期限切れ（deadline expiry）は独自のエラーコードを保つ。これにより、コーディネーター側の投影が
    // キャンセルとも原因不明の失敗とも区別できる。
    // 【補足】以下は stopReason からクライアント向けエラーコードとメッセージへの対応付け。
    // モデル API エラーが最優先で、次に期限切れ、モデル利用不可、ストア利用不可、画像非対応、
    // ラウンド上限、最後に汎用の hosted_turn_failed の順で判定する（入れ子の三項演算子）。
    // Object.hasOwn は「自身のプロパティとして持つか」の判定（プロトタイプ由来を除外）。
    const expired = event.payload['stopReason'] === 'deadline_exceeded';
    const modelUnavailable =
      event.payload['stopReason'] === 'model_unavailable';
    const storeUnavailable =
      event.payload['stopReason'] === 'managed_session_store_unavailable';
    const roundLimit = event.payload['stopReason'] === 'model_round_limit';
    const imageUnsupported =
      event.payload['stopReason'] === 'image_input_unsupported';
    const stopReason = event.payload['stopReason'];
    const modelApiFailure =
      typeof stopReason === 'string' &&
      Object.hasOwn(HOSTED_MODEL_API_ERROR_MESSAGES, stopReason)
        ? (stopReason as keyof typeof HOSTED_MODEL_API_ERROR_MESSAGES)
        : undefined;
    return {
      v: 1,
      id: event.sequence,
      type: 'turn_error',
      promptId,
      data: {
        sessionId,
        promptId,
        code:
          modelApiFailure ??
          (expired
            ? 'hosted_turn_deadline_exceeded'
            : modelUnavailable
              ? 'model_unavailable'
              : storeUnavailable
                ? 'managed_session_store_unavailable'
                : imageUnsupported
                  ? 'image_input_unsupported'
                  : roundLimit
                    ? 'hosted_turn_limit_exceeded'
                    : 'hosted_turn_failed'),
        message: modelApiFailure
          ? HOSTED_MODEL_API_ERROR_MESSAGES[modelApiFailure]
          : expired
            ? 'The Hosted Harness Turn exceeded its deadline.'
            : imageUnsupported
              ? 'The selected model does not support image input. Choose a model with image support or remove the image.'
              : roundLimit
                ? 'The Hosted Harness Turn reached its configured model round limit.'
                : 'Hosted Harness turn failed.',
      },
    };
  }
  return {
    v: 1,
    id: event.sequence,
    type: 'managed_journal_event',
    data: { sessionId },
  };
}

// 【補足】観測系ルートを Express アプリに登録する。引数は分割代入（destructuring）で受け取る
// 名前付き引数のスタイル（Java ならパラメータオブジェクト）。epoch はデーモン起動ごとに変わる値
// （contract.bootId 由来）で、再起動をまたいだイベントカーソルの誤用を検出するのに使う。
export function registerHostedObservationRoutes({
  app,
  sessions,
  epoch,
  options,
  cleanupOriginalRecovery,
}: {
  app: Application;
  sessions: Map<string, HostedSession>;
  epoch: string;
  options: HostedHarnessSessionOptions | undefined;
  cleanupOriginalRecovery: HostedRuntimeOwnership['cleanupOriginalRecovery'];
}): void {
  // 【補足】SSE によるイベント配信。処理手順:
  //   1. 本人確認（identity）、epoch の一致確認（不一致は 409: 再起動後の古いカーソル）。
  //   2. Last-Event-ID ヘッダーを再開カーソルとして検証（0〜コミット済みシーケンス）。
  //   3. SSE の同時接続上限を確認（checkSseAdmission）し、ヘッダーを送出。
  //   4. 250ms ごとの pump() で、カーソル以降のイベントを最大 256 件ずつ封筒化して書き出す。
  //   5. 15 秒ごとに keepalive コメントを送り、アイドル監視で切断されないようにする。
  //   6. バックプレッシャー（res.write が false）・失敗・セッション close では stop() で終了する。
  app.get('/session/:id/events', (req, res) => {
    const session = identity(req, sessions);
    if (!session) return error(res, 404, 'hosted_session_not_found');
    if (
      req.get('X-Qwen-Event-Epoch') &&
      req.get('X-Qwen-Event-Epoch') !== epoch
    )
      return error(res, 409, 'hosted_event_epoch_mismatch');
    const after = Number(req.get('Last-Event-ID') ?? '0');
    if (
      !Number.isSafeInteger(after) ||
      after < 0 ||
      after > session.managed.authority.committedSequence
    )
      return error(res, 400, 'invalid_event_cursor');
    if (
      !checkSseAdmission({
        surface: 'hostedEvents',
        req,
        res,
        caps: options?.sseAdmissionCaps,
        daemonLog: options?.daemonLog,
        logContext: { sessionId: req.params['id'] },
      })
    ) {
      return;
    }
    countSseStream('hostedEvents', req, res);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-store');
    // Disable proxy buffering (nginx): the keepalives below exist to put
    // bytes on the wire during quiet phases, and a buffering intermediary
    // would hold them until the client's idle watchdog aborts a healthy
    // stream. The event-stream content type alone doesn't always reach
    // the client through every proxy.
    // プロキシのバッファリングを無効化する（nginx）: 下の keepalive は静かな期間にも回線へバイトを
    // 流すためにあり、バッファリングする中継があると、クライアントのアイドル監視が健全なストリームを
    // 中断するまでそれを溜め込んでしまう。event-stream の Content-Type だけでは、すべてのプロキシを
    // 通してクライアントに届くとは限らない。
    res.setHeader('X-Accel-Buffering', 'no');
    res.setHeader('X-Qwen-Event-Epoch', epoch);
    res.flushHeaders();
    let cursor = after;
    let busy = false;
    // Seeded once per stream, then updated as deltas flow: a committed
    // message whose text streamed must not project a second chunk.
    // ストリームごとに 1 回初期化し、その後は delta が流れるたびに更新する: 本文がストリーム済みの
    // 確定メッセージは 2 つ目のチャンクを出してはならない。
    const streamedDeltaIds = new Set(
      session.managed.authority
        .eventsInSequenceRange(1, after)
        .filter((event) => event.kind === 'message.delta')
        .map((event) => event.payload['messageId'] as string),
    );
    // 【補足】busy フラグで pump の多重実行を防ぐ（setInterval のコールバックと初回呼び出しが重ならないように）。
    // res.write() が false を返すのは送信バッファが満杯（バックプレッシャー）のときで、ここでは待たずに
    // ストリームを閉じる。クライアントは Last-Event-ID で再接続して続きから読める設計と思われる【推測】。
    const pump = async (): Promise<void> => {
      if (busy || res.destroyed || res.writableEnded) return;
      if (cursor >= session.managed.authority.committedSequence) return;
      busy = true;
      try {
        for (const event of session.managed.authority.readEvents({
          afterSequence: cursor,
          limit: 256,
        })) {
          const envelope = await eventEnvelope(
            session,
            event,
            streamedDeltaIds,
          );
          if (res.destroyed || res.writableEnded) return;
          const writable = res.write(
            `id: ${event.sequence}\nevent: ${envelope.type}\ndata: ${JSON.stringify(envelope)}\n\n`,
          );
          cursor = event.sequence;
          if (!writable) {
            stop();
            return;
          }
        }
      } catch (cause) {
        writeStderrLineSafe(
          `qwen serve: Hosted Harness event stream failed: ${String(cause)}`,
        );
        stop();
      } finally {
        busy = false;
      }
    };
    const timer = setInterval(() => {
      void pump();
    }, 250);
    timer.unref();
    // Mirror the primary route's keepalive: while no event is committed
    // the pump writes nothing, and clients bound that silence with an
    // idle watchdog (the Java SDK defaults to 45s), so a healthy but
    // quiet stream must still put bytes on the wire.
    // 主要ルートの keepalive に合わせる: イベントがコミットされない間 pump は何も書かず、クライアントは
    // その沈黙をアイドル監視で制限する（Java SDK の既定は 45 秒）ので、健全だが静かなストリームでも
    // 回線にバイトを流し続けなければならない。
    // 【補足】`: keepalive` は SSE のコメント行で、クライアントのイベントとしては扱われない。
    // timer.unref() はこのタイマーだけが残っていてもプロセス終了を妨げないようにする Node.js の機能。
    const keepaliveTimer = setInterval(() => {
      if (res.destroyed || res.writableEnded) return;
      res.write(': keepalive\n\n');
    }, 15_000);
    keepaliveTimer.unref();
    // stop funnels every teardown path — backpressure, pump failure,
    // session close — through both timer clears; it is declared after
    // the timers so it can clear them unconditionally, and the
    // synchronous route body registers it before any path can fire.
    // stop は、あらゆる後始末経路（バックプレッシャー、pump の失敗、セッションの close）を両方の
    // タイマー解除へ集約する。タイマーの後で宣言しているので無条件に解除でき、同期的なルート本体が
    // どの経路も発火しうる前にこれを登録する。
    // 【補足】session.streams に登録された stop は、セッションの close 時に呼ばれて SSE を終了させる。
    const stop = (): void => {
      clearInterval(timer);
      clearInterval(keepaliveTimer);
      if (!res.destroyed && !res.writableEnded) res.end();
    };
    session.streams.add(stop);
    res.on('close', () => {
      clearInterval(timer);
      clearInterval(keepaliveTimer);
      session.streams.delete(stop);
    });
    void pump();
  });

  app.get('/session/:id/status', async (req, res) => {
    // A control-plane instance that did not load the Session reads the same
    // committed evidence without a client id; a mismatched one is refused.
    // セッションをロードしていないコントロールプレーンのインスタンスは、クライアント ID 無しで
    // 同じコミット済みの証拠を読める。ID が一致しないものは拒否する。
    // 【補足】inspectHostedRecovery() の await の後で identity() を再確認しているのは、待っている間に
    // セッションが閉じられたり別クライアントに渡ったりした場合に古い情報を返さないため。
    const unattached = req.get('X-Qwen-Client-Id') === undefined;
    const session = identity(req, sessions, unattached);
    if (!session) return error(res, 404, 'hosted_session_not_found');
    const promptId = req.query['promptId'];
    if (
      promptId !== undefined &&
      (typeof promptId !== 'string' || !HOSTED_UUID.test(promptId))
    )
      return error(res, 400, 'invalid_managed_runtime_recovery');
    const recovery = await inspectHostedRecovery(session, promptId);
    if (identity(req, sessions, unattached) !== session)
      return error(res, 404, 'hosted_session_not_found');
    res.json({
      sessionId: req.params['id'],
      hasActivePrompt: !!session.active || session.recoveredTurn !== undefined,
      recoveryBlocked:
        session.blocked ||
        (session.mcp?.recoveryBlocked ?? false) ||
        (session.hooks?.hasPendingOperations ?? false),
      ...(session.recoveryReason === undefined
        ? {}
        : { recoveryReason: session.recoveryReason }),
      recovery,
    });
  });
  // 【補足】セッション ID ごとの進行中のリカバリー後始末。同じセッションへの recheck が並行して来ても
  // 後始末処理を 1 本にまとめ（同じ Promise を共有）、二重実行を防ぐ。
  const recoveryCleanups = new Map<
    string,
    { promptId: string; pending: Promise<void> }
  >();
  // 【補足】リカバリー再確認。処理手順:
  //   1. 進行中の後始末が無ければ、現在のシーケンスを控えてリカバリー状況を調べる。
  //   2. 調査中に状態が変わっておらず、次のターンが既に許可されていれば 202 で即答。
  //   3. セッションが別物になった、シーケンスが進んだ、実行中/処理中のものがある、
  //      状態が cleanup_pending でない等なら 409 hosted_turn_recovery_required。
  //   4. それ以外は hooksBusy を立てて cleanupOriginalRecovery()（./runtime-ownership.ts）を開始し、
  //      完了時（finally）にフラグと登録を外す。
  //   5. 別の promptId で進行中なら 409、後始末が成功すれば 202、失敗すれば 503。
  // hooksBusy を立てるのは、後始末の間に新しいターンや Hook 操作が入らないようにするためと思われる【推測】。
  app.post('/session/:id/recovery/recheck', async (req, res) => {
    const session = identity(req, sessions);
    if (!session) return error(res, 404, 'hosted_session_not_found');
    const promptId = object(req.body)?.['promptId'];
    if (typeof promptId !== 'string' || !HOSTED_UUID.test(promptId))
      return error(res, 400, 'invalid_managed_runtime_recovery');
    const sessionId = req.params['id'];
    let cleanup = recoveryCleanups.get(sessionId);
    if (!cleanup) {
      const sequence = session.managed.authority.committedSequence;
      const recovery = await inspectHostedRecovery(session, promptId);
      cleanup = recoveryCleanups.get(sessionId);
      if (!cleanup) {
        if (
          identity(req, sessions) === session &&
          session.managed.authority.committedSequence === sequence &&
          recovery.nextTurnAllowed
        ) {
          res.status(202).json({ accepted: true, promptId });
          return;
        }
        if (
          identity(req, sessions) !== session ||
          session.managed.authority.committedSequence !== sequence ||
          session.active ||
          session.recoveredTurn ||
          session.hooksBusy ||
          session.mcpBusy ||
          session.mcpRecovering ||
          session.mcpClosing ||
          !recovery.inputSettled ||
          !recovery.continuationReady ||
          recovery.state !== 'cleanup_pending'
        )
          return error(res, 409, 'hosted_turn_recovery_required');
        session.hooksBusy = true;
        const pending = cleanupOriginalRecovery(session, promptId).finally(
          () => {
            session.hooksBusy = false;
            recoveryCleanups.delete(sessionId);
          },
        );
        cleanup = { promptId, pending };
        recoveryCleanups.set(sessionId, cleanup);
      }
    }
    if (cleanup.promptId !== promptId)
      return error(res, 409, 'hosted_recovery_identity_mismatch');
    try {
      await cleanup.pending;
      res.status(202).json({ accepted: true, promptId });
    } catch {
      error(res, 503, 'hosted_turn_recovery_required');
    }
  });
  // 【補足】イベントのページ取得。cursor（このシーケンスより後）と limit（1〜256）を検証し、
  // ページ内の最後のシーケンスまでに流れた delta を集めてから封筒化する（/events と同じ二重出力防止）。
  // まだ続きがあれば hasMore=true と nextCursor（文字列）を返す。非同期処理は即時実行の async 関数で包み、
  // 失敗時は 503 を返す。
  app.get('/session/:id/transcript', (req, res) => {
    const session = identity(req, sessions);
    if (!session) return error(res, 404, 'hosted_session_not_found');
    const cursor = Number(req.query['cursor'] ?? '0');
    const limit = Number(req.query['limit'] ?? '100');
    if (
      !Number.isSafeInteger(cursor) ||
      cursor < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 256
    )
      return error(res, 400, 'invalid_transcript_page');
    void (async () => {
      try {
        const events: unknown[] = [];
        const page = session.managed.authority.readEvents({
          afterSequence: cursor,
          limit,
        });
        const last = page.at(-1)?.sequence ?? cursor;
        const streamedDeltaIds = new Set(
          session.managed.authority
            .eventsInSequenceRange(1, last)
            .filter((event) => event.kind === 'message.delta')
            .map((event) => event.payload['messageId'] as string),
        );
        for (const event of page)
          events.push(await eventEnvelope(session, event, streamedDeltaIds));
        res.json({
          v: 1,
          sessionId: req.params['id'],
          events,
          hasMore: last < session.managed.authority.committedSequence,
          ...(last < session.managed.authority.committedSequence
            ? { nextCursor: String(last) }
            : {}),
        });
      } catch {
        error(res, 503, 'managed_transcript_unavailable');
      }
    })();
  });
  // 【補足】ハートビート。本人確認が通れば現在時刻を lastSeenAt として返すだけで、状態は変更しない。
  app.post('/session/:id/heartbeat', (req, res) => {
    const session = identity(req, sessions);
    if (!session) return error(res, 404, 'hosted_session_not_found');
    res.json({
      sessionId: req.params['id'],
      clientId: session.clientId,
      lastSeenAt: Date.now(),
    });
  });
}
