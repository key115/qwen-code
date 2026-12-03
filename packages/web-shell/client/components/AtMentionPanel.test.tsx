// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { AtMentionPanel } from './AtMentionPanel';
import type { AtMentionMenuState } from '../hooks/useAtMentionMenu';
import type { WebShellAtProvider } from '../customization';
import { I18nProvider } from '../i18n';

// 【補足】このファイルの役割: components/AtMentionPanel.tsx（入力欄で `@` を打つと出る参照メニュー）の描画テスト。
// AtMentionPanel は描画専用で、状態とキー操作のロジックは hooks/useAtMentionMenu.ts が持ち、
// components/ChatEditor.tsx が menu（状態）とコールバックを渡す。このテストでは menu を手作りして渡し、
// 「状態どおりに描画されるか」「キー/クリック操作で正しいコールバックが呼ばれるか」「危険なアイコン URL を弾くか」
// 「ポップオーバーの高さ計算」を確認する。
// 1 行目の `@vitest-environment jsdom` は、このファイルだけブラウザ風の DOM 環境（jsdom）で実行する指定。
// 【補足】IS_REACT_ACT_ENVIRONMENT を true にすると、React が「テスト環境で act() を使っている」と認識し、
// act() 外での状態更新に警告を出す。act() は描画・副作用の反映を同期的に完了させるためのラッパー。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】jsdom には ResizeObserver（要素サイズ変化の監視 API）が無いため、何もしないモックで置き換える。
// AtMentionPanel はパネル幅の計測などに使うので、これが無いと描画時に例外になる。
class ResizeObserverMock {
  observe = vi.fn();
  disconnect = vi.fn();
}

globalThis.ResizeObserver =
  ResizeObserverMock as unknown as typeof ResizeObserver;

// 【補足】各テストで mount() が作り、afterEach で片付ける共有変数。
// container は React の描画先、anchor はパネルの位置合わせ基準（実アプリでは入力欄）。
let container: HTMLDivElement | null = null;
let anchor: HTMLDivElement | null = null;
let root: Root | null = null;

// 【補足】プロバイダー定義（WebShellAtProvider：ホストが登録する「ファイル」「テーブル」等の参照元）を、
// メニュー状態が持つ表示用の形（ビュー）に変換するテスト用ヘルパー。
// textValue は検索用の文字列で、未指定ならラベル（文字列の場合）か id を使う。本番の useAtMentionMenu と同じ規則。
function providerView(provider: WebShellAtProvider) {
  return {
    id: provider.id,
    provider,
    label: provider.label,
    textValue:
      provider.textValue ??
      (typeof provider.label === 'string' ? provider.label : provider.id),
    description: provider.description,
    tabs: provider.tabs,
    renderItem: provider.renderItem,
  };
}

// 【補足】1 階層目（level: 'categories'＝プロバイダー一覧）を表示中のメニュー状態を作る。
// from/to は入力欄で置き換える範囲（`@` の 1 文字）。
function categoriesMenu(): AtMentionMenuState {
  const provider: WebShellAtProvider = {
    id: 'files',
    label: 'Files',
    description: 'Reference workspace files',
    search: async () => [],
  };
  return {
    from: 0,
    to: 1,
    query: '',
    level: 'categories',
    selectedIndex: 0,
    providers: [providerView(provider)],
    items: [],
    loading: false,
  };
}

// 【補足】2 階層目（level: 'items'）で 'files' プロバイダーの項目 README.md を表示中の状態。
// スプレッド `...categoriesMenu()` で既定値を引き継ぎ、必要なプロパティだけ上書きしている。
function itemsMenu(): AtMentionMenuState {
  return {
    ...categoriesMenu(),
    level: 'items',
    selectedProviderId: 'files',
    items: [
      {
        id: 'readme',
        label: 'README.md',
        insertText: '@README.md ',
      },
    ],
  };
}

// 【補足】タブ（MaxCompute / Hologres）を持つプロバイダーの項目一覧を表示中の状態。
// 項目に subtitle・description があり、それらも描画されるかの確認に使う。
function tabbedItemsMenu(): AtMentionMenuState {
  const provider: WebShellAtProvider = {
    id: 'tables',
    label: 'Tables',
    tabs: [
      { id: 'mc', label: 'MaxCompute' },
      { id: 'hg', label: 'Hologres' },
    ],
    search: async () => [],
  };
  return {
    ...categoriesMenu(),
    level: 'items',
    selectedProviderId: 'tables',
    providers: [providerView(provider)],
    tabs: provider.tabs,
    selectedTabId: 'mc',
    items: [
      {
        id: 'orders',
        label: 'orders',
        subtitle: 'project_a',
        description: 'daily order table',
        insertText: '@orders ',
      },
    ],
  };
}

