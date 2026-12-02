/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: ホスト型セッションの「リカバリー状況（次のターンを受け付けてよいか）」を、
// コミット済みのイベント列とチェックポイントなどの証拠（evidence）だけから判定する。
// - 主な呼び出し元: hosted-harness-session/observation-routes.ts の GET /session/:id/status と
//   POST /session/:id/recovery/recheck、hosted-harness-session/session-open.ts（セッション再オープン時）。
// - 判定には ./hosted-runtime-recovery.ts の isDurableBlockedVerdict、./hosted-file-history.ts の
//   readHostedFileHistory、./hosted-turn-cleanup.ts の hasBlockingHostedCleanupDebt を使う。
// - 読み取り専用で、状態を変更しない（副作用なし）。
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { readHostedFileHistory } from './hosted-file-history.js';
import { isDurableBlockedVerdict } from './hosted-runtime-recovery.js';
import {
  hasBlockingHostedCleanupDebt,
  type HostedCleanupHold,
} from './hosted-turn-cleanup.js';

// 【補足】inspectHostedRecovery の戻り値（HTTP の status 応答の recovery フィールドにそのまま入る）。
// state はユニオン型（列挙した文字列のどれか、Java の enum に近い）:
// - recovering: ターン等が実行中で回復処理の途中
// - awaiting_evidence: 証拠がまだ揃わない/変化中。時間をおけば進展しうる
// - cleanup_pending: ファイル履歴やランタイムの後始末待ち
// - ready: 次のターンを受け付けられる
// - operator_required: 自動では回復できず、運用者（人）の介入が必要
// reasonCode は理由コード（ready のとき null）、nextTurnAllowed は state === 'ready' と同値。
export interface HostedRecoveryStatus {
  state:
    | 'recovering'
    | 'awaiting_evidence'
    | 'cleanup_pending'
    | 'ready'
    | 'operator_required';
  reasonCode: string | null;
  promptId: string | null;
  inputSettled: boolean;
  continuationReady: boolean;
  nextTurnAllowed: boolean;
}

// 【補足】判定に必要なセッション側の状態だけを抜き出した構造的な型。TypeScript は構造的型付け
// （structural typing）なので、hosted-harness-session のセッションオブジェクトをそのまま渡せる
// （Java のように implements 宣言は不要）。active / recoveredTurn / *Busy などは実行中フラグ。
export interface HostedRecoverySession {
  managed: ManagedSession;
  active?: { promptId: string };
  recoveredTurn?: string;
  blocked: boolean;
  recoveryReason?: string;
  cleanupBlocked?: boolean;
  cleanupHolds?: ReadonlyMap<string, HostedCleanupHold>;
  fileHistoryOwed?: string;
  runtimeLeaseOwedByTerminalRoute?: boolean;
  mcpBusy?: boolean;
  mcpRecovering: number;
  mcpClosing?: boolean;
  hooksBusy?: boolean;
  mcp?: { readonly recoveryBlocked: boolean };
  hooks?: { readonly hasPendingOperations: boolean };
}

