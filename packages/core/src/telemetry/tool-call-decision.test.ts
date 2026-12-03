/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: tool-call-decision.ts の getDecisionFromOutcome() のテスト。
// ツール実行確認でユーザーが選んだ結果（ToolConfirmationOutcome）を、テレメトリ集計用の 4 分類
// （ACCEPT / REJECT / MODIFY / AUTO_ACCEPT）へ写像する関数で、types.ts の ToolCallEvent 生成時に使われる。
import { describe, expect, it } from 'vitest';
import { ToolConfirmationOutcome } from '../tools/tools.js';
import {
  getDecisionFromOutcome,
  ToolCallDecision,
} from './tool-call-decision.js';

describe('getDecisionFromOutcome', () => {
  // 【補足】「今回だけ許可し、承認モードを Default に戻す」選択肢は、以後の自動承認ではないので
  // AUTO_ACCEPT ではなく 1 回限りの ACCEPT として記録されるべき、という分類ルールを固定する回帰テスト。
  it('records switch-to-Default approval as a one-time acceptance', () => {
    expect(
      getDecisionFromOutcome(
        ToolConfirmationOutcome.ProceedOnceAndSwitchToDefault,
      ),
    ).toBe(ToolCallDecision.ACCEPT);
  });
});
