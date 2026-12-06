/**
 * @vitest-environment jsdom
 *
 * Focused regression test for the cold-highlight path in CodeBlock. It mocks
 * `codeHighlighter` so the grammar load can be held *pending*, reproducing the
 * real-browser window that the integration tests in Markdown.test.ts cannot:
 * there, a bundled grammar resolves within the same React `act` flush, so the
 * stale interval never exists and a fix/no-fix difference is unobservable.
 */
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割（上の英語 JSDoc の訳を含む）:
// CodeBlock（Markdown.tsx 内のコードブロック描画）の「コールドハイライト経路」に絞った回帰テスト。
// `codeHighlighter` をモックして文法（grammar）の読み込みを *保留（pending）* のままにでき、
// Markdown.test.ts の結合テストでは再現できない実ブラウザ上の時間窓を再現する。
// 結合テスト側ではバンドル済みの文法が同じ React の `act` フラッシュ内で解決してしまうため、
// 古い状態が残る区間が存在せず、修正あり/なしの違いが観測できない。
// 【補足】用語: 「ウォーム（warm）」= 文法がロード済みで同期的にハイライトできる言語、
// 「コールド（cold）」= 未ロードで非同期ロード（getCodeHighlighter）が必要な言語。
// 【補足】モック 4 関数は ./codeHighlighter の公開 API（キャッシュ取得・同期ハイライト・
// 非同期ロード・サイズ上限判定）。vi.hoisted() で先に作り、vi.mock の工場関数から参照している。

const mocks = vi.hoisted(() => ({
  getCachedHtml: vi.fn<(...args: unknown[]) => string | null>(() => null),
  highlightToHtmlSync: vi.fn<(...args: unknown[]) => string | null>(),
  getCodeHighlighter: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  isTooLargeToHighlight: vi.fn<(...args: unknown[]) => boolean>(() => false),
}));

vi.mock('./codeHighlighter', () => ({
  getCachedHtml: mocks.getCachedHtml,
  highlightToHtmlSync: mocks.highlightToHtmlSync,
  getCodeHighlighter: mocks.getCodeHighlighter,
  isTooLargeToHighlight: mocks.isTooLargeToHighlight,
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】静的 import ではなくトップレベル await の動的 import にしているのは、
// 上の vi.mock 登録とグローバル設定が済んだ後で Markdown（とその依存の codeHighlighter）を
// 読み込ませるため。ESM ではトップレベル await が使える（Java には無い構文）。
const { Markdown } = await import('./Markdown');

beforeEach(() => {
  mocks.getCachedHtml.mockReset().mockReturnValue(null);
  mocks.isTooLargeToHighlight.mockReset().mockReturnValue(false);
  // `typescript` is warm and highlights synchronously; every other language is
  // cold (sync returns null → the effect takes the async load path).
  // `typescript` だけはウォームで同期的にハイライトされる。それ以外の言語はすべてコールド
  // （同期版が null を返す → effect が非同期ロード経路に進む）。
  mocks.highlightToHtmlSync
    .mockReset()
    .mockImplementation((code, lang) =>
      lang === 'typescript' ? `<span data-hl>${String(code)}</span>` : null,
    );
  // The cold grammar load never resolves, so the block stays on the cold path
  // for the duration of the assertion.
  // コールド文法のロードは永遠に解決しない Promise にしておき、
  // アサーションの間ずっとブロックがコールド経路に留まるようにする。
  mocks.getCodeHighlighter.mockReset().mockReturnValue(new Promise(() => {}));
});

describe('CodeBlock cold-highlight path', () => {
  // 【補足】同じ CodeBlock インスタンスが別言語の内容で再利用されたとき、前のブロックの
  // ハイライト済み HTML（`const aaa = 1;`）が残って表示されないこと、かつストリーミング中は
  // 文法ロードを開始しないことを検証する。古い HTML が残ると、生成し直した回答に
  // 前の回答のコードが一瞬（または固まって）表示されるバグになる。
  it("drops the previous block's highlight without loading a grammar while streaming", async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    // Settle a TypeScript block: it highlights synchronously, so the reused
    // CodeBlock instance now holds `const aaa = 1;` as highlighted HTML.
    // まず TypeScript ブロックを確定させる。同期ハイライトされるので、再利用される
    // CodeBlock インスタンスは `const aaa = 1;` のハイライト済み HTML を保持した状態になる。
    await act(async () => {
      root.render(
        createElement(Markdown, {
          content: '```ts\nconst aaa = 1;\n```',
          isStreaming: false,
        }),
      );
    });
    expect(container.textContent).toContain('const aaa = 1;');

    // Regenerate the same slot into Python. Streaming deliberately stays on the
    // plain-text path and does not load or tokenize the grammar.
    // 同じ位置（slot）を Python に生成し直す。ストリーミング中は意図的にプレーンテキスト経路に留まり、
    // 文法のロードもトークン化も行わない。
    await act(async () => {
      root.render(
        createElement(Markdown, {
          content: '```python\nxyzzy = 123456\n```',
          isStreaming: true,
        }),
      );
    });

    expect(container.textContent).not.toContain('aaa');
    expect(container.textContent).toContain('xyzzy = 123456');
    expect(mocks.getCodeHighlighter).not.toHaveBeenCalledWith('python');

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  // 【補足】文法ロードが reject（失敗）した場合に、ハイライトなしのプレーンテキストで
  // コードを表示し続け、console.warn で失敗を報告することを検証する。
  it('logs and renders plain text when the grammar load rejects', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // The cold grammar load fails outright (e.g. a broken/missing bundle).
    // コールド文法のロードが完全に失敗する（例: バンドルが壊れている/存在しない）。
    mocks.getCodeHighlighter
      .mockReset()
      .mockRejectedValue(new Error('grammar load failed'));

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        createElement(Markdown, {
          content: '```python\nxyzzy = 123456\n```',
          isStreaming: false,
        }),
      );
    });
    // Flush the rejected promise's `.catch` microtask.
    // reject された Promise の `.catch` マイクロタスクを消化させる（空の act を 1 回挟む）。
    await act(async () => {});

    // The block degrades gracefully to plain text (no highlighted markup) and
    // the code stays visible — never a stuck/blank or stale-highlighted block.
    // ブロックはプレーンテキスト（ハイライトのマークアップなし）に穏やかに縮退し、
    // コードは見えたまま。固まった/空の/古いハイライトのブロックには決してならない。
    expect(container.querySelector('[data-hl]')).toBeNull();
    const codeEl = container.querySelector('pre code');
    expect(codeEl).not.toBeNull();
    expect(codeEl?.textContent).toContain('xyzzy = 123456');
    // The failure is surfaced, not silently swallowed.
    // 失敗は黙って握りつぶさず、表に出す（警告ログ）。
    expect(warn).toHaveBeenCalled();
    expect(mocks.getCodeHighlighter).toHaveBeenCalledWith('python');

    warn.mockRestore();
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });
});

