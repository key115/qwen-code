// @vitest-environment jsdom

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionPrInfo } from '@qwen-code/sdk/daemon';
import type { DaemonAutofixPrWatch } from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../i18n';
import { indexAutofixPrWatches } from '../utils/autofixPrWatches';
import {
  AutofixPrContext,
  type AutofixPrContextValue,
} from './autofixPr/AutofixPrContext';
import { SessionPrBadge, openableSessionPrs } from './SessionPrBadge';
import badgeStyles from './SessionPrBadge.module.css';
import styles from './SessionPrStateIcon.module.css';

// 【補足】このファイルの役割: SessionPrBadge.tsx（セッションに紐付いた GitHub PR を `#123 +2` 形式の
// リンクバッジで表示するコンポーネント）と openableSessionPrs()（開ける PR だけを抽出する関数）の単体テスト。
// 検証の観点は次のとおり:
//   1. 最新 PR の状態（open / merged / closed）に応じたアイコンと aria-label
//   2. javascript: のような危険な URL の PR をリンクにしない（セキュリティ上の多層防御）
//   3. 「最新」は PR 番号ではなく紐付け順（配列の末尾）で決まること
//   4. Autofix PR 監視（AutofixPrContext）の状態ドット（watching / fixing / needsHuman）の表示
// jsdom（ブラウザ DOM の擬似実装）上で React を実際に描画し、出来上がった DOM を検査する。

// 【補足】React 18 以降、テスト中に act() を使うことを React に知らせるグローバルフラグ。
// これが無いと act() 外の状態更新について警告が出る。
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// 【補足】テスト用の描画ヘルパー。I18nProvider（英語固定）で包んで SessionPrBadge を描画し、
// コンテナ要素を返す。autofixCtx を渡したときだけ AutofixPrContext.Provider で包み、
// Autofix 監視機能がある環境を再現する（渡さなければ監視情報なしの環境）。
function renderBadge(
  prs: DaemonSessionPrInfo[],
  compact = false,
  autofixCtx?: AutofixPrContextValue,
): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <I18nProvider language="en">
        {autofixCtx ? (
          <AutofixPrContext.Provider value={autofixCtx}>
            <SessionPrBadge prs={prs} compact={compact} />
          </AutofixPrContext.Provider>
        ) : (
          <SessionPrBadge prs={prs} compact={compact} />
        )}
      </I18nProvider>,
    );
  });
  return container;
}

// 【補足】Autofix PR 監視 1 件分（DaemonAutofixPrWatch）のテストデータを作るファクトリー。
// 既定値は「o/r リポジトリの PR #9500 を監視中（watching）」の状態で、over で一部だけ上書きする。
// Partial<T> は T の全プロパティを省略可能にした型（Java のビルダーで一部だけ設定するイメージ）。
const makeWatch = (
  over: Partial<DaemonAutofixPrWatch> = {},
): DaemonAutofixPrWatch => ({
  pr: 9500,
  repo: 'o/r',
  host: 'github.com',
  url: 'https://github.com/o/r/pull/9500',
  headRefName: 'feat',
  headSha: 'a'.repeat(40),
  pushes: 0,
  maxPushes: 10,
  session: 's1',
  preparedAt: null,
  lastCheck: null,
  checkedRecently: true,
  lastRound: null,
  stopped: null,
  watch: { every: 2, reply: true, instructions: '', task: 'feedc0ffee12' },
  ended: null,
  needsHuman: [],
  worktreeExists: true,
  fix: null,
  ...over,
});

// 【補足】AutofixPrContext に流し込む値を組み立てる。キー '' のワークスペースに監視一覧を置き、
// indexAutofixPrWatches（utils/autofixPrWatches.ts）で PR → 監視情報の索引を作る。
// reload などの操作系は vi.fn()（呼び出しを記録するモック関数）で置き換え、実際の通信はしない。
function makeAutofixCtx(
  watches: DaemonAutofixPrWatch[],
): AutofixPrContextValue {
  const lists = new Map([['', { available: true, watches }]]);
  return {
    watchIndex: indexAutofixPrWatches(lists),
    lists,
    error: null,
    loaded: true,
    reload: vi.fn().mockResolvedValue(undefined),
    canStartInWorkspace: () => true,
    startInNewSession: vi.fn().mockResolvedValue(undefined),
    openWatch: vi.fn().mockResolvedValue(undefined),
  };
}

// 【補足】PR 紐付け情報を作るヘルパー。state を省略すると state プロパティ自体を持たない
// （状態不明の古い紐付け）オブジェクトになる。`...(cond ? { state } : {})` は条件付きスプレッド。
const pr = (
  number: number,
  state?: DaemonSessionPrInfo['state'],
): DaemonSessionPrInfo => ({
  number,
  url: `https://github.com/o/r/pull/${number}`,
  ...(state ? { state } : {}),
});

