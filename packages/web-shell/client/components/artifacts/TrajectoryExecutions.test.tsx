// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { act, useState, type ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import type { TrajectoryExecutionRow } from '../../trajectory/project-trajectory-executions';
import { TrajectoryExecutions } from './TrajectoryExecutions';

// 【補足】このファイルの役割: TrajectoryExecutions.tsx（軌跡パネル内の「実行中・最近の実行」ストリップ。
// TrajectoryPanel.tsx から描画される）の DOM テスト。主な検証対象:
//   - 経過時間表示用タイマーを 1 つだけ持ち、閉じた・タブ非表示・完了・アンマウント時に止めること
//   - キーボード / ポインターでの行選択、パネル高さによる自動の折りたたみ（compact）
//   - 追従（following）を一時停止中に行が挿入・並べ替え・削除されても、読んでいる行の位置（錨 anchor）を保つこと
//   - 「新着あり」通知の判定（再接続や履歴の差し替えは新着とみなさない）
//   - グリッドが消えたときのフォーカス復元
// 【補足】jsdom にはレイアウト計算が無いため、仮想スクロール（@tanstack/react-virtual）をモックし、
// 全行を 1 行 34px（実装の ROW_HEIGHT）で並べたことにする。vi.mock はファイル先頭へ巻き上げ（hoist）られ、
// import より前に適用される。
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({
        index,
        start: index * 34,
      })),
    getTotalSize: () => count * 34,
    scrollToIndex: vi.fn(),
    scrollToOffset: vi.fn(),
  }),
}));
// 【補足】IS_REACT_ACT_ENVIRONMENT を true にすると、React が act() の外での状態更新を警告するテスト環境として動く。
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
// 【補足】cleanup は各テストのアンマウント関数。resize は ResizeObserver のスタブが受け取ったコールバックで、
// テストから直接呼び出して「パネルの高さが変わった」状況を再現するために保持する。
const cleanup: Array<() => void> = [];
let resize: ResizeObserverCallback;
// 【補足】各テスト共通の環境準備:
//   - 偽タイマーと固定の現在時刻（10,000ms）で、経過時間表示とタイマー数（vi.getTimerCount）を決定的にする
//   - ResizeObserver を、コールバックを保存するだけのスタブ（vi.stubGlobal でグローバルを差し替え）にする
//   - document.hidden を false（タブ表示中）に固定する
//   - clientHeight を 136px（約 4 行分の表示領域）、scrollHeight を最初の子要素の style.height
//     （＝仮想スクロールの全体高さ）にして、jsdom に無いレイアウト値を与える
// `function (this: HTMLElement)` は this の型を明示する TypeScript の書き方（アロー関数では this が束縛されないため通常の関数を使う）。
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(10_000);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: ResizeObserverCallback) {
        resize = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(136);
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(
    function (this: HTMLElement) {
      return (
        Number.parseFloat(
          (this.firstElementChild as HTMLElement | null)?.style.height ?? '0',
        ) || 0
      );
    },
  );
});
// 【補足】アンマウント後、スパイ・グローバルのスタブ・偽タイマーをすべて元に戻す。
// `cleanup.splice(0)` は配列を空にしつつ取り出した要素を返すので、実行と後片付けを 1 行で行える。
afterEach(() => {
  cleanup.splice(0).forEach((fn) => fn());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
// 【補足】実行中（running）の LLM リクエスト実行行のフィクスチャ。key が実行 ID・名前・モデル名を兼ね、
// start は開始時刻（既定 9,000ms。現在時刻 10,000ms なので経過 1.0 秒になる）。
function running(key = 'a', start = 9_000): TrajectoryExecutionRow {
  return {
    key,
    name: key,
    status: 'running',
    startedAt: start,
    entry: {
      status: 'running',
      conflicted: false,
      event: {
        v: 1,
        kind: 'request',
        phase: 'started',
        executionId: key,
        sessionId: 'session',
        promptId: 'p',
        model: key,
        startedAt: start,
      },
    },
  };
}
// 【補足】Pick<T, K> は T から指定したプロパティだけを取り出した型。ここではライブ配信の状態（liveStatus）と
// 履歴スナップショット（historySnapshot）だけをテストから切り替えられるようにする。
type FeedOptions = Pick<
  ComponentProps<typeof TrajectoryExecutions>,
  'liveStatus' | 'historySnapshot'
>;
// 【補足】追従状態（following）と「新着あり」表示を持つテスト用の親コンポーネント。実際のアプリでは
// TrajectoryPanel / サマリーバーが持つ状態とボタン（一時停止・最新へ戻る）を、最小限で模している。
// 表示テキスト（Following / Waiting for live updates / Paused / Execution list updated）で状態を検査する。
function FollowHarness({
  rows,
  onSelect,
  options,
  onPause,
  onReturn,
  onFocusLost,
}: {
  rows: TrajectoryExecutionRow[];
  onSelect: (key: string) => void;
  options: FeedOptions;
  onPause: () => void;
  onReturn: () => void;
  onFocusLost: () => void;
}) {
  const [following, setFollowing] = useState(true);
  const [updated, setUpdated] = useState(false);
  // The follow controls live in the panel's summary bar; this stands in for
  // them, after the section so the section's toggle stays the first button.
  // 追従の操作ボタンは本来パネルのサマリーバーにある。これはその代役で、セクションの開閉ボタンが
  // 最初のボタンのままになるよう、セクションの後ろに置く。
  return (
    <>
      <TrajectoryExecutions
        rows={rows}
        onSelect={onSelect}
        {...options}
        following={following}
        onPause={() => {
          setFollowing(false);
          onPause();
        }}
        onUpdatedChange={setUpdated}
        onFocusLost={onFocusLost}
      />
      <span>
        {following
          ? options.liveStatus === 'live'
            ? 'Following'
            : 'Waiting for live updates'
          : 'Paused'}
        {updated && !following ? ' · Execution list updated' : ''}
      </span>
      <button
        type="button"
        data-testid="trajectory-follow-pause"
        onClick={() => {
          if (!following) return;
          setFollowing(false);
          onPause();
        }}
      >
        Pause
      </button>
      <button
        type="button"
        data-testid="trajectory-follow-return"
        onClick={() => {
          setFollowing(true);
          onReturn();
        }}
      >
        Return to latest
      </button>
    </>
  );
}
// 【補足】FollowHarness を描画し、各コールバックのモックと、行やオプションを差し替えて再描画する update、
// 二重実行しない unmount を返す。shadow=true なら Shadow DOM の中に描画して、Shadow DOM 内でのフォーカス処理も検証する。
async function mount(rows: TrajectoryExecutionRow[], shadow = false) {
  const container = document.createElement('div');
  const host = shadow ? document.createElement('div') : container;
  document.body.append(host);
  if (shadow) host.attachShadow({ mode: 'open' }).append(container);
  const root = createRoot(container);
  const onSelect = vi.fn();
  const onPause = vi.fn();
  const onReturn = vi.fn();
  const onFocusLost = vi.fn();
  let options: FeedOptions = { liveStatus: 'live', historySnapshot: undefined };
  let alive = true;
  const unmount = () => {
    if (alive) {
      act(() => root.unmount());
      alive = false;
      host.remove();
    }
  };
  cleanup.push(unmount);
  const update = async (
    next: TrajectoryExecutionRow[],
    extra: Partial<FeedOptions> = {},
  ) => {
    options = { ...options, ...extra };
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <FollowHarness
            rows={next}
            onSelect={onSelect}
            options={options}
            onPause={onPause}
            onReturn={onReturn}
            onFocusLost={onFocusLost}
          />
        </I18nProvider>,
      ),
    );
  };
  await update(rows);
  return {
    container,
    onSelect,
    onPause,
    onReturn,
    onFocusLost,
    update,
    unmount,
  };
}
// 【補足】経過時間の更新タイマーが常に 1 つだけで、不要なときは止まることの検証:
//   1. 実行中の行があればタイマー 1 つ、1 秒進めると「約 2.0 秒経過」に更新される
//   2. セクションを閉じると 0、開くと 1
//   3. タブが非表示（visibilitychange + document.hidden=true）になると 0、表示に戻ると 1 で、時刻も最新（11.0 秒）になる
//   4. 行が実行中でなくなる（status: 'unknown'）と 0、アンマウントでも 0
// 無駄なタイマーが動き続けると、再描画やバッテリー消費の原因になるため。
it('owns one timer and stops it when collapsed, hidden, completed or unmounted', async () => {
  const { container, update, unmount } = await mount([running()]);
  expect(vi.getTimerCount()).toBe(1);
  expect(container.textContent).toContain('About 1.0s elapsed');
  await act(async () => vi.advanceTimersByTime(1000));
  expect(container.textContent).toContain('About 2.0s elapsed');
  act(() => container.querySelector('button')!.click());
  expect(vi.getTimerCount()).toBe(0);
  act(() => container.querySelector('button')!.click());
  expect(vi.getTimerCount()).toBe(1);
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  act(() => document.dispatchEvent(new Event('visibilitychange')));
  expect(vi.getTimerCount()).toBe(0);
  vi.setSystemTime(20_000);
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  act(() => document.dispatchEvent(new Event('visibilitychange')));
  expect(vi.getTimerCount()).toBe(1);
  expect(container.textContent).toContain('About 11.0s elapsed');
  await update([{ ...running(), status: 'unknown' }]);
  expect(vi.getTimerCount()).toBe(0);
  await update([running()]);
  unmount();
  expect(vi.getTimerCount()).toBe(0);
});
// 【補足】開始時刻が現在より未来（時計のずれ）の場合は負の経過時間を出さず「経過時間不明」と表示し、
// 終了した実行は推定値（About ...）ではなく記録された所要時間（123ms）を表示してタイマーも止めることの検証。
it('shows future starts as uncertain and terminal recorded duration without estimates', async () => {
  const { container, update } = await mount([running('future', 20_000)]);
  expect(container.textContent).toContain('Elapsed unavailable');
  expect(container.textContent).not.toContain('About -');
  await update([
    { ...running(), status: 'success', endedAt: 20_000, durationMs: 123 },
  ]);
  expect(container.textContent).toContain('123ms');
  expect(container.textContent).not.toContain('About');
  expect(vi.getTimerCount()).toBe(0);
});
// 【補足】実行されなかった（not_started: 例えばキャンセルされた）ツールは「未実行」と表示し、
// 長さ 0 のバー（0ms）ではなくマーカー（data-marker="true"）として描くことの検証。
it('keeps not-started execution as a marker without zero-duration bar', async () => {
  const row: TrajectoryExecutionRow = {
    key: 'skip',
    name: 'shell',
    status: 'not_started',
    endedAt: 10_000,
    entry: {
      status: 'not_started',
      conflicted: false,
      event: {
        v: 1,
        kind: 'tool',
        phase: 'ended',
        executionId: 'skip',
        sessionId: 'session',
        callId: 'call',
        toolName: 'shell',
        executionStatus: 'not_started',
        outcome: 'cancelled',
        endedAt: 10_000,
      },
    },
  };
  const { container } = await mount([row]);
  expect(container.textContent).toContain('Not executed');
  expect(container.textContent).not.toContain('0ms');
  expect(container.querySelector('[data-marker="true"]')).not.toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});
