// @vitest-environment jsdom
import { act, StrictMode, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import {
  WebShellCustomizationProvider,
  type WebShellFootnotePreviewInfo,
  type WebShellFootnotePreviewMount,
} from '../../customization';
import { I18nProvider } from '../../i18n';
import { TranscriptRenderModeProvider } from '../../transcriptRenderMode';
import { AssistantMessage } from './AssistantMessage';
import { FootnotePreviewContent } from './FootnotePreviewContent';

// 【補足】このファイルの役割: FootnotePreviewContent.tsx（脚注プレビューカードの本文部分）のうち、
// ホストアプリが mountFootnotePreview（WebShellFootnotePreviewMount）で独自の DOM ビューを差し込む
// カスタマイズ API のライフサイクルを検証するテスト。
// ホストの mount は「要素と表示情報を受け取り { update, dispose } を返す」関数で、null/undefined を返すと
// 「このページは独自描画しない（既定表示を使う）」という辞退の意味になる。
// 主な検証点: 開いたページだけ mount する / ページ送りや内容更新は update で済ませ再 mount しない /
// 閉じる・削除・レンダラー差し替えで dispose をちょうど 1 回呼ぶ / mount・update・dispose の例外や
// 不正な戻り値があっても既定表示にフォールバックする / StrictMode の二重実行でも mount と dispose が釣り合う。

// 【補足】テスト用レポート。[^a][^b] が 1 グループ、[^c] が別グループになる。
// a は引用ロケーター（citation.invalid）付きで title 属性 "Knowledge" を持ち、b はリンク無し。
const report =
  'First[^a][^b].\n\nSecond[^c].\n\n[^a]: [Alpha](https://citation.invalid/record#id=a "Knowledge") First summary.\n[^b]: Plain beta.\n[^c]: [Gamma](https://example.com/gamma) Third summary.';
const trigger = '[data-web-shell-footnote-trigger]';
const cardSelector = '[data-web-shell-footnote-card]';
let container: HTMLDivElement;
let root: Root;

function render(node: ReactNode) {
  if (!container) {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  }
  act(() => root.render(<I18nProvider language="en">{node}</I18nProvider>));
}
function click(element: Element | null) {
  expect(element).not.toBeNull();
  act(() => (element as HTMLElement).click());
}
// 【補足】Escape でカードを閉じ、閉じたことも確認するヘルパー。
function close() {
  act(() =>
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    ),
  );
  expect(document.querySelector(cardSelector)).toBeNull();
}
function preview() {
  return document.querySelector(cardSelector)!;
}
// 【補足】ホスト側の mount 実装を模したテスト用ハーネス。
// - mount: 要素が表示状態（hidden=false）で渡されることを確認し、update で "Host <要約>" の段落と
//   sourceLink（Web Shell が用意する出典リンク要素）を描画する。
// - update/dispose は vi.fn なので、呼ばれた回数や引数を views 経由で検証できる。
// - onUpdate を渡すと update 内で任意の処理（例外を投げる等）を差し込める。
function harness(onUpdate?: (info: WebShellFootnotePreviewInfo) => void) {
  const views: Array<{
    element: HTMLElement;
    update: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
  }> = [];
  const mount = vi.fn<WebShellFootnotePreviewMount>((element, initial) => {
    expect(element.hidden).toBe(false);
    const summary = document.createElement('p');
    summary.dataset['hostSummary'] = '';
    const update = vi.fn((info: WebShellFootnotePreviewInfo) => {
      onUpdate?.(info);
      summary.textContent = `Host ${info.footnote.summary}`;
      element.replaceChildren(info.sourceLink, summary);
    });
    const dispose = vi.fn(() => element.replaceChildren());
    views.push({ element, update, dispose });
    update(initial);
    return { update, dispose };
  });
  return { mount, views };
}
// 【補足】mountFootnotePreview を設定した Customization Provider で AssistantMessage を包んだツリーを作る。
function tree(mount: WebShellFootnotePreviewMount, content = report) {
  return (
    <WebShellCustomizationProvider
      value={{ markdown: { mountFootnotePreview: mount } }}
    >
      <AssistantMessage content={content} showFooterActions />
    </WebShellCustomizationProvider>
  );
}

afterEach(() => {
  if (root) act(() => root.unmount());
  container?.remove();
  container = undefined!;
  vi.restoreAllMocks();
});

