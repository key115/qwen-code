// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { TranscriptRenderModeProvider } from '../../transcriptRenderMode';
import {
  WebShellCustomizationProvider,
  type WebShellFootnoteIconResolver,
} from '../../customization';
import { AssistantMessage } from './AssistantMessage';
import { Markdown } from './Markdown';

// 【補足】このファイルの役割: Markdown の脚注（`文中[^id]` の参照と `[^id]: ...` の定義）を
// 「インラインの小さなアイコンボタン + プレビューカード」として表示する機能（FootnoteCard.tsx と
// rehype-footnote-cards.ts）を、AssistantMessage / Markdown コンポーネント経由で結合的に検証するテスト。
// - 前半 describe: 隣接参照のグループ化、カードのページ送り、ホバー/フォーカス/Escape の挙動、ストリーミング中の扱い、
//   静的エクスポート（document モード）での標準的な脚注表示、危険な URL の除外、多言語化など。
// - 後半 describe: ホスト（Web Shell を埋め込むアプリ）が getInlineFootnoteIcon でアイコンを差し替える
//   カスタマイズ API の入力内容と安全性。

// 【補足】脚注トリガー（アイコンボタン）とプレビューカードを特定する data 属性セレクター。
const triggerSelector = '[data-web-shell-footnote-trigger]';
const cardSelector = '[data-web-shell-footnote-card]';
// 【補足】テスト共通の脚注定義。リンク・太字タイトル・画像付き（source-a）、リンクのみ（source-b）、
// リンク無し（source-plain）の 3 パターン。本文の末尾に連結して使う。
const definitions = `

[^source-a]: [**Tourism office**](https://tourism.example/event) Concert details. ![Poster](https://images.example/poster.png)
[^source-b]: [Ticket website](https://tickets.example/show) Ticket information.
[^source-plain]: **Plain source** A plain note with no link.
`;
let root: Root;
let container: HTMLDivElement;

// 【補足】英語 UI で描画する。container が既にあれば同じルートに再描画するので、
// 1 テスト内で render() を繰り返すと「内容の更新（ストリーミングで本文が伸びる等）」を再現できる。
function render(children: ReactNode) {
  if (!container) {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  }
  act(() => root.render(<I18nProvider language="en">{children}</I18nProvider>));
  return container;
}

function click(element: Element | null) {
  expect(element).not.toBeNull();
  act(() => (element as HTMLElement).click());
}

function card() {
  return document.querySelector(cardSelector)!;
}

afterEach(() => {
  if (root) act(() => root.unmount());
  container?.remove();
  container = undefined!;
  vi.restoreAllMocks();
});

