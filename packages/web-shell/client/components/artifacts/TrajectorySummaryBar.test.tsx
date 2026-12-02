// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: TrajectorySummaryBar.tsx（軌跡パネル上部の集計バー）の単体テスト。
// 集計値（経過時間・アクティブ時間・リクエスト/ツール数）の表示と言語ごとの並び順、
// 失敗フィルターチップ、追従状態ピル（live / paused など）、警告ポップオーバーのボタン、
// About ポップオーバーへの注意書きの格納、失敗時の role="alert" 読み上げを検証する。
// 実際の呼び出し元は TrajectoryPanel.tsx（このテストでは props を直接与えて単独描画する）。

import { act, type ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { TrajectorySummaryBar } from './TrajectorySummaryBar';
import type { TrajectorySummary } from '../../trajectory/summarizeTrajectory';

// 【補足】mounts には各描画の後始末関数（unmount + DOM 除去）を積む。splice(0) は配列を空にしつつ
// 取り出した要素を返すので、「全部実行してリセット」を 1 式で書ける。テスト途中で言語を変えて
// 描き直すときにも同じ書き方で既存の描画を片付けている。
const mounts: Array<() => void> = [];
afterEach(() => {
  mounts.splice(0).forEach((unmount) => unmount());
});

// 【補足】テスト用の集計値。elapsedMs 1,418,000 ms = 23m 38s、activeMs 363,000 ms = 6m 3s、
// 失敗はリクエスト 1 + ツール 1 = 2 件。数値リテラルの `_` は桁区切り（Java の 1_000 と同じ）。
const SUMMARY: TrajectorySummary = {
  turnCount: 4,
  requestCount: 18,
  toolCount: 19,
  requestFailures: 1,
  toolFailures: 1,
  mainRequestMs: 88_000,
  elapsedMs: 1_418_000,
  activeMs: 363_000,
  plottedCount: 37,
  missingStartCount: 0,
  missingTimingCount: 0,
  tokens: { input: 412_000, output: 6_800 },
};

type Props = ComponentProps<typeof TrajectorySummaryBar>;

// 【補足】既定 props（コールバックはすべて vi.fn() のモック関数）に overrides を上書きして描画する。
// Partial<Props> は Props の全プロパティを省略可能にした型。I18nProvider で包むことで
// 指定言語（en / zh-CN）の翻訳文言が使われる。戻り値の props から各モックの呼び出し回数を検証できる。
async function mount(
  overrides: Partial<Props> = {},
  language: 'en' | 'zh-CN' = 'en',
) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounts.push(() => {
    act(() => root.unmount());
    container.remove();
  });
  const props: Props = {
    summary: SUMMARY,
    pill: 'live',
    onPill: vi.fn(),
    warnings: [],
    onRetry: vi.fn(),
    onRefresh: vi.fn(),
    onReturnToLatest: vi.fn(),
    canRefresh: true,
    history: false,
    failuresOn: false,
    onToggleFailures: vi.fn(),
    about: {
      pages: 1,
      searchExcluded: 0,
      executionsOmitted: 0,
      executionsOutside: 0,
    },
    ...overrides,
  };
  await act(async () =>
    root.render(
      <I18nProvider language={language}>
        <TrajectorySummaryBar {...props} />
      </I18nProvider>,
    ),
  );
  return { container, props };
}

// 【補足】data-testid で要素を探すヘルパー。Popover の中身は body 直下のポータルに描かれることがあるため、
// container ではなく document 全体から探す。
function byTestId(id: string) {
  return document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
}

