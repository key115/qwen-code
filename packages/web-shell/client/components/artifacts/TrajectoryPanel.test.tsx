// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: TrajectoryPanel.tsx（アーティファクトパネルの「軌跡（trajectory）」タブ本体）の
// 結合寄りの単体テスト。実際の `qwen serve` セッションのトランスクリプト 1 ページ（__fixtures__/transcript-page.json）や
// 手組みの DaemonEvent を、本物のページローダー（createTrajectoryPageLoader）とライブストア
// （createTrajectoryLiveStore）経由で流し込み、jsdom 上に描画された表・集計バー・概観・詳細ビューを検証する。
// 主な describe:
// - 'execution following': ライブ追従（Live / 一時停止 / 最新へ戻る）と実行ストリップの挙動。
// - 'TrajectoryPanel': 表の構築、詳細ビュー、失敗表示、読み込み・空状態、キーボード操作、概観、過去ページの遡り。
// - 'collapsible trajectory': ターン・リクエストの折りたたみと、更新をまたいだ折りたたみ状態の保持。
// - 'trajectory diagnostic filters': 検索・種別・状態フィルターと一時展開、検索カバレッジ表示。
// - ファイル末尾のトップレベル it: フィルターと時間範囲が重なった場合の「表示（reveal）」の扱いなど。
// jsdom はレイアウト計算をしないため、仮想スクロール（virtualizer）が行を描けるよう
// offsetHeight / scrollTop / scrollHeight を beforeAll で差し替えている点に注意。

import {
  afterAll,
  afterEach,
  onTestFinished,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonEvent } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { TrajectoryPanel } from './TrajectoryPanel';
import { createTrajectoryPageLoader } from '../../trajectory/transcriptPageLoader';
import { TrajectoryLiveContext } from '../../trajectory/trajectory-live-context';
import {
  createTrajectoryLiveStore,
  type TrajectoryLiveStore,
} from '../../trajectory/trajectory-live-store';
import styles from './TrajectoryPanel.module.css';
import type {
  TrajectoryPageLoader,
  TrajectoryPageResult,
} from '../../trajectory/useTrajectoryWindow';
import transcriptPage from '../../trajectory/__fixtures__/transcript-page.json' with { type: 'json' };

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

/** One page of a real `qwen serve` session; see the projection tests. （実際の `qwen serve` セッションの 1 ページ分。射影（projection）側のテストも参照） */
const REAL_EVENTS = transcriptPage.events as unknown as DaemonEvent[];

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

// The virtualizer sizes its viewport from `offsetHeight`, which jsdom reports
// as zero for every element. Without a stubbed box it would mount no rows and
// every assertion about the table would pass vacuously.
//
// 日本語
// 仮想スクロール（virtualizer）は表示領域の大きさを `offsetHeight` から求めるが、jsdom はどの要素でも 0 を返す。
// 箱の大きさを差し替えないと行が 1 つも描画されず、表に関するアサーションがすべて「空振りで成功」してしまう。
const VIEWPORT_HEIGHT = 900;
const BOX_PROPS = ['offsetHeight', 'offsetWidth'] as const;
const originalBoxes = new Map<string, PropertyDescriptor | undefined>();
// jsdom performs no layout, so its own `scrollTop` is pinned at 0 and an
// offset the panel puts back would be unobservable. Backing it with real
// storage is what lets the restore be asserted at all.
//
// 日本語
// jsdom はレイアウトを行わないため、組み込みの `scrollTop` は常に 0 のままで、パネルが書き戻した
// スクロール位置を観測できない。実際に値を保存する仕組みで裏打ちすることで、初めて位置の復元を検証できる。
// 【補足】WeakMap を使うのは、要素が破棄されたときに保存値も GC で一緒に回収されるようにするため。
const scrollTops = new WeakMap<HTMLElement, number>();
let originalScrollTop: PropertyDescriptor | undefined;
// Same reason as `scrollTop`: jsdom reports zero content height, which would
// make "opened at the bottom" and "never scrolled" the same observation.
//
// 日本語
// `scrollTop` と同じ理由。jsdom はコンテンツの高さを 0 と報告するため、
// 「最下部で開いた」と「一度もスクロールしていない」が同じ観測結果になってしまう。
const SCROLL_HEIGHT = 4000;
let originalScrollHeight: PropertyDescriptor | undefined;

// 【補足】全テストの前に HTMLElement.prototype の scrollTop / scrollHeight / offsetHeight / offsetWidth を
// Object.defineProperty で差し替える（元の定義は保存し、afterAll で戻す）。Java でいえばテスト用に
// プラットフォームのクラスへモンキーパッチを当てるイメージで、JS ではプロトタイプを書き換えれば全要素に効く。
// offsetHeight は 900（表示領域）、offsetWidth は 600 を返す。
beforeAll(() => {
  originalScrollTop = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    'scrollTop',
  );
  Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
    configurable: true,
    get(this: HTMLElement) {
      return scrollTops.get(this) ?? 0;
    },
    set(this: HTMLElement, value: number) {
      scrollTops.set(this, value);
    },
  });
  originalScrollHeight = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    'scrollHeight',
  );
  Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
    configurable: true,
    get: () => SCROLL_HEIGHT,
  });
  for (const prop of BOX_PROPS) {
    originalBoxes.set(
      prop,
      Object.getOwnPropertyDescriptor(HTMLElement.prototype, prop),
    );
    Object.defineProperty(HTMLElement.prototype, prop, {
      configurable: true,
      get: () => (prop === 'offsetHeight' ? VIEWPORT_HEIGHT : 600),
    });
  }
});

// 【補足】差し替えたプロパティを元に戻す。元々 prototype に定義が無かった場合は delete で取り除く。
// 他のテストファイルへ影響を残さないための後始末。
afterAll(() => {
  if (originalScrollTop) {
    Object.defineProperty(
      HTMLElement.prototype,
      'scrollTop',
      originalScrollTop,
    );
  } else {
    delete (HTMLElement.prototype as unknown as Record<string, unknown>)[
      'scrollTop'
    ];
  }
  if (originalScrollHeight) {
    Object.defineProperty(
      HTMLElement.prototype,
      'scrollHeight',
      originalScrollHeight,
    );
  } else {
    delete (HTMLElement.prototype as unknown as Record<string, unknown>)[
      'scrollHeight'
    ];
  }
  for (const [prop, descriptor] of originalBoxes) {
    if (descriptor) {
      Object.defineProperty(HTMLElement.prototype, prop, descriptor);
    } else {
      delete (HTMLElement.prototype as unknown as Record<string, unknown>)[
        prop
      ];
    }
  }
});

afterEach(() => {
  for (const { root, container } of mounted) {
    act(() => root.unmount());
    container.remove();
  }
  mounted.length = 0;
  vi.clearAllMocks();
});

// 【補足】TrajectoryPanel を描画するヘルパー。
// - loadPage: トランスクリプトのページローダー。undefined は「まだローダーが用意されていない」状態の再現。
// - liveStore: ライブ実行情報のストア。TrajectoryLiveContext.Provider 経由で渡す（null ならライブ追従なし）。
// - historyGapRevision: 履歴の欠落（再接続で取りこぼした区間など）を親が通知するための版数。
// - shadow: true なら Shadow DOM の中に描画する（Web Shell が他ページに埋め込まれる場合の再現。
//   document.activeElement が shadow host を指すなど、フォーカス周りの挙動が変わるため）。
async function render(
  loadPage: TrajectoryPageLoader | undefined,
  liveStore: TrajectoryLiveStore | null = null,
  historyGapRevision = 0,
  shadow = false,
): Promise<HTMLElement> {
  const container = document.createElement('div');
  const host = shadow ? document.createElement('div') : container;
  document.body.appendChild(host);
  if (shadow) host.attachShadow({ mode: 'open' }).append(container);
  const root = createRoot(container);
  mounted.push({ root, container: host });
  await act(async () => {
    root.render(
      <I18nProvider language="en">
        <TrajectoryLiveContext.Provider value={liveStore}>
          <TrajectoryPanel
            loadPage={loadPage}
            historyGapRevision={historyGapRevision}
          />
        </TrajectoryLiveContext.Provider>
      </I18nProvider>,
    );
  });
  return container;
}

// 【補足】テスト用イベント生成ヘルパー群:
// - page: ローダーが返す 1 ページ分の結果（既定は hasMore:false = これ以上古いページなし）。
// - userText: ユーザー発言（user_message_chunk）イベント。recordId はトランスクリプト上のレコード ID。
// - toolCall: 完了済みツール呼び出し（tool_call）イベント。qwenToolName でツール名を付ける。
// - timingFrame: 本文が空で _meta.timing だけを持つ agent_message_chunk。所要時間データの注入に使う。
// いずれも最小限のフィールドだけを持つため `as unknown as DaemonEvent` で型を合わせている
// （TS では無関係な型へ直接キャストできないので unknown を経由する）。
function page(
  events: readonly DaemonEvent[],
  extra: Partial<TrajectoryPageResult> = {},
): TrajectoryPageResult {
  return { events, hasMore: false, ...extra };
}

function userText(text: string, recordId: string): DaemonEvent {
  return {
    v: 1,
    type: 'session_update',
    data: {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text },
      _meta: {
        qwenTranscript: {
          sourceRecordIds: [recordId],
          segmentId: `${recordId}:0`,
        },
        'qwen.session.recordId': recordId,
      },
    },
  } as unknown as DaemonEvent;
}

function toolCall(
  callId: string,
  toolName: string,
  title: string,
  recordId: string,
): DaemonEvent {
  return {
    v: 1,
    type: 'session_update',
    data: {
      sessionUpdate: 'tool_call',
      toolCallId: callId,
      title,
      status: 'completed',
      rawInput: { path: 'note.txt' },
      _meta: {
        qwenTranscript: { sourceRecordIds: [recordId] },
        'qwen.session.recordId': recordId,
        qwenToolName: toolName,
      },
    },
  } as unknown as DaemonEvent;
}

function timingFrame(
  timing: Record<string, unknown>,
  recordId?: string,
): DaemonEvent {
  return {
    v: 1,
    type: 'session_update',
    data: {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '' },
      _meta: { timing, 'qwen.session.recordId': recordId },
    },
  } as unknown as DaemonEvent;
}

// 【補足】DOM 参照ヘルパー: text は要素のテキスト（null なら空文字）、rowsOf は表の行（role="row"）一覧。
const text = (element: Element | null) => element?.textContent ?? '';
const rowsOf = (container: HTMLElement) =>
  Array.from(container.querySelectorAll('[role="row"]'));
/** The selected row's cell; a click on it opens its details. （選択中の行のセル。クリックすると詳細が開く） */
const selectedRow = (container: HTMLElement) =>
  container.querySelector<HTMLElement>(
    '[role="gridcell"][data-selected="true"]',
  )!;
/** A button by its text or accessible name, popovers included. （表示文字列またはアクセシブル名でボタンを探す。ポップオーバー内も対象） */
function findButton(container: HTMLElement, name: string) {
  const match = (root: ParentNode) =>
    Array.from(root.querySelectorAll('button')).find(
      (element) =>
        element.textContent === name ||
        element.getAttribute('aria-label') === name,
    );
  const found = match(container) ?? match(document.body);
  // With only a query applied, clearing the search clears every filter; the
  // full Clear filters lives in the Filter popover.
  // （検索文字列だけが適用されている場合は、検索のクリアで全フィルターが消える。
  // 完全な「Clear filters」は Filter ポップオーバーの中にある）
  if (!found && name === 'Clear filters')
    return findButton(container, 'Clear search');
  return found!;
}
// 【補足】集計バーの警告ポップオーバー・About ポップオーバーを開くヘルパーと、
// 各行のメトリクス（所要時間などの表示文字列）を配列で取り出すヘルパー。
const openWarnings = async (container: HTMLElement) =>
  act(async () =>
    container
      .querySelector<HTMLButtonElement>('[data-testid="trajectory-warnings"]')!
      .click(),
  );
const openAbout = async (container: HTMLElement) =>
  act(async () =>
    container
      .querySelector<HTMLButtonElement>('[data-testid="trajectory-about"]')!
      .click(),
  );
const metricsOf = (container: HTMLElement) =>
  Array.from(
    container.querySelectorAll('[data-testid="trajectory-row-metrics"]'),
  ).map((node) => node.textContent ?? '');

