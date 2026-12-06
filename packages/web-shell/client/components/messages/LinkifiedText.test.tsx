// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const externalOpenMock = vi.hoisted(() => ({
  isDesktopShell: vi.fn(() => false),
  isExternalOpenUrl: vi.fn(() => true),
  openExternalUrl: vi.fn(() => Promise.resolve()),
}));
vi.mock('../../utils/externalOpen', () => externalOpenMock);

import { LinkifiedText } from './LinkifiedText';

// 【補足】このファイルの役割: LinkifiedText（プレーンテキスト中の URL を <a> リンクに変換して
// 表示するコンポーネント、./LinkifiedText.tsx）の単体テスト。
// - URL 検出・末尾句読点の除外・`%` の正規化（href だけ直し、表示テキストはそのまま）を検証する。
// - デスクトップシェル（Electron 等のラッパー）上ではクリックを横取りして外部ブラウザで開く挙動を検証する。
// 【補足】上の vi.hoisted() + vi.mock() は ../../utils/externalOpen をモックに差し替えている。
// vi.mock はファイル先頭に巻き上げ（hoist）られて import より先に実行されるため、
// モック関数も vi.hoisted() で先に作っておく必要がある（AGENTS.md の Test gotchas 参照）。
// isDesktopShell を true/false に切り替えることで、ブラウザ/デスクトップ両方の経路を試せる。

// 【補足】IS_REACT_ACT_ENVIRONMENT = true は「act() でラップされたテスト環境である」と React に
// 伝えるフラグ。これがないと act() 使用時に警告が出る。Java の JUnit には無い React 固有の作法。
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// 【補足】render() でマウントしたルートを記録し、afterEach で必ずアンマウント・DOM から除去する。
// テスト間で DOM やモックの状態（isDesktopShell の戻り値など）が漏れないようにするための後片付け。
const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  externalOpenMock.isDesktopShell.mockReturnValue(false);
  vi.clearAllMocks();
});

function render(node: ReactNode): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(node);
  });
  mounted.push({ root, container });
  return container;
}

describe('LinkifiedText', () => {
  // 【補足】URL 部分だけが target="_blank" + rel="noopener noreferrer" の外部リンクになり、
  // 前後の文字（末尾のカンマ含む）は元のテキストのまま残ることを確認する。
  // rel 属性はリンク先から window.opener 経由で元ページを操作されないためのセキュリティ対策。
  it('renders URLs as external anchors', () => {
    const container = render(
      <LinkifiedText text="see https://example.com/docs, then reply" />,
    );
    const link = container.querySelector('a');
    expect(link).not.toBeNull();
    expect(link?.getAttribute('href')).toBe('https://example.com/docs');
    expect(link?.getAttribute('target')).toBe('_blank');
    expect(link?.getAttribute('rel')).toBe('noopener noreferrer');
    expect(link?.textContent).toBe('https://example.com/docs');
    expect(container.textContent).toBe(
      'see https://example.com/docs, then reply',
    );
  });

  // 【補足】全角句点「。」のような末尾の句読点は URL に含めない（href に入ると 404 になるため）。
  // ただし表示テキスト全体は変わらないことも確認する。
  it('trims trailing punctuation from the link text', () => {
    const container = render(<LinkifiedText text="看 https://a.example/b。" />);
    const link = container.querySelector('a');
    expect(link?.getAttribute('href')).toBe('https://a.example/b');
    expect(container.textContent).toBe('看 https://a.example/b。');
  });

  // 【補足】メールアドレスのような http(s) でない文字列はリンク化しない（誤検出防止）。
  it('renders plain text unchanged when there is no URL', () => {
    const container = render(<LinkifiedText text="mail me at a@b.test" />);
    expect(container.querySelector('a')).toBeNull();
    expect(container.textContent).toBe('mail me at a@b.test');
  });

  // 【補足】単独の `%` は不正な URL エンコードなので href では `%25` に直す。
  // 一方、ユーザーに見えるリンク文字列は元のまま（`100%`）にする。
  it('normalizes a bare % in the href but keeps the visible text verbatim', () => {
    const container = render(
      <LinkifiedText text="discount https://example.com/100% today" />,
    );
    const link = container.querySelector('a');
    expect(link?.getAttribute('href')).toBe('https://example.com/100%25');
    expect(link?.textContent).toBe('https://example.com/100%');
  });

  // 【補足】正しいパーセントエンコード（%20 など）は二重エンコードしない。
  it('leaves valid percent-encoding untouched', () => {
    const container = render(
      <LinkifiedText text="see https://example.com/a%20b end" />,
    );
    expect(container.querySelector('a')?.getAttribute('href')).toBe(
      'https://example.com/a%20b',
    );
  });

  // A `%` followed by two non-hex alphanumerics is not encoded — the same
  // rule as the assistant path's normalizeUri.
  //
  // 日本語
  // `%` の後ろに 16 進数でない英数字が 2 文字続く場合はエンコードしない。
  // アシスタントメッセージ側（Markdown 描画）の normalizeUri と同じ規則に揃えている。
  it('leaves a % followed by two alphanumerics untouched', () => {
    const container = render(
      <LinkifiedText text="see https://example.com/50%off end" />,
    );
    expect(container.querySelector('a')?.getAttribute('href')).toBe(
      'https://example.com/50%off',
    );
  });

  // 【補足】デスクトップシェル上でクリックした場合、外部オープナー（openExternalUrl）に渡す URL も
  // 表示文字列ではなく正規化済みの href（%25）であることを確認する。
  it('sends the normalized href to the desktop external opener', () => {
    externalOpenMock.isDesktopShell.mockReturnValue(true);
    const container = render(
      <LinkifiedText text="see https://example.com/100%" />,
    );
    const link = container.querySelector('a');
    expect(link).not.toBeNull();

    const event = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
      button: 0,
    });
    act(() => {
      link!.dispatchEvent(event);
    });

    expect(externalOpenMock.openExternalUrl).toHaveBeenCalledWith(
      'https://example.com/100%25',
    );
  });

  // 【補足】デスクトップシェルでは既定のリンク遷移を preventDefault() で止め、
  // 代わりに openExternalUrl で OS 既定ブラウザに開かせる。止めないとアプリ内ウィンドウが
  // 外部サイトに遷移してしまう。
  it('routes clicks through the desktop external opener', () => {
    externalOpenMock.isDesktopShell.mockReturnValue(true);
    const container = render(<LinkifiedText text="see https://a.example/b" />);
    const link = container.querySelector('a');
    expect(link).not.toBeNull();

    const event = new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
      button: 0,
    });
    act(() => {
      link!.dispatchEvent(event);
    });

    expect(event.defaultPrevented).toBe(true);
    expect(externalOpenMock.openExternalUrl).toHaveBeenCalledWith(
      'https://a.example/b',
    );
  });
});
