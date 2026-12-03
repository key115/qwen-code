// @vitest-environment jsdom
// 【補足】このファイルの役割: GlobalTurnNavigation.tsx（セッション内の全ターンを縦の目盛り（tick）で表示し、
// クリック/キーボードでジャンプできるナビゲーション。DaemonTranscriptViewport.tsx から使われる）のテスト。
// 数千ターンでも DOM 行数を抑える仮想スクロール（virtualization）、ターンのメタデータ（ラベル等）を
// 表示範囲の分だけ遅延ロードすること、キーボード操作とフォーカス管理、ツールチップのプレビュー、
// 現在位置のハイライトとスクロール追従を検証する。
// 【補足】ストアは daemon/session/turn-navigation-store.ts の本物を使い、ネットワークを伴う loadOrdinal だけを
// spyOn でモックしている（どの位置のメタデータを読みに行ったかを呼び出し引数で検証するため）。
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { createDaemonTurnNavigationStore } from '../daemon/session/turn-navigation-store';
import { GlobalTurnNavigation } from './GlobalTurnNavigation';

// 【補足】i18n をモックし、翻訳関数 t は「引数があれば `Turn <index>`、無ければキー文字列そのもの」を返すようにする。
// これにより後のテストでボタン文言を 'history.retry' のようなキーで検索できる。
// vi.mock はファイル先頭へ巻き上げ（hoist）られ、import より先に適用される。
vi.mock('../i18n', () => ({
  useI18n: () => ({
    t: (key: string, values?: { index: number }) =>
      values ? `Turn ${values.index}` : key,
  }),
}));
let root: Root;
let container: HTMLDivElement;
// 【補足】各テスト後にアンマウント・DOM 除去し、vi.stubGlobal で差し替えたグローバル変数を元に戻す。
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  vi.unstubAllGlobals();
});

// 【補足】「末尾（最新側）のインデックスページがキャッシュ済み」という状態を作るヘルパー。
// 総ターン数 count のうち、最後の最大 200 件（1 ページ分）を Map<ページ開始位置, ページ> の形で返す。
// 例: count=5000 → キー 4800 に ordinal 4800〜4999 のターン情報を持つページ 1 つ。count=0 なら空の Map。
function tailPages(count: number) {
  const start = Math.max(0, count - 200);
  return new Map(
    count
      ? [
          [
            start,
            {
              start,
              end: count,
              snapshot: 'tail-snapshot',
              retainedBytes: 100,
              turns: Array.from({ length: count - start }, (_, index) => ({
                ordinal: start + index,
                turnId: `turn-${start + index}`,
                kind: 'prompt' as const,
                label: `Turn ${start + index + 1}`,
              })),
            },
          ],
        ]
      : [],
  );
}

// 【補足】テストの共通準備。
// 1. IS_REACT_ACT_ENVIRONMENT を true にして act() の警告を抑える
// 2. 本物のストアを作り、そのスナップショットを元に「準備完了（ready）・総ターン数 count」の state を作る
//    cachedTail=false なら末尾ページも未ロード（indexPages が空）の状態にする
// 3. loadOrdinal（指定位置のメタデータを読み込むメソッド）を、即座に成功する Promise を返すモックにする
// 4. GlobalTurnNavigation を描画し、検証用に load / select（onSelect のモック）/ state / store を返す
async function setup(count = 5000, cachedTail = true) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const store = createDaemonTurnNavigationStore();
  const state = {
    ...store.getSnapshot(),
    sessionId: 'session',
    mode: 'ready' as const,
    totalTurns: count,
    effectiveTurnCount: count,
    indexPages: tailPages(cachedTail ? count : 0),
  };
  const load = vi.spyOn(store, 'loadOrdinal').mockResolvedValue();
  const select = vi.fn();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () =>
    root.render(
      <GlobalTurnNavigation state={state} store={store} onSelect={select} />,
    ),
  );
  return { load, select, state, store };
}

