/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content, Part } from '@google/genai';
import type { ConversationRecord } from '../services/sessionService.js';
import {
  buildSessionHistoryFromConversation,
  cloneApiHistory,
} from '../services/session-api-history.js';
import type { HistoryGap } from '../utils/conversation-chain.js';
import {
  detectTurnInterruption,
  buildSyntheticToolResponseParts,
} from './turn-interruption.js';
import {
  ORPHAN_TOOL_USE_REPAIR_REASON,
  repairOrphanedToolUseTurns,
} from './llm-chat.js';

// 【補足】このファイルの役割: 保存済みセッションを再開（/resume 等）するとき、前回が途中で止まって
// いないかを調べ、API に送れる形に補修した履歴と「続きをどう再開するか」の計画（SessionRecoveryPlan）を作る。
// 処理の中身は、履歴の複製 → 孤立した tool_use の補修（llm-chat.ts の repairOrphanedToolUseTurns）→
// 中断の検出（turn-interruption.ts の detectTurnInterruption）→ 種別ごとの計画作成、という流れ。
// 主な呼び出し元:
//   - buildSessionRecoveryPlan(): packages/cli/src/ui/hooks/useResumeCommand.ts、
//     packages/cli/src/ui/opentui/session-switch.ts（対話 UI でのセッション再開・切り替え）
//   - buildSessionRecoveryPlanFromApiHistory(): packages/cli/src/acp-integration/session/Session.ts、
//     packages/cli/src/nonInteractiveCli.ts

// 【補足】再開時のセッション状態の分類:
//   clean              : 正常に終わっている（何もしなくてよい）
//   interrupted_prompt : ユーザー入力の後、モデルの応答が完了する前に止まった
//   interrupted_turn   : ツール実行中に止まった（ツール結果が履歴に無い）
//   degraded_history   : 履歴の親子リンクが欠けており、自動継続できない
export type SessionRecoveryKind =
  | 'clean'
  | 'interrupted_prompt'
  | 'interrupted_turn'
  | 'degraded_history';

// 【補足】補修内容の記録。`type` フィールドで種類を判別する判別可能ユニオン（discriminated union）。
// Java なら sealed interface と record の組み合わせに相当する。
//   synthesized_tool_result      : 結果が無いツール呼び出しに失敗扱いの結果を合成した
//   dropped_duplicate_tool_result: 重複したツール結果を捨てた
//   history_gap                  : 親メッセージが見つからない履歴の欠落
export type RecoveryRepair =
  | { type: 'synthesized_tool_result'; callId: string; name: string }
  | { type: 'dropped_duplicate_tool_result'; callId: string; name: string }
  | { type: 'history_gap'; childUuid: string; missingParentUuid: string };

// 【補足】再開時にモデルへ送り直す内容。
//   retry_user_parts : 中断されたユーザー入力をもう一度送る
//   tool_result_parts: 中断されたツール呼び出しに対する（合成した失敗の）ツール結果を送る
// displayText は UI に表示する説明文。
export interface SessionRecoveryContinuation {
  mode: 'retry_user_parts' | 'tool_result_parts';
  parts: Part[];
  displayText: string;
}

// 【補足】再開計画。originalApiHistory は補修前の履歴、apiHistory は補修後（API に送れる形）の履歴。
// canContinue: 継続可能か、canAutoContinue: 確認なしで自動継続してよいか、
// requiresUserConfirmation: ユーザーの確認が必要か、visibleNotice: 利用者に見せる通知文。
export interface SessionRecoveryPlan {
  planId: string;
  sessionId: string;
  kind: SessionRecoveryKind;
  originalApiHistory: Content[];
  apiHistory: Content[];
  repairs: RecoveryRepair[];
  canContinue: boolean;
  canAutoContinue: boolean;
  requiresUserConfirmation: boolean;
  visibleNotice?: string;
  continuation?: SessionRecoveryContinuation;
}

export interface BuildSessionRecoveryPlanInput {
  sessionId: string;
  conversation: ConversationRecord;
  historyGaps?: HistoryGap[];
  options?: {
    allowAutoContinue?: boolean;
  };
}