// 【補足】ライブ追従（execution following）のテスト群。ライブストアに実行開始イベントを流し、
// 追従状態ピル（Live / Paused / Earlier window など）、新着ドット、最新ウィンドウへの復帰、
// フォーカスの維持、セッション切り替えや接続断との競合を検証する。
describe('execution following', () => {
  const followStatus = (container: HTMLElement) =>
    text(container.querySelector('[data-testid="trajectory-follow-status"]'));
  // The status pill returns to the latest window while paused or reading
  // history, and keeps focus through the return.
  // （状態ピルは、一時停止中や履歴を読んでいる間は最新ウィンドウへ戻るボタンとして働き、
  // 戻る処理の間もフォーカスを保つ）
  const returnButton = (container: HTMLElement) =>
    container.querySelector<HTMLButtonElement>(
      '[data-testid="trajectory-follow-status"]',
    )!;
  const updatedDot = (container: HTMLElement) =>
    container.querySelector('[aria-label="New executions arrived"]');
  // 【補足】event は「リクエスト実行が開始した」ことを表す executionLifecycle 付きのイベントを作る。
  // setup はライブストアを作って begin → replay_complete（過去分の再生完了）→ 初期実行 1 件を流し込み、
  // REAL_EVENTS を返すモックの読み取り関数（read）で本物のページローダーを組んでパネルを描画する。
  // read の呼び出し回数で「ページの再読み込みが起きたか」を検証する。
  const event = (key: string, id: number): DaemonEvent => ({
    v: 1,
    id,
    type: 'session_update',
    data: {
      sessionUpdate: 'agent_message_chunk',
      _meta: {
        executionLifecycle: {
          v: 1,
          kind: 'request',
          phase: 'started',
          executionId: key,
          sessionId: 's',
          promptId: 'p',
          model: key,
          startedAt: 1_000 + id,
        },
      },
    },
  });
  async function setup(shadow = false) {
    const store = createTrajectoryLiveStore();
    const owner = {};
    store.begin(owner, {
      sessionId: 's',
      scope: 'scope',
      epoch: 'epoch',
      events: [],
      incomplete: false,
    });
    store.ingest(owner, { v: 1, type: 'replay_complete', data: {} });
    store.ingest(owner, event('initial', 1));
    const read = vi.fn(async () => page(REAL_EVENTS));
    const loader = createTrajectoryPageLoader(
      { getSessionTranscriptPage: read },
      's',
      'scope',
    );
    const container = await render(loader, store, 0, shadow);
    return { container, read, store, owner };
  }
  // Reading the rows is what pauses following, whatever the pill shows.
  // （ピルの表示に関係なく、行を読む操作（ここではホイール）が追従を一時停止させる）
  const pause = async (container: HTMLElement) =>
    act(async () =>
      container
        .querySelector<HTMLElement>('[data-testid="trajectory-rows"]')!
        .dispatchEvent(new WheelEvent('wheel', { bubbles: true })),
    );

  // 【補足】通常 DOM と Shadow DOM の両方で、追従再開の流れを検証する。
  // 1. Live 中に新しい実行が届いてもページの再読み込みは起きない（read は 1 回のまま）。
  // 2. 実行ストリップの行をクリックすると詳細が開き、追従は Paused になる。
  // 3. ピル（最新へ戻る）を押すと、最新ウィンドウであっても必ずページを読み直す（read 2 回目、表示は Updating…）。
  //    read は解決を手動で制御できる Promise を返すようにし、「読み込み中」の状態を観測している。
  // 4. 読み込み完了で Live に戻り、詳細は閉じ、表は最下部（scrollTop = SCROLL_HEIGHT）へ。
  // 5. 押したボタンにフォーカスが残る（Shadow DOM では getRootNode().activeElement で確認）。
  it.each([false, true])(
    'refreshes even the latest window before resuming, preserving return focus (shadow=%s)',
    async (shadow) => {
      const { container, read, store, owner } = await setup(shadow);
      expect(followStatus(container)).toBe('Live');
      await act(async () => store.ingest(owner, event('new', 2)));
      expect(read).toHaveBeenCalledTimes(1);
      expect(followStatus(container)).toBe('Live');
      await act(async () =>
        container
          .querySelector<HTMLElement>(
            '[data-testid="trajectory-execution-row"]',
          )!
          .click(),
      );
      expect(followStatus(container)).toBe('Paused');
      expect(
        container.querySelector('[data-testid="trajectory-detail"]'),
      ).not.toBeNull();
      let complete!: (result: TrajectoryPageResult) => void;
      read.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            complete = resolve;
          }),
      );
      const button = returnButton(container);
      await act(async () => {
        button.focus();
        button.click();
      });
      expect(read).toHaveBeenCalledTimes(2);
      expect(followStatus(container)).toBe('Updating…');
      expect(button.title).toBe('Pause following');
      await act(async () => complete(page(REAL_EVENTS)));
      expect(followStatus(container)).toBe('Live');
      expect(
        container.querySelector('[data-testid="trajectory-detail"]'),
      ).toBeNull();
      expect(
        container.querySelector<HTMLElement>('[data-testid="trajectory-rows"]')!
          .scrollTop,
      ).toBe(SCROLL_HEIGHT);
      expect(
        (container.getRootNode() as Document | ShadowRoot).activeElement,
      ).toBe(button);
    },
  );

  // 【補足】検索を入力すると追従は Paused になる。最新へ戻る読み込みが失敗（offline）した場合は
  // 検索文字列を残したまま Paused に留まり、エラーを表示する。成功したときに初めて検索をクリアして
  // Live に戻り最下部へスクロールする。失敗時に読んでいた文脈を失わせないための検証。
  it('keeps the reading filter after failure and clears it only on successful return', async () => {
    const { container, read } = await setup();
    const input = container.querySelector<HTMLInputElement>(
      'input[type="search"]',
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, 'model');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(followStatus(container)).toBe('Paused');
    read.mockRejectedValueOnce(new Error('offline'));
    await act(async () => returnButton(container).click());
    expect(followStatus(container)).toBe('Paused');
    expect(input.value).toBe('model');
    expect(container.textContent).toContain('offline');
    await act(async () => returnButton(container).click());
    expect(followStatus(container)).toBe('Live');
    expect(input.value).toBe('');
    expect(
      container.querySelector<HTMLElement>('[data-testid="trajectory-rows"]')!
        .scrollTop,
    ).toBe(SCROLL_HEIGHT);
  });

  // 【補足】最新へ戻る読み込みの最中に、ユーザーが実行ストリップで End キーを押して読み始めたら、
  // 読み込み完了後も Live に戻さず Paused のままにすることを確認する（ユーザー操作を優先）。
  it('cancels resumption when the user reads while history is loading', async () => {
    const { container, read } = await setup();
    await pause(container);
    let complete!: (result: TrajectoryPageResult) => void;
    read.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    await act(async () => returnButton(container).click());
    const grid = container.querySelector<HTMLElement>(
      '[data-testid="trajectory-executions"] [role="grid"]',
    )!;
    await act(async () =>
      grid.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'End', bubbles: true }),
      ),
    );
    await act(async () => complete(page(REAL_EVENTS)));
    expect(followStatus(container)).toBe('Paused');
  });

  // 【補足】実行ストリップ（40 件の実行が入ったスクロール可能なグリッド）での、復帰待ち中の操作を検証する。
  // - 復帰中に新しい実行が届くと、パネル側が scrollTop を 600→634 に補正する（行の追加で表示がずれないように）。
  //   この「プログラムによるスクロール」の scroll イベントでは復帰を取り消さない（Updating… のまま）。
  // - その後、上/下ホイールやスクロールバー操作（wheel 無しの scroll）でユーザーが読み始めたら
  //   Paused に戻り、読み込み完了後もユーザーの位置（top）を維持する。
  // `$input` はパラメータオブジェクトのプロパティをテスト名に埋め込む vitest の書式。
  it.each([
    { input: 'upward wheel', deltaY: -180, top: 420 },
    { input: 'downward wheel', deltaY: 180, top: 780 },
    { input: 'scrollbar', deltaY: undefined, top: 420 },
  ])('cancels a pending return on $input reading', async ({ deltaY, top }) => {
    const { container, read, store, owner } = await setup();
    await act(async () => {
      for (let id = 2; id <= 40; id++)
        store.ingest(owner, event(`execution-${id}`, id));
    });
    const grid = container.querySelector<HTMLElement>(
      '[data-testid="trajectory-executions"] [role="grid"]',
    )!;
    Object.defineProperty(grid, 'clientHeight', { value: 136 });
    await act(async () => {
      grid.scrollTop = 600;
      grid.dispatchEvent(new Event('scroll'));
    });
    expect(followStatus(container)).toBe('Paused');
    let complete!: (result: TrajectoryPageResult) => void;
    read.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    await act(async () => returnButton(container).click());
    expect(followStatus(container)).toBe('Updating…');
    await act(async () => store.ingest(owner, event('during-return', 41)));
    expect(grid.scrollTop).toBe(634);
    await act(async () => grid.dispatchEvent(new Event('scroll')));
    expect(followStatus(container)).toContain('Updating…');
    await act(async () => {
      if (deltaY !== undefined)
        grid.dispatchEvent(new WheelEvent('wheel', { deltaY, bubbles: true }));
      grid.scrollTop = top;
      grid.dispatchEvent(new Event('scroll'));
    });
    expect(followStatus(container)).toContain('Paused');
    await act(async () => complete(page(REAL_EVENTS)));
    expect(followStatus(container)).toBe('Paused');
    expect(grid.scrollTop).toBe(top);
  });

  // 【補足】表本体（trajectory-rows）でも同様に、レイアウト都合のスクロール（scrollTop の変更だけ）は
  // 「履歴を読んでいる」とみなさず復帰を続ける一方、ホイール・ポインター押下・PageUp/PageDown/スペースといった
  // ユーザーの読み取り操作は復帰を取り消して Paused にすることを、入力種別ごとに確認する。
  it.each(['wheel', 'pointerdown', 'PageUp', 'PageDown', ' '])(
    'keeps layout scrolling separate from history reading with %j',
    async (input) => {
      const { container, read } = await setup();
      const grid = container.querySelector<HTMLElement>(
        '[data-testid="trajectory-rows"]',
      )!;
      let complete!: (result: TrajectoryPageResult) => void;
      read.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            complete = resolve;
          }),
      );
      await pause(container);
      await act(async () => returnButton(container).click());
      await act(async () => {
        grid.scrollTop = 600;
        grid.dispatchEvent(new Event('scroll'));
      });
      expect(followStatus(container)).toBe('Updating…');
      await act(async () =>
        grid.dispatchEvent(
          input === 'wheel'
            ? new WheelEvent('wheel', { deltaY: -180, bubbles: true })
            : input === 'pointerdown'
              ? new MouseEvent('pointerdown', { bubbles: true })
              : new KeyboardEvent('keydown', { key: input, bubbles: true }),
        ),
      );
      expect(followStatus(container)).toBe('Paused');
      await act(async () => complete(page(REAL_EVENTS)));
      expect(followStatus(container)).toBe('Paused');
    },
  );

  // 【補足】「最新へジャンプ」ボタンは、一時停止中かつ末尾から離れた位置にいるときだけ表示されることを確認する。
  // 末尾で一時停止した場合は出さない（一時停止させたポインターの真下にボタンが出て邪魔になるため）。
  // 押すとページを読み直して Live に戻り、ボタンは消える。
  it('offers Jump to latest once paused away from the tail, and returns through it', async () => {
    const { container, read } = await setup();
    const jump = () =>
      container.querySelector<HTMLButtonElement>(
        '[data-testid="trajectory-jump-latest"]',
      );
    expect(jump()).toBeNull();
    await pause(container);
    expect(followStatus(container)).toBe('Paused');
    // Paused at the tail, it would sit under the pointer that paused.
    // （末尾で一時停止した場合にボタンを出すと、一時停止させたポインターの真下に来てしまう）
    const grid = container.querySelector<HTMLElement>(
      '[data-testid="trajectory-rows"]',
    )!;
    await act(async () => {
      grid.scrollTop = SCROLL_HEIGHT;
      grid.dispatchEvent(new Event('scroll'));
    });
    expect(jump()).toBeNull();
    await act(async () => {
      grid.scrollTop = 0;
      grid.dispatchEvent(new Event('scroll'));
    });
    expect(jump()).not.toBeNull();
    await act(async () => jump()!.click());
    expect(read).toHaveBeenCalledTimes(2);
    expect(followStatus(container)).toBe('Live');
    expect(jump()).toBeNull();
  });

  // 【補足】接続断（store.reconnect）で追従が Paused になること、再接続後に再生（replay）される過去の実行は
  // 「新着」として扱わず（実行中表示も新着ドットも出さない）、replay_complete 後に届いた本当の新着だけ
  // 新着ドットを出すこと、最新へ戻るで Live に復帰できることを確認する。
  it('pauses on connection loss and does not announce replay as newly arrived execution', async () => {
    const { container, store, owner } = await setup();
    await act(async () => store.reconnect(owner));
    expect(followStatus(container)).toBe('Paused');
    await act(async () => {
      store.ingest(owner, event('replayed', 2));
      store.ingest(owner, { v: 1, type: 'replay_complete', data: {} });
    });
    expect(followStatus(container)).toBe('Paused');
    expect(container.querySelector('[data-status="running"]')).toBeNull();
    await act(async () => store.ingest(owner, event('live', 3)));
    expect(updatedDot(container)).not.toBeNull();
    await act(async () => returnButton(container).click());
    expect(followStatus(container)).toBe('Live');
  });

  // 【補足】復帰の読み込み中にセッションを切り替えた（別セッション用のローダーで再描画した）場合、
  // 古いローダーの読み込み結果が後から届いても捨てられ、新しいセッションの内容（'new session'）が
  // 表示されたままになることを確認する。非同期処理の競合（古い応答による上書き）を防ぐ検証。
  // mounted.at(-1) は配列の最後の要素（直前に描画したルート）を取る ES2022 の構文。
  it('discards an old loader return when switching sessions', async () => {
    const { container, read, store } = await setup();
    let complete!: (result: TrajectoryPageResult) => void;
    read.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    await pause(container);
    await act(async () => returnButton(container).click());
    const loader = createTrajectoryPageLoader(
      {
        getSessionTranscriptPage: async () =>
          page([userText('new session', 'new')]),
      },
      'other',
      'scope',
    );
    await act(async () =>
      mounted.at(-1)!.root.render(
        <I18nProvider language="en">
          <TrajectoryLiveContext.Provider value={store}>
            <TrajectoryPanel loadPage={loader} />
          </TrajectoryLiveContext.Provider>
        </I18nProvider>,
      ),
    );
    await pause(container);
    await act(async () => complete(page(REAL_EVENTS)));
    expect(followStatus(container)).toBe('Paused');
    expect(container.textContent).toContain('new session');
    expect(
      container.querySelector('[data-testid="trajectory-execution-row"]'),
    ).toBeNull();
  });

  // 【補足】復帰の読み込み完了と同じタイミングで接続断が起きた場合、読み込み完了をもって Live に戻らず
  // Paused のままになることを確認する（接続が切れているのに Live と表示しないため）。
  it('keeps a concurrent connection loss from resuming a completed return', async () => {
    const { container, read, store, owner } = await setup();
    let complete!: (result: TrajectoryPageResult) => void;
    read.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    await pause(container);
    await act(async () => returnButton(container).click());
    await act(async () => {
      store.reconnect(owner);
      complete(page(REAL_EVENTS));
    });
    expect(followStatus(container)).toBe('Paused');
  });

  // 【補足】検索で 1 件も一致せず表が「一致なし」のプレースホルダーに置き換わったら、
  // 「最新へジャンプ」ボタンを消すことを確認する（ジャンプする先の行が無いため）。
  it('drops Jump to latest when a filter replaces the rows with a placeholder', async () => {
    const { container } = await setup();
    const jump = () =>
      container.querySelector('[data-testid="trajectory-jump-latest"]');
    await pause(container);
    const grid = container.querySelector<HTMLElement>(
      '[data-testid="trajectory-rows"]',
    )!;
    await act(async () => {
      grid.scrollTop = 0;
      grid.dispatchEvent(new Event('scroll'));
    });
    expect(jump()).not.toBeNull();
    const input = container.querySelector<HTMLInputElement>(
      'input[type="search"]',
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, 'no such record anywhere');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(
      container.querySelector('[data-testid="trajectory-filter-empty"]'),
    ).not.toBeNull();
    expect(jump()).toBeNull();
  });

  // 【補足】ページ単位で読み込む「ウィンドウ」を古い側へ移動すると選択行が失われる。そのとき
  // role="status" の領域で「ウィンドウが変わった、レコードを選び直して」とスクリーンリーダーに知らせ、
  // 新たに行を選べば通知を消すことを確認する。loadPage は cursor 番号ごとに 1 ページを返し、常に hasMore:true。
  it('says the window changed when moving it drops the selection', async () => {
    const loadPage: TrajectoryPageLoader = async ({ cursor }) => {
      const index = Number(cursor ?? 0);
      return page([userText(`page-${index}`, `page-${index}`)], {
        hasMore: true,
        nextCursor: String(index + 1),
      });
    };
    const container = await render(loadPage);
    const notice = () =>
      container.querySelector('[data-testid="trajectory-window-changed"]')!;
    expect(notice().getAttribute('role')).toBe('status');
    expect(notice().textContent).toBe('');
    await act(async () =>
      container
        .querySelector<HTMLElement>('[data-testid="trajectory-row-user"]')!
        .click(),
    );
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="trajectory-window-older"]',
        )!
        .click(),
    );
    expect(notice().textContent).toBe(
      'Window changed. Select a record to inspect it.',
    );
    await act(async () =>
      container
        .querySelector<HTMLElement>('[data-testid="trajectory-row-user"]')!
        .click(),
    );
    expect(notice().textContent).toBe('');
  });

  // 【補足】ウィンドウ境界の「Older」ボタンにフォーカスがある状態でのキーボード操作を確認する。
  // Enter はボタンとしての動作（ウィンドウ移動）で行は選択しない。ArrowDown を押すと表（trajectory-rows）に
  // フォーカスが移り、行が選択される（ボタンから表へキーボードだけで入れるようにするため）。
  it('moves through the records from a boundary button with the arrow keys', async () => {
    const loadPage: TrajectoryPageLoader = async ({ cursor }) => {
      const index = Number(cursor ?? 0);
      return page([userText(`page-${index}`, `page-${index}`)], {
        hasMore: true,
        nextCursor: String(index + 1),
      });
    };
    const container = await render(loadPage);
    const older = () =>
      container.querySelector<HTMLButtonElement>(
        '[data-testid="trajectory-window-older"]',
      )!;
    await act(async () => older().click());
    expect(document.activeElement).toBe(older());
    await act(async () =>
      older().dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      ),
    );
    expect(container.querySelector('[data-selected="true"]')).toBeNull();
    await act(async () =>
      older().dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
      ),
    );
    expect(document.activeElement).toBe(
      container.querySelector('[data-testid="trajectory-rows"]'),
    );
    expect(container.querySelector('[data-selected="true"]')).not.toBeNull();
  });

  // 【補足】ライブストアが無い（ライブ追従非対応の）場合でも、古いウィンドウ（'Earlier window'、page-7 を含む）から
  // ピルを押して最新側（page-0）へ戻れること、戻った後はピルが消え（報告すべきライブ状態が無い）、
  // 表が最下部にスクロールすることを確認する。
  it('returns from a historical window to the latest end without requiring live support', async () => {
    const loadPage: TrajectoryPageLoader = async ({ cursor }) => {
      const index = Number(cursor ?? 0);
      return page([userText(`page-${index}`, `page-${index}`)], {
        hasMore: true,
        nextCursor: String(index + 1),
      });
    };
    const container = await render(loadPage);
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="trajectory-window-older"]',
        )!
        .click(),
    );
    expect(followStatus(container)).toBe('Earlier window');
    expect(container.textContent).toContain('page-7');
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="trajectory-follow-status"]',
        )!
        .click(),
    );
    expect(followStatus(container)).toBe('');
    expect(container.textContent).toContain('page-0');
    expect(container.textContent).not.toContain('page-7');
    expect(
      container.querySelector<HTMLElement>('[data-testid="trajectory-rows"]')!
        .scrollTop,
    ).toBe(SCROLL_HEIGHT);
  });

  // 【補足】古いウィンドウでは「Newer」ボタンが aria-disabled になる（【推測】新しい側へ 1 段だけ戻る手段が
  // このローダー構成では無いため）。
  // その横に「Back to latest」ボタンを出し、押すと最新ウィンドウへ戻ること、ボタン自身は消えるので
  // フォーカスを表（trajectory-rows）へ移すこと（フォーカスが body に落ちて迷子にならないように）を確認する。
  it('offers the way back to latest beside a Newer that cannot move', async () => {
    const loadPage: TrajectoryPageLoader = async ({ cursor }) => {
      const index = Number(cursor ?? 0);
      return page([userText(`page-${index}`, `page-${index}`)], {
        hasMore: true,
        nextCursor: String(index + 1),
      });
    };
    const container = await render(loadPage);
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="trajectory-window-older"]',
        )!
        .click(),
    );
    expect(
      container
        .querySelector('[data-testid="trajectory-window-newer"]')!
        .getAttribute('aria-disabled'),
    ).toBe('true');
    const back = container.querySelector<HTMLButtonElement>(
      '[data-testid="trajectory-window-latest"]',
    )!;
    expect(back.textContent).toBe('Back to latest');
    back.focus();
    await act(async () => back.click());
    expect(followStatus(container)).toBe('');
    expect(container.textContent).toContain('page-0');
    expect(
      container.querySelector('[data-testid="trajectory-window-latest"]'),
    ).toBeNull();
    // The button left with the history window; the records take focus.
    // （ボタンは履歴ウィンドウと一緒に消えたので、フォーカスはレコードの表が受け取る）
    expect(document.activeElement).toBe(
      container.querySelector('[data-testid="trajectory-rows"]'),
    );
  });

  // 【補足】古いウィンドウからさらに古い側へ移動しようとして、カーソル期限切れ（invalid_transcript_cursor）で
  // 失敗した場合を検証する。ウィンドウは動かず 'Earlier window' のまま、失敗は role="alert" で読み上げられ、
  // 警告ポップオーバーには押せる「Back to latest」があり、それで最新（page-0）へ戻れる。
  // Object.assign でエラーに body.code を付け、デーモンの HTTP エラー応答を模している。
  it('keeps the way back to latest when an earlier window cannot move', async () => {
    let expired = false;
    const loadPage: TrajectoryPageLoader = async ({ cursor }) => {
      if (expired)
        throw Object.assign(new Error('gone'), {
          body: { code: 'invalid_transcript_cursor' },
        });
      const index = Number(cursor ?? 0);
      return page([userText(`page-${index}`, `page-${index}`)], {
        hasMore: true,
        nextCursor: String(index + 1),
      });
    };
    const container = await render(loadPage);
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="trajectory-window-older"]',
        )!
        .click(),
    );
    expired = true;
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="trajectory-window-older"]',
        )!
        .click(),
    );
    expect(followStatus(container)).toBe('Earlier window');
    // The window did not move; that is said, not only marked by the chip.
    // （ウィンドウが動かなかったことは、チップの印だけでなく読み上げでも伝える）
    expect(
      container.querySelector('[data-testid="trajectory-failure-alert"]'),
    ).not.toBeNull();
    await openWarnings(container);
    const back = findButton(container, 'Back to latest');
    expect(back.disabled).toBe(false);
    expired = false;
    await act(async () => back.click());
    expect(followStatus(container)).toBe('');
    expect(container.textContent).toContain('page-0');
  });
});