// 【補足】グリッド（role="grid"）のキーボード操作とクリックで、行番号ではなく安定した実行キーで選択されることの検証。
// ArrowDown で強調行が移動し aria-activedescendant（支援技術向けに強調中の要素 ID を示す属性）が追従、
// Enter / スペースで選択、End / Home で末尾・先頭へ移動、行のクリックでも選択される。
it('selects stable execution keys with keyboard and pointer', async () => {
  const { container, onSelect } = await mount([
    running('a'),
    running('b'),
    running('c'),
  ]);
  const grid = container.querySelector('[role="grid"]')!;
  const key = (value: string) =>
    act(() => {
      grid.dispatchEvent(
        new KeyboardEvent('keydown', { key: value, bubbles: true }),
      );
    });
  key('ArrowDown');
  expect(
    container
      .querySelector('[data-active="true"]')
      ?.getAttribute('data-execution-key'),
  ).toBe('b');
  expect(grid.getAttribute('aria-activedescendant')).toBe(
    container.querySelector('[data-active="true"]')?.id,
  );
  key('Enter');
  expect(onSelect).toHaveBeenLastCalledWith('b');
  key('End');
  key(' ');
  expect(onSelect).toHaveBeenLastCalledWith('c');
  key('Home');
  key('Enter');
  expect(onSelect).toHaveBeenLastCalledWith('a');
  act(() =>
    (container.querySelectorAll('[role="row"]')[1] as HTMLElement).click(),
  );
  expect(onSelect).toHaveBeenLastCalledWith('b');
});

