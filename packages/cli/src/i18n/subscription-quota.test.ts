/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Qwen サブスクリプションの利用枠（クレジット）切れ通知の多言語表示テスト。
// 通知文を組み立てるのは packages/core/src/utils/subscription-quota.ts の formatSubscriptionQuotaDisplay()
// で、翻訳関数 t を引数で受け取る（core は CLI の i18n に依存しないため、依存性注入の形をとる）。
// ここでは CLI の本物の辞書（en / zh / zh-TW / ru）で、通知全文・時間の単位・ロシア語の複数形変化が
// 正しく出ることを検証する。Date.now を固定して「リセットまでの残り時間」を決定的にしている。

import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatSubscriptionQuotaDisplay } from '@qwen-code/qwen-code-core/utils/subscription-quota.js';
import { initializeI18n, setLanguageAsync, t } from './index.js';

// 【補足】テストで使う固定の現在時刻（ミリ秒）。resetAt は Unix 秒なので now / 1000 を基準に足し算する。
const now = Date.parse('2026-11-04T00:00:00Z');

// 【補足】各テスト後に Date.now のスパイを戻し、言語を英語に戻す（i18n の言語はモジュール共有の状態のため）。
afterEach(async () => {
  vi.restoreAllMocks();
  await setLanguageAsync('en');
});

describe('subscription quota i18n', () => {
  // 【補足】plus プランで 26 時間後（1 日と 2 時間後）にリセットされる場合の通知全文を言語ごとに比較する。
  // lite/plus プランでは「/upgrade でクレジットを追加できる」案内が付く。
  it.each([
    [
      'en',
      "You've used up your weekly credits. Your credits are expected to reset in 1 day and 2 hours. You can wait or run /upgrade to get more credits.",
    ],
    [
      'zh',
      '周额度已用完，预计将于1天 2小时后恢复。您可以等待额度恢复，或运行 /upgrade 升级套餐以获取更多额度。',
    ],
    [
      'zh-TW',
      '週額度已用完，預計將於1天 2小時後恢復。您可以等待額度恢復，或執行 /upgrade 升級方案以取得更多額度。',
    ],
  ])(
    'uses the %s catalog for the complete notice',
    async (language, expected) => {
      await initializeI18n(language);
      vi.spyOn(Date, 'now').mockReturnValue(now);
      expect(
        formatSubscriptionQuotaDisplay(
          {
            type: 'subscription_quota',
            memberType: 'plus',
            resetAt: now / 1000 + 26 * 3600,
          },
          t,
        ),
      ).toBe(expected);
    },
  );

  // 【補足】pro プラン（/upgrade 案内の対象外）で、1 時間後・49 時間後（2 日と 1 時間後）の
  // 時間単位が各言語で正しく翻訳され、未置換のプレースホルダー `{{` が残らないこと。
  // また resetAt もプランも無い場合は、リセット時刻を含まない汎用の文面（fallback）になること。
  it.each([
    [
      'en',
      '1 hour',
      '2 days and 1 hour',
      "You've used up your credits. Please try again after the reset.",
    ],
    ['zh', '1小时', '2天 1小时', '额度已用完，请在额度恢复后重试。'],
    ['zh-TW', '1小時', '2天 1小時', '額度已用完，請在額度恢復後重試。'],
  ])(
    'translates units and the no-upgrade fallback in %s',
    async (language, hour, days, fallback) => {
      await initializeI18n(language);
      vi.spyOn(Date, 'now').mockReturnValue(now);
      const quota = { type: 'subscription_quota', memberType: 'pro' };
      for (const [hours, time] of [
        [1, hour],
        [49, days],
      ] as const) {
        const message = formatSubscriptionQuotaDisplay(
          {
            ...quota,
            resetAt: now / 1000 + hours * 3600,
          },
          t,
        );
        expect(message).toContain(time);
        expect(message).not.toContain('/upgrade');
        expect(message).not.toContain('{{');
      }
      expect(
        formatSubscriptionQuotaDisplay({ type: 'subscription_quota' }, t),
      ).toBe(fallback);
    },
  );

  // 【補足】ロシア語は数によって名詞の形が変わる（1 день / 2 дня / 5 дней、21 час / 22 часа / 11 часов）。
  // 11〜14 は末尾が 1〜4 でも複数形（дней/часов）になる例外があるため、その境界値も含めて検証する。
  it.each([
    [1, 0, '1 день и 0 часов'],
    [2, 3, '2 дня и 3 часа'],
    [5, 11, '5 дней и 11 часов'],
    [11, 14, '11 дней и 14 часов'],
    [21, 21, '21 день и 21 час'],
    [22, 22, '22 дня и 22 часа'],
  ])(
    'inflects a Russian reset in %i days and %i hours',
    async (days, hours, time) => {
      await initializeI18n('ru');
      vi.spyOn(Date, 'now').mockReturnValue(now);
      expect(
        formatSubscriptionQuotaDisplay(
          {
            type: 'subscription_quota',
            resetAt: now / 1000 + (days * 24 + hours) * 3600,
          },
          t,
        ),
      ).toContain(`через ${time}.`);
    },
  );
});