// 【補足】基本ライフサイクルの確認:
// 1. 描画しただけでは mount しない（カードを開いたときに初めて mount する遅延マウント）。
// 2. mount に渡る情報は、グループの脚注一覧・現在の脚注・index・title・sourceLabel・元の定義 Markdown を含み、
//    内部用の React ノード（linkNode）は含まない。sourceLink は実 DOM 要素。
// 3. 次ページへ移動しても再 mount せず、同じ要素に対して update が index:1 で呼ばれ、sourceLink は同じ要素を再利用する。
// 4. 閉じると dispose が 1 回呼ばれ、別グループのトリガーでは新たに mount される。
it('mounts only an open page, supplies isolated data and updates without replacing the host view', () => {
  const { mount, views } = harness();
  render(tree(mount));
  expect(mount).not.toHaveBeenCalled();
  const triggers = container.querySelectorAll(trigger);
  click(triggers[0]);
  const first = mount.mock.calls[0][1];
  expect(first.footnotes.map((note) => note.id)).toEqual(['a', 'b']);
  expect(first.footnote).toBe(first.footnotes[0]);
  expect(first).toMatchObject({
    index: 0,
    title: 'Alpha',
    sourceLabel: 'Knowledge',
  });
  expect(first.footnote.definitionMarkdown).toContain('[^a]: [Alpha]');
  expect(Object.keys(first.footnote)).not.toContain('linkNode');
  expect(first.sourceLink).toBeInstanceOf(HTMLElement);
  const element = views[0].element;
  click(preview().querySelector('[aria-label="Next reference"]'));
  expect(mount).toHaveBeenCalledTimes(1);
  expect(views[0].element).toBe(element);
  expect(views[0].update.mock.calls.at(-1)?.[0]).toMatchObject({
    index: 1,
    title: 'Footnote 2',
  });
  expect(views[0].update.mock.calls.at(-1)?.[0].sourceLink).toBe(
    first.sourceLink,
  );
  expect(preview().textContent).toContain('Host Plain beta.');
  expect(preview().textContent).toContain('2 / 2');
  expect(preview().querySelector('a')).toBeNull();
  close();
  expect(views[0].dispose).toHaveBeenCalledTimes(1);
  click(triggers[1]);
  expect(mount.mock.calls.at(-1)![1].footnotes.map((note) => note.id)).toEqual([
    'c',
  ]);
  close();
});

// 【補足】ホストが components.a でリンクの描画を差し替えている場合、DOM スロット内の出典リンクでも
// その差し替え（クリック時のホスト処理）が有効なままであることを確認する。
it('preserves components.a interception inside the DOM content slot', () => {
  const { mount } = harness();
  const open = vi.fn();
  render(
    <WebShellCustomizationProvider
      value={{
        markdown: {
          mountFootnotePreview: mount,
          components: {
            a: ({ href, children }) => (
              <button data-host-open="" onClick={() => open(href)}>
                {children}
              </button>
            ),
          },
        },
      }}
    >
      <AssistantMessage content={report} />
    </WebShellCustomizationProvider>,
  );
  click(container.querySelector(trigger));
  click(preview().querySelector('[data-host-open]'));
  expect(open).toHaveBeenCalledWith('https://citation.invalid/record#id=a');
  expect(preview().textContent).toContain('1 / 2');
});

// 【補足】ストリーミング等でレポート内容が変わったり参照が増えても、同じカード・同じホストビューのまま
// update で反映し（mount は 1 回のまま、dispose されない）、メッセージ自体が消えたら dispose することを確認する。
it('updates a mounted view when report content grows and disposes on message removal', () => {
  const { mount, views } = harness();
  render(tree(mount));
  click(container.querySelector(trigger));
  click(preview().querySelector('[aria-label="Next reference"]'));
  const before = preview();
  render(tree(mount, report.replace('Plain beta.', 'Updated beta.')));
  expect(preview()).toBe(before);
  expect(preview().textContent).toContain('Host Updated beta.');
  expect(preview().textContent).toContain('2 / 2');
  expect(mount).toHaveBeenCalledTimes(1);
  expect(views[0].dispose).not.toHaveBeenCalled();
  render(tree(mount, report.replace('First[^a][^b].', 'First[^a][^b][^c].')));
  expect(preview()).toBe(before);
  expect(preview().textContent).toContain('2 / 3');
  expect(
    views[0].update.mock.calls
      .at(-1)?.[0]
      .footnotes.map((note: { id: string }) => note.id),
  ).toEqual(['a', 'b', 'c']);
  expect(mount).toHaveBeenCalledTimes(1);
  render(null);
  expect(views[0].dispose).toHaveBeenCalledTimes(1);
});