// 【補足】手動で閉じた後にパネルが低く（400px < 480px）なって自動折りたたみ（compact）にもなった状態でも、
// 開閉ボタン 1 回のクリックで開けることの検証（2 回押さないと開かない、という操作の引っかかりを防ぐ）。
it('opens in one click after manual collapse and a compact viewport resize', async () => {
  const { container } = await mount([running()]);
  const toggle = container.querySelector('button')!;
  act(() => toggle.click());
  act(() =>
    resize(
      [{ contentRect: { height: 400 } } as ResizeObserverEntry],
      {} as ResizeObserver,
    ),
  );
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  act(() => toggle.click());
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  expect(vi.getTimerCount()).toBe(1);
});

// 【補足】行が 0 件の間はストリップ自体を描画しないので ResizeObserver も作られず、最初の実行が届いてから
// パネルの高さの監視を始めることの検証（監視開始後の低い高さで折りたたまれる）。
it('watches the panel height once the first execution arrives', async () => {
  resize = undefined as unknown as ResizeObserverCallback;
  const { container, update } = await mount([]);
  expect(resize).toBeUndefined();
  await update([running()]);
  act(() =>
    resize(
      [{ contentRect: { height: 400 } } as ResizeObserverEntry],
      {} as ResizeObserver,
    ),
  );
  expect(container.querySelector('button')!.getAttribute('aria-expanded')).toBe(
    'false',
  );
});