// 【補足】rewind（巻き戻し）でターン数が 5000→10 に減っても、tabindex="0" の行（Tab キーで入れる入口）が
// 残っていることを確認する。以前の位置（4999）を指したままだとキーボードでナビゲーションに入れなくなるため。
it('keeps a keyboard entry point when a rewind reduces the turn count', async () => {
  const { state, store, select } = await setup();
  await act(async () =>
    root.render(
      <GlobalTurnNavigation
        state={{ ...state, totalTurns: 10, effectiveTurnCount: 10 }}
        store={store}
        onSelect={select}
      />,
    ),
  );
  expect(
    container
      .querySelector('[data-turn-ordinal="9"]')
      ?.getAttribute('tabindex'),
  ).toBe('0');
});

// 【補足】先頭までスクロールして、フォーカス中だった末尾の行が仮想ウィンドウ外（DOM から除去）になっても、
// 描画中のどれかの行に tabindex="0" が残ることを確認する（キーボード操作の入口を失わないため）。
// 'nav > div' はスクロールする要素。scrollTop を変えて scroll イベントを手動で発火させている（jsdom は自動では発火しない）。
it('keeps a Tab entry after scrolling the focused turn out of the virtual window', async () => {
  await setup();
  const scroll = container.querySelector<HTMLElement>('nav > div')!;
  await act(async () => {
    scroll.scrollTop = 0;
    scroll.dispatchEvent(new Event('scroll'));
  });
  expect(container.querySelector('[data-turn-ordinal="4999"]')).toBeNull();
  expect(
    container.querySelector('[data-turn-ordinal][tabindex="0"]'),
  ).not.toBeNull();
});

// 【補足】メタデータの読み込みが失敗した後は、ストアが indexPages を作り直して再通知しても自動で再試行せず、
// ユーザーが Retry ボタンを押したときだけ再読み込みすることを確認する（オフライン時に無限リトライしないため）。
it('waits for Retry after a metadata failure even when the store republishes its index map', async () => {
  const { state, store, select, load } = await setup();
  load.mockClear().mockRejectedValue(new Error('offline'));
  const scroll = container.querySelector<HTMLElement>('nav > div')!;
  await act(async () => {
    scroll.scrollTop = 0;
    scroll.dispatchEvent(new Event('scroll'));
  });
  expect(load).toHaveBeenCalledTimes(1);
  await act(async () =>
    root.render(
      <GlobalTurnNavigation
        state={{ ...state, indexPages: new Map() }}
        store={store}
        onSelect={select}
      />,
    ),
  );
  expect(load).toHaveBeenCalledTimes(1);
  const retry = [...container.querySelectorAll('button')].find(
    (button) => button.textContent === 'history.retry',
  )!;
  expect(retry).toBeDefined();
  await act(async () => retry.click());
  expect(load).toHaveBeenCalledTimes(2);
});

// 【補足】5000 ターンあっても描画される行は 40 未満（仮想スクロール）だが、aria-setsize=5000 で全体数を支援技術に伝え、
// 初期表示は末尾（ordinal 4999）で、末尾ページがキャッシュ済みなので追加読み込みが発生しないことを確認する。
it('represents all turns while bounding DOM rows and loading only visible metadata', async () => {
  const { load } = await setup();
  expect(container.querySelectorAll('[data-turn-ordinal]').length).toBeLessThan(
    40,
  );
  expect(container.querySelector('[aria-setsize="5000"]')).not.toBeNull();
  expect(container.querySelector('[data-turn-ordinal="4999"]')).not.toBeNull();
  expect(load).not.toHaveBeenCalled();
});

// 【補足】最初はターン 0 件で、後からターン数とキャッシュ済み末尾ページが届いた場合、末尾位置で初期化され、
// 余計な読み込みが起きないことを確認する。
it('initializes an empty session at its cached tail when the count arrives', async () => {
  const { state, store, select, load } = await setup(0);
  expect(load).not.toHaveBeenCalled();
  await act(async () =>
    root.render(
      <GlobalTurnNavigation
        state={{
          ...state,
          totalTurns: 5000,
          effectiveTurnCount: 5000,
          indexPages: tailPages(5000),
        }}
        store={store}
        onSelect={select}
      />,
    ),
  );
  expect(container.querySelector('[data-turn-ordinal="4999"]')).not.toBeNull();
  expect(load).not.toHaveBeenCalled();
});

