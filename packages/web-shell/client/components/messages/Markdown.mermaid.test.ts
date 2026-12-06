/**
 * @vitest-environment jsdom
 */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TranscriptRenderModeProvider } from '../../transcriptRenderMode';
import { getSelectedReplyContent } from '../../utils/selectionClipboard';

// 【補足】このファイルの役割: Markdown.tsx の Mermaid 図（```mermaid フェンスを SVG の図に描画する機能）の
// テスト。主に次の 3 点を検証する。
// - 描画モード（TranscriptRenderModeProvider の interactive / readonly / document）ごとの差:
//   document（エクスポート用）は図を描かずソース表示、readonly（信頼できない内容向け）は
//   サイズ上限（maxTextSize/maxEdges）と 10 秒タイムアウトを適用、interactive は制限なし。
// - ズーム/パン（ドラッグでスクロール）UI の状態とキャンバス寸法の計算。
// - テキスト選択コピー時に ```mermaid の言語情報が保たれること（../../utils/selectionClipboard）。
// 【補足】mermaid ライブラリ本体は vi.mock で差し替え、render() は固定の SVG を返す Promise にしている。
// 本物の mermaid は jsdom では動かず、重く、描画結果も不安定なため。
// Markdown はモック登録後に読み込ませるため、トップレベル await の動的 import を使っている。

const mermaidMock = vi.hoisted(() => ({
  initialize: vi.fn(),
  render: vi.fn(() =>
    Promise.resolve({ svg: '<svg width="300" height="150">diagram</svg>' }),
  ),
}));

vi.mock('mermaid', () => ({ default: mermaidMock }));

const { Markdown } = await import('./Markdown');

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

// 【補足】1 つの Mermaid 図を指定モードでマウントするヘルパー。戻り値の render(mode) で
// 同じルートを別モードで再描画でき、モード切り替え時の挙動（再 initialize など）を試せる。
function mountMermaid(renderMode: 'interactive' | 'readonly' | 'document') {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  const render = (mode: 'interactive' | 'readonly' | 'document') =>
    act(() => {
      root.render(
        createElement(
          TranscriptRenderModeProvider,
          { value: mode },
          createElement(Markdown, {
            content: '```mermaid\ngraph TD\nA --> B\n```',
          }),
        ),
      );
    });
  render(renderMode);
  return { container, render };
}

// 【補足】readonly モードで count 個の図を同時にマウントする。描画キューに多数が並んだ状況を作るため。
function mountManyMermaids(count: number): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  act(() => {
    root.render(
      createElement(
        TranscriptRenderModeProvider,
        { value: 'readonly' },
        ...Array.from({ length: count }, (_, index) =>
          createElement(Markdown, {
            key: index,
            content: `\`\`\`mermaid\ngraph TD\nA${index} --> B${index}\n\`\`\``,
          }),
        ),
      ),
    );
  });
  return container;
}

// 【補足】Markdown.tsx は 150ms のデバウンス後に mermaid を動的 import して描画を始める。
// 偽タイマーを 200ms 進めて、その待ちを越えさせるヘルパー。
async function startMermaidRender(): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(200);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  mermaidMock.initialize.mockClear();
  mermaidMock.render.mockReset();
  mermaidMock.render.mockResolvedValue({
    svg: '<svg width="300" height="150">diagram</svg>',
  });
});

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  vi.useRealTimers();
});

