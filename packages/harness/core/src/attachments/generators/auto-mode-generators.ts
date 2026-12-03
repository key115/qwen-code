/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Auto mode attachment generators.
 *
 *   getAutoModeAttachments()      — periodic throttled reminder (auto_mode full/sparse)
 *   getAutoModeExitAttachment()   — one-shot exit notification (auto_mode_exit)
 *
 * Auto mode removes the confirmation dialog, which is also the thing that kept
 * reminding the model that it is running unattended. Without a periodic
 * reminder the model drifts back into asking the user what to do next, which is
 * exactly what the mode exists to avoid.
 *
 * Throttle / cycling rules mirror the plan-mode generators:
 *   TURNS_BETWEEN_ATTACHMENTS = 5   (human turns between injections)
 *   FULL_REMINDER_EVERY_N     = 5   (every 5th attachment is 'full', rest 'sparse')
 *
 * Both counts are derived from messages[], so they survive resume without any
 * persistent counter. The exit flag is the one piece of state that cannot be
 * derived, because leaving the mode leaves no trace in the transcript.
 *
 * 日本語
 * オートモード（auto mode）用の添付ジェネレーター群。
 *
 *   getAutoModeAttachments()      — 間引き（throttle）付きの定期リマインダー（auto_mode の full/sparse）
 *   getAutoModeExitAttachment()   — 一度だけの終了通知（auto_mode_exit）
 *
 * オートモードでは確認ダイアログが出なくなるが、そのダイアログこそが「無人で実行中である」
 * ことをモデルに思い出させる役割も担っていた。定期的なリマインダーがないと、モデルは
 * 次に何をするかをユーザーに尋ねる振る舞いに戻ってしまう。これはまさにこのモードが
 * 避けたいことである。
 *
 * 間引き・切り替えの規則はプランモードのジェネレーターと同じ:
 *   TURNS_BETWEEN_ATTACHMENTS = 5   （注入と注入の間に必要な人間のターン数）
 *   FULL_REMINDER_EVERY_N     = 5   （5 回に 1 回は 'full'、残りは 'sparse'）
 *
 * どちらのカウントも messages[] から導出するため、永続カウンターなしで再開（resume）
 * 後も維持される。終了フラグだけは導出できない状態である。モードを抜けても
 * トランスクリプトに痕跡が残らないためである。
 */

// 【補足】このファイルの役割:
// - オートモード（権限確認なしで自動実行するモード）中に、モデルへ定期的に
//   「無人で動いている」ことを伝える auto_mode 添付と、モード終了時の auto_mode_exit 添付を作る。
// - UltraCode（高負荷・高品質モード）の開始/維持/終了リマインダー
//   getUltraEffortAttachments() もここにある。
// - いずれも attachments/get-attachments.ts の getAttachments()（Layer 2、人間のターンのみ）から呼ばれる。
// - 状態をプロセス内に持たず、会話履歴（messages）を後ろから走査して数える設計。
//   そのためセッション再開時も間隔が正しく保たれる。

import type { PermissionMode } from '../../permissions/manager/decision/index.js';
import { isAutoMode } from '../../permissions/permission-modes/modes.js';
import type { AutoClassifier } from '../../permissions/permission-modes/auto/auto-classifier.js';
import {
  AutoModeAttachment,
  AutoModeExitAttachment,
  UltraEffortEnterAttachment,
  UltraEffortExitAttachment,
} from '../types.js';
import type { Message } from '../../protocol/transcript/message.js';
import { isToolResultUserMessage } from '../../protocol/transcript/message-utils.js';

// ── Constants ─────────────────────────────────────────────────────────────────
// ── 定数の定義 ──

// 【補足】`as const` を付けるとプロパティが readonly かつリテラル型（5 など）になる。
// Java の static final 定数をまとめたクラスに近い。
export const AUTO_MODE_ATTACHMENT_CONFIG = {
  /** Minimum human turns between auto_mode attachment injections. （auto_mode 添付を注入する間隔として必要な、人間のターン数の最小値） */
  TURNS_BETWEEN_ATTACHMENTS: 5,
  /** Emit a 'full' reminder once every N attachments; all others are 'sparse'. （N 回に 1 回 'full' リマインダーを出し、それ以外は 'sparse'（簡易版）にする） */
  FULL_REMINDER_EVERY_N_ATTACHMENTS: 5,
} as const;

export const ULTRA_EFFORT_ATTACHMENT_CONFIG = {
  /** Completed ordinary user turns between persistent UltraCode reminders. （UltraCode の継続リマインダー同士の間に必要な、完了済みの通常ユーザーターン数） */
  TURNS_BETWEEN_MAINTENANCE: 10,
} as const;

