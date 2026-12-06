// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, useEffect, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../i18n';
import { WebShellPortalRootContext } from '../portalRoot';
import { PaneHeaderActions } from './PaneHeaderActions';

// 【補足】このファイルの役割: PaneHeaderActions.tsx のテスト。分割表示の各ペインのヘッダーに並ぶ
// ホスト提供のアクションボタンが、幅に収まれば横並び（inline）、収まらなければ「…」オーバーフロー
// メニュー（menuitem として再表示）に畳まれることを検証する。
// jsdom にはレイアウト計算が無いので、clientWidth / scrollWidth / offsetWidth を
// Object.defineProperty で偽装し（stubWidths）、ResizeObserver のコールバックを手動で呼んで
// 「サイズが変わった」状況を再現している。

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let portalRoot: HTMLDivElement | null = null;
// 【補足】偽 ResizeObserver のコンストラクタに渡されたコールバックを保持し、テストから任意のタイミングで呼ぶ。
let resizeCallback: ResizeObserverCallback | null = null;

beforeEach(() => {
  resizeCallback = null;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  portalRoot?.remove();
  root = null;
  container = null;
  portalRoot = null;
  vi.unstubAllGlobals();
});

// 【補足】本体用 container と、ドロップダウンメニューの描画先となる portalRoot を用意してマウントする
// （Web Shell の規約どおり、Radix のポータルは WebShellPortalRootContext の要素に描画される）。
function render(ui: ReactNode): void {
  container = document.createElement('div');
  portalRoot = document.createElement('div');
  portalRoot.dataset.webShellPortalRoot = '';
  document.body.appendChild(container);
  document.body.appendChild(portalRoot);
  root = createRoot(container);
  act(() =>
    root!.render(
      <WebShellPortalRootContext.Provider value={portalRoot}>
        <I18nProvider language="en">{ui}</I18nProvider>
      </WebShellPortalRootContext.Provider>,
    ),
  );
}

// 【補足】アクションの入れ物要素を返す。横並び時は ...-inline、畳まれた時は計測用の ...-host が存在する。
function hostEl(): HTMLElement | null {
  return (
    container!.querySelector('[data-testid="pane-header-actions-inline"]') ??
    container!.querySelector('[data-testid="pane-header-actions-host"]')
  );
}

// 【補足】幅の測定値を偽装する。header: ヘッダー全体幅、hostActions: アクション群が本来必要とする幅、
// trailing: 閉じるボタン等の右端要素の幅、workspaceTag: ワークスペース名タグの幅。
// configurable: true にしておくことで、同じテスト内で再定義（幅の変更）ができる。
function stubWidths(opts: {
  header: number;
  hostActions: number;
  trailing?: number;
  workspaceTag?: number;
}): void {
  const header = container!.querySelector('header') as HTMLElement;
  const host = hostEl();
  Object.defineProperty(header, 'clientWidth', {
    configurable: true,
    value: opts.header,
  });
  if (host) {
    Object.defineProperty(host, 'scrollWidth', {
      configurable: true,
      value: opts.hostActions,
    });
  }
  const trailingEl = container!.querySelector(
    '[data-testid="pane-close"]',
  )?.parentElement;
  if (trailingEl) {
    Object.defineProperty(trailingEl, 'offsetWidth', {
      configurable: true,
      value: opts.trailing ?? 26,
    });
  }
  if (opts.workspaceTag != null) {
    const tag = container!.querySelector(
      '[data-web-shell-pane-workspace]',
    ) as HTMLElement;
    if (tag) {
      Object.defineProperty(tag, 'offsetWidth', {
        configurable: true,
        value: opts.workspaceTag,
      });
    }
  }
}

// 【補足】ヘッダー 200px に対しアクション 180px + 右端 26px で収まらない状況を作り、
// ResizeObserver を発火させてオーバーフローメニューへ畳ませる共通ヘルパー。
function collapse(): void {
  stubWidths({ header: 200, hostActions: 180, trailing: 26 });
  act(() => {
    resizeCallback?.([], {} as ResizeObserver);
  });
}