// 【補足】パネル全体の主要テスト群。実行ストリップと詳細ビュー、表の構築（実ページ）、所要時間の表示、
// 失敗・キャンセルの表示、読み込み/空/エラー状態、キーボード操作、概観ストリップ（describe 'overview'）、
// 過去ページの遡り（describe 'walking back through pages'）などを検証する。
describe('TrajectoryPanel', () => {
  // 【補足】旧セッション 'old' で実行行の詳細を開き「Back to records」にフォーカスを置いた状態で、
  // 別セッション 'new' のローダーへ切り替えたとき、詳細は閉じるが、新しいセッションの同名実行（executionId 'selected'）へ
  // フォーカスを「復元」しようとしない（focusin が一度も起きない）ことを確認する。
  // 別セッションの要素に勝手にフォーカスが飛ぶのを防ぐ検証。
  it.each([false, true])(
    'does not recover old execution focus into a different loader (shadow=%s)',
    async (shadow) => {
      const store = createTrajectoryLiveStore();
      const seed = (sessionId: string) =>
        store.begin(
          {},
          {
            sessionId,
            scope: 'scope',
            incomplete: false,
            events: [
              {
                v: 1,
                type: 'session_update',
                data: {
                  sessionUpdate: 'agent_message_chunk',
                  _meta: {
                    executionLifecycle: {
                      v: 1,
                      kind: 'request',
                      phase: 'started',
                      executionId: 'selected',
                      sessionId,
                      promptId: 'p',
                      model: 'model',
                      startedAt: 10,
                    },
                  },
                },
              },
            ],
          },
        );
      const client = {
        getSessionTranscriptPage: async () => page(REAL_EVENTS),
      };
      seed('old');
      const container = await render(
        createTrajectoryPageLoader(client, 'old', 'scope'),
        store,
        0,
        shadow,
      );
      await act(async () =>
        container
          .querySelector<HTMLElement>(
            '[data-testid="trajectory-execution-row"]',
          )!
          .click(),
      );
      const close = container.querySelector<HTMLButtonElement>(
        '[aria-label="Back to records"]',
      )!;
      close.focus();
      expect(
        (container.getRootNode() as Document | ShadowRoot).activeElement,
      ).toBe(close);
      const focus = vi.fn();
      container.addEventListener('focusin', focus);
      await act(async () => {
        seed('new');
        mounted.at(-1)!.root.render(
          <I18nProvider language="en">
            <TrajectoryLiveContext.Provider value={store}>
              <TrajectoryPanel
                loadPage={createTrajectoryPageLoader(client, 'new', 'scope')}
              />
            </TrajectoryLiveContext.Provider>
          </I18nProvider>,
        );
      });
      expect(
        container.querySelector('[data-testid="trajectory-detail"]'),
      ).toBeNull();
      expect(
        container.querySelector('[data-testid="trajectory-execution-row"]'),
      ).not.toBeNull();
      expect(focus).not.toHaveBeenCalled();
    },
  );

  // 【補足】ライブストアの開始時に incomplete:true（実行ライフサイクル情報の一部が保持上限外などで欠けている）だった場合、
  // その旨を画面上には常時出さず、警告ポップオーバー内に「ページの切り詰め」とは別の文言で示すことを確認する。
  it('discloses incomplete lifecycle details separately from page truncation', async () => {
    const store = createTrajectoryLiveStore();
    store.begin(
      {},
      { sessionId: 's', scope: 'scope', events: [], incomplete: true },
    );
    const loader = createTrajectoryPageLoader(
      { getSessionTranscriptPage: async () => page(REAL_EVENTS) },
      's',
      'scope',
    );
    const container = await render(loader, store);
    expect(container.textContent).not.toContain('Lifecycle details may be');
    await openWarnings(container);
    expect(document.body.textContent).toContain(
      'Lifecycle details may be incomplete or outside the retained limit.',
    );
  });

  // 【補足】ライブの実行 1 件が started → ended（成功）と進む間の挙動を確認する。
  // - 実行ストリップには同じキーの行が 1 行だけあり、状態が running → success に更新される（行が増えない）。
  // - 表の行を選択中でも、実行行をクリックすれば選択が実行行側へ移り、詳細にモデル名や「Succeeded」が出る。
  // - 詳細を閉じるとフォーカスは実行ストリップのグリッドへ戻る。
  // - その間ページの再読み込みは起きず（1 回のまま）、集計値も表のスクロール位置（240）も変わらない。
  //   ライブ更新が履歴表示を乱さないことの検証。
  it('updates one execution through terminal state without refreshing or moving history', async () => {
    const store = createTrajectoryLiveStore();
    const owner = {};
    store.begin(owner, {
      sessionId: 's',
      scope: 'scope',
      epoch: 'epoch',
      events: [],
      incomplete: false,
    });
    store.ingest(owner, { v: 1, type: 'replay_complete', data: {} });
    const getSessionTranscriptPage = vi.fn(async () => page(REAL_EVENTS));
    const loader = createTrajectoryPageLoader(
      { getSessionTranscriptPage },
      's',
      'scope',
    );
    const container = await render(loader, store);
    const history = container.querySelector<HTMLElement>(
      '[data-testid="trajectory-rows"]',
    )!;
    history.scrollTop = 240;
    act(() => history.dispatchEvent(new Event('scroll', { bubbles: true })));
    const totals = container.querySelector(
      '[data-testid="trajectory-totals"]',
    )!.textContent;
    const lifecycle = {
      v: 1,
      kind: 'request',
      phase: 'started',
      executionId: 'new',
      sessionId: 's',
      promptId: 'p',
      model: 'new-model',
      startedAt: Date.now(),
    };
    const event = (value: object, id: number): DaemonEvent => ({
      v: 1,
      id,
      type: 'session_update',
      data: {
        sessionUpdate: 'agent_message_chunk',
        _meta: { executionLifecycle: value },
      },
    });
    await act(async () => store.ingest(owner, event(lifecycle, 1)));
    let rows = container.querySelectorAll<HTMLElement>(
      '[data-testid="trajectory-execution-row"]',
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.dataset.status).toBe('running');
    const key = rows[0]!.dataset.executionKey;
    const historyRow = container.querySelector<HTMLElement>(
      '[data-testid="trajectory-row-request"]',
    )!;
    await act(async () => historyRow.click());
    expect(historyRow.getAttribute('aria-selected')).toBe('true');
    await act(async () => rows[0]!.click());
    expect(historyRow.getAttribute('aria-selected')).toBe('false');
    expect(rows[0]!.getAttribute('aria-selected')).toBe('true');
    expect(
      container.querySelector('[data-testid="trajectory-detail"]')!.textContent,
    ).toContain('new-model');
    await act(async () =>
      store.ingest(
        owner,
        event(
          {
            ...lifecycle,
            phase: 'ended',
            endedAt: lifecycle.startedAt + 50,
            durationMs: 50,
            outcome: 'success',
          },
          2,
        ),
      ),
    );
    rows = container.querySelectorAll<HTMLElement>(
      '[data-testid="trajectory-execution-row"]',
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.dataset.executionKey).toBe(key);
    expect(rows[0]!.dataset.status).toBe('success');
    expect(
      container.querySelector('[data-testid="trajectory-detail"]')!.textContent,
    ).toContain('Succeeded');
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[aria-label="Back to records"]')!
        .click(),
    );
    expect(document.activeElement).toBe(
      container.querySelector(
        '[data-testid="trajectory-executions"] [role="grid"]',
      ),
    );
    expect(getSessionTranscriptPage).toHaveBeenCalledTimes(1);
    expect(
      container.querySelector('[data-testid="trajectory-totals"]')!.textContent,
    ).toBe(totals);
    expect(history.scrollTop).toBe(240);
  });

  // 【補足】履歴ページ由来の実行（ライブストア無し）の詳細を開いた後、再読み込みでその実行が消えると詳細は閉じる。
  // 次の再読み込みで同じ実行が戻ってきても、詳細を勝手に開き直さず、フォーカスも Refresh ボタンに残ることを確認する。
  it('does not reopen details when a vanished execution returns to history', async () => {
    let present = true;
    const lifecycleEvent: DaemonEvent = {
      v: 1,
      type: 'session_update',
      data: {
        sessionUpdate: 'agent_message_chunk',
        _meta: {
          executionLifecycle: {
            v: 1,
            kind: 'request',
            phase: 'ended',
            executionId: 'history-only',
            sessionId: 's',
            promptId: 'p',
            model: 'history-model',
            startedAt: 10,
            endedAt: 20,
            durationMs: 10,
            outcome: 'success',
          },
        },
      },
    };
    const loader = createTrajectoryPageLoader(
      {
        getSessionTranscriptPage: async () =>
          page(present ? [lifecycleEvent] : []),
      },
      's',
      'scope',
    );
    const container = await render(loader);
    await act(async () =>
      container
        .querySelector<HTMLElement>('[data-testid="trajectory-execution-row"]')!
        .click(),
    );
    expect(
      container.querySelector('[data-testid="trajectory-detail"]'),
    ).not.toBeNull();
    const refresh = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh"]',
    )!;
    present = false;
    await act(async () => refresh.click());
    expect(
      container.querySelector('[data-testid="trajectory-execution-row"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="trajectory-detail"]'),
    ).toBeNull();
    refresh.focus();
    present = true;
    await act(async () => refresh.click());
    expect(
      container.querySelector('[data-testid="trajectory-execution-row"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="trajectory-detail"]'),
    ).toBeNull();
    expect(document.activeElement).toBe(refresh);
  });

  // 【補足】詳細を開いている実行が、ライブストアの保持上限（256 件）を超える新着で押し出された（evict された）とき、
  // 詳細を閉じてフォーカスを適切な場所へ戻すことを、通常/Shadow DOM × 3 パターンで確認する。
  // - grid: 詳細内にフォーカス → 実行ストリップのグリッドへ。
  // - collapsed: 実行ストリップが折りたたまれている → その開閉トグルボタンへ。
  // - outside: 詳細の外（Refresh ボタン）にフォーカス → そのまま動かさない。
  // flatMap で shadow と target の全組み合わせ（直積）のパラメータを作っている。
  it.each(
    [false, true].flatMap((shadow) =>
      (['grid', 'collapsed', 'outside'] as const).map((target) => ({
        shadow,
        target,
      })),
    ),
  )(
    'recovers focused details on execution eviction ($target, shadow=$shadow)',
    async ({ shadow, target }) => {
      const store = createTrajectoryLiveStore();
      const owner = {};
      store.begin(owner, {
        sessionId: 's',
        scope: 'scope',
        epoch: 'epoch',
        events: [],
        incomplete: false,
      });
      store.ingest(owner, { v: 1, type: 'replay_complete', data: {} });
      const event = (id: number): DaemonEvent => ({
        v: 1,
        id: id + 1,
        type: 'session_update',
        data: {
          sessionUpdate: 'agent_message_chunk',
          _meta: {
            executionLifecycle: {
              v: 1,
              kind: 'request',
              phase: 'ended',
              executionId: `execution-${id}`,
              sessionId: 's',
              promptId: 'p',
              model: 'model',
              startedAt: id,
              endedAt: id + 1,
              durationMs: 1,
              outcome: 'success',
            },
          },
        },
      });
      store.ingest(owner, event(0));
      const loader = createTrajectoryPageLoader(
        { getSessionTranscriptPage: async () => page(REAL_EVENTS) },
        's',
        'scope',
      );
      const container = await render(loader, store, 0, shadow);
      await act(async () =>
        container
          .querySelector<HTMLElement>(
            '[data-testid="trajectory-execution-row"]',
          )!
          .click(),
      );
      const toggle = container.querySelector<HTMLButtonElement>(
        '[data-testid="trajectory-executions"] button[aria-expanded]',
      )!;
      if (target === 'collapsed') await act(async () => toggle.click());
      const details = container.querySelector<HTMLElement>(
        '[data-testid="trajectory-detail"]',
      )!;
      const refresh = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Refresh"]',
      )!;
      const close = details.querySelector<HTMLButtonElement>(
        '[aria-label="Back to records"]',
      )!;
      (target === 'outside' ? refresh : close).focus();
      await act(async () => {
        for (let id = 1; id <= 256; id++) store.ingest(owner, event(id));
      });
      expect(
        container.querySelector('[data-testid="trajectory-detail"]'),
      ).toBeNull();
      expect(
        (container.getRootNode() as Document | ShadowRoot).activeElement,
      ).toBe(
        target === 'outside'
          ? refresh
          : target === 'collapsed'
            ? toggle
            : container.querySelector(
                '[data-testid="trajectory-executions"] [role="grid"]',
              ),
      );
    },
  );

  // 【補足】実行ストリップを折りたたんだ（グリッドが DOM から消えた）状態で詳細を Escape で閉じると、
  // フォーカスの戻り先として、存在しないグリッドではなく折りたたみトグルボタンを使うことを確認する。
  it('returns focus to the recent toggle when closing details with its grid collapsed', async () => {
    const store = createTrajectoryLiveStore();
    store.begin(
      {},
      {
        sessionId: 's',
        scope: 'scope',
        incomplete: false,
        events: [
          {
            v: 1,
            type: 'session_update',
            data: {
              sessionUpdate: 'agent_message_chunk',
              _meta: {
                executionLifecycle: {
                  v: 1,
                  kind: 'request',
                  phase: 'started',
                  executionId: 'selected',
                  sessionId: 's',
                  promptId: 'p',
                  model: 'model',
                  startedAt: 10,
                },
              },
            },
          },
        ],
      },
    );
    const loader = createTrajectoryPageLoader(
      { getSessionTranscriptPage: async () => page(REAL_EVENTS) },
      's',
      'scope',
    );
    const container = await render(loader, store);
    await act(async () =>
      container
        .querySelector<HTMLElement>('[data-testid="trajectory-execution-row"]')!
        .click(),
    );
    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-testid="trajectory-executions"] button[aria-expanded]',
    )!;
    await act(async () => toggle.click());
    expect(
      container.querySelector(
        '[data-testid="trajectory-executions"] [role="grid"]',
      ),
    ).toBeNull();
    const close = container.querySelector<HTMLButtonElement>(
      '[aria-label="Back to records"]',
    )!;
    close.focus();
    await act(async () =>
      close.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
        }),
      ),
    );
    expect(
      container.querySelector('[data-testid="trajectory-detail"]'),
    ).toBeNull();
    expect(document.activeElement).toBe(toggle);
  });

  // 【補足】ライブストアにある実行ライフサイクル（executionId 'exec-matched'）と、トランスクリプトに記録された
  // リクエスト（timing の executionId が一致）が突き合わされ、記録行の詳細の JSON（<pre>）に
  // ライフサイクル情報（executionId や outcome）も含まれることを確認する。
  it('shows the matched live request lifecycle in recorded details', async () => {
    const lifecycle = {
      v: 1,
      kind: 'request',
      phase: 'ended',
      executionId: 'exec-matched',
      sessionId: 's',
      promptId: 'p',
      model: 'model',
      startedAt: 10,
      endedAt: 20,
      durationMs: 10,
      outcome: 'success',
    };
    const store = createTrajectoryLiveStore();
    store.begin(
      {},
      {
        sessionId: 's',
        scope: 'scope',
        incomplete: false,
        events: [
          {
            v: 1,
            type: 'session_update',
            data: {
              sessionUpdate: 'agent_message_chunk',
              _meta: { executionLifecycle: lifecycle },
            },
          },
        ],
      },
    );
    const loader = createTrajectoryPageLoader(
      {
        getSessionTranscriptPage: async () =>
          page([
            timingFrame(
              {
                kind: 'request',
                executionId: 'exec-matched',
                promptId: 'p',
                model: 'model',
                startedAt: 10,
                durationMs: 10,
                status: 'ok',
              },
              'record',
            ),
          ]),
      },
      's',
      'scope',
    );
    const container = await render(loader, store);
    act(() =>
      container
        .querySelector<HTMLElement>('[data-testid="trajectory-row-request"]')!
        .click(),
    );
    await act(async () => selectedRow(container).click());
    const details = container.querySelector(
      '[data-testid="trajectory-detail"] pre',
    );
    expect(details?.textContent).toContain('"executionId": "exec-matched"');
    expect(details?.textContent).toContain('"outcome": "success"');
  });

  // 【補足】historyGapRevision=1（切断中に履歴が変わったかもしれないという親からの通知）で描画すると
  // 「履歴の欠落」警告が出る。再読み込みが失敗（offline）しても警告は残り、成功した再読み込みの後で
  // 初めて警告が消えることを確認する。失敗で警告を消すと、ずれた履歴を正しいものと誤認させてしまうため。
  // loader は vi.fn で包み、呼び出し回数から読み込みが実際に行われたことを確かめている。
  it('keeps the gap warning after failed refresh until a successful refresh', async () => {
    let failLatest = false;
    const loader = vi.fn(async ({ cursor }: { cursor?: string }) => {
      if (!cursor && failLatest) throw new Error('offline');
      const index = Number(cursor ?? 0);
      return page([userText(`page-${index}`, `record-${index}`)], {
        hasMore: index < 7,
        nextCursor: String(index + 1),
      });
    });
    const container = await render(loader, null, 1);
    failLatest = true;
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!
        .click(),
    );
    await openWarnings(container);
    expect(document.body.textContent).toContain(
      'History may have changed while disconnected',
    );
    failLatest = false;
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!
        .click(),
    );
    expect(loader).toHaveBeenCalledTimes(9);
    expect(
      container.querySelector('[data-testid="trajectory-warnings"]'),
    ).toBeNull();
    expect(document.body.textContent).not.toContain(
      'History may have changed while disconnected',
    );
  });

  // 【補足】レコード詳細の無効化を検証する。
  // 1. ユーザー行を選択してクリックすると詳細が開き、本文 'first payload' が出る。
  // 2. 再読み込みが失敗（replayError）した場合は、前回の内容のまま詳細を表示し続ける。
  // 3. 再読み込みが成功し、同じレコード ID（same-record）で内容が変わっていた場合、詳細に新しい内容を
  //    黙って差し替えず「レコードのウィンドウが変わった」と表示する（同じキーでも別物の可能性があるため）。
  // 4. 行を選び直すと新しい内容 'second payload' が表示される。
  it('opens record details and invalidates them when a refreshed window reuses the key', async () => {
    let textValue = 'first payload';
    let failRefresh = false;
    const loadPage = vi.fn(async () =>
      failRefresh
        ? page([], { replayError: 'temporary failure' })
        : page([userText(textValue, 'same-record')]),
    );
    const container = await render(loadPage);
    act(() =>
      container
        .querySelector<HTMLElement>('[data-testid="trajectory-row-user"]')!
        .click(),
    );
    await act(async () => selectedRow(container).click());
    expect(
      container.querySelector('[data-testid="trajectory-detail"]'),
    ).not.toBeNull();
    expect(
      text(container.querySelector('[data-testid="trajectory-detail"] pre')),
    ).toContain('first payload');

    failRefresh = true;
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!
        .click(),
    );
    expect(
      text(container.querySelector('[data-testid="trajectory-detail"] pre')),
    ).toContain('first payload');

    failRefresh = false;
    textValue = 'second payload';
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!
        .click(),
    );
    expect(
      text(container.querySelector('[data-testid="trajectory-detail"]')),
    ).toContain('The record window changed');
    expect(
      text(container.querySelector('[data-testid="trajectory-detail"]')),
    ).not.toContain('second payload');

    act(() =>
      container
        .querySelector<HTMLElement>('[data-testid="trajectory-row-user"]')!
        .click(),
    );
    expect(
      text(container.querySelector('[data-testid="trajectory-detail"] pre')),
    ).toContain('second payload');
  });

  // 【補足】パネル幅が広い（clientWidth を 1200 にスパイ）場合、詳細は表の横に並ぶ「side」表示になる。
  // そのとき表にフォーカスを置いたまま矢印キーで選択を動かすと、詳細が選択行に追従すること、
  // ターン見出しをクリックするとターン詳細（'Turn N' と 'Steps'）に切り替わること、
  // 表は inert（操作不能）にならないこと、詳細を閉じてもフォーカスが表に残ることを確認する。
  // vi.spyOn(..., 'get') は getter をモックする書き方で、onTestFinished でこのテスト終了時に元へ戻す。
  it('keeps the grid focused while side details follow row selection', async () => {
    const width = vi
      .spyOn(HTMLElement.prototype, 'clientWidth', 'get')
      .mockReturnValue(1200);
    onTestFinished(() => width.mockRestore());
    const container = await render(async () => page(REAL_EVENTS));
    act(() =>
      container
        .querySelector<HTMLElement>('[data-testid="trajectory-row-request"]')!
        .click(),
    );
    await act(async () => selectedRow(container).click());
    const grid = container.querySelector<HTMLElement>(
      '[data-testid="trajectory-rows"]',
    )!;
    act(() => grid.focus());
    act(() =>
      grid.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
      ),
    );
    expect(document.activeElement).toBe(grid);
    expect(
      text(container.querySelector('[data-testid="trajectory-detail"]')),
    ).not.toContain('Select a record');
    act(() =>
      container
        .querySelector<HTMLElement>('[data-testid="trajectory-turn"]')!
        .click(),
    );
    const detail = container.querySelector<HTMLElement>(
      '[data-testid="trajectory-detail"]',
    )!;
    expect(detail.dataset.presentation).toBe('side');
    expect(text(detail.querySelector('h3'))).toMatch(/^Turn \d+$/);
    expect(text(detail)).toContain('Steps');
    expect(
      container
        .querySelector('[data-testid="trajectory-records"] > div > div')
        ?.hasAttribute('inert'),
    ).toBe(false);
    await act(async () => {
      detail
        .querySelector<HTMLButtonElement>('button[aria-label="Close details"]')!
        .click();
    });
    expect(container.querySelector('[data-testid="trajectory-detail"]')).toBe(
      null,
    );
    expect(document.activeElement).toBe(grid);
  });

  // 【補足】実セッションの 1 ページ（REAL_EVENTS）が、ターン 1 つ・複数のリクエスト行・ツール行に畳み込まれ、
  // 集計バー（リクエスト数とツール数、モデル時間 10.4s、失敗なし）や About の「1 page, 1 turn.」が
  // 正しく出ることを確認する。所要時間 7.8s と TTFT（First token）は記録されたフレームの値から出ていることも見る。
  it('folds a real page into turns, requests and tools', async () => {
    const container = await render(async () => page(REAL_EVENTS));

    expect(
      text(container.querySelector('[data-testid="trajectory-totals"]')),
    ).toMatch(/^\d+ requests?\d+ tools?$/);
    expect(
      text(container.querySelector('[data-testid="trajectory-metrics"]')),
    ).toContain('10.4smodel');
    expect(
      container.querySelector('[data-testid="trajectory-failures"]'),
    ).toBeNull();
    await openAbout(container);
    expect(document.body.textContent).toContain('1 page, 1 turn.');
    expect(
      container.querySelectorAll('[data-testid="trajectory-turn"]'),
    ).toHaveLength(1);
    expect(
      container.querySelectorAll('[data-testid="trajectory-row-request"]')
        .length,
    ).toBeGreaterThan(0);
    // The real page's first round took 7.8s with a 2.4s TTFT; both come off
    // the recorded frame rather than any client clock.
    // （実ページの最初のラウンドは 7.8 秒、TTFT は 2.4 秒。どちらもクライアント側の時計ではなく、
    // 記録されたフレームから取った値）
    const body = container.textContent ?? '';
    expect(body).toContain('7.8s');
    expect(body).toContain('First token');
  });

  // 【補足】timing フレームが無いツール呼び出しでは所要時間を '—' と表示し、
  // '0ms' や 'NaN' のような作り物の値を出さないことを確認する。
  it('shows a dash where no duration was recorded', async () => {
    const container = await render(async () =>
      page([
        userText('go', 'rec-1'),
        toolCall('call-1', 'read_file', 'ReadFile: note.txt', 'rec-2'),
      ]),
    );

    // An in-flight call, or a session older than timing frames, has no
    // duration to show — and none is invented from arrival times.
    // （実行中の呼び出しや、timing フレーム導入前の古いセッションには表示できる所要時間が無い。
    // イベントの到着時刻から所要時間をでっち上げることもしない）
    expect(metricsOf(container)).toContain('—');
    expect(container.textContent).not.toContain('0ms');
    expect(container.textContent).not.toContain('NaN');
  });

  // 【補足】ウィンドウ内に所要時間の記録が 1 つも無いとき、その旨を概観ストリップ（trajectory-overview）の中に表示することを確認する。
  it('says so when the window holds no recorded timing', async () => {
    const container = await render(async () => page([userText('go', 'rec-1')]));

    // Inside the overview's fixed box: a notice of its own above the table
    // would be one more thing that moves the rows when it comes and goes.
    // （概観の固定サイズの枠の中に出す。表の上に独立した通知を置くと、それが出たり消えたりするたびに
    // 行の位置がずれてしまう）
    expect(
      text(container.querySelector('[data-testid="trajectory-overview"]')),
    ).toContain('No request or tool durations are recorded');
  });

  // 【補足】リクエストのフレームが無くても、ツールの所要時間があれば「所要時間の記録あり」と数えることを確認する（詳細は下の英語コメントと訳を参照）。
  it('counts a tool duration as recorded timing', async () => {
    // A window can hold a timed tool call with no request frame in it, when the
    // page starts after the round's telemetry record. That is timing, so the
    // notice must stay away.
    //
    // 日本語
    // ページがそのラウンドのテレメトリ記録より後から始まる場合、ウィンドウにはリクエストのフレームが無く、
    // 所要時間付きのツール呼び出しだけが含まれることがある。それも所要時間の記録なので、
    // 「記録なし」の通知は出してはならない。
    // 【補足】一方で開始時刻（startedAt）が無いので、概観には「開始時刻が無い」旨、経過時間は '—'、
    // About には「1 without start」が出ることも確認している。
    const container = await render(async () =>
      page([
        userText('go', 'rec-1'),
        toolCall('call-1', 'read_file', 'Read note.txt', 'rec-2'),
        timingFrame(
          {
            kind: 'tool',
            durationMs: 120,
            callId: 'call-1',
            toolName: 'read_file',
          },
          'rec-3',
        ),
      ]),
    );

    expect(container.textContent).not.toContain(
      'No request or tool durations are recorded',
    );
    expect(
      text(container.querySelector('[data-testid="trajectory-overview"]')),
    ).toContain('Recorded durations have no start time');
    expect(
      text(container.querySelector('[data-testid="trajectory-metrics"]')),
    ).toMatch(/^—elapsed/);
    await openAbout(container);
    expect(document.body.textContent).toContain('1 without start');
  });

  // 【補足】計測値として 0 ms のリクエストは '0s' と表示し（「記録なし」の '—' とは区別する）、
  // timing の無いツール呼び出しは About で「1 without duration」として数えることを確認する。
  it('shows measured zero separately from unrecorded time', async () => {
    const container = await render(async () =>
      page([
        userText('go', 'rec-1'),
        timingFrame(
          { kind: 'request', startedAt: 1_700_000_000_000, durationMs: 0 },
          'rec-2',
        ),
        toolCall('call-1', 'read_file', 'Read note.txt', 'rec-3'),
      ]),
    );
    const metrics = text(
      container.querySelector('[data-testid="trajectory-metrics"]'),
    );
    expect(metrics).toContain('0selapsed');
    expect(metrics).toContain('0sactive');
    expect(metrics).toContain('0smodel');
    await openAbout(container);
    expect(document.body.textContent).toContain('1 without duration');
  });

  // 【補足】パネルが狭い（既定の offsetWidth 600）場合の「drill-in」表示を検証する。
  // - 行をクリックすると詳細が表を覆う形で開き、下の表は inert（操作・フォーカス不可）になるがアンマウントはされない。
  // - フォーカスは詳細の見出し（h3）へ移る。「Next record」で次のレコードへ移っても同じ詳細要素が再利用される。
  // - 「Back to records」で詳細を閉じると inert が外れ、フォーカスは表へ戻り、選択は移動後のレコードのまま。
  // また、各行に「View details」ボタンを置かない（行クリックで開く）ことも確認している。
  it('opens drill-in details over inert records on click, and Back returns to them', async () => {
    const container = await render(async () => page(REAL_EVENTS));
    const request = container.querySelector<HTMLElement>(
      '[data-testid="trajectory-row-request"]',
    )!;
    const grid = container.querySelector<HTMLElement>(
      '[data-testid="trajectory-rows"]',
    )!;
    const records = grid.closest(
      '[data-testid="trajectory-records"] > div',
    )!.firstElementChild!;
    expect(container.querySelector('button[aria-label="View details"]')).toBe(
      null,
    );
    await act(async () => request.click());
    expect(request.getAttribute('aria-selected')).toBe('true');
    const detail = container.querySelector<HTMLElement>(
      '[data-testid="trajectory-detail"]',
    )!;
    expect(detail.dataset.presentation).toBe('drill-in');
    expect(records.hasAttribute('inert')).toBe(true);
    // The list stays mounted under the overlay.
    // （一覧はオーバーレイの下でマウントされたまま残る）
    expect(grid.isConnected).toBe(true);
    expect(document.activeElement).toBe(detail.querySelector('h3'));

    await act(async () =>
      detail
        .querySelector<HTMLButtonElement>('[aria-label="Next record"]')!
        .click(),
    );
    expect(request.getAttribute('aria-selected')).toBe('false');
    expect(container.querySelector('[data-testid="trajectory-detail"]')).toBe(
      detail,
    );

    await act(async () =>
      detail
        .querySelector<HTMLButtonElement>('[aria-label="Back to records"]')!
        .click(),
    );
    expect(container.querySelector('[data-testid="trajectory-detail"]')).toBe(
      null,
    );
    expect(records.hasAttribute('inert')).toBe(false);
    expect(document.activeElement).toBe(grid);
    expect(selectedRow(container)).not.toBe(request);
  });

  // 【補足】キャンセルされたツール行のバッジが控えめな色（toneMuted）になることを、英米両方の綴り
  // （cancelled / canceled）で確認する。プロトコル上どちらの綴りも来うるため。
  // CSS Modules のクラス名はビルド時に変換されるので、styles.badge のように import した対応表から参照している。
  it.each(['cancelled', 'canceled'])('mutes a %s tool row', async (status) => {
    const container = await render(async () =>
      page([
        {
          v: 1,
          type: 'session_update',
          data: {
            sessionUpdate: 'tool_call',
            toolCallId: 'cancel-call',
            title: 'Cancelled operation',
            status,
          },
        } as unknown as DaemonEvent,
      ]),
    );
    const badge = container.querySelector(
      '[data-testid="trajectory-row-tool"] .' + styles.badge,
    )!;
    expect(badge).not.toBeNull();
    expect(badge.classList.contains(styles.toneMuted)).toBe(true);
  });

  // 【補足】status:'error' の timing を持つリクエストが「Request failed」と表示され、集計バーの失敗チップが「1 failed」になることを確認する。
  it('marks a failed request', async () => {
    const container = await render(async () =>
      page([
        userText('go', 'rec-1'),
        timingFrame(
          { kind: 'request', durationMs: 400, status: 'error' },
          'rec-2',
        ),
      ]),
    );

    expect(container.textContent).toContain('Request failed');
    expect(
      text(container.querySelector('[data-testid="trajectory-failures"]')),
    ).toBe('1 failed');
  });

  // 【補足】集計バーの失敗チップを押すと「失敗だけ表示」フィルターがオンになり（aria-pressed=true）、
  // 失敗と無関係な行（'again'）が表から消え、もう一度押すと元に戻ることを確認する。
  it('filters to failures from the summary chip and back', async () => {
    const container = await render(async () =>
      page([
        userText('go', 'rec-1'),
        timingFrame(
          { kind: 'request', durationMs: 400, status: 'error' },
          'rec-2',
        ),
        userText('again', 'rec-3'),
      ]),
    );
    const chip = container.querySelector<HTMLButtonElement>(
      '[data-testid="trajectory-failures"]',
    )!;
    await act(async () => chip.click());
    expect(chip.getAttribute('aria-pressed')).toBe('true');
    expect(text(container.querySelector('[role="grid"]'))).not.toContain(
      'again',
    );
    await act(async () => chip.click());
    expect(chip.getAttribute('aria-pressed')).toBe('false');
    expect(text(container.querySelector('[role="grid"]'))).toContain('again');
  });

  // 【補足】失敗したリクエストがモデル名を持っていても、モデル名と並べて「Request failed」を文字で示すことを確認する。
  it('says a request failed even when it names its model', async () => {
    const container = await render(async () =>
      page([
        userText('go', 'rec-1'),
        timingFrame(
          {
            kind: 'request',
            durationMs: 400,
            status: 'error',
            model: 'qwen3-coder-plus',
          },
          'rec-2',
        ),
      ]),
    );

    // Which is the ordinary case: a failed round still reports its model, and
    // the red badge alone does not reach a reader who cannot see colour.
    // （これはむしろ普通のケース。失敗したラウンドもモデル名を報告するし、赤いバッジだけでは
    // 色を見分けられない読み手には失敗が伝わらない）
    expect(container.textContent).toContain('qwen3-coder-plus');
    expect(container.textContent).toContain('Request failed');
  });

  // 【補足】ページの変換に失敗（replayError）した場合、role="alert" でエラー内容を示し、その中の再試行ボタンで
  // 読み直して成功すれば内容（'recovered'）が表示されることを確認する。
  it('reports a page it could not read and offers a retry', async () => {
    let fail = true;
    const loadPage = vi.fn(async () =>
      fail
        ? page([], { replayError: 'Replay conversion failed for this page' })
        : page([userText('recovered', 'rec-1')]),
    );
    const container = await render(loadPage);

    const alert = container.querySelector('[role="alert"]');
    expect(text(alert)).toContain('Replay conversion failed');

    fail = false;
    await act(async () =>
      (alert!.querySelector('button') as HTMLButtonElement).click(),
    );
    expect(container.textContent).toContain('recovered');
  });

  // 【補足】最初のページが届くまでは role="status" のプレースホルダーに「Loading」を出し、
  // 手動で解決する Promise（release）でページを渡すと内容が表示されることを確認する。
  it('renders a loading state until the first page lands', async () => {
    let release!: (value: TrajectoryPageResult) => void;
    const pending = new Promise<TrajectoryPageResult>((resolve) => {
      release = resolve;
    });
    const container = await render(async () => pending);

    expect(
      text(container.querySelector(`.${styles.placeholder}[role="status"]`)),
    ).toContain('Loading');
    await act(async () => {
      release(page([userText('done', 'rec-1')]));
    });
    expect(container.textContent).toContain('done');
  });

  // 【補足】イベントが 0 件のセッションでは「No records」を表示し、空のグリッドは描かないことを確認する。
  it('renders an empty session without a grid', async () => {
    const container = await render(async () => page([]));

    expect(
      text(container.querySelector(`.${styles.placeholder}[role="status"]`)),
    ).toContain('No records');
    expect(container.querySelector('[role="grid"]')).toBeNull();
  });

  // 【補足】空のセッションで再読み込みが失敗しても「Loading」に戻らず「No records」のままにし、
  // 失敗は role="alert" で別途知らせることを確認する。
  it('keeps an empty session empty when its refresh fails', async () => {
    let fail = false;
    const container = await render(async () => {
      if (fail) throw new Error('offline');
      return page([]);
    });
    fail = true;
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!
        .click(),
    );
    const placeholder = container.querySelector(`.${styles.placeholder}`);
    expect(text(placeholder)).toContain('No records');
    expect(text(placeholder)).not.toContain('Loading');
    expect(
      container.querySelector('[data-testid="trajectory-failure-alert"]'),
    ).not.toBeNull();
  });

  // 【補足】60 行のセッションで End → Home と押したとき、Home で先頭行に合わせるのではなく top:0 まで
  // スクロールすることを確認する。先頭行の上にはウィンドウ境界の行（Older ボタンなど）があり、
  // 先頭行に揃えるとそれが隠れてしまうため。
  it('brings the top boundary back into view when Home reaches the first row', async () => {
    const container = await render(async () =>
      page(
        Array.from({ length: 60 }, (_, index) =>
          userText(`message-${index}`, `rec-${index}`),
        ),
      ),
    );
    const grid = container.querySelector<HTMLElement>('[role="grid"]')!;
    // jsdom has no element scrolling; the virtualizer scrolls through this.
    // （jsdom には要素のスクロール機能が無い。仮想スクロールはこの scrollTo を通してスクロールする）
    const scrollTo = vi.fn((options: ScrollToOptions) => {
      grid.scrollTop = options.top ?? grid.scrollTop;
      grid.dispatchEvent(new Event('scroll'));
    });
    grid.scrollTo = scrollTo as unknown as typeof grid.scrollTo;
    await act(async () => {
      grid.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'End', bubbles: true }),
      );
    });
    expect(grid.scrollTop).toBeGreaterThan(0);
    await act(async () => {
      grid.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Home', bubbles: true }),
      );
    });
    // Row 0 starts below the boundary row; aligning to it would hide that.
    // （行 0 は境界の行より下から始まるので、行 0 に揃えると境界の行が隠れてしまう）
    expect(scrollTo).toHaveBeenLastCalledWith(
      expect.objectContaining({ top: 0 }),
    );
  });

  // 【補足】ローダーが未提供（undefined）の間は読み込みを試みず、グリッドも出さず、
  // Refresh ボタンを aria-disabled にしておくことを確認する。
  it('waits for a loader instead of fetching without one', async () => {
    const container = await render(undefined);

    expect(container.querySelector('[role="grid"]')).toBeNull();
    expect(
      container
        .querySelector('button[aria-label="Refresh"]')!
        .getAttribute('aria-disabled'),
    ).toBe('true');
  });

  // 【補足】グリッドのキーボード操作（ArrowDown/ArrowUp/End/Home）で選択行が移動し、
  // 選択は常に 1 行だけであることを確認する。
  it('moves the selection with the arrow keys', async () => {
    const container = await render(async () => page(REAL_EVENTS));
    const grid = container.querySelector('[role="grid"]') as HTMLElement;
    const press = async (key: string) => {
      await act(async () => {
        grid.dispatchEvent(
          new KeyboardEvent('keydown', { key, bubbles: true }),
        );
      });
    };
    const selectedIndex = () =>
      rowsOf(container).findIndex((row) =>
        Boolean(row.querySelector('[data-selected="true"]')),
      );

    // Starts at the top rather than wherever the pointer last was, so the
    // first keypress is predictable.
    // （ポインターが最後にあった位置ではなく先頭から始めるので、最初のキー入力の結果が予測できる）
    await press('ArrowDown');
    expect(selectedIndex()).toBe(0);
    await press('ArrowDown');
    expect(selectedIndex()).toBe(1);
    await press('ArrowUp');
    expect(selectedIndex()).toBe(0);

    await press('End');
    expect(selectedIndex()).toBe(rowsOf(container).length - 1);
    await press('Home');
    expect(selectedIndex()).toBe(0);
    expect(container.querySelectorAll('[data-selected="true"]')).toHaveLength(
      1,
    );
  });

  // 【補足】表の上にある概観ストリップ（TrajectoryOverview: 全体のタイムラインに各レコードを span として描く）の
  // テスト群。span のクリックで行を選ぶ、ドラッグで時間範囲を選択して表を絞り込む（'time selection'）、
  // 圧縮時間軸と実時間軸（時計）の切り替え（'real time'）などを検証する。
  describe('overview', () => {
    const START = 1_760_000_000_000;
    // 【補足】ターン 1: リクエスト 1000ms（TTFT 400ms）→ ツール 250ms。ターン 2 は 60 秒後に始まる
    // 500ms のリクエスト（失敗）。spansIn は概観内の span 要素一覧、activeRow はグリッドの
    // aria-activedescendant（キーボード上の現在行）が指す要素を返す。
    /** Two timed turns: a request with its first token, then a tool. （時間付きの 2 ターン: 最初のトークン情報を持つリクエストの後にツール） */
    const timedTurns = () => [
      userText('first', 'rec-1'),
      timingFrame(
        {
          kind: 'request',
          durationMs: 1000,
          ttftMs: 400,
          startedAt: START,
          status: 'ok',
          model: 'qwen3.8-max',
        },
        'rec-2',
      ),
      toolCall('call-1', 'read_file', 'ReadFile: note.txt', 'rec-3'),
      timingFrame(
        {
          kind: 'tool',
          durationMs: 250,
          startedAt: START + 1000,
          callId: 'call-1',
          toolName: 'read_file',
          toolStatus: 'success',
        },
        'rec-4',
      ),
      userText('second', 'rec-5'),
      timingFrame(
        {
          kind: 'request',
          durationMs: 500,
          startedAt: START + 60_000,
          status: 'error',
          model: 'qwen3.8-max',
        },
        'rec-6',
      ),
    ];
    const spansIn = (container: HTMLElement) =>
      Array.from(
        container.querySelectorAll<HTMLElement>(
          '[data-testid="trajectory-span"]',
        ),
      );
    const activeRow = (container: HTMLElement) => {
      const grid = container.querySelector('[role="grid"]') as HTMLElement;
      const id = grid.getAttribute('aria-activedescendant');
      return id ? document.getElementById(id) : null;
    };

    // 【補足】概観ストリップがスクロールするグリッドの外側・上側（DOM 上で前）に置かれ、
    // グリッドの子は行コンテナ 1 つだけであることを確認する（スクロールしても概観が流れないため）。
    // compareDocumentPosition の戻り値はビットフラグなので & で判定している。
    it('sits above the table, outside the scrolled rows', async () => {
      const container = await render(async () => page(timedTurns()));
      const overview = container.querySelector(
        '[data-testid="trajectory-overview"]',
      )!;
      const scroll = container.querySelector('[role="grid"]') as HTMLElement;

      expect(scroll.contains(overview)).toBe(false);
      expect(
        overview.compareDocumentPosition(scroll) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(scroll.children).toHaveLength(1);
    });

    // 【補足】実ページの時間付きレコードが概観に span として 1 つ以上描かれることを確認する。
    it('draws the timed records of a real page', async () => {
      const container = await render(async () => page(REAL_EVENTS));
      expect(spansIn(container).length).toBeGreaterThan(0);
    });

    // 【補足】at(fraction) はプロット幅に対する割合を clientX に変換する。plotOf はプロット要素の
    // getBoundingClientRect を差し替え、左端 50px・幅 400px にあるものとして扱わせる。
    /** Track geometry for the pointer maths; jsdom lays nothing out. （ポインター座標計算用のトラックの位置と幅。jsdom は何もレイアウトしないので固定値で与える） */
    const PLOT_LEFT = 50;
    const PLOT_WIDTH = 400;
    const at = (fraction: number) => PLOT_LEFT + fraction * PLOT_WIDTH;
    const plotOf = (container: HTMLElement) => {
      const plot = container.querySelector<HTMLElement>(
        '[data-testid="trajectory-plot"]',
      )!;
      plot.getBoundingClientRect = () =>
        ({
          left: PLOT_LEFT,
          width: PLOT_WIDTH,
          top: 0,
          height: 48,
          right: PLOT_LEFT + PLOT_WIDTH,
          bottom: 48,
          x: PLOT_LEFT,
          y: 0,
          toJSON: () => ({}),
        }) as DOMRect;
      return plot;
    };
    // 【補足】pointerId はプロパティを後付けして、setPointerCapture 等で参照されても動くようにしている。
    // pressSpan は span 上で押してプロット上で離す（クリック相当）、drag はプロット上で from→to へドラッグする。
    // rowCount はグリッドの aria-rowcount（表示中の総行数）、keydown はグリッドへキー入力を送り、
    // defaultPrevented を検証できるようイベントを返す。
    /** jsdom has no PointerEvent; React only reads the native type. （jsdom には PointerEvent が無い。React はネイティブイベントの type しか見ないので MouseEvent で代用する） */
    const pointer = async (
      target: Element,
      type: 'pointerdown' | 'pointermove' | 'pointerup',
      clientX: number,
    ) => {
      const event = new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX,
        button: 0,
      });
      Object.defineProperty(event, 'pointerId', { value: 1 });
      await act(async () => {
        target.dispatchEvent(event);
      });
    };
    const pressSpan = async (container: HTMLElement, span: HTMLElement) => {
      const plot = plotOf(container);
      await pointer(span, 'pointerdown', at(0.5));
      await pointer(plot, 'pointerup', at(0.5));
    };
    const drag = async (container: HTMLElement, from: number, to: number) => {
      const plot = plotOf(container);
      await pointer(plot, 'pointerdown', at(from));
      await pointer(plot, 'pointermove', at(to));
      await pointer(plot, 'pointerup', at(to));
    };
    const rowCount = (container: HTMLElement) =>
      Number(
        container
          .querySelector('[role="grid"]')
          ?.getAttribute('aria-rowcount') ?? 0,
      );
    const keydown = async (container: HTMLElement, key: string) => {
      const grid = container.querySelector('[role="grid"]') as HTMLElement;
      const event = new KeyboardEvent('keydown', {
        key,
        bubbles: true,
        cancelable: true,
      });
      await act(async () => {
        grid.dispatchEvent(event);
      });
      return event;
    };

    // 【補足】概観でツールの span（lane 1）をクリックすると、表でそのツール行が現在行になることを確認する。
    it('selects the row a clicked span stands for', async () => {
      const container = await render(async () => page(timedTurns()));
      const tool = spansIn(container).find((el) => el.dataset['lane'] === '1')!;

      await pressSpan(container, tool);

      expect(text(activeRow(container))).toContain('ReadFile: note.txt');
    });

    // 【補足】概観上のドラッグによる時間範囲選択のテスト群。
    describe('time selection', () => {
      // The domain is 1750 ms: the first turn's request (0–1000) and tool
      // (1000–1250), then the second turn's request (1250–1750) once the
      // minute of idle between them is cut. Seven rows unfiltered: two turn
      // headers, two prompts, two requests and the tool.
      //
      // 日本語
      // （圧縮時間軸での）ドメインは 1750 ms。ターン間の 1 分の待ち時間を切り詰めると、最初のターンのリクエスト
      // （0〜1000）とツール（1000〜1250）、続いて 2 番目のターンのリクエスト（1250〜1750）となる。
      // 絞り込み前の行は 7 行: ターン見出し 2、プロンプト 2、リクエスト 2、ツール 1。
      const UNFILTERED_ROWS = 7;

      // 【補足】2 番目のリクエストの内側だけをドラッグすると、そのターン（見出し・プロンプト・リクエストの 3 行）だけが残り、
      // 読み上げ用ステータスに「表示 2 / ウィンドウ 5（文脈含む）」が出ること、集計バーの合計は
      // 範囲で絞らずウィンドウ全体（2 requests / 1 tool）のままであることを確認する。
      it('keeps only the turns that ran in the dragged time', async () => {
        const container = await render(async () => page(timedTurns()));
        expect(rowCount(container)).toBe(UNFILTERED_ROWS);

        // 1312–1662 ms: inside the second request only.
        // （1312〜1662 ms: 2 番目のリクエストの内側だけ）
        await drag(container, 0.75, 0.95);

        expect(rowCount(container)).toBe(3);
        const grid = container.querySelector('[role="grid"]')!;
        expect(text(grid)).toContain('second');
        expect(text(grid)).not.toContain('first');
        expect(
          text(
            container.querySelector('[data-testid="trajectory-range-status"]'),
          ),
        ).toBe('Visible records 2 / window records 5 (including context)');
        expect(
          text(container.querySelector('[data-testid="trajectory-totals"]')),
        ).toBe('2 requests1 tool');
      });

      // 【補足】最初のリクエストの範囲だけを選ぶと、ターン見出しとプロンプト（文脈として残す）とリクエストの 3 行になり、
      // 範囲外で走ったツール行は消えることを確認する。
      it('keeps a turn prompt but drops what ran outside the time', async () => {
        const container = await render(async () => page(timedTurns()));

        // 100–400 ms: the first request, not the tool after it.
        // （100〜400 ms: 最初のリクエストだけで、その後のツールは含まない）
        await drag(container, 100 / 1750, 400 / 1750);

        const grid = container.querySelector('[role="grid"]')!;
        expect(rowCount(container)).toBe(3);
        expect(text(grid)).toContain('first');
        expect(text(grid)).not.toContain('ReadFile');
      });

      // 【補足】ツールバーの時間範囲チップの × ボタン（Clear time selection）で選択を解除すると全 7 行に戻り、チップが消えることを確認する。
      it('restores every row from the clear button', async () => {
        const container = await render(async () => page(timedTurns()));
        await drag(container, 0.75, 0.95);

        const clear = container.querySelector<HTMLButtonElement>(
          '[data-testid="trajectory-range-clear"]',
        )!;
        expect(clear.getAttribute('aria-label')).toBe('Clear time selection');
        await act(async () => clear.click());

        expect(rowCount(container)).toBe(UNFILTERED_ROWS);
        expect(
          container.querySelector('[data-testid="trajectory-range-clear"]'),
        ).toBeNull();
        expect(
          container.querySelector('[data-testid="trajectory-totals"]'),
        ).not.toBeNull();
      });

      // 【補足】時間範囲が選択されているときだけ Escape で解除して preventDefault する（イベントを消費する）こと、
      // 選択が無いときは Escape に手を出さず（defaultPrevented=false）、外側のダイアログ等が Escape を処理できるようにすることを確認する。
      it('restores every row on Escape, and leaves Escape alone otherwise', async () => {
        const container = await render(async () => page(timedTurns()));

        expect((await keydown(container, 'Escape')).defaultPrevented).toBe(
          false,
        );

        await drag(container, 0.75, 0.95);
        expect(rowCount(container)).toBe(3);
        expect((await keydown(container, 'Escape')).defaultPrevented).toBe(
          true,
        );
        expect(rowCount(container)).toBe(UNFILTERED_ROWS);
      });

      // 【補足】ウィンドウを読み直すと、時間範囲の選択は解除されて全行に戻ることを確認する
      // （読み直したデータでは時間軸が変わりうるため、古い範囲を持ち越さない）。
      it('drops the selection when the window is read again', async () => {
        // A fresh page each read, as the daemon hands back.
        // （デーモンが返すのと同様に、読むたびに新しいページオブジェクトを返す）
        const container = await render(async () => page(timedTurns()));
        await drag(container, 0.75, 0.95);
        expect(rowCount(container)).toBe(3);

        const refresh = container.querySelector<HTMLButtonElement>(
          'button[aria-label="Refresh"]',
        )!;
        await act(async () => refresh.click());

        expect(rowCount(container)).toBe(UNFILTERED_ROWS);
        expect(
          container.querySelector('[data-testid="trajectory-range"]'),
        ).toBeNull();
      });

      // 【補足】範囲外で薄く表示（dimmed）された span をクリックした場合、その行を見せるために
      // 時間範囲の選択を解除して全行に戻し、その行を現在行にすることを確認する。
      it('shows a span pressed outside the time by dropping the selection', async () => {
        const container = await render(async () => page(timedTurns()));
        await drag(container, 0.75, 0.95);
        const tool = spansIn(container).find(
          (el) => el.dataset['lane'] === '1',
        )!;
        expect(tool.dataset['dimmed']).toBe('true');

        await pressSpan(container, tool);

        expect(rowCount(container)).toBe(UNFILTERED_ROWS);
        expect(text(activeRow(container))).toContain('ReadFile: note.txt');
      });
    });

    // 【補足】概観の時間軸を、待ち時間を詰めた圧縮軸から実時間（時計）軸へ切り替えた場合のテスト群。
    describe('real time', () => {
      // On a real-time axis the same two turns span 60 500 ms: the first
      // turn's request and tool fill 0–1250, then nothing until the second
      // request at 60 000.
      //
      // 日本語
      // 実時間軸では同じ 2 ターンが 60,500 ms にわたる。最初のターンのリクエストとツールが 0〜1250 を占め、
      // その後 60,000 の 2 番目のリクエストまでは何も無い。
      // 【補足】switchMode は時計（実時間）モードのトグルを押す。axisFrom は軸の始点ラベルを返す。
      const UNFILTERED_ROWS = 7;
      const switchMode = async (container: HTMLElement) => {
        const toggle = container.querySelector<HTMLButtonElement>(
          '[data-testid="trajectory-mode-clock"]',
        )!;
        await act(async () => toggle.click());
        return toggle;
      };
      const axisFrom = (container: HTMLElement) =>
        container.querySelector('[data-testid="trajectory-overview-from"]')!
          .textContent;

      // 【補足】時計モードに切り替えるとトグルが aria-pressed=true になり、軸の始点ラベルが '0' から
      // 時刻（HH:MM:SS）に変わり、行は 7 行のまま（絞り込みは起きない）ことを確認する。
      // 2 番目のリクエストの位置は 60000 / 60500 ≈ 99.17% になる。
      it('switches the axis to clock time and keeps every row', async () => {
        const container = await render(async () => page(timedTurns()));
        expect(axisFrom(container)).toBe('0');

        const toggle = await switchMode(container);

        expect(toggle.getAttribute('aria-pressed')).toBe('true');
        expect(axisFrom(container)).toMatch(/^\d{2}:\d{2}:\d{2}$/);
        expect(rowCount(container)).toBe(UNFILTERED_ROWS);
        // The second request now starts most of the way along the track.
        // （2 番目のリクエストは、トラックのほぼ終わり近くから始まるようになる）
        const second = spansIn(container).find(
          (el) => el.dataset['lane'] === '0' && el.dataset['error'] === 'true',
        )!;
        expect(second.style.getPropertyValue('--left')).toBe('99.17355372%');
      });

      // 【補足】実時間軸で何も走っていない待ち時間だけを選択すると、表の代わりに
      // 「選択した時間に実行されたリクエスト・ツールは無い」というメッセージと解除ボタンが出ることを確認する。
      // 件数の読み上げはヘッダー側のステータス（live region）だけで行い、メッセージ自体は role を持たない
      // （二重に読み上げないため）。解除ボタンで全行に戻る。
      it('says so when a stretch of idle time has nothing in it', async () => {
        const container = await render(async () => page(timedTurns()));
        await switchMode(container);

        // 6050–30 250 ms: inside the idle minute.
        // （6050〜30,250 ms: 待ち時間の 1 分間の内側）
        await drag(container, 0.1, 0.5);

        const empty = container.querySelector(
          '[data-testid="trajectory-range-empty"]',
        )!;
        expect(text(empty)).toContain(
          'No request or tool ran in the selected time.',
        );
        expect(container.querySelector('[role="grid"]')).toBeNull();
        expect(
          text(
            container.querySelector('[data-testid="trajectory-range-status"]'),
          ),
        ).toBe('Visible records 0 / window records 5 (including context)');
        // Said once: the header's count is the live region, the message is not.
        // （読み上げは 1 回だけ。ヘッダーの件数が live region で、メッセージはそうではない）
        expect(empty.getAttribute('role')).toBeNull();
        expect(empty.closest('[role="status"]')).toBeNull();

        await act(async () =>
          empty.querySelector<HTMLButtonElement>('button')!.click(),
        );
        expect(
          container.querySelector('[data-testid="trajectory-range-empty"]'),
        ).toBeNull();
        expect(rowCount(container)).toBe(UNFILTERED_ROWS);
      });

      // 【補足】圧縮軸で作った時間範囲の選択は、実時間軸へ切り替えた時点で破棄されることを確認する。
      it('drops a selection made on the other axis', async () => {
        const container = await render(async () => page(timedTurns()));
        // 1312–1662 ms of active time: the second request alone.
        // （アクティブ時間の 1312〜1662 ms: 2 番目のリクエストだけ）
        await drag(container, 0.75, 0.95);
        expect(rowCount(container)).toBe(3);

        await switchMode(container);

        // The same numbers on the real-time axis fall in the idle minute.
        // Kept, they would empty the table; dropped, it is whole again.
        // （同じ数値は実時間軸では待ち時間の 1 分間に入ってしまう。残すと表が空になるので、
        // 破棄して全行表示に戻す）
        expect(rowCount(container)).toBe(UNFILTERED_ROWS);
        expect(
          container.querySelector('[data-testid="trajectory-range"]'),
        ).toBeNull();
        expect(
          container.querySelector('[data-testid="trajectory-range-status"]'),
        ).toBeNull();
      });

      // 【補足】実時間軸で空の範囲を選んだ後に圧縮軸（active）へ戻すと、軸の始点が '0' に戻り、
      // 範囲選択と「空」メッセージが消えて全行表示になることを確認する。
      it('cuts idle time out again when switched back', async () => {
        const container = await render(async () => page(timedTurns()));
        await switchMode(container);
        await drag(container, 0.1, 0.5);
        const toggle = container.querySelector<HTMLButtonElement>(
          '[data-testid="trajectory-mode-active"]',
        )!;
        await act(async () => toggle.click());

        expect(toggle.getAttribute('aria-pressed')).toBe('true');
        expect(axisFrom(container)).toBe('0');
        expect(rowCount(container)).toBe(UNFILTERED_ROWS);
        expect(
          container.querySelector('[data-testid="trajectory-range-empty"]'),
        ).toBeNull();
      });
    });

    // 【補足】キーボードで選んだ行（3 行目 = 最初のリクエスト）に対応する span だけが概観で強調（data-current）され、
    // それが lane 0 のリクエストで TTFT 情報を持つことを確認する。
    it('lights the span of the row the keyboard selected', async () => {
      const container = await render(async () => page(timedTurns()));
      const grid = container.querySelector('[role="grid"]') as HTMLElement;
      const press = async (key: string) => {
        await act(async () => {
          grid.dispatchEvent(
            new KeyboardEvent('keydown', { key, bubbles: true }),
          );
        });
      };

      // Turn header, prompt, then the first request.
      // （ターン見出し → プロンプト → 最初のリクエストの順に進む）
      await press('ArrowDown');
      await press('ArrowDown');
      await press('ArrowDown');

      const current = spansIn(container).filter(
        (el) => el.dataset['current'] === 'true',
      );
      expect(current).toHaveLength(1);
      expect(current[0]!.dataset['lane']).toBe('0');
      expect(current[0]!.dataset['ttft']).toBe('true');
    });

    // 【補足】span のツールチップ（title）が表の行と同じ書き方（モデル名・所要時間・First token）になり、
    // 失敗した span では「Request failed」と文字で示されることを確認する。
    // `const [first, , failed]` は配列の分割代入で、2 番目の要素を読み飛ばしている。
    it('names a span the way its row reads, with the failure in words', async () => {
      const container = await render(async () => page(timedTurns()));
      const [first, , failed] = spansIn(container);

      expect(first!.title).toContain('qwen3.8-max · ');
      expect(first!.title).toContain('1.0s · First token 400ms');
      expect(failed!.dataset['error']).toBe('true');
      expect(failed!.title).toContain('qwen3.8-max · Request failed');
      expect(failed!.title).toContain('500ms');
    });
  });

  // 【補足】サブエージェントを起動した呼び出しがウィンドウ外にある場合、subagentId
  // （'general-purpose-call_<16進>'）から末尾の呼び出し ID を落として種類名だけを表示することを確認する。
  it('names a subagent whose spawning call is outside the window', async () => {
    const container = await render(async () =>
      page([
        userText('go', 'rec-1'),
        timingFrame(
          {
            kind: 'request',
            durationMs: 5600,
            status: 'ok',
            subagentId: 'general-purpose-call_09f25abe46e242ad951ba028',
            promptId: 's#general-purpose-call_09f25abe46e242ad951ba028#0',
          },
          'rec-2',
        ),
      ]),
    );

    // Forty characters of hex in the name column tells a reader nothing; the
    // trailing call id is recognisable as an id, so only the type is shown.
    // （名前欄に 40 文字の 16 進数を出しても読み手には何も伝わらない。末尾の呼び出し ID は ID だと
    // 判別できるので、種類だけを表示する）
    expect(container.textContent).toContain('general-purpose');
    expect(container.textContent).not.toContain('call_09f25abe');
  });

  // 【補足】末尾が呼び出し ID の形をしていない subagentId（'memory-extractor'）は、そのまま全体を表示することを確認する。
  it('shows a subagent id whole when its tail is not a call id', async () => {
    const container = await render(async () =>
      page([
        userText('go', 'rec-1'),
        timingFrame(
          {
            kind: 'request',
            durationMs: 900,
            status: 'ok',
            subagentId: 'memory-extractor',
            promptId: 's#memory-extractor#0',
          },
          'rec-2',
        ),
      ]),
    );

    expect(container.textContent).toContain('memory-extractor');
  });

  // 【補足】ページが partial（一部しか読めなかった）の場合、内部フラグ名（': partial'）を出さず、
  // トランスクリプト読み込み専用の文言で role="alert" に知らせることを確認する。
  it('names a partial page instead of quoting the flag', async () => {
    const container = await render(async () =>
      page([], { partial: true as const }),
    );

    const alert = container.querySelector('[role="alert"]');
    // Its own sentence, not the one written for a restored right-panel tab:
    // what failed here is a transcript read, and saying otherwise tells the
    // reader their saved panel content is gone when it is not.
    // （復元された右パネルタブ用の文言ではなく、専用の文を使う。ここで失敗したのはトランスクリプトの
    // 読み込みであり、別の文言だと、保存されたパネル内容が失われていないのに失われたと伝えてしまう）
    expect(text(alert)).toContain('Part of this transcript could not be read');
    expect(text(alert)).not.toContain('Saved panel content');
    expect(container.textContent).not.toContain(': partial');
  });

  // 【補足】グリッドだけが Tab で止まる要素（tabindex=0）で、内部の行やボタンは独自にフォーカスを取らないこと
  // （roving ではなく aria-activedescendant 方式）を確認する。行クリックで詳細が開いて見出しにフォーカスが移り、
  // 戻るとグリッドにフォーカスが戻って、aria-activedescendant がクリックした行を指すことも検証する。
  it('keeps the grid the only tab stop, so a click cannot outrank the selection', async () => {
    const container = await render(async () => page(REAL_EVENTS));
    const grid = container.querySelector('[role="grid"]') as HTMLElement;

    // Nothing inside the grid takes focus of its own. A focusable row would
    // let DOM focus and the selection point at different rows, and would be a
    // second tab stop inside a list that can run to hundreds of them.
    // （グリッド内のどの要素も自分ではフォーカスを取らない。行がフォーカス可能だと、DOM のフォーカスと
    // 選択が別々の行を指しうるし、数百行にもなる一覧の中に 2 つ目の Tab 停止位置ができてしまう）
    expect(
      container.querySelector('button[data-testid="trajectory-turn"]'),
    ).toBeNull();
    expect(
      container.querySelectorAll(
        '[role="grid"] button:not([tabindex="-1"]), [role="grid"] a',
      ),
    ).toHaveLength(0);
    expect(grid.getAttribute('tabindex')).toBe('0');

    // A click opens the row's details, which take focus; leaving them hands
    // focus back to the grid, so the arrow keys keep working afterwards.
    // （クリックで行の詳細が開いてフォーカスを受け取り、詳細を離れるとフォーカスがグリッドへ戻るので、
    // その後も矢印キーが使える）
    const rows = () =>
      Array.from(
        container.querySelectorAll('[data-testid^="trajectory-row-"]'),
      ) as HTMLElement[];
    const clicked = rows()[1]!;
    await act(async () => clicked.click());
    expect(document.activeElement?.tagName).toBe('H3');
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[aria-label="Back to records"]')!
        .click(),
    );
    expect(document.activeElement).toBe(grid);
    // The row the assistive technology is told about is the row under the
    // pointer, so focus and the selection cannot name different rows.
    // （支援技術に伝える行はポインターで押した行なので、フォーカスと選択が別の行を指すことはない）
    expect(grid.getAttribute('aria-activedescendant')).toBe(
      clicked.closest('[role="row"]')!.id,
    );
  });

  // 【補足】パネルを開いた直後は最下部（最新のターン）までスクロールしていることを確認する。
  it('opens on the newest turn rather than the oldest', async () => {
    const container = await render(async () => page(REAL_EVENTS));
    const scroll = container.querySelector('[role="grid"]') as HTMLElement;

    // The newest turn is the one the reader just watched run, so the tail is
    // what the panel has to be showing when it appears.
    // （最新のターンは読み手がたった今実行を見ていたものなので、パネルが現れたときは末尾を表示していなければならない）
    expect(scroll.scrollTop).toBe(SCROLL_HEIGHT);
  });

  // 【補足】ResizeObserver を差し替えて、登録されたコールバックをテストから手動で呼べるようにする。
  // スクロール位置 400 の状態で、scroll イベント無しに scrollTop が 0 になり（要素が一時的に非表示になった）、
  // その後サイズ変更通知が来たとき、パネルが scrollTop を 400 に戻すことを確認する。
  // try/finally でグローバルの ResizeObserver を必ず元に戻す。
  it('puts the reader back where they were when the box is resized', async () => {
    const callbacks = new Set<ResizeObserverCallback>();
    const original = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe() {
        callbacks.add(this.callback);
      }
      unobserve() {}
      disconnect() {
        callbacks.delete(this.callback);
      }
    } as unknown as typeof ResizeObserver;
    try {
      const container = await render(async () => page(REAL_EVENTS));
      const scroll = container.querySelector('[role="grid"]') as HTMLElement;
      await act(async () => {
        scroll.scrollTop = 400;
        scroll.dispatchEvent(new Event('scroll'));
      });

      // Hiding the box — which is what the right panel's fullscreen toggle
      // does on its way through — zeroes the offset without a scroll event,
      // leaving the virtualizer rendering rows for an offset nobody is at.
      // （ボックスを非表示にすると — 右パネルの全画面切り替えが途中でまさにそうする — scroll イベント無しに
      // スクロール位置が 0 になり、仮想スクロールは誰も見ていない位置の行を描き続けることになる）
      scroll.scrollTop = 0;
      await act(async () => {
        for (const callback of callbacks) {
          callback([], undefined as unknown as ResizeObserver);
        }
      });

      expect(scroll.scrollTop).toBe(400);
    } finally {
      globalThis.ResizeObserver = original;
    }
  });

  // 【補足】種別「other」の行（ここでは shell_output）では、内部の種別名ではなく実際の本文
  // （'build finished in 4s'）を表示することを確認する。
  it('shows what an other-kind row actually says', async () => {
    const container = await render(async () =>
      page([
        userText('go', 'rec-1'),
        {
          v: 1,
          type: 'session_update',
          data: {
            sessionUpdate: 'shell_output',
            stream: 'stdout',
            content: { type: 'text', text: 'build finished in 4s' },
            _meta: { 'qwen.session.recordId': 'rec-2' },
          },
        } as unknown as DaemonEvent,
      ]),
    );

    // A lowercase discriminator in the gutter with an empty label beside it
    // tells the reader nothing the row itself could have said.
    // （左端に小文字の種別名、その横に空のラベルを出しても、行自体が伝えられたはずの情報を何も伝えない）
    expect(container.textContent).toContain('build finished in 4s');
    expect(container.textContent).not.toContain('shell_output');
  });

  // 【補足】hasMore:true なのに nextCursor が無い（ページカーソルが進まない）場合、レコードの上の行で
  // その旨を説明することを確認する。その通知はスクロール領域の中（仮想スクロールの先頭余白）にあり、
  // 最初の行は 1 行分（34px）下から始まる。
  it('explains a missing history cursor in the row above the records', async () => {
    const container = await render(async () =>
      page(REAL_EVENTS, { hasMore: true }),
    );
    const scroll = container.querySelector('[role="grid"]') as HTMLElement;
    const notice = container.querySelector(
      '[data-testid="trajectory-older-failed"]',
    );

    expect(text(notice)).toContain('page cursor did not advance');
    // It scrolls with the records, in the virtualizer's leading padding, so
    // the first record starts one row down instead of under it.
    // （通知はレコードと一緒にスクロールし、仮想スクロールの先頭の余白に置かれる。そのため最初のレコードは
    // 通知の下に重ならず、1 行分下から始まる）
    expect(scroll.contains(notice)).toBe(true);
    expect(scroll.children).toHaveLength(1);
    expect(
      container.querySelector<HTMLElement>('[role="row"]')!.style.transform,
    ).toBe('translateY(34px)');
  });

  // 【補足】ページがセッション全体（hasMore:false）なら「切り詰め」通知は出さず、先頭の境界行には
  // 「Start of session」とだけ表示することを確認する。
  it('says nothing about older history when the page is the whole session', async () => {
    const container = await render(async () => page(REAL_EVENTS));

    expect(
      container.querySelector('[data-testid="trajectory-truncated"]'),
    ).toBeNull();
    // The row is still there: it holds its height so a refresh that changes
    // what it says cannot move the records under it.
    // （それでも行自体は残る。高さを確保しておくことで、再読み込みで文言が変わっても下のレコードが動かない）
    const bar = container.querySelector('[data-testid="trajectory-older-bar"]');
    expect(text(bar)).toBe('Start of session');
  });

  // 【補足】最新ページが hasMore:true の場合に、古いページを自動で遡って読み、1 つの表にまとめる処理のテスト群。
  // prompts(label, count) は 'label prompt N' という発言イベントを count 件作る（1 件 = ターン見出し + ユーザー行の 2 行）。
  describe('walking back through pages', () => {
    const prompts = (label: string, count: number) =>
      Array.from({ length: count }, (_unused, index) =>
        userText(`${label} prompt ${index + 1}`, `rec-${label}-${index + 1}`),
      );

    // 【補足】新しいページ（3 件）から c1 の古いページ（2 件）まで遡り、計 5 ターン 10 行の 1 つの表になること、
    // About に「2 pages, 5 turns.」と出て、切り詰め通知は出ないことを確認する。
    // `await act(async () => {})` は保留中の Promise やエフェクトを流し切るための空の act。
    it('folds every page it walked back through into one table', async () => {
      const loadPage: TrajectoryPageLoader = vi.fn(async ({ cursor }) =>
        cursor === 'c1'
          ? page(prompts('older', 2))
          : page(prompts('newer', 3), { hasMore: true, nextCursor: 'c1' }),
      );
      const container = await render(loadPage);
      await act(async () => {});

      const grid = container.querySelector('[role="grid"]') as HTMLElement;
      // Five prompts, each a turn header and a user row.
      // （プロンプト 5 件で、それぞれターン見出しとユーザー行の 2 行）
      expect(grid.getAttribute('aria-rowcount')).toBe('10');
      await openAbout(container);
      expect(document.body.textContent).toContain('2 pages, 5 turns.');
      expect(
        container.querySelector('[data-testid="trajectory-truncated"]'),
      ).toBeNull();
    });

    // 【補足】遡りの途中（古いページの Promise が未解決）では表を出さず、「1 page so far」と進捗を表示し、
    // 古いページが届いた時点で 2 ターン 4 行の表が描かれることを確認する。
    it('counts the pages read while it walks back', async () => {
      let releaseOlder!: (value: TrajectoryPageResult) => void;
      const older = new Promise<TrajectoryPageResult>((resolve) => {
        releaseOlder = resolve;
      });
      const container = await render(async ({ cursor }) =>
        cursor
          ? older
          : page(prompts('newer', 1), { hasMore: true, nextCursor: 'c1' }),
      );
      await act(async () => {});

      expect(container.querySelector('[role="grid"]')).toBeNull();
      expect(
        text(container.querySelector(`.${styles.placeholder}[role="status"]`)),
      ).toContain('1 page so far');

      await act(async () => {
        releaseOlder(page(prompts('older', 1)));
      });
      expect(
        (container.querySelector('[role="grid"]') as HTMLElement).getAttribute(
          'aria-rowcount',
        ),
      ).toBe('4');
    });

    // 【補足】古いページの読み込みが失敗（socket hang up）しても、読めた新しいページ（4 行）は表示し、
    // 表の先頭の行に失敗理由と再試行ボタンを出すことを確認する。最新ページは読めているので role="alert" は使わない。
    // 再試行で成功すれば 6 行になり、失敗表示は消える。
    it('draws the newer pages and offers a retry when an older one fails', async () => {
      let olderFails = true;
      const loadPage = vi.fn(async ({ cursor }: { cursor?: string }) => {
        if (!cursor) {
          return page(prompts('newer', 2), { hasMore: true, nextCursor: 'c1' });
        }
        if (olderFails) throw new Error('socket hang up');
        return page(prompts('older', 1));
      });
      const container = await render(loadPage);
      await act(async () => {});

      const grid = () =>
        container.querySelector('[role="grid"]') as HTMLElement;
      expect(grid().getAttribute('aria-rowcount')).toBe('4');
      const failed = container.querySelector(
        '[data-testid="trajectory-older-failed"]',
      );
      expect(text(failed)).toBe(
        'Earlier records could not be read: socket hang up',
      );
      // The newest page read fine, so nothing is raised as an alert.
      // （最新ページは問題なく読めたので、alert としては何も上げない）
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(grid().children).toHaveLength(1);
      expect(grid().contains(failed)).toBe(true);

      olderFails = false;
      const retry = container.querySelector(
        '[data-testid="trajectory-older-retry"]',
      ) as HTMLButtonElement;
      expect(retry.disabled).toBe(false);
      await act(async () => {
        retry.click();
      });
      await act(async () => {});

      expect(grid().getAttribute('aria-rowcount')).toBe('6');
      expect(
        container.querySelector('[data-testid="trajectory-older-failed"]'),
      ).toBeNull();
    });

    // 【補足】古いページが partial（一部しか読めなかった）だった場合、フラグ名を出さずに
    // 「一部しか読めなかったので除外した」と境界行で説明することを確認する。
    it('names an older page read only in part without quoting the flag', async () => {
      const container = await render(async ({ cursor }) =>
        cursor
          ? page(prompts('older', 1), { partial: true as const })
          : page(prompts('newer', 1), { hasMore: true, nextCursor: 'c1' }),
      );
      await act(async () => {});

      expect(
        text(
          container.querySelector('[data-testid="trajectory-older-failed"]'),
        ),
      ).toBe(
        'Earlier records could only be read in part, so they are left out.',
      );
    });

    // 【補足】最初の遡りは 2 回目の読み込みで失敗させて再試行ボタンを出す。再試行を押すと遡りが始まり
    // （古いページの Promise は未解決のまま）、その間ボタンは aria-disabled になり、もう一度押しても
    // loadPage の呼び出し回数が増えない（二重の遡りを始めない）ことを確認する。最後に Promise を解決して後始末する。
    it('does not start a second walk while one is under way', async () => {
      let releaseOlder: ((value: TrajectoryPageResult) => void) | undefined;
      let reads = 0;
      const loadPage = vi.fn(async ({ cursor }: { cursor?: string }) => {
        reads += 1;
        if (cursor && reads === 2) throw new Error('down');
        if (!cursor) {
          return page(prompts('newer', 1), { hasMore: true, nextCursor: 'c1' });
        }
        return new Promise<TrajectoryPageResult>((resolve) => {
          releaseOlder = resolve;
        });
      });
      const container = await render(loadPage);
      await act(async () => {});
      const retry = () =>
        container.querySelector(
          '[data-testid="trajectory-older-retry"]',
        ) as HTMLButtonElement;

      await act(async () => {
        retry().click();
      });
      const during = loadPage.mock.calls.length;
      expect(retry().getAttribute('aria-disabled')).toBe('true');
      await act(async () => {
        retry().click();
      });
      expect(loadPage.mock.calls.length).toBe(during);

      await act(async () => {
        releaseOlder?.(page(prompts('newer', 1)));
      });
    });
  });

  // 【補足】仮想スクロールで一部の行だけが DOM にある場合でも、aria-rowcount は表全体の行数（80）、
  // 各行の aria-rowindex は表全体での位置（1 始まりの連番）になっていることを確認する
  // （スクリーンリーダーが「80 行中の何行目」と正しく伝えられるようにするため）。
  it('numbers rows by their place in the whole table, not in the DOM', async () => {
    // Forty prompts fold to forty turns of a header and a user row each: more
    // rows than the viewport mounts, so the count and the indexes have to come
    // from the table rather than from what happens to be rendered.
    // （40 件のプロンプトは、それぞれ見出しとユーザー行を持つ 40 ターンに畳み込まれる。これは表示領域が
    // マウントする行数より多いので、件数と番号はたまたま描画されている行からではなく表全体から求める必要がある）
    const prompts = Array.from({ length: 40 }, (_unused, index) =>
      userText(`prompt ${index + 1}`, `rec-${index + 1}`),
    );
    const container = await render(async () => page(prompts));
    const grid = container.querySelector('[role="grid"]') as HTMLElement;
    const rendered = rowsOf(container);

    expect(Number(grid.getAttribute('aria-rowcount'))).toBe(80);
    expect(rendered.length).toBeGreaterThan(0);
    expect(rendered.length).toBeLessThan(80);
    const indexes = rendered.map((row) =>
      Number(row.getAttribute('aria-rowindex')),
    );
    expect(indexes[0]).toBeGreaterThanOrEqual(1);
    expect(indexes.at(-1)).toBeLessThanOrEqual(80);
    expect(indexes).toEqual(
      indexes.map((_value, offset) => indexes[0]! + offset),
    );
  });
});

