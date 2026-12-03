/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  formatSubscriptionQuotaDisplay,
  subscriptionQuotaDisplay,
} from './subscription-quota.js';
import {
  subscriptionErrorMessage,
  subscriptionHttpError,
} from '../qwen/subscription-errors.js';

// 【補足】このファイルの役割: subscription-quota.ts の単体テスト。サブスクリプションの利用枠（クォータ）を
// 使い切ったとき（HTTP 402 + code 'insufficient_quota'）に、ユーザーへ表示するメッセージが
// プラン種別（member_type）とリセット時刻（reset_at, Unix 秒）に応じて正しく組み立てられるかを検証する。
// 外部 API から来る値は信用できないため、不正な型・過去時刻・未知のプランでも誤った案内
// （存在しないアップグレードの提案など）をしないことが重要な確認点。
//
// 【補足】時刻依存のテストを安定させるため、vi.useFakeTimers() + setSystemTime で「現在時刻」を
// 2026-11-04T00:00:00Z に固定している（afterEach で実時間に戻す）。
// reset(h) は「現在から h 時間後」の Unix 秒を作るヘルパー、message() は表示データ生成と
// 整形を一気に行うヘルパー。末尾の `!` は「undefined ではない」と TypeScript に伝える非 null 表明。

const now = Date.parse('2026-11-04T00:00:00Z');
const reset = (hours: number) => now / 1000 + hours * 3600;
function message(member?: unknown, resetAt?: unknown) {
  return formatSubscriptionQuotaDisplay(
    subscriptionQuotaDisplay(402, {
      code: 'insufficient_quota',
      quota: { member_type: member, reset_at: resetAt },
    }),
  )!;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
});
afterEach(() => vi.useRealTimers());

describe('subscription quota presentation', () => {
  // 【補足】上位プランが存在する plus / lite 会員には /upgrade を案内する。26 時間後は「1 日と 2 時間」と表示。
  it.each(['plus', 'lite'])('offers %s members an upgrade', (member) => {
    expect(message(member, reset(26))).toBe(
      "You've used up your weekly credits. Your credits are expected to reset in 1 day and 2 hours. You can wait or run /upgrade to get more credits.",
    );
  });

  // 【補足】最上位の pro 会員にはアップグレード先がないので待つよう案内する。24 時間未満は時間だけ表示。
  it('asks Pro members to wait, with hours only below one day', () => {
    expect(message('pro', reset(3))).toBe(
      "You've used up your weekly credits. Your credits are expected to reset in 3 hours. Please try again after the reset.",
    );
  });

  // 【補足】未知・不正なプラン種別ではアップグレード可否が分からないため案内せず、"weekly" とも言わない。
  it.each([undefined, null, '', 'future', 3])(
    'does not invent an upgrade for unknown tier %s',
    (member) => {
      expect(message(member, reset(2))).toBe(
        "You've used up your credits. Your credits are expected to reset in 2 hours. Please try again after the reset.",
      );
    },
  );

  // 【補足】リセット時刻が不正（文字列・NaN・Infinity・過去・現在ちょうど・小数・極端に大きい値）なら
  // 誤った時間を表示しないよう、リセット時間の文言自体を省略することを確認する。
  it.each([
    undefined,
    null,
    '1793750400',
    NaN,
    Infinity,
    reset(-1),
    now / 1000,
    reset(1) + 0.5,
    1e20,
  ])('omits invalid or elapsed reset time %s', (resetAt) => {
    expect(message('pro', resetAt)).toBe(
      "You've used up your weekly credits. Please try again after the reset.",
    );
  });

  // 【補足】quota オブジェクト自体が欠落・不正でも、402 + insufficient_quota ならクォータ枯渇として扱う。
  it.each([undefined, null, [], 'invalid', {}])(
    'classifies quota exhaustion without valid quota %s',
    (quota) => {
      expect(
        formatSubscriptionQuotaDisplay(
          subscriptionQuotaDisplay(402, { code: 'insufficient_quota', quota }),
        ),
      ).toBe("You've used up your credits. Please try again after the reset.");
    },
  );

  // 【補足】ステータスとコードの両方が一致したときだけクォータ表示にする。どちらかが違えば
  // undefined を返し、汎用エラー処理（バックエンドのメッセージをそのまま表示）に任せる。
  it.each([
    [429, 'insufficient_quota'],
    [402, 'other_code'],
    [403, 'membership_required'],
  ])('requires both status and exact code (%s, %s)', (status, code) => {
    expect(
      subscriptionQuotaDisplay(status as number, { code }),
    ).toBeUndefined();
    expect(
      subscriptionErrorMessage(
        subscriptionHttpError(status as number, {
          error: { code, message: 'Backend public text' },
        }),
      ),
    ).toBe('Backend public text');
  });

  // 【補足】残り時間は切り上げ（1 秒でも「1 hour」）。23.9 時間は「24 hours」で、日数表記にはしない。
  it('rounds up remaining hours without adding a day below 24 hours', () => {
    expect(message('pro', reset(1 / 3600))).toContain('1 hour.');
    expect(message('pro', reset(23.9))).toContain('24 hours.');
    expect(message('pro', reset(24))).toContain('1 day and 0 hours.');
  });

  // 【補足】UI 側の翻訳関数（i18n）を渡せること、requestId が末尾に付くことを確認する。
  // 一方、type: 'subscription_quota' を持たないデータ（ただの文字列や { message } オブジェクト）は
  // クォータ表示とみなさず undefined を返し、翻訳関数も呼ばない。
  it('uses the supplied translator only for marked quota data', () => {
    const quota = {
      ...subscriptionQuotaDisplay(402, {
        code: 'insufficient_quota',
        quota: { member_type: 'pro', reset_at: reset(26) },
      }),
      requestId: 'quota-id',
    };
    const translate = vi.fn(() => 'translated quota');
    expect(formatSubscriptionQuotaDisplay(quota, translate)).toBe(
      'translated quota (request_id: quota-id)',
    );
    expect(translate).toHaveBeenLastCalledWith(
      "You've used up your weekly credits.{{reset}} Please try again after the reset.",
      { reset: 'translated quota' },
    );
    translate.mockClear();
    expect(
      formatSubscriptionQuotaDisplay(message('pro'), translate),
    ).toBeUndefined();
    expect(
      formatSubscriptionQuotaDisplay({ message: message('pro') }, translate),
    ).toBeUndefined();
    expect(translate).not.toHaveBeenCalled();
  });
});
