/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { ToolConfirmationOutcome } from '../tools/tools.js';

// 【補足】このファイルの役割: ツール実行の確認ダイアログでユーザーが選んだ結果
// （ToolConfirmationOutcome。選択肢が細かい）を、テレメトリ集計用の 4 分類
// （ToolCallDecision）へ写像する。
// - 呼び出し元: packages/core/src/telemetry/types.ts の ToolCallEvent 生成時
//   （call.outcome がある場合に getDecisionFromOutcome() で decision を決める）。
// - 値は metrics.ts のツール呼び出しメトリクスや qwen-logger の送信イベントに使われる。
// - TypeScript の文字列 enum は実行時にも値（'accept' など）を持つオブジェクトになる。
export enum ToolCallDecision {
  ACCEPT = 'accept',
  REJECT = 'reject',
  MODIFY = 'modify',
  AUTO_ACCEPT = 'auto_accept',
}

export function getDecisionFromOutcome(
  outcome: ToolConfirmationOutcome,
): ToolCallDecision {
  // 【補足】分類ルール:
  // - 今回だけ許可（ProceedOnce 系・RestorePrevious）→ ACCEPT
  // - 以後も常に許可（ProceedAlways* 系。サーバー/ツール/プロジェクト/ユーザー単位）→ AUTO_ACCEPT
  // - エディタで内容を修正してから実行 → MODIFY
  // - キャンセル、および未知の値（default）→ REJECT（安全側に倒す）
  switch (outcome) {
    case ToolConfirmationOutcome.ProceedOnce:
    case ToolConfirmationOutcome.ProceedOnceAndSwitchToDefault:
    case ToolConfirmationOutcome.RestorePrevious:
      return ToolCallDecision.ACCEPT;
    case ToolConfirmationOutcome.ProceedAlways:
    case ToolConfirmationOutcome.ProceedAlwaysServer:
    case ToolConfirmationOutcome.ProceedAlwaysTool:
    case ToolConfirmationOutcome.ProceedAlwaysProject:
    case ToolConfirmationOutcome.ProceedAlwaysUser:
      return ToolCallDecision.AUTO_ACCEPT;
    case ToolConfirmationOutcome.ModifyWithEditor:
      return ToolCallDecision.MODIFY;
    case ToolConfirmationOutcome.Cancel:
    default:
      return ToolCallDecision.REJECT;
  }
}