// 【補足】AtMentionPanel を I18nProvider（英語）で包んで描画する。handlers で一部のコールバックを
// テスト側の vi.fn()（呼び出し記録用のモック関数）に差し替えられる。
// anchor の getBoundingClientRect をモックしているのは、jsdom はレイアウト計算をせず常に 0 を返すため。
// パネルはアンカーの位置から表示位置と最大高さを計算するので、現実的な座標を与えている。
function mount(menu: AtMentionMenuState, handlers = {}) {
  container = document.createElement('div');
  anchor = document.createElement('div');
  document.body.append(container, anchor);
  anchor.getBoundingClientRect = vi.fn(() => ({
    x: 20,
    y: 100,
    top: 100,
    right: 420,
    bottom: 140,
    left: 20,
    width: 400,
    height: 40,
    toJSON: () => ({}),
  }));
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider language="en">
        <AtMentionPanel
          menu={menu}
          anchorRef={{ current: anchor }}
          panelRef={{ current: null }}
          onSelect={vi.fn()}
          onAccept={vi.fn()}
          onBack={vi.fn()}
          onSearch={vi.fn()}
          onSelectTab={vi.fn()}
          {...handlers}
        />
      </I18nProvider>,
    );
  });
}

// 【補足】各テスト後に React ツリーを破棄し、DOM を片付ける。パネルは createPortal で document.body
// 直下に描画されるため container を消しても残る。そのため listbox / region 要素も明示的に削除し、
// 次のテストの querySelector が前のテストの要素を拾わないようにする。
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  anchor?.remove();
  document.body
    .querySelectorAll('[role="listbox"], [role="region"]')
    .forEach((node) => node.remove());
  container = null;
  anchor = null;
  root = null;
});