/**
 * Derive the persistent UltraCode enter/maintenance/exit reminder from the
 * transcript. No process-local counter is required, so resume preserves the
 * cadence automatically.
 *
 * 日本語
 * UltraCode の開始・維持・終了リマインダーをトランスクリプトから導出する。
 * プロセス内のカウンターが不要なので、再開（resume）しても間隔が自動的に保たれる。
 *
 * 【補足】判定手順:
 *   1. messages を末尾から走査し、直近の ultra_effort_enter / ultra_effort_exit 添付を探す
 *      （見つけたら停止）。それまでの「通常のユーザーターン」（メタ情報やツール結果でないもの）を数える。
 *   2. active=true の場合: 直近マーカーが enter でなければ 'full' の開始通知、
 *      enter 以降に TURNS_BETWEEN_MAINTENANCE ターン以上経っていれば 'sparse' の維持通知を出す。
 *   3. active=false の場合: 直近マーカーが enter（＝まだ終了を告知していない）なら終了通知を出す。
 * 呼び出し元は get-attachments.ts の getAttachments()（ultracodeRegularUserPrompt のときのみ）。
 */
export function getUltraEffortAttachments(
  active: boolean,
  messages?: readonly Message[],
): Array<UltraEffortEnterAttachment | UltraEffortExitAttachment> {
  let latestMarker: 'enter' | 'exit' | undefined;
  let ordinaryUserTurns = 0;

  for (let i = (messages?.length ?? 0) - 1; i >= 0; i--) {
    const message = messages?.[i];
    if (!message) continue;
    if (message.type === 'attachment') {
      if (message.attachment.type === 'ultra_effort_enter') {
        latestMarker = 'enter';
        break;
      }
      if (message.attachment.type === 'ultra_effort_exit') {
        latestMarker = 'exit';
        break;
      }
      continue;
    }
    if (
      message.type === 'user' &&
      !message.isMeta &&
      !isToolResultUserMessage(message)
    ) {
      ordinaryUserTurns++;
    }
  }

  if (active) {
    if (latestMarker !== 'enter') {
      return [
        new UltraEffortEnterAttachment({
          type: 'ultra_effort_enter',
          reminderType: 'full',
        }),
      ];
    }
    if (
      ordinaryUserTurns >=
      ULTRA_EFFORT_ATTACHMENT_CONFIG.TURNS_BETWEEN_MAINTENANCE
    ) {
      return [
        new UltraEffortEnterAttachment({
          type: 'ultra_effort_enter',
          reminderType: 'sparse',
        }),
      ];
    }
    return [];
  }

  return latestMarker === 'enter'
    ? [new UltraEffortExitAttachment({ type: 'ultra_effort_exit' })]
    : [];
}

// ── getAutoModeAttachments ────────────────────────────────────────────────────
// ── getAutoModeAttachments（定期リマインダー） ──

/**
 * Emit a periodic auto_mode attachment while auto mode is active.
 *
 * The first turn after entering auto mode always attaches; after that,
 * injection is throttled to once every TURNS_BETWEEN_ATTACHMENTS human turns.
 * The reminderType cycles: 'full' on count 1, 6, 11, … ('sparse' otherwise).
 *
 * 日本語
 * オートモードが有効な間、auto_mode 添付を定期的に出力する。
 *
 * オートモードに入った直後の最初のターンでは必ず添付する。それ以降は
 * TURNS_BETWEEN_ATTACHMENTS 回の人間のターンにつき 1 回に間引く。
 * reminderType は循環する: 通算 1, 6, 11, … 回目は 'full'、それ以外は 'sparse'。
 *
 * 【補足】例: 毎ターン呼ばれた場合、1 ターン目で 1 回目（full）、5 ターン後に 2 回目（sparse）…
 * という具合に注入される。'sparse' は短い文面で、トークン消費を抑えつつ注意を維持する。
 */
export function getAutoModeAttachments(
  permissionMode: PermissionMode | undefined,
  messages?: readonly Message[],
): AutoModeAttachment[] {
  if (!isAutoMode(permissionMode)) return [];

  const { turnCount, foundAutoModeAttachment } =
    countTurnsSinceLastAutoModeAttachment(messages);
  if (
    foundAutoModeAttachment &&
    turnCount < AUTO_MODE_ATTACHMENT_CONFIG.TURNS_BETWEEN_ATTACHMENTS
  ) {
    return [];
  }

  const attachmentCount = foundAutoModeAttachment
    ? countAutoModeAttachmentsSinceLastExit(messages) + 1
    : 1;
  const reminderType: 'full' | 'sparse' =
    attachmentCount %
      AUTO_MODE_ATTACHMENT_CONFIG.FULL_REMINDER_EVERY_N_ATTACHMENTS ===
    1
      ? 'full'
      : 'sparse';

  return [new AutoModeAttachment({ type: 'auto_mode' as const, reminderType })];
}