export interface BuildSessionRecoveryPlanFromApiHistoryInput {
  sessionId: string;
  apiHistory: Content[];
  completedToolCallIds?: readonly string[];
  /**
   * Authoritative count of trailing `apiHistory` entries whose source record
   * the recorder stamped as a system-injected notification AND that is a cold
   * copy persisted before any turn ran (`deliveredTurn !== true`), as reported
   * by `buildSessionHistoryFromConversation`. A stamped-but-unanswered entry is
   * treated as an `interrupted_prompt` rather than a cold notification nobody
   * owes a response, so it is excluded from the count and survives the trim.
   * Forwarded to
   * `detectTurnInterruption` so the notification trim narrows to entries that
   * really are notifications instead of trusting the `<task-notification>`
   * shape — without it, a real user prompt whose whole text is a bare envelope
   * is trimmed, the session is certified `clean`, and the unanswered prompt
   * gets no banner and no Retry.
   *
   * 日本語
   * `apiHistory` の末尾にあるエントリのうち、記録側（recorder）が「システムが注入した通知」と印を付け、
   * かつどのターンも実行される前に永続化されたコールドコピー（`deliveredTurn !== true`）であるものの
   * 信頼できる件数。`buildSessionHistoryFromConversation` が報告する値。印は付いているが未応答の
   * エントリは、誰も応答する義務のないコールドな通知ではなく `interrupted_prompt` として扱われるため、
   * この件数から除外され、末尾の切り詰め（trim）でも残る。
   * この値は `detectTurnInterruption` に渡され、通知の切り詰めを `<task-notification>` という形だけで
   * 判断せず、本当に通知であるエントリに限定させる。これが無いと、本文全体が素のエンベロープだけで
   * できた実際のユーザープロンプトが切り詰められ、セッションが `clean` と判定され、
   * 未応答のプロンプトにバナーも再試行（Retry）も出なくなってしまう。
   */
  trailingSystemNotifications?: number;
  historyGaps?: HistoryGap[];
  options?: {
    allowAutoContinue?: boolean;
  };
}

// 【補足】計画 ID は「セッション ID:履歴の長さ」。同じ履歴に対する計画は同じ ID になる。
// 【推測】再開計画を識別するための値で、同じ履歴から同じ計画を作り直しても ID が変わらないようにしている。
function createPlanId(sessionId: string, historyLength: number): string {
  return `${sessionId}:${historyLength}`;
}

// 【補足】再開時に利用者へ見せる通知文を、状態の種類と補修内容に応じて組み立てる（clean なら通知なし）。
function buildVisibleNotice(
  kind: SessionRecoveryKind,
  repairs: RecoveryRepair[],
  historyGaps: HistoryGap[],
): string | undefined {
  if (kind === 'clean') {
    return undefined;
  }

  if (kind === 'degraded_history') {
    return (
      `Resumed session history is incomplete: detected ` +
      `${historyGaps.length} missing parent link(s). Automatic continuation ` +
      `is disabled for this recovery.`
    );
  }

  if (kind === 'interrupted_prompt') {
    return 'Previous session appears to have stopped after user input before the model completed a response.';
  }

  const synthesized = repairs.filter(
    (repair) => repair.type === 'synthesized_tool_result',
  ).length;
  if (synthesized > 0) {
    return (
      `Previous session appears to have stopped during tool execution. ` +
      `Synthesized ${synthesized} failed tool result(s) so the history can continue safely.`
    );
  }

  return 'Previous session appears to have stopped during tool execution.';
}

// 【補足】保存済みの会話記録（ConversationRecord）から再開計画を作る入口。
// buildSessionHistoryFromConversation() が API 形式の履歴（apiHistory）と、完了済みツール呼び出し ID・
// 末尾のシステム通知件数などを返すので、それをスプレッドで展開して下の関数に渡す。
// 引数の `{ sessionId, conversation, ... }` は分割代入（destructuring）で、オブジェクト引数から
// 必要なプロパティを直接変数として取り出している。
export function buildSessionRecoveryPlan({
  sessionId,
  conversation,
  historyGaps,
  options,
}: BuildSessionRecoveryPlanInput): SessionRecoveryPlan {
  return buildSessionRecoveryPlanFromApiHistory({
    sessionId,
    ...buildSessionHistoryFromConversation(conversation),
    historyGaps,
    options,
  });
}

