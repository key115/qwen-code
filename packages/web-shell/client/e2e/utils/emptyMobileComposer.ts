/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, type Page } from '@playwright/test';

// 【補足】このファイルの役割: モバイル幅の「空のウェルカム画面」でコンポーザー（入力欄）が
// チャットペインの下端に固定され、ウェルカムヘッダー/フッターと重ならないことを検証する共通ヘルパー。
// composer-layout-harness.tsx（?emptyMobileWelcome=true）を開いて使う。
// web-shell.composer.mobile.spec.ts、web-shell.smoke.spec.ts、web-shell.workflow-mode.spec.ts から使われる。

// 【補足】ハーネスが描画する要素のセレクター。`as const` で値をリテラル型として固定する。

export const emptyMobileComposerSelectors = {
  composerSurface: '[data-web-shell-composer-surface]',
  welcomeFooter: '[data-e2e-mobile-welcome-footer]',
  welcomeHeader: '[data-e2e-mobile-welcome-header]',
} as const;

// 【補足】ブラウザ内で計測したレイアウト情報（座標は getBoundingClientRect の px 値）。
export interface EmptyMobileComposerLayout {
  chatPaneBottom: number;
  chatViewIsPaneFlexItem: boolean;
  chatViewPosition: string;
  chatViewZIndex: string;
  composerTop: number;
  footerAnchoredToChatPane: boolean;
  footerBottom: number;
  footerPosition: string;
  welcomeFooterBottom: number | null;
  welcomeFooterTop: number | null;
  welcomeHeaderBottom: number;
}

export interface EmptyMobileComposerLayoutOptions {
  requireWelcomeFooter?: boolean;
}

export interface EmptyMobileWelcomeHarnessOptions {
  customFooter?: boolean;
  welcomeFooter?: boolean;
}

// 【補足】ハーネスを空ウェルカム表示で開く。welcomeFooter=false でウェルカムフッター無し、
// customFooter=true でホスト独自フッター付きのバリエーションになる。
export async function gotoEmptyMobileWelcomeHarness(
  page: Page,
  options: EmptyMobileWelcomeHarnessOptions = {},
): Promise<void> {
  const params = new URLSearchParams({ emptyMobileWelcome: 'true' });
  if (options.welcomeFooter === false) params.set('welcomeFooter', 'false');
  if (options.customFooter === true) params.set('customFooter', 'true');
  await page.goto(`/e2e/composer-layout-harness.html?${params.toString()}`);
  await expect(page.locator('[data-web-shell-root]')).toBeVisible();
}

// 【補足】コンポーザーとウェルカムヘッダーが見えること、ウェルカムフッターが
// 必須なら表示されている/不要なら存在しないことを確認する。
export async function expectEmptyMobileWelcomeChromeVisible(
  page: Page,
  options: EmptyMobileComposerLayoutOptions = {},
): Promise<void> {
  const composer = page.locator(emptyMobileComposerSelectors.composerSurface);
  const welcomeHeader = page.locator(
    emptyMobileComposerSelectors.welcomeHeader,
  );

  await expect(composer).toBeVisible();
  await expect(welcomeHeader).toBeVisible();
  if (options.requireWelcomeFooter !== false) {
    await expect(
      page.locator(`${emptyMobileComposerSelectors.welcomeFooter}:visible`),
    ).toBeVisible();
  } else {
    await expect(
      page.locator(emptyMobileComposerSelectors.welcomeFooter),
    ).toHaveCount(0);
  }
}

