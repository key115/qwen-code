// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StrictMode, act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { InteractionBlockContext } from '../../interactionBlockContext';
import { immediateClipboardWrite } from '../../test/reactHarness';
import { EnhancedMarkdownTable } from './EnhancedMarkdownTable';
import { getSelectedReplyContent } from '../../utils/selectionClipboard';

// 【補足】このファイルの役割: EnhancedMarkdownTable.tsx（Markdown 内の <table> を
// 並べ替え・フィルター・列のリサイズ/並べ替え/非表示・セル選択と統計・コピー・全画面表示などが
// できるインタラクティブな表に置き換える React コンポーネント）の振る舞いを jsdom 上で検証する。
// 本体は packages/web-shell/client/components/messages/Markdown.tsx から、react-markdown の
// table 要素の置き換えとして使われる。
// テストの基本パターン:
// 1. renderTable()/renderTableContent() で <thead>/<tbody> を子要素として渡して描画する。
// 2. click()/pointerClick()/dragCells() などのヘルパーで DOM イベントを直接 dispatch する。
// 3. aria-label や textContent、className、クリップボードのモック呼び出しで結果を確認する。
// 先頭の `@vitest-environment jsdom` は、このファイルだけブラウザ風の DOM（jsdom）で実行する指定。

// 【補足】React 18+ に「テスト環境なので act() で更新を包む」ことを知らせるグローバルフラグ。
// これがないと act() 使用時に警告が出る。TypeScript では globalThis に無い型なのでキャストしている。
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// 【補足】各テストで描画した React ルートを記録し、afterEach でまとめて unmount/削除するための配列。
const mounted: Array<{
  root: Root;
  container: HTMLElement;
  portalRoot?: HTMLElement;
}> = [];
// 【補足】document.hidden と document.elementFromPoint は一部テストで差し替えるため、
// 元のプロパティ記述子（property descriptor）を保存しておき afterEach で復元する。
const originalDocumentHidden = Object.getOwnPropertyDescriptor(
  document,
  'hidden',
);
const originalElementFromPoint = document.elementFromPoint;
// 【補足】列の並べ替えドラッグで dataTransfer に載せる独自 MIME タイプ。
// 本体側と同じ値で、偽装ペイロードのテスト（dropForgedColumn）にも使う。
const COLUMN_DRAG_MIME = 'application/x-qwen-web-shell-table-column';

// 【補足】テスト間で状態が漏れないよう、描画物の破棄・モック/タイマーの復元・
// テキスト選択の解除・差し替えた document プロパティの復元を毎回行う。
afterEach(() => {
  for (const { root, container, portalRoot } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
    portalRoot?.remove();
  }
  vi.restoreAllMocks();
  vi.useRealTimers();
  document.getSelection()?.removeAllRanges();
  if (originalDocumentHidden) {
    Object.defineProperty(document, 'hidden', originalDocumentHidden);
  } else {
    Reflect.deleteProperty(document, 'hidden');
  }
  if (originalElementFromPoint) {
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: originalElementFromPoint,
    });
  } else {
    Reflect.deleteProperty(document, 'elementFromPoint');
  }
});

// 【補足】テーブルを描画する基本ヘルパー。実アプリと同じく「アプリのルート」と
// 「ポータルルート（ダイアログやメニューの描画先）」を別々に用意し、
// WebShellPortalRootContext と I18nProvider（言語切り替え）で包んで EnhancedMarkdownTable を描画する。
// fallback は表として扱えない場合（巨大すぎる表など）に代わりに表示される要素。
// options.shadowPortal が true のときはポータルルートを Shadow DOM の中に置き、
// Shadow DOM 埋め込み時の挙動を再現する。
function renderTableContent(
  children: ReactNode,
  language: WebShellLanguage = 'en',
  fallback?: ReactNode,
  options?: { shadowPortal?: boolean },
): HTMLElement {
  const container = document.createElement('div');
  const appRoot = document.createElement('div');
  appRoot.dataset.webShellAppRoot = '';
  const portalRoot = document.createElement('div');
  portalRoot.dataset.webShellPortalRoot = '';
  portalRoot.dataset.webShellShadcn = '';
  document.body.appendChild(container);
  if (options?.shadowPortal) {
    // `shadowDom: true` resolves to `portals: true`, and App.tsx then appends
    // the portal root to `host.attachShadow(...)` instead of the app tree.
    // 日本語
    // `shadowDom: true` は `portals: true` として扱われ、App.tsx はポータルルートを
    // アプリのツリーではなく `host.attachShadow(...)` の中に追加する。ここではその構成を再現している。
    const host = document.createElement('div');
    container.append(appRoot, host);
    host.attachShadow({ mode: 'open' }).appendChild(portalRoot);
  } else {
    container.append(appRoot, portalRoot);
  }
  const root = createRoot(appRoot);
  act(() => {
    root.render(
      <WebShellPortalRootContext.Provider value={portalRoot}>
        <I18nProvider language={language}>
          <EnhancedMarkdownTable fallback={fallback}>
            {children}
          </EnhancedMarkdownTable>
        </I18nProvider>
      </WebShellPortalRootContext.Provider>,
    );
  });
  mounted.push({ root, container, portalRoot });
  return container;
}

// 【補足】Team/Score の 2 列 × 3 行（Alpha=10, Beta=2, Gamma=30）の標準テーブルを描画する。
// 数値ソートが文字列ソート（"10" < "2"）と区別できる値になっている。
function renderTable(
  language: WebShellLanguage = 'en',
  options?: { shadowPortal?: boolean },
): HTMLElement {
  return renderTableContent(
    [
      <thead key="head">
        <tr>
          <th>Team</th>
          <th>Score</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>Alpha</td>
          <td>10</td>
        </tr>
        <tr>
          <td>Beta</td>
          <td>2</td>
        </tr>
        <tr>
          <td>Gamma</td>
          <td>30</td>
        </tr>
      </tbody>,
    ],
    language,
    undefined,
    options,
  );
}

// 【補足】Team/Region/Score の 3 列テーブル。列の並べ替え・非表示や先頭列固定のテストに使う。
function renderWideTable(): HTMLElement {
  return renderTableContent([
    <thead key="head">
      <tr>
        <th>Team</th>
        <th>Region</th>
        <th>Score</th>
      </tr>
    </thead>,
    <tbody key="body">
      <tr>
        <td>Alpha</td>
        <td>US</td>
        <td>10</td>
      </tr>
      <tr>
        <td>Beta</td>
        <td>EMEA</td>
        <td>2</td>
      </tr>
    </tbody>,
  ]);
}

function click(el: Element): void {
  act(() => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

// 【補足】Radix UI のメニュー類は click ではなく pointerdown で開くため、
// pointerdown → pointerup → click の順に発火させて実際のクリックを模倣する。
function pointerClick(el: Element): void {
  act(() => {
    el.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
    );
    el.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

function menuItem(container: HTMLElement, text: string): HTMLElement {
  const el = [
    ...container.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ].find((item) => item.textContent === text);
  expect(el).toBeDefined();
  return el!;
}

// 【補足】ツールバーの Copy メニューを開き「Copy text」を選ぶ。メニュー項目は複数描画され得るので
// 最後（最新）のものを使い、mousedown → click の順で選択する。
function copyTableText(container: HTMLElement): void {
  pointerClick(button(container, 'Copy'));
  const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    .filter((menuItem) => menuItem.textContent === 'Copy text')
    .at(-1);
  expect(item).toBeDefined();
  act(() => {
    item!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  });
  click(item!);
}

function doubleClick(el: Element): void {
  act(() => {
    el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
  });
}

// 【補足】右クリック（contextmenu イベント）を発火し、defaultPrevented を確認できるようイベントを返す。
function rightClick(el: Element): MouseEvent {
  const event = new MouseEvent('contextmenu', {
    bubbles: true,
    cancelable: true,
    button: 2,
    clientX: 120,
    clientY: 80,
  });
  act(() => {
    el.dispatchEvent(event);
  });
  return event;
}

// 【補足】列見出しを右クリックして列メニューを開く。先頭の th は行詳細ボタン用の
// アクション列なので slice(1) で除外している（dataCell/columnGroup も同様）。
function openColumnMenu(container: HTMLElement, columnLabel: string): void {
  const header = [...container.querySelectorAll<HTMLTableCellElement>('th')]
    .slice(1)
    .find((cell) => cell.textContent?.includes(columnLabel));
  expect(header).not.toBeNull();
  rightClick(header!);
}

function freezeFirstColumn(
  container: HTMLElement,
  firstColumnLabel = 'Team',
): void {
  openColumnMenu(container, firstColumnLabel);
  click(textButton(container, 'Freeze first column'));
}

// 【補足】React の制御コンポーネントは input.value を直接代入しても変更を検知しないため、
// HTMLInputElement.prototype のネイティブ setter で値を設定してから input イベントを発火する定番の手法。
function inputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    'value',
  )?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function selectValue(trigger: HTMLElement, value: string): void {
  pointerClick(trigger);
  const option = document.querySelector<HTMLElement>(
    `[role="menuitemradio"][data-value="${value}"]`,
  );
  expect(option).not.toBeNull();
  click(option!);
}

function selectDensity(container: HTMLElement, value: string): void {
  pointerClick(button(container, 'Table density'));
  const option = document.querySelector<HTMLElement>(
    `[role="menuitemradio"][data-value="${value}"]`,
  );
  expect(option).not.toBeNull();
  click(option!);
}

// 【補足】データ行（td が 2 つ以上 = 行詳細パネルの行を除く）のセル文字列を "|" で連結して返す。
// 並べ替え・フィルター結果の確認に使う。
function rowTexts(container: HTMLElement): string[] {
  return [...container.querySelectorAll('tbody tr')]
    .filter((row) => row.querySelectorAll('td').length > 1)
    .map((row) =>
      [...row.querySelectorAll('td')]
        .slice(1)
        .map((cell) => cell.textContent ?? '')
        .join('|'),
    );
}

function textButton(container: HTMLElement, text: string): HTMLButtonElement {
  const el = [...container.querySelectorAll('button')].find(
    (button) => button.textContent === text,
  );
  expect(el).not.toBeNull();
  return el!;
}

// 【補足】「Custom columns」パネル（表示列・行詳細の項目・並び順を設定する UI）を開く。
// 既に開いていれば何もしない。customColumnCheckbox はそのパネル内のチェックボックスを
// 'table'（表の列）/'details'（行詳細の項目）のどちらかの区分で取得する。
function openCustomColumns(container: HTMLElement): void {
  if (container.textContent?.includes('Columns shown in the table')) return;
  click(textButton(container, 'Custom columns'));
  expect(container.textContent).toContain('Columns shown in the table');
}

function customColumnCheckbox(
  container: HTMLElement,
  columnLabel: string,
  section: 'table' | 'details' = 'table',
): HTMLButtonElement {
  openCustomColumns(container);
  const labels = [
    ...container.querySelectorAll<HTMLLabelElement>('label'),
  ].filter((label) => label.textContent === columnLabel);
  const label = labels[section === 'table' ? 0 : 1];
  expect(label).toBeDefined();
  const checkbox = document.getElementById(label!.htmlFor);
  expect(checkbox).not.toBeNull();
  return checkbox as HTMLButtonElement;
}

function toggleTableColumn(container: HTMLElement, columnLabel: string): void {
  click(customColumnCheckbox(container, columnLabel));
}

function toggleDetailColumn(container: HTMLElement, columnLabel: string): void {
  click(customColumnCheckbox(container, columnLabel, 'details'));
}

function cellDialog(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[role="dialog"]');
}

// 【補足】shadowPortal: true で描画した場合に、Shadow DOM 内のポータルルートを取り出す。
function shadowPortalRoot(container: HTMLElement): HTMLElement {
  const host = [...container.children].find((child) => child.shadowRoot);
  expect(host).not.toBeUndefined();
  const portalRoot = host!.shadowRoot!.querySelector<HTMLElement>(
    '[data-web-shell-portal-root]',
  );
  expect(portalRoot).not.toBeNull();
  return portalRoot!;
}

// 【補足】navigator.clipboard.writeText のモック 3 種:
// - mockClipboard: 即座に成功する
// - mockClipboardRejecting: 失敗（reject）する → コピー失敗時の表示確認用
// - mockClipboardDelayed: resolveCopy() を呼ぶまで完了しない → 完了前に表が変わった場合の確認用
// jsdom には clipboard API が無いため Object.defineProperty で差し込む。
function mockClipboard() {
  const writeText = vi.fn(() => immediateClipboardWrite());
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });
  return writeText;
}

function mockClipboardRejecting() {
  const writeText = vi.fn(() => Promise.reject(new Error('copy failed')));
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });
  return writeText;
}

function mockClipboardDelayed() {
  let resolveCopy: (() => void) | undefined;
  const writeText = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        resolveCopy = resolve;
      }),
  );
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });
  return {
    writeText,
    resolveCopy: () => {
      expect(resolveCopy).toBeDefined();
      resolveCopy?.();
    },
  };
}

function button(container: HTMLElement, label: string): HTMLButtonElement {
  const el = container.querySelector<HTMLButtonElement>(
    `button[aria-label="${label}"]`,
  );
  expect(el).not.toBeNull();
  return el!;
}

// 【補足】dataRows/dataCell/columnGroup は、行詳細パネル行や先頭のアクション列を除いた
// 「見えているデータ」の行・セル・<col> を取得する。visibleColumnIndex は表示中の列の位置（0 始まり）。
function dataRows(container: HTMLElement): HTMLTableRowElement[] {
  return [
    ...container.querySelectorAll<HTMLTableRowElement>('tbody tr'),
  ].filter((row) => row.querySelectorAll('td').length > 1);
}

function dataCell(
  container: HTMLElement,
  rowIndex: number,
  visibleColumnIndex: number,
): HTMLTableCellElement {
  const row = dataRows(container)[rowIndex];
  expect(row).toBeDefined();
  const cell = [...row!.querySelectorAll<HTMLTableCellElement>('td')].slice(1)[
    visibleColumnIndex
  ];
  expect(cell).toBeDefined();
  return cell!;
}

function columnGroup(
  container: HTMLElement,
  visibleColumnIndex: number,
): HTMLColElement {
  const col = [...container.querySelectorAll<HTMLColElement>('col')].slice(1)[
    visibleColumnIndex
  ];
  expect(col).toBeDefined();
  return col!;
}

// 【補足】マウスでセル範囲を選択する操作を再現する: from で mousedown → to へ移動
// （mouseout/mouseover）→ window で mouseup。
function dragCells(from: Element, to: Element): void {
  act(() => {
    from.dispatchEvent(
      new MouseEvent('mousedown', { bubbles: true, button: 0 }),
    );
    from.dispatchEvent(
      new MouseEvent('mouseout', { bubbles: true, relatedTarget: to }),
    );
    to.dispatchEvent(
      new MouseEvent('mouseover', { bubbles: true, relatedTarget: from }),
    );
    window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  });
}

// 【補足】copy イベント（Ctrl+C 相当）を発火する。jsdom の Event には clipboardData が無いので
// setData をモックした clipboardData を付け、コンポーネントが何を書き込んだか検証できるようにする。
function dispatchCopy(target: Element) {
  const setData = vi.fn();
  const event = new Event('copy', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', {
    value: { setData },
  });
  act(() => {
    target.dispatchEvent(event);
  });
  return { event, setData };
}

// 【補足】HTML5 ドラッグ&ドロップ（dragstart → dragover → drop → dragend）を再現する。
// jsdom には DataTransfer が無いため、Map で中身を保持する簡易オブジェクトを自作して渡している。
// dragColumn は Custom columns パネル内の「Move ○○」ボタン同士でドラッグして列順を変える。
function dragColumnElements(from: Element, to: Element): void {
  const data = new Map<string, string>();
  const dataTransfer = {
    dropEffect: '',
    effectAllowed: '',
    get types() {
      return [...data.keys()];
    },
    setData: vi.fn((type: string, value: string) => data.set(type, value)),
    getData: vi.fn((type: string) => data.get(type) ?? ''),
  };
  act(() => {
    from.dispatchEvent(
      Object.assign(new Event('dragstart', { bubbles: true }), {
        dataTransfer,
      }),
    );
    to.dispatchEvent(
      Object.assign(
        new Event('dragover', { bubbles: true, cancelable: true }),
        {
          dataTransfer,
        },
      ),
    );
    to.dispatchEvent(
      Object.assign(new Event('drop', { bubbles: true, cancelable: true }), {
        dataTransfer,
      }),
    );
    from.dispatchEvent(new Event('dragend', { bubbles: true }));
  });
}

function dragColumn(
  container: HTMLElement,
  fromLabel: string,
  toLabel: string,
): void {
  openCustomColumns(container);
  dragColumnElements(button(container, fromLabel), button(container, toLabel));
}

// 【補足】外部（別アプリ等）からのドロップを再現する。列ドラッグ用 MIME を持たない
// text/plain だけのデータなので、コンポーネントは無視すべき。
function dropExternalColumn(container: HTMLElement, toLabel: string): void {
  openCustomColumns(container);
  const dataTransfer = {
    dropEffect: '',
    effectAllowed: '',
    types: ['text/plain'],
    setData: vi.fn(),
    getData: vi.fn(() => ''),
  };
  const to = button(container, toLabel);
  act(() => {
    to.dispatchEvent(
      Object.assign(
        new Event('dragover', { bubbles: true, cancelable: true }),
        {
          dataTransfer,
        },
      ),
    );
    to.dispatchEvent(
      Object.assign(new Event('drop', { bubbles: true, cancelable: true }), {
        dataTransfer,
      }),
    );
  });
}