// 【補足】追従を一時停止して途中の行を読んでいる人の表示位置（錨）を保つことの検証（1 行 34px、行内のずれ 7px）:
//   1. 行 5 の位置までスクロールすると一時停止（Paused）になる
//   2. 先頭に新しい行が挿入されると、行 5 が見え続けるよう scrollTop を 1 行分ずらす。この位置補正による scroll イベントで
//      再度 onPause は呼ばれず、「新着あり」が表示される
//   3. 並べ替え（行 20 を先頭へ）、閉じている間の挿入と再オープン、錨の行 5 の削除（次の旧隣接行 6 が同じ位置に来る）でも位置を保つ
//   4. 「最新へ戻る」で先頭（scrollTop 0）に戻り、フォーカスはボタンに残り、「新着あり」は消える
it('anchors a paused reader across insertion, reordering, collapse and eviction', async () => {
  const rows = Array.from({ length: 40 }, (_, index) => running(String(index)));
  const { container, update, onPause } = await mount(rows);
  const grid = () => container.querySelector<HTMLElement>('[role="grid"]')!;
  act(() => {
    grid().scrollTop = 5 * 34 + 7;
    grid().dispatchEvent(new Event('scroll'));
  });
  expect(container.textContent).toContain('Paused');
  onPause.mockClear();
  await update([running('new'), ...rows]);
  expect(grid().scrollTop).toBe(6 * 34 + 7);
  act(() => grid().dispatchEvent(new Event('scroll')));
  expect(onPause).not.toHaveBeenCalled();
  expect(container.textContent).toContain('Execution list updated');
  const reordered = [rows[20]!, ...rows.filter((row) => row !== rows[20])];
  await update(reordered);
  expect(grid().scrollTop).toBe(6 * 34 + 7);
  act(() => container.querySelector<HTMLButtonElement>('button')!.click());
  await update([running('another'), ...reordered]);
  act(() => container.querySelector<HTMLButtonElement>('button')!.click());
  expect(grid().scrollTop).toBe(7 * 34 + 7);
  await update(reordered.filter((row) => row.key !== '5'));
  // The next old neighbor (6) takes the first visible position.
  // 次の旧隣接行（6）が、画面先頭の位置を引き継ぐ。
  expect(grid().scrollTop).toBe(6 * 34 + 7);
  const button = container.querySelector<HTMLButtonElement>(
    '[data-testid="trajectory-follow-return"]',
  )!;
  act(() => {
    button.focus();
    button.click();
  });
  expect(grid().scrollTop).toBe(0);
  expect(document.activeElement).toBe(button);
  expect(container.textContent).not.toContain('Execution list updated');
});