describe('PaneHeaderActions', () => {
  // 【補足】十分な幅があれば横並び表示され、「…」ボタンは出ないこと。
  it('shows host actions inline when they fit', () => {
    render(
      <header>
        <span>Title</span>
        <PaneHeaderActions
          trailing={
            <button type="button" data-testid="pane-close">
              x
            </button>
          }
        >
          <button type="button" data-testid="host-action">
            Share
          </button>
        </PaneHeaderActions>
      </header>,
    );

    stubWidths({ header: 400, hostActions: 80, trailing: 26 });
    act(() => {
      resizeCallback?.([], {} as ResizeObserver);
    });

    expect(
      container!.querySelector('[data-testid="pane-header-actions-inline"]'),
    ).not.toBeNull();
    expect(
      container!.querySelector('[data-testid="pane-header-overflow"]'),
    ).toBeNull();
    expect(
      container!.querySelector('[data-testid="host-action"]')?.textContent,
    ).toBe('Share');
  });

  // 【補足】幅が足りないと「…」ボタンが現れ、開いたメニューにアクションが menuitem として並び、
  // それをクリックすると元のボタンの onClick が呼ばれること。
  // Radix のメニューは pointerdown で開くため click ではなく pointerdown を送っている。
  it('collapses host actions into an overflow menu with menuitems', async () => {
    const onShare = vi.fn();
    render(
      <header>
        <span>Title</span>
        <PaneHeaderActions
          trailing={
            <button type="button" data-testid="pane-close">
              x
            </button>
          }
        >
          <button type="button" data-testid="host-action" onClick={onShare}>
            Share
          </button>
        </PaneHeaderActions>
      </header>,
    );

    collapse();

    expect(
      container!.querySelector('[data-testid="pane-header-actions-inline"]'),
    ).toBeNull();
    expect(
      container!.querySelector('[data-testid="pane-header-actions-host"]'),
    ).not.toBeNull();
    const overflow = container!.querySelector(
      '[data-testid="pane-header-overflow"]',
    ) as HTMLButtonElement;
    expect(overflow).not.toBeNull();

    await act(async () => {
      overflow.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });

    const menu = document.querySelector(
      '[data-testid="pane-header-overflow-menu"]',
    );
    expect(menu).not.toBeNull();
    const items = menu!.querySelectorAll('[role="menuitem"]');
    expect(items).toHaveLength(1);
    expect(items[0]?.textContent).toBe('Share');

    await act(async () => {
      items[0]!.dispatchEvent(
        new MouseEvent('click', { bubbles: true, button: 0 }),
      );
    });
    expect(onShare).toHaveBeenCalledTimes(1);
  });

  // 【補足】<>...</>（Fragment）でまとめて渡された複数ボタンも、個別の menuitem に展開されること。
  it('flattens Fragment children into overflow menuitems', async () => {
    render(
      <header>
        <span>Title</span>
        <PaneHeaderActions
          trailing={
            <button type="button" data-testid="pane-close">
              x
            </button>
          }
        >
          <>
            <button type="button" aria-label="Env">
              Env
            </button>
            <button type="button" aria-label="Share">
              Share
            </button>
          </>
        </PaneHeaderActions>
      </header>,
    );

    collapse();
    const overflow = container!.querySelector(
      '[data-testid="pane-header-overflow"]',
    ) as HTMLButtonElement;
    await act(async () => {
      overflow.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });

    const menu = document.querySelector(
      '[data-testid="pane-header-overflow-menu"]',
    );
    const items = menu!.querySelectorAll('[role="menuitem"]');
    expect(items).toHaveLength(2);
    expect(items[0]?.textContent).toBe('Env');
    expect(items[1]?.textContent).toBe('Share');
  });

  // 【補足】中身が外から見えない独自コンポーネント（<ShareButton />）でも、描画された DOM から
  // ラベルを取り、メニュー選択時に実際のボタンを押した扱いにできること。
  it('activates opaque custom host components from the overflow menu', async () => {
    const onShare = vi.fn();
    function ShareButton() {
      return (
        <button type="button" data-testid="host-action" onClick={onShare}>
          Share
        </button>
      );
    }

    render(
      <header>
        <span>Title</span>
        <PaneHeaderActions
          trailing={
            <button type="button" data-testid="pane-close">
              x
            </button>
          }
        >
          <ShareButton />
        </PaneHeaderActions>
      </header>,
    );

    collapse();
    const overflow = container!.querySelector(
      '[data-testid="pane-header-overflow"]',
    ) as HTMLButtonElement;
    await act(async () => {
      overflow.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });

    const menu = document.querySelector(
      '[data-testid="pane-header-overflow-menu"]',
    );
    const items = menu!.querySelectorAll('[role="menuitem"]');
    expect(items).toHaveLength(1);
    expect(items[0]?.textContent).toBe('Share');

    await act(async () => {
      items[0]!.dispatchEvent(
        new MouseEvent('click', { bubbles: true, button: 0 }),
      );
    });
    expect(onShare).toHaveBeenCalledTimes(1);
  });

  // 【補足】テキストを持たないアイコンボタンは title 属性をメニュー項目のラベルに使うこと。
  it('uses the title attribute as overflow label when no text children', async () => {
    render(
      <header>
        <span>Title</span>
        <PaneHeaderActions
          trailing={
            <button type="button" data-testid="pane-close">
              x
            </button>
          }
        >
          <button type="button" title="Export">
            <span aria-hidden="true">⤓</span>
          </button>
        </PaneHeaderActions>
      </header>,
    );

    collapse();
    const overflow = container!.querySelector(
      '[data-testid="pane-header-overflow"]',
    ) as HTMLButtonElement;
    await act(async () => {
      overflow.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });

    const menu = document.querySelector(
      '[data-testid="pane-header-overflow-menu"]',
    );
    const items = menu!.querySelectorAll('[role="menuitem"]');
    expect(items).toHaveLength(1);
    expect(items[0]?.textContent).toBe('Export');
  });

  // 【補足】ラベルの手がかりが何も無いときは既定ラベル 'Action' になること。
  it('falls back to the default label when no label source exists', async () => {
    render(
      <header>
        <span>Title</span>
        <PaneHeaderActions
          trailing={
            <button type="button" data-testid="pane-close">
              x
            </button>
          }
        >
          <button type="button" />
        </PaneHeaderActions>
      </header>,
    );

    collapse();
    const overflow = container!.querySelector(
      '[data-testid="pane-header-overflow"]',
    ) as HTMLButtonElement;
    await act(async () => {
      overflow.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });

    const menu = document.querySelector(
      '[data-testid="pane-header-overflow-menu"]',
    );
    const items = menu!.querySelectorAll('[role="menuitem"]');
    expect(items).toHaveLength(1);
    expect(items[0]?.textContent).toBe('Action');
  });

  // 【補足】畳まれてもホストのコンポーネントはアンマウントされず、内部状態（クリック数）が保たれること。
  // 畳むたびに再マウントされると、ホスト側の状態や副作用（useEffect）がリセットされてしまうため。
  it('keeps host action instances mounted across collapse', () => {
    let mounts = 0;
    let unmounts = 0;
    function HostAction() {
      const [clicks, setClicks] = useState(0);
      useEffect(() => {
        mounts += 1;
        return () => {
          unmounts += 1;
        };
      }, []);
      return (
        <button
          type="button"
          data-testid="host-action"
          data-clicks={clicks}
          onClick={() => setClicks((value) => value + 1)}
        >
          Share
        </button>
      );
    }

    render(
      <header>
        <span>Title</span>
        <PaneHeaderActions
          trailing={
            <button type="button" data-testid="pane-close">
              x
            </button>
          }
        >
          <HostAction />
        </PaneHeaderActions>
      </header>,
    );

    act(() => {
      container!
        .querySelector('[data-testid="host-action"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(
      container!
        .querySelector('[data-testid="host-action"]')
        ?.getAttribute('data-clicks'),
    ).toBe('1');

    collapse();

    expect(mounts).toBe(1);
    expect(unmounts).toBe(0);
    expect(
      container!
        .querySelector('[data-testid="host-action"]')
        ?.getAttribute('data-clicks'),
    ).toBe('1');
  });

  it('reserves width for the workspace tag when measuring', () => {
    render(
      <header>
        <span data-web-shell-pane-workspace>ws</span>
        <span>Title</span>
        <PaneHeaderActions
          trailing={
            <button type="button" data-testid="pane-close">
              x
            </button>
          }
        >
          <button type="button" data-testid="host-action">
            Share
          </button>
        </PaneHeaderActions>
      </header>,
    );

    // Header 300px, actions 140px, tag 80px → available ≈ 122 → collapse
    // ヘッダー 300px、アクション 140px、ワークスペースタグ 80px → 使える幅はおよそ 122px → 畳む
    // 【補足】タグ分の幅を差し引かずに計算すると 140px が収まってしまうので、タグ幅を考慮しているかの確認になる。
    stubWidths({
      header: 300,
      hostActions: 140,
      trailing: 26,
      workspaceTag: 80,
    });
    act(() => {
      resizeCallback?.([], {} as ResizeObserver);
    });
    expect(
      container!.querySelector('[data-testid="pane-header-overflow"]'),
    ).not.toBeNull();
  });

  // 【補足】一度畳まれた後でもペインが広がれば横並びに戻ること（畳みっぱなしにならない）。
  it('expands host actions back inline when the pane widens', () => {
    render(
      <header>
        <span>Title</span>
        <PaneHeaderActions
          trailing={
            <button type="button" data-testid="pane-close">
              x
            </button>
          }
        >
          <button type="button" data-testid="host-action">
            Share
          </button>
        </PaneHeaderActions>
      </header>,
    );

    collapse();
    expect(
      container!.querySelector('[data-testid="pane-header-overflow"]'),
    ).not.toBeNull();
    expect(
      container!.querySelector('[data-testid="pane-header-actions-inline"]'),
    ).toBeNull();

    stubWidths({ header: 400, hostActions: 80, trailing: 26 });
    act(() => {
      resizeCallback?.([], {} as ResizeObserver);
    });

    expect(
      container!.querySelector('[data-testid="pane-header-actions-inline"]'),
    ).not.toBeNull();
    expect(
      container!.querySelector('[data-testid="pane-header-overflow"]'),
    ).toBeNull();
  });

  // 【補足】aria-hidden の装飾記号（◆ など）はラベルに使わず、既定ラベルにすること。
  it('ignores aria-hidden glyphs when labelling overflow items', async () => {
    render(
      <header>
        <span>Title</span>
        <PaneHeaderActions
          trailing={
            <button type="button" data-testid="pane-close">
              x
            </button>
          }
        >
          <button type="button">
            <span aria-hidden="true">◆</span>
          </button>
        </PaneHeaderActions>
      </header>,
    );

    collapse();
    const overflow = container!.querySelector(
      '[data-testid="pane-header-overflow"]',
    ) as HTMLButtonElement;
    await act(async () => {
      overflow.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });

    const menu = document.querySelector(
      '[data-testid="pane-header-overflow-menu"]',
    );
    const items = menu!.querySelectorAll('[role="menuitem"]');
    expect(items).toHaveLength(1);
    expect(items[0]?.textContent).toBe('Action');
  });

  // 【補足】区切り線のような操作できない子要素はメニューから除外し、
  // 各メニュー項目が正しい元ボタンに対応していること（Share を選んで Env が呼ばれない）。
  it('omits non-interactive children from the overflow menu', async () => {
    const onEnv = vi.fn();
    const onShare = vi.fn();
    render(
      <header>
        <span>Title</span>
        <PaneHeaderActions
          trailing={
            <button type="button" data-testid="pane-close">
              x
            </button>
          }
        >
          <button type="button" aria-label="Env" onClick={onEnv}>
            Env
          </button>
          <span aria-hidden="true">|</span>
          <button type="button" aria-label="Share" onClick={onShare}>
            Share
          </button>
        </PaneHeaderActions>
      </header>,
    );

    collapse();
    const overflow = container!.querySelector(
      '[data-testid="pane-header-overflow"]',
    ) as HTMLButtonElement;
    await act(async () => {
      overflow.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });

    const menu = document.querySelector(
      '[data-testid="pane-header-overflow-menu"]',
    );
    const items = menu!.querySelectorAll('[role="menuitem"]');
    expect(items).toHaveLength(2);
    expect(items[0]?.textContent).toBe('Env');
    expect(items[1]?.textContent).toBe('Share');

    await act(async () => {
      items[1]!.dispatchEvent(
        new MouseEvent('click', { bubbles: true, button: 0 }),
      );
    });
    expect(onShare).toHaveBeenCalledTimes(1);
    expect(onEnv).not.toHaveBeenCalled();
  });
});