describe('Markdown footnote cards', () => {
  // 【補足】脚注定義に含まれる KaTeX 数式（$...$ / $$...$$）が、タイトル・要約の抽出で
  // 二重に出たり欠けたりせず、1 回ずつテキストとして取り出されることを確認する。
  // getInlineFootnoteIcon をモックにして、ホストへ渡される脚注データ（title/summary/definitionMarkdown）も検証している。
  it.each([
    [
      '[Physics](https://example.com/p) Mass-energy $E=mc^2$ equivalence.',
      'Physics',
      'Mass-energy E=mc^2 equivalence.',
    ],
    [
      '[$E=mc^2$](https://example.com/p) A formula title.',
      'E=mc^2',
      'A formula title.',
    ],
    ['Two formulas: $x^2$ and $y_1$.', undefined, 'Two formulas: x^2 and y_1.'],
    [
      'Display formula:\n\n    $$\n    \\frac{a}{b}\n    $$\n\n    Followed by text.',
      undefined,
      'Display formula: \\frac{a}{b} Followed by text.',
    ],
  ])('extracts each KaTeX formula once from %s', (body, title, summary) => {
    const definition = `[^a]: ${body}`;
    const inline = vi.fn<WebShellFootnoteIconResolver>(() => null);
    render(
      <WebShellCustomizationProvider
        value={{ markdown: { getInlineFootnoteIcon: inline } }}
      >
        <AssistantMessage content={`Energy[^a].\n\n${definition}`} />
      </WebShellCustomizationProvider>,
    );
    expect(inline).toHaveBeenCalled();
    for (const [notes] of inline.mock.calls) {
      expect(notes).toHaveLength(1);
      expect(notes[0]).toMatchObject({
        title,
        summary,
        definitionMarkdown: definition,
      });
    }
    click(container.querySelector(triggerSelector));
    expect(
      card().querySelector('[data-web-shell-footnote-summary]')?.textContent,
    ).toBe(summary);
    if (title) expect(card().querySelector('a')?.textContent).toBe(title);
  });

  // 【補足】隣接する参照 [^a][^b] [^a][^plain] を 1 つのトリガー（件数 3、重複 ID は除去）にまとめ、
  // 文字列を挟むと別グループになることを確認する。さらにカードで 1 / 3 → 次へ → 次へ とページ送りし、
  // 画像・リンクの有無と、先頭/末尾で前へ/次へボタンが無効になることを確認する。
  // カード表示時は末尾の脚注定義セクション（data-footnotes）やターン全体の出典ボタンは出さない。
  it('groups adjacent references in order, deduplicates IDs, and stops at text', () => {
    render(
      <AssistantMessage
        showFooterActions
        content={`Sources[^source-a][^source-b] [^source-a][^source-plain]. Separate[^source-b], text[^source-a].${definitions}`}
      />,
    );
    const triggers = container.querySelectorAll(triggerSelector);
    expect([...triggers].map((node) => node.textContent)).toEqual([
      '3',
      '',
      '',
    ]);
    expect(container.querySelector('[data-footnotes]')).toBeNull();
    expect(
      container.querySelector('[data-web-shell-turn-sources-trigger]'),
    ).toBeNull();
    click(triggers[0]);
    expect(card().textContent).toContain('tourism.example');
    expect(card().textContent).toContain('Tourism office');
    expect(card().textContent).toContain('Concert details.');
    expect(card().textContent).toContain('1 / 3');
    expect(card().querySelector('img')?.getAttribute('src')).toBe(
      'https://images.example/poster.png',
    );
    expect(
      card().querySelector('[aria-label="Previous reference"]'),
    ).toHaveProperty('disabled', true);
    click(card().querySelector('[aria-label="Next reference"]'));
    expect(card().textContent).toContain('Ticket website');
    expect(card().querySelector('img')).toBeNull();
    click(card().querySelector('[aria-label="Next reference"]'));
    expect(card().textContent).toContain('Plain source');
    expect(card().textContent).toContain('A plain note with no link.');
    expect(card().querySelector('a')).toBeNull();
    expect(
      card().querySelector('[aria-label="Next reference"]'),
    ).toHaveProperty('disabled', true);
  });

  // 【補足】ホバーで開いたカード内でページ送りした直後にポインターが外れても、
  // ページ送り操作を優先してカードを閉じないことを確認する。fake timer で表示遅延（150ms）と閉じる遅延（250ms）を進めている。
  it('keeps the card open when pagination races a pending hover dismissal', () => {
    vi.useFakeTimers();
    try {
      render(
        <Markdown content={`Sources[^source-a][^source-b].${definitions}`} />,
      );
      const trigger = container.querySelector(triggerSelector)!;
      act(() => {
        trigger.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
        vi.advanceTimersByTime(150);
      });
      const preview = card();
      click(preview.querySelector('[aria-label="Next reference"]'));
      act(() => {
        preview.dispatchEvent(
          new MouseEvent('pointerout', {
            bubbles: true,
            relatedTarget: document.body,
          }),
        );
      });
      act(() => vi.advanceTimersByTime(250));

      expect(document.querySelector(cardSelector)).not.toBeNull();
      expect(card().textContent).toContain('Ticket website');
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】フォーカス中に Escape でカードを閉じた後は、同じフォーカスのままホバーで再表示しても
  // ポインターが離れれば閉じ、フォーカスはトリガーに残ることを確認する。一度 blur して再フォーカスすると、
  // フォーカス由来の表示に戻り、ホバーが外れてもカードが開いたままになる。
  it('dismisses re-hovered cards after Escape while preserving keyboard focus', () => {
    vi.useFakeTimers();
    try {
      render(<Markdown content={`Sources[^source-a].${definitions}`} />);
      const trigger =
        container.querySelector<HTMLButtonElement>(triggerSelector)!;
      const hover = () => {
        act(() => {
          trigger.dispatchEvent(
            new MouseEvent('pointerover', { bubbles: true }),
          );
          vi.advanceTimersByTime(150);
        });
      };
      const leave = () => {
        act(() => {
          trigger.dispatchEvent(
            new MouseEvent('pointerout', {
              bubbles: true,
              relatedTarget: document.body,
            }),
          );
        });
        act(() => vi.advanceTimersByTime(250));
      };
      hover();
      leave();
      expect(document.querySelector(cardSelector)).toBeNull();

      act(() => trigger.focus());
      act(() =>
        document.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Escape',
            bubbles: true,
          }),
        ),
      );
      expect(document.querySelector(cardSelector)).toBeNull();
      expect(document.activeElement).toBe(trigger);
      for (let i = 0; i < 2; i++) {
        hover();
        expect(document.querySelector(cardSelector)).not.toBeNull();
        leave();
        expect(document.querySelector(cardSelector)).toBeNull();
        expect(document.activeElement).toBe(trigger);
      }

      act(() => trigger.blur());
      act(() => trigger.focus());
      hover();
      leave();
      expect(document.querySelector(cardSelector)).not.toBeNull();
      expect(document.activeElement).toBe(trigger);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】段落・表のセル・インラインコードをまたいで参照をまとめないこと、
  // コード内の [^..] はそのまま文字列として残ること、定義の無い参照 [^unknown] は生テキストのままになることを確認する。
  it('does not merge across paragraphs, cells, or inline code', () => {
    render(
      <Markdown
        content={`First[^source-a].\n\nSecond[^source-b]\n\n| A | B |\n|---|---|\n| Cell[^source-a] | Cell[^source-b] |\n\nCode \`[^source-a][^source-b]\` and [^unknown].${definitions}`}
      />,
    );
    expect(container.querySelectorAll(triggerSelector)).toHaveLength(4);
    expect(container.querySelector('code')?.textContent).toBe(
      '[^source-a][^source-b]',
    );
    expect(container.textContent).toContain('[^unknown]');
  });

  // 【補足】ストリーミング中で定義がまだ届いていない参照は生テキストのまま残し、
  // 定義が届いた再描画でトリガーに変わることを確認する。
  it('retains incomplete references and resolves them when definitions arrive', () => {
    render(<Markdown content="Sources[^source-a][^source-b]" isStreaming />);
    expect(container.textContent).toContain('[^source-a][^source-b]');
    expect(container.querySelector(triggerSelector)).toBeNull();
    render(
      <Markdown content={`Sources[^source-a][^source-b]${definitions}`} />,
    );
    expect(container.querySelector(triggerSelector)?.textContent).toBe('2');
  });

  // 【補足】ストリーミングで参照が増えても選択中の出典（2 番目）を保持し、
  // その出典が消えたら先頭にフォールバックすることを確認する。
  it('keeps the selected source as streamed content grows and falls back when removed', () => {
    render(
      <Markdown content={`Sources[^source-a][^source-b]${definitions}`} />,
    );
    click(container.querySelector(triggerSelector));
    click(card().querySelector('[aria-label="Next reference"]'));
    render(
      <Markdown
        content={`Sources[^source-a][^source-b][^source-plain]${definitions}`}
      />,
    );
    expect(card().textContent).toContain('Ticket website');
    expect(card().textContent).toContain('2 / 3');
    render(
      <Markdown content={`Sources[^source-a][^source-plain]${definitions}`} />,
    );
    expect(card().textContent).toContain('Tourism office');
    expect(card().textContent).toContain('1 / 2');
  });

  // 【補足】document モード（静的な書き出し）で同じ脚注を複数回参照し、同じ文書を 2 つ並べても、
  // id が重複せず、各「戻る」リンク（backref）が自分の文書内の参照元に移動できることを確認する。
  it('gives repeated references and separate documents valid isolated return targets', () => {
    const text = `Note[^note] [^note]. Again[^note].\n\n[^note]: A normal footnote.`;
    render(
      <TranscriptRenderModeProvider value="document">
        <Markdown content={text} />
        <Markdown content={text} />
      </TranscriptRenderModeProvider>,
    );
    const ids = [...container.querySelectorAll('[id]')].map((node) => node.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(container.querySelectorAll('[data-footnote-backref]')).toHaveLength(
      6,
    );
    const docs = [...container.children];
    for (const doc of docs) {
      for (const link of doc.querySelectorAll<HTMLAnchorElement>(
        '[data-footnote-backref]',
      )) {
        const target = document.getElementById(
          link.getAttribute('href')!.slice(1),
        );
        expect(target?.matches('[data-footnote-ref]')).toBe(true);
        expect(doc.contains(target)).toBe(true);
        click(link);
        expect(document.activeElement).toBe(target);
      }
    }
  });

  // 【補足】静的エクスポートではカードを使わず、通常の脚注リンク（参照 ⇔ 定義の相互移動）として描画することを確認する。
  it('keeps standard navigable references in static exports', () => {
    render(
      <TranscriptRenderModeProvider value="document">
        <Markdown content={`Sources[^source-a][^source-b]${definitions}`} />
      </TranscriptRenderModeProvider>,
    );
    expect(container.querySelector(triggerSelector)).toBeNull();
    const reference = container.querySelector<HTMLAnchorElement>('sup a')!;
    expect(reference.id).not.toBe('');
    expect(reference.getAttribute('target')).toBeNull();
    click(reference);
    expect(document.activeElement?.id).toBe(
      reference.getAttribute('href')?.slice(1),
    );
    click(container.querySelector('[data-footnote-backref]'));
    expect(document.activeElement).toBe(reference);
  });

  // 【補足】ホストが sup 要素の描画を独自コンポーネントで上書きしている場合は、カード化せず
  // ホストの描画と元の参照要素をそのまま使うことを確認する。
  it('preserves custom superscript overrides and original reference children', () => {
    render(
      <WebShellCustomizationProvider
        value={{
          markdown: {
            components: {
              sup: ({ children }) => <sup data-custom-sup="">{children}</sup>,
            },
          },
        }}
      >
        <Markdown
          source="assistant"
          content={`Sources[^source-a][^source-b]${definitions}`}
        />
      </WebShellCustomizationProvider>,
    );
    expect(container.querySelector(triggerSelector)).toBeNull();
    expect(container.querySelectorAll('[data-custom-sup]')).toHaveLength(2);
    expect(container.querySelectorAll('[data-footnote-ref]')).toHaveLength(2);
  });

  // 【補足】javascript: や data: の危険な URL をカードのリンク・画像から除外し、
  // 読み込みに失敗した画像（error イベント）は非表示にすることを確認する（XSS 対策と表示崩れ防止）。
  it('filters unsafe URLs before previews and hides failed thumbnails', () => {
    render(
      <Markdown
        content={
          'Source[^source-a].\n\n[^source-a]: [Unsafe](javascript:alert%281%29) ![Bad](data:image/svg+xml;base64,PHN2Zz4=) [Safe](https://safe.example) ![Good](https://safe.example/image.png)'
        }
      />,
    );
    click(container.querySelector(triggerSelector));
    expect(card().querySelector('a')?.getAttribute('href')).toBe(
      'https://safe.example',
    );
    expect(card().querySelectorAll('img')).toHaveLength(1);
    act(() => card().querySelector('img')!.dispatchEvent(new Event('error')));
    expect(card().querySelector('img')).toBeNull();
    expect(card().querySelector('[aria-label="Next reference"]')).toBeNull();
  });

  // 【補足】拡張テーブル（tableMode="advanced" → EnhancedMarkdownTable）のセル内の脚注トリガーをコピーしたとき、
  // 件数表示ではなく元の参照番号の文字列がコピーされることを確認する。
  it('preserves original reference text in advanced table copy', async () => {
    const writeText = vi
      .spyOn(navigator.clipboard, 'writeText')
      .mockResolvedValue();
    render(
      <Markdown
        tableMode="advanced"
        content={`| Conclusion |\n| --- |\n| Result[^source-a] [^source-b][^source-a] |${definitions}`}
      />,
    );
    expect(container.querySelector(`td ${triggerSelector}`)?.textContent).toBe(
      '2',
    );
    const copy = [...container.querySelectorAll('button')].find(
      (button) => button.getAttribute('aria-label') === 'Copy',
    );
    act(() => {
      copy!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    });
    click(copy!);
    const copyTextItem = [
      ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ].find((item) => item.textContent === 'Copy text');
    click(copyTextItem ?? null);
    await act(async () => {});
    expect(writeText).toHaveBeenCalledWith(
      expect.stringContaining('Result1 21'),
    );
  });

  // 【補足】UI 言語が中国語のとき、トリガーの aria-label やカードのラベルが中国語になることを確認する。
  it('uses Chinese labels when the shell language is Chinese', () => {
    render(
      <I18nProvider language="zh-CN">
        <AssistantMessage
          showFooterActions
          content={`Sources[^source-a][^source-plain]${definitions}`}
        />
      </I18nProvider>,
    );
    expect(
      container.querySelector(triggerSelector)?.getAttribute('aria-label'),
    ).toBe('查看 2 条引用');
    expect(
      container.querySelector('[data-web-shell-turn-sources-trigger]'),
    ).toBeNull();
    click(container.querySelector(triggerSelector));
    click(card().querySelector('[aria-label="下一条引用"]'));
    expect(card().textContent).toContain('脚注 2');
  });

  // 【補足】数字・英字名・中国語の ID をまとめて扱え、リンクや太字タイトルが無い定義
  // （複数段落含む）もカードにできることを確認する。定義の無い [^missing] は生テキストのまま。
  it('aggregates numeric, named and Chinese IDs without requiring links or bold titles', () => {
    render(
      <AssistantMessage
        showFooterActions
        content={`Numeric[^1]. Named[^order]. Chinese[^说明]. Missing[^missing].

[^1]: Numeric explanation.
[^order]: Named explanation.
[^说明]: First paragraph.

    Second paragraph without a link.`}
      />,
    );
    const triggers = container.querySelectorAll(triggerSelector);
    expect(triggers).toHaveLength(3);
    expect(container.querySelector('[data-footnotes]')).toBeNull();
    expect(container.textContent).toContain('[^missing]');
    expect(
      container.querySelector('[data-web-shell-turn-sources-trigger]'),
    ).toBeNull();
    click(triggers[2]);
    expect(card().textContent).toContain('Footnote 3');
    expect(card().textContent).toContain(
      'First paragraph. Second paragraph without a link.',
    );
    expect(card().querySelector('a')).toBeNull();
  });

  // 【補足】同じ脚注の参照のうち 1 つがリンク内にあってカード化できない場合でも、
  // その参照が移動できるよう脚注定義を残すことを確認する。
  it('keeps a source definition when one occurrence cannot become a card', () => {
    render(
      <WebShellCustomizationProvider
        value={{
          markdown: {
            components: {
              a: ({ children }) => <span data-host-link="">{children}</span>,
            },
          },
        }}
      >
        <Markdown
          source="assistant"
          content={`Converted[^source-a]. [Linked reference[^source-a]](https://outer.example).${definitions}`}
        />
      </WebShellCustomizationProvider>,
    );

    expect(container.querySelectorAll(triggerSelector)).toHaveLength(1);
    const linkedReference = container.querySelector<HTMLAnchorElement>(
      '[data-host-link] [data-footnote-ref]',
    );
    expect(linkedReference).not.toBeNull();
    const target = document.getElementById(
      linkedReference!.getAttribute('href')!.slice(1),
    );
    expect(target?.textContent).toContain('Concert details.');
    expect(
      container.querySelector('[data-web-shell-turn-sources-trigger]'),
    ).toBeNull();
  });

  // 【補足】脚注定義の中にさらに脚注参照がある（入れ子）場合はカード化せず、
  // 通常の脚注として両方の定義と前方への移動経路を保持することを確認する。
  it('retains nested definitions and their forward navigation paths', () => {
    render(
      <Markdown
        source="assistant"
        content={'Body[^1].\n\n[^1]: See also[^2].\n[^2]: Inner note.'}
      />,
    );
    expect(container.querySelectorAll(triggerSelector)).toHaveLength(0);
    expect(container.querySelectorAll('[data-footnotes] li')).toHaveLength(2);
    const refs = container.querySelectorAll<HTMLAnchorElement>(
      '[data-footnote-ref]',
    );
    expect(refs).toHaveLength(2);
    for (const ref of refs) {
      const target = document.getElementById(ref.hash.slice(1));
      expect(target).not.toBeNull();
      click(ref);
      expect(document.activeElement).toBe(target);
    }
  });

  // 【補足】ホストが a 要素を独自コンポーネントで描画する場合、カード内の出典リンクは
  // ホストのコンポーネントを通し、locator（引用位置を表す URL）を書き換えずに渡すことを確認する。
  // 脚注の参照/戻るリンク自体はホストの a を通さない。
  it('routes source links through the host component with the locator intact', () => {
    const locator =
      'https://citation.invalid/dataworks-knowledge#v=1&kind=content&kbInstanceId=instance-1&sourceFileId=file-2&citationId=citation-3&relativePath=docs%2Forder.md&anchor=definition%20one';
    render(
      <WebShellCustomizationProvider
        value={{
          markdown: {
            components: {
              a: ({ href, children }) =>
                href === 'https://outer.example' ? (
                  <span>{children}</span>
                ) : (
                  <a data-host-link="" href={href}>
                    {children}
                  </a>
                ),
              section: ({ children }) => (
                <section data-host-section="">{children}</section>
              ),
            },
          },
        }}
      >
        <Markdown
          source="assistant"
          content={`Source[^source-locator]. [Note[^note]](https://outer.example).\n\n[^source-locator]: [Knowledge result](<${locator}>) Result excerpt.\n[^note]: A normal footnote.`}
        />
      </WebShellCustomizationProvider>,
    );

    click(container.querySelector(triggerSelector));
    expect(card().querySelector('[data-host-link]')?.getAttribute('href')).toBe(
      locator,
    );
    expect(
      container.querySelectorAll(
        '[data-footnote-ref][data-host-link], [data-footnote-backref][data-host-link]',
      ),
    ).toHaveLength(0);
    expect(container.querySelectorAll('[data-footnote-ref]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-footnote-backref]')).toHaveLength(
      1,
    );
    expect(container.querySelector('[data-host-section]')).not.toBeNull();
  });

  // 【補足】ホストのリンク解決が無い場合、citation.invalid のような引用ロケーターはリンクにせず、
  // タイトルとテキストだけを表示することを確認する（存在しない URL への遷移を防ぐ）。
  it('does not navigate citation locators without a host link resolver', () => {
    const locator =
      'https://citation.invalid/dataworks-knowledge#v=1&sourceFileId=file-2';
    render(
      <Markdown
        content={`Source[^source-locator].\n\n[^source-locator]: [Knowledge result](<${locator}> "DataWorks Knowledge") Result excerpt.`}
      />,
    );

    click(container.querySelector(triggerSelector));
    expect(card().textContent).toContain('DataWorks Knowledge');
    expect(card().textContent).toContain('Knowledge result');
    expect(card().querySelector('a')).toBeNull();
  });
});

// 【補足】後半テスト用の脚注定義。a と c は同じ URL を指し、b はリンク無し。
// 本文は [^a] [^b][^a] の 1 グループと [^c] の 1 グループになる。
const resourceDefinitions = [
  '[^a]: [Order](https://example.com/shared "Knowledge") — Definition.\n\n    A second paragraph. ![Preview](https://example.com/preview.png)',
  '[^b]: Plain explanation without a link.',
  '[^c]: [Specification](https://example.com/shared) — Details.',
];
const resourceReport = `First[^a] [^b][^a].\n\nSecond[^c].${'\n\n'}${resourceDefinitions.join('\n')}`;

// 【補足】トリガー内アイコン要素の CSS mask-image（アイコン画像）を取得する。
function iconMask(selector: string) {
  return container
    .querySelector(selector)
    ?.querySelector<HTMLElement>('[aria-hidden="true"]')?.style.maskImage;
}

// 【補足】ホストが getInlineFootnoteIcon（WebShellFootnoteIconResolver）で脚注グループごとの
// アイコンを選ぶカスタマイズ API のテスト群。
describe('Host inline footnote icon selection', () => {
  // 【補足】transformMarkdown 適用後の本文に基づき、グループ単位（a,b と c）で脚注データが渡されること、
  // 各データに元の定義 Markdown・番号・タイトル・要約・URL・画像が含まれ、React ノード（linkNode）は含まれないこと、
  // 返したアイコンがトリガーに使われ、ページ送りしてもグループのアイコンは変わらないことを確認する。
  it('receives complete independent groups and transformed definitions without rendering nodes', () => {
    const inline = vi.fn<WebShellFootnoteIconResolver>((notes) =>
      notes.length === 2 ? '/icons/pair.svg' : '/icons/single.svg',
    );
    render(
      <WebShellCustomizationProvider
        value={{
          markdown: {
            transformMarkdown: () => resourceReport,
            getInlineFootnoteIcon: inline,
          },
        }}
      >
        <AssistantMessage content="Before transformation" showFooterActions />
      </WebShellCustomizationProvider>,
    );
    const groups = inline.mock.calls.map(([notes]) => notes);
    expect(groups.map((notes) => notes.map((note) => note.id))).toContainEqual([
      'a',
      'b',
    ]);
    expect(groups.map((notes) => notes.map((note) => note.id))).toContainEqual([
      'c',
    ]);
    const all = [
      ...groups.find((notes) => notes.length === 2)!,
      ...groups.find((notes) => notes.length === 1)!,
    ];
    expect(all.map((note) => note.definitionMarkdown)).toEqual(
      resourceDefinitions,
    );
    expect(all.map((note) => note.number)).toEqual([1, 2, 3]);
    expect(all[0]).toMatchObject({
      id: 'a',
      title: 'Order',
      source: 'Knowledge',
      summary: '— Definition. A second paragraph.',
      href: 'https://example.com/shared',
      image: 'https://example.com/preview.png',
    });
    expect(all[1]).toMatchObject({
      title: undefined,
      href: undefined,
      summary: 'Plain explanation without a link.',
    });
    expect(all[2].href).toBe(all[0].href);
    expect(all.every((note) => !('linkNode' in note))).toBe(true);
    expect(
      container.querySelector('[data-web-shell-turn-sources-trigger]'),
    ).toBeNull();
    const triggers = container.querySelectorAll(triggerSelector);
    expect(iconMask(triggerSelector)).toContain('/icons/pair.svg');
    expect(
      (triggers[1].firstElementChild as HTMLElement).style.maskImage,
    ).toContain('/icons/single.svg');
    click(triggers[0]);
    click(card().querySelector('[aria-label="Next reference"]'));
    expect(card().textContent).toContain('Plain explanation without a link.');
    expect(iconMask(triggerSelector)).toContain('/icons/pair.svg');
    expect(
      inline.mock.calls.every(
        ([notes]) => notes.map((note) => note.id).join(',') !== 'b',
      ),
    ).toBe(true);
  });

  // 【補足】リゾルバーが空・空白・危険な URL・プロトコル相対 URL を返したら、
  // 既定のアイコンにフォールバックすることを確認する。
  it.each([
    undefined,
    null,
    '',
    ' ',
    'javascript:alert(1)',
    'data:image/svg+xml;base64,PHN2Zz4=',
    '//external.example/icon.svg',
  ])('falls back for an empty or unsafe inline icon %s', (result) => {
    render(<AssistantMessage content={resourceReport} />);
    const fallback = iconMask(triggerSelector);
    render(
      <WebShellCustomizationProvider
        value={{ markdown: { getInlineFootnoteIcon: () => result } }}
      >
        <AssistantMessage content={resourceReport} />
      </WebShellCustomizationProvider>,
    );
    expect(iconMask(triggerSelector)).toBe(fallback);
    click(container.querySelector(triggerSelector));
    expect(card().textContent).toContain('Order');
  });

  // 【補足】リゾルバーが例外を投げても、メッセージ全体の描画は壊れずカードが使えることを確認する。
  it('isolates icon exceptions from the report', () => {
    render(
      <WebShellCustomizationProvider
        value={{
          markdown: {
            getInlineFootnoteIcon: () => {
              throw new Error('Icon failed');
            },
          },
        }}
      >
        <AssistantMessage content={resourceReport} />
      </WebShellCustomizationProvider>,
    );
    click(container.querySelector(triggerSelector));
    expect(card().textContent).toContain('Order');
  });

  // 【補足】中国語 ID・CRLF 改行の定義を元のまま渡し、同じ ID を持つ別メッセージの定義と混同しないことを確認する。
  it('preserves Chinese IDs, CRLF definitions and message isolation', () => {
    const inline = vi.fn<WebShellFootnoteIconResolver>();
    const original = '[^说明]: First line.\r\n\r\n    Second line.';
    render(
      <WebShellCustomizationProvider
        value={{ markdown: { getInlineFootnoteIcon: inline } }}
      >
        <AssistantMessage content={`Note[^说明].\r\n\r\n${original}`} />
        <AssistantMessage
          content={'Other[^说明].\n\n[^说明]: Different explanation.'}
        />
      </WebShellCustomizationProvider>,
    );
    expect(
      inline.mock.calls.every(
        ([notes]) => notes.length === 1 && notes[0].id === '说明',
      ),
    ).toBe(true);
    expect(
      inline.mock.calls.map(([notes]) => notes[0].definitionMarkdown),
    ).toContain(original);
    expect(inline.mock.calls.map(([notes]) => notes[0].summary)).toContain(
      'Different explanation.',
    );
  });

  // 【補足】%61 のような ID は "a" とデコードして同一視せず別物として扱い、
  // 大文字小文字だけ違う参照（ORDER/order）は 1 つにまとめることを確認する（Markdown の脚注ラベルは大文字小文字を区別しない）。
  it('keeps percent IDs distinct and case-insensitive references deduplicated', () => {
    const inline = vi.fn<WebShellFootnoteIconResolver>();
    render(
      <WebShellCustomizationProvider
        value={{ markdown: { getInlineFootnoteIcon: inline } }}
      >
        <AssistantMessage
          content={
            'Notes[^a][^%61][^ORDER][^order].\n\n[^a]: Letter.\n[^%61]: Percent.\n[^Order]: Order.'
          }
        />
      </WebShellCustomizationProvider>,
    );
    expect(inline.mock.calls.at(-1)![0].map((note) => note.id)).toEqual([
      'a',
      '%61',
      'Order',
    ]);
  });

  // 【補足】アシスタントの応答が更新（追記）されても、開いているカードと表示中のページが維持されることを確認する。
  it('keeps the current page open across assistant updates', () => {
    const markdown = { getInlineFootnoteIcon: () => '/icons/pair.svg' };
    const tree = (content: string) => (
      <WebShellCustomizationProvider value={{ markdown }}>
        <AssistantMessage content={content} />
      </WebShellCustomizationProvider>
    );
    render(tree(resourceReport));
    click(container.querySelector(triggerSelector));
    click(card().querySelector('[aria-label="Next reference"]'));
    const before = card();
    render(tree(`${resourceReport}\n\nMore text.`));
    expect(card()).toBe(before);
    expect(card().textContent).toContain('2 / 2');
  });

  // 【補足】「Markdown ソースをコピー」は加工前の Markdown をそのままコピーすること、
  // 静的エクスポートでは標準の脚注リストとして出力し、アイコンのリゾルバーは呼ばないことを確認する。
  it('copies original Markdown and keeps static export as standard footnotes', async () => {
    const writeText = vi
      .spyOn(navigator.clipboard, 'writeText')
      .mockResolvedValue();
    render(<AssistantMessage content={resourceReport} showFooterActions />);
    click(container.querySelector('[aria-label="Copy Markdown source"]'));
    await act(async () => {});
    expect(writeText).toHaveBeenCalledWith(resourceReport);
    const resolver = vi.fn<WebShellFootnoteIconResolver>();
    render(
      <WebShellCustomizationProvider
        value={{ markdown: { getInlineFootnoteIcon: resolver } }}
      >
        <TranscriptRenderModeProvider value="document">
          <AssistantMessage content={resourceReport} />
        </TranscriptRenderModeProvider>
      </WebShellCustomizationProvider>,
    );
    expect(container.querySelectorAll('[data-footnotes] li')).toHaveLength(3);
    expect(container.querySelector(triggerSelector)).toBeNull();
    expect(resolver).not.toHaveBeenCalled();
  });
});