// ── getAutoModeExitAttachment ─────────────────────────────────────────────────
// ── getAutoModeExitAttachment（終了の通知） ──

/**
 * Emit a one-shot auto_mode_exit attachment on the turn after auto mode ends.
 *
 * The flag is the session's own, read off its `AutoClassifier`: with several
 * sessions in one process, a global flag would let one session leaving Auto
 * announce an exit in another session's transcript.
 *
 * Race-condition guard: if the user re-entered auto mode before this turn ran,
 * the flag is discarded rather than announcing an exit that no longer holds.
 *
 * 日本語
 * オートモード終了後のターンで、一度だけ auto_mode_exit 添付を出力する。
 *
 * フラグはセッション固有のもので、そのセッションの `AutoClassifier` から読む。
 * 1 プロセスに複数セッションがある場合、グローバルなフラグだと、あるセッションが
 * オートモードを抜けたことを別セッションのトランスクリプトで告知してしまう。
 *
 * 競合状態（race condition）への対策: このターンが実行される前にユーザーが再び
 * オートモードに入っていた場合、もはや成り立たない終了を告知するのではなく、フラグを捨てる。
 *
 * 【補足】consumeNeedsExitAttachment() は「読み取ると同時にフラグを下ろす」操作
 * （consume）なので、通知は最大 1 回になる。フラグを先に消費してから isAutoMode() を
 * 判定する順序のため、再突入していた場合もフラグは確実に破棄される。
 */
export function getAutoModeExitAttachment(
  classifier: AutoClassifier | undefined,
  sessionId: string | undefined,
  permissionMode: PermissionMode | undefined,
): AutoModeExitAttachment[] {
  if (!classifier || sessionId === undefined) return [];
  if (!classifier.consumeNeedsExitAttachment(sessionId)) return [];
  if (isAutoMode(permissionMode)) return [];
  return [new AutoModeExitAttachment({ type: 'auto_mode_exit' as const })];
}

// ── Helpers ───────────────────────────────────────────────────────────────────
// ── ヘルパー ──

/**
 * Count human turns since the last auto_mode attachment.
 *
 * Iterates backwards, counting non-tool-result user messages. Stops at an
 * auto_mode attachment (found) or an auto_mode_exit attachment (boundary, so a
 * session that left auto mode long ago is not rescanned in full).
 *
 * 日本語
 * 直近の auto_mode 添付以降の人間のターン数を数える。
 *
 * 末尾から逆順に走査し、ツール結果ではないユーザーメッセージを数える。
 * auto_mode 添付（見つかった）か auto_mode_exit 添付（境界）で停止する。後者により、
 * ずっと前にオートモードを抜けたセッションを毎回全件走査し直さずに済む。
 *
 * 【補足】ツール結果のユーザーメッセージは sourceToolAssistantUUID（どのアシスタント
 * 発話のツール呼び出しに対する結果か）を持つため、それが無いものを人間の発言とみなしている。
 * 戻り値はオブジェクトで 2 値を返す（Java ならレコードクラスを作るところ）。
 */
function countTurnsSinceLastAutoModeAttachment(
  messages: readonly Message[] | undefined,
): { turnCount: number; foundAutoModeAttachment: boolean } {
  if (!messages || messages.length === 0) {
    return { turnCount: 0, foundAutoModeAttachment: false };
  }

  let turnCount = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];

    if (msg.type === 'attachment') {
      const { type } = msg.attachment;
      if (type === 'auto_mode') {
        return { turnCount, foundAutoModeAttachment: true };
      }
      if (type === 'auto_mode_exit') break;
    } else if (msg.type === 'user' && !msg.sourceToolAssistantUUID) {
      turnCount++;
    }
  }

  return { turnCount, foundAutoModeAttachment: false };
}

/**
 * Count auto_mode attachments since the last auto_mode_exit, so the full/sparse
 * cycle restarts each time the user leaves and re-enters the mode.
 *
 * 日本語
 * 直近の auto_mode_exit 以降の auto_mode 添付の数を数える。これにより、ユーザーが
 * モードを抜けて再び入るたびに full/sparse の周期が最初からやり直しになる。
 */
function countAutoModeAttachmentsSinceLastExit(
  messages: readonly Message[] | undefined,
): number {
  if (!messages || messages.length === 0) return 0;

  let count = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.type === 'attachment') {
      const { type } = msg.attachment;
      if (type === 'auto_mode_exit') break;
      if (type === 'auto_mode') count++;
    }
  }

  return count;
}
