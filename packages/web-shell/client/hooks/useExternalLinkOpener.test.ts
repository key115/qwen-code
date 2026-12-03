/**
 * @vitest-environment jsdom
 */
import { createElement, type MouseEvent as ReactMouseEvent } from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { TOAST_REQUEST_EVENT } from '../components/ToastHost';
import { WebShellPortalRootContext } from '../portalRoot';
import { useExternalLinkOpener } from './useExternalLinkOpener';

// 【補足】このファイルの役割: useExternalLinkOpener.ts（外部リンクのクリックを、
// デスクトップ版アプリでは Tauri のオープナー経由で開き直すフック）のテスト。
// - デスクトップ版かどうかは window.__TAURI__.core.invoke の有無で判定される。
//   テストではここに vi.fn() のモックを差し込み、「デスクトップ環境」を再現する。
// - 検証観点: (1) デスクトップでは既定のリンク遷移を止め（defaultPrevented）、
//   invoke('plugin:opener|open_url') を呼ぶ、(2) 対象外の href や通常ブラウザでは
//   何もしない、(3) オープナー失敗時にエラートーストを、正しいシェルに対して出す。
// 【補足】Tauri はデスクトップアプリのフレームワークで、invoke() は JS から
// ネイティブ側（Rust）の処理を呼び出す API。

// 【補足】window に Tauri のグローバルを生やすための型。テスト内で
// `(window as TauriWindow).__TAURI__ = ...` とキャストして代入・削除する。
type TauriWindow = { __TAURI__?: { core?: { invoke?: unknown } } };

// 【補足】act() 使用時の警告を抑える React のテスト環境フラグ。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】フックが返す onClick ハンドラーを付けた <a> を描画するだけのコンポーネント。
// JSX ではなく createElement で書いているのは、このファイルが .ts（.tsx ではない）のため。
function TestLink({ url }: { url?: string }) {
  const openExternalLink = useExternalLinkOpener();
  return createElement(
    'a',
    {
      href: url,
      target: '_blank',
      rel: 'noreferrer',
      onClick: (event: ReactMouseEvent<HTMLAnchorElement>) =>
        openExternalLink(event, url),
    },
    'link',
  );
}