// 【補足】トランスクリプト（メッセージ一覧）でのビューポート連動ハイライトのテスト。
// CodeBlock は IntersectionObserver（要素が画面内に入ったかを通知するブラウザ API）で
// 監視し、見えるまでハイライト処理（キャッシュ参照・同期/非同期ハイライト）を遅延する。
// jsdom には IntersectionObserver が無いため vi.stubGlobal でフェイクを差し込み、
// 渡されたコールバック（notify）を手動で呼んで「画面内に入った」状況を作る。
describe('CodeBlock transcript viewport', () => {
  afterEach(() => vi.unstubAllGlobals());

  // 【補足】検証の流れ:
  //   1. Mermaid フェンス（図）を描画 → コードブロックではないので observe されない。
  //   2. 同じ位置を ts コードブロックに差し替え → 新しい code ノードが observe され、
  //      root はスクロールコンテナ（data-web-shell-message-list の要素）、rootMargin は 200px。
  //      この時点ではハイライト関連のモックは一切呼ばれない（遅延されている）。
  //   3. notify で交差（isIntersecting: true）を通知 → ハイライトが行われ、observer は disconnect。
  it('observes the new code node after a Mermaid fence and waits for the scroll root', async () => {
    let notify: IntersectionObserverCallback | undefined;
    const observe = vi.fn();
    const disconnect = vi.fn();
    const observer = vi.fn(function (callback: IntersectionObserverCallback) {
      notify = callback;
      return { observe, disconnect };
    });
    vi.stubGlobal('IntersectionObserver', observer);

    const container = document.createElement('div');
    container.setAttribute('data-web-shell-message-list', '');
    document.body.appendChild(container);
    const root = createRoot(container);
    async function render(content: string) {
      await act(async () => {
        root.render(createElement(Markdown, { content }));
      });
    }

    try {
      await render('```mermaid\nflowchart TD; A-->B;\n```');
      expect(observe).not.toHaveBeenCalled();

      await render('```ts\nconst visible = true;\n```');
      const target = container.querySelector('[data-selection-code-language]');
      expect(target).not.toBeNull();
      expect(observe).toHaveBeenCalledWith(target);
      expect(observer).toHaveBeenCalledWith(expect.any(Function), {
        root: container,
        rootMargin: '200px 0px',
      });
      expect(container.querySelector('pre code')?.textContent).toContain(
        'visible',
      );
      expect(mocks.getCachedHtml).not.toHaveBeenCalled();
      expect(mocks.getCodeHighlighter).not.toHaveBeenCalled();
      expect(mocks.highlightToHtmlSync).not.toHaveBeenCalled();

      await act(async () => {
        notify?.([{ isIntersecting: true } as IntersectionObserverEntry], {
          observe,
          disconnect,
        } as unknown as IntersectionObserver);
      });
      expect(container.querySelector('[data-hl]')?.textContent).toContain(
        'visible',
      );
      expect(disconnect).toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
