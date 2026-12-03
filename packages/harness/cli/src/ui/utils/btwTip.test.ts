/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: btwTip.ts の shouldShowBtwTip()（/btw ヒントを出すかどうかの判定）のテスト。
// /btw は AI の処理中に「ついでの質問（side question）」をするコマンドで、長いターンの間だけ
// その使い方をヒント欄に表示する。判定は AppContainer.tsx などから呼ばれ、ヒントの表示内容に影響する。
// 表示条件は「ヒント設定が ON」かつ「経過秒数 >= BTW_TIP_MIN_ELAPSED_SECONDS」かつ「/btw の使用回数が 0 か未記録」。
// 各 it はこの 3 条件を 1 つずつ崩して、どれか 1 つでも欠けたら表示しないことを確認する。
import { describe, expect, it } from 'vitest';
import { BTW_TIP_MIN_ELAPSED_SECONDS, shouldShowBtwTip } from './btwTip.js';

describe('shouldShowBtwTip', () => {
  // 【補足】閾値ちょうどの秒数。「以上（>=）」で判定することを境界値で確かめるために使う。
  const longTurn = BTW_TIP_MIN_ELAPSED_SECONDS;

  // 【補足】使用回数が undefined（設定に未記録＝一度も使っていない）でも 0 でも表示されることを確認する。
  // `!useCount` で判定しているので、undefined と 0 を同じ扱いにできているかの検証。
  it('shows once a turn runs long and /btw was never used', () => {
    expect(
      shouldShowBtwTip({
        showTips: true,
        elapsedSeconds: longTurn,
        useCount: undefined,
      }),
    ).toBe(true);
    expect(
      shouldShowBtwTip({ showTips: true, elapsedSeconds: longTurn, useCount: 0 }),
    ).toBe(true);
  });

  // 【補足】閾値の 1 秒手前では表示しない（境界値テスト）。短いターンでヒントが頻繁に切り替わらないようにするため。
  it('waits for the turn to run long enough', () => {
    expect(
      shouldShowBtwTip({
        showTips: true,
        elapsedSeconds: longTurn - 1,
        useCount: 0,
      }),
    ).toBe(false);
  });

  // 【補足】一度でも /btw を使ったユーザーには使い方を知っているので表示しない。
  it('stops after the first use', () => {
    expect(
      shouldShowBtwTip({ showTips: true, elapsedSeconds: longTurn, useCount: 1 }),
    ).toBe(false);
  });

  // 【補足】ユーザーがヒント表示を OFF にしている場合は、他の条件を満たしても表示しない。
  it('respects the tips setting', () => {
    expect(
      shouldShowBtwTip({
        showTips: false,
        elapsedSeconds: longTurn,
        useCount: 0,
      }),
    ).toBe(false);
  });
});