// 【補足】dragstart を経ずに、列ドラッグ用 MIME を持つ偽装データ（列 index '2'）だけをドロップする。
// このコンポーネント内で始まったドラッグでなければ無視されることを確かめるために使う。
function dropForgedColumn(container: HTMLElement, toLabel: string): void {
  openCustomColumns(container);
  const dataTransfer = {
    dropEffect: '',
    effectAllowed: '',
    types: [COLUMN_DRAG_MIME],
    setData: vi.fn(),
    getData: vi.fn(() => '2'),
  };
  const to = button(container, toLabel);
  act(() => {
    to.dispatchEvent(
      Object.assign(
        new Event('dragover', { bubbles: true, cancelable: true }),
        {
          dataTransfer,
        },
      ),
    );
    to.dispatchEvent(
      Object.assign(new Event('drop', { bubbles: true, cancelable: true }), {
        dataTransfer,
      }),
    );
  });
}

// 【補足】jsdom には TouchEvent が無いため、通常の Event に touches/changedTouches を後付けして
// タッチ操作を模倣する。
function touchEvent(
  type: string,
  touches: Array<Pick<Touch, 'clientX' | 'clientY'>>,
): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'touches', { value: touches });
  Object.defineProperty(event, 'changedTouches', { value: touches });
  return event;
}