// 【補足】先頭までスクロールしていたセッションから別セッション（sessionId が変化）に切り替えたとき、
// 前のセッションのスクロール位置（先頭）を引き継いでメタデータを読みに行かず、新セッションの末尾から表示することを確認する。
it.each([5000, 10000])(
  'initializes a different %i-turn session at its tail without loading the prior viewport',
  async (count) => {
    const { state, store, select, load } = await setup();
    const scroll = container.querySelector<HTMLElement>('nav > div')!;
    await act(async () => {
      scroll.scrollTop = 0;
      scroll.dispatchEvent(new Event('scroll'));
    });
    load.mockClear();
    await act(async () =>
      root.render(
        <GlobalTurnNavigation
          state={{
            ...state,
            sessionId: 'next-session',
            totalTurns: count,
            effectiveTurnCount: count,
            indexPages: tailPages(count),
          }}
          store={store}
          onSelect={select}
        />,
      ),
    );
    expect(
      container.querySelector(`[data-turn-ordinal="${count - 1}"]`),
    ).not.toBeNull();
    expect(load).not.toHaveBeenCalled();
  },
);

// 【補足】末尾ページが未キャッシュなら、表示中の末尾ページ（開始位置 4800）を 1 回だけ読み込むことを確認する。
it('loads the displayed tail metadata when it is missing', async () => {
  const { load } = await setup(5000, false);
  expect(container.querySelector('[data-turn-ordinal="4999"]')).not.toBeNull();
  expect(load).toHaveBeenCalledExactlyOnceWith(4800);
});

// 【補足】ユーザーが先頭までスクロールしたときに初めて先頭ページ（位置 0）を読み込む（必要時ロード）ことを確認する。
it('loads the first page on demand when the reader scrolls there', async () => {
  const { load } = await setup();
  load.mockClear();
  const scroll = container.querySelector<HTMLElement>('nav > div')!;
  await act(async () => {
    scroll.scrollTop = 0;
    scroll.dispatchEvent(new Event('scroll'));
  });
  expect(load).toHaveBeenCalledExactlyOnceWith(0);
});

// 【補足】Home キーで先頭（未ロードでも）にフォーカスが移り、クリックで onSelect(0) が呼ばれ先頭ページを読み込むこと、
// End キーで末尾（4999）へフォーカスが戻ることを確認する。
it('moves keyboard focus to unloaded first and last turns and selects on click', async () => {
  const { select, load } = await setup();
  load.mockClear();
  const last = container.querySelector<HTMLButtonElement>(
    '[data-turn-ordinal="4999"]',
  )!;
  await act(async () =>
    last.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Home', bubbles: true }),
    ),
  );
  const first = container.querySelector<HTMLButtonElement>(
    '[data-turn-ordinal="0"]',
  )!;
  expect(document.activeElement).toBe(first);
  await act(async () => first.click());
  expect(select).toHaveBeenLastCalledWith(0);
  expect(load).toHaveBeenCalledExactlyOnceWith(0);
  await act(async () =>
    first.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'End', bubbles: true }),
    ),
  );
  expect(document.activeElement?.getAttribute('data-turn-ordinal')).toBe(
    '4999',
  );
});

// 【補足】目盛りのボタン自体はテキストを持たず（aria-label のみ）、キーボードでフォーカスしたときにツールチップで
// ラベルと詳細をプレビューすること、フォーカスだけでは追加の読み込みをしないこと、Escape でツールチップが閉じることを確認する。
it('shows a preview on keyboard focus while the tick stays text-free', async () => {
  const { state, store, select, load } = await setup();
  const entry = {
    ordinal: 4999,
    turnId: 'last',
    kind: 'prompt' as const,
    label: 'Review the change',
    detail: 'The change preserves continuous scrolling.',
  };
  await act(async () =>
    root.render(
      <GlobalTurnNavigation
        state={{
          ...state,
          indexPages: new Map([
            [
              4800,
              {
                start: 4800,
                end: 5000,
                snapshot: 's',
                retainedBytes: 100,
                turns: [entry],
              },
            ],
          ]),
        }}
        store={store}
        onSelect={select}
      />,
    ),
  );
  const button = container.querySelector<HTMLButtonElement>(
    '[data-turn-ordinal="4999"]',
  )!;
  expect(button.textContent).toBe('');
  expect(button.getAttribute('aria-label')).toContain(entry.label);
  const requestsBeforeFocus = load.mock.calls.length;
  await act(async () => button.focus());
  const tooltip = document.querySelector('[role="tooltip"]');
  expect(tooltip?.textContent).toContain(entry.label);
  expect(tooltip?.textContent).toContain(entry.detail);
  expect(load.mock.calls.length).toBe(requestsBeforeFocus);
  await act(async () =>
    button.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    ),
  );
  expect(document.querySelector('[role="tooltip"]')).toBeNull();
});