describe('Markdown Mermaid render modes', () => {
  it('renders a mermaid fence as its own source in document mode', async () => {
    const view = mountMermaid('document');
    await startMermaidRender();

    // Document mode is an exported file: it degrades the fence to a plain <pre>
    // so the export bundle can drop mermaid entirely (#11091).
    // document モードはエクスポートされたファイル用なので、フェンスを単なる <pre> に縮退させる。
    // これによりエクスポート用バンドルから mermaid を丸ごと外せる（#11091）。
    expect(mermaidMock.initialize).not.toHaveBeenCalled();
    expect(mermaidMock.render).not.toHaveBeenCalled();
    expect(view.container.querySelector('pre code')?.textContent).toContain(
      'graph TD',
    );
    expect(view.container.querySelector('svg')).toBeNull();
    // Deliberately no interactive arm here: leaving a render in flight would
    // hold the module-level `mermaidRenderQueue` pending past this test and
    // stall every later one. The cases below cover interactive rendering.
    // ここで interactive の検証をわざと行わないのは、描画を処理中のまま残すとモジュールレベルの
    // `mermaidRenderQueue` がこのテストの後まで保留状態になり、後続テストがすべて止まるため。
    // interactive の描画は以下のケースで扱う。
  });

  // 【補足】mermaid.initialize() の設定が「直前の設定と異なるときだけ」呼び直されることと、
  // readonly のときだけ maxTextSize: 50_000 / maxEdges: 500 が入ることを検証する。
  // 1 件目（interactive）の描画を保留にしておき、その間に readonly へ切り替えても、
  // キューで直列化されているため 1 件目が終わるまで 2 回目の initialize は起きない点も確認している。
  it('applies resource limits outside interactive mode', async () => {
    let resolveFirstRender: ((value: { svg: string }) => void) | undefined;
    mermaidMock.render.mockImplementationOnce(
      () =>
        new Promise<{ svg: string }>((resolve) => {
          resolveFirstRender = resolve;
        }),
    );
    const view = mountMermaid('interactive');
    await startMermaidRender();

    expect(mermaidMock.initialize).toHaveBeenCalledTimes(1);
    expect(mermaidMock.initialize.mock.calls[0]?.[0]).not.toHaveProperty(
      'maxTextSize',
    );
    expect(mermaidMock.initialize.mock.calls[0]?.[0]).not.toHaveProperty(
      'maxEdges',
    );

    view.render('readonly');
    await startMermaidRender();
    expect(mermaidMock.initialize).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFirstRender?.({ svg: '<svg>interactive</svg>' });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mermaidMock.initialize).toHaveBeenCalledTimes(2);
    expect(mermaidMock.initialize.mock.calls[1]?.[0]).toMatchObject({
      maxTextSize: 50_000,
      maxEdges: 500,
    });

    view.render('interactive');
    await startMermaidRender();
    expect(mermaidMock.initialize).toHaveBeenCalledTimes(3);
    expect(mermaidMock.initialize.mock.calls[2]?.[0]).not.toHaveProperty(
      'maxTextSize',
    );
    expect(mermaidMock.initialize.mock.calls[2]?.[0]).not.toHaveProperty(
      'maxEdges',
    );
  });

  // 【補足】readonly では永遠に終わらない描画が 10 秒でタイムアウトし、ソース表示（pre code）に
  // フォールバックする。interactive ではタイムアウトしないので 10 秒経っても pre code は出ない。
  // 最後に保留中の描画を解決しているのは、キューを詰まらせたまま次のテストに進まないため。
  it('times out outside interactive mode', async () => {
    let resolveInteractiveRender:
      | ((value: { svg: string }) => void)
      | undefined;
    mermaidMock.render
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockImplementationOnce(
        () =>
          new Promise<{ svg: string }>((resolve) => {
            resolveInteractiveRender = resolve;
          }),
      );
    const view = mountMermaid('readonly');
    await startMermaidRender();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(view.container.querySelector('pre code')?.textContent).toContain(
      'graph TD',
    );

    view.render('interactive');
    await startMermaidRender();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(view.container.querySelector('pre code')).toBeNull();

    await act(async () => {
      resolveInteractiveRender?.({ svg: '<svg>interactive</svg>' });
      await Promise.resolve();
      await Promise.resolve();
    });
  });

  // 【補足】40 個の図（各 300ms かかる）を並べると最後の図はキュー待ちが 10 秒を超える。
  // タイムアウトはキューの順番が来てから計測を始めるので、待ち時間で失敗せず 40 個すべて描画されること。
  it('does not charge queue wait time against readonly renders', async () => {
    mermaidMock.render.mockImplementation(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ svg: '<svg>diagram</svg>' }), 300);
        }),
    );
    const container = mountManyMermaids(40);
    await startMermaidRender();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(13_000);
    });

    expect(mermaidMock.render).toHaveBeenCalledTimes(40);
    expect(container.querySelectorAll('svg')).toHaveLength(40);
    expect(container.querySelector('pre code')).toBeNull();
  });
});

