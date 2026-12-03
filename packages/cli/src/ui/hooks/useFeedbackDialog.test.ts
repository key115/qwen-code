/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: useFeedbackDialog.ts の meetsMinimumSessionRequirements（フィードバック
// ダイアログを出してよいほどセッションが「十分に使われたか」を判定する関数）の単体テスト。
// 判定は「ツール呼び出し > 10 回」または「ユーザーメッセージ数 userPromptCount > 5」。
// AppContainer.tsx 経由で useFeedbackDialog が応答完了時にこの関数を呼び、false ならダイアログは出ない。
import { describe, it, expect } from 'vitest';
import { meetsMinimumSessionRequirements } from './useFeedbackDialog.js';
import type {
  SessionStatsState,
  SessionMetrics,
} from '../contexts/SessionContext.js';

// 【補足】テスト用の SessionStatsState を作るヘルパー。判定に使う 3 項目（userPromptCount、promptCount、
// ツール呼び出し回数）だけを埋め、残りは `as unknown as` で型チェックを回避している
// （TypeScript では無関係なフィールドを省いたオブジェクトを強制的に型変換する常套手段。Java のキャストより緩い）。
const statsWith = (overrides: {
  userPromptCount: number;
  promptCount: number;
  toolCalls?: number;
}): SessionStatsState =>
  ({
    sessionId: 'feedback-gate',
    sessionStartTime: new Date(),
    lastPromptTokenCount: 0,
    promptCount: overrides.promptCount,
    userPromptCount: overrides.userPromptCount,
    metrics: {
      tools: { totalCalls: overrides.toolCalls ?? 0 },
    } as unknown as SessionMetrics,
  }) as unknown as SessionStatsState;

describe('meetsMinimumSessionRequirements', () => {
  it('reads the user-visible userPromptCount, not the mint counter promptCount', () => {
    // Background mints pushed promptCount far past the user-turn count. The
    // gate must key on userPromptCount: 3 user turns stays below the threshold
    // even though the mint counter reads 100.
    //
    // 日本語
    // バックグラウンドでの ID 発行（mint。通知・ゴール・リトライなどがプロンプト ID を払い出す）によって
    // promptCount はユーザーのターン数よりはるかに大きくなり得る。判定は userPromptCount を基準にすべきで、
    // ID 発行カウンタが 100 でもユーザーのターンが 3 回なら閾値未満のままでなければならない。
    // 【補足】誤って promptCount を見ると、ほとんど会話していないユーザーにもダイアログが出てしまう回帰を防ぐ。
    expect(
      meetsMinimumSessionRequirements(
        statsWith({ userPromptCount: 3, promptCount: 100 }),
      ),
    ).toBe(false);
    // 6 user turns crosses the threshold regardless of the mint counter.
    // ID 発行カウンタの値に関係なく、ユーザーのターンが 6 回なら閾値を超える。
    expect(
      meetsMinimumSessionRequirements(
        statsWith({ userPromptCount: 6, promptCount: 6 }),
      ),
    ).toBe(true);
  });

  it('pins the user-message threshold boundary (5 excluded, 6 admitted) (R16)', () => {
    // The gate is userPromptCount > 5: exactly 5 stays below, 6 crosses.
    // 判定は userPromptCount > 5（「以上」ではなく「より大きい」）。ちょうど 5 は対象外、6 で超える。
    // 【補足】境界値（off-by-one）を固定し、`>=` への誤変更を検出するためのテスト。
    expect(
      meetsMinimumSessionRequirements(
        statsWith({ userPromptCount: 5, promptCount: 5 }),
      ),
    ).toBe(false);
    expect(
      meetsMinimumSessionRequirements(
        statsWith({ userPromptCount: 6, promptCount: 6 }),
      ),
    ).toBe(true);
  });

  // 【補足】ユーザーメッセージが 0 でも、ツール呼び出しが MIN_TOOL_CALLS（10）を超えれば対象になること。
  // 11 回なら true、ちょうど 10 回なら false（こちらも `>` の境界）を確認する。
  it('still admits a session on tool calls alone', () => {
    expect(
      meetsMinimumSessionRequirements(
        statsWith({ userPromptCount: 0, promptCount: 0, toolCalls: 11 }),
      ),
    ).toBe(true);
    expect(
      meetsMinimumSessionRequirements(
        statsWith({ userPromptCount: 0, promptCount: 0, toolCalls: 10 }),
      ),
    ).toBe(false);
  });
});
