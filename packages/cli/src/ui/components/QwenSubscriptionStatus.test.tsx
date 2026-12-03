/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { render } from 'ink-testing-library';
import { Text } from 'ink';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { QwenSubscriptionStatus } from './QwenSubscriptionStatus.js';
import { DescriptiveRadioButtonSelect } from './shared/DescriptiveRadioButtonSelect.js';
import { setLanguageAsync } from '../../i18n/index.js';

// 【補足】このファイルの役割: QwenSubscriptionStatus（サインイン済みだが有効なサブスクリプションが無い/
// 確認に失敗した等の状態を表示し、「プランを見る」「プロバイダー切替」「別アカウント」「再試行」などの
// メニューを出す画面。auth/SubscriptionDialog.tsx から使われる）のテスト。
// 検証項目: 状態ごとの文言とメニュー項目、各項目選択時に対応するコールバックが呼ばれること、
// 確認中は再試行を無効化すること、中国語（簡体/繁体）へのローカライズ。
//
// 【補足】選択メニュー部品 DescriptiveRadioButtonSelect をモック化し、渡された items を
// 「タイトル 説明」の単純なテキストとして描画させる。vi.fn() で包んでいるので、
// mock.calls.at(-1)![0] で「最後の描画時に渡された props（items, onSelect）」を取り出し、
// メニュー構成の検証や onSelect の直接呼び出し（＝項目を選んだ操作の再現）ができる。
// `!` は「null/undefined ではない」と型チェッカーに伝える非 null アサーション（実行時の検査はしない）。
vi.mock('../hooks/useKeypress.js', () => ({ useKeypress: vi.fn() }));
vi.mock('./shared/DescriptiveRadioButtonSelect.js', () => ({
  DescriptiveRadioButtonSelect: vi.fn(({ items }) => (
    <Text>
      {items
        .map(
          (item: { title: string; description: string }) =>
            `${item.title} ${item.description}`,
        )
        .join('\n')}
    </Text>
  )),
}));
// 【補足】画面から呼ばれる各アクションのコールバックを毎回新しいモックで生成するヘルパー。
// `{...actions}` のスプレッド構文で props にまとめて渡している。
const callbacks = () => ({
  onOpenPlans: vi.fn(),
  onCheckAgain: vi.fn(),
  onSwitchProvider: vi.fn(),
  onUseAnotherAccount: vi.fn(),
});