describe('AtMentionPanel', () => {
  // 【補足】カテゴリ一覧が ARIA の region / listbox として、アクセシブルな名前 'Reference menu' 付きで描画され、
  // プロバイダー名と説明文が表示されること（スクリーンリーダー対応の確認）。
  it('renders provider categories in a listbox', () => {
    mount(categoriesMenu());

    expect(
      document.body
        .querySelector('[role="region"]')
        ?.getAttribute('aria-label'),
    ).toBe('Reference menu');
    expect(
      document.body
        .querySelector('[role="listbox"]')
        ?.getAttribute('aria-label'),
    ).toBe('Reference menu');
    expect(document.body.textContent).toContain('Files');
    expect(document.body.textContent).toContain('Reference workspace files');
  });

  // 【補足】項目一覧の検索欄で:
  //   - aria-controls / aria-activedescendant により、フォーカスが検索欄にあっても選択中の項目
  //     （at-mention-option-0）が支援技術に伝わること。blur 後も値が保たれること。
  //   - Enter と Tab は確定（onAccept が 2 回）、Escape は戻る（onBack）、ArrowDown は選択移動（onSelect(0)）に
  //     割り当てられていること。ArrowDown で 0 なのは、項目が 1 件しかなく末尾で止まる（範囲内に丸める）ため。
  it('dispatches item-search keyboard actions', () => {
    const onBack = vi.fn();
    const onAccept = vi.fn();
    const onSelect = vi.fn();
    mount(itemsMenu(), { onBack, onAccept, onSelect });

    const input = document.body.querySelector('input')!;
    expect(input.getAttribute('aria-label')).toBe('Search');
    expect(input.getAttribute('aria-controls')).toBe('at-mention-listbox');
    act(() => {
      input.focus();
    });
    expect(input.getAttribute('aria-activedescendant')).toBe(
      'at-mention-option-0',
    );
    act(() => {
      input.blur();
    });
    expect(input.getAttribute('aria-activedescendant')).toBe(
      'at-mention-option-0',
    );
    expect(document.getElementById('at-mention-option-0')).not.toBeNull();
    act(() => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }),
      );
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
      );
    });

    expect(onAccept).toHaveBeenCalledTimes(2);
    expect(onBack).toHaveBeenCalledOnce();
    expect(onSelect).toHaveBeenCalledWith(0);
  });

  // 【補足】検索欄への入力が onSearch に渡ること。
  // React は input の value を独自に追跡しているため、`input.value = 'read'` と直接代入すると変更を検知しない。
  // そこで HTMLInputElement.prototype の value セッターを直接呼んでから input イベントを発火させる
  // （React のテストでよく使われる定石）。
  it('dispatches search input changes', () => {
    const onSearch = vi.fn();
    mount(itemsMenu(), { onSearch });

    const input = document.body.querySelector('input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set?.call(input, 'read');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    expect(onSearch).toHaveBeenCalledWith('read');
  });

  // 【補足】タブ名・項目のラベル・subtitle・description が表示され、2 つ目のタブをクリックすると
  // onSelectTab にそのタブ ID（'hg'）が渡ること。
  it('renders provider tabs and item subtitle fields', () => {
    const onSelectTab = vi.fn();
    mount(tabbedItemsMenu(), { onSelectTab });

    expect(document.body.textContent).toContain('MaxCompute');
    expect(document.body.textContent).toContain('Hologres');
    expect(document.body.textContent).toContain('orders');
    expect(document.body.textContent).toContain('project_a');
    expect(document.body.textContent).toContain('daily order table');

    const tabs = [...document.body.querySelectorAll('[role="tab"]')];
    act(() => {
      tabs[1]?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(onSelectTab).toHaveBeenCalledWith('hg');
  });

  // 【補足】kind: 'upload' の特殊項目（ファイルアップロード）は、説明文とともにアップロードアイコン
  // （lucide-react の Upload アイコン、svg.lucide-upload）で描画されること。
  it('renders the upload item with an upload icon', () => {
    const menu = itemsMenu();
    menu.items = [
      {
        id: 'upload-file',
        label: 'Upload file',
        kind: 'upload',
        insertText: '',
        description: 'Upload a file into this folder',
      },
    ];
    mount(menu);

    expect(document.body.textContent).toContain('Upload file');
    expect(document.body.textContent).toContain(
      'Upload a file into this folder',
    );
    expect(document.body.querySelector('svg.lucide-upload')).not.toBeNull();
  });

  // 【補足】iconMode: 'image' のアイコンは <img src> に使われるため、安全な URL（data:image 等）だけを許可し、
  // `javascript:` のような危険な URL は描画しないこと（XSS 対策。判定は Markdown.tsx の isSafeImageSrc）。
  // アイコン URL はホストのプロバイダーが返す外部データなので、信用せず検査する必要がある。
  it('guards image icon sources', () => {
    const menu = itemsMenu();
    menu.items = [
      {
        id: 'safe',
        label: 'Safe image',
        icon: 'data:image/png;base64,iVBOR',
        iconMode: 'image',
      },
      {
        id: 'unsafe',
        label: 'Unsafe image',
        icon: 'javascript:alert(1)',
        iconMode: 'image',
      },
    ];
    mount(menu);

    const images = [...document.body.querySelectorAll('img')];
    expect(images).toHaveLength(1);
    expect(images[0]?.getAttribute('src')).toBe('data:image/png;base64,iVBOR');
  });

  // 【補足】iconMode 未指定のアイコンは CSS マスク（style の CSS 変数 --at-item-icon-url）として使われる。
  // こちらでも危険な URL は除外され、HTML 全体に 'javascript:alert' が一切現れないこと。
  it('guards mask icon sources', () => {
    const menu = itemsMenu();
    menu.items = [
      {
        id: 'safe',
        label: 'Safe mask',
        icon: 'data:image/png;base64,iVBOR',
      },
      {
        id: 'unsafe',
        label: 'Unsafe mask',
        icon: 'javascript:alert(1)',
      },
    ];
    mount(menu);

    const icons = [
      ...document.body.querySelectorAll('[style*="--at-item-icon-url"]'),
    ];
    expect(icons).toHaveLength(1);
    expect(icons[0]?.getAttribute('style')).toContain(
      'data:image/png;base64,iVBOR',
    );
    expect(document.body.innerHTML).not.toContain('javascript:alert');
  });

  // 【補足】プロバイダーが渡した独自描画関数 renderItem が例外を投げても、パネル全体を壊さず既定の描画
  // （ラベル README.md）にフォールバックし、console.warn で警告を出すこと。
  // vi.spyOn(console, 'warn').mockImplementation で警告出力を抑えつつ呼び出しを記録し、最後に元へ戻す。
  it('falls back when a custom item renderer throws', () => {
    const error = new Error('bad item');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const menu = itemsMenu();
    const provider: WebShellAtProvider = {
      id: 'files',
      label: 'Files',
      renderItem: () => {
        throw error;
      },
      search: async () => [],
    };
    menu.providers = [providerView(provider)];

    mount(menu);

    expect(document.body.textContent).toContain('README.md');
    expect(warn).toHaveBeenCalledWith(
      '[WebShell] at mention item render failed',
      error,
    );
    warn.mockRestore();
  });

  // 【補足】inputMode: 'search'（ユーザーが明示的に検索を開いた）ときは検索欄に自動フォーカスすること。
  // フォーカスは setTimeout(0) で遅延実行されるため、偽タイマー（vi.useFakeTimers）で時間を進めて確定させる。
  // 偽タイマーは他のテストに影響しないよう、最後に vi.useRealTimers() で戻す。
  it('focuses search when explicitly requested', () => {
    vi.useFakeTimers();
    mount({ ...itemsMenu(), inputMode: 'search' });

    const input = document.body.querySelector('input')!;
    act(() => {
      vi.runOnlyPendingTimers();
    });

    expect(document.activeElement).toBe(input);
    vi.useRealTimers();
  });

  // 【補足】inputMode: 'context'（挿入済みの参照から再度開いた）ときは、入力欄のフォーカスを奪わないこと。
  // 奪うと、ユーザーが本文入力を続けようとしたときに文字が検索欄に入ってしまう。
  it('does not focus search when reopened from an inserted reference', () => {
    vi.useFakeTimers();
    mount({ ...itemsMenu(), inputMode: 'context' });

    const input = document.body.querySelector('input')!;
    act(() => {
      vi.runOnlyPendingTimers();
    });

    expect(document.activeElement).not.toBe(input);
    vi.useRealTimers();
  });

  // 【補足】日本語・中国語などの IME 変換中のキー操作は無視されること。
  // isComposing === true や keyCode === 229 は「IME が処理中のキー」を示す。変換確定の Enter で
  // 項目を確定してしまう誤動作を防ぐための確認。jsdom の KeyboardEvent ではこれらを指定できないため、
  // Object.defineProperty でプロパティを後付けしている。
  it('lets IME composition keys pass through the item search input', () => {
    const onBack = vi.fn();
    const onAccept = vi.fn();
    const onSelect = vi.fn();
    mount(itemsMenu(), { onBack, onAccept, onSelect });

    const input = document.body.querySelector('input')!;
    const enterEvent = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
    });
    Object.defineProperty(enterEvent, 'isComposing', { value: true });
    const arrowEvent = new KeyboardEvent('keydown', {
      key: 'ArrowDown',
      bubbles: true,
    });
    Object.defineProperty(arrowEvent, 'keyCode', { value: 229 });
    act(() => {
      input.dispatchEvent(enterEvent);
      input.dispatchEvent(arrowEvent);
    });

    expect(onAccept).not.toHaveBeenCalled();
    expect(onBack).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
  });

  // 【補足】ボタンのクリックで操作できること。1 つ目のボタン（戻る）で onBack、2 つ目（先頭の項目）で onAccept(0)。
  it('activates panel buttons from click events', () => {
    const onBack = vi.fn();
    const onAccept = vi.fn();
    mount(itemsMenu(), { onBack, onAccept });

    const buttons = document.body.querySelectorAll('button');
    act(() => {
      buttons[0]?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      buttons[1]?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(onBack).toHaveBeenCalledOnce();
    expect(onAccept).toHaveBeenCalledWith(0);
  });

  // 【補足】パネルの最大高さ（CSS 変数 --at-panel-max-height）の計算を確認する。
  // 計算式は「アンカー上端 − 安全な上端 − 余白 8px」（最大 300px）。安全な上端はホストが CSS 変数
  // --web-shell-popover-safe-top で宣言でき、未宣言なら既定 48px（utils/popoverRoom.ts と AtMentionPanel.tsx 参照）。
  //   - 未宣言: 200 − 48 − 8 = 144px
  //   - '0px' を宣言: 200 − 0 − 8 = 192px（0 を「未宣言」と取り違えて 48 に戻さないことが要点）
  // remeasure() はアンカー位置を差し替えて resize イベントを発火し、requestAnimationFrame 1 回分待って再計測させる。
  it('honours a declared zero popover safe top', async () => {
    mount(categoriesMenu());
    const panel = document.body.querySelector<HTMLElement>('[role="region"]')!;
    const remeasure = async (top: number) => {
      anchor!.getBoundingClientRect = vi.fn(
        () => ({ top, left: 20, width: 400 }) as DOMRect,
      );
      await act(async () => {
        window.dispatchEvent(new Event('resize'));
        await new Promise((resolve) => window.requestAnimationFrame(resolve));
      });
      return panel.style.getPropertyValue('--at-panel-max-height');
    };

    expect(await remeasure(200)).toBe('144px');
    anchor!.style.setProperty('--web-shell-popover-safe-top', '0px');
    expect(await remeasure(200)).toBe('192px');
  });

  // 【補足】検索中（loading: true）で項目が無いときは 'Loading...' を表示すること。
  it('shows loading state', () => {
    mount({ ...itemsMenu(), items: [], loading: true });
    expect(document.body.textContent).toContain('Loading...');
  });

  // 【補足】検索完了で項目が 0 件なら 'No results' を表示すること。
  it('shows empty state', () => {
    mount({ ...itemsMenu(), items: [], loading: false });
    expect(document.body.textContent).toContain('No results');
  });
});