// 【補足】チャットペイン要素上で evaluate（ブラウザ内実行）してレイアウトを計測する。
// evaluate に渡す関数はブラウザ側で実行されるため外側の変数を参照できず、必要な値は
// 第 2 引数（selectors 等）としてシリアライズして渡している。
// フッターは「コンポーザーの祖先のうち最初に position が absolute/relative の要素」とみなす。
export async function emptyMobileComposerLayout(
  page: Page,
  options: EmptyMobileComposerLayoutOptions = {},
): Promise<EmptyMobileComposerLayout> {
  return page.getByTestId('chat-pane-container').evaluate(
    (chatPane, { selectors, requireWelcomeFooter }) => {
      const composer = chatPane.querySelector(selectors.composerSurface);
      const welcomeHeader = chatPane.querySelector(selectors.welcomeHeader);
      const welcomeFooter = Array.from(
        chatPane.querySelectorAll<HTMLElement>(selectors.welcomeFooter),
      ).find((candidate) => candidate.getClientRects().length > 0);
      if (!composer) {
        throw new Error('Expected the empty mobile composer to be rendered.');
      }
      if (!welcomeHeader) {
        throw new Error('Expected the mobile welcome header to be rendered.');
      }
      if (requireWelcomeFooter && !welcomeFooter) {
        throw new Error('Expected the mobile welcome footer to be rendered.');
      }

      const chatView = Array.from(chatPane.children).find((child) =>
        child.contains(composer),
      );
      if (!chatView) throw new Error('Expected the composer chat view.');

      const composerShell = composer.closest('[data-web-shell-composer]');
      if (!composerShell) throw new Error('Expected the composer shell.');

      let footer: HTMLElement | undefined;
      for (
        let ancestor = composerShell.parentElement;
        ancestor && ancestor !== chatPane;
        ancestor = ancestor.parentElement
      ) {
        const style = getComputedStyle(ancestor);
        if (style.position === 'absolute' || style.position === 'relative') {
          footer = ancestor;
          break;
        }
      }
      if (!footer) throw new Error('Expected the composer footer.');
      if (footer.getClientRects().length === 0) {
        throw new Error(
          'The composer footer has no box in the custom footer welcome variant (it renders display: contents by design), so anchored layout measurements do not apply there.',
        );
      }

      const chatPaneRect = chatPane.getBoundingClientRect();
      const chatPaneStyle = getComputedStyle(chatPane);
      const chatViewStyle = getComputedStyle(chatView);
      const footerRect = footer.getBoundingClientRect();
      const welcomeFooterRect = welcomeFooter?.getBoundingClientRect();

      return {
        chatPaneBottom: chatPaneRect.bottom,
        chatViewIsPaneFlexItem:
          chatView.parentElement === chatPane &&
          chatPaneStyle.display === 'flex',
        chatViewPosition: chatViewStyle.position,
        chatViewZIndex: chatViewStyle.zIndex,
        composerTop: composer.getBoundingClientRect().top,
        footerAnchoredToChatPane: footer.offsetParent === chatPane,
        footerBottom: footerRect.bottom,
        footerPosition: getComputedStyle(footer).position,
        welcomeFooterBottom: welcomeFooterRect?.bottom ?? null,
        welcomeFooterTop: welcomeFooterRect?.top ?? null,
        welcomeHeaderBottom: welcomeHeader.getBoundingClientRect().bottom,
      };
    },
    {
      selectors: emptyMobileComposerSelectors,
      requireWelcomeFooter: options.requireWelcomeFooter !== false,
    },
  );
}

// 【補足】計測結果に対するアサーション:
//   - フッターが absolute 配置で、チャットペイン下端と 1px 以内で揃い、ペインを offsetParent とする
//   - チャットビューは static 配置・z-index auto のフレックス子要素（重なり順の問題を起こさない）
//   - ウェルカムフッター必須時は「ヘッダー下端 ≤ フッター上端」「フッター下端 ≤ コンポーザー上端」
export function expectEmptyMobileComposerAnchored(
  layout: EmptyMobileComposerLayout,
  options: EmptyMobileComposerLayoutOptions = {},
): void {
  expect(layout.footerPosition).toBe('absolute');
  expect(
    Math.abs(layout.footerBottom - layout.chatPaneBottom),
  ).toBeLessThanOrEqual(1);
  expect(layout.chatViewPosition).toBe('static');
  expect(layout.chatViewIsPaneFlexItem).toBe(true);
  expect(layout.chatViewZIndex).toBe('auto');
  expect(layout.footerAnchoredToChatPane).toBe(true);

  if (options.requireWelcomeFooter !== false) {
    if (
      layout.welcomeFooterTop === null ||
      layout.welcomeFooterBottom === null
    ) {
      throw new Error('Expected a visible welcome footer.');
    }
    expect(layout.welcomeHeaderBottom).toBeLessThanOrEqual(
      layout.welcomeFooterTop,
    );
    expect(layout.welcomeFooterBottom).toBeLessThanOrEqual(layout.composerTop);
  }
}