// 【補足】ホストが特定ページ（a）だけ null/undefined を返して辞退した場合、そのページは既定表示になり、
// 独自描画した別ページ（b）から戻ったときもホストのビューを dispose して既定表示に戻す
// （独自コンテンツ用の要素は hidden になる）ことを確認する。辞退したページも移動のたびに mount を再試行する。
it.each([null, undefined])(
  'restores a declined page with %s after visiting a custom page',
  (value) => {
    const { mount: custom, views } = harness();
    const mount = vi.fn<WebShellFootnotePreviewMount>((element, info) =>
      info.footnote.id === 'a' ? value : custom(element, info),
    );
    render(tree(mount));
    click(container.querySelector(trigger));
    expect(
      preview().querySelector('[data-web-shell-footnote-summary]')?.textContent,
    ).toBe('First summary.');
    click(preview().querySelector('[aria-label="Next reference"]'));
    expect(preview().textContent).toContain('Host Plain beta.');
    click(preview().querySelector('[aria-label="Previous reference"]'));
    expect(
      preview().querySelector('[data-web-shell-footnote-summary]')?.textContent,
    ).toBe('First summary.');
    expect(preview().querySelector('[data-host-summary]')).toBeNull();
    expect(
      preview().querySelector('[data-web-shell-footnote-custom-content]'),
    ).toHaveProperty('hidden', true);
    expect(mount.mock.calls.map(([, info]) => info.footnote.id)).toEqual([
      'a',
      'b',
      'a',
    ]);
    expect(views[0].update.mock.calls.map(([info]) => info.index)).toEqual([1]);
    expect(views[0].dispose).toHaveBeenCalledTimes(1);
    click(preview().querySelector('[aria-label="Next reference"]'));
    expect(preview().textContent).toContain('Host Plain beta.');
    close();
    expect(views.every((view) => view.dispose.mock.calls.length === 1)).toBe(
      true,
    );
  },
);

// 【補足】辞退した脚注を index ではなく ID で記憶するので、参照の並び順が変わっても正しく扱えること、
// また辞退していた脚注で mount が成功したら辞退の記録を消し、以後は update だけで済むことを確認する。
it('tracks declined footnotes by ID across reordering and forgets a successful retry', () => {
  const { mount: custom, views } = harness();
  let decline = true;
  const mount = vi.fn<WebShellFootnotePreviewMount>((element, info) =>
    decline && info.footnote.id === 'a' ? null : custom(element, info),
  );
  render(tree(mount));
  click(container.querySelector(trigger));
  click(preview().querySelector('[aria-label="Next reference"]'));
  const reordered = report.replace('First[^a][^b].', 'First[^b][^a].');
  render(tree(mount, reordered));
  expect(preview().textContent).toContain('Host Plain beta.');
  expect(preview().textContent).toContain('1 / 2');
  expect(mount).toHaveBeenCalledTimes(2);
  click(preview().querySelector('[aria-label="Next reference"]'));
  expect(preview().querySelector('[data-host-summary]')).toBeNull();
  expect(views[0].dispose).toHaveBeenCalledTimes(1);
  expect(mount.mock.calls.at(-1)?.[1].footnote.id).toBe('a');
  expect(mount.mock.calls.at(-1)?.[1].index).toBe(1);

  click(preview().querySelector('[aria-label="Previous reference"]'));
  decline = false;
  click(preview().querySelector('[aria-label="Next reference"]'));
  expect(preview().textContent).toContain('Host First summary.');
  expect(views[1].dispose).toHaveBeenCalledTimes(1);
  const calls = mount.mock.calls.length;
  click(preview().querySelector('[aria-label="Previous reference"]'));
  click(preview().querySelector('[aria-label="Next reference"]'));
  expect(mount).toHaveBeenCalledTimes(calls);
  expect(views.at(-1)!.dispose).not.toHaveBeenCalled();
  close();
  expect(views.every((view) => view.dispose.mock.calls.length === 1)).toBe(
    true,
  );
});