// 【補足】ターン・リクエストの折りたたみ（fold）のテスト群。events() は「ユーザー発言 → リクエスト
// （fold-model）→ ツール呼び出し（'Keep this detail'）」の 1 ターンを作る。fold はリクエスト行の
// 折りたたみボタン（配下のツール行を隠す）を返す。再読み込みをまたいで折りたたみ状態を保持する条件
// （同じレコード ID なら保持、位置が同じだけの別物ならリセット）を中心に検証する。
describe('collapsible trajectory', () => {
  const events = () => [
    userText('Inspect a file', 'fold-user'),
    timingFrame(
      {
        kind: 'request',
        durationMs: 1000,
        startedAt: 1760000000000,
        model: 'fold-model',
        status: 'ok',
      },
      'fold-request',
    ),
    toolCall('fold-call', 'read_file', 'Keep this detail', 'fold-tool'),
  ];
  const requestRow = (container: HTMLElement) =>
    container.querySelector<HTMLElement>(
      '[data-testid="trajectory-row-request"]',
    )!;
  const fold = (container: HTMLElement) =>
    requestRow(container).querySelector<HTMLButtonElement>('button')!;
  const grid = (container: HTMLElement) =>
    container.querySelector<HTMLElement>('[role="grid"]')!;

  // 【補足】最上部（scrollTop 0）で折りたたんでもスクロール位置を 0 のままにして先頭の境界行を見せ続けること、
  // 少しスクロールした位置（34 + 10px）で展開しても位置が変わらないことを確認する。
  it('leaves the top boundary in view when folding at the top', async () => {
    const container = await render(async () => page(events()));
    grid(container).scrollTop = 0;
    await act(async () => fold(container).click());
    expect(fold(container).getAttribute('aria-expanded')).toBe('false');
    expect(grid(container).scrollTop).toBe(0);
    grid(container).scrollTop = 34 + 10;
    await act(async () => fold(container).click());
    expect(grid(container).scrollTop).toBe(34 + 10);
  });

  // 【補足】ツール行の詳細を開いたまま親のリクエストを折りたたむと、ツール行は表から消えるが詳細は差し替えず、
  // 「このレコードを含むグループは折りたたまれている」と表示し、現在行（aria-activedescendant）は
  // 見えている祖先のリクエスト行になることを確認する。集計値は変わらない。
  // 詳細内の「Expand and locate」で展開してツール行が再び選択され、通知が消えることも確認する。
  it('folds without replacing the selected record or inspector, then reveals it', async () => {
    const container = await render(async () => page(events()));
    const totals = text(
      container.querySelector('[data-testid="trajectory-totals"]'),
    );
    await act(async () =>
      container
        .querySelector<HTMLElement>('[data-testid="trajectory-row-tool"]')!
        .click(),
    );
    await act(async () => selectedRow(container).click());
    const inspector = () =>
      container.querySelector('[data-testid="trajectory-detail"]')!;
    expect(text(inspector())).toContain('Keep this detail');
    await act(async () => fold(container).click());
    expect(fold(container).getAttribute('aria-expanded')).toBe('false');
    expect(
      container.querySelector('[data-testid="trajectory-row-tool"]'),
    ).toBeNull();
    expect(text(inspector())).toContain(
      'The group containing this record is collapsed.',
    );
    expect(text(inspector())).not.toContain('not in the selected time');
    expect(grid(container).getAttribute('aria-activedescendant')).toBe(
      requestRow(container).closest('[role="row"]')!.id,
    );
    expect(
      text(container.querySelector('[data-testid="trajectory-totals"]')),
    ).toBe(totals);
    await act(async () =>
      Array.from(inspector().querySelectorAll('button'))
        .find((button) => button.textContent === 'Expand and locate')!
        .click(),
    );
    expect(
      container.querySelector(
        '[data-testid="trajectory-row-tool"][data-selected="true"]',
      ),
    ).not.toBeNull();
    expect(text(inspector())).not.toContain('is collapsed');
  });

  // 【補足】選択中のツール行が折りたたみで隠れた状態で Enter を押すと、見えている祖先（リクエスト）の詳細を開くこと、
  // ArrowRight でそのグループを展開し、ArrowDown で表示中の次の行（ツール行）へ移ることを確認する
  // （ツリーグリッドの一般的なキー操作）。
  it('uses the visible ancestor for Enter and visible rows for navigation', async () => {
    const container = await render(async () => page(events()));
    await act(async () =>
      container
        .querySelector<HTMLElement>('[data-testid="trajectory-row-tool"]')!
        .click(),
    );
    await act(async () => fold(container).click());
    await act(async () =>
      grid(container).dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      ),
    );
    expect(
      text(container.querySelector('[data-testid="trajectory-detail"]')),
    ).toContain('fold-model');
    await act(async () =>
      grid(container).dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
      ),
    );
    expect(fold(container).getAttribute('aria-expanded')).toBe('true');
    await act(async () =>
      grid(container).dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
      ),
    );
    expect(
      container.querySelector(
        '[data-testid="trajectory-row-tool"][data-selected="true"]',
      ),
    ).not.toBeNull();
  });

  // 【補足】クリックなどで折りたたみボタンにフォーカスが移った状態でも、矢印キー（ArrowUp）で行移動ができることを確認する
  // （キーイベントがグリッドまでバブリングして処理される）。
  it('keeps row navigation after a fold button takes focus from a click', async () => {
    const container = await render(async () => page(events()));
    await act(async () =>
      container
        .querySelector<HTMLElement>('[data-testid="trajectory-row-tool"]')!
        .click(),
    );
    const button = fold(container);
    button.focus();
    await act(async () =>
      button.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }),
      ),
    );
    expect(requestRow(container).dataset.selected).toBe('true');
  });

  // 【補足】リクエストの折りたたみ状態が、失敗した再読み込みでも成功した再読み込みでも保持されることを確認する
  // （同じレコードなら「安定した」キーで状態を引き継ぐ）。
  it('retains stable request folds across failed and successful refreshes', async () => {
    let fail = false;
    const container = await render(async () =>
      fail ? page([], { replayError: 'offline' }) : page(events()),
    );
    await act(async () => fold(container).click());
    const refresh = () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!
        .click();
    fail = true;
    await act(async () => refresh());
    expect(fold(container).getAttribute('aria-expanded')).toBe('false');
    fail = false;
    await act(async () => refresh());
    expect(fold(container).getAttribute('aria-expanded')).toBe('false');
  });

  // 【補足】再読み込みでより古いターンがウィンドウに加わり、ターンの位置（番号）がずれても、
  // 同じ発言のターンの折りたたみ状態が保持されることを確認する（位置ではなくレコードで識別している）。
  it('retains stable turn folds when older turns enter the refreshed window', async () => {
    let older = false;
    const container = await render(async () =>
      page([
        ...(older ? [userText('Older prompt', 'older-user')] : []),
        ...events(),
      ]),
    );
    const turnButton = () =>
      Array.from(
        container.querySelectorAll<HTMLElement>(
          '[data-testid="trajectory-turn"]',
        ),
      )
        .find((row) => row.textContent?.includes('Inspect a file'))!
        .querySelector<HTMLButtonElement>('button')!;
    await act(async () => turnButton().click());
    expect(turnButton().getAttribute('aria-expanded')).toBe('false');
    older = true;
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!
        .click(),
    );
    expect(turnButton().getAttribute('aria-expanded')).toBe('false');
    expect(container.textContent).toContain('Older prompt');
    expect(
      container.querySelector('[data-testid="trajectory-row-tool"]'),
    ).toBeNull();
  });

  // 【補足】レコード ID を持たない timing フレームのリクエスト（位置でしか識別できない）を折りたたんだ後、
  // 再読み込みで同じ位置に別の内容（New model / New tool）が来た場合、折りたたみ状態を引き継がず
  // 展開状態にリセットすることを、リクエストとターンの両方で確認する（別物に古い状態を適用しないため）。
  it.each(['request', 'turn'])(
    'resets a reused positional %s fold after refresh',
    async (group) => {
      let newer = false;
      const container = await render(async () =>
        page([
          timingFrame({
            kind: 'request',
            durationMs: 1000,
            model: newer ? 'New model' : 'Old model',
          }),
          toolCall(
            newer ? 'new-call' : 'old-call',
            'read_file',
            newer ? 'New tool' : 'Old tool',
            newer ? 'new-tool' : 'old-tool',
          ),
        ]),
      );
      const button =
        group === 'request'
          ? fold(container)
          : container.querySelector<HTMLButtonElement>(
              '[data-testid="trajectory-turn"] button',
            )!;
      await act(async () => button.click());
      expect(
        container.querySelector('[data-testid="trajectory-row-tool"]'),
      ).toBeNull();
      newer = true;
      await act(async () =>
        container
          .querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!
          .click(),
      );
      expect(container.textContent).toContain('New model');
      expect(container.textContent).toContain('New tool');
      expect(fold(container).getAttribute('aria-expanded')).toBe('true');
    },
  );

  // 【補足】再読み込みでグループ（リクエスト）が消えたら、その折りたたみ状態も破棄し、
  // 後で同じグループが戻ってきても折りたたみを復元しない（展開状態で表示する）ことを確認する。
  it('drops removed groups and does not restore their folds when they return', async () => {
    let present = true;
    const container = await render(async () =>
      page(present ? events() : [userText('Inspect a file', 'fold-user')]),
    );
    await act(async () => fold(container).click());
    const refresh = () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!
        .click();
    present = false;
    await act(async () => refresh());
    expect(
      container.querySelector('[data-testid="trajectory-row-request"]'),
    ).toBeNull();
    present = true;
    await act(async () => refresh());
    expect(fold(container).getAttribute('aria-expanded')).toBe('true');
  });

  // 【補足】ローダーが別のもの（別セッション）に差し替わったら、同じ内容でも折りたたみ状態をリセットすることを確認する。
  it('resets stable folds when the session loader changes', async () => {
    const container = await render(async () => page(events()));
    await act(async () => fold(container).click());
    await act(async () =>
      mounted.at(-1)!.root.render(
        <I18nProvider language="en">
          <TrajectoryPanel loadPage={async () => page(events())} />
        </I18nProvider>,
      ),
    );
    expect(fold(container).getAttribute('aria-expanded')).toBe('true');
  });
});