// 【補足】ズーム/パン UI のテスト。stage = SVG を包む要素（図の箱）、viewport = その外側の
// スクロール可能なキャンバス。ボタンは title 属性（i18n キー）で探す。
describe('Markdown mermaid zoom', () => {
  async function mountZoomableDiagram() {
    const view = mountMermaid('interactive');
    await startMermaidRender();
    const stage = view.container.querySelector('svg')?.parentElement;
    if (!(stage instanceof HTMLElement)) throw new Error('no diagram mounted');
    const viewport = stage.parentElement;
    if (!(viewport instanceof HTMLElement)) throw new Error('no viewport');
    // No i18n provider here, so `t()` returns the key and that is the title.
    // ここでは i18n プロバイダーを置いていないので、`t()` はキーをそのまま返し、それが title になる。
    const button = (title: string) => {
      const found = view.container.querySelector<HTMLButtonElement>(
        `button[title="${title}"]`,
      );
      if (!found) throw new Error(`no ${title} button`);
      return found;
    };
    return {
      stage,
      viewport,
      zoomIn: button('mermaid.zoomIn'),
      zoomOut: button('mermaid.zoomOut'),
      zoomReset: button('mermaid.zoomReset'),
    };
  }

  // The scaling itself is a layout effect of the `zoom` property, which jsdom
  // does not model; it is covered by a browser-side probe instead.
  // 拡大縮小そのものは CSS の `zoom` プロパティによるレイアウト効果で、jsdom はこれを再現しない。
  // そこはブラウザ側の検証（probe）でカバーしている。
  it('offers the reset only while the view is zoomed or panned', async () => {
    const { zoomOut, zoomReset } = await mountZoomableDiagram();

    expect(zoomReset.disabled).toBe(true);

    act(() => zoomOut.click());
    expect(zoomReset.disabled).toBe(false);

    act(() => zoomReset.click());
    expect(zoomReset.disabled).toBe(true);
  });

  it('holds the canvas at the diagram height while zooming', async () => {
    const { stage, viewport, zoomOut, zoomReset } =
      await mountZoomableDiagram();

    // 150 (the rendered svg) + the canvas padding on both sides, and the box the
    // zoom scales is the diagram's own 300.
    // 高さ 182px = 描画された SVG の 150 + 上下のキャンバス余白（16px × 2）。
    // ズームで拡大縮小される箱の幅は図そのものの 300。
    expect(viewport.style.height).toBe('182px');
    expect(stage.style.width).toBe('300px');

    act(() => zoomOut.click());
    expect(viewport.style.height).toBe('182px');

    act(() => zoomReset.click());
    expect(viewport.style.height).toBe('182px');
  });

  it('offers the grab cursor only while the diagram reaches past the canvas', async () => {
    const { viewport, zoomIn } = await mountZoomableDiagram();

    // jsdom lays nothing out, so the canvas reports no overflow to begin with.
    // jsdom はレイアウトしないので、最初はキャンバスがはみ出し（overflow）なしと報告する。
    expect(viewport.className).not.toContain('mermaidPannable');

    // Give it geometry, then let the zoom re-measure (that is the same path a
    // real zoom takes).
    // 寸法（scrollWidth > clientWidth）を与えてから、ズーム操作で再計測させる
    // （実際のズームが通るのと同じ経路）。はみ出しがあるときだけ掴む（grab）カーソル用のクラスが付く。
    Object.defineProperty(viewport, 'scrollWidth', {
      value: 1000,
      configurable: true,
    });
    Object.defineProperty(viewport, 'clientWidth', {
      value: 100,
      configurable: true,
    });
    act(() => zoomIn.click());
    expect(viewport.className).toContain('mermaidPannable');
  });

  it('pans the viewport instead of moving the diagram box', async () => {
    const { stage, viewport, zoomReset } = await mountZoomableDiagram();

    act(() => {
      viewport.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, clientX: 500 }),
      );
    });
    act(() => {
      window.dispatchEvent(
        new MouseEvent('mousemove', { bubbles: true, clientX: 200 }),
      );
    });
    // Dragging left reveals what is to the right of the fold. jsdom has no
    // layout, so this pins the delta wiring; the browser-side clamp that makes
    // the same drag a no-op on a diagram that already fits is not visible here.
    // 左へドラッグすると、折り返しより右側の内容が見える。jsdom にはレイアウトが無いので、
    // ここで固定しているのはドラッグ量（500→200 で 300）の受け渡しだけ。収まっている図では
    // 同じドラッグが何もしないようにするブラウザ側の上限処理（clamp）はここでは見えない。
    expect(viewport.scrollLeft).toBe(300);
    expect(zoomReset.disabled).toBe(false);
    // Panning is the viewport's scroll position, not a shifted box.
    // パンは viewport のスクロール位置で表現し、箱を transform でずらすのではない。
    expect(stage.style.transform).toBe('');

    act(() => {
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
    act(() => zoomReset.click());
    expect(viewport.scrollLeft).toBe(0);
  });

  it('takes a percentage-width diagram size from its viewBox', async () => {
    // Outside flowchart mermaid emits `width="100%"` and no height at all, and a
    // `fit-content` box cannot resolve that percentage: it fell back to the
    // 300x150 default object size. The viewBox is what has to size it.
    // flowchart 以外では mermaid は `width="100%"` を出力し、高さは一切付けない。`fit-content` の箱は
    // その割合を解決できず、既定のオブジェクトサイズ 300x150 に落ちていた。サイズは viewBox から決める
    // 必要がある（ここでは 400x200 → 幅 400px、高さ 200 + 32 = 232px）。
    mermaidMock.render.mockResolvedValueOnce({
      svg: '<svg width="100%" viewBox="0 0 400 200">diagram</svg>',
    });
    const view = mountMermaid('interactive');
    await startMermaidRender();
    const stage = view.container.querySelector('svg')?.parentElement;
    if (!(stage instanceof HTMLElement)) throw new Error('no diagram mounted');
    const viewport = stage.parentElement;
    if (!(viewport instanceof HTMLElement)) throw new Error('no viewport');

    expect(stage.style.width).toBe('400px');
    expect(viewport.style.height).toBe('232px');
  });
});