describe('QwenSubscriptionStatus', () => {
  beforeEach(() => vi.clearAllMocks());

  // 【補足】Free / Go プランでログイン中だが購入が必要（purchase-required）な状態の検証。
  // PRD（製品要求仕様書）どおりの文言が出ること、メニューが「View Plans / Switch Provider /
  // Use another account」の 3 つであること、描画しただけではどのアクションも呼ばれず、
  // 各項目を選ぶと対応するコールバックがちょうど 1 回ずつ呼ばれる（再チェックは呼ばれない）ことを確認する。
  // frame の replace(/\s+/g, ' ') は端末幅での折り返しによる改行・空白を 1 つの空白にまとめるため。
  it.each(['Free', 'Go'] as const)(
    'uses the PRD purchase copy for %s and delegates actions',
    (plan) => {
      const actions = callbacks();
      const ui = render(
        <QwenSubscriptionStatus
          status="purchase-required"
          email="starter@example.com"
          plan={plan}
          {...actions}
        />,
      );
      const frame = ui.lastFrame()?.replace(/\s+/g, ' ');
      expect(frame).toContain(
        `Signed in as starter@example.com (Qwen ${plan})`,
      );
      expect(frame).toContain(`You're signed in with a ${plan} account`);
      expect(frame).toContain(
        'Waiting for your subscription to become active…',
      );
      expect(frame).not.toContain('Current plan:');
      expect(frame).not.toContain('Enter to open plans');
      const menu = vi
        .mocked(DescriptiveRadioButtonSelect)
        .mock.calls.at(-1)![0];
      expect(menu.items.map((item) => item.title)).toEqual([
        'View Plans',
        'Switch Provider',
        'Use another account',
      ]);
      for (const action of Object.values(actions))
        expect(action).not.toHaveBeenCalled();
      for (const item of menu.items) menu.onSelect(item.value);
      expect(actions.onCheckAgain).not.toHaveBeenCalled();
      for (const action of [
        actions.onOpenPlans,
        actions.onSwitchProvider,
        actions.onUseAnotherAccount,
      ])
        expect(action).toHaveBeenCalledOnce();
      ui.unmount();
    },
  );

  // 【補足】確認中（checking）は「Checking your subscription…」を表示し、Retry Connection 項目を
  // disabled にする（確認処理の多重実行を防ぐため）ことを検証。
  it('disables Retry Connection and uses the confirmed checking copy', () => {
    const ui = render(
      <QwenSubscriptionStatus
        status="purchase-required"
        email="starter@example.com"
        plan="Free"
        checking
        canCheckAgain
        {...callbacks()}
      />,
    );
    expect(ui.lastFrame()).toContain('Checking your subscription…');
    const items = vi.mocked(DescriptiveRadioButtonSelect).mock.calls.at(-1)![0]
      .items;
    expect(items.find((item) => item.key === 'check')?.disabled).toBe(true);
    expect(items.map((item) => item.title)).toEqual([
      'Retry Connection',
      'Use another account',
    ]);
    ui.unmount();
  });

  // 【補足】会員状態の再確認に失敗した場合（message あり・canCheckAgain）は、
  // 「再試行」と「別アカウント」の 2 項目だけを出し、先頭（再試行）選択で onCheckAgain が呼ばれることを検証。
  it('offers retry and account switching after a failed membership recheck', () => {
    const actions = callbacks();
    const message =
      "Couldn't check your subscription status. Please try again.";
    const ui = render(
      <QwenSubscriptionStatus
        status="purchase-required"
        email="starter@example.com"
        plan="Free"
        message={message}
        canCheckAgain
        {...actions}
      />,
    );
    expect(ui.lastFrame()?.replace(/\s+/g, ' ')).toContain(message);
    expect(ui.lastFrame()).toContain('Retry Connection');
    expect(ui.lastFrame()).not.toContain('View Plans');
    expect(ui.lastFrame()).not.toContain('Switch Provider');
    expect(ui.lastFrame()).not.toContain('Sign out');
    const menu = vi.mocked(DescriptiveRadioButtonSelect).mock.calls.at(-1)![0];
    expect(menu.items).toHaveLength(2);
    menu.onSelect(menu.items[0]!.value);
    expect(actions.onCheckAgain).toHaveBeenCalledOnce();
    expect(actions.onOpenPlans).not.toHaveBeenCalled();
    expect(actions.onSwitchProvider).not.toHaveBeenCalled();
    ui.unmount();
  });

  // 【補足】status="error" のときは渡されたエラーメッセージをそのまま表示し、
  // Retry Connection（値 'check'）を選ぶと onRetry が呼ばれることを検証。
  it('keeps the supplied membership error and Retry Connection action', () => {
    const onRetry = vi.fn();
    const ui = render(
      <QwenSubscriptionStatus
        status="error"
        message="Subscription service unavailable"
        onRetry={onRetry}
      />,
    );
    expect(ui.lastFrame()).toContain('Subscription service unavailable');
    const menu = vi.mocked(DescriptiveRadioButtonSelect).mock.calls.at(-1)![0];
    expect(menu.items[0]?.title).toBe('Retry Connection');
    menu.onSelect('check');
    expect(onRetry).toHaveBeenCalledOnce();
    ui.unmount();
  });

  // 【補足】UI 言語を中国語（簡体 zh / 繁体 zh-TW）に切り替えたとき、メニュー項目が翻訳されることを検証。
  // 1. setLanguageAsync で言語を切り替えて描画し、購入メニューの訳を確認。
  // 2. canCheckAgain 付きで rerender し、再試行メニューの訳を確認（再描画は非同期なので vi.waitFor で待つ）。
  // 3. finally で必ず英語に戻し、他テストへ言語設定が漏れないようにする。
  it.each([
    ['zh', '查看套餐', '切换供应商', '重试', '使用其他账号'],
    ['zh-TW', '檢視方案', '切換供應商', '重試', '使用其他帳號'],
  ])(
    'localizes purchase and retry actions in %s',
    async (language, plans, provider, retry, account) => {
      await setLanguageAsync(language);
      const actions = callbacks();
      const ui = render(
        <QwenSubscriptionStatus
          status="purchase-required"
          email="starter@example.com"
          plan="Free"
          {...actions}
        />,
      );
      try {
        const menu = vi
          .mocked(DescriptiveRadioButtonSelect)
          .mock.calls.at(-1)![0];
        expect(menu.items.map((item) => item.title)).toEqual([
          plans,
          provider,
          account,
        ]);
        ui.rerender(
          <QwenSubscriptionStatus
            status="purchase-required"
            email="starter@example.com"
            plan="Free"
            canCheckAgain
            {...actions}
          />,
        );
        await vi.waitFor(() => {
          const retryMenu = vi
            .mocked(DescriptiveRadioButtonSelect)
            .mock.calls.at(-1)![0];
          expect(retryMenu.items.map((item) => item.title)).toEqual([
            retry,
            account,
          ]);
        });
      } finally {
        ui.unmount();
        await setLanguageAsync('en');
      }
    },
  );
});