// 【補足】検索・絞り込み（診断用フィルター）のテスト群。events() は 1 ターンに
// リクエスト（qwen-search）と 2 つのツール（'Unique needle' / 'Another operation'）を含む。
// 重要な概念:
// - 直接一致（direct match）と文脈（context）: 一致したツールの親リクエストは「文脈」として残し data-context を付ける。
// - 基本の折りたたみ（base folding）と一時的な上書き（temporary override）: フィルター適用中の展開/折りたたみは
//   一時的なもので、フィルターを外すと元の折りたたみ状態に戻る。
// typeQuery は検索欄に文字を入力したことを再現するヘルパー（TrajectoryToolbar.test.tsx の inputText と同じ手法）。
describe('trajectory diagnostic filters', () => {
  const events = () => [
    userText('Check configuration', 'search-user'),
    timingFrame(
      {
        kind: 'request',
        durationMs: 1000,
        startedAt: 1760000000000,
        model: 'qwen-search',
        status: 'ok',
      },
      'search-request',
    ),
    toolCall('search-call', 'read_file', 'Unique needle', 'search-tool'),
    toolCall('other-call', 'run_shell', 'Another operation', 'other-tool'),
  ];
  const inputOf = (container: HTMLElement) =>
    container.querySelector<HTMLInputElement>('input[type="search"]')!;
  const typeQuery = async (container: HTMLElement, value: string) => {
    const input = inputOf(container);
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  const button = findButton;
  const fold = (container: HTMLElement) =>
    container.querySelector<HTMLButtonElement>(
      '[data-testid="trajectory-row-request"] button',
    )!;

  // 【補足】フィルター未適用の状態では、件数表示も前後ボタンも出さず、検索欄で Enter を押しても
  // 移動や展開（折りたたみ済みグループの展開）を起こさないことを確認する。検索して全クリアした後も、
  // フィルター適用前の折りたたみ状態（折りたたみ）がそのまま残る。
  it('does not report results or navigate when no diagnostic filter is applied', async () => {
    const container = await render(async () => page(events()));
    await act(async () => fold(container).click());
    const filters = container.querySelector('[data-trajectory-filters]')!;
    expect(filters.textContent).not.toContain('match');
    expect(button(container, 'Next')).toBeUndefined();
    expect(button(container, 'Previous')).toBeUndefined();
    const input = inputOf(container);
    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    expect(fold(container).getAttribute('aria-expanded')).toBe('false');
    await typeQuery(container, 'needle');
    await act(async () => button(container, 'Clear filters').click());
    expect(fold(container).getAttribute('aria-expanded')).toBe('false');
    expect(filters.textContent).not.toContain('Result');
  });

  // 【補足】リクエスト自体が一致し、配下のツールはどれも一致しない（表示される子が無い）場合、
  // 「0 records collapsed」のような無意味な表示や折りたたみボタンを出さないことを確認する。
  // フィルターを外せば元の折りたたみ状態に戻る。
  it('does not offer folding when a matching request has no visible descendants', async () => {
    const container = await render(async () => page(events()));
    await act(async () => fold(container).click());
    await typeQuery(container, 'qwen-search');
    const request = container.querySelector(
      '[data-testid="trajectory-row-request"]',
    )!;
    expect(request.textContent).not.toContain('0 records collapsed');
    expect(request.querySelector('button')).toBeNull();
    await act(async () => button(container, 'Clear filters').click());
    expect(fold(container).getAttribute('aria-expanded')).toBe('false');
  });

  // 【補足】上と同じ「見える子が無い一致リクエスト」を選んで ArrowLeft（折りたたみ）/ ArrowRight（展開）を押しても
  // 何もせず preventDefault もしないこと、フィルター解除後の折りたたみ状態が押す前のまま
  // （ArrowLeft なら展開、ArrowRight なら折りたたみ）であることを確認する。
  it.each(['ArrowLeft', 'ArrowRight'])(
    'ignores %s on a matching request without visible descendants',
    async (key) => {
      const container = await render(async () => page(events()));
      const initiallyCollapsed = key === 'ArrowRight';
      if (initiallyCollapsed) await act(async () => fold(container).click());
      await typeQuery(container, 'qwen-search');
      const request = container.querySelector<HTMLElement>(
        '[data-testid="trajectory-row-request"]',
      )!;
      expect(request.querySelector('button')).toBeNull();
      await act(async () => request.click());
      const event = new KeyboardEvent('keydown', {
        key,
        bubbles: true,
        cancelable: true,
      });
      await act(async () =>
        container.querySelector('[role="grid"]')!.dispatchEvent(event),
      );
      expect(event.defaultPrevented).toBe(false);
      await act(async () => button(container, 'Clear filters').click());
      expect(fold(container).getAttribute('aria-expanded')).toBe(
        String(!initiallyCollapsed),
      );
    },
  );

  // 【補足】検索中に行った一時的な折りたたみは、検索文字列を直接変更した時点で破棄され、
  // 新しいクエリの結果（展開状態、一致ツール 1 件、「文脈を含む」件数表示）になることを確認する。
  it('drops temporary folds when the query changes directly', async () => {
    const container = await render(async () => page(events()));
    await typeQuery(container, 'needle');
    await act(async () => fold(container).click());
    await typeQuery(container, 'Unique');
    expect(
      container.querySelector('[data-testid="trajectory-range-status"]')
        ?.textContent,
    ).toContain('including context');
    expect(fold(container).getAttribute('aria-expanded')).toBe('true');
    expect(
      container.querySelectorAll('[data-testid="trajectory-row-tool"]'),
    ).toHaveLength(1);
    await act(async () => button(container, 'Clear filters').click());
    expect(
      container.querySelector('[data-testid="trajectory-range-status"]'),
    ).toBeNull();
  });

  // 【補足】詳細表示中のツールがフィルターに一致しなくなっても詳細は内容を保ったまま残り、
  // 詳細内の通知にある「Clear filters」を押すとフィルターが消え、そのツール行が選択されたまま表に戻ることを確認する。
  it('clears filters from the inspector notice and retains the selected tool', async () => {
    const container = await render(async () => page(events()));
    await act(async () =>
      container
        .querySelector<HTMLElement>('[data-testid="trajectory-row-tool"]')!
        .click(),
    );
    await act(async () => selectedRow(container).click());
    await typeQuery(container, 'qwen-search');
    const inspector = container.querySelector<HTMLElement>(
      '[data-testid="trajectory-detail"]',
    )!;
    expect(inspector.textContent).toContain('Unique needle');
    await act(async () => button(inspector, 'Clear filters').click());
    expect(inputOf(container).value).toBe('');
    expect(inspector.textContent).toContain('Unique needle');
    expect(inspector.textContent).not.toContain('does not match');
    expect(
      container.querySelector(
        '[data-testid="trajectory-row-tool"][data-selected="true"]',
      )?.textContent,
    ).toContain('Unique needle');
  });

  // 【補足】一致が 2 件のとき Next/Previous が末尾から先頭へ（およびその逆へ）循環すること、
  // 同じクエリの間は手動の折りたたみが保持され、移動先の一致が折りたたまれた中にあればそのとき展開されることを確認する。
  it('wraps two direct matches and retains manual folds in the same query', async () => {
    const container = await render(async () =>
      page([
        ...events(),
        userText('Second turn', 'search-user-2'),
        timingFrame(
          {
            kind: 'request',
            durationMs: 500,
            model: 'qwen-second',
            status: 'ok',
          },
          'search-request-2',
        ),
        toolCall(
          'search-call-2',
          'read_file',
          'Second needle',
          'search-tool-2',
        ),
      ]),
    );
    await typeQuery(container, 'needle');
    await act(async () => button(container, 'Next').click());
    expect(container.textContent).toContain('1 of 2');
    await act(async () => fold(container).click());
    await act(async () => button(container, 'Next').click());
    expect(container.textContent).toContain('2 of 2');
    expect(fold(container).getAttribute('aria-expanded')).toBe('false');
    await act(async () => button(container, 'Next').click());
    expect(container.textContent).toContain('1 of 2');
    expect(fold(container).getAttribute('aria-expanded')).toBe('true');
    await act(async () => button(container, 'Previous').click());
    expect(container.textContent).toContain('2 of 2');
  });

  // 【補足】再読み込みで本文が検索対象の上限（trajectory/filterTrajectory.ts の BODY_LIMIT = 8192 文字。
  // ここでは 8193 文字で 1 文字超える）を超えるレコードが現れたら、
  // 検索欄の中に「検索対象外（1 record）」の情報アイコンを出すことを確認する。
  it('marks search coverage inside the search field when refresh crosses the body budget', async () => {
    let large = false;
    const container = await render(async () =>
      page([
        userText(large ? 'x'.repeat(8193) : 'short', 'coverage-user'),
        ...events(),
      ]),
    );
    const filters = container.querySelector('[data-trajectory-filters]')!;
    const coverage = () =>
      filters.querySelector('[aria-label*="excluded from search"]');
    expect(coverage()).toBeNull();
    large = true;
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!
        .click(),
    );
    expect(coverage()?.getAttribute('aria-label')).toContain(
      'excluded from search (1 record)',
    );
  });

  // 【補足】一時的な上書きと基本の折りたたみの関係を順に確認する。
  // 1. リクエストを折りたたむ（基本状態: 折りたたみ）。
  // 2. 'needle' で検索すると一致ツールを見せるため一時的に展開され、親リクエストは文脈（data-context）になる。
  // 3. 検索中に折りたたむとツールは隠れるが、一致件数（1 match）は変わらない。
  // 4. フィルター解除で基本状態（折りたたみ）に戻る。
  // 5. 同じ検索をやり直すと再び展開される（3 の一時的な折りたたみは復活しない）。
  it('keeps request context, restores base folding and does not resurrect temporary overrides', async () => {
    const container = await render(async () => page(events()));
    await act(async () => fold(container).click());
    expect(
      container.querySelectorAll('[data-testid="trajectory-row-tool"]'),
    ).toHaveLength(0);
    await typeQuery(container, 'needle');
    expect(
      container.querySelectorAll('[data-testid="trajectory-row-tool"]'),
    ).toHaveLength(1);
    expect(
      container
        .querySelector('[data-testid="trajectory-row-request"]')
        ?.getAttribute('data-context'),
    ).toBe('true');
    expect(container.textContent).toContain('1 match');
    await act(async () => fold(container).click());
    expect(
      container.querySelectorAll('[data-testid="trajectory-row-tool"]'),
    ).toHaveLength(0);
    expect(container.textContent).toContain('1 match');
    await act(async () => button(container, 'Clear filters').click());
    expect(fold(container).getAttribute('aria-expanded')).toBe('false');
    await typeQuery(container, 'needle');
    expect(fold(container).getAttribute('aria-expanded')).toBe('true');
    expect(
      container.querySelectorAll('[data-testid="trajectory-row-tool"]'),
    ).toHaveLength(1);
  });

  // 【補足】詳細表示中のツールがフィルターで表から消えても、詳細はそのツールの内容（コピー用の本文含む）を保ち、
  // 「現在のフィルターに一致しない」と通知することを確認する。概観でリクエストの span をクリックした場合、
  // そのリクエストは一致しているので検索文字列は維持される。フィルター解除で 2 つのツール行が戻る。
  it('keeps hidden inspector identity and copy content, then reveals from overview', async () => {
    const container = await render(async () => page(events()));
    await act(async () =>
      container
        .querySelector<HTMLElement>('[data-testid="trajectory-row-tool"]')!
        .click(),
    );
    await act(async () => selectedRow(container).click());
    const inspector = () =>
      container.querySelector('[data-testid="trajectory-detail"]')!;
    await typeQuery(container, 'qwen-search');
    expect(inspector().textContent).toContain('Unique needle');
    expect(inspector().textContent).toContain(
      'This record does not match the current filters.',
    );
    expect(
      container.querySelectorAll('[data-testid="trajectory-row-tool"]'),
    ).toHaveLength(0);
    const span = container.querySelector<HTMLElement>(
      '[data-testid="trajectory-span"][data-row-key="req:search-request"]',
    )!;
    expect(span).not.toBeNull();
    // The request is itself a match, so selecting it preserves the query.
    // （リクエスト自体が一致しているので、それを選択しても検索文字列は保たれる）
    await act(async () => {
      span.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 0 }),
      );
      span.dispatchEvent(
        new MouseEvent('pointerup', { bubbles: true, button: 0, clientX: 0 }),
      );
    });
    expect(inputOf(container).value).toBe('qwen-search');
    await act(async () => button(container, 'Clear filters').click());
    expect(
      container.querySelectorAll('[data-testid="trajectory-row-tool"]'),
    ).toHaveLength(2);
  });

  // 【補足】検索欄で Enter を押したとき、文脈として表示されているリクエストではなく直接一致したツール行だけを
  // 選び、一時的に折りたたまれていればそれを展開すること、フォーカスは検索欄に残り詳細は開かないこと（連続して Enter で巡回できる）、
  // 一致が 0 件になれば「一致なし」表示と Next ボタンの無効化が行われることを確認する。
  it('navigates only direct matches, retains input focus and expands temporarily folded hits', async () => {
    const container = await render(async () => page(events()));
    await typeQuery(container, 'needle');
    await act(async () => fold(container).click());
    const input = inputOf(container);
    input.focus();
    await act(async () =>
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      ),
    );
    expect(document.activeElement).toBe(input);
    expect(
      container.querySelector(
        '[data-testid="trajectory-row-tool"][data-selected="true"]',
      )?.textContent,
    ).toContain('Unique needle');
    expect(
      container
        .querySelector('[data-testid="trajectory-row-request"]')
        ?.getAttribute('data-selected'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="trajectory-detail"]'),
    ).toBeNull();
    expect(container.textContent).toContain('1 of 1');
    await typeQuery(container, 'no such text');
    expect(
      container.querySelector('[data-testid="trajectory-filter-empty"]'),
    ).not.toBeNull();
    expect(button(container, 'Next').disabled).toBe(true);
  });

  // 【補足】何にも一致しないフィルターの状態で再読み込みが失敗しても、「一致なし」の表示（フィルター解除の手段付き）を残し、
  // 失敗は role="alert" で別に知らせることを確認する（ユーザーが空の画面に閉じ込められないように）。
  it('still offers to clear a filter that matches nothing after a refresh fails', async () => {
    let fail = false;
    const container = await render(async () =>
      fail ? page([], { replayError: 'offline' }) : page(events()),
    );
    await typeQuery(container, 'no such record');
    fail = true;
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!
        .click(),
    );
    expect(
      container.querySelector('[data-testid="trajectory-filter-empty"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="trajectory-failure-alert"]'),
    ).not.toBeNull();
  });

  // 【補足】フィルターは再読み込み（失敗・成功どちらでも）をまたいで保持されるが、ローダーが替わった
  // （別セッションになった）時点で即座にクリアされ、全ツール行が表示されることを確認する。
  it('preserves filters across refresh and clears them immediately on loader change', async () => {
    let fail = false;
    const container = await render(async () =>
      fail ? page([], { replayError: 'offline' }) : page(events()),
    );
    await typeQuery(container, 'needle');
    fail = true;
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!
        .click(),
    );
    expect(inputOf(container).value).toBe('needle');
    expect(
      container.querySelectorAll('[data-testid="trajectory-row-tool"]'),
    ).toHaveLength(1);
    fail = false;
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!
        .click(),
    );
    expect(inputOf(container).value).toBe('needle');
    await act(async () =>
      mounted.at(-1)!.root.render(
        <I18nProvider language="en">
          <TrajectoryPanel loadPage={async () => page(events())} />
        </I18nProvider>,
      ),
    );
    expect(inputOf(container).value).toBe('');
    expect(
      container.querySelectorAll('[data-testid="trajectory-row-tool"]'),
    ).toHaveLength(2);
  });
});