// 【補足】レンダラー（mount 関数）自体が別のものに差し替わったら、前のレンダラーでの辞退記録を引き継がず、
// 新しいレンダラーで改めて mount を試みることを確認する。古いレンダラーのビューは dispose される。
it('does not carry declined pages into a replacement renderer', () => {
  const first = harness();
  const second = harness();
  const mount: WebShellFootnotePreviewMount = (element, info) =>
    info.footnote.id === 'a' ? null : first.mount(element, info);
  const notes = ['a', 'b'].map((id, index) => ({
    id,
    number: index + 1,
    summary: `Summary ${id}.`,
    definitionMarkdown: `[^${id}]: Summary ${id}.`,
  }));
  const page = (renderer: WebShellFootnotePreviewMount, index: number) => (
    <FootnotePreviewContent notes={notes} index={index} mount={renderer} />
  );
  render(page(mount, 0));
  render(page(mount, 1));
  render(page(second.mount, 1));
  expect(first.views[0].dispose).toHaveBeenCalledTimes(1);
  render(page(second.mount, 0));
  expect(container.textContent).toContain('Host Summary a.');
  expect(second.mount).toHaveBeenCalledTimes(1);
  expect(second.views[0].dispose).not.toHaveBeenCalled();
  render(null);
  expect(second.views[0].dispose).toHaveBeenCalledTimes(1);
});

// 【補足】mount が途中まで DOM を書いてから例外を投げた場合、その中途半端な内容を表示せず既定表示に戻し、
// 別ページでは再びホストの描画を試みて成功することを確認する。console.error はモックして出力を抑えている。
it('falls back after mount failure and recovers on a different page', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const { mount: custom } = harness();
  const mount: WebShellFootnotePreviewMount = (element, info) => {
    if (info.index === 0) {
      element.textContent = 'Partial mount';
      throw new Error('Mount failed');
    }
    return custom(element, info);
  };
  render(tree(mount));
  click(container.querySelector(trigger));
  expect(preview().textContent).not.toContain('Partial mount');
  expect(preview().textContent).toContain('First summary.');
  click(preview().querySelector('[aria-label="Next reference"]'));
  expect(preview().textContent).toContain('Host Plain beta.');
});

// 【補足】update が例外を投げたら、そのビューを 1 回だけ dispose して既定表示に切り替え、
// ページ送り（2 / 2 の表示）は維持し、別ページに移ると再 mount して回復することを確認する。
it('disposes a failing update once, keeps the pager and retries after changing page', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const { mount, views } = harness((info) => {
    if (info.index === 1) throw new Error('Update failed');
  });
  render(tree(mount));
  click(container.querySelector(trigger));
  click(preview().querySelector('[aria-label="Next reference"]'));
  expect(views[0].dispose).toHaveBeenCalledTimes(1);
  expect(preview().querySelector('[data-host-summary]')).toBeNull();
  expect(preview().textContent).toContain('Plain beta.');
  expect(preview().textContent).toContain('2 / 2');
  click(preview().querySelector('[aria-label="Previous reference"]'));
  expect(preview().textContent).toContain('Host First summary.');
  close();
  expect(views.every((view) => view.dispose.mock.calls.length === 1)).toBe(
    true,
  );
});

// 【補足】StrictMode（開発時にエフェクトを 2 回実行する）でも、各 mount に対応する dispose がちょうど 1 回ずつ呼ばれ、
// レンダラー差し替えやアンマウントで後片付けが漏れないことを確認する。
it('cleans up on renderer replacement and balances StrictMode mounts', () => {
  const first = harness();
  const second = harness();
  const notes = [
    {
      id: 'a',
      number: 1,
      summary: 'Description.',
      definitionMarkdown: '[^a]: Description.',
    },
  ];
  const node = (mount: WebShellFootnotePreviewMount) => (
    <StrictMode>
      <FootnotePreviewContent notes={notes} index={0} mount={mount} />
    </StrictMode>
  );
  render(node(first.mount));
  expect(first.mount.mock.calls.length).toBeGreaterThan(0);
  render(node(second.mount));
  expect(
    first.views.every((view) => view.dispose.mock.calls.length === 1),
  ).toBe(true);
  expect(second.mount.mock.calls.length).toBeGreaterThan(0);
  render(null);
  expect(
    second.views.every((view) => view.dispose.mock.calls.length === 1),
  ).toBe(true);
});

// 【補足】dispose が例外を投げても、カードを閉じる処理全体は失敗せずエラーをログに出すだけにとどめることを確認する。
it('contains disposal errors when the popup closes', () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const dispose = vi.fn(() => {
    throw new Error('Dispose failed');
  });
  const mount: WebShellFootnotePreviewMount = (element, info) => {
    element.append(info.sourceLink);
    return { update() {}, dispose };
  };
  render(tree(mount));
  click(container.querySelector(trigger));
  close();
  expect(dispose).toHaveBeenCalledTimes(1);
  expect(log).toHaveBeenCalled();
  expect(
    container.querySelector('[data-web-shell-turn-sources-trigger]'),
  ).toBeNull();
});

