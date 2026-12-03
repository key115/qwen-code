// @vitest-environment jsdom
import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';

import { Tabs, TabsList, TabsTrigger } from './tabs';

// 【補足】このファイルの役割: Web Shell 共通 UI 部品 ./tabs.tsx（Radix Tabs のラッパー）の検証。
// - TabsTrigger / TabsList が ref を DOM 要素まで転送するか（React 18 互換の forwardRef 要件）
// - TabsList の「スライドするインジケーター」（選択中タブの下に動く背景/下線）の表示・非表示と、
//   アニメーション（CSS transition）を付けるべき場面と付けるべきでない場面の区別

// 【補足】act() を使うテスト環境だと React に伝えて警告を抑える。

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】描画したルートを記録しておき、afterEach で全部アンマウントする。
const mounted: Array<{ container: HTMLElement; root: Root }> = [];

function renderTabs(ui: React.ReactElement): {
  container: HTMLElement;
  root: Root;
} {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ container, root });
  act(() => root.render(ui));
  return { container, root };
}

afterEach(() => {
  while (mounted.length > 0) {
    const { container, root } = mounted.pop()!;
    act(() => root.unmount());
    container.remove();
  }
});

// 【補足】インジケーター要素のセレクタと、Tailwind の transition 系クラス（`transition-[...]`）の接頭辞。
// クラス名にこの文字列が含まれるかで「アニメーション有効か」を判定する。
const INDICATOR = '[data-slot="tabs-list-indicator"]';
const TRANSITION_CLASS = 'transition-[';

// 【補足】次の描画フレーム（requestAnimationFrame）まで待つ。インジケーター位置の更新は
// rAF 経由で行われるため、これを待たないと style.left の変化を観測できない。
async function flushFrame() {
  await act(async () => {
    await new Promise((resolve) => requestAnimationFrame(resolve));
  });
}

describe('TabsTrigger focus refs', () => {
  // 【補足】選択中タブのボタンに ref が付き、その ref から focus() できることを確認する。
  // 画面を開いた直後にキーボード操作の起点として選択中タブへフォーカスを移す用途を想定。
  it('forwards the ref to the selected trigger for initial keyboard focus', () => {
    const ref = React.createRef<HTMLButtonElement>();
    const { container } = renderTabs(
      <Tabs defaultValue="skills">
        <TabsList>
          <TabsTrigger value="extensions">Extensions</TabsTrigger>
          <TabsTrigger ref={ref} value="skills">
            Skills
          </TabsTrigger>
        </TabsList>
      </Tabs>,
    );

    const selected = container.querySelector('[aria-selected="true"]');
    expect(ref.current).toBe(selected);
    act(() => ref.current?.focus());
    expect(document.activeElement).toBe(selected);
    expect(selected?.getAttribute('aria-selected')).toBe('true');
  });
});