// 【補足】ライブ配信が無い（liveStatus: 'unavailable'）状態で「最新へ戻る」を押した場合も、
// 「ライブ更新を待機中」と表示して一度だけ先頭へスクロールし、フォーカスをボタンに残すことの検証。
// 閉じた状態（collapsed=true）で押して後から開いた場合も同様。その後の追いつき中（catching-up）の再送行の挿入では
// 先頭へ再度飛ばず、表示中の行の位置を保つ（scrollTop 34）。
it.each([false, true])(
  'returns to the top once without live delivery (collapsed=%s)',
  async (collapsed) => {
    const rows = Array.from({ length: 40 }, (_, index) =>
      running(String(index)),
    );
    const { container, update } = await mount(rows);
    const grid = () => container.querySelector<HTMLElement>('[role="grid"]')!;
    act(() => {
      grid().scrollTop = 600;
      grid().dispatchEvent(new Event('scroll'));
    });
    await update(rows, { liveStatus: 'unavailable' });
    const toggle = container.querySelector<HTMLButtonElement>('button')!;
    if (collapsed) act(() => toggle.click());
    const button = container.querySelector<HTMLButtonElement>(
      '[data-testid="trajectory-follow-return"]',
    )!;
    act(() => {
      button.focus();
      button.click();
    });
    expect(container.textContent).toContain('Waiting for live updates');
    if (collapsed) act(() => toggle.click());
    expect(grid().scrollTop).toBe(0);
    expect(document.activeElement).toBe(button);
    await update([running('replayed'), ...rows], { liveStatus: 'catching-up' });
    expect(grid().scrollTop).toBe(34);
  },
);

// 【補足】「新着あり」の判定でライブ配信以外の変化を新着とみなさないことの検証:
//   - 一時停止中にライブで新しい行 b が来る → 新着あり
//   - 再接続による追いつき（catching-up）とその後に再送された行 → 新着扱いしない（表示もリセット）
//   - 履歴スナップショット（historySnapshot）の差し替え → 新着扱いしない
//   - 同じスナップショットのままライブで新しい行が来る → 再び新着あり
it('does not treat reconnect or history replacement as new live executions', async () => {
  const { container, update } = await mount([running('a')]);
  act(() =>
    container
      .querySelector<HTMLButtonElement>(
        '[data-testid="trajectory-follow-pause"]',
      )!
      .click(),
  );
  await update([running('b'), running('a')]);
  expect(container.textContent).toContain('Execution list updated');
  await update([running('b'), running('a')], { liveStatus: 'catching-up' });
  await update([running('replay'), running('b'), running('a')], {
    liveStatus: 'live',
  });
  expect(container.textContent).not.toContain('Execution list updated');
  await update([running('history'), running('replay')], {
    historySnapshot: {},
  });
  expect(container.textContent).not.toContain('Execution list updated');
  await update([running('live'), running('history'), running('replay')]);
  expect(container.textContent).toContain('Execution list updated');
});

// 【補足】行が 0 件の間はセクションを描画せず、一時停止中に最初の実行が来たらそれを新着として数えることの検証。
it('renders nothing while empty and counts the first execution as new', async () => {
  const { container, update } = await mount([]);
  expect(
    container.querySelector('[data-testid="trajectory-executions"]'),
  ).toBeNull();
  act(() =>
    container
      .querySelector<HTMLButtonElement>(
        '[data-testid="trajectory-follow-pause"]',
      )!
      .click(),
  );
  await update([running('first')]);
  expect(
    container.querySelector('[data-testid="trajectory-executions"]'),
  ).not.toBeNull();
  expect(container.textContent).toContain('Execution list updated');
});