// 【補足】検索フィルターと時間範囲選択という独立した 2 つの絞り込みが重なり、交差が空になる場合の検証。
// 1. リクエストの詳細を開き、ツール名 'intersection-needle' で検索する（一致はツール、リクエストは文脈）。
// 2. 概観でリクエストの時間帯だけをドラッグ選択する（ツールは範囲外）→ 交差が空で「0 matches」、Next は無効。
//    詳細には「フィルターに一致しない」とだけ出し、「選択時間の外」とは言わない。
// 3. 'intersection' に変えるとリクエスト自体が一致して '1 of 1'。
// 4. 再び 'intersection-needle' にしてリクエストの span をクリックすると、リクエストは検索に一致しないので
//    検索文字列をクリアしてリクエストを表示・選択するが、時間範囲の選択は残す。
it('reveals a request when its independent filter and time contexts have an empty intersection', async () => {
  const container = await render(async () =>
    page([
      userText('Inspect', 'intersection-user'),
      timingFrame(
        {
          kind: 'request',
          durationMs: 1000,
          startedAt: 1760000000000,
          model: 'intersection-model',
          status: 'ok',
        },
        'intersection-request',
      ),
      toolCall(
        'intersection-call',
        'read_file',
        'intersection-needle',
        'intersection-tool',
      ),
      timingFrame(
        {
          kind: 'tool',
          durationMs: 1000,
          startedAt: 1760000002000,
          callId: 'intersection-call',
          toolName: 'read_file',
          toolStatus: 'success',
        },
        'intersection-timing',
      ),
    ]),
  );
  await act(async () =>
    container
      .querySelector<HTMLElement>('[data-testid="trajectory-row-request"]')!
      .click(),
  );
  await act(async () => selectedRow(container).click());
  const input = container.querySelector<HTMLInputElement>(
    'input[type="search"]',
  )!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, 'intersection-needle');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const plot = container.querySelector<HTMLElement>(
    '[data-testid="trajectory-plot"]',
  )!;
  const rect = vi
    .spyOn(plot, 'getBoundingClientRect')
    .mockReturnValue({ left: 0, right: 1000, width: 1000 } as DOMRect);
  await act(async () => {
    plot.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 100 }),
    );
    plot.dispatchEvent(
      new MouseEvent('pointermove', { bubbles: true, clientX: 400 }),
    );
    plot.dispatchEvent(
      new MouseEvent('pointerup', { bubbles: true, button: 0, clientX: 400 }),
    );
  });
  expect(
    container.querySelector('[data-testid="trajectory-filter-empty"]'),
  ).not.toBeNull();
  expect(
    container.querySelector('[data-trajectory-filters]')?.textContent,
  ).toContain('0 matches');
  expect(findButton(container, 'Next').disabled).toBe(true);
  const inspector = container.querySelector(
    '[data-testid="trajectory-detail"]',
  )!;
  expect(inspector.textContent).toContain('does not match the current filters');
  expect(inspector.textContent).not.toContain('outside the selected time');
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, 'intersection');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(
    container.querySelector('[data-trajectory-filters] [role="status"]')
      ?.textContent,
  ).toBe('1 of 1');
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, 'intersection-needle');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const span = container.querySelector<HTMLElement>(
    '[data-testid="trajectory-span"][data-row-key="req:intersection-request"]',
  )!;
  await act(async () => {
    span.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 100 }),
    );
    span.dispatchEvent(
      new MouseEvent('pointerup', { bubbles: true, button: 0, clientX: 100 }),
    );
  });
  expect(input.value).toBe('');
  expect(
    container.querySelector(
      '[data-testid="trajectory-row-request"][data-selected="true"]',
    ),
  ).not.toBeNull();
  expect(
    container.querySelector('[data-testid="trajectory-range-status"]'),
  ).not.toBeNull();
  rect.mockRestore();
});

