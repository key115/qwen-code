/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * From a dialog button to a settled prompt.
 *
 * The confirmation dialog speaks `ToolConfirmationOutcome` — five values that mix
 * two separate questions together: *may it run*, and *how long do you mean it for*.
 * The module only asks the first; the second decides what to remember. So the
 * translation here is a split, not a rename: the scope half is handed to the
 * store's `onRemember`, which maps it onto the prompt's full suggestion list the
 * same way the other channels do.
 */
// ダイアログのボタン操作を、確認要求への最終回答に変換する。
// ToolConfirmationOutcome の五つの値には「実行を認めるか」と「どの範囲で記憶するか」が含まれる。
// モジュールが問い合わせるのは前者だけなので二つに分け、後者はストアの onRemember に渡す。
// 他のチャネルと同じ方法で、そのプロンプトの候補一覧全体に範囲を適用する。
// 【補足】このファイルの役割: 確認ダイアログの押されたボタン（ToolConfirmationOutcome）を、
// キュー項目の approve/reject（permissionQueueStore.ts の QueuedPermissionPrompt）呼び出しに変換する。
// 呼び出し元: ui/contexts/ToolActionsContext.tsx（ダイアログからの確定操作を受け取る箇所）。
// 変換の対応:
//   Cancel          → reject(ユーザーが入力した拒否理由)
//   ProceedOnce     → approve()                    （記憶しない）
//   ProceedSession  → approve({ scope: 'session' })（このセッション中は記憶）
//   ProceedPersist  → approve({ scope: 'persist' })（設定ファイルに保存）
//   ModifyWithEditor→ approve()                    （編集は呼び出し内容側に反映済み）

import {
  runLogger,
  ToolConfirmationOutcome,
  type ToolConfirmationPayload,
} from '@qwen-code/core';
import type { QueuedPermissionPrompt } from './permissionQueueStore.js';

/** Which approval scope a dialog outcome means. */
// ダイアログの回答が表す承認範囲。
function scopeOf(
  outcome: ToolConfirmationOutcome,
): 'once' | 'session' | 'persist' | 'cancel' {
  switch (outcome) {
    case ToolConfirmationOutcome.ProceedSession:
      return 'session';
    case ToolConfirmationOutcome.ProceedPersist:
      return 'persist';
    case ToolConfirmationOutcome.Cancel:
      return 'cancel';
    default:
      // ProceedOnce, and ModifyWithEditor — the edit is applied to the call
      // itself, so as far as remembering goes it grants nothing.
      // ProceedOnce と ModifyWithEditor。
      // 編集内容は呼び出し自体に反映されるため、記憶する許可は付与しない。
      return 'once';
  }
}

/** The feedback a user typed when refusing, when they refused with a message. */
// メッセージを添えて拒否した場合にユーザーが入力した理由。
function cancelFeedbackOf(
  payload: ToolConfirmationPayload | undefined,
): string | undefined {
  return payload && 'cancelFeedback' in payload
    ? payload.cancelFeedback
    : undefined;
}

export function settlePromptFromOutcome(
  prompt: QueuedPermissionPrompt,
  outcome: ToolConfirmationOutcome,
  payload?: ToolConfirmationPayload,
): void {
  // 【補足】デバッグ用の実行ログ。payload の中身ではなくキー名だけを記録するのは、
  // ユーザーの回答内容などをログに残さないためと考えられる【推測】。
  const payloadKeys =
    payload && typeof payload === 'object' && !Array.isArray(payload)
      ? Object.keys(payload).join(',')
      : '';
  runLogger.log(
    `[permission-ask] dialog tool=${prompt.toolName} id=${prompt.toolUseId} ` +
      `outcome=${outcome} payloadKeys=[${payloadKeys}]`,
  );

  // A user pressing "no" in the dialog is a refusal, not an unanswered prompt.
  // Aborts come from elsewhere — escape, or the turn being interrupted. The
  // message they typed on the way out rides into the settlement, so it reaches
  // the model as the denial message instead of being dropped.
  // ダイアログの「いいえ」は未回答ではなく拒否。
  // 中止は Escape やターンの中断など別の操作による。
  // ユーザーが入力したメッセージを最終回答に含め、失わずに拒否理由としてモデルに伝える。
  if (outcome === ToolConfirmationOutcome.Cancel) {
    prompt.reject(cancelFeedbackOf(payload));
    return;
  }

  const scope = scopeOf(outcome);

  // An AskUserQuestion answer arrives as the payload and *is* an amendment of the
  // call. The module re-checks the amended input before the approval stands.
  // AskUserQuestion への回答はペイロードとして届き、呼び出し内容の変更に当たる。
  // 承認を確定する前に変更後の入力を再確認する。
  const answered =
    payload && typeof payload === 'object' && !Array.isArray(payload)
      ? (payload as unknown as Record<string, unknown>)
      : undefined;

  // 【補足】`...(条件 ? { key } : {})` は「条件が真のときだけプロパティを足す」TypeScript/JavaScript の定番パターン。
  // input は元の入力に回答（answered）を上書きマージしたもの。approve 後に core 側でこの入力に対して
  // 権限チェックがやり直されるので、回答で入力を書き換えても権限ルールをすり抜けることはできない。
  prompt.approve({
    ...(scope === 'session' || scope === 'persist' ? { scope } : {}),
    ...(answered ? { input: { ...prompt.input, ...answered } } : {}),
  });
}