export function buildSessionRecoveryPlanFromApiHistory({
  sessionId,
  apiHistory: inputApiHistory,
  completedToolCallIds,
  trailingSystemNotifications,
  historyGaps,
  options,
}: BuildSessionRecoveryPlanFromApiHistoryInput): SessionRecoveryPlan {
  // Never mutated below — interruption detection only reads it, and the repair
  // runs on the clone — so the caller's array can be aliased instead of copied.
  // 以降で変更されることはない（中断検出は読むだけで、補修は複製に対して行う）ので、
  // 呼び出し元の配列をコピーせずそのまま参照（エイリアス）してよい。
  const originalApiHistory = inputApiHistory;
  const gaps = historyGaps ?? [];
  const planId = createPlanId(sessionId, originalApiHistory.length);

  // 【補足】処理の流れ:
  //   1. 履歴を複製し、孤立した tool_use（結果の無いツール呼び出し）を補修する
  //   2. 履歴の欠落（gaps）があれば degraded_history として継続不可で返す
  //   3. 補修前の履歴から中断を検出し、none なら clean
  //   4. interrupted_prompt ならユーザー入力の再送を計画（自動継続はオプションで許可された場合のみ）
  //   5. それ以外（ツール実行中の中断）は合成したツール失敗結果を送る計画（必ずユーザー確認が必要）
  const apiHistory = cloneApiHistory(originalApiHistory);
  const repairResult = repairOrphanedToolUseTurns(apiHistory);
  // 【補足】`'synthesized_tool_result' as const` で文字列をリテラル型に固定し、RecoveryRepair のユニオンに
  // 合致させている（as const が無いと string 型に広がり、型エラーになる）。
  const repairs: RecoveryRepair[] = [
    ...repairResult.injected.map((repair) => ({
      type: 'synthesized_tool_result' as const,
      callId: repair.callId,
      name: repair.name,
    })),
    ...repairResult.droppedDuplicates.map((repair) => ({
      type: 'dropped_duplicate_tool_result' as const,
      callId: repair.callId,
      name: repair.name,
    })),
    ...gaps.map((gap) => ({
      type: 'history_gap' as const,
      childUuid: gap.childUuid,
      missingParentUuid: gap.missingParentUuid,
    })),
  ];

  if (gaps.length > 0) {
    return {
      planId,
      sessionId,
      kind: 'degraded_history',
      originalApiHistory,
      apiHistory,
      repairs,
      canContinue: false,
      canAutoContinue: false,
      requiresUserConfirmation: true,
      visibleNotice: buildVisibleNotice('degraded_history', repairs, gaps),
    };
  }

  const interruption = detectTurnInterruption(
    originalApiHistory,
    completedToolCallIds,
    trailingSystemNotifications,
  );
  if (interruption.kind === 'none') {
    return {
      planId,
      sessionId,
      kind: 'clean',
      originalApiHistory,
      apiHistory,
      repairs,
      canContinue: false,
      canAutoContinue: false,
      requiresUserConfirmation: false,
    };
  }

  // 【補足】ユーザー入力が未応答のまま止まった場合は、その入力パーツを再送する。
  // allowAutoContinue が明示的に true のときだけ確認なしで自動継続する（`=== true` で undefined を除外）。
  if (interruption.kind === 'interrupted_prompt') {
    const continuation: SessionRecoveryContinuation = {
      mode: 'retry_user_parts',
      parts: interruption.parts,
      displayText: 'Continue interrupted user prompt',
    };
    return {
      planId,
      sessionId,
      kind: 'interrupted_prompt',
      originalApiHistory,
      apiHistory,
      repairs,
      canContinue: true,
      canAutoContinue: options?.allowAutoContinue === true,
      requiresUserConfirmation: options?.allowAutoContinue !== true,
      visibleNotice: buildVisibleNotice('interrupted_prompt', repairs, gaps),
      continuation,
    };
  }

  // 【補足】ツール実行中の中断: 結果が届かなかったツール呼び出し（danglingCalls）に対して、
  // ORPHAN_TOOL_USE_REPAIR_REASON（「結果が記録されなかった。失敗として扱い必要なら再試行せよ」）を
  // 内容とする合成ツール結果を作り、モデルに送って続きを促す。自動継続はせず必ずユーザー確認を求める
  // （【推測】モデルが副作用のあるツールを再実行し得るため、利用者の判断を挟む設計）。
  const continuation: SessionRecoveryContinuation = {
    mode: 'tool_result_parts',
    parts: buildSyntheticToolResponseParts(
      interruption.danglingCalls,
      ORPHAN_TOOL_USE_REPAIR_REASON,
    ),
    displayText: 'Continue interrupted tool turn',
  };

  return {
    planId,
    sessionId,
    kind: 'interrupted_turn',
    originalApiHistory,
    apiHistory,
    repairs,
    canContinue: true,
    canAutoContinue: false,
    requiresUserConfirmation: true,
    visibleNotice: buildVisibleNotice('interrupted_turn', repairs, gaps),
    continuation,
  };
}