// 【補足】各テスト後に body を空にして、前のテストで描画した DOM が次のテストの検索に混ざらないようにする。
afterEach(() => {
  document.body.replaceChildren();
});

// 【補足】SessionPrBadge コンポーネントの描画内容（アイコン・リンク・aria-label・監視ドット）を検証する。
describe('SessionPrBadge', () => {
  // 【補足】最新 PR の状態ごとに GitHub 風アイコン（lucide のクラス名で判定）と状態色クラスが付くことを確認する。
  // merged → git-merge、closed → git-pull-request-closed、open と状態なし → git-pull-request。
  it('shows the GitHub-style state icon of the latest bound PR', () => {
    const iconOf = (state?: DaemonSessionPrInfo['state']) =>
      renderBadge([pr(9517, state)]).querySelector('a svg');
    expect(iconOf('merged')?.classList.contains('lucide-git-merge')).toBe(true);
    expect(
      iconOf('merged')?.classList.contains(styles.sessionPrStateMerged),
    ).toBe(true);
    expect(
      iconOf('closed')?.classList.contains('lucide-git-pull-request-closed'),
    ).toBe(true);
    expect(
      iconOf('closed')?.classList.contains(styles.sessionPrStateClosed),
    ).toBe(true);
    expect(iconOf('open')?.classList.contains('lucide-git-pull-request')).toBe(
      true,
    );
    expect(iconOf('open')?.classList.contains(styles.sessionPrStateOpen)).toBe(
      true,
    );
    // A state-less binding keeps the neutral icon without a state color.
    // 状態を持たない紐付けは、状態色の付かない中立のアイコンのままにする。
    expect(iconOf()?.classList.contains('lucide-git-pull-request')).toBe(true);
    expect(iconOf()?.className).not.toContain('sessionPrState');
  });

  // 【補足】スクリーンリーダー向けの aria-label に、merged / closed のときだけ状態名を付け足すことを確認する。
  // open（通常状態）や状態なしでは付けない（冗長な読み上げを避けるため）。
  it('appends the state name to the aria-label for merged and closed PRs', () => {
    const labelOf = (state?: DaemonSessionPrInfo['state']) =>
      renderBadge([pr(9517, state)])
        .querySelector('a')
        ?.getAttribute('aria-label');
    expect(labelOf('merged')).toContain('Merged');
    expect(labelOf('closed')).toContain('Closed');
    expect(labelOf('open')).not.toContain('Open');
    expect(labelOf()).not.toContain('Open');
  });

  // 【補足】配列の末尾（最新）が javascript: URL のような開けない紐付けの場合、それを飛ばして
  // 開ける中で最後の PR（#9500）を表示することを確認する。危険な URL がリンクになるのを防ぐ検証でもある。
  // 開ける PR は 1 件だけなので「+N」の件数表示も付かない。
  it('renders the last openable binding, not the last binding', () => {
    const badge = renderBadge([
      pr(9500),
      { number: 1, url: 'javascript:alert(1)' },
    ]);
    const anchor = badge.querySelector('a');
    expect(anchor?.getAttribute('href')).toBe(
      'https://github.com/o/r/pull/9500',
    );
    expect(anchor?.textContent).toBe('#9500');
    expect(anchor?.getAttribute('aria-label')).toBe('Pull Request #9500');
  });

  // 【補足】番号が小さい PR（#9500）でも後から紐付けられていればそれを最新として表示し、
  // 残り件数「+1」も開ける PR（#9517 と #9500 の 2 件）だけで数えることを確認する。
  it('renders the latest-bound openable PR even when it is numbered lower', () => {
    // Recency is array position, not number, and the overflow counts only
    // the openable bindings.
    //
    // 日本語
    // 「新しさ」は PR 番号ではなく配列内の位置で決まる。また残り件数（overflow）は
    // 開ける紐付けだけを数える。
    const badge = renderBadge([
      pr(9517, 'merged'),
      { number: 1, url: 'javascript:alert(1)' },
      pr(9500),
    ]);
    const anchor = badge.querySelector('a');
    expect(anchor?.getAttribute('href')).toBe(
      'https://github.com/o/r/pull/9500',
    );
    expect(anchor?.textContent).toBe('#9500 +1');
    expect(anchor?.getAttribute('aria-label')).toBe(
      'Pull Request #9500 (2 total)',
    );
  });

  // 【補足】compact 表示（サイドバー行用）でも状態アイコン・リンク先・aria-label の状態名が失われないことを確認する。
  it('keeps the state icon and link on a compact merged-PR badge', () => {
    const anchor = renderBadge([pr(9517, 'merged')], true).querySelector('a');
    expect(anchor?.className).toContain(badgeStyles.sessionPrBadgeCompact);
    expect(
      anchor?.querySelector('svg')?.classList.contains('lucide-git-merge'),
    ).toBe(true);
    expect(anchor?.getAttribute('href')).toBe(
      'https://github.com/o/r/pull/9517',
    );
    expect(anchor?.getAttribute('aria-label')).toContain('Merged');
  });

  // 【補足】開ける PR が 1 件も無ければバッジ自体を描画しない（null を返す）ことを確認する。
  it('renders nothing when no binding is openable', () => {
    expect(
      renderBadge([{ number: 1, url: 'javascript:alert(1)' }]).querySelector(
        'a',
      ),
    ).toBeNull();
  });

  // 【補足】Autofix PR 監視の状態ドットと aria-label の接尾辞を検証する。順に:
  //   1. 監視中（watching）→ data 属性 'watching'・専用色クラス・aria-label に "Watching"
  //   2. 修正実行中（fix あり）→ 'fixing' と専用色クラス
  //   3. 人の判断待ち（needsHuman あり）→ 'needsHuman'・注意色クラス・"Needs you (1)"
  //   4. 最新 PR が merged → 監視されていてもドットを出さない（open の PR だけが対象）
  //   5. 最新が merged で古い open PR が監視中 → 「マージ済み · 監視中」と誤って読み上げない
  it('shows a visible watch indicator dot and status suffix when an open PR is watched, fixing, or needs human input', () => {
    const watchingBadge = renderBadge(
      [pr(9500, 'open')],
      false,
      makeAutofixCtx([makeWatch()]),
    );
    const watchingDot = watchingBadge.querySelector(
      '[data-autofix-pr-badge-state]',
    );
    expect(watchingDot?.getAttribute('data-autofix-pr-badge-state')).toBe(
      'watching',
    );
    expect(watchingDot?.className).toContain(badgeStyles.watchDotWatching);
    expect(
      watchingBadge.querySelector('a')?.getAttribute('aria-label'),
    ).toContain('Watching');

    const fixingBadge = renderBadge(
      [pr(9500, 'open')],
      false,
      makeAutofixCtx([
        makeWatch({
          fix: { attempt: '0123456789ab', startedAt: null, fresh: true },
        }),
      ]),
    );
    const fixingDot = fixingBadge.querySelector(
      '[data-autofix-pr-badge-state]',
    );
    expect(fixingDot?.getAttribute('data-autofix-pr-badge-state')).toBe(
      'fixing',
    );
    expect(fixingDot?.className).toContain(badgeStyles.watchDotFixing);

    const needsHumanBadge = renderBadge(
      [pr(9500, 'open')],
      false,
      makeAutofixCtx([
        makeWatch({
          needsHuman: [
            {
              sha: 'a'.repeat(40),
              at: '2026-11-28T00:00:00Z',
              text: 'Needs decision',
            },
          ],
        }),
      ]),
    );
    const needsHumanDot = needsHumanBadge.querySelector(
      '[data-autofix-pr-badge-state]',
    );
    expect(needsHumanDot?.getAttribute('data-autofix-pr-badge-state')).toBe(
      'needsHuman',
    );
    expect(needsHumanDot?.className).toContain(badgeStyles.watchDotAttention);
    expect(
      needsHumanBadge.querySelector('a')?.getAttribute('aria-label'),
    ).toContain('Needs you (1)');

    const mergedBadge = renderBadge(
      [pr(9500, 'merged')],
      false,
      makeAutofixCtx([makeWatch()]),
    );
    expect(
      mergedBadge.querySelector('[data-autofix-pr-badge-state]'),
    ).toBeNull();

    // Deferred #2: when latest is merged and an older bound PR is open & watched,
    // never announce the merged PR as "Merged · Watching".
    //
    // 日本語
    // 先送りされていた指摘 #2: 最新の PR が merged で、それより古い紐付け PR が open かつ監視中のとき、
    // マージ済みの PR を「Merged · Watching」と告知してはならない。
    const mixedBadge = renderBadge(
      [pr(9500, 'open'), pr(9501, 'merged')],
      false,
      makeAutofixCtx([makeWatch({ pr: 9500 })]),
    );
    expect(
      mixedBadge.querySelector('[data-autofix-pr-badge-state]'),
    ).toBeNull();
    expect(
      mixedBadge.querySelector('a')?.getAttribute('aria-label'),
    ).not.toContain('Watching');
  });
});

// 【補足】openableSessionPrs()（外部リンクとして開ける PR だけを抽出する関数）の単体テスト。
describe('openableSessionPrs', () => {
  // 【補足】javascript: URL や空白だけの URL を除外し、残りを紐付け順のまま返すことを確認する。
  it('keeps only openable bindings, in binding order', () => {
    // Bound later but numbered lower, so a sort by number cannot pass.
    // 後から紐付けたが番号は小さい PR を使うので、番号順に並べ替える実装ではこのテストを通らない。
    const first = pr(9517, 'merged');
    const latest = pr(9500);
    expect(
      openableSessionPrs([
        { number: 1, url: 'javascript:alert(1)' },
        first,
        { number: 2, url: '   ' },
        latest,
      ]),
    ).toEqual([first, latest]);
  });
});