// 【補足】検索に一致したツールの親リクエスト（文脈として表示）が、ターンの折りたたみによって隠れているだけの場合、
// 概観からそのリクエストの span をクリックしても検索文字列は維持したまま（フィルターは解除せず）
// ターンを展開してリクエストを選択することを確認する。隠れている原因が折りたたみだけならフィルターを消す必要はない。
it('retains filters when overview reveals a context request hidden only by a collapsed turn', async () => {
  const container = await render(async () =>
    page([
      userText('Inspect', 'context-user'),
      timingFrame(
        {
          kind: 'request',
          durationMs: 1000,
          startedAt: 1760000000000,
          model: 'context-model',
          status: 'ok',
        },
        'context-request',
      ),
      toolCall(
        'context-call',
        'Only child matches',
        'Only child matches',
        'context-tool',
      ),
    ]),
  );
  const input = container.querySelector<HTMLInputElement>(
    'input[type="search"]',
  )!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, 'Only child matches');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () =>
    container
      .querySelector<HTMLButtonElement>(
        '[data-testid="trajectory-turn"] button',
      )!
      .click(),
  );
  expect(
    container.querySelector('[data-testid="trajectory-row-request"]'),
  ).toBeNull();
  const span = container.querySelector<HTMLElement>(
    '[data-testid="trajectory-span"][data-row-key="req:context-request"]',
  )!;
  await act(async () => {
    span.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 0 }),
    );
    span.dispatchEvent(
      new MouseEvent('pointerup', { bubbles: true, button: 0, clientX: 0 }),
    );
  });
  expect(input.value).toBe('Only child matches');
  expect(
    container.querySelector(
      '[data-testid="trajectory-row-request"][data-selected="true"]',
    ),
  ).not.toBeNull();
});

