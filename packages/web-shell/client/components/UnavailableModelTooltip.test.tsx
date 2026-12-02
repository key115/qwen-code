// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebShellPortalRootContext } from '../portalRoot';
import type { WebShellUnavailableModelTooltipMount } from '../unavailableModels';
import { UnavailableModelTooltip } from './UnavailableModelTooltip';

// 【補足】このファイルの役割: UnavailableModelTooltip（モデル選択メニューで利用不可モデルの説明カードを出す
// ポップオーバー）の単体テスト。ホストアプリ提供の mount 関数による描画・更新・破棄のライフサイクル、
// mount が断った場合の文字列ツールチップへのフォールバック、WebKit 特有のフォーカス挙動で閉じないことを検証する。
// 本体は client/components/UnavailableModelTooltip.tsx、mount の契約（型）は client/unavailableModels.ts。

// 【補足】React に「act() で包んだテスト環境である」と伝えるフラグ。未設定だと act 関連の警告が出る。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let portalRoot: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  portalRoot?.remove();
  root = null;
  container = null;
  portalRoot = null;
});

// 【補足】ツールチップを描画するヘルパー。ポップオーバーは portalRoot（WebShellPortalRootContext で指定）へ
// ポータル描画されるため、container とは別の要素を用意して body に追加する。
// 内容はポータル側に出るので、検査には container ではなく document 全体を検索している。
function renderTooltip({
  tooltip,
  mount,
}: {
  tooltip?: string;
  mount?: WebShellUnavailableModelTooltipMount;
}) {
  container = document.createElement('div');
  portalRoot = document.createElement('div');
  document.body.append(container, portalRoot);
  root = createRoot(container);
  act(() => {
    root!.render(
      <WebShellPortalRootContext.Provider value={portalRoot}>
        <UnavailableModelTooltip
          model={{ id: 'qwen-max', label: 'Qwen Max', tooltip }}
          mount={mount}
        >
          <button type="button" data-testid="trigger">
            Qwen Max
          </button>
        </UnavailableModelTooltip>
      </WebShellPortalRootContext.Provider>,
    );
  });
}

describe('UnavailableModelTooltip', () => {
  // 【補足】mount 関数のライフサイクルを検証: トリガーへのフォーカスで開いたら mount が 1 回呼ばれ
  // （タイトルはモデルのラベル、ホスト要素には mount が書いた内容）、props が変わると再 mount ではなく
  // update() に新しい情報が渡り、アンマウント時に dispose() で後始末されること。
  it('mounts, updates, and disposes host content', async () => {
    const dispose = vi.fn();
    const update = vi.fn();
    const mount = vi.fn<WebShellUnavailableModelTooltipMount>((host, info) => {
      host.textContent = info.model.id;
      return { update, dispose };
    });
    renderTooltip({ mount });
    await act(async () => {
      container!
        .querySelector<HTMLButtonElement>('[data-testid="trigger"]')
        ?.focus();
    });
    expect(mount).toHaveBeenCalledTimes(1);
    expect(
      document.querySelector('[data-web-shell-unavailable-model-title]')
        ?.textContent,
    ).toBe('Qwen Max');
    expect(
      document.querySelector('[data-web-shell-unavailable-model-host]')
        ?.textContent,
    ).toBe('qwen-max');

    act(() => {
      root!.render(
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <UnavailableModelTooltip
            model={{ id: 'qwen-max', label: 'Renamed' }}
            mount={mount}
          >
            <button type="button" data-testid="trigger">
              Renamed
            </button>
          </UnavailableModelTooltip>
        </WebShellPortalRootContext.Provider>,
      );
    });
    expect(update).toHaveBeenCalledWith({
      model: { id: 'qwen-max', label: 'Renamed' },
    });

    act(() => root!.unmount());
    expect(dispose).toHaveBeenCalled();
  });

  // 【補足】mount が null を返して描画を断った場合、model.tooltip の文字列（'Need Pro'）を
  // タイトル付きで表示するフォールバックになることを検証。
  it('falls back to the string tooltip when mount declines', async () => {
    renderTooltip({
      tooltip: 'Need Pro',
      mount: () => null,
    });
    await act(async () => {
      container!
        .querySelector<HTMLButtonElement>('[data-testid="trigger"]')
        ?.focus();
    });
    const hint = document.querySelector(
      '[data-web-shell-unavailable-model-tooltip]',
    );
    expect(
      hint?.querySelector('[data-web-shell-unavailable-model-title]')
        ?.textContent,
    ).toBe('Qwen Max');
    expect(hint?.textContent).toContain('Need Pro');
  });

  it('stays open when focus is re-asserted on the anchor row', async () => {
    // WebKit re-focuses the tapped row after the card mounts. The card hangs
    // off a PopoverAnchor (no PopoverTrigger), so Radix would otherwise read
    // that focusin as focus-outside and dismiss the hint immediately.
    //
    // 日本語
    // WebKit（Safari）はカードがマウントされた後に、タップされた行へフォーカスを当て直す。カードは
    // PopoverAnchor にぶら下がっている（PopoverTrigger ではない）ため、対策しないと Radix がその focusin を
    // 「外側へのフォーカス移動」と解釈し、ヒントを即座に閉じてしまう。
    // 【補足】このテストでは focusin を再送しても閉じず、mount も再実行されない（1 回のまま）ことを確認する。
    const mount = vi.fn<WebShellUnavailableModelTooltipMount>((host) => {
      host.textContent = 'Authorize';
      return { update: vi.fn(), dispose: vi.fn() };
    });
    renderTooltip({ mount });
    const trigger = container!.querySelector<HTMLButtonElement>(
      '[data-testid="trigger"]',
    )!;
    await act(async () => {
      trigger.focus();
    });
    expect(
      document.querySelector('[data-web-shell-unavailable-model-tooltip]'),
    ).not.toBeNull();

    await act(async () => {
      trigger.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    });
    expect(
      document.querySelector('[data-web-shell-unavailable-model-tooltip]'),
    ).not.toBeNull();
    expect(mount).toHaveBeenCalledTimes(1);
  });
});