// 【補足】EnhancedMarkdownTable の主要機能（全画面・ソート・フィルター・セル詳細ダイアログ・
// コピー・列操作・選択統計・フォールバック表示・多言語化）を網羅的に検証するテスト群。
describe('EnhancedMarkdownTable', () => {
  // 【補足】保存済みスクロール位置が無いマウント時に scrollTop/scrollLeft へ書き込まないことを確認する。
  // 不要な書き込みはレイアウト計算やチャット画面のスクロールのぶれを招くため。
  it('avoids scroll writes when mounting a table without a saved position', () => {
    const setScrollTop = vi.spyOn(Element.prototype, 'scrollTop', 'set');
    const setScrollLeft = vi.spyOn(Element.prototype, 'scrollLeft', 'set');
    const container = renderTable();
    const scroller = container.querySelector<HTMLElement>('[tabindex="0"]')!;
    expect(scroller).not.toBeNull();
    expect(setScrollTop.mock.contexts).not.toContain(scroller);
    expect(setScrollLeft.mock.contexts).not.toContain(scroller);
  });

  // 【補足】全画面（ポータル上のダイアログ）に切り替えても、ソート・表示密度・開いた行詳細・
  // スクロール位置が引き継がれ、全画面を閉じると元の表に戻って Fullscreen ボタンにフォーカスが戻ることを確認する。
  // 表は常に 1 つだけ描画される（複製されない）ことも検証している。
  it('preserves table state and scroll position through fullscreen and restores focus', async () => {
    const container = renderTable();
    click(button(container, 'Sort by Score'));
    selectDensity(container, 'compact');
    click(button(container, 'View details for row 1'));
    const scroller = container.querySelector<HTMLElement>('[tabindex="0"]')!;
    scroller.scrollTop = 80;
    scroller.scrollLeft = 120;
    click(button(container, 'Fullscreen'));

    const dialog = container.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.closest('[data-web-shell-portal-root]')).not.toBeNull();
    expect(container.querySelectorAll('table')).toHaveLength(1);
    expect(button(dialog, 'Sort by Score, ascending')).toBeTruthy();
    expect(button(dialog, 'Table density').textContent).toContain('Compact');
    expect(dialog.textContent).toContain('Row details');
    const fullscreenScroller =
      dialog.querySelector<HTMLElement>('[tabindex="0"]')!;
    expect(fullscreenScroller.scrollTop).toBe(80);
    expect(fullscreenScroller.scrollLeft).toBe(120);
    fullscreenScroller.scrollTop = 160;
    click(button(dialog, 'Exit fullscreen'));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(button(container, 'Sort by Score, ascending')).toBeTruthy();
    expect(button(container, 'Table density').textContent).toContain('Compact');
    expect(container.textContent).toContain('Row details');
    expect(
      container.querySelector<HTMLElement>('[tabindex="0"]')!.scrollTop,
    ).toBe(160);
    expect(
      container.querySelector<HTMLElement>('[tabindex="0"]')!.scrollLeft,
    ).toBe(120);
    expect(document.activeElement).toBe(button(container, 'Fullscreen'));
  });

  // 【補足】Escape キーは「内側から順に」閉じること: セル詳細ダイアログ → 列メニュー → 全画面、の順。
  // 1 回の Escape で全画面まで閉じてしまわないことを確認する。
  it('dismisses nested cell details and column menus before exiting fullscreen', () => {
    const container = renderTable();
    const escape = () =>
      act(() => {
        document.dispatchEvent(
          new KeyboardEvent('keydown', {
            bubbles: true,
            cancelable: true,
            key: 'Escape',
          }),
        );
      });
    click(button(container, 'Fullscreen'));
    doubleClick(dataCell(container, 0, 0));
    expect(container.querySelectorAll('[role="dialog"]')).toHaveLength(2);
    escape();
    expect(container.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    expect(button(container, 'Exit fullscreen')).toBeTruthy();

    openColumnMenu(container, 'Team');
    expect(container.querySelector('[role="menu"]')).not.toBeNull();
    escape();
    expect(container.querySelector('[role="menu"]')).toBeNull();
    expect(button(container, 'Exit fullscreen')).toBeTruthy();
    escape();
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  // 【補足】Shadow DOM 構成（中国語 UI）でも全画面ダイアログが Shadow DOM 内のポータルに描画され、
  // その中でセル選択ができ、閉じると元の表に戻ることを確認する。
  it('uses the scoped shadow portal for fullscreen', () => {
    const container = renderTable('zh-CN', { shadowPortal: true });
    click(button(container, '全屏'));
    const portalRoot = shadowPortalRoot(container);
    expect(portalRoot.querySelector('[role="dialog"] table')).not.toBeNull();
    expect(container.querySelector('table')).toBeNull();
    const cell = dataCell(portalRoot, 0, 0);
    dragCells(cell, cell);
    act(() => {
      cell.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, composed: true }),
      );
      window.dispatchEvent(new MouseEvent('mouseup'));
    });
    expect(cell.className).toContain('selectedCell');
    click(button(portalRoot, '退出全屏'));
    expect(portalRoot.querySelector('[role="dialog"]')).toBeNull();
    expect(container.querySelector('table')).not.toBeNull();
  });

  // 【補足】全画面中は InteractionBlockContext 経由でチャット側の操作をブロックし（register が呼ばれる）、
  // コンポーネントがアンマウントされたら release でブロックを解除することを確認する。
  // 解除漏れがあるとチャット入力が操作不能のまま残ってしまう。
  it('blocks chat interactions during fullscreen and releases on unmount', () => {
    const release = vi.fn();
    const register = vi.fn(() => release);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() =>
      root.render(
        <InteractionBlockContext.Provider value={register}>
          <I18nProvider language="en">
            <EnhancedMarkdownTable>
              <thead>
                <tr>
                  <th>Team</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>Alpha</td>
                </tr>
              </tbody>
            </EnhancedMarkdownTable>
          </I18nProvider>
        </InteractionBlockContext.Provider>,
      ),
    );
    click(button(container, 'Fullscreen'));
    expect(register).toHaveBeenCalledTimes(1);
    expect(release).not.toHaveBeenCalled();
    act(() => root.render(null));
    expect(release).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  // 【補足】Shadow DOM 内ではタッチ位置からセルを特定する elementFromPoint を document ではなく
  // ShadowRoot に対して呼ぶ必要がある。そのモックが呼ばれ、ドラッグ先までが選択されることを確認する。
  it('hit-tests touch selection inside the fullscreen shadow root', () => {
    const container = renderTable('en', { shadowPortal: true });
    click(button(container, 'Fullscreen'));
    const portalRoot = shadowPortalRoot(container);
    const first = dataCell(portalRoot, 0, 0);
    const last = dataCell(portalRoot, 1, 1);
    const elementFromPoint = vi.fn(() => last);
    Object.defineProperty(portalRoot.getRootNode(), 'elementFromPoint', {
      configurable: true,
      value: elementFromPoint,
    });
    act(() => {
      first.dispatchEvent(
        touchEvent('touchstart', [{ clientX: 10, clientY: 10 }]),
      );
      first.dispatchEvent(
        touchEvent('touchmove', [{ clientX: 20, clientY: 20 }]),
      );
      first.dispatchEvent(touchEvent('touchend', []));
    });
    expect(elementFromPoint).toHaveBeenCalledWith(20, 20);
    expect(last.className).toContain('selectedCell');
    expect(portalRoot.textContent).toContain('Selected 4');
  });

  // 【補足】Shadow DOM 内の全画面でセル詳細を閉じたとき、フォーカスが全画面の表スクロール領域に戻ることを確認する。
  // Shadow DOM では document.activeElement ではなく ShadowRoot.activeElement で判定する。
  it('restores the fullscreen scroller focus after closing shadow cell details', async () => {
    const container = renderTable('en', { shadowPortal: true });
    click(button(container, 'Fullscreen'));
    const portalRoot = shadowPortalRoot(container);
    const root = portalRoot.getRootNode() as ShadowRoot;
    const scroller = portalRoot.querySelector<HTMLElement>('[tabindex="0"]')!;
    act(() => scroller.focus());
    doubleClick(dataCell(portalRoot, 0, 0));
    expect(portalRoot.querySelectorAll('[role="dialog"]')).toHaveLength(2);
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          cancelable: true,
          key: 'Escape',
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(portalRoot.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    expect(root.activeElement).toBe(scroller);
  });

  // 【補足】列見出しのクリックで数値列が「数値として」昇順/降順にソートされることを確認する。
  it('sorts numeric columns from header clicks', () => {
    const container = renderTable();

    click(button(container, 'Sort by Score'));
    expect(rowTexts(container)).toEqual(['Beta|2', 'Alpha|10', 'Gamma|30']);
    expect(button(container, 'Sort by Score, ascending')).toBeDefined();
    expect(
      button(container, 'Sort by Score, ascending')
        .closest('th')
        ?.getAttribute('aria-sort'),
    ).toBe('ascending');

    click(button(container, 'Sort by Score, ascending'));
    expect(rowTexts(container)).toEqual(['Gamma|30', 'Alpha|10', 'Beta|2']);
    expect(button(container, 'Sort by Score, descending')).toBeDefined();
    expect(
      button(container, 'Sort by Score, descending')
        .closest('th')
        ?.getAttribute('aria-sort'),
    ).toBe('descending');

    click(button(container, 'Sort by Score, descending'));
    expect(rowTexts(container)).toEqual(['Alpha|10', 'Beta|2', 'Gamma|30']);
    expect(button(container, 'Sort by Score')).toBeDefined();
  });

  // 【補足】ソートアイコンは 1 つだけで、クリックのたびに data-sort-direction が none → asc → desc → none と循環することを確認する。
  it('uses one sort icon and marks the active direction', () => {
    const container = renderTable();
    const trigger = () =>
      container.querySelector<HTMLButtonElement>(
        'button[aria-label^="Sort by Score"]',
      )!;

    expect(trigger().querySelectorAll('svg')).toHaveLength(1);
    expect(trigger().getAttribute('data-sort-direction')).toBe('none');

    click(button(container, 'Sort by Score'));
    expect(trigger().querySelectorAll('svg')).toHaveLength(1);
    expect(trigger().getAttribute('data-sort-direction')).toBe('asc');

    click(button(container, 'Sort by Score, ascending'));
    expect(trigger().querySelectorAll('svg')).toHaveLength(1);
    expect(trigger().getAttribute('data-sort-direction')).toBe('desc');

    click(button(container, 'Sort by Score, descending'));
    expect(trigger().getAttribute('data-sort-direction')).toBe('none');
  });

  // 【補足】列の値一覧メニュー（検索ボックス付き）から値を選んで行を絞り込めることを確認する。
  it('filters rows from a column value menu', () => {
    const container = renderTable();

    click(button(container, 'Filter Team'));
    const search = container.querySelector<HTMLInputElement>(
      'input[name="markdown-table-option-search-0"]',
    );
    expect(search?.placeholder).toBe('Search filter values');
    expect(container.textContent).toContain('Select current results');

    const beta = container.querySelector<HTMLElement>(
      '[data-name="markdown-table-filter-option-0-1"]',
    );
    expect(beta).not.toBeNull();
    click(beta!);
    click(
      [...container.querySelectorAll('button')].find(
        (el) => el.textContent === 'Confirm',
      )!,
    );

    expect(rowTexts(container)).toEqual(['Alpha|10', 'Gamma|30']);
    expect(container.textContent).toContain('2/3 rows');

    dragCells(dataCell(container, 0, 1), dataCell(container, 1, 1));
    expect(container.textContent).toContain('Selected 2');
    expect(container.textContent).toContain('Numeric 2');
    expect(container.textContent).toContain('Sum 40');
    expect(container.textContent).toContain('Average 20');
    expect(container.textContent).toContain('Min 10');
    expect(container.textContent).toContain('Max 30');
  });

  // 【補足】フィルターのポップオーバーや演算子メニューが、アプリツリーではなく
  // Web Shell のポータルルートに描画されることを確認する（テーマやスコープ付き CSS を効かせるため）。
  it('mounts filter overlays in the Web Shell portal root', () => {
    const container = renderTable();
    const portalRoot = container.querySelector<HTMLElement>(
      '[data-web-shell-portal-root]',
    );
    const appRoot = container.querySelector<HTMLElement>(
      '[data-web-shell-app-root]',
    );

    click(button(container, 'Filter Team'));
    const popover = portalRoot?.querySelector<HTMLElement>(
      '[data-slot="popover-content"]',
    );
    expect(popover).not.toBeNull();
    expect(appRoot?.contains(popover)).toBe(false);
    expect(document.body.style.pointerEvents).not.toBe('none');

    pointerClick(
      container.querySelector<HTMLElement>(
        '[data-name="markdown-table-text-operator-0"]',
      )!,
    );
    const operatorMenu = portalRoot?.querySelector<HTMLElement>(
      '[data-slot="dropdown-menu-content"]',
    );
    expect(operatorMenu).not.toBeNull();
    expect(operatorMenu?.className).toContain('web-shell-popover-z-index');
    expect(operatorMenu?.dataset.markdownTableFilterOwner).toBe(
      popover?.dataset.markdownTableFilterOwner,
    );
  });

  // 【補足】it.each は同じテストを引数を変えて複数回実行する（JUnit の @ParameterizedTest に相当）。
  it.each([
    ['Team', 'text', '0'],
    ['Score', 'number', '1'],
  ])(
    'opens the %s filter operators without locking the page',
    (column, kind, index) => {
      const container = renderTable();
      click(button(container, `Filter ${column}`));

      pointerClick(
        container.querySelector<HTMLElement>(
          `[data-name="markdown-table-${kind}-operator-${index}"]`,
        )!,
      );

      expect(document.querySelector('[role="menuitemradio"]')).not.toBeNull();
      expect(document.body.style.pointerEvents).not.toBe('none');
      expect(document.body.hasAttribute('data-scroll-locked')).toBe(false);
      expect(container.textContent).toContain('Custom filter');
    },
  );

  // 【補足】数値のカスタムフィルター（比較演算子 + 値）が適用されることを確認する。
  it('applies a custom number filter', () => {
    const container = renderTable();

    click(button(container, 'Filter Score'));
    const numberFilter = container.querySelector<HTMLInputElement>(
      'input[name="markdown-table-number-filter-1"]',
    );
    expect(numberFilter).not.toBeNull();
    inputValue(numberFilter!, '10');
    click(textButton(container, 'Confirm'));

    expect(rowTexts(container)).toEqual(['Gamma|30']);
    expect(container.textContent).toContain('1/3 rows');
  });

  it.each<[string, string[]]>([
    ['gte', ['Alpha|10', 'Gamma|30']],
    ['lt', ['Beta|2']],
    ['lte', ['Alpha|10', 'Beta|2']],
  ])('applies the %s number filter operator', (operator, expectedRows) => {
    const container = renderTable();

    click(button(container, 'Filter Score'));
    selectValue(
      container.querySelector<HTMLElement>(
        '[data-name="markdown-table-number-operator-1"]',
      )!,
      operator,
    );
    inputValue(
      container.querySelector<HTMLInputElement>(
        'input[name="markdown-table-number-filter-1"]',
      )!,
      '10',
    );
    click(textButton(container, 'Confirm'));

    expect(rowTexts(container)).toEqual(expectedRows);
  });

  // 【補足】テキストフィルターの各演算子（含む/等しい等）とリセットの動作を確認する。
  it('applies text filter operators and reset', () => {
    const container = renderTable();

    click(button(container, 'Filter Team'));
    expect(
      container.querySelector<HTMLInputElement>(
        'input[name="markdown-table-option-search-0"]',
      ),
    ).toBe(document.activeElement);
    selectValue(
      container.querySelector<HTMLElement>(
        '[data-name="markdown-table-text-operator-0"]',
      )!,
      'equals',
    );
    inputValue(
      container.querySelector<HTMLInputElement>(
        'input[name="markdown-table-text-filter-0"]',
      )!,
      'Alpha',
    );
    click(textButton(container, 'Confirm'));
    expect(rowTexts(container)).toEqual(['Alpha|10']);

    click(button(container, 'Filter Team'));
    click(textButton(container, 'Reset'));
    expect(rowTexts(container)).toEqual(['Alpha|10', 'Beta|2', 'Gamma|30']);

    click(button(container, 'Filter Team'));
    selectValue(
      container.querySelector<HTMLElement>(
        '[data-name="markdown-table-text-operator-0"]',
      )!,
      'startsWith',
    );
    inputValue(
      container.querySelector<HTMLInputElement>(
        'input[name="markdown-table-text-filter-0"]',
      )!,
      'Ga',
    );
    click(textButton(container, 'Confirm'));
    expect(rowTexts(container)).toEqual(['Gamma|30']);

    click(button(container, 'Filter Team'));
    click(textButton(container, 'Reset'));
    click(button(container, 'Filter Team'));
    selectValue(
      container.querySelector<HTMLElement>(
        '[data-name="markdown-table-text-operator-0"]',
      )!,
      'endsWith',
    );
    inputValue(
      container.querySelector<HTMLInputElement>(
        'input[name="markdown-table-text-filter-0"]',
      )!,
      'ta',
    );
    click(textButton(container, 'Confirm'));
    expect(rowTexts(container)).toEqual(['Beta|2']);

    click(button(container, 'Filter Team'));
    click(textButton(container, 'Reset'));
    click(button(container, 'Filter Team'));
    selectValue(
      container.querySelector<HTMLElement>(
        '[data-name="markdown-table-text-operator-0"]',
      )!,
      'notEquals',
    );
    inputValue(
      container.querySelector<HTMLInputElement>(
        'input[name="markdown-table-text-filter-0"]',
      )!,
      'Beta',
    );
    click(textButton(container, 'Confirm'));
    expect(rowTexts(container)).toEqual(['Alpha|10', 'Gamma|30']);
  });

  // 【補足】「範囲内（between）」の数値フィルターを確認する。
  it('applies a between number filter', () => {
    const container = renderTable();

    click(button(container, 'Filter Score'));
    selectValue(
      container.querySelector<HTMLElement>(
        '[data-name="markdown-table-number-operator-1"]',
      )!,
      'between',
    );
    inputValue(
      container.querySelector<HTMLInputElement>(
        'input[name="markdown-table-number-filter-1"]',
      )!,
      '10',
    );
    inputValue(
      container.querySelector<HTMLInputElement>(
        'input[name="markdown-table-number-filter-to-1"]',
      )!,
      '2',
    );
    click(textButton(container, 'Confirm'));

    expect(rowTexts(container)).toEqual(['Alpha|10', 'Beta|2']);
  });

  // 【補足】".5" のような先頭ゼロ省略の小数も数値として正しくソートされることを確認する。
  it('sorts decimal values without leading zero numerically', () => {
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Value</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>.5</td>
        </tr>
        <tr>
          <td>-.75</td>
        </tr>
        <tr>
          <td>.123</td>
        </tr>
      </tbody>,
    ]);

    click(button(container, 'Sort by Value'));
    expect(rowTexts(container)).toEqual(['-.75', '.123', '.5']);
  });

  // 【補足】"$1,200" のような通貨表記も数値としてソートされることを確認する。
  it('sorts currency values numerically', () => {
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Amount</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>$100</td>
        </tr>
        <tr>
          <td>$20</td>
        </tr>
        <tr>
          <td>$3</td>
        </tr>
      </tbody>,
    ]);

    click(button(container, 'Sort by Amount'));
    expect(rowTexts(container)).toEqual(['$3', '$20', '$100']);
  });

  // 【補足】"25%" のようなパーセント値は 0.25 として比較・フィルターされることを確認する。
  it('filters percentage values as fractions', () => {
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Ratio</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>40%</td>
        </tr>
        <tr>
          <td>0.5</td>
        </tr>
        <tr>
          <td>75%</td>
        </tr>
      </tbody>,
    ]);

    click(button(container, 'Filter Ratio'));
    inputValue(
      container.querySelector<HTMLInputElement>(
        'input[name="markdown-table-number-filter-0"]',
      )!,
      '.45',
    );
    click(textButton(container, 'Confirm'));

    expect(rowTexts(container)).toEqual(['0.5', '75%']);
  });

  // 【補足】Markdown の列揃え（text-align）は表のセルには反映されるが、行詳細パネルには持ち込まないことを確認する。
  it('preserves source alignment without applying it to row details', () => {
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th style={{ textAlign: 'right' }}>Amount</th>
          <th style={{ textAlign: 'center' }}>Status</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td style={{ textAlign: 'right' }}>$10</td>
          <td style={{ textAlign: 'center' }}>Done</td>
        </tr>
      </tbody>,
    ]);

    const headerCells = [
      ...container.querySelectorAll<HTMLTableCellElement>('thead th'),
    ].slice(1);
    expect(headerCells[0]?.style.textAlign).toBe('right');
    expect(headerCells[1]?.style.textAlign).toBe('center');
    expect(dataCell(container, 0, 0).style.textAlign).toBe('right');
    expect(dataCell(container, 0, 1).style.textAlign).toBe('center');

    click(button(container, 'View details for row 1'));
    const detailPanel = container.querySelector<HTMLElement>(
      '[class*="detailPanel"]',
    );
    expect(detailPanel).not.toBeNull();
    const detailElements = [
      ...detailPanel!.querySelectorAll<HTMLElement>('div'),
    ];
    expect(
      detailElements.find((element) => element.textContent === '$10')?.style
        .textAlign,
    ).toBe('');
    expect(
      detailElements.find((element) => element.textContent === 'Done')?.style
        .textAlign,
    ).toBe('');
  });

  // 【補足】セルのダブルクリックで、値を選択・コピーできるダイアログが開くことを確認する。
  it('opens a selectable cell value dialog on double click', () => {
    const container = renderTable();

    doubleClick(dataCell(container, 0, 0));

    const dialog = cellDialog();
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('Current field value');
    expect(dialog?.textContent).toContain('Alpha');
  });

  // 【補足】ダイアログ内の Cmd/Ctrl+A（全選択）がページ全体ではなく値の表示枠だけを選択することを確認する。
  it('scopes select-all in the cell value dialog to the value box', () => {
    const container = renderTable();

    doubleClick(dataCell(container, 0, 0));

    const dialog = cellDialog();
    expect(dialog).not.toBeNull();
    const valueBox = [...dialog!.querySelectorAll('div')].find(
      (element) => element.textContent === 'Alpha',
    );
    expect(valueBox).not.toBeUndefined();

    const event = new KeyboardEvent('keydown', {
      key: 'a',
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      dialog!.dispatchEvent(event);
    });

    // Without scoping, the keystroke reaches the document and the browser
    // selects the whole page instead of the value the dialog is showing.
    // 日本語
    // 範囲を絞らないと、キー入力が document まで届き、ブラウザはダイアログに表示中の値ではなく
    // ページ全体を選択してしまう。
    expect(event.defaultPrevented).toBe(true);
    const selection = document.getSelection();
    expect(selection?.rangeCount).toBe(1);
    const range = selection!.getRangeAt(0);
    expect(range.commonAncestorContainer === valueBox).toBe(true);
    expect(selection?.toString()).toBe('Alpha');
  });

  // 【補足】Mac の Cmd+A に加え Windows/Linux の Ctrl+A でも同じく範囲が絞られることを確認する。
  it('scopes select-all in the cell value dialog with Ctrl+A', () => {
    const container = renderTable();

    doubleClick(dataCell(container, 0, 0));

    const dialog = cellDialog();
    const event = new KeyboardEvent('keydown', {
      key: 'a',
      code: 'KeyA',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      dialog!.dispatchEvent(event);
    });

    expect(event.defaultPrevented).toBe(true);
    expect(document.getSelection()?.toString()).toBe('Alpha');
  });

  // 【補足】非ラテン系キーボード配列（キリル文字など）でも Ctrl+A を全選択として扱うことを確認する。
  it('scopes select-all when the keyboard layout reports a non-Latin key', () => {
    const container = renderTable();

    doubleClick(dataCell(container, 0, 0));

    const dialog = cellDialog();
    // A Cyrillic layout reports the physical A key as 'ф', while the browser's
    // own select-all still fires, so matching `key` alone would leave the
    // keystroke unscoped.
    // 日本語
    // キリル文字配列では物理的な A キーの key が 'ф' になるが、ブラウザ標準の全選択はそのまま発火する。
    // そのため `key` だけで判定すると、このキー入力の範囲を絞れなくなる。
    const event = new KeyboardEvent('keydown', {
      key: '\u0444',
      code: 'KeyA',
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      dialog!.dispatchEvent(event);
    });

    expect(event.defaultPrevented).toBe(true);
    expect(document.getSelection()?.toString()).toBe('Alpha');
  });

  // 【補足】AZERTY 配列 + Caps Lock のケース（key='A', code='KeyQ'）でも全選択として扱うことを確認する。
  it('scopes select-all when the key value is uppercase on a non-KeyA code', () => {
    const container = renderTable();

    doubleClick(dataCell(container, 0, 0));

    const dialog = cellDialog();
    // AZERTY puts the `a` character on physical `KeyQ`, and Caps Lock makes it
    // uppercase, so neither the code clause nor a strict `=== 'a'` would match.
    // 日本語
    // AZERTY 配列では `a` の文字が物理キー `KeyQ` にあり、さらに Caps Lock で大文字になるため、
    // code による判定も厳密な `=== 'a'` の判定もどちらも一致しない。
    const event = new KeyboardEvent('keydown', {
      key: 'A',
      code: 'KeyQ',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      dialog!.dispatchEvent(event);
    });

    expect(event.defaultPrevented).toBe(true);
    expect(document.getSelection()?.toString()).toBe('Alpha');
  });

  // 【補足】ダイアログが Shadow DOM 内にある場合は範囲を絞らず、ブラウザ標準の挙動に任せることを確認する。
  it('leaves select-all to the browser when the dialog is inside a shadow root', () => {
    const container = renderTable('en', { shadowPortal: true });

    // A selection made before the dialog opened, to show it survives.
    // ダイアログを開く前に作った選択範囲。それが消されずに残ることを示すためのもの。
    const outside = dataCell(container, 2, 0);
    const selection = document.getSelection()!;
    const outsideRange = document.createRange();
    outsideRange.selectNodeContents(outside);
    selection.addRange(outsideRange);
    expect(selection.toString()).toBe('Gamma');

    doubleClick(dataCell(container, 0, 0));

    const portalRoot = shadowPortalRoot(container);
    const dialog = portalRoot.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).not.toBeNull();

    const event = new KeyboardEvent('keydown', {
      key: 'a',
      code: 'KeyA',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      dialog!.dispatchEvent(event);
    });

    // Engines that follow the Selection spec drop a range rooted in a
    // ShadowRoot, so scoping here would consume the keystroke and select
    // nothing. The browser default is left in place instead.
    // 日本語
    // Selection 仕様に従うブラウザエンジンは ShadowRoot を起点とする範囲（Range）を破棄するため、
    // ここで範囲を絞るとキー入力を消費したうえで何も選択されなくなる。そのためブラウザの既定動作をそのまま残す。
    expect(event.defaultPrevented).toBe(false);
    expect(selection.rangeCount).toBe(1);
    expect(selection.toString()).toBe('Gamma');
  });

  // Every chord the dialog must not claim: a bare key, the two select-all
  // chords that Shift or Alt turn into something the browser or host page
  // owns, and a modified key that is not A.
  // 日本語
  // ダイアログが横取りしてはいけないキー操作の一覧: 修飾キーなしの a、Shift や Alt が加わって
  // ブラウザやホストページ側の機能になる 2 種類の全選択系の組み合わせ、そして A 以外の修飾キー付き入力。
  // 【補足】これらでは defaultPrevented が false のまま（ブラウザに任せる）であることを確認する。
  it.each([
    ['a bare a', { key: 'a', code: 'KeyA' }],
    ['Ctrl+Shift+A', { key: 'A', code: 'KeyA', ctrlKey: true, shiftKey: true }],
    ['Ctrl+Alt+A', { key: 'a', code: 'KeyA', ctrlKey: true, altKey: true }],
    ['Ctrl+C', { key: 'c', code: 'KeyC', ctrlKey: true }],
  ])('leaves %s to the dialog', (_name, init) => {
    const container = renderTable();

    doubleClick(dataCell(container, 0, 0));

    const dialog = cellDialog();
    const event = new KeyboardEvent('keydown', {
      ...init,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      dialog!.dispatchEvent(event);
    });

    expect(event.defaultPrevented).toBe(false);
    expect(document.getSelection()?.toString()).toBe('');
  });

  // 【補足】セル詳細ダイアログが Web Shell のポータルルートに描画されることを確認する。
  it('mounts the cell value dialog in the Web Shell portal root', () => {
    const container = renderTable();

    doubleClick(dataCell(container, 0, 0));

    const dialog = cellDialog();
    const portalRoot = document.querySelector<HTMLElement>(
      '[data-web-shell-portal-root]',
    );
    const appRoot = container.querySelector<HTMLElement>(
      '[data-web-shell-app-root]',
    );
    expect(portalRoot?.contains(dialog)).toBe(true);
    expect(appRoot?.contains(dialog)).toBe(false);
    expect(portalRoot?.querySelector('[data-slot="dialog-overlay"]')).not.toBe(
      null,
    );
  });

  // 【補足】ダイアログのコピーボタンで現在のセル値がクリップボードに書き込まれることを確認する。
  it('copies the current cell value from the dialog', async () => {
    const writeText = mockClipboard();
    const container = renderTable();

    doubleClick(dataCell(container, 1, 0));
    await act(async () => {
      textButton(cellDialog()!, 'Copy').click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledWith('Beta');
    expect(document.body.textContent).toContain('Copied!');
  });

  // 【補足】ダイアログからのコピーでも、"=" 始まり等の値をスプレッドシートの数式として
  // 解釈されないよう無害化（先頭に ' を付与）することを確認する（CSV/数式インジェクション対策）。
  it('sanitizes the current cell value copied from the dialog', async () => {
    const writeText = mockClipboard();
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Formula</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>=IMPORTXML(&quot;https://example.com&quot;)</td>
        </tr>
      </tbody>,
    ]);

    doubleClick(dataCell(container, 0, 0));
    await act(async () => {
      textButton(cellDialog()!, 'Copy').click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledWith(
      '\'=IMPORTXML("https://example.com")',
    );
  });

  // 【補足】ダイアログを開いたまま表の内容が更新された場合（ストリーミング中の応答など）、
  // ダイアログの表示値とコピー値が最新に追従することを確認する。
  it('keeps the cell value dialog in sync with table updates', async () => {
    const writeText = mockClipboard();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const render = (value: string) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <EnhancedMarkdownTable>
              <thead>
                <tr>
                  <th>Team</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>{value}</td>
                </tr>
              </tbody>
            </EnhancedMarkdownTable>
          </I18nProvider>,
        );
      });
    };
    mounted.push({ root, container });

    render('Alpha');
    doubleClick(dataCell(container, 0, 0));
    expect(cellDialog()?.textContent).toContain('Alpha');
    await act(async () => {
      textButton(cellDialog()!, 'Copy').click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(cellDialog()?.textContent).toContain('Copied!');

    render('Beta');
    expect(cellDialog()?.textContent).not.toContain('Alpha');
    expect(cellDialog()?.textContent).toContain('Beta');
    expect(cellDialog()?.textContent).not.toContain('Copied!');

    await act(async () => {
      textButton(cellDialog()!, 'Copy').click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledWith('Beta');
  });

  // 【補足】空のセルでもコピーが行われる（空文字が書き込まれる）ことを確認する。
  it('copies an empty cell value from the dialog', async () => {
    const writeText = mockClipboard();
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Team</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td />
        </tr>
      </tbody>,
    ]);

    doubleClick(dataCell(container, 0, 0));
    await act(async () => {
      textButton(cellDialog()!, 'Copy').click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledWith('');
  });

  // 【補足】Escape でセル詳細ダイアログが閉じることを確認する。
  it('closes the cell value dialog with Escape', () => {
    const container = renderTable();

    doubleClick(dataCell(container, 0, 0));
    expect(cellDialog()).not.toBeNull();

    act(() => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }),
      );
    });

    expect(cellDialog()).toBeNull();
  });

  // 【補足】背景（backdrop）クリックや閉じるボタンでもダイアログが閉じることを確認する。
  it('closes the cell value dialog from the backdrop and buttons', () => {
    const container = renderTable();

    doubleClick(dataCell(container, 0, 0));
    const backdrop = document.querySelector<HTMLElement>(
      '[data-slot="dialog-overlay"]',
    );
    expect(backdrop).not.toBeNull();
    act(() => {
      backdrop!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      backdrop!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      backdrop!.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      backdrop!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(cellDialog()).toBeNull();

    doubleClick(dataCell(container, 0, 0));
    click(button(document.body, 'Close'));
    expect(cellDialog()).toBeNull();

    doubleClick(dataCell(container, 0, 0));
    click(textButton(document.body, 'Close'));
    expect(cellDialog()).toBeNull();
  });

  // 【補足】ダイアログを閉じた後のフォーカス復帰で、ページがスクロールしない（preventScroll）ことを確認する。
  it('restores focus without scrolling when closing the cell value dialog', () => {
    const container = renderTable();
    const scroller = container.querySelector<HTMLElement>('[tabindex="0"]');
    expect(scroller).not.toBeNull();
    const focus = vi.spyOn(scroller!, 'focus');
    act(() => {
      scroller!.focus();
    });
    focus.mockClear();

    doubleClick(dataCell(container, 0, 0));
    expect(document.activeElement).not.toBe(scroller);

    click(textButton(document.body, 'Close'));

    expect(document.activeElement).toBe(scroller);
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
  });

  // 【補足】ダイアログを開いたとき、閉じるボタンではなくダイアログ本体にフォーカスすることを確認する
  // （【推測】誤って Enter で閉じないようにするため）。
  it('focuses the cell value dialog instead of the close button', () => {
    const container = renderTable();

    doubleClick(dataCell(container, 0, 0));
    const iconCloseButton = button(document.body, 'Close');
    const dialog = cellDialog();

    expect(dialog).not.toBeNull();
    expect(dialog!.getAttribute('tabindex')).toBe('-1');
    expect(document.activeElement).toBe(dialog);
    expect(document.activeElement).not.toBe(iconCloseButton);
  });

  // 【補足】ダイアログ表示中の Escape が、背後の表の Escape 処理（選択解除など）まで動かさないことを確認する。
  it('keeps table Escape handling from running behind the cell dialog', () => {
    const container = renderTable();

    click(button(container, 'Sort by Team'));
    expect(
      button(container, 'Sort by Team, ascending').closest('th')?.className,
    ).toContain('activeHeaderCell');

    doubleClick(dataCell(container, 0, 0));
    const event = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      key: 'Escape',
    });
    act(() => {
      document.dispatchEvent(event);
    });

    expect(event.defaultPrevented).toBe(true);
    expect(cellDialog()).toBeNull();
    expect(
      button(container, 'Sort by Team, ascending').closest('th')?.className,
    ).toContain('activeHeaderCell');
  });

  // 【補足】セル詳細ダイアログを開くと、表のセル選択と開いていた行詳細が解除されることを確認する。
  it('clears table selection and row details when opening a cell dialog', () => {
    const container = renderTable();

    dragCells(dataCell(container, 0, 0), dataCell(container, 0, 0));
    expect(container.textContent).toContain('Selected 1');

    click(button(container, 'View details for row 1'));
    expect(container.textContent).toContain('Row details');

    doubleClick(dataCell(container, 0, 0));

    expect(container.textContent).not.toContain('Selected 1');
    expect(container.textContent).not.toContain('Row details');
    expect(cellDialog()).not.toBeNull();
  });

  // 【補足】セル詳細ダイアログを開くと、開いていたフィルターメニューが閉じることを確認する。
  it('closes an open filter menu when opening a cell dialog', () => {
    const container = renderTable();

    click(button(container, 'Filter Team'));
    expect(container.textContent).toContain('Custom filter');

    doubleClick(dataCell(container, 0, 0));

    expect(container.textContent).not.toContain('Custom filter');
    expect(cellDialog()).not.toBeNull();
  });

  // 【補足】リンクなど操作可能な要素をダブルクリックしてもダイアログは開かないことを確認する。
  it('does not open the cell dialog when double clicking an interactive target', () => {
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Link</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>
            <a href="#details">Open details</a>
          </td>
        </tr>
      </tbody>,
    ]);
    const link = container.querySelector('a');
    expect(link).not.toBeNull();

    doubleClick(link!);

    expect(cellDialog()).toBeNull();
  });

  // 【補足】メニューの「Copy text」で、ソート後の見えている表がタブ区切り（TSV）でコピーされることを確認する。
  it('copies the visible sorted table as text from the menu', () => {
    const writeText = mockClipboard();
    const container = renderTable();

    click(button(container, 'Sort by Score'));
    copyTableText(container);

    expect(writeText).toHaveBeenCalledWith(
      ['Team\tScore', 'Beta\t2', 'Alpha\t10', 'Gamma\t30'].join('\n'),
    );
  });

  // 【補足】Copy ボタンはまずコピー形式のメニューを開くだけで、その時点ではコピーしないことを確認する。
  it('expands copy options without copying', () => {
    const writeText = mockClipboard();
    const container = renderTable();

    pointerClick(button(container, 'Copy'));

    expect(writeText).not.toHaveBeenCalled();
    expect(menuItem(container, 'Copy text')).toBeDefined();
    expect(menuItem(container, 'Copy Markdown')).toBeDefined();
  });

  // 【補足】マウス操作による選択では、キーボード操作用のフォーカスリングを表示しないための目印が付くことを確認する。
  it('marks pointer selection so it does not show the focus ring', () => {
    const container = renderTable();
    const scroller = container.querySelector<HTMLElement>(
      '[class*="scroller"]',
    )!;

    dragCells(dataCell(container, 0, 0), dataCell(container, 0, 0));

    expect(scroller.dataset.pointerFocus).toBe('true');
    act(() => scroller.blur());
    expect(scroller.hasAttribute('data-pointer-focus')).toBe(false);
  });

  // 【補足】メニューからコピーしても、選択中のセルが解除されないことを確認する。
  it('keeps the selected cells after copying from the menu', () => {
    mockClipboard();
    const container = renderTable();

    dragCells(dataCell(container, 0, 0), dataCell(container, 1, 1));
    expect(container.textContent).toContain('Selected 4');

    copyTableText(container);

    expect(container.textContent).toContain('Selected 4');
    act(() =>
      document.body.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true }),
      ),
    );
    expect(container.textContent).not.toContain('Selected');
  });

  // 【補足】コピーメニューから Markdown 形式の表としてコピーできることを確認する。
  it('copies the visible table as Markdown from the copy menu', () => {
    const writeText = mockClipboard();
    const container = renderTable();

    click(button(container, 'Sort by Score'));
    pointerClick(button(container, 'Copy'));
    click(menuItem(container, 'Copy Markdown'));

    expect(writeText).toHaveBeenCalledWith(
      [
        '| Team | Score |',
        '| --- | --- |',
        '| Beta | 2 |',
        '| Alpha | 10 |',
        '| Gamma | 30 |',
      ].join('\n'),
    );
  });

  // 【補足】コピーメニューにプレーンテキストでのコピー項目があることを確認する。
  it('offers a plain-text copy action in the copy menu', () => {
    const writeText = mockClipboard();
    const container = renderTable();

    pointerClick(button(container, 'Copy'));
    click(menuItem(container, 'Copy text'));

    expect(writeText).toHaveBeenCalledWith(
      ['Team\tScore', 'Alpha\t10', 'Beta\t2', 'Gamma\t30'].join('\n'),
    );
  });

  // 【補足】"|" やバックスラッシュ等を含むセルでも Markdown 表の構造が壊れないようエスケープされ、
  // コピー結果を再度 react-markdown で描画すると元の文字列に戻る（往復できる）ことを確認する。
  it('copies Markdown table structure with literal cell text', () => {
    mockClipboard();
    const values = [
      '*literal*',
      '[x](url)',
      '<script>alert(1)</script>',
      '&lt;tag&gt;',
      'a\\b|c',
      '`code` and ~~text~~',
      '$price$',
      '',
    ];
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Value</th>
        </tr>
      </thead>,
      <tbody key="body">
        {values.map((value, index) => (
          <tr key={index}>
            <td>
              <code>{value}</code>
            </td>
          </tr>
        ))}
      </tbody>,
    ]);
    pointerClick(button(container, 'Copy'));
    click(menuItem(container, 'Copy Markdown'));
    const copied = vi
      .mocked(navigator.clipboard.writeText)
      .mock.calls.at(-1)![0];
    expect(copied).toContain('&lt;script&gt;');

    const roundTrip = document.createElement('div');
    document.body.appendChild(roundTrip);
    const root = createRoot(roundTrip);
    mounted.push({ root, container: roundTrip });
    act(() =>
      root.render(
        <ReactMarkdown remarkPlugins={[remarkGfm]}>{copied}</ReactMarkdown>,
      ),
    );
    expect(
      [...roundTrip.querySelectorAll('td')].map((cell) => cell.textContent),
    ).toEqual(values);
    expect(roundTrip.querySelector('script, a, em, del')).toBeNull();
  });

  // 【補足】セル内の改行（CRLF/CR/LF）が Markdown 表の行を分断しないよう変換されることを確認する。
  it('encodes CRLF, CR and LF when copying Markdown cells', () => {
    const writeText = mockClipboard();
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Value</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>{'one\r\ntwo\rthree\nfour'}</td>
        </tr>
      </tbody>,
    ]);
    pointerClick(button(container, 'Copy'));
    click(menuItem(container, 'Copy Markdown'));
    expect(writeText).toHaveBeenCalledWith(
      '| Value |\n| --- |\n| one<br>two<br>three<br>four |',
    );
  });

  // 【補足】Markdown コピーは非表示列を除き、並べ替え後の列順で出力されることを確認する。
  it('copies Markdown using only visible columns in their current order', () => {
    const writeText = mockClipboard();
    const container = renderWideTable();
    dragColumn(container, 'Move Score', 'Move Team');
    toggleTableColumn(container, 'Region');
    click(button(container, 'Sort by Score'));
    pointerClick(button(container, 'Copy'));
    click(menuItem(container, 'Copy Markdown'));
    expect(writeText).toHaveBeenCalledWith(
      [
        '| Score | Team |',
        '| --- | --- |',
        '| 2 | Beta |',
        '| 10 | Alpha |',
      ].join('\n'),
    );
    click(button(container, 'Filter Team'));
    click(
      container.querySelector(
        '[data-name="markdown-table-filter-option-0-1"]',
      )!,
    );
    click(textButton(container, 'Confirm'));
    pointerClick(button(container, 'Copy'));
    click(menuItem(container, 'Copy Markdown'));
    expect(writeText).toHaveBeenLastCalledWith(
      '| Score | Team |\n| --- | --- |\n| 10 | Alpha |',
    );
  });

  // 【補足】GFM（GitHub Flavored Markdown）の列揃え指定が、数値セル・文字列セルの区別なく同じように適用されることを確認する。
  it('applies GFM alignment equally to numeric and text cells', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() =>
      root.render(
        <I18nProvider language="en">
          <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            components={{
              table: ({ children }) => (
                <EnhancedMarkdownTable>{children}</EnhancedMarkdownTable>
              ),
            }}
          >
            {
              '| Default | Left | Center | Right |\n| --- | :--- | :---: | ---: |\n| 123 | 123 | 123 | 123 |\n| text | text | text | text |'
            }
          </ReactMarkdown>
        </I18nProvider>,
      ),
    );
    for (const rowIndex of [0, 1]) {
      expect(
        [0, 1, 2, 3].map(
          (columnIndex) =>
            dataCell(container, rowIndex, columnIndex).style.textAlign,
        ),
      ).toEqual(['', 'left', 'center', 'right']);
    }
  });

  // 【補足】コピー成功がスクリーンリーダー向けのライブリージョン（aria-live の status）で通知されることを確認する。
  it('announces successful table copying in a live status', async () => {
    mockClipboard();
    const container = renderTable();
    const status = container.querySelector(
      '[role="status"][aria-live="polite"]',
    );
    expect(status?.textContent).toBe('');
    copyTableText(container);
    await act(async () => {});
    expect(status?.textContent).toBe('Copied!');
  });

  // 【補足】TSV コピー時に、=, -, 先頭のゼロ幅文字や空白付きの = など、Excel 等で数式として
  // 実行され得る値の先頭に ' を付けて無害化することを確認する（数式インジェクション対策）。
  // 表全体のコピーとセル選択のコピーの両方を検証している。
  it('sanitizes spreadsheet formulas when copying TSV', () => {
    const writeText = mockClipboard();
    const hiddenFormula = '\u200B=2+2';
    const spacedFormula = ' =3+3';
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Name</th>
          <th>Formula</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>Alpha</td>
          <td>=1+1</td>
        </tr>
        <tr>
          <td>Beta</td>
          <td>-10</td>
        </tr>
        <tr>
          <td>Gamma</td>
          <td>{hiddenFormula}</td>
        </tr>
        <tr>
          <td>Delta</td>
          <td>{spacedFormula}</td>
        </tr>
      </tbody>,
    ]);

    copyTableText(container);
    expect(writeText).toHaveBeenCalledWith(
      [
        'Name\tFormula',
        "Alpha\t'=1+1",
        "Beta\t'-10",
        `Gamma\t'${hiddenFormula}`,
        `Delta\t'${spacedFormula}`,
      ].join('\n'),
    );

    dragCells(dataCell(container, 0, 1), dataCell(container, 0, 1));
    click(textButton(container, 'Copy text'));
    expect(writeText).toHaveBeenLastCalledWith("'=1+1");
  });

  // 【補足】Custom columns ボタンがアイコン表示でも aria-label でアクセシブルな名前を持つことを確認する。
  it('keeps an accessible name on the custom columns trigger', () => {
    const container = renderTable();

    const trigger = button(container, 'Custom columns');

    expect(trigger.getAttribute('aria-label')).toBe('Custom columns');
    expect(trigger.textContent).toContain('Custom columns');
  });

  // 【補足】Custom columns パネルで列を非表示にし、また表示に戻せることを確認する。
  it('hides columns and restores them from custom columns', () => {
    const container = renderTable();

    toggleTableColumn(container, 'Team');

    expect(rowTexts(container)).toEqual(['10', '2', '30']);
    expect(container.querySelector('thead')?.textContent).not.toContain('Team');

    click(textButton(container, 'Reset'));
    expect(rowTexts(container)).toEqual(['Alpha|10', 'Beta|2', 'Gamma|30']);
  });

  // 【補足】非表示の列はテキストコピーにも含まれないことを確認する。
  it('copying text skips hidden columns', () => {
    const writeText = mockClipboard();
    const container = renderTable();

    toggleTableColumn(container, 'Team');
    copyTableText(container);

    expect(writeText).toHaveBeenCalledWith(
      ['Score', '10', '2', '30'].join('\n'),
    );
  });

  // 【補足】列見出しのリサイズハンドルをドラッグして列幅を変えられることを確認する。
  it('resizes a column from its header handle', () => {
    const container = renderTable();
    const resize = button(container, 'Resize Team');

    act(() => {
      resize.dispatchEvent(
        new MouseEvent('mousedown', {
          bubbles: true,
          button: 0,
          clientX: 100,
        }),
      );
    });
    act(() => {
      window.dispatchEvent(
        new MouseEvent('mousemove', { bubbles: true, clientX: 160 }),
      );
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });

    expect(columnGroup(container, 0).style.width).toBe('220px');
  });

  // 【補足】列幅は最小幅より小さくならないことを確認する。
  it('clamps resized columns to the minimum width', () => {
    const container = renderTable();
    const resize = button(container, 'Resize Team');

    act(() => {
      resize.dispatchEvent(
        new MouseEvent('mousedown', {
          bubbles: true,
          button: 0,
          clientX: 100,
        }),
      );
    });
    act(() => {
      window.dispatchEvent(
        new MouseEvent('mousemove', { bubbles: true, clientX: 0 }),
      );
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });

    expect(columnGroup(container, 0).style.width).toBe('80px');
  });

  // 【補足】列幅は最大幅より大きくならないことを確認する。
  it('clamps resized columns to the maximum width', () => {
    const container = renderTable();
    const resize = button(container, 'Resize Team');

    act(() => {
      resize.dispatchEvent(
        new MouseEvent('mousedown', {
          bubbles: true,
          button: 0,
          clientX: 100,
        }),
      );
    });
    act(() => {
      window.dispatchEvent(
        new MouseEvent('mousemove', { bubbles: true, clientX: 900 }),
      );
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });

    expect(columnGroup(container, 0).style.width).toBe('640px');
  });

  // 【補足】ドラッグ中にウィンドウがフォーカスを失った（blur）ら、リサイズを終了することを確認する。
  // mouseup がウィンドウ外で起きると届かず、リサイズ状態が残り続けるのを防ぐため。
  it('stops resizing a column when the window blurs', () => {
    const container = renderTable();
    const resize = button(container, 'Resize Team');

    act(() => {
      resize.dispatchEvent(
        new MouseEvent('mousedown', {
          bubbles: true,
          button: 0,
          clientX: 100,
        }),
      );
    });
    act(() => {
      window.dispatchEvent(new Event('blur'));
    });
    act(() => {
      window.dispatchEvent(
        new MouseEvent('mousemove', { bubbles: true, clientX: 220 }),
      );
    });

    expect(columnGroup(container, 0).style.width).toContain('160px');
  });

  // 【補足】blur でリサイズを終了するとき、まだ反映されていない幅（requestAnimationFrame 待ち等）を確定させることを確認する。
  it('flushes pending resize width when the window blurs', () => {
    const container = renderTable();
    const resize = button(container, 'Resize Team');

    act(() => {
      resize.dispatchEvent(
        new MouseEvent('mousedown', {
          bubbles: true,
          button: 0,
          clientX: 100,
        }),
      );
    });
    act(() => {
      window.dispatchEvent(
        new MouseEvent('mousemove', { bubbles: true, clientX: 200 }),
      );
      window.dispatchEvent(new Event('blur'));
    });

    expect(columnGroup(container, 0).style.width).toBe('260px');
  });

  // 【補足】タブ切り替え等でページが非表示（document.hidden=true）になったらリサイズを終了することを確認する。
  it('stops resizing a column when page visibility changes', () => {
    const container = renderTable();
    const resize = button(container, 'Resize Team');

    act(() => {
      resize.dispatchEvent(
        new MouseEvent('mousedown', {
          bubbles: true,
          button: 0,
          clientX: 100,
        }),
      );
    });
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: true,
    });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    act(() => {
      window.dispatchEvent(
        new MouseEvent('mousemove', { bubbles: true, clientX: 220 }),
      );
    });

    expect(columnGroup(container, 0).style.width).toContain('160px');
  });

  // 【補足】visibilitychange が来てもページが表示中のままならリサイズを継続することを確認する。
  it('keeps resizing when page visibility changes while visible', () => {
    const container = renderTable();
    const resize = button(container, 'Resize Team');

    act(() => {
      resize.dispatchEvent(
        new MouseEvent('mousedown', {
          bubbles: true,
          button: 0,
          clientX: 100,
        }),
      );
    });
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: false,
    });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    act(() => {
      window.dispatchEvent(
        new MouseEvent('mousemove', { bubbles: true, clientX: 220 }),
      );
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });

    expect(columnGroup(container, 0).style.width).toBe('280px');
  });

  // 【補足】リサイズハンドルにフォーカスして矢印キーでも列幅を変えられること（キーボード操作対応）を確認する。
  it('resizes a column with keyboard arrows', () => {
    const container = renderTable();
    const resize = button(container, 'Resize Team');

    act(() => {
      resize.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          key: 'ArrowRight',
        }),
      );
    });

    expect(columnGroup(container, 0).style.width).toBe('176px');

    act(() => {
      resize.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          key: 'ArrowLeft',
        }),
      );
    });

    expect(columnGroup(container, 0).style.width).toContain('160px');
  });

  // 【補足】全列を手動で幅指定すると、表の残り幅を埋める「フィラー列」が末尾に追加されることを確認する。
  // 最初の <col>（40px）は行詳細ボタン用のアクション列。
  it('uses a filler column after every visible column is manually sized', () => {
    const container = renderTable();
    const table = container.querySelector('table');
    expect(table).not.toBeNull();
    expect(container.querySelector('[class*="fillerColumn"]')).toBeNull();

    for (const column of ['Team', 'Score']) {
      act(() => {
        button(container, `Resize ${column}`).dispatchEvent(
          new KeyboardEvent('keydown', {
            bubbles: true,
            key: 'ArrowRight',
          }),
        );
      });
    }

    const columns = Array.from(table!.querySelectorAll('col'));
    expect(columns).toHaveLength(4);
    expect(columns[0]?.style.width).toBe('40px');
    expect(columns[1]?.style.width).toBe('176px');
    expect(columns[2]?.style.width).toBe('176px');
    expect(columns[3]?.className).toContain('fillerColumn');
    expect(table!.querySelector('thead th:last-child')?.className).toContain(
      'fillerHeaderCell',
    );
    expect(table!.querySelector('tbody td:last-child')?.className).toContain(
      'fillerCell',
    );
  });

  // 【補足】幅未指定の列の幅は calc() で「全体幅 − 固定幅の合計」を未指定列数で割って求めることを確認する。
  // cqw はコンテナクエリ単位（コンテナ幅の 1%）。
  it('subtracts fixed widths from the flexible column calc()', () => {
    const container = renderTable();

    const initialColumns = Array.from(container.querySelectorAll('col'));
    // Two flexible columns share the remaining width, so the divisor is 2
    // (jsdom serializes `/ 2` as `0.5 *`); a `/ 1` mutant would claim the
    // full width and fail this assertion.
    // 日本語
    // 幅未指定の列 2 つで残り幅を分け合うので、除数は 2 になる（jsdom は `/ 2` を `0.5 *` と書き出す）。
    // もし実装が `/ 1` に変わる（ミューテーションテストの変異体）と全幅を取ってしまい、このアサーションが失敗する。
    expect(initialColumns[1]?.style.width).toContain(
      '0.5 * (100cqw - 40px - 0px)',
    );
    expect(initialColumns[2]?.style.width).toContain(
      '0.5 * (100cqw - 40px - 0px)',
    );

    act(() => {
      button(container, 'Resize Team').dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          key: 'ArrowRight',
        }),
      );
    });

    const columns = Array.from(container.querySelectorAll('col'));
    expect(columns).toHaveLength(3);
    expect(columns[1]?.style.width).toBe('176px');
    expect(columns[2]?.style.width).toContain('1 * (100cqw - 40px - 176px)');
    expect(container.querySelector('[class*="fillerColumn"]')).toBeNull();
  });

  // 【補足】フィラー列があるときでも、行詳細の行が全列（フィラー列を含む）にまたがる colSpan になることを確認する。
  it('spans the detail row across the filler column', () => {
    const container = renderTable();

    for (const column of ['Team', 'Score']) {
      act(() => {
        button(container, `Resize ${column}`).dispatchEvent(
          new KeyboardEvent('keydown', {
            bubbles: true,
            key: 'ArrowRight',
          }),
        );
      });
    }
    expect(container.querySelector('[class*="fillerColumn"]')).not.toBeNull();

    click(button(container, 'View details for row 1'));

    const detailCell = container.querySelector<HTMLTableCellElement>(
      '[class*="detailCell"]',
    );
    expect(detailCell).not.toBeNull();
    expect(detailCell!.colSpan).toBe(4);
  });

  // 【補足】コンパクト表示で幅未指定の列を矢印キーでリサイズすると、実際に描画されている幅を起点に変化することを確認する。
  it('resizes compact auto columns from their rendered width with keyboard arrows', () => {
    const container = renderTable();
    selectDensity(container, 'compact');
    const header = button(container, 'Sort by Team').closest('th');
    expect(header).not.toBeNull();
    Object.defineProperty(header, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ width: 92 }) as DOMRect,
    });
    const resize = button(container, 'Resize Team');

    act(() => {
      resize.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          key: 'ArrowRight',
        }),
      );
    });

    expect(columnGroup(container, 0).style.width).toBe('108px');
  });

  // 【補足】修飾キー（Shift/Ctrl 等）付きの矢印キーではリサイズしないことを確認する。
  it('ignores keyboard resize arrows with modifiers', () => {
    const container = renderTable();
    const resize = button(container, 'Resize Team');

    act(() => {
      resize.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          ctrlKey: true,
          key: 'ArrowRight',
        }),
      );
    });

    expect(columnGroup(container, 0).style.width).toContain('160px');
  });

  // 【補足】列をドラッグで並べ替えると、表示とコピー結果の両方が新しい列順になることを確認する。
  it('reorders columns and copies them in the visible order', () => {
    const writeText = mockClipboard();
    const container = renderWideTable();

    dragColumn(container, 'Move Score', 'Move Team');

    expect(rowTexts(container)).toEqual(['10|Alpha|US', '2|Beta|EMEA']);
    copyTableText(container);
    expect(writeText).toHaveBeenCalledWith(
      ['Score\tTeam\tRegion', '10\tAlpha\tUS', '2\tBeta\tEMEA'].join('\n'),
    );
  });

  // 【補足】外部からのドロップ（列ドラッグ用 MIME なし）では列順が変わらないことを確認する。
  it('ignores external drops on column move handles', () => {
    const container = renderWideTable();

    dropExternalColumn(container, 'Move Score');

    expect(rowTexts(container)).toEqual(['Alpha|US|10', 'Beta|EMEA|2']);
  });

  // 【補足】dragstart を伴わない偽装の列ドラッグデータではドロップを受け付けないことを確認する。
  it('ignores forged column drag payloads', () => {
    const container = renderWideTable();

    dropForgedColumn(container, 'Move Team');

    expect(rowTexts(container)).toEqual(['Alpha|US|10', 'Beta|EMEA|2']);
  });

  // 【補足】列の並べ替えは Custom columns パネル内にドロップしたときだけ反映されることを確認する。
  it('only reorders columns when dropped within custom columns', () => {
    const container = renderWideTable();
    openCustomColumns(container);

    dragColumnElements(
      button(container, 'Move Score'),
      button(container, 'Sort by Team'),
    );

    expect(rowTexts(container)).toEqual(['Alpha|US|10', 'Beta|EMEA|2']);
  });

  // 【補足】Custom columns のリセットで、列の表示状態と並び順が初期状態に戻ることを確認する。
  it('resets table visibility and order from custom columns', () => {
    const container = renderWideTable();

    toggleTableColumn(container, 'Region');
    toggleDetailColumn(container, 'Region');
    dragColumn(container, 'Move Score', 'Move Team');
    expect(rowTexts(container)).toEqual(['10|Alpha', '2|Beta']);
    const detailsButton = button(container, 'View details for row 1');
    click(detailsButton);
    const details = document.getElementById(
      detailsButton.getAttribute('aria-controls')!,
    );
    expect(details?.textContent).not.toContain('Region');

    openCustomColumns(container);
    click(textButton(container, 'Reset'));

    expect(rowTexts(container)).toEqual(['Alpha|US|10', 'Beta|EMEA|2']);
    expect(details?.textContent).toContain('Region');
  });

  // 【補足】セル選択のドラッグ中にマウスがスクロール領域の端で止まっていても自動スクロールが始まり、
  // マウスを離すと止まることを確認する。getBoundingClientRect と elementFromPoint をモックして、
  // jsdom にはないレイアウト情報を与えている。requestAnimationFrame を 2 回待って自動スクロールの進行を観測する。
  it('starts scrolling from a stationary edge press and stops after release', async () => {
    const container = renderTable();
    const scroller = container.querySelector<HTMLElement>('[tabindex="0"]')!;
    vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 200,
      bottom: 100,
      width: 200,
      height: 100,
      toJSON: () => ({}),
    });
    const lastCell = dataCell(container, 2, 0);
    for (const cell of container.querySelectorAll('td[data-column-index]')) {
      vi.spyOn(cell, 'getBoundingClientRect').mockReturnValue(
        new DOMRect(40, 0, 160, 48),
      );
    }
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: () => lastCell,
    });

    act(() => {
      dataCell(container, 0, 0).dispatchEvent(
        new MouseEvent('mousedown', {
          bubbles: true,
          button: 0,
          clientX: 100,
          clientY: 96,
        }),
      );
    });
    await act(async () => {
      await new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      );
    });

    expect(scroller.scrollTop).toBeGreaterThan(0);
    expect(container.textContent).toContain('Selected 3');

    act(() => {
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
    const stoppedAt = scroller.scrollTop;
    await act(async () => {
      await new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      );
    });
    expect(scroller.scrollTop).toBe(stoppedAt);
  });

  // 【補足】選択位置が端から離れている間は、毎フレームのレイアウト計測（getBoundingClientRect）を
  // 繰り返さないことを確認する（無駄な強制レイアウトによる性能劣化を防ぐ）。
  it('does not poll layout while a selection stays away from the edges', async () => {
    const container = renderTable();
    const scroller = container.querySelector<HTMLElement>('[tabindex="0"]')!;
    const measure = vi
      .spyOn(scroller, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(0, 0, 200, 200));
    act(() =>
      dataCell(container, 0, 0).dispatchEvent(
        new MouseEvent('mousedown', {
          bubbles: true,
          button: 0,
          clientX: 100,
          clientY: 100,
        }),
      ),
    );
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(measure).toHaveBeenCalled();
    measure.mockClear();
    await act(async () => {
      await new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      );
    });
    expect(measure).not.toHaveBeenCalled();
    act(() =>
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })),
    );
  });

  // 【補足】列の並べ替えと非表示を組み合わせても、選択範囲・統計値・コピーに非表示列が混ざらないことを確認する。
  it('keeps hidden columns out of reordered selections', () => {
    const writeText = mockClipboard();
    const container = renderWideTable();

    dragColumn(container, 'Move Score', 'Move Team');
    toggleTableColumn(container, 'Region');
    dragCells(dataCell(container, 0, 0), dataCell(container, 1, 1));

    expect(container.textContent).toContain('Selected 4');
    expect(container.textContent).toContain('Non-empty 4');
    expect(container.textContent).toContain('Numeric 2');
    expect(container.textContent).toContain('Sum 12');
    expect(container.textContent).toContain('Average 6');
    expect(container.textContent).toContain('Min 2');
    expect(container.textContent).toContain('Max 10');

    click(textButton(container, 'Copy text'));

    expect(writeText).toHaveBeenCalledWith(['10\tAlpha', '2\tBeta'].join('\n'));
  });

  // 【補足】先頭列の固定（freeze）で、アクション列と最初の表示列に sticky 用クラスが付け外しされることを確認する。
  it('toggles sticky classes for the action column and first visible column', () => {
    const container = renderWideTable();

    expect(container.textContent).not.toContain('Freeze first column');
    openColumnMenu(container, 'Score');
    expect(container.textContent).not.toContain('Freeze first column');
    openColumnMenu(container, 'Team');
    click(textButton(container, 'Freeze first column'));

    expect(
      container.querySelector<HTMLElement>('[class*="tableShell"]')?.className,
    ).toContain('hasFrozenColumn');
    expect(container.textContent).not.toContain('Unfreeze first column');
    expect(container.querySelector('thead th')?.className).toContain(
      'stickyActionHeaderCell',
    );
    expect(
      button(container, 'Sort by Team').closest('th')?.className,
    ).toContain('frozenHeaderCell');
    expect(dataCell(container, 0, 0).className).toContain('frozenCell');

    click(button(container, 'Sort by Team'));
    expect(
      button(container, 'Sort by Team, ascending').closest('th')?.className,
    ).toContain('activeHeaderCell');
    expect(
      button(container, 'Sort by Team, ascending').closest('th')?.className,
    ).toContain('frozenHeaderCell');

    dragColumn(container, 'Move Score', 'Move Team');
    expect(
      button(container, 'Sort by Score').closest('th')?.className,
    ).toContain('frozenHeaderCell');

    openColumnMenu(container, 'Score');
    click(textButton(container, 'Unfreeze first column'));
    expect(container.textContent).not.toContain('Unfreeze first column');
    expect(container.querySelector('div')?.className).not.toContain(
      'hasFrozenColumn',
    );
    expect(
      button(container, 'Sort by Score').closest('th')?.className,
    ).not.toContain('frozenHeaderCell');
  });

  // 【補足】固定列の境界に出す影の位置を、実際に描画された列の右端から計算することを確認する
  // （301 − 20（シェル左端）− 1（枠線 clientLeft）= 280px）。
  it('positions the frozen shadow from the rendered column edge', () => {
    const container = renderWideTable();
    const shell = container.querySelector<HTMLElement>('[class*="tableShell"]');
    const header = button(container, 'Sort by Team').closest('th');
    expect(shell).not.toBeNull();
    expect(header).not.toBeNull();
    Object.defineProperty(shell, 'clientLeft', {
      configurable: true,
      value: 1,
    });
    Object.defineProperty(shell, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ left: 20 }) as DOMRect,
    });
    Object.defineProperty(header, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ right: 301 }) as DOMRect,
    });

    freezeFirstColumn(container);

    expect(
      container.querySelector<HTMLElement>('[class*="frozenColumnShadow"]')
        ?.style.left,
    ).toBe('280px');
  });

  // 【補足】ResizeObserver の通知で影の位置が再計算されることを確認する。
  // ResizeObserver を差し替えてコールバックを捕まえ、手動で呼び出している。
  it('repositions the frozen shadow when the ResizeObserver fires', () => {
    const callbacks: ResizeObserverCallback[] = [];
    const OriginalResizeObserver = globalThis.ResizeObserver;
    class CapturingResizeObserver {
      constructor(private readonly callback: ResizeObserverCallback) {
        callbacks.push(callback);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver =
      CapturingResizeObserver;

    try {
      const container = renderWideTable();
      const shell = container.querySelector<HTMLElement>(
        '[class*="tableShell"]',
      );
      const header = button(container, 'Sort by Team').closest('th');
      expect(shell).not.toBeNull();
      expect(header).not.toBeNull();
      Object.defineProperty(shell, 'clientLeft', {
        configurable: true,
        value: 1,
      });
      Object.defineProperty(shell, 'getBoundingClientRect', {
        configurable: true,
        value: () => ({ left: 20 }) as DOMRect,
      });
      Object.defineProperty(header, 'getBoundingClientRect', {
        configurable: true,
        value: () => ({ right: 301 }) as DOMRect,
      });

      freezeFirstColumn(container);

      expect(
        container.querySelector<HTMLElement>('[class*="frozenColumnShadow"]')
          ?.style.left,
      ).toBe('280px');

      Object.defineProperty(header, 'getBoundingClientRect', {
        configurable: true,
        value: () => ({ right: 351 }) as DOMRect,
      });
      act(() => {
        for (const cb of callbacks) {
          cb([], {} as ResizeObserver);
        }
      });

      expect(
        container.querySelector<HTMLElement>('[class*="frozenColumnShadow"]')
          ?.style.left,
      ).toBe('330px');
    } finally {
      (globalThis as { ResizeObserver?: unknown }).ResizeObserver =
        OriginalResizeObserver;
    }
  });

  // 【補足】ResizeObserver が無い環境では window の resize イベントで影の位置を再計算することを確認する。
  it('repositions the frozen shadow on window resize without ResizeObserver', () => {
    const OriginalResizeObserver = globalThis.ResizeObserver;
    // @ts-expect-error -- force the window-resize fallback branch
    delete globalThis.ResizeObserver;

    try {
      const container = renderWideTable();
      const shell = container.querySelector<HTMLElement>(
        '[class*="tableShell"]',
      );
      const header = button(container, 'Sort by Team').closest('th');
      expect(shell).not.toBeNull();
      expect(header).not.toBeNull();
      Object.defineProperty(shell, 'clientLeft', {
        configurable: true,
        value: 1,
      });
      Object.defineProperty(shell, 'getBoundingClientRect', {
        configurable: true,
        value: () => ({ left: 20 }) as DOMRect,
      });
      Object.defineProperty(header, 'getBoundingClientRect', {
        configurable: true,
        value: () => ({ right: 301 }) as DOMRect,
      });

      freezeFirstColumn(container);

      expect(
        container.querySelector<HTMLElement>('[class*="frozenColumnShadow"]')
          ?.style.left,
      ).toBe('280px');

      Object.defineProperty(header, 'getBoundingClientRect', {
        configurable: true,
        value: () => ({ right: 351 }) as DOMRect,
      });
      act(() => {
        window.dispatchEvent(new Event('resize'));
      });

      expect(
        container.querySelector<HTMLElement>('[class*="frozenColumnShadow"]')
          ?.style.left,
      ).toBe('330px');
    } finally {
      globalThis.ResizeObserver = OriginalResizeObserver;
    }
  });

  // 【補足】先頭列の右クリックメニュー（Freeze first column など）を Escape で閉じても、
  // 列のアクティブ表示（activeHeaderCell）は消さないことを確認する。
  it('dismisses the first-column context menu without clearing the active column', () => {
    const container = renderWideTable();

    openColumnMenu(container, 'Team');
    expect(container.textContent).toContain('Freeze first column');
    expect(
      button(container, 'Sort by Team').closest('th')?.className,
    ).toContain('activeHeaderCell');

    const escapeEvent = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      key: 'Escape',
    });
    act(() => {
      document.dispatchEvent(escapeEvent);
    });

    expect(escapeEvent.defaultPrevented).toBe(true);
    expect(container.textContent).not.toContain('Freeze first column');
    expect(
      button(container, 'Sort by Team').closest('th')?.className,
    ).toContain('activeHeaderCell');
  });

  // 【補足】メニュー内をクリックしたときに「外側クリック」と誤判定してアクティブ列を解除しないことを確認する。
  it('keeps the active column while clicking inside the first-column context menu', () => {
    const container = renderWideTable();

    openColumnMenu(container, 'Team');

    act(() => {
      textButton(container, 'Freeze first column').dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, button: 0 }),
      );
    });

    expect(
      button(container, 'Sort by Team').closest('th')?.className,
    ).toContain('activeHeaderCell');
  });

  // 【補足】先頭列のメニューが外側クリック・スクロール・リサイズで閉じることを確認する。
  it('dismisses the first-column context menu on outside click, scroll, and resize', () => {
    const container = renderWideTable();

    openColumnMenu(container, 'Team');
    expect(container.textContent).toContain('Freeze first column');
    act(() => {
      dataCell(container, 0, 0).dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, button: 0 }),
      );
    });
    expect(container.textContent).not.toContain('Freeze first column');

    openColumnMenu(container, 'Team');
    expect(container.textContent).toContain('Freeze first column');
    act(() => {
      document.dispatchEvent(new Event('scroll'));
    });
    expect(container.textContent).not.toContain('Freeze first column');

    openColumnMenu(container, 'Team');
    expect(container.textContent).toContain('Freeze first column');
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    expect(container.textContent).not.toContain('Freeze first column');
  });

  // 【補足】先頭列以外の右クリックではブラウザ標準のメニューを妨げず（defaultPrevented=false）、
  // 列メニューとフィルターメニューは同時に開かない（相互排他）ことを確認する。
  it('keeps column menus mutually exclusive while allowing native menus on other columns', () => {
    const container = renderWideTable();
    const scoreHeader = button(container, 'Sort by Score').closest('th');
    expect(scoreHeader).not.toBeNull();

    const nonFirstColumnEvent = rightClick(scoreHeader!);
    expect(nonFirstColumnEvent.defaultPrevented).toBe(false);
    expect(container.textContent).not.toContain('Freeze first column');

    openColumnMenu(container, 'Team');
    expect(container.textContent).toContain('Freeze first column');
    click(button(container, 'Filter Team'));
    expect(container.textContent).toContain('Custom filter');
    expect(container.textContent).not.toContain('Freeze first column');

    openColumnMenu(container, 'Team');
    expect(container.textContent).toContain('Freeze first column');
    expect(container.textContent).not.toContain('Custom filter');
  });

  // 【補足】長いセルは折りたたんで tooltip で全文を見せ、ツールバーから一括で展開できることを確認する。
  it('collapses long cells with a tooltip and expands them from the toolbar', () => {
    const longText =
      'This is a long operational note with enough content to exceed the table preview threshold and prove that the full value remains available.';
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Note</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>{longText}</td>
        </tr>
      </tbody>,
    ]);
    const cell = dataCell(container, 0, 0);

    expect(cell.textContent).not.toContain('Expand text');
    expect(textButton(container, 'Expand text')).toBeDefined();
    expect(
      textButton(container, 'Expand text').querySelector('svg'),
    ).not.toBeNull();
    expect(cell.querySelector<HTMLElement>('[title]')?.title).toBe(longText);

    click(textButton(container, 'Expand text'));

    expect(textButton(container, 'Collapse text')).toBeDefined();
    expect(
      textButton(container, 'Collapse text').querySelector('svg'),
    ).not.toBeNull();
    expect(container.textContent).not.toContain('Selected 1');
    expect(cell.querySelector<HTMLElement>('[title]')).toBeNull();

    click(textButton(container, 'Collapse text'));
    expect(textButton(container, 'Expand text')).toBeDefined();
    expect(cell.querySelector<HTMLElement>('[title]')?.title).toBe(longText);
  });

  // 【補足】改行を含まない 1 行の長い値も展開可能な長文として扱うことを確認する。
  it('treats one-line long values as expandable text', () => {
    const longText =
      'A single line note can still be visually long enough to need the collapsed table preview.';
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Note</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>{longText}</td>
        </tr>
      </tbody>,
    ]);
    const cell = dataCell(container, 0, 0);

    expect(textButton(container, 'Expand text')).toBeDefined();
    expect(cell.querySelector<HTMLElement>('[title]')?.title).toBe(longText);

    click(textButton(container, 'Expand text'));

    expect(textButton(container, 'Collapse text')).toBeDefined();
    expect(cell.querySelector<HTMLElement>('[title]')).toBeNull();
  });

  // 【補足】長いセルのコピーでは、画面上のプレビュー文字列ではなく完全な値をコピーすることを確認する。
  it('copies the full long cell value instead of the expanded preview text', () => {
    const writeText = mockClipboard();
    const longText =
      'A long cell value that should be copied in full even though the visual table shows an expand affordance for readability.';
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Note</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>{longText}</td>
        </tr>
      </tbody>,
    ]);

    dragCells(dataCell(container, 0, 0), dataCell(container, 0, 0));
    click(textButton(container, 'Copy text'));

    expect(writeText).toHaveBeenCalledWith(longText);
  });

  // 【補足】セル内の改行はセル選択のコピー時に平坦化される（TSV の行区切りと衝突しないように）ことを確認する。
  it('flattens cell-internal newlines when copying a selection', () => {
    const writeText = mockClipboard();
    const multilineText = 'line 1\nline 2\nline 3';
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Note</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>{multilineText}</td>
        </tr>
      </tbody>,
    ]);

    dragCells(dataCell(container, 0, 0), dataCell(container, 0, 0));
    click(textButton(container, 'Copy text'));

    expect(writeText).toHaveBeenCalledWith('line 1 line 2 line 3');
  });

  // 【補足】表全体のテキストコピーでもセル内の改行が平坦化されることを確認する。
  it('flattens cell-internal newlines when copying the visible table as text', async () => {
    const writeText = mockClipboard();
    const multilineText = 'line 1\nline 2\nline 3';
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Note</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>{multilineText}</td>
        </tr>
      </tbody>,
    ]);

    copyTableText(container);
    await act(async () => {
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledWith('Note\nline 1 line 2 line 3');
  });

  // 【補足】セル内のタブは TSV の列区切りと衝突するため、セル選択のコピーで平坦化されることを確認する。
  it('flattens cell-internal tabs when copying a selection', () => {
    const writeText = mockClipboard();
    const tabbedText = 'data\t=CMD("calc")';
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Note</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>{tabbedText}</td>
        </tr>
      </tbody>,
    ]);

    dragCells(dataCell(container, 0, 0), dataCell(container, 0, 0));
    click(textButton(container, 'Copy text'));

    expect(writeText).toHaveBeenCalledWith('data =CMD("calc")');
  });

  // 【補足】表全体のテキストコピーでもセル内のタブが平坦化されることを確認する。
  it('flattens cell-internal tabs when copying the visible table as text', async () => {
    const writeText = mockClipboard();
    const tabbedText = 'data\t=CMD("calc")';
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Note</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>{tabbedText}</td>
        </tr>
      </tbody>,
    ]);

    copyTableText(container);
    await act(async () => {
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledWith('Note\ndata =CMD("calc")');
  });

  // 【補足】長文展開ボタンは、フィルターで見えている行に長文がある場合だけ表示されることを確認する。
  it('only shows the long text toolbar action for visible rows', () => {
    const longText =
      'A long visible note that should make the table show a toolbar expand text action before filtering.';
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Team</th>
          <th>Note</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>Long</td>
          <td>{longText}</td>
        </tr>
        <tr>
          <td>Short</td>
          <td>ok</td>
        </tr>
      </tbody>,
    ]);

    expect(textButton(container, 'Expand text')).toBeDefined();

    click(button(container, 'Filter Team'));
    selectValue(
      container.querySelector<HTMLElement>(
        '[data-name="markdown-table-text-operator-0"]',
      )!,
      'equals',
    );
    inputValue(
      container.querySelector<HTMLInputElement>(
        'input[name="markdown-table-text-filter-0"]',
      )!,
      'Short',
    );
    click(textButton(container, 'Confirm'));

    expect(rowTexts(container)).toEqual(['Short|ok']);
    expect(container.textContent).not.toContain('Expand text');
  });

  // 【補足】長文展開ボタンは、表示中の列に長文がある場合だけ表示されることを確認する。
  it('only shows the long text toolbar action for visible columns', () => {
    const longText =
      'A hidden long note should not keep the expand text toolbar action visible.';
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Team</th>
          <th>Note</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>Alpha</td>
          <td>{longText}</td>
        </tr>
      </tbody>,
    ]);

    expect(textButton(container, 'Expand text')).toBeDefined();

    toggleTableColumn(container, 'Note');

    expect(rowTexts(container)).toEqual(['Alpha']);
    expect(container.textContent).not.toContain('Expand text');
  });

  // 【補足】Copy/Table density のメニューを開いても、Radix の modal 動作によるページのロック
  // （body の pointer-events:none、スクロールロック、アプリへの aria-hidden 付与）が起きないことを確認する。
  // チャット画面全体が操作不能になるのを防ぐため。
  it.each(['Copy', 'Table density'])(
    'opens %s without locking the page or hiding the table',
    (label) => {
      const container = renderTable();

      pointerClick(button(container, label));

      expect(document.querySelector('[role="menu"]')).not.toBeNull();
      expect(document.body.style.pointerEvents).not.toBe('none');
      expect(document.body.hasAttribute('data-scroll-locked')).toBe(false);
      expect(
        container
          .querySelector('[data-web-shell-app-root]')
          ?.closest('[aria-hidden="true"]'),
      ).toBeNull();
    },
  );

  // 【補足】ツールバーから表示密度（コンパクト等）を選べることを確認する。
  it('selects display density from the toolbar', () => {
    const container = renderTable();
    const shell = container.querySelector<HTMLElement>('[class*="tableShell"]');
    const columns = () => Array.from(container.querySelectorAll('col'));
    expect(shell?.className).toContain('densityStandard');
    expect(button(container, 'Table density').textContent).toContain(
      'Standard density',
    );
    expect(columns()[0]?.style.width).toBe('40px');
    expect(columns()[1]?.style.width).toContain('160px');

    selectDensity(container, 'compact');
    expect(shell?.className).toContain('densityCompact');
    expect(button(container, 'Table density').textContent).toContain(
      'Compact density',
    );
    expect(columns()[0]?.style.width).toBe('40px');
    expect(columns()[1]?.style.width).toContain('72px');
    expect(columns()[1]?.style.width).not.toContain('160px');

    selectDensity(container, 'comfortable');
    expect(shell?.className).toContain('densityComfortable');
    pointerClick(button(container, 'Table density'));
    expect(
      container
        .querySelector('[role="menuitemradio"][data-value="comfortable"]')
        ?.getAttribute('aria-checked'),
    ).toBe('true');
    expect(
      container
        .querySelector('[role="menuitemradio"][data-value="compact"]')
        ?.getAttribute('aria-checked'),
    ).toBe('false');
    click(
      container.querySelector(
        '[role="menuitemradio"][data-value="comfortable"]',
      )!,
    );

    expect(button(container, 'Table density').textContent).toContain(
      'Comfortable density',
    );
    expect(columns()[0]?.style.width).toBe('40px');
    expect(columns()[1]?.style.width).toContain('160px');
  });

  // 【補足】コンパクト表示の行詳細で、空の値も表示され、長い値は全体の展開設定に従うことを確認する。
  it('renders compact row details with blank values and globally expandable long values', () => {
    const longText =
      'First line\nSecond line\nThird line\nFourth line for the detail panel preview.';
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Summary</th>
          <th>Owner</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>{longText}</td>
          <td></td>
        </tr>
      </tbody>,
    ]);

    click(button(container, 'View details for row 1'));

    expect(container.textContent).toContain('Row details');
    expect(container.textContent).toContain('(blank)');
    expect(textButton(container, 'Expand text')).toBeDefined();

    click(textButton(container, 'Expand text'));
    expect(textButton(container, 'Collapse text')).toBeDefined();
  });

  // 【補足】行詳細を開いて表が伸びても、開いた行が画面上の同じ位置に留まるよう
  // スクロール位置を補正すること（120→280 の差 160 を加算 → 40+160=200）を確認する。
  it('keeps the opened row anchored when the table scroller expands', () => {
    const container = renderTable();
    container.style.overflowY = 'auto';
    container.scrollTop = 40;
    const detailsButton = button(container, 'View details for row 3');
    const row = detailsButton.closest('tr');
    expect(row).not.toBeNull();
    const rowRect = vi
      .spyOn(row!, 'getBoundingClientRect')
      .mockReturnValueOnce({ top: 120 } as DOMRect)
      .mockReturnValueOnce({ top: 280 } as DOMRect);

    click(detailsButton);

    expect(rowRect).toHaveBeenCalledTimes(2);
    expect(container.scrollTop).toBe(200);
    expect(detailsButton.getAttribute('aria-expanded')).toBe('true');
  });

  // 【補足】スクロール可能な祖先要素が無い場合は window.scrollBy で同じ補正をすることを確認する。
  it('falls back to window.scrollBy when no scroll ancestor exists', () => {
    const container = renderTable();
    const scrollBySpy = vi
      .spyOn(window, 'scrollBy')
      .mockImplementation(() => {});
    const detailsButton = button(container, 'View details for row 3');
    const row = detailsButton.closest('tr');
    expect(row).not.toBeNull();
    vi.spyOn(row!, 'getBoundingClientRect')
      .mockReturnValueOnce({ top: 120 } as DOMRect)
      .mockReturnValueOnce({ top: 280 } as DOMRect);

    click(detailsButton);

    expect(scrollBySpy).toHaveBeenCalledWith(0, 160);
    expect(detailsButton.getAttribute('aria-expanded')).toBe('true');
  });

  // 【補足】数値セルを選択すると、件数・合計・平均・最小・最大などの統計が表示されることを確認する。
  it('shows statistics for a numeric selection', () => {
    const container = renderTable();

    dragCells(dataCell(container, 0, 1), dataCell(container, 2, 1));

    expect(container.textContent).toContain('Selected 3');
    expect(container.textContent).toContain('Non-empty 3');
    expect(container.textContent).toContain('Numeric 3');
    expect(container.textContent).toContain('Sum 42');
    expect(container.textContent).toContain('Average 14');
    expect(container.textContent).toContain('Min 2');
    expect(container.textContent).toContain('Max 30');
  });

  // 【補足】行データが更新されて選択範囲が存在しなくなったら、選択を解除することを確認する。
  it('clears a selection when updated rows no longer contain it', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const render = (rows: string[]) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <EnhancedMarkdownTable>
              <thead>
                <tr>
                  <th>Value</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((value) => (
                  <tr key={value}>
                    <td>{value}</td>
                  </tr>
                ))}
              </tbody>
            </EnhancedMarkdownTable>
          </I18nProvider>,
        );
      });
    };
    mounted.push({ root, container });

    render(['10', '20', '30']);
    dragCells(dataCell(container, 2, 0), dataCell(container, 2, 0));
    expect(container.textContent).toContain('Selected 1');

    render(['10']);

    expect(container.textContent).not.toContain('Selected');
    expect(container.textContent).not.toContain('Copy text');
  });

  // 【補足】表の外をクリックしたらセル選択を解除することを確認する。
  it('clears a selection when clicking outside the table', () => {
    const container = renderTable();

    dragCells(dataCell(container, 0, 0), dataCell(container, 0, 0));
    expect(container.textContent).toContain('Selected 1');

    act(() => {
      document.body.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true }),
      );
    });

    expect(container.textContent).not.toContain('Selected');
    expect(container.textContent).not.toContain('Copy text');
  });

  // 【補足】数値と文字列が混在した選択では、数値セルだけで合計・平均等を計算することを確認する。
  it('uses numeric cells only for mixed-selection arithmetic', () => {
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Label</th>
          <th>Value</th>
          <th>Extra</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>Alpha</td>
          <td>10</td>
          <td></td>
        </tr>
        <tr>
          <td>Beta</td>
          <td>2</td>
          <td>-4</td>
        </tr>
      </tbody>,
    ]);

    dragCells(dataCell(container, 0, 0), dataCell(container, 1, 2));

    expect(container.textContent).toContain('Selected 6');
    expect(container.textContent).toContain('Non-empty 5');
    expect(container.textContent).toContain('Numeric 3');
    expect(container.textContent).toContain('Sum 8');
    expect(container.textContent).toContain('Average 2.666667');
    expect(container.textContent).toContain('Min -4');
    expect(container.textContent).toContain('Max 10');
  });

  // 【補足】選択に数値が無い場合、合計・平均などの算術統計は表示しないことを確認する。
  it('hides arithmetic statistics when the selection has no numbers', () => {
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Value</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>Alpha</td>
        </tr>
        <tr>
          <td></td>
        </tr>
      </tbody>,
    ]);

    dragCells(dataCell(container, 0, 0), dataCell(container, 1, 0));

    expect(container.textContent).toContain('Selected 2');
    expect(container.textContent).toContain('Non-empty 1');
    expect(container.textContent).toContain('Numeric 0');
    expect(container.textContent).not.toContain('Sum ');
    expect(container.textContent).not.toContain('Average ');
    expect(container.textContent).not.toContain('Min ');
    expect(container.textContent).not.toContain('Max ');
  });

  // 【補足】パーセント値だけを選択した場合、統計値もパーセント表記で表示することを確認する。
  it('preserves percent formatting for percent-only selections', () => {
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Ratio</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>40%</td>
        </tr>
        <tr>
          <td>60%</td>
        </tr>
      </tbody>,
    ]);

    dragCells(dataCell(container, 0, 0), dataCell(container, 1, 0));

    expect(container.textContent).toContain('Sum 100%');
    expect(container.textContent).toContain('Average 50%');
    expect(container.textContent).toContain('Min 40%');
    expect(container.textContent).toContain('Max 60%');
  });

  // 【補足】同じ通貨記号の値だけを選択した場合、統計値にもその通貨記号を付けることを確認する。
  it('preserves a shared currency symbol for currency-only selections', () => {
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Amount</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>$10</td>
        </tr>
        <tr>
          <td>$20</td>
        </tr>
      </tbody>,
    ]);

    dragCells(dataCell(container, 0, 0), dataCell(container, 1, 0));

    expect(container.textContent).toContain('Sum $30');
    expect(container.textContent).toContain('Average $15');
    expect(container.textContent).toContain('Min $10');
    expect(container.textContent).toContain('Max $20');
  });

  // 【補足】負の通貨値の統計で、マイナス記号が 1 つだけ先頭に付く（"-$" の二重表記にならない）ことを確認する。
  it('formats negative currency statistics with one leading sign', () => {
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Amount</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>-$10</td>
        </tr>
        <tr>
          <td>-$20</td>
        </tr>
      </tbody>,
    ]);

    dragCells(dataCell(container, 0, 0), dataCell(container, 1, 0));

    expect(container.textContent).toContain('Sum -$30');
    expect(container.textContent).toContain('Average -$15');
    expect(container.textContent).toContain('Min -$20');
    expect(container.textContent).toContain('Max -$10');
    expect(container.textContent).not.toContain('--$');
  });

  // 【補足】異なる通貨が混在する場合は通貨記号を付けず、通常の数値表記にすることを確認する。
  it('uses plain number formatting for mixed currencies', () => {
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Amount</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>$10</td>
        </tr>
        <tr>
          <td>€20</td>
        </tr>
      </tbody>,
    ]);

    dragCells(dataCell(container, 0, 0), dataCell(container, 1, 0));

    expect(container.textContent).toContain('Sum 30');
    expect(container.textContent).toContain('Average 15');
    expect(container.textContent).not.toContain('Sum $');
    expect(container.textContent).not.toContain('Sum €');
  });

  // 【補足】計算結果の -0 を "0" として表示することを確認する。
  it('normalizes negative zero in selection statistics', () => {
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Value</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>-0</td>
        </tr>
      </tbody>,
    ]);

    dragCells(dataCell(container, 0, 0), dataCell(container, 0, 0));

    expect(container.textContent).toContain('Sum 0');
    expect(container.textContent).toContain('Average 0');
    expect(container.textContent).toContain('Min 0');
    expect(container.textContent).toContain('Max 0');
    expect(container.textContent).not.toContain('Min -0');
    expect(container.textContent).not.toContain('Max -0');
  });

  // 【補足】選択統計のラベルや数値書式が UI 言語に合わせてローカライズされることを確認する。
  it('localizes selection statistics', () => {
    const container = renderTable('zh-CN');

    dragCells(dataCell(container, 0, 1), dataCell(container, 2, 1));

    const statistics = container.querySelector<HTMLElement>('[role="group"]');
    expect(statistics?.getAttribute('aria-label')).toBe('数值选区统计');
    expect(statistics?.tabIndex).toBe(0);
    expect(container.textContent).toContain('已选 3');
    expect(container.textContent).toContain('非空 3');
    expect(container.textContent).toContain('数值 3');
    expect(container.textContent).toContain('求和 42');
    expect(container.textContent).toContain('平均 14');
    expect(container.textContent).toContain('最小 2');
    expect(container.textContent).toContain('最大 30');
  });

  // 【補足】固定（sticky）された先頭列でも、選択中セルのクラスが付いて見た目が維持されることを確認する。
  it('keeps selected cell classes visible on a frozen column', () => {
    const container = renderWideTable();

    freezeFirstColumn(container);
    dragCells(dataCell(container, 0, 0), dataCell(container, 1, 1));

    expect(container.textContent).toContain('Selected 4');
    expect(dataCell(container, 0, 0).className).toContain('frozenCell');
    expect(dataCell(container, 0, 0).className).toContain('selectedCell');
    expect(dataCell(container, 0, 1).className).toContain('selectedCell');
  });

  // 【補足】列を並べ替えた後のキーボードのコピー（copy イベント）が、表示上の列順で出力されることを確認する。
  it('copies reordered selections from the keyboard copy event', () => {
    const container = renderWideTable();

    dragColumn(container, 'Move Score', 'Move Team');
    dragCells(dataCell(container, 0, 0), dataCell(container, 1, 1));
    const scroller = container.querySelector('table')?.parentElement;
    expect(scroller).toBeDefined();
    const { event, setData } = dispatchCopy(scroller!);

    expect(event.defaultPrevented).toBe(true);
    expect(setData).toHaveBeenCalledWith(
      'text/plain',
      ['10\tAlpha', '2\tBeta'].join('\n'),
    );
  });

  // 【補足】先頭列を固定した後でも、並べ替え済みの選択が正しい順でコピーされることを確認する。
  it('copies reordered selections after freezing the first column', () => {
    const writeText = mockClipboard();
    const container = renderWideTable();

    dragColumn(container, 'Move Score', 'Move Team');
    freezeFirstColumn(container, 'Score');
    dragCells(dataCell(container, 0, 0), dataCell(container, 1, 1));
    click(textButton(container, 'Copy text'));

    expect(writeText).toHaveBeenCalledWith(['10\tAlpha', '2\tBeta'].join('\n'));
  });

  // 【補足】メニューからコピーした後、チェックマーク等の「コピー済み」表示が出ることを確認する。
  it('shows checkmark feedback after copying from the menu', async () => {
    vi.useFakeTimers();
    mockClipboard();
    const container = renderTable();

    copyTableText(container);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(
      button(container, 'Copy').querySelector('.lucide-check'),
    ).not.toBeNull();
    expect(container.textContent).toContain('Copied!');
    expect(container.textContent).not.toContain('Copy');

    await act(async () => {
      vi.advanceTimersByTime(2000);
    });

    expect(container.textContent).not.toContain('✓');
    expect(container.textContent).toContain('Copy');
  });

  // 【補足】開発時の StrictMode はエフェクトを 2 回実行（マウント→アンマウント→再マウント）するが、
  // その場合でもコピー完了表示が壊れないことを確認する（クリーンアップ処理の不備を検出する）。
  it('keeps copy feedback working under StrictMode effect replay', async () => {
    mockClipboard();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        <StrictMode>
          <I18nProvider language="en">
            <EnhancedMarkdownTable>
              <thead>
                <tr>
                  <th>Team</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>Alpha</td>
                </tr>
              </tbody>
            </EnhancedMarkdownTable>
          </I18nProvider>
        </StrictMode>,
      );
    });
    mounted.push({ root, container });

    copyTableText(container);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain('Copied!');
  });

  // 【補足】fake timer（vi.useFakeTimers）で時間を進め、2 回目のコピーから表示時間を数え直すこと、
  // つまり 1 回目のタイマーで最新の「Copied!」表示が早く消えないことを確認する。
  it('keeps copy feedback visible for the latest click', async () => {
    vi.useFakeTimers();
    mockClipboard();
    const container = renderTable();

    copyTableText(container);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    copyTableText(container);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      vi.advanceTimersByTime(1000);
    });

    expect(container.textContent).toContain('Copied!');
    expect(container.textContent).not.toContain('Copy');

    await act(async () => {
      vi.advanceTimersByTime(1000);
    });

    expect(container.textContent).not.toContain('Copied!');
    expect(container.textContent).toContain('Copy');
  });

  // 【補足】ソート等で見えている表の内容が変わったら「Copied!」表示を元に戻すことを確認する
  // （現在の内容がコピー済みだと誤解させないため）。
  it('resets copy feedback when visible table data changes', async () => {
    vi.useFakeTimers();
    mockClipboard();
    const container = renderTable();

    copyTableText(container);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain('Copied!');

    click(button(container, 'Sort by Score'));

    expect(container.textContent).not.toContain('Copied!');
    expect(container.textContent).toContain('Copy');
  });

  // 【補足】クリップボード書き込み完了前に表が変わった場合、遅れて届いた完了通知で「Copied!」を出さないことを確認する。
  it('ignores stale copy feedback after visible data changes', async () => {
    const clipboard = mockClipboardDelayed();
    const container = renderTable();

    copyTableText(container);
    click(button(container, 'Sort by Score'));

    await act(async () => {
      clipboard.resolveCopy();
      await Promise.resolve();
    });

    expect(container.textContent).not.toContain('Copied!');
    expect(container.textContent).toContain('Copy');
  });

  // 【補足】フィルターで表示行が変わったときもコピー完了表示を元に戻すことを確認する。
  it('resets copy feedback when filters change visible rows', async () => {
    vi.useFakeTimers();
    mockClipboard();
    const container = renderTable();

    copyTableText(container);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain('Copied!');

    click(button(container, 'Filter Team'));
    const beta = container.querySelector<HTMLElement>(
      '[data-name="markdown-table-filter-option-0-1"]',
    );
    expect(beta).not.toBeNull();
    click(beta!);
    click(textButton(container, 'Confirm'));

    expect(container.textContent).not.toContain('Copied!');
    expect(container.textContent).toContain('Copy');
  });

  // 【補足】クリップボード書き込みが失敗したら「コピー済み」表示を出さないことを確認する。
  it('does not show copied feedback when clipboard write fails', async () => {
    mockClipboardRejecting();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const container = renderTable();

    copyTableText(container);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(warn).toHaveBeenCalled();
    expect(container.textContent).not.toContain('Copied!');
    expect(container.textContent).toContain('Copy');
  });

  // 【補足】セル選択のコピー後にテキストでの完了表示が出ることを確認する。
  it('shows text feedback after copying a selection', async () => {
    vi.useFakeTimers();
    mockClipboard();
    const container = renderTable();

    dragCells(dataCell(container, 0, 0), dataCell(container, 0, 0));

    await act(async () => {
      textButton(container, 'Copy text').click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain('Copied!');
    expect(container.textContent).not.toContain('Copy text');
    expect(textButton(container, 'Copied!').querySelector('svg')).toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(2000);
    });

    expect(container.textContent).toContain('Copy text');
  });

  // 【補足】選択範囲が変わったら、選択コピーの完了表示を元に戻すことを確認する。
  it('resets selection copy feedback when the selection changes', async () => {
    vi.useFakeTimers();
    mockClipboard();
    const container = renderTable();

    dragCells(dataCell(container, 0, 0), dataCell(container, 0, 0));

    await act(async () => {
      textButton(container, 'Copy text').click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain('Copied!');

    dragCells(dataCell(container, 1, 0), dataCell(container, 1, 0));

    expect(container.textContent).not.toContain('Copied!');
    expect(container.textContent).toContain('Copy text');
  });

  // 【補足】選択コピーの完了前に選択が変わった場合、遅れて届いた完了通知を無視することを確認する。
  it('ignores stale selection copy feedback after selection changes', async () => {
    const clipboard = mockClipboardDelayed();
    const container = renderTable();

    dragCells(dataCell(container, 0, 0), dataCell(container, 0, 0));
    act(() => {
      textButton(container, 'Copy text').click();
    });
    dragCells(dataCell(container, 1, 0), dataCell(container, 1, 0));

    await act(async () => {
      clipboard.resolveCopy();
      await Promise.resolve();
    });

    expect(container.textContent).not.toContain('Copied!');
    expect(container.textContent).toContain('Copy text');
  });

  // 【補足】表の列構成が変わったら（別の表として扱い）、ソート・フィルター・選択などの操作状態をリセットすることを確認する。
  it('resets interactive state when table columns change', () => {
    const container = document.createElement('div');
    const portalRoot = document.createElement('div');
    portalRoot.dataset.webShellPortalRoot = '';
    portalRoot.dataset.webShellShadcn = '';
    document.body.appendChild(container);
    document.body.appendChild(portalRoot);
    const root = createRoot(container);
    const render = (children: ReactNode) => {
      act(() => {
        root.render(
          <WebShellPortalRootContext.Provider value={portalRoot}>
            <I18nProvider language="en">
              <EnhancedMarkdownTable>{children}</EnhancedMarkdownTable>
            </I18nProvider>
          </WebShellPortalRootContext.Provider>,
        );
      });
    };

    render([
      <thead key="head">
        <tr>
          <th>Team</th>
          <th>Score</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>Alpha</td>
          <td>10</td>
        </tr>
      </tbody>,
    ]);
    click(textButton(container, 'Custom columns'));
    click(customColumnCheckbox(document.body, 'Team'));
    expect(rowTexts(container)).toEqual(['10']);

    render([
      <thead key="head">
        <tr>
          <th>Name</th>
          <th>Value</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>Beta</td>
          <td>20</td>
        </tr>
      </tbody>,
    ]);

    expect(rowTexts(container)).toEqual(['Beta|20']);
    mounted.push({ root, container, portalRoot });
  });

  // 【補足】列を非表示にしたら、その列のフィルターとソートも解除することを確認する。
  it('clears hidden column filters and sort', () => {
    const container = renderTable();

    click(button(container, 'Sort by Team'));
    click(button(container, 'Sort by Team, ascending'));
    click(button(container, 'Filter Team'));
    const beta = container.querySelector<HTMLElement>(
      '[data-name="markdown-table-filter-option-0-1"]',
    );
    expect(beta).not.toBeNull();
    click(beta!);
    click(textButton(container, 'Confirm'));
    expect(rowTexts(container)).toEqual(['Gamma|30', 'Alpha|10']);

    toggleTableColumn(container, 'Team');

    expect(rowTexts(container)).toEqual(['10', '2', '30']);
    expect(container.textContent).toContain('3 rows');
  });

  // 【補足】選択範囲の間に非表示列があっても、コピー結果には含めないことを確認する。
  it('selection copy skips hidden columns between selected cells', () => {
    const writeText = mockClipboard();
    const container = renderWideTable();

    toggleTableColumn(container, 'Region');
    dragCells(dataCell(container, 0, 0), dataCell(container, 1, 1));
    click(textButton(container, 'Copy text'));

    expect(writeText).toHaveBeenCalledWith(['Alpha\t10', 'Beta\t2'].join('\n'));
  });

  // 【補足】表にフォーカスがある状態での copy イベントで、選択セルがコピーされることを確認する。
  it('copies selected cells from the focused keyboard copy event', () => {
    const container = renderTable();
    const outsideButton = document.createElement('button');
    document.body.appendChild(outsideButton);
    outsideButton.focus();

    dragCells(dataCell(container, 0, 0), dataCell(container, 1, 1));
    const scroller = container.querySelector('table')?.parentElement;
    expect(scroller).toBeDefined();
    expect(document.activeElement).toBe(scroller);
    const { event, setData } = dispatchCopy(document.activeElement!);

    expect(event.defaultPrevented).toBe(true);
    expect(setData).toHaveBeenCalledWith(
      'text/plain',
      ['Alpha\t10', 'Beta\t2'].join('\n'),
    );
    outsideButton.remove();
  });

  // 【補足】セル選択ではなく通常のテキスト選択がある場合は、ブラウザ標準のコピーに任せることを確認する。
  it('keeps native text selection copy behavior', () => {
    const container = renderTable();
    const selection = document.getSelection();
    const range = document.createRange();
    range.selectNodeContents(dataCell(container, 0, 0));
    act(() => {
      selection?.removeAllRanges();
      selection?.addRange(range);
    });

    const scroller = container.querySelector<HTMLElement>('div[tabindex="0"]');
    expect(scroller).not.toBeNull();
    const { event, setData } = dispatchCopy(scroller!);

    expect(event.defaultPrevented).toBe(false);
    expect(setData).not.toHaveBeenCalled();
  });

  // 【補足】表の外から表の中にまたがるテキスト選択でも、ブラウザ標準のコピーに任せることを確認する。
  it('keeps cross-boundary native text selection copy behavior', () => {
    const container = renderTable();
    const outside = document.createElement('span');
    outside.textContent = 'outside';
    document.body.appendChild(outside);
    const selection = document.getSelection();
    const range = document.createRange();
    const startNode = dataCell(container, 0, 0).firstChild;
    const endNode = outside.firstChild;
    expect(startNode).not.toBeNull();
    expect(endNode).not.toBeNull();
    range.setStart(startNode!, 0);
    range.setEnd(endNode!, outside.textContent.length);
    act(() => {
      selection?.removeAllRanges();
      selection?.addRange(range);
    });

    const scroller = container.querySelector<HTMLElement>('div[tabindex="0"]');
    expect(scroller).not.toBeNull();
    const { event, setData } = dispatchCopy(scroller!);

    expect(event.defaultPrevented).toBe(false);
    expect(setData).not.toHaveBeenCalled();
    outside.remove();
  });

  // 【補足】マウスでセルを選択する際、ブラウザのテキスト選択が同時に起きないよう抑止することを確認する。
  it('prevents native text selection when selecting cells with the mouse', () => {
    const container = renderTable();
    const event = new MouseEvent('mousedown', {
      bubbles: true,
      button: 0,
      cancelable: true,
    });

    act(() => {
      dataCell(container, 0, 0).dispatchEvent(event);
    });

    expect(event.defaultPrevented).toBe(true);
  });

  // 【補足】window の blur 後は、マウス移動で選択範囲を広げ続けないことを確認する。
  it('stops extending a selection after window blur', () => {
    const writeText = mockClipboard();
    const container = renderTable();
    const from = dataCell(container, 0, 0);
    const to = dataCell(container, 1, 1);

    act(() => {
      from.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, button: 0 }),
      );
      window.dispatchEvent(new Event('blur'));
      to.dispatchEvent(
        new MouseEvent('mouseover', { bubbles: true, relatedTarget: from }),
      );
    });
    click(textButton(container, 'Copy text'));

    expect(writeText).toHaveBeenCalledWith('Alpha');
  });

  // 【補足】タッチ操作のドラッグでもセルを範囲選択できることを確認する。
  it('selects cells with touch drag', () => {
    const writeText = mockClipboard();
    const container = renderTable();
    const from = dataCell(container, 0, 0);
    const to = dataCell(container, 1, 1);
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: vi.fn(() => to),
    });

    act(() => {
      from.dispatchEvent(
        touchEvent('touchstart', [{ clientX: 1, clientY: 1 }]),
      );
      from.dispatchEvent(touchEvent('touchmove', [{ clientX: 2, clientY: 2 }]));
      from.dispatchEvent(touchEvent('touchend', []));
    });
    click(textButton(container, 'Copy text'));

    expect(writeText).toHaveBeenCalledWith(['Alpha\t10', 'Beta\t2'].join('\n'));
  });

  // 【補足】フィルターメニューを別の列に切り替えたとき、入力途中（下書き）の状態がリセットされることを確認する。
  it('resets filter menu draft state when switching columns', async () => {
    const container = renderWideTable();

    click(button(container, 'Filter Team'));
    const teamSearch = container.querySelector<HTMLInputElement>(
      'input[name="markdown-table-option-search-0"]',
    );
    expect(teamSearch).not.toBeNull();
    inputValue(teamSearch!, 'Al');

    click(button(container, 'Filter Score'));
    await act(async () => {
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => resolve()),
      );
    });
    const scoreSearch = container.querySelector<HTMLInputElement>(
      'input[name="markdown-table-option-search-2"]',
    );
    expect(scoreSearch?.value).toBe('');
  });

  // 【補足】フィルターメニューが開いた状態で別の見出し操作（ソート等）をクリックすると、
  // メニューが閉じ、かつそのクリック操作も 1 回で実行されることを確認する。
  it('lets an outside header action close the filter and run immediately', async () => {
    const container = renderTable();

    click(button(container, 'Filter Team'));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const scoreSort = button(container, 'Sort by Score');
    act(() => {
      scoreSort.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });
    act(() => {
      scoreSort.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, button: 0 }),
      );
      scoreSort.dispatchEvent(
        new MouseEvent('mouseup', { bubbles: true, button: 0 }),
      );
      scoreSort.dispatchEvent(
        new MouseEvent('click', { bubbles: true, button: 0 }),
      );
    });

    expect(container.textContent).not.toContain('Custom filter');
    expect(rowTexts(container)).toEqual(['Beta|2', 'Alpha|10', 'Gamma|30']);
  });

  // 【補足】フィルターメニューの外側クリックでメニューが閉じることを確認する。
  it('closes the filter menu when clicking outside it', () => {
    const container = renderTable();

    click(button(container, 'Filter Team'));
    expect(container.textContent).toContain('Custom filter');
    act(() => {
      dataCell(container, 0, 0).dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, button: 0 }),
      );
    });

    expect(container.textContent).not.toContain('Custom filter');
  });

  // 【補足】Escape でフィルターメニューを閉じたら、フォーカスがフィルターボタンに戻ることを確認する（アクセシビリティ）。
  it('returns focus to the filter trigger when Escape closes the menu', async () => {
    const container = renderTable();
    const filterButton = button(container, 'Filter Team');

    click(filterButton);
    expect(container.textContent).toContain('Custom filter');
    expect(
      container.querySelector<HTMLInputElement>(
        'input[name="markdown-table-option-search-0"]',
      ),
    ).toBe(document.activeElement);

    act(() => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }),
      );
    });
    await act(async () => {
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => resolve()),
      );
    });

    expect(container.textContent).not.toContain('Custom filter');
    expect(document.activeElement).toBe(filterButton);
  });

  // 【補足】フィルターのポップオーバー内で Tab キーのフォーカスが循環し外に出ない（フォーカストラップ）ことを確認する。
  it('keeps focus within the filter popover', () => {
    const container = renderTable();

    click(button(container, 'Filter Team'));
    const menu = container.querySelector<HTMLElement>('[role="dialog"]');
    expect(menu).not.toBeNull();
    const focusableElements = Array.from(
      menu!.querySelectorAll<HTMLElement>('button, input, select'),
    ).filter((element) => !element.hasAttribute('disabled'));
    expect(focusableElements.length).toBeGreaterThan(1);
    focusableElements[0]!.focus();

    act(() => {
      focusableElements[0]!.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          cancelable: true,
          key: 'Tab',
          shiftKey: true,
        }),
      );
    });

    expect(document.activeElement).toBe(
      focusableElements[focusableElements.length - 1],
    );
  });

  // 【補足】フォーカスがポップオーバーの外にあるときは Tab を横取りしないことを確認する。
  it('does not trap Tab when focus is outside the filter popover', () => {
    const container = renderTable();
    const outsideButton = document.createElement('button');
    document.body.appendChild(outsideButton);

    click(button(container, 'Filter Team'));
    act(() => outsideButton.focus());
    const event = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      key: 'Tab',
    });
    act(() => {
      document.dispatchEvent(event);
    });

    expect(event.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(outsideButton);
    outsideButton.remove();
  });

  // 【補足】スクロールでフィルターメニューが閉じることを確認する（位置ずれを防ぐため）。
  it('closes the filter menu on scroll', () => {
    const container = renderTable();

    click(button(container, 'Filter Team'));
    expect(container.textContent).toContain('Custom filter');
    const filterMenu = container.querySelector<HTMLElement>(
      '[data-markdown-table-filter-owner]',
    );
    act(() => {
      filterMenu!.dispatchEvent(new Event('scroll'));
    });
    expect(container.textContent).toContain('Custom filter');

    const unrelatedPopover = document.createElement('div');
    unrelatedPopover.dataset.markdownTableFilterOwner = 'unrelated';
    document.body.appendChild(unrelatedPopover);
    act(() => {
      unrelatedPopover.dispatchEvent(new Event('scroll'));
    });
    unrelatedPopover.remove();

    expect(container.textContent).not.toContain('Custom filter');
  });

  // 【補足】フィルターメニューには並べ替えや列の表示切り替えを含めないことを確認する。
  it('keeps sorting and column visibility out of the filter menu', () => {
    const container = renderTable();

    click(button(container, 'Filter Team'));

    expect(container.textContent).not.toContain('Hide column');
    expect(container.textContent).not.toContain('Sort ascending');
    expect(container.textContent).not.toContain('Sort descending');
  });

  // 【補足】行詳細に出す項目は、表の列の表示/非表示とは独立して設定できることを確認する。
  it('controls row-detail fields independently from table columns', () => {
    const container = renderTable();

    const detailsButton = button(container, 'View details for row 2');
    click(detailsButton);
    const detailsId = detailsButton.getAttribute('aria-controls');
    expect(detailsId).toBeTruthy();
    const details = container.ownerDocument.getElementById(detailsId!);
    expect(details).not.toBeNull();
    expect(details?.textContent).toContain('Team');
    expect(details?.textContent).toContain('Beta');
    expect(details?.textContent).toContain('Score');
    expect(details?.textContent).toContain('2');

    toggleDetailColumn(container, 'Team');
    expect(details?.textContent).not.toContain('Team');
    expect(details?.textContent).not.toContain('Beta');
    expect(details?.textContent).toContain('Score');
    expect(details?.textContent).toContain('2');
    expect(container.querySelector('thead')?.textContent).toContain('Team');
  });

  // 【補足】行詳細を開いている行がフィルターで除外されたら、行詳細も閉じることを確認する。
  it('closes row details when the row is filtered out', () => {
    const container = renderTable();

    click(button(container, 'View details for row 2'));
    click(button(container, 'Filter Team'));
    const beta = container.querySelector<HTMLElement>(
      '[data-name="markdown-table-filter-option-0-1"]',
    );
    expect(beta).not.toBeNull();
    click(beta!);
    click(textButton(container, 'Confirm'));

    expect(rowTexts(container)).toEqual(['Alpha|10', 'Gamma|30']);
    expect(container.textContent).not.toContain('Row details');
    expect(container.textContent).not.toContain('Beta');
  });

  // 【補足】501 行を超える巨大な表は、拡張機能を使わず fallback（素の表）を表示することを確認する（性能対策）。
  it('falls back for oversized tables', () => {
    const rows = Array.from({ length: 501 }, (_, index) => (
      <tr key={index}>
        <td>{index}</td>
      </tr>
    ));
    const container = renderTableContent(
      [
        <thead key="head">
          <tr>
            <th>Value</th>
          </tr>
        </thead>,
        <tbody key="body">{rows}</tbody>,
      ],
      'en',
      <table>
        <tbody>
          <tr>
            <td>plain fallback</td>
          </tr>
        </tbody>
      </table>,
    );

    expect(container.textContent).toContain('plain fallback');
    expect(container.textContent).not.toContain('Copy');
  });

  // 【補足】列を解析できない表も fallback 表示になることを確認する。
  it('falls back when a table has no parsed columns', () => {
    const container = renderTableContent(
      <tbody>
        <tr />
      </tbody>,
      'en',
      <table>
        <tbody>
          <tr>
            <td>plain fallback</td>
          </tr>
        </tbody>
      </table>,
    );

    expect(container.textContent).toContain('plain fallback');
    expect(container.textContent).not.toContain('Copy');
  });

  // 【補足】データ行が無い表では「データなし」のメッセージを出し、フィルターで 0 件になった場合のメッセージと区別することを確認する。
  it('shows a distinct message for empty tables', () => {
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Value</th>
        </tr>
      </thead>,
    ]);

    expect(container.textContent).toContain('This table has no data.');
    expect(container.textContent).not.toContain('No rows match the filters.');
  });

  // 【補足】<tfoot> の行（合計行など）も表示されることを確認する。
  it('keeps footer rows visible', () => {
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Item</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>Alpha</td>
        </tr>
      </tbody>,
      <tfoot key="foot">
        <tr>
          <td>Total</td>
        </tr>
      </tfoot>,
    ]);

    expect(rowTexts(container)).toEqual(['Alpha', 'Total']);
  });

  // 【補足】<thead>/<tbody> を介さず <tr> が直接子要素として渡された場合も表として解析できることを確認する。
  it('parses direct table row children', () => {
    const container = renderTableContent([
      <tr key="head">
        <th>Team</th>
        <th>Score</th>
      </tr>,
      <tr key="alpha">
        <td>Alpha</td>
        <td>10</td>
      </tr>,
    ]);

    expect(container.textContent).toContain('Copy');
    expect(rowTexts(container)).toEqual(['Alpha|10']);
  });

  // 【補足】ツールバー等の新しいコントロールのラベルが言語設定に応じて翻訳されることを確認する。
  it('localizes the new controls', () => {
    const longText =
      '这是一段足够长的中文备注，用来触发表格里的长文本折叠和统一展开控制，并验证本地化文案在工具栏和行详情中都能正确显示，避免后续回归。';
    const container = renderTableContent(
      [
        <thead key="head">
          <tr>
            <th>Team</th>
            <th>Note</th>
          </tr>
        </thead>,
        <tbody key="body">
          <tr>
            <td>Alpha</td>
            <td>{longText}</td>
          </tr>
          <tr>
            <td>Beta</td>
            <td></td>
          </tr>
        </tbody>,
      ],
      'zh-CN',
    );

    expect(container.textContent).toContain('复制');
    expect(container.textContent).toContain('标准密度');
    expect(container.textContent).toContain('展开文本');
    expect(container.textContent).toContain('详情');

    click(textButton(container, '展开文本'));
    expect(container.textContent).toContain('收起文本');
    click(button(container, '查看第 2 行详情'));
    expect(container.textContent).toContain('(空白)');

    openColumnMenu(container, 'Team');
    expect(container.textContent).toContain('冻结首列');
    click(button(container, '筛选 Team'));
    expect(container.textContent).not.toContain('隐藏列');
    expect(container.textContent).not.toContain('升序排序');
  });
});

