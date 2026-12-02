/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: hosted-harness セッションの「オートメーション（定期実行スケジュール・
// 自動実行ラン）」操作ルート POST /session/:id/automations/operations を登録する。
// コントロールプレーン（スケジューラ側）が define_schedule / retire_schedule / fire_run /
// cancel_run / reconcile_run の各操作をこのルートへ送り、セッションのジャーナル（追記型の記録）
// に反映する。実際の記録処理は ../hosted-automation-session.ts（session.automations）が担う。
// 呼び出し元: ../hosted-harness-session.ts の registerHostedHarnessSessionRoutes() から
// registerHostedAutomationRoutes(app, sessions) として登録される。
import {
  ManagedSessionStoreHttpError,
  ManagedSessionStoreTransportError,
} from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import {
  AutomationGateInvalidError,
  automationInputId,
  automationRunId,
  MANAGED_AUTOMATION_LIMITS,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-automation-operations.js';
import type {
  AutomationRun,
  Schedule,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-automation-record.js';
import { ManagedSessionConflictError } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import {
  ManagedSessionAppendUnsettledError,
  ManagedSessionJournalFencedError,
  ManagedSessionModeGateError,
  ManagedSessionRecordError,
  ManagedSessionWritesStoppedError,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type { Application } from 'express';
import { writeStderrLineSafe } from '../../utils/stdioHelpers.js';
import {
  AutomationGateUnsupportedError,
  AutomationNotFoundError,
  AutomationOperationConflictError,
  AutomationQuotaError,
  AutomationRetiredError,
  AutomationRevisionStaleError,
  isAutomationScheduleId,
  isAutomationTrigger,
} from '../hosted-automation-session.js';
import { HOSTED_UUID } from '../hosted-file-history.js';
import { noteSessionActivity } from './lifecycle-routes.js';
import { liftRecoveryBlock } from './runtime-ownership.js';
import { error, identity, object } from './session-http.js';
import type { HostedSession } from './session-state.js';
import {
  attemptedPendingWakeInput,
  firstPendingWakeInput,
  HOSTED_WAKE_PASS_WAIT_MS,
} from './wake-recovery.js';

export function registerHostedAutomationRoutes(
  app: Application,
  sessions: Map<string, HostedSession>,
): void {
  /**
   * H6b/H6c: the control plane's automation operations onto this Session's
   * journal. Each verb maps to one funnel act; replay-safety rides the
   * funnel's derived command ids, so a redriven scanner or route request
   * never mints a second definition revision, run or input. A turn in
   * flight is not a refusal: a run's input queues behind it in the journal.
   *
   * 日本語
   * H6b/H6c: コントロールプレーンのオートメーション操作を、このセッションのジャーナルへ反映する。
   * 各操作（verb）は 1 つのファネル（funnel）処理に対応する。再実行安全性（replay-safety）は
   * ファネルが導出するコマンド ID に依存しており、スキャナーやルート要求が再送されても
   * 定義リビジョン・ラン・入力が二重に作られることはない。実行中のターンがあっても拒否しない:
   * ランの入力はジャーナル上でそのターンの後ろに並ぶ。
   *
   * 【補足】処理の流れ:
   *   1. クライアント ID 付きでセッションを特定し、オートメーション機能の有無・close 中かを確認
   *   2. operationId（UUID）と scheduleId を検証
   *   3. kind ごとに session.automations の対応メソッドを呼び、要約（summary）を result に詰める
   *   4. 例外は型（instanceof）で分類して 400/404/409/503 に変換する
   *   5. 成功時は監視ウェイク（monitorWake）を kick して、入力を処理するポンプを起こし 202 を返す
   */
  app.post('/session/:id/automations/operations', async (req, res) => {
    const session = identity(req, sessions);
    if (!session) return error(res, 404, 'hosted_session_not_found');
    if (!session.automations)
      return error(res, 409, 'hosted_automations_unavailable');
    if (session.mcpClosing) return error(res, 409, 'hosted_session_closing');
    const body = object(req.body);
    const operationId = body?.['operationId'];
    const kind = body?.['kind'];
    const scheduleId = body?.['scheduleId'];
    if (
      typeof operationId !== 'string' ||
      !HOSTED_UUID.test(operationId) ||
      !isAutomationScheduleId(scheduleId)
    ) {
      return error(res, 400, 'invalid_automation_operation');
    }
    const automations = session.automations;
    // 【補足】レスポンス用にスケジュール/ランの公開フィールドだけを抜き出す整形関数。
    const scheduleSummary = (schedule: Schedule, revision: number) => ({
      scheduleId: schedule.scheduleId,
      revision,
      definitionRevision: schedule.definitionRevision,
      definitionDigest: schedule.definitionDigest,
      goal: schedule.goal,
      cron: schedule.cron,
      timezone: schedule.timezone,
      sessionMode: schedule.sessionMode,
      targetSessionId: schedule.targetSessionId,
      overlap: schedule.overlap,
      catchUp: schedule.catchUp,
      catchUpLimit: schedule.catchUpLimit,
      enabled: schedule.enabled,
      gate: schedule.gate,
      state: schedule.run.state,
    });
    const runSummary = (run: AutomationRun) => ({
      automationRunId: run.automationRunId,
      scheduleId: run.scheduleId,
      definitionRevision: run.definitionRevision,
      occurrenceKey: run.occurrenceKey,
      state: run.run.state,
      execution: run.run.execution,
    });
    let result: Record<string, unknown>;
    try {
      switch (kind) {
        case 'define_schedule': {
          const definition = object(body?.['definition']);
          if (definition === null)
            return error(res, 400, 'invalid_automation_operation');
          const defined = await automations.define({
            scheduleId,
            operationId,
            definition,
          });
          result = {
            schedule: scheduleSummary(defined.schedule, defined.revision),
            replayed: defined.replayed,
          };
          break;
        }
        case 'retire_schedule': {
          const retired = await automations.retire(scheduleId, operationId);
          result = {
            schedule: scheduleSummary(retired.schedule, retired.revision),
            replayed: retired.replayed,
          };
          break;
        }
        case 'fire_run': {
          const definitionRevision = body?.['definitionRevision'];
          const occurrenceKey = body?.['occurrenceKey'];
          const trigger = body?.['trigger'];
          const firedAt = body?.['firedAt'];
          if (
            !Number.isSafeInteger(definitionRevision) ||
            (definitionRevision as number) < 1 ||
            typeof occurrenceKey !== 'string' ||
            occurrenceKey.length < 1 ||
            occurrenceKey.length > 512 ||
            !isAutomationTrigger(trigger) ||
            !Number.isSafeInteger(firedAt) ||
            (firedAt as number) < 0 ||
            (firedAt as number) > MANAGED_AUTOMATION_LIMITS.maxFiredAtMs
          ) {
            return error(res, 400, 'invalid_automation_operation');
          }
          // A recovery-blocked Session cannot run what a fire dispatches:
          // refuse anything that would commit a new fact into it. The one
          // answer that carries none is the replay of a dispatched run.
          // リカバリーでブロックされたセッションは、fire が投入するものを実行できない:
          // 新しい事実（fact）をコミットしうる要求はすべて拒否する。唯一コミットを伴わない応答は、
          // 既に投入（dispatch）済みのランの再送（replay）である。
          // 【補足】既にラン記録があり execution が 'intent' 以外（＝投入済み）なら再送として通す。
          if (session.blocked) {
            const committed = automations.run(
              automationRunId(scheduleId, occurrenceKey as string),
            );
            if (
              committed === undefined ||
              committed.run.execution === 'intent'
            ) {
              return error(res, 409, 'hosted_session_blocked');
            }
          }
          const fired = await automations.fire({
            scheduleId,
            definitionRevision: definitionRevision as number,
            occurrenceKey,
            trigger,
            firedAt: firedAt as number,
          });
          result = {
            // A gate that withheld the fire claimed nothing: no run.
            // ゲート（実行条件）が fire を保留した場合は何も確保していない: ランは無い。
            // 【補足】条件付きスプレッド `...(cond ? {a} : {b})` で、存在するフィールドだけを結果に含める。
            ...(fired.run === undefined
              ? { run: null }
              : { run: runSummary(fired.run), inputId: fired.inputId }),
            replayed: fired.replayed,
            ...(fired.gate === undefined ? {} : { gate: fired.gate }),
          };
          break;
        }
        case 'cancel_run': {
          const occurrenceKey = body?.['occurrenceKey'];
          if (
            typeof occurrenceKey !== 'string' ||
            occurrenceKey.length < 1 ||
            occurrenceKey.length > 512 ||
            body?.['automationRunId'] !==
              automationRunId(scheduleId, occurrenceKey)
          ) {
            return error(res, 400, 'invalid_automation_operation');
          }
          // 【補足】キャンセル要求を記録し、そのランの入力ターンが現在実行中なら
          // AbortController で中断シグナル（AbortSignal）を送って即座に止める。
          const runId = automationRunId(scheduleId, occurrenceKey);
          const run = await automations.requestCancel(runId);
          const turnId = automationInputId(runId);
          if (
            automations.cancelRequested(turnId) &&
            session.active?.promptId === turnId
          ) {
            session.active.abort.abort();
          }
          result = { run: runSummary(run) };
          break;
        }
        case 'reconcile_run': {
          const occurrenceKey = body?.['occurrenceKey'];
          if (
            typeof occurrenceKey !== 'string' ||
            occurrenceKey.length < 1 ||
            occurrenceKey.length > 512
          ) {
            return error(res, 400, 'invalid_automation_operation');
          }
          // The control plane's answer to a run whose Harness died mid-
          // turn with nothing left to load the Session (an overlap `skip`
          // definition skips every later slot): this route's own load is
          // what lets the crash be classified at all, so it must not sit
          // behind the blocked guard — it is how the block ends. The
          // aftermath settles the crashed run, the parked executions and
          // the lease, then consumes the input; a live turn owns the
          // pump slot instead, and the answer reports rather than
          // touches it.
          //
          // 日本語
          // ターン途中で Harness が死に、セッションを読み込むきっかけが何も残っていないラン
          // （overlap が `skip` の定義では、以降のスロットがすべてスキップされる）に対する、
          // コントロールプレーンの回答。このルート自身による読み込みこそがクラッシュを分類できる
          // 唯一の手段なので、ブロック中ガードの後ろに置いてはならない — これがブロックを終わらせる
          // 方法である。後始末（aftermath）はクラッシュしたラン、停止中の実行、リースを清算し、
          // その後に入力を消費する。生きているターンがある場合はそちらがポンプのスロットを持つので、
          // 応答はそれに触れずに状態を報告するだけにする。
          // 【補足】repairable(): 後始末関数があり、実行中ターン・MCP 処理・フック処理・close が
          // どれも無く、未処理のウェイク入力が残っているときだけ修復可能と判定する。
          let repaired = false;
          const repairable = () =>
            session.wakeAftermath !== undefined &&
            session.active === undefined &&
            !session.mcpBusy &&
            !session.mcpRecovering &&
            !session.hooksBusy &&
            !session.mcpClosing &&
            firstPendingWakeInput(session) !== undefined;
          const repair = async () => {
            // Re-read after any wait: the pass may have settled the crash
            // itself, and a prompt or a close may have claimed the Session
            // meanwhile.
            // 待機の後には必ず読み直す: 待っている間にパスがクラッシュ自体を清算したかもしれず、
            // プロンプトや close がセッションを確保したかもしれない。
            const aftermathOf = session.wakeAftermath;
            if (aftermathOf === undefined || !repairable()) return;
            // Claim the turn slot for the repair, exactly like a turn
            // start: a prompt or a lifecycle close reads it as busy
            // instead of starting mid-aftermath.
            // ターン開始と全く同じように、修復のためにターンスロットを確保する:
            // プロンプトやライフサイクルの close はこれを「使用中」と読み、後始末の途中で始まらない。
            // 【補足】finally で必ず session.active を解放し、アクティビティ時刻を更新する
            // （アイドル停止の判定に影響）。
            session.active = {
              promptId: `wake-reconcile:${operationId}`,
              digest: '',
              abort: new AbortController(),
            };
            try {
              const first = await attemptedPendingWakeInput(session);
              if (first !== undefined) {
                const aftermath = await aftermathOf(first.turnId);
                if (aftermath === 'settled') {
                  liftRecoveryBlock(session);
                  repaired = true;
                }
              }
            } finally {
              session.active = undefined;
              noteSessionActivity(session);
            }
          };
          // A wake pump pass holds no turn slot while it reads, projects
          // and classifies the crashed input, so the repair runs with the
          // pump held: it waits for the load's pass to settle the crash
          // first (the run then answers failed, and the occurrence
          // resolves), and repairs only what that pass left blocked
          // (#14538).
          // ウェイクポンプのパスは、クラッシュした入力を読み・射影し・分類する間ターンスロットを
          // 保持しない。そのため修復はポンプを確保した状態で実行する: まず読み込み時のパスが
          // クラッシュを清算するのを待ち（その場合ランは failed と答え、発生分（occurrence）は解決する）、
          // そのパスがブロックのまま残したものだけを修復する（#14538）。
          // 【補足】exclusive() は最大 HOSTED_WAKE_PASS_WAIT_MS（10 秒）まで進行中パスを待ってから
          // repair を排他実行する。待ちきれなければ修復せずに現状を返す。
          if (repairable())
            await session.monitorWake?.exclusive(
              repair,
              HOSTED_WAKE_PASS_WAIT_MS,
            );
          const reconciled = automations.run(
            automationRunId(scheduleId, occurrenceKey as string),
          );
          result = {
            run: reconciled === undefined ? null : runSummary(reconciled),
            repaired,
          };
          break;
        }
        default:
          return error(res, 400, 'invalid_automation_operation');
      }
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      if (cause instanceof AutomationRevisionStaleError)
        return error(res, 409, 'automation_revision_stale', undefined, message);
      if (cause instanceof AutomationOperationConflictError)
        return error(
          res,
          409,
          'automation_operation_conflict',
          undefined,
          message,
        );
      if (cause instanceof AutomationRetiredError)
        return error(res, 409, 'automation_retired', undefined, message);
      if (cause instanceof AutomationNotFoundError)
        return error(res, 404, 'automation_not_found', undefined, message);
      if (cause instanceof AutomationQuotaError)
        return error(res, 409, 'automation_count_limit', undefined, message);
      if (cause instanceof AutomationGateUnsupportedError)
        return error(
          res,
          409,
          'automation_gate_unsupported',
          undefined,
          message,
        );
      if (cause instanceof AutomationGateInvalidError)
        return error(res, 400, 'automation_gate_invalid', undefined, message);
      if (cause instanceof ManagedSessionModeGateError)
        return error(res, 409, 'automation_mode_disabled', undefined, message);
      // Typed classification, no message substrings: a dead writer is not a
      // client address error, every other conflict class is a conflict, and
      // a plain record error is the request's shape.
      // 型による分類であり、メッセージ文字列の部分一致は使わない: 死んだ書き込み側（writer）は
      // クライアントのアドレス誤りではなく、それ以外の競合クラスはすべて競合（409）、
      // 単なるレコードエラーはリクエストの形の誤り（400）として扱う。
      // 【補足】instanceof の判定順が重要。WritesStopped / StoreHttp / Transport / AppendUnsettled /
      // JournalFenced / Conflict / ModeGate / AutomationGateInvalid はいずれも ManagedSessionRecordError の
      // サブクラスなので、基底クラス（→400）の判定は最後に置く必要がある（Java の catch 節の順序と同じ考え方）。
      if (cause instanceof ManagedSessionWritesStoppedError) {
        writeStderrLineSafe(
          `qwen serve: Hosted automation operation ${String(kind)} of session ${req.params['id']} found the journal dead: ${message}`,
        );
        return error(
          res,
          503,
          'automation_operation_failed',
          undefined,
          message,
        );
      }
      // A store HTTP or transport fault is infrastructure, not the
      // request's shape: answer a retryable 503 — settling it as a 4xx
      // would skip the occurrence while the fault is quite recoverable.
      // ストアの HTTP 障害や通信障害はインフラの問題であり、リクエストの形の問題ではない:
      // 再試行可能な 503 を返す — 4xx で確定させると、障害が十分回復可能なのに
      // その発生分（occurrence）がスキップされてしまう。
      if (
        cause instanceof ManagedSessionStoreHttpError ||
        cause instanceof ManagedSessionStoreTransportError ||
        cause instanceof ManagedSessionAppendUnsettledError ||
        cause instanceof ManagedSessionJournalFencedError
      ) {
        writeStderrLineSafe(
          `qwen serve: Hosted automation operation ${String(kind)} of session ${req.params['id']} lost its store: ${message}`,
        );
        return error(
          res,
          503,
          'automation_operation_failed',
          undefined,
          message,
        );
      }
      if (cause instanceof ManagedSessionConflictError)
        return error(
          res,
          409,
          'automation_operation_conflict',
          undefined,
          message,
        );
      if (cause instanceof ManagedSessionRecordError)
        return error(
          res,
          400,
          'invalid_automation_operation',
          undefined,
          message,
        );
      writeStderrLineSafe(
        `qwen serve: Hosted automation operation ${String(kind)} of session ${req.params['id']} failed: ${message}`,
      );
      return error(res, 503, 'automation_operation_failed', undefined, message);
    }
    // 【補足】ジャーナルに新しい入力が入った可能性があるので、ウェイクポンプを起こして処理させる。
    session.monitorWake?.kick();
    res.status(202).json({ operationId, state: 'settled', ...result });
  });
}