// 【補足】一時停止中に CSS で非表示にされてスクロール位置が 0 にリセットされても（clientHeight=0 の状態の scroll イベント）、
// 錨を上書きせず、再表示時のリサイズで元の位置（347px）に戻し、次フレーム（20ms 後）の再復元後も保つことの検証。
it('restores the paused anchor after CSS hiding resets the DOM offset', async () => {
  const { container } = await mount(
    Array.from({ length: 40 }, (_, index) => running(String(index))),
  );
  const grid = container.querySelector<HTMLElement>('[role="grid"]')!;
  act(() => {
    grid.scrollTop = 347;
    grid.dispatchEvent(new Event('scroll'));
  });
  const height = vi.spyOn(grid, 'clientHeight', 'get').mockReturnValue(0);
  act(() => {
    grid.scrollTop = 0;
    grid.dispatchEvent(new Event('scroll'));
  });
  height.mockReturnValue(136);
  act(() =>
    resize(
      [{ contentRect: { height: 700 } } as ResizeObserverEntry],
      {} as ResizeObserver,
    ),
  );
  expect(grid.scrollTop).toBe(347);
  act(() => vi.advanceTimersByTime(20));
  expect(grid.scrollTop).toBe(347);
});

// 【補足】キーボードで行を移動し始めた時点で追従を一時停止し（最新への自動スクロールで読んでいる行が動かないように）、
// その後に行が並べ替えられても強調中の行をキー（b）で保ち、Enter でその行が選択されることの検証。
it('pauses before keyboard reading and keeps the active key when rows reorder', async () => {
  const { container, update, onPause, onSelect } = await mount([
    running('a'),
    running('b'),
  ]);
  const grid = container.querySelector<HTMLElement>('[role="grid"]')!;
  act(() =>
    grid.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
    ),
  );
  expect(onPause).toHaveBeenCalled();
  await update([running('new'), running('b'), running('a')]);
  act(() =>
    grid.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    ),
  );
  expect(onSelect).toHaveBeenLastCalledWith('b');
  expect(container.textContent).toContain('Paused');
});

// 【補足】グリッドが消えたときのフォーカス復元の検証。通常 DOM と Shadow DOM の両方で、消え方 2 通り × フォーカスの位置 2 通りを試す:
//   - compact（パネルが低くなって折りたたみ）: グリッド内にフォーカスがあれば開閉ボタンへ移す
//   - empty（行が 0 件になりストリップ自体が消える）: 移し先が無いので onFocusLost で親に任せる
//   - フォーカスが外（outside=true）にあれば何もしない（他の要素のフォーカスを奪わない）
// テンプレートリテラル `...${removal}...` でテスト名に消え方を埋め込み、it.each の %s にフォーカス位置を埋め込んでいる。
describe.each([false, true])('focus recovery (shadow=%s)', (shadow) => {
  for (const removal of ['compact', 'empty'] as const) {
    it.each([false, true])(
      `restores focus on ${removal} only when the removed grid owns it (outside=%s)`,
      async (outside) => {
        const { container, update, onFocusLost } = await mount(
          [running()],
          shadow,
        );
        const grid = container.querySelector<HTMLElement>('[role="grid"]')!;
        const toggle = container.querySelector<HTMLButtonElement>('button')!;
        const other = document.createElement('button');
        container.append(other);
        (outside ? other : grid).focus();
        if (removal === 'compact') {
          await act(async () =>
            resize(
              [{ contentRect: { height: 400 } } as ResizeObserverEntry],
              {} as ResizeObserver,
            ),
          );
        } else {
          await update([]);
        }
        expect(container.querySelector('[role="grid"]')).toBeNull();
        // An empty strip renders nothing, so its owner is asked to take focus.
        // 空のストリップは何も描画しないので、持ち主（親）にフォーカスを引き受けるよう依頼する。
        const lost = removal === 'empty' && !outside;
        if (!lost) {
          expect(
            (container.getRootNode() as Document | ShadowRoot).activeElement,
          ).toBe(outside ? other : toggle);
        }
        expect(onFocusLost).toHaveBeenCalledTimes(lost ? 1 : 0);
      },
    );
  }
});