describe('TabsList sliding indicator', () => {
  // 【補足】既定の見た目（default variant）では、インジケーターが描画され不透明度 1 で見えること。
  it('renders the indicator over the active trigger in the default variant', () => {
    const { container } = renderTabs(
      <Tabs defaultValue="a">
        <TabsList>
          <TabsTrigger value="a">Tasks</TabsTrigger>
          <TabsTrigger value="b">Channels</TabsTrigger>
        </TabsList>
      </Tabs>,
    );

    const indicator = container.querySelector(INDICATOR);
    expect(indicator).not.toBeNull();
    expect((indicator as HTMLElement).style.opacity).toBe('1');
    expect(
      container.querySelector('[data-slot="tabs-trigger"][data-state="active"]')
        ?.textContent,
    ).toBe('Tasks');
  });

  // 【補足】制御された value が存在しないタブ（'missing'）を指したとき、インジケーターが古い位置に
  // 残らず opacity 0 で隠れることを確認する。
  it('hides the indicator when the active trigger disappears', async () => {
    const { container, root } = renderTabs(
      <Tabs value="a">
        <TabsList>
          <TabsTrigger value="a">Tasks</TabsTrigger>
          <TabsTrigger value="b">Channels</TabsTrigger>
        </TabsList>
      </Tabs>,
    );
    const indicator = container.querySelector(INDICATOR) as HTMLElement;
    expect(indicator.style.opacity).toBe('1');

    await act(async () => {
      root.render(
        <Tabs value="missing">
          <TabsList>
            <TabsTrigger value="a">Tasks</TabsTrigger>
            <TabsTrigger value="b">Channels</TabsTrigger>
          </TabsList>
        </Tabs>,
      );
    });

    expect(indicator.style.opacity).toBe('0');
  });

  // 【補足】下線スタイル（line variant）はトリガー自身が下線を描くため、インジケーター要素を作らない。
  it('does not render the indicator in the line variant', () => {
    const { container } = renderTabs(
      <Tabs defaultValue="a">
        <TabsList variant="line">
          <TabsTrigger value="a">Tasks</TabsTrigger>
          <TabsTrigger value="b">Channels</TabsTrigger>
        </TabsList>
      </Tabs>,
    );

    expect(container.querySelector(INDICATOR)).toBeNull();
  });

  // 【補足】TabsList は内部でインジケーター計測用にも ref を使うが、利用者が渡した ref も
  // 同じ一覧要素に正しく届くこと（ref の合成が壊れていないこと）を確認する。
  it('forwards a ref to the list element while rendering the indicator', () => {
    const ref = React.createRef<HTMLDivElement>();
    const { container } = renderTabs(
      <Tabs defaultValue="a">
        <TabsList ref={ref}>
          <TabsTrigger value="a">Tasks</TabsTrigger>
          <TabsTrigger value="b">Channels</TabsTrigger>
        </TabsList>
      </Tabs>,
    );

    expect(ref.current).toBe(
      container.querySelector('[data-slot="tabs-list"]'),
    );
    expect(container.querySelector(INDICATOR)).not.toBeNull();
  });

  // 【補足】インジケーター移動のアニメーション方針の検証:
  // 1. リサイズ（ResizeObserver の通知）による位置更新は、アニメーションなしで即座に合わせる
  //    （ウィンドウ幅変更のたびにインジケーターが遅れて滑ると見た目が悪いため）。
  // 2. 選択タブの切り替え（DOM 属性の変化 = mutation）による移動は transition 付きで滑らかに動かす。
  // ResizeObserver を自前クラスに差し替えてコールバックを捕まえ、任意のタイミングで発火させる。
  it('animates mutation-driven moves but tracks resizes without a transition', async () => {
    let resizeCallback: (() => void) | undefined;
    const SharedResizeObserver = globalThis.ResizeObserver;
    class CapturingResizeObserver {
      constructor(callback: () => void) {
        resizeCallback = callback;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    Object.assign(globalThis, {
      ResizeObserver: CapturingResizeObserver,
    });

    try {
      const { container, root } = renderTabs(
        <Tabs value="a">
          <TabsList>
            <TabsTrigger value="a">Tasks</TabsTrigger>
            <TabsTrigger value="b">Channels</TabsTrigger>
          </TabsList>
        </Tabs>,
      );
      const indicator = container.querySelector(INDICATOR) as HTMLElement;
      const list = container.querySelector(
        '[data-slot="tabs-list"]',
      ) as HTMLElement;

      // jsdom reports zero boxes; give the list and triggers plausible
      // geometry so the resize-driven measurement has something to read.
      //
      // 日本語
      // jsdom は要素サイズを常に 0 で返すので、一覧とタブボタンにそれらしい座標を与え、
      // リサイズ起因の計測で読み取れる値を用意する（タブ i は left = 3 + i*80、幅 80）。
      const stubRect = (el: HTMLElement, left: number, width: number) => {
        Object.defineProperty(el, 'getBoundingClientRect', {
          configurable: true,
          value: () => ({
            left,
            top: 0,
            width,
            height: 25,
            right: left + width,
            bottom: 25,
            x: left,
            y: 0,
            toJSON: () => ({}),
          }),
        });
      };
      stubRect(list, 0, 200);
      for (const [i, trigger] of [
        ...list.querySelectorAll<HTMLElement>('[data-slot="tabs-trigger"]'),
      ].entries()) {
        stubRect(trigger, 3 + i * 80, 80);
      }

      // Resize-driven write: arms the hook and snaps — no transition class.
      // リサイズ起因の書き込み: フックを有効化し、位置を即座に合わせる（transition クラスは付かない）。
      act(() => resizeCallback!());
      expect(indicator.className).not.toContain(TRANSITION_CLASS);
      await flushFrame();
      expect(indicator.style.left).toBe('3px');
      expect(indicator.className).not.toContain(TRANSITION_CLASS);

      // Mutation-driven write (activation change): the transition arms.
      // 変更（mutation）起因の書き込み（選択タブの切り替え）: transition が有効になる。
      // タブ b の left = 3 + 80 = 83px へ移動する。
      await act(async () => {
        root.render(
          <Tabs value="b">
            <TabsList>
              <TabsTrigger value="a">Tasks</TabsTrigger>
              <TabsTrigger value="b">Channels</TabsTrigger>
            </TabsList>
          </Tabs>,
        );
      });
      expect(indicator.style.left).toBe('83px');
      expect(indicator.className).toContain(TRANSITION_CLASS);
    } finally {
      // 【補足】差し替えた ResizeObserver を必ず元に戻し、他のテストに影響させない。
      Object.assign(globalThis, { ResizeObserver: SharedResizeObserver });
    }
  });
});
