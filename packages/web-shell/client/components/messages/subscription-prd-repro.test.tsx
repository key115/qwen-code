// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { QwenSubscriptionStatus } from './QwenSubscriptionStatus';

// 【補足】このファイルの役割: QwenSubscriptionStatus.tsx（Qwen のサブスクリプション状態画面）の
// 回帰テスト。ファイル名の "prd-repro" は【推測】製品要件（PRD）どおりの挙動を再現・固定するためのテスト。
// 「契約が見つからなかった後の再確認（canCheckAgain: true）」状態で、出すべきボタンが
// 「別のアカウントを使う」と「接続を再試行」の 2 つだけであることを検証する。
// 1 行目の `@vitest-environment jsdom` は、このファイルだけブラウザ風の DOM（jsdom）環境で
// テストを動かす指定。React を実際に描画して DOM のボタンを探すために必要。

// 【補足】各テストで描画した React ルートと、その描画先の div。afterEach で必ず後片付けし、
// 前のテストの DOM が次のテストに残らないようにする。

let root: Root | undefined;
let container: HTMLDivElement | undefined;
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
});

// 【補足】purchase-required かつ canCheckAgain: true の場合の表示を検証する。
// この状態では「プランを見る」「プロバイダーを切り替える」ボタンは出さず（購入済みの再確認が目的のため）、
// 「接続を再試行」を押すと onRetry だけが呼ばれ、他のコールバックは呼ばれないことを確認する。
// vi.fn() はモック関数（Java の Mockito のモックに相当）で、呼ばれた回数や引数を後で検証できる。
it('offers membership retry and account switching after a no-membership recheck', () => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const openPlans = vi.fn();
  const retry = vi.fn();
  const switchProvider = vi.fn();
  const cancel = vi.fn();
  act(() =>
    root?.render(
      <I18nProvider language="en">
        <QwenSubscriptionStatus
          state={{
            status: 'purchase-required',
            email: 'synthetic@example.test',
            plan: 'Free',
            canCheckAgain: true,
            message:
              'No active Plus or Pro subscription was found for this account.',
          }}
          onOpenAuthorization={vi.fn()}
          onOpenPurchase={openPlans}
          onRetry={retry}
          onSwitchProvider={switchProvider}
          onUseAnotherAccount={vi.fn()}
          onCancel={cancel}
        />
      </I18nProvider>,
    ),
  );
  // 【補足】aria-label か表示テキストがラベルと一致するボタンを探すヘルパー。見つからなければ undefined。
  // `container!` の `!` は「null ではない」と TypeScript に伝える非 null アサーション（実行時の検査はない）。
  const button = (label: string) =>
    [...container!.querySelectorAll('button')].find(
      (item) =>
        item.getAttribute('aria-label') === label || item.textContent === label,
    );
  expect(container.querySelectorAll('button')).toHaveLength(2);
  expect(button('Use another account')).toBeDefined();
  expect(button('Retry Connection')).toBeDefined();
  expect(button('Sign out')).toBeUndefined();
  expect(button('View Plans')).toBeUndefined();
  expect(button('Switch Provider')).toBeUndefined();
  // 【補足】act() は React の状態更新・再描画をテスト内で確定させるためのラッパー。
  act(() => button('Retry Connection')?.click());
  expect(retry).toHaveBeenCalledOnce();
  expect(openPlans).not.toHaveBeenCalled();
  expect(switchProvider).not.toHaveBeenCalled();
  expect(cancel).not.toHaveBeenCalled();
});