/** Reads committed evidence only; a moving or unreadable view cannot admit work. （コミット済みの証拠だけを読む。変化中または読めない状態では作業を受け付けられない） */
// 【補足】判定手順:
// 1. コミット済みイベントを走査し、input.accepted で受理済み・未決着（pending）に、turn.settled で
//    決着済みに振り分ける。promptId 未指定なら最後に受理された turnId を対象にする。
//    指定された promptId が受理済みでなければ original_input_missing（operator_required）。
// 2. ハーネスの実行許可（harnessRunAuthorization）とファイル履歴を読み、その間にシーケンスが
//    進んでいれば evidence_changed（awaiting_evidence）。
// 3. 許可状態とチェックポイントから continuationReady（モデル呼び出し前の、待ちのない継続点か）を計算。
// 4. 実行中 → クローズ中 → チェックポイントの blocked → 未決着入力 → 継続不可 → ファイル履歴 →
//    後始末負債 → シーケンス再確認 → 拡張機能 → セッションの blocked / 書き込み停止
//    の順に優先度の高い理由で返し、何も無ければ ready。
// 5. 途中で例外が出たら recovery_evidence_unavailable（awaiting_evidence）とする（安全側）。
export async function inspectHostedRecovery(
  session: HostedRecoverySession,
  requestedPromptId?: string,
): Promise<HostedRecoveryStatus> {
  const authority = session.managed.authority;
  const sequence = authority.committedSequence;
  const events = authority.eventsInSequenceRange(1, sequence);
  const pending = new Set<string>();
  const accepted = new Set<string>();
  const settled = new Map<string, number>();
  for (const event of events) {
    const turnId = event.payload['turnId'];
    if (typeof turnId !== 'string') continue;
    if (event.kind === 'input.accepted') {
      accepted.add(turnId);
      pending.add(turnId);
    } else if (event.kind === 'turn.settled') {
      pending.delete(turnId);
      settled.set(turnId, event.sequence);
    }
  }
  // 【補足】?? は null/undefined のときだけ右辺を使う演算子。[...accepted].at(-1) は Set の
  // 挿入順で最後の要素（最も新しく受理された turnId）。
  const promptId = requestedPromptId ?? [...accepted].at(-1) ?? null;
  const inputSettled =
    promptId === null || (accepted.has(promptId) && !pending.has(promptId));
  let continuationReady = false;
  const status = (
    state: HostedRecoveryStatus['state'],
    reasonCode: string | null,
  ): HostedRecoveryStatus => ({
    state,
    reasonCode,
    promptId,
    inputSettled,
    continuationReady,
    nextTurnAllowed: state === 'ready',
  });
  if (requestedPromptId && !accepted.has(requestedPromptId))
    return status('operator_required', 'original_input_missing');
  try {
    const authorization = await authority.harnessRunAuthorization();
    const history = await readHostedFileHistory(session.managed);
    if (authority.committedSequence !== sequence)
      return status('awaiting_evidence', 'evidence_changed');
    if (authorization.status === 'initial') {
      continuationReady = inputSettled && pending.size === 0;
    } else if (authorization.status === 'runnable') {
      // 【補足】チェックポイントが対象ターンの決着イベント（直前まで）をカバーし、
      // モデル呼び出し前（before_model）で、試行中・ツール・ランタイム・承認・エージェント待ち・
      // コマンド待ちのいずれも残っていない場合だけ「きれいに継続できる」とみなす。
      const checkpoint = authorization.checkpoint;
      continuationReady =
        inputSettled &&
        pending.size === 0 &&
        (promptId === null ||
          checkpoint.identity.coveredSequence >=
            (settled.get(promptId) ?? Infinity) - 1) &&
        checkpoint.continuation.phase === 'before_model' &&
        checkpoint.continuation.pendingEventIds.length === 0 &&
        checkpoint.attempt === null &&
        checkpoint.tools === null &&
        checkpoint.runtime === null &&
        checkpoint.approval === null &&
        (checkpoint.agentWait ?? null) === null &&
        (checkpoint.commandWait ?? null) === null;
    }
    if (
      session.active ||
      session.recoveredTurn ||
      session.mcpBusy ||
      session.mcpRecovering ||
      session.hooksBusy
    ) {
      continuationReady = false;
      return status('recovering', 'turn_active');
    }
    if (session.mcpClosing)
      return status('operator_required', 'session_closing');
    if (authorization.status === 'blocked')
      return status(
        isDurableBlockedVerdict(authorization)
          ? 'operator_required'
          : 'awaiting_evidence',
        `checkpoint_${authorization.reason}`,
      );
    if (pending.size > 0)
      return status(
        session.hooks || session.mcp
          ? 'operator_required'
          : 'awaiting_evidence',
        session.hooks || session.mcp
          ? 'unsupported_extension_recovery'
          : 'inputs_unsettled',
      );
    if (!continuationReady)
      return status('operator_required', 'continuation_unready');
    if (history?.pendingUndo)
      return status('operator_required', 'file_history_undo_pending');
    if (history?.pendingTurn || session.fileHistoryOwed)
      return status('cleanup_pending', 'file_history_pending');
    if (
      (await hasBlockingHostedCleanupDebt(
        session.managed,
        session.cleanupHolds,
      )) ||
      session.runtimeLeaseOwedByTerminalRoute ||
      session.cleanupBlocked
    )
      return status('cleanup_pending', 'runtime_cleanup_pending');
    // 【補足】await を挟んだので、もう一度シーケンスが動いていないか確認する。
    if (authority.committedSequence !== sequence)
      return status('awaiting_evidence', 'evidence_changed');
    if (session.hooks?.hasPendingOperations || session.mcp?.recoveryBlocked)
      return status('operator_required', 'unsupported_extension_recovery');
    if (session.blocked || authority.writesStopped)
      return status(
        'awaiting_evidence',
        session.recoveryReason ?? 'recovery_blocked',
      );
    return status('ready', null);
  } catch {
    return status('awaiting_evidence', 'recovery_evidence_unavailable');
  }
}