describe('useExternalLinkOpener', () => {
  let container: HTMLDivElement;
  let unmount: () => void;

  // 【補足】TestLink を描画して <a> 要素を返す。後片付け用の unmount も設定する。
  function render(url?: string): HTMLAnchorElement {
    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        createElement(
          I18nProvider,
          { language: 'en' },
          createElement(TestLink, { url }),
        ),
      );
    });
    unmount = () => {
      act(() => root.unmount());
      container.remove();
    };
    return container.querySelector('a')!;
  }

  // 【補足】左クリックの MouseEvent を発火し、そのイベントを返す。cancelable: true に
  // しないと preventDefault() が効かず defaultPrevented を検証できない。
  function click(anchor: HTMLAnchorElement): MouseEvent {
    const event = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
      button: 0,
    });
    act(() => {
      anchor.dispatchEvent(event);
    });
    return event;
  }

  // 【補足】テスト間で Tauri グローバルとモックが残らないよう毎回消す。
  afterEach(() => {
    delete (window as TauriWindow).__TAURI__;
    vi.restoreAllMocks();
    if (unmount) unmount();
  });

  // 【補足】デスクトップ環境では既定の遷移を止め、Tauri のオープナー
  // （'plugin:opener|open_url'）に URL を渡して OS のブラウザで開かせる。
  it('opens external links through the desktop opener', () => {
    const invoke = vi.fn().mockResolvedValue(undefined);
    (window as TauriWindow).__TAURI__ = { core: { invoke } };
    const anchor = render('https://github.com/QwenLM/qwen-code/issues/9108');
    const event = click(anchor);
    expect(event.defaultPrevented).toBe(true);
    expect(invoke).toHaveBeenCalledWith('plugin:opener|open_url', {
      url: 'https://github.com/QwenLM/qwen-code/issues/9108',
    });
  });

  // 【補足】'HTTPS://' のような大文字混じりのスキームは小文字に正規化してから渡す。
  it('normalizes mixed-case schemes before invoking the opener', () => {
    const invoke = vi.fn().mockResolvedValue(undefined);
    (window as TauriWindow).__TAURI__ = { core: { invoke } };
    const anchor = render('HTTPS://github.com/QwenLM/qwen-code');
    const event = click(anchor);
    expect(event.defaultPrevented).toBe(true);
    expect(invoke).toHaveBeenCalledWith('plugin:opener|open_url', {
      url: 'https://github.com/QwenLM/qwen-code',
    });
  });

  // 【補足】'#fragment'（ページ内リンク）は外部 URL ではないので横取りしない。
  it('leaves non-opener hrefs to native anchor behavior', () => {
    const invoke = vi.fn().mockResolvedValue(undefined);
    (window as TauriWindow).__TAURI__ = { core: { invoke } };
    const anchor = render('#fragment');
    const event = click(anchor);
    expect(event.defaultPrevented).toBe(false);
    expect(invoke).not.toHaveBeenCalled();
  });

  // 【補足】__TAURI__ が無い = 通常ブラウザでは何もせず、target="_blank" に任せる。
  it('keeps native anchor behavior in plain browsers', () => {
    const anchor = render('https://github.com/QwenLM/qwen-code');
    const event = click(anchor);
    expect(event.defaultPrevented).toBe(false);
  });

  // 【補足】invoke が reject した場合、TOAST_REQUEST_EVENT（カスタム DOM イベント）で
  // エラートーストが要求されることを確認。openExternalUrl() は await されないため、
  // Promise.resolve() を 2 回 await してマイクロタスク（Promise の後続処理）を進め、
  // catch の実行を待っている。
  it('surfaces opener failures as error toasts', async () => {
    const invoke = vi.fn().mockRejectedValue(new Error('ForbiddenUrl'));
    (window as TauriWindow).__TAURI__ = { core: { invoke } };
    const toasts: Array<{ tone?: string; message?: string }> = [];
    const listener = (event: Event) => {
      toasts.push((event as CustomEvent).detail);
    };
    window.addEventListener(TOAST_REQUEST_EVENT, listener);
    try {
      const anchor = render('https://github.com/QwenLM/qwen-code');
      click(anchor);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(toasts).toHaveLength(1);
      expect(toasts[0].tone).toBe('error');
      expect(toasts[0].message).toContain('Could not open link');
    } finally {
      window.removeEventListener(TOAST_REQUEST_EVENT, listener);
    }
  });

  it('scopes the failure toast to its shell when several are mounted (F1)', async () => {
    const invoke = vi.fn().mockRejectedValue(new Error('ForbiddenUrl'));
    (window as TauriWindow).__TAURI__ = { core: { invoke } };
    // Two shell roots: the single-root fallback cannot mask a missing scope.
    // シェルのルートを 2 つ用意する。ルートが 1 つだけだとフォールバックでそこに届いてしまい、
    // スコープ指定漏れが隠れてしまうため。
    // 【補足】WebShellPortalRootContext で shellA を渡したリンクの失敗トーストは、
    // shellA にだけ届き shellB には届かないことを検証する（1 ページに複数の Web Shell を
    // 埋め込んだホストページで、別のシェルにトーストが出る不具合を防ぐ）。
    const shellA = document.createElement('div');
    shellA.setAttribute('data-web-shell-root', '');
    const shellB = document.createElement('div');
    shellB.setAttribute('data-web-shell-root', '');
    document.body.append(shellA, shellB);
    const seenA: unknown[] = [];
    const seenB: unknown[] = [];
    const listenerA = (event: Event) =>
      seenA.push((event as CustomEvent).detail);
    const listenerB = (event: Event) =>
      seenB.push((event as CustomEvent).detail);
    shellA.addEventListener(TOAST_REQUEST_EVENT, listenerA);
    shellB.addEventListener(TOAST_REQUEST_EVENT, listenerB);
    try {
      container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      act(() => {
        root.render(
          createElement(
            I18nProvider,
            { language: 'en' },
            createElement(
              WebShellPortalRootContext.Provider,
              { value: shellA },
              createElement(TestLink, {
                url: 'https://github.com/QwenLM/qwen-code',
              }),
            ),
          ),
        );
      });
      unmount = () => {
        act(() => root.unmount());
        container.remove();
      };
      click(container.querySelector('a')!);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(seenA).toHaveLength(1);
      expect(seenB).toHaveLength(0);
    } finally {
      shellA.removeEventListener(TOAST_REQUEST_EVENT, listenerA);
      shellB.removeEventListener(TOAST_REQUEST_EVENT, listenerB);
      shellA.remove();
      shellB.remove();
    }
  });
});