// 【補足】図の表示中にテキスト選択してコピーしたとき、クリップボード用の内容が
// ```mermaid 付きのソースになることの検証。code 表示（「コードを見る」ボタン）と
// error 表示（描画失敗時のソース表示）の両方を it.each で試す。
// 最後のケースは、パン操作面にコピー対象外（data-selection-copy-ignore）と
// ドラッグジェスチャー面（data-selection-copy-gesture）の両方の印が付くことを確認する。
describe('Markdown Mermaid selection copying', () => {
  it.each(['code', 'error'])(
    'preserves the mermaid language in %s view',
    async (viewMode) => {
      if (viewMode === 'error')
        mermaidMock.render.mockRejectedValueOnce(new Error('invalid diagram'));
      const view = mountMermaid('interactive');
      await startMermaidRender();
      if (viewMode === 'code') {
        const button = [...view.container.querySelectorAll('button')].find(
          (button) => button.textContent === 'mermaid.viewCode',
        )!;
        act(() => button.click());
      }
      expect(view.container.querySelector('pre')).not.toBeNull();
      const range = document.createRange();
      range.selectNodeContents(view.container);
      expect(getSelectedReplyContent(view.container, range)).toEqual({
        text: 'graph TD\nA --> B',
        markdown: '```mermaid\ngraph TD\nA --> B\n```',
      });
    },
  );
  it('marks the rendered pan surface separately from projection exclusion', async () => {
    const view = mountMermaid('interactive');
    await startMermaidRender();
    const viewport =
      view.container.querySelector('svg')!.parentElement!.parentElement!;
    expect(viewport.hasAttribute('data-selection-copy-ignore')).toBe(true);
    expect(viewport.hasAttribute('data-selection-copy-gesture')).toBe(true);
  });
});
