/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ToolConfirmationOutcome,
  type ToolConfirmationPayload,
} from '@qwen-code/core';
// 【補足】このファイルの役割: ツール実行の承認ダイアログでユーザーが選んだ結果（ToolConfirmationOutcome）を、
// 承認待ちプロンプトオブジェクト（approve/reject/abort を持つ）への操作に変換して確定（settle）させる。
// 主な呼び出し元: ui/session/localTuiSessionAdapter.ts（TUI の承認ダイアログの応答処理）。
// LLM がシェル実行やファイル書き込みなどのツールを呼ぶと、権限設定によってはユーザー承認が必要になり、
// その応答がここを通ってエージェント側に伝わる。

// 【補足】選択結果から承認の有効範囲（scope）を決める。
// 'once' = 今回だけ、'session' = このセッション中は以後自動承認、'persist' = 設定に保存して恒久的に承認。
// キャンセルなど承認でないものは undefined。
function getToolConfirmationScope(
  outcome: ToolConfirmationOutcome,
): 'once' | 'session' | 'persist' | undefined {
  switch (outcome) {
    case ToolConfirmationOutcome.ProceedSession:
      return 'session';
    case ToolConfirmationOutcome.ProceedPersist:
      return 'persist';
    case ToolConfirmationOutcome.ProceedOnce:
    case ToolConfirmationOutcome.ModifyWithEditor:
      return 'once';
    case ToolConfirmationOutcome.Cancel:
      return undefined;
    default:
      return undefined;
  }
}

// 【補足】承認プロンプトを確定させる本体。
// - Cancel: 人による拒否なら reject（拒否理由のフィードバック付き）、プログラムによる取り消しなら abort。
// - それ以外（承認系）: approve を呼ぶ。'once' は既定動作なので scope を付けず、
//   ペイロードがあれば元の入力にマージした修正入力（input）として渡す。
export function settleToolConfirmation(
  prompt: {
    toolName: string;
    input: Record<string, unknown>;
    approve(options?: {
      input?: Record<string, unknown>;
      scope?: 'session' | 'persist';
    }): void;
    reject(reason?: string): void;
    abort(): void;
  },
  answer: {
    outcome: ToolConfirmationOutcome;
    payload?: ToolConfirmationPayload;
    rejectSource?: 'human' | 'programmatic';
  },
): void {
  if (answer.outcome === ToolConfirmationOutcome.Cancel) {
    if (answer.rejectSource === 'programmatic') {
      prompt.abort();
    } else {
      // The message the controller typed on the way out rides into the
      // settlement, the same as the TUI dialog's refusal feedback.
      // コントローラーで終了時に入力したメッセージを、
      // TUI ダイアログの拒否理由と同じように最終結果に含める。
      prompt.reject(
        answer.payload && 'cancelFeedback' in answer.payload
          ? answer.payload.cancelFeedback
          : undefined,
      );
    }
    return;
  }

  // An AskUserQuestion answer arrives as the payload and *is* the amendment: the
  // module re-checks the amended input before the approval stands.
  // AskUserQuestion の回答はペイロードとして届き、その回答自体が修正内容に当たる。
  // 承認の確定前にモジュールが修正後の入力を再確認する。
  const answered = asRecord(answer.payload);
  const selectedScope = getToolConfirmationScope(answer.outcome);
  const scope = selectedScope === 'once' ? undefined : selectedScope;
  prompt.approve({
    ...(answered ? { input: { ...prompt.input, ...answered } } : {}),
    ...(scope ? { scope } : {}),
  });
}

// 【補足】値が普通のオブジェクト（null・配列ではない）なら Record として返す型の絞り込みヘルパー。
// unknown 型は Java の Object に近いが、使う前に型チェックが必須になる点が異なる。
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
