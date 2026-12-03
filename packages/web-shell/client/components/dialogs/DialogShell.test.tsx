// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { ThemeProvider } from '../../themeContext';
import { DialogShell } from './DialogShell';

// 【補足】このファイルの役割: Web Shell の全ダイアログが共通で使う枠コンポーネント
// DialogShell（./DialogShell.tsx、Radix Dialog ベース）の単体テスト。
// 検証内容は (1) ダイアログを重ねたときのフォーカス復帰、(2) IME 変換中の Escape を
// 横取りしないこと、(3) 背景（backdrop）クリックで閉じる条件、(4) dismissible=false の
// ロック、(5) size ごとの Tailwind クラス、(6) 全画面トグル、(7) CSS Module の高さ指定。
// GitDialog / DaemonStatusDialog など dialogs/ 配下の多くのダイアログがこの枠を使うため、
// ここが壊れると全ダイアログの操作感に影響する。
// 1 行目の `@vitest-environment jsdom` で、このファイルだけ DOM エミュレーション環境で動く。

// 【補足】React 18+ の act() を「テスト環境内」として扱わせるフラグ。無いと act 警告が出る。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】各テストで createRoot したコンテナとルート。afterEach でアンマウント・除去する。
let container: HTMLDivElement | null = null;
let root: Root | null = null;