// 【補足】英語では「値→ラベル」（'23m 38selapsed'）、中国語では「ラベル→値」（'总历时23m 38s'）の
// 順で並ぶこと、経過時間・アクティブ時間が先頭に来ること、リクエスト数とツール数の合計表示を確認する。
// textContent は要素間の空白を含まないため、値とラベルが連結された文字列になる。
it('leads with elapsed and active time, label first in Chinese', async () => {
  const { container } = await mount();
  expect(byTestId('trajectory-metrics')?.textContent).toContain(
    '23m 38selapsed',
  );
  expect(container.textContent).toContain('6m 3sactive');
  expect(byTestId('trajectory-totals')?.textContent).toBe(
    '18 requests19 tools',
  );
  mounts.splice(0).forEach((unmount) => unmount());
  await mount({}, 'zh-CN');
  expect(byTestId('trajectory-metrics')?.textContent).toContain(
    '总历时23m 38s',
  );
});

// 【補足】失敗件数（2）が「失敗だけ表示」フィルターのトグルボタンとして出ること、
// aria-pressed でオン状態が支援技術に伝わること、クリックで onToggleFailures が呼ばれることを確認する。
it('shows failures as a toggle for the failed filter', async () => {
  const { props } = await mount({ failuresOn: true });
  const chip = byTestId('trajectory-failures')!;
  expect(chip.textContent).toBe('2 failed');
  expect(chip.getAttribute('aria-pressed')).toBe('true');
  await act(async () => chip.click());
  expect(props.onToggleFailures).toHaveBeenCalledTimes(1);
});

// 【補足】失敗 0 件かつフィルターがオフなら、失敗チップ自体を出さない（無意味なボタンを置かない）ことを確認する。
it('hides the failure chip when nothing failed', async () => {
  await mount({
    summary: { ...SUMMARY, requestFailures: 0, toolFailures: 0 },
  });
  expect(byTestId('trajectory-failures')).toBeNull();
});

// 【補足】失敗 0 件でもフィルターがオンなら「0 failed」のチップを残すことを確認する。
// 消してしまうとフィルターを解除する手段が無くなり、ユーザーが空の一覧から抜け出せなくなるため。
it('keeps the failure chip while its filter is on, so it can be turned off', async () => {
  const { props } = await mount({
    summary: { ...SUMMARY, requestFailures: 0, toolFailures: 0 },
    failuresOn: true,
  });
  const chip = byTestId('trajectory-failures')!;
  expect(chip.textContent).toBe('0 failed');
  expect(chip.getAttribute('aria-pressed')).toBe('true');
  await act(async () => chip.click());
  expect(props.onToggleFailures).toHaveBeenCalledTimes(1);
});

// 【補足】it.each によるパラメータ化テスト（JUnit の @ParameterizedTest に相当）。
// 追従状態ピルの各状態について、表示文言と title（クリック時の操作の説明）を確認する。
// 追従中系（live / connecting / reconnecting / returning）は「追従を一時停止」、
// 停止中・過去表示（paused / history）は「最新へ戻る」になる。どの状態でもクリックで onPill が呼ばれる。
// `as const` は配列をタプル（各要素がリテラル型）として扱わせ、pill を TrajectoryPillState 型に合わせるため。
it.each([
  ['live', 'Live', 'Pause following'],
  ['connecting', 'Connecting…', 'Pause following'],
  ['reconnecting', 'Reconnecting…', 'Pause following'],
  ['returning', 'Updating…', 'Pause following'],
  ['paused', 'Paused', 'Return to latest'],
  ['history', 'Earlier window', 'Return to latest'],
] as const)('pill %s reads %s', async (pill, text, action) => {
  const { props } = await mount({ pill });
  const button = byTestId('trajectory-follow-status')!;
  expect(button.textContent).toBe(text);
  expect(button.title).toBe(action);
  await act(async () => button.click());
  expect(props.onPill).toHaveBeenCalledTimes(1);
});

// 【補足】pill='none'（報告すべきライブ状態が無い）ときはピルを描かないことを確認する。
it('renders no pill without live state to report', async () => {
  await mount({ pill: 'none' });
  expect(byTestId('trajectory-follow-status')).toBeNull();
});