// 【補足】follow（本文のスクロール位置から算出された表示中ターンの範囲 start〜end と現在ターン current）を渡すと、
// current の行に aria-current="location" が付き、範囲内の 5 行（4〜8）に data-in-current-range が付くことを確認する。
it('highlights the scroll-followed turn and marks the visible range', async () => {
  const { state, store, select } = await setup(40);
  await act(async () =>
    root.render(
      <GlobalTurnNavigation
        state={state}
        store={store}
        follow={{ start: 4, end: 8, current: 6 }}
        onSelect={select}
      />,
    ),
  );
  expect(
    container
      .querySelector('[aria-current="location"]')
      ?.getAttribute('data-turn-ordinal'),
  ).toBe('6');
  expect(container.querySelectorAll('[data-in-current-range]').length).toBe(5);
});

// 【補足】クリックで選択したターンが読み込み中（status: 'loading'）の間は、スクロール追従のターンより
// 選択中のターン（20）を現在位置として優先表示することを確認する（クリック直後に表示が戻ってしまうのを防ぐ）。
it('keeps a loading click selection visible ahead of the followed turn', async () => {
  const { state, store, select } = await setup(40);
  await act(async () =>
    root.render(
      <GlobalTurnNavigation
        state={{ ...state, selected: { ordinal: 20, status: 'loading' } }}
        store={store}
        follow={{ start: 4, end: 8, current: 6 }}
        onSelect={select}
      />,
    ),
  );
  expect(
    container
      .querySelector('[aria-current="location"]')
      ?.getAttribute('data-turn-ordinal'),
  ).toBe('20');
});

// 【補足】follow 情報が無いときは、確定済みの選択（status: 'ready'）を現在位置として表示することを確認する。
it('falls back to the settled selection when no follow range is reported', async () => {
  const { state, store, select } = await setup(40);
  await act(async () =>
    root.render(
      <GlobalTurnNavigation
        state={{ ...state, selected: { ordinal: 20, status: 'ready' } }}
        store={store}
        onSelect={select}
      />,
    ),
  );
  expect(
    container
      .querySelector('[aria-current="location"]')
      ?.getAttribute('data-turn-ordinal'),
  ).toBe('20');
});

// 【補足】現在の目盛りを中央に寄せるのではなく、見えなくなるときだけ端に合わせてスクロールする（edge-scroll）ことを確認する。
// 1. 初期状態: 末尾表示なので scrollTop = 全体の高さ(500 行 × 行高 16px) − 表示高さ 360px
// 2. current=10 にすると見える位置まで移動し scrollTop = 10 × 16 = 160
// 3. current=13 は既に表示範囲内なのでスクロールしない（160 のまま）
it('edge-scrolls the rail to keep the current tick visible instead of centering it', async () => {
  const { state, store, select } = await setup(500);
  const scroll = container.querySelector<HTMLElement>('nav > div')!;
  expect(scroll.scrollTop).toBe(500 * 16 - 360);
  await act(async () =>
    root.render(
      <GlobalTurnNavigation
        state={state}
        store={store}
        follow={{ start: 8, end: 12, current: 10 }}
        onSelect={select}
      />,
    ),
  );
  expect(scroll.scrollTop).toBe(160);
  await act(async () =>
    root.render(
      <GlobalTurnNavigation
        state={state}
        store={store}
        follow={{ start: 11, end: 14, current: 13 }}
        onSelect={select}
      />,
    ),
  );
  expect(scroll.scrollTop).toBe(160);
});