// 【補足】showBottom=true なら "Bottom" ダイアログの上に "Top" ダイアログを重ねて描画する
// ヘルパー。onTopClose で上側ダイアログの onClose を差し替えられる（デフォルトは vi.fn()）。
function render(showBottom: boolean, onTopClose = vi.fn()) {
  root!.render(
    <I18nProvider language="en">
      <ThemeProvider value="dark">
        {showBottom && (
          <DialogShell title="Bottom" onClose={vi.fn()}>
            <button type="button">bottom</button>
          </DialogShell>
        )}
        <DialogShell title="Top" onClose={onTopClose}>
          <button type="button" data-testid="top-focus">
            top
          </button>
        </DialogShell>
      </ThemeProvider>
    </I18nProvider>,
  );
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe('DialogShell', () => {
  // 【補足】2 枚重ねた状態で下側のダイアログだけが閉じたとき、フォーカスが残った
  // 最前面（Top）のダイアログ内へ戻ることを検証する。DialogShell は shellStack で
  // 重なり順を管理しており、下側の unmount で前のフォーカス先（今は消えた要素）へ
  // 戻そうとしてフォーカスが迷子にならないことを確認している。
  it('restores focus to the remaining top shell when a lower shell unmounts', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => render(true));
    const topButton = document.querySelector<HTMLElement>(
      '[data-testid="top-focus"]',
    )!;
    document.querySelector<HTMLElement>('button:not([data-testid])')!.focus();

    act(() => render(false));

    expect(document.activeElement).toBe(topButton);
  });

  // 【補足】IME（日本語入力など）の変換中（isComposing=true）に押された Escape は
  // 変換の取り消しに使われるため、ダイアログを閉じたり preventDefault したりしては
  // いけない。DialogShell は Radix の Escape 処理から一時的に key を隠し、その後
  // 元に戻すので、イベントの key が 'Escape' のまま残ることも確認している。
  it('leaves an IME Escape event unhandled', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const onClose = vi.fn();

    act(() => render(false, onClose));
    const event = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      isComposing: true,
      key: 'Escape',
    });
    const target = document.querySelector<HTMLElement>(
      '[data-testid="top-focus"]',
    )!;
    act(() => target.dispatchEvent(event));

    expect(event.defaultPrevented).toBe(false);
    expect(event.key).toBe('Escape');
    expect(onClose).not.toHaveBeenCalled();
  });

  // 【補足】背景（data-slot="dialog-overlay"）を押して離す一連のマウスイベントで、
  // onClose がちょうど 1 回だけ呼ばれることを検証する（Radix 側と自前処理の二重発火防止）。
  it('closes once when the backdrop is clicked', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const onClose = vi.fn();

    act(() => render(false, onClose));
    const backdrop = document.querySelector<HTMLElement>(
      '[data-slot="dialog-overlay"]',
    )!;
    act(() => {
      backdrop.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      backdrop.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      backdrop.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // 【補足】パネル内でテキスト選択などのドラッグを開始し、背景上でマウスを離した場合は
  // 閉じないことを検証する。押下開始と終了の両方が背景上のときだけ「背景クリック」と
  // みなす（backdropPressStartedRef / backdropPressEndedRef）設計のため。
  it('stays open when a drag starts in the panel and ends on the backdrop', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const onClose = vi.fn();

    act(() => render(false, onClose));
    const backdrop = document.querySelector<HTMLElement>(
      '[data-slot="dialog-overlay"]',
    )!;
    const panel = document.querySelector<HTMLElement>('[role="dialog"]')!;
    act(() => {
      panel.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      panel.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      backdrop.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(onClose).not.toHaveBeenCalled();
  });

  // 【補足】dismissible={false}（処理中など勝手に閉じられては困るダイアログ）では、
  // 背景クリックでも Escape キーでも onClose が呼ばれないことを検証する。
  it('ignores backdrop clicks and Escape when not dismissible', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const onClose = vi.fn();

    act(() => {
      root!.render(
        <I18nProvider language="en">
          <ThemeProvider value="dark">
            <DialogShell title="Locked" onClose={onClose} dismissible={false}>
              <button type="button" data-testid="locked-focus">
                locked
              </button>
            </DialogShell>
          </ThemeProvider>
        </I18nProvider>,
      );
    });

    const backdrop = document.querySelector<HTMLElement>(
      '[data-slot="dialog-overlay"]',
    )!;
    act(() => {
      backdrop.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      backdrop.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onClose).not.toHaveBeenCalled();

    const target = document.querySelector<HTMLElement>(
      '[data-testid="locked-focus"]',
    )!;
    act(() =>
      target.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          cancelable: true,
          key: 'Escape',
        }),
      ),
    );
    expect(onClose).not.toHaveBeenCalled();
  });

  // 【補足】size="auto" のときパネル幅が内容に追従する（w-max）こと、最小幅・最大幅の
  // Tailwind クラスがスマホ幅でも左右 2rem の余白を残す式になっていることを、
  // className の文字列で固定（pin）している。
  it('sizes the auto dialog to its content instead of a fixed step', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root!.render(
        <I18nProvider language="en">
          <ThemeProvider value="dark">
            <DialogShell title="Auto" size="auto" onClose={vi.fn()}>
              <button type="button">body</button>
            </DialogShell>
          </ThemeProvider>
        </I18nProvider>,
      );
    });

    const panel = document.querySelector<HTMLElement>(
      '[data-web-shell-dialog]',
    )!;
    // tailwind-merge has to drop DialogContent's base `w-full`, or the panel
    // stays full-width and never tracks the content.
    //
    // 日本語
    // tailwind-merge（twMerge）が DialogContent の基本クラス `w-full` を落とす必要がある。
    // 落ちないとパネルが全幅のままで、内容の幅に追従しない。
    expect(panel.className).toContain('w-max');
    expect(panel.className).not.toContain('w-full');
    // The floor has to subtract the same gutter the surviving base ceiling
    // (`max-w-[calc(100%-2rem)]`) reserves. twMerge keeps both classes, and
    // below `sm:` a bare `min(100%,560px)` floor outranks that ceiling, so the
    // panel would render flush to both screen edges on a phone.
    //
    // 日本語
    // 最小幅（floor）は、残っている基本の最大幅（ceiling: `max-w-[calc(100%-2rem)]`）が
    // 確保している余白（gutter）と同じ分を差し引く必要がある。twMerge は両方のクラスを残し、
    // `sm:` 未満の画面幅では素の `min(100%,560px)` の最小幅が最大幅より優先されるため、
    // スマホでパネルが画面の左右端にぴったり張り付いて描画されてしまう。
    expect(panel.className).toContain('min-w-[min(calc(100%-2rem),560px)]');
    expect(panel.className).not.toContain('min-w-[min(100%,560px)]');
    expect(panel.className).toContain('max-w-[calc(100%-2rem)]');
    expect(panel.className).toContain(
      'sm:max-w-[min(calc(100vw-2rem),1120px)]',
    );
    expect(panel.className).not.toContain('sm:max-w-sm');
  });

  // 【補足】固定サイズ（ここでは lg）は従来どおり w-full で、sm 以上では上限幅
  // （720px）まで広がること、auto 用の w-max が混入しないことを検証する。
  it('keeps fixed sizes full-width up to their cap', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root!.render(
        <I18nProvider language="en">
          <ThemeProvider value="dark">
            <DialogShell title="Large" size="lg" onClose={vi.fn()}>
              <button type="button">body</button>
            </DialogShell>
          </ThemeProvider>
        </I18nProvider>,
      );
    });

    const panel = document.querySelector<HTMLElement>(
      '[data-web-shell-dialog]',
    )!;
    expect(panel.className).toContain('w-full');
    expect(panel.className).toContain('sm:max-w-[720px]');
    expect(panel.className).not.toContain('w-max');
  });

  // 【補足】allowFullscreen のとき、全画面トグルボタンが expand アイコン→クリック後は
  // "Exit fullscreen" ラベルと shrink アイコンに切り替わり、パネルに data-fullscreen 属性が
  // 付く／外れることを検証する。lucide アイコンは `.lucide-<名前>` クラスで識別している。
  it('uses expand and shrink icons for fullscreen', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root!.render(
        <I18nProvider language="en">
          <ThemeProvider value="dark">
            <DialogShell title="Fullscreen" allowFullscreen onClose={vi.fn()}>
              body
            </DialogShell>
          </ThemeProvider>
        </I18nProvider>,
      );
    });

    const toggle = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Fullscreen"]',
    )!;
    const panel = document.querySelector<HTMLElement>(
      '[data-web-shell-dialog]',
    )!;
    expect(toggle.querySelector('.lucide-expand')).not.toBeNull();
    expect(panel.hasAttribute('data-fullscreen')).toBe(false);

    act(() => toggle.click());

    expect(
      document
        .querySelector('button[aria-label="Exit fullscreen"]')
        ?.querySelector('.lucide-shrink'),
    ).not.toBeNull();
    expect(
      Array.from(
        document.querySelectorAll<HTMLElement>('[data-web-shell-dialog]'),
      ).some((candidate) => candidate.hasAttribute('data-fullscreen')),
    ).toBe(true);

    act(() =>
      document
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Exit fullscreen"]',
        )!
        .click(),
    );
    expect(
      Array.from(
        document.querySelectorAll<HTMLElement>('[data-web-shell-dialog]'),
      ).every((candidate) => !candidate.hasAttribute('data-fullscreen')),
    ).toBe(true);
  });

  // Collapse formatter whitespace (including the spaces Prettier leaves
  // inside wrapped min()/calc() values) so the pins track the expressions,
  // not the line breaks.
  //
  // 日本語
  // フォーマッター由来の空白（Prettier が折り返した min()/calc() の内側に残す空白を含む）を
  // 1 つにまとめ、テストの固定値（pin）が改行位置ではなく式そのものを追跡するようにする。
  // 【補足】以下 3 つのテストは jsdom では CSS が計算されないため、
  // DialogShell.module.css のソース文字列を直接読んで正規表現で照合している。
  const normalizedCss = () =>
    readFileSync(resolve(__dirname, 'DialogShell.module.css'), 'utf8')
      .replace(/\s+/g, ' ')
      .replace(/\( /g, '(')
      .replace(/ \)/g, ')');

  // 【補足】全画面時の高さが、対応ブラウザでは動的ビューポート単位 100dvh
  // （モバイルのアドレスバー伸縮に追従）を使い、ソフトウェアキーボード分の
  // --web-shell-visual-viewport-inset-bottom を差し引いていることを検証する。
  it('keeps the fullscreen panel height on the dynamic viewport', () => {
    expect(normalizedCss()).toMatch(
      /@supports \(height: 100dvh\) \{[\s\S]*?\.viewportPanel\[data-fullscreen\] \{ height: calc\(100dvh - 32px - var\(--web-shell-visual-viewport-inset-bottom, 0px\)\); max-height: calc\(100dvh - 32px - var\(--web-shell-visual-viewport-inset-bottom, 0px\)\);/,
    );
  });

  // 【補足】通常時のパネル最大高さ（vh 版と dvh 版の両方）が、ソフトウェアキーボードの
  // 高さ（inset-bottom）を差し引いた値で頭打ちになっていることを検証する。
  it('reserves the software-keyboard inset in the panel height caps', () => {
    const css = normalizedCss();
    expect(css).toMatch(
      /\.viewportPanel \{ max-height: min\(80vh, calc\(100vh - 48px - var\(--web-shell-visual-viewport-inset-bottom, 0px\)\)\); \}/,
    );
    expect(css).toMatch(
      /@supports \(height: 100dvh\) \{ \.viewportPanel \{ max-height: min\(80dvh, calc\(100dvh - 48px - var\(--web-shell-visual-viewport-inset-bottom, 0px\)\)\); \}/,
    );
  });

  // 【補足】dvh 非対応ブラウザ向けのフォールバック（100vh 版の全画面 height/max-height）
  // でもキーボード分の inset を差し引いていることを検証する。
  it('reserves the inset in the base vh fullscreen pair too', () => {
    expect(normalizedCss()).toMatch(
      /\.viewportPanel\[data-fullscreen\] \{ height: calc\(100vh - 32px - var\(--web-shell-visual-viewport-inset-bottom, 0px\)\); max-height: calc\(100vh - 32px - var\(--web-shell-visual-viewport-inset-bottom, 0px\)\); \}/,
    );
  });
});