// 【補足】チャット応答の一部を選択してコピーする機能（utils/selectionClipboard.ts の
// getSelectedReplyContent）が、この拡張テーブルをどう扱うかを検証するテスト群。
// ツールバーや行詳細などの UI 部品はコピー結果に含めず、表のデータだけをテキスト/Markdown にすることを確認する。
describe('rendered table selection semantics', () => {
  // 【補足】Markdown 描画で列数が足りない行に補われた空セルも、コピー結果の空欄として保持されることを確認する。
  it('preserves renderer-padded empty cells in copied rows', () => {
    const container = renderTableContent([
      <thead key="head">
        <tr>
          <th>Name</th>
          <th>Value</th>
          <th>Extra</th>
        </tr>
      </thead>,
      <tbody key="body">
        <tr>
          <td>Alpha</td>
          <td></td>
          <td>42</td>
        </tr>
        <tr>
          <td>Beta</td>
        </tr>
      </tbody>,
    ]);
    const range = document.createRange();
    range.selectNodeContents(container);
    expect(getSelectedReplyContent(container, range)).toEqual({
      text: 'Name\tValue\tExtra\nAlpha\t\t42\nBeta\t\t',
      markdown:
        '| Name | Value | Extra |\n| --- | --- | --- |\n| Alpha |  | 42 |\n| Beta |  |  |',
    });
  });
  // 【補足】実際の表に data-selection-copy-table が付き、ヘッダー/行の操作用セルに
  // data-selection-copy-ignore が付いてコピー対象から除外されることを確認する。
  it('marks the real table interaction surface and omits toolbar/action chrome', () => {
    const container = renderTable();
    const range = document.createRange();
    range.selectNodeContents(container);
    expect(
      container.querySelector('[data-selection-copy-table] table'),
    ).not.toBeNull();
    expect(getSelectedReplyContent(container, range)).toEqual({
      text: 'Team\tScore\nAlpha\t10\nBeta\t2\nGamma\t30',
      markdown:
        '| Team | Score |\n| --- | --- |\n| Alpha | 10 |\n| Beta | 2 |\n| Gamma | 30 |',
    });
    expect(
      container
        .querySelector('thead th')
        ?.hasAttribute('data-selection-copy-ignore'),
    ).toBe(true);
    expect(
      container
        .querySelector('tbody td')
        ?.hasAttribute('data-selection-copy-ignore'),
    ).toBe(true);
  });
  // 【補足】「This table has no data.」という空表メッセージを、テキスト・Markdown どちらのコピー結果にも含めないことを確認する。
  it('omits an actual empty-table status from both copy projections', () => {
    const container = renderTableContent(
      <thead>
        <tr>
          <th>Name</th>
        </tr>
      </thead>,
    );
    expect(container.textContent).toContain('This table has no data.');
    const before = document.createElement('p');
    before.textContent = 'Before';
    container.prepend(before);
    const after = document.createElement('p');
    after.textContent = 'After';
    container.append(after);
    const range = document.createRange();
    range.selectNodeContents(container);
    const value = getSelectedReplyContent(container, range)!;
    expect(value.text).toBe('Before\nName\nAfter');
    expect(value.markdown).toBe('Before\n\n| Name |\n| --- |\n\nAfter');
  });
  // 【補足】展開中の行詳細はコピーに含めず、表のデータが重複せず 1 回だけ出力されることを確認する。
  it('omits expanded row details while keeping the visible table once', () => {
    const container = renderTable();
    click(button(container, 'View details for row 1'));
    expect(container.textContent).toContain('Row details');
    const range = document.createRange();
    range.selectNodeContents(container);
    const value = getSelectedReplyContent(container, range)!;
    expect(value.text).toBe('Team\tScore\nAlpha\t10\nBeta\t2\nGamma\t30');
    expect(value.markdown).not.toContain('Row details');
    expect(value.markdown.match(/Alpha/g)).toHaveLength(1);
  });
});
