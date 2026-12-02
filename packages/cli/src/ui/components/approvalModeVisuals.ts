/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - 承認モード（ApprovalMode: plan / default / auto-edit / auto / yolo）ごとの表示色と
//   入力プロンプト記号を一か所にまとめる。
// - 利用元: ./AutoAcceptIndicator.tsx（getApprovalModeIndicatorColor）、
//   ./InputPrompt.tsx と ./agent-view/AgentComposer.tsx（getApprovalModePromptStyle）。
// - メイン画面とエージェントタブで同じ見た目にするための共有ヘルパー。

import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { theme } from '../semantic-colors.js';

// 【補足】承認モード表示（インジケーター）の文字色を返す。未知の値なら undefined（既定色）。

export function getApprovalModeIndicatorColor(
  approvalMode: ApprovalMode,
): string | undefined {
  switch (approvalMode) {
    case ApprovalMode.PLAN:
      return theme.status.success;
    case ApprovalMode.AUTO_EDIT:
      return theme.status.warning;
    case ApprovalMode.AUTO:
      return theme.text.link;
    case ApprovalMode.YOLO:
      return theme.status.error;
    case ApprovalMode.DEFAULT:
      return theme.text.secondary;
    default:
      return undefined;
  }
}

// 【補足】入力欄のプロンプト記号と色を返す。ツールを確認なしで実行する YOLO だけは記号を `*` にして
// 危険なモードであることを目立たせる。PLAN / DEFAULT は色指定なし（呼び出し側の既定色）。
// 戻り値の型 `'>' | '*'` は文字列リテラル型のユニオンで、この 2 値以外を返すとコンパイルエラーになる。
export function getApprovalModePromptStyle(approvalMode: ApprovalMode): {
  color?: string;
  prefix: '>' | '*';
} {
  switch (approvalMode) {
    case ApprovalMode.AUTO_EDIT:
      return { color: theme.status.warningDim, prefix: '>' };
    case ApprovalMode.AUTO:
      return { color: theme.text.link, prefix: '>' };
    case ApprovalMode.YOLO:
      return { color: theme.status.errorDim, prefix: '*' };
    case ApprovalMode.PLAN:
    case ApprovalMode.DEFAULT:
    default:
      return { prefix: '>' };
  }
}
