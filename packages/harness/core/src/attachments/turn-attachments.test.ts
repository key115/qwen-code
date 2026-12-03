/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it } from 'vitest';
import { restoreAttachment } from './transcript-conversion.js';
import {
  TurnBudgetGuidanceAttachment,
  TurnBudgetExhaustedAttachment,
  TURN_BUDGET_EXHAUSTED,
  RemainingTurnsAttachment,
  AdditionalTurnsAttachment,
  TURN_BUDGET_GUIDANCE,
} from './models/turn-attachments.js';

// 【補足】このファイルの役割: ターン予算（turn budget = エージェントが使えるターン数の上限）
// 関連の添付（models/turn-attachments.ts）の文言と、トランスクリプトからの復元を検証する。
// これらの添付は LLM に「残りターン数」や「予算切れ」を伝える <system-reminder> になる。
// セッション再開時はトランスクリプト（保存された JSON）から restoreAttachment()
// （transcript-conversion.ts）で復元されるため、保存→復元→ユーザーメッセージ化の往復で
// 同じテキストが得られることを保証している。

describe('turn budget transcript reminders', () => {
  // 【補足】ガイダンス文に「残り数を理由に早期終了しない／未完了を完了と報告しない」という
  // 安全策の文言が含まれ、逆に「残り少なくなったらまとめに入れ」と促す文言が無いことを確認する。
  // モデルが予算を気にして作業を打ち切る挙動を誘発しないためのプロンプト回帰テスト。
  it('preserves completion safeguards without a low-budget wrap-up cue', () => {
    expect(TURN_BUDGET_GUIDANCE).toContain(
      'The remaining count is not a reason to stop early or to cut exploration the task needs. Never end a turn early because the budget is shrinking, and never report work as complete when it is not.',
    );
    expect(TURN_BUDGET_GUIDANCE).not.toContain('When few turns remain');
  });

  // 【補足】it.each で 4 種類の添付と期待テキストの組を順に検証する。各ケースで
  //   1. toTranscript() で保存形式に変換し、JSON.stringify/parse でディスク保存を模擬する
  //      （クラスのインスタンス情報が消えたプレーンなオブジェクトになる）
  //   2. restoreAttachment() で type を手がかりにクラスへ復元する
  //   3. toUserMessages() が <system-reminder> で包まれた user ロールのメッセージを返すか確認する
  // `as const` は配列をタプル（読み取り専用・要素ごとの型を保持）として推論させる TS 構文で、
  // コールバック引数 (attachment, text) に正確な型を付けるために使っている。
  it.each([
    [new TurnBudgetExhaustedAttachment({ type: 'turn_budget_exhausted' }), TURN_BUDGET_EXHAUSTED],
    [
      new TurnBudgetGuidanceAttachment({ type: 'turn_budget_guidance' }),
      TURN_BUDGET_GUIDANCE,
    ],
    [
      new RemainingTurnsAttachment({
        type: 'remaining_turns',
        remainingTurns: 13,
      }),
      'You have 13 turns left to complete the task.',
    ],
    [
      new AdditionalTurnsAttachment({
        type: 'additional_turns',
        additionalTurns: 10,
      }),
      'You have used up all turns but have not yet completed the task. You are granted an additional 10 turns to continue and complete the task.',
    ],
  ] as const)(
    'restores %j as a user-role system reminder',
    (attachment, text) => {
      const restored = restoreAttachment(
        JSON.parse(JSON.stringify(attachment.toTranscript())),
      );
      expect(restored?.toUserMessages()).toEqual([
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: `<system-reminder>\n${text}\n</system-reminder>`,
            },
          ],
        },
      ]);
    },
  );
});