// 【補足】最新ページに表示できる行が無く（空ページ、またはフィルターで全行が消えている）、古いページの読み込みが
// 失敗した場合でも、表が無い状態で再試行ボタンを押せる（aria-disabled=false）ことを確認する。
// 再試行は失敗したのと同じカーソル（'c1'）で読み直し（呼び出し順が undefined → c1 → c1）、成功すれば再試行ボタンが消える。
// フィルターありの場合は検索文字列が維持され、無しの場合は表が描かれる。
it.each([false, true])(
  'retries the failed cursor when the initial prefix has no visible rows (filtered=%s)',
  async (filtered) => {
    let olderFails = true;
    const loadPage = vi.fn(async ({ cursor }: { cursor?: string }) => {
      if (!cursor) {
        return page(filtered ? REAL_EVENTS : [], {
          hasMore: true,
          nextCursor: 'c1',
        });
      }
      if (olderFails) throw new Error('socket hang up');
      return page([userText('Recovered older row', 'recovered-row')]);
    });
    const container = await render(loadPage);
    const input = container.querySelector<HTMLInputElement>(
      'input[type="search"]',
    );
    if (filtered) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )!.set!.call(input, 'no-such-trajectory-text');
        input!.dispatchEvent(new Event('input', { bubbles: true }));
      });
    }
    expect(container.querySelector('[role="grid"]')).toBeNull();
    const retry = container.querySelector<HTMLButtonElement>(
      '[data-testid="trajectory-older-retry"]',
    )!;
    expect(retry).not.toBeNull();
    expect(retry.getAttribute('aria-disabled')).toBe('false');
    olderFails = false;
    await act(async () => retry.click());
    expect(loadPage.mock.calls.map(([request]) => request.cursor)).toEqual([
      undefined,
      'c1',
      'c1',
    ]);
    expect(
      container.querySelector('[data-testid="trajectory-older-retry"]'),
    ).toBeNull();
    if (filtered) expect(input!.value).toBe('no-such-trajectory-text');
    else expect(container.querySelector('[role="grid"]')).not.toBeNull();
  },
);