// 【補足】静的エクスポート（document モード）や、ホストが sup の描画を上書きしている場合は
// カード自体を使わないので、mount も呼ばれないことを確認する。
it('does not mount for static export or custom superscript rendering', () => {
  const { mount } = harness();
  render(
    <TranscriptRenderModeProvider value="document">
      {tree(mount)}
    </TranscriptRenderModeProvider>,
  );
  expect(container.querySelectorAll('[data-footnotes] li')).toHaveLength(3);
  expect(mount).not.toHaveBeenCalled();
  render(
    <WebShellCustomizationProvider
      value={{
        markdown: {
          mountFootnotePreview: mount,
          components: { sup: ({ children }) => <sup>{children}</sup> },
        },
      }}
    >
      <AssistantMessage content={report} />
    </WebShellCustomizationProvider>,
  );
  expect(container.querySelector(trigger)).toBeNull();
  expect(mount).not.toHaveBeenCalled();
});

// 【補足】update を持たない不正な戻り値（型を偽って渡した JavaScript 実装を想定）は受け付けず、
// 返された dispose で後片付けしたうえで既定表示を出すことを確認する。
it('rejects an invalid JavaScript mount handle while cleaning up and showing the default page', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const dispose = vi.fn();
  const mount = ((element: HTMLElement) => {
    element.textContent = 'Incomplete host view';
    return { dispose };
  }) as unknown as WebShellFootnotePreviewMount;
  render(tree(mount));
  click(container.querySelector(trigger));
  expect(preview().textContent).toContain('First summary.');
  expect(preview().textContent).not.toContain('Incomplete host view');
  expect(dispose).toHaveBeenCalled();
});

// 【補足】同じ脚注 ID（[^a]）を持つ別々のメッセージでも、sourceLink の DOM 要素や脚注データが混ざらないことを確認する。
it('keeps DOM and footnote data separate for messages sharing an ID', () => {
  const { mount } = harness();
  render(
    <WebShellCustomizationProvider
      value={{ markdown: { mountFootnotePreview: mount } }}
    >
      <AssistantMessage content={'One[^a].\n\n[^a]: First message.'} />
      <AssistantMessage content={'Two[^a].\n\n[^a]: Second message.'} />
    </WebShellCustomizationProvider>,
  );
  const triggers = container.querySelectorAll(trigger);
  click(triggers[0]);
  const first = mount.mock.calls.at(-1)![1];
  close();
  click(triggers[1]);
  const second = mount.mock.calls.at(-1)![1];
  expect(second.sourceLink).not.toBe(first.sourceLink);
  expect(first.footnote.summary).toBe('First message.');
  expect(second.footnote.summary).toBe('Second message.');
  expect(preview().textContent).not.toContain('First message.');
});

// 【補足】辞退したレンダラー → 別レンダラーで成功 → 元のレンダラーに戻した場合、
// 元のレンダラーの辞退記録を持ち越さず再試行することを確認する。
it('retries a previously declined renderer after another renderer succeeds', () => {
  const first = harness();
  const second = harness();
  let decline = true;
  const mount: WebShellFootnotePreviewMount = (element, info) =>
    decline ? null : first.mount(element, info);
  const notes = [
    {
      id: 'a',
      number: 1,
      summary: 'Renderer cycle.',
      definitionMarkdown: '[^a]: Renderer cycle.',
    },
  ];
  const node = (renderer: WebShellFootnotePreviewMount) => (
    <FootnotePreviewContent notes={notes} index={0} mount={renderer} />
  );
  render(node(mount));
  render(node(second.mount));
  decline = false;
  render(node(mount));
  expect(container.textContent).toContain('Host Renderer cycle.');
  expect(second.views[0].dispose).toHaveBeenCalledTimes(1);
});

// 【補足】StrictMode でホストが辞退する場合でも、毎回の mount で要素が hidden でない（＝ホストがサイズ計測できる）
// 状態で渡され、最終的に既定表示が出ることを確認する。
it('keeps every StrictMode mount measurable even when the host declines', () => {
  const hidden: boolean[] = [];
  const mount: WebShellFootnotePreviewMount = (element) => {
    hidden.push(element.hidden);
    return null;
  };
  const notes = [
    {
      id: 'a',
      number: 1,
      summary: 'Declined.',
      definitionMarkdown: '[^a]: Declined.',
    },
  ];
  render(
    <StrictMode>
      <FootnotePreviewContent notes={notes} index={0} mount={mount} />
    </StrictMode>,
  );
  expect(hidden.length).toBeGreaterThan(0);
  expect(hidden.every((value) => !value)).toBe(true);
  expect(container.textContent).toContain('Declined.');
});