// 【補足】警告ボタンは警告があるときだけ出ること、複数あれば件数（2）を表示すること、
// クリックでポップオーバーが開き、再試行可能な失敗（partial）には「Try again」ボタンが付き
// onRetry を呼ぶことを確認する。
it('lists warnings with their actions only while there are any', async () => {
  await mount();
  expect(byTestId('trajectory-warnings')).toBeNull();
  mounts.splice(0).forEach((unmount) => unmount());
  const { props } = await mount({
    warnings: [
      { kind: 'refresh-failed', failure: { kind: 'partial' } },
      { kind: 'history-gap' },
    ],
  });
  const trigger = byTestId('trajectory-warnings')!;
  expect(trigger.textContent).toBe('2');
  await act(async () => trigger.click());
  expect(document.body.textContent).toContain(
    'Refresh failed; showing the last successful read',
  );
  const retry = [...document.querySelectorAll('button')].find(
    (button) => button.textContent === 'Try again',
  )!;
  await act(async () => retry.click());
  expect(props.onRetry).toHaveBeenCalledTimes(1);
});

// 【補足】集計範囲に関する注意書き（何ページ分か、検索対象外の件数など）は常時表示せず、
// About ボタンを押したときだけポップオーバーに出ることを確認する（集計バーを簡潔に保つ設計）。
it('keeps scope caveats behind About', async () => {
  const { container } = await mount({
    about: {
      pages: 2,
      searchExcluded: 3,
      executionsOmitted: 0,
      executionsOutside: 0,
    },
  });
  expect(container.textContent).not.toContain('Totals cover');
  await act(async () => byTestId('trajectory-about')!.click());
  expect(document.body.textContent).toContain(
    'Totals cover the loaded records: 2 pages, 4 turns.',
  );
  expect(document.body.textContent).toContain('excluded from search');
});

// 【補足】読み込み失敗（navigation-failed）があると、画面上のレコードは前のまま残るため
// 見た目では気付きにくい。そこで role="alert" の要素に失敗文言を入れてスクリーンリーダーに
// 読み上げさせていることを確認する。
it('announces failed reads while the records stay on screen', async () => {
  await mount({
    warnings: [
      { kind: 'navigation-failed', failure: { kind: 'expired' } },
      { kind: 'history-gap' },
    ],
  });
  const alert = byTestId('trajectory-failure-alert')!;
  expect(alert.getAttribute('role')).toBe('alert');
  expect(alert.textContent).not.toBe('');
});

// 【補足】過去のウィンドウを表示中（history=true）の挙動を確認する。
// 1. 再読み込みボタンは disabled（過去のウィンドウには再読み込みする対象が無い）。
// 2. 警告内のボタンは、期限切れ（expired、再試行不可）の失敗も履歴の欠落（history-gap）も
//    どちらも「Back to latest」になり、押すと onReturnToLatest が呼ばれる。
// 3. onRefresh は呼ばれない（過去表示中に再読み込みすると表示が勝手に最新へ移るのを避ける）。
it('offers the way back to latest from an earlier window', async () => {
  const { container, props } = await mount({
    history: true,
    warnings: [
      { kind: 'navigation-failed', failure: { kind: 'expired' } },
      { kind: 'history-gap' },
    ],
  });
  const refresh = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Refresh"]',
  )!;
  expect(refresh.disabled).toBe(true);
  await act(async () => byTestId('trajectory-warnings')!.click());
  const actions = [
    ...document.querySelectorAll<HTMLButtonElement>('ul button'),
  ];
  expect(actions.map((button) => button.textContent)).toEqual([
    'Back to latest',
    'Back to latest',
  ]);
  expect(actions.every((button) => !button.disabled)).toBe(true);
  await act(async () => actions.forEach((button) => button.click()));
  expect(props.onReturnToLatest).toHaveBeenCalledTimes(2);
  expect(props.onRefresh).not.toHaveBeenCalled();
});
