/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Verifies the OpenTUI dialog core reproduces the original ink selection
 * machinery: wrap-around navigation that skips disabled rows
 * (useSelectionList), the scroll-follow window (BaseSelectionList), the
 * numeric quick-select buffer, and the shared tab-cycle/search helpers.
 *
 * 日本語
 * OpenTUI 版ダイアログのコア処理が、元の ink 版の選択リストの仕組みを
 * 正しく再現しているかを検証する。対象は、無効行を飛ばしつつ端で折り返す
 * カーソル移動（useSelectionList 互換）、カーソルに追従するスクロール窓
 * （BaseSelectionList 互換）、数字キーによるクイック選択バッファ、
 * そして共通のタブ切り替え・検索ヘルパー。
 */

// 【補足】このファイルの役割: dialogs-core.ts の純粋関数（React に依存しない計算ロジック）の単体テスト。
// ダイアログ UI（dialogs-shared.tsx の選択リストなど）はこれらの関数の結果をそのまま描画するので、
// ここで挙動を固定しておくと、ink 版から OpenTUI 版へ移行しても操作感が変わらないことを保証できる。
// モックは使わず、入力値 → 戻り値を直接比較するだけのシンプルなテスト。
import { describe, it, expect } from 'vitest';
import {
  applyNumberSelectKey,
  chromeRows,
  computeInitialActiveIndex,
  cycleTab,
  findNextEnabledIndex,
  followScrollOffset,
  getSelectionScrollOffset,
  matchesSearchQuery,
  regionListWindow,
  selectionWindow,
  type DialogListItem,
} from './dialogs-core.js';

// 【補足】テスト用の行データを文字列から作るヘルパー。1 文字が 1 行に対応し、
// 'x' の位置の行が無効（disabled）、それ以外は有効になる。例: rows('axa') → 中央だけ無効な 3 行。
function rows(flags: string): Array<DialogListItem<number>> {
  return [...flags].map((ch, i) => ({
    key: `k${i}`,
    value: i,
    disabled: ch === 'x',
  }));
}

// 【補足】findNextEnabledIndex: ↑/↓ キーで次に選択可能な行のインデックスを求める関数のテスト。
describe('findNextEnabledIndex', () => {
  it('moves down and up one step', () => {
    const items = rows('aaa');
    expect(findNextEnabledIndex(items, 0, 'down')).toBe(1);
    expect(findNextEnabledIndex(items, 2, 'up')).toBe(1);
  });

  // 【補足】末尾で ↓ を押すと先頭へ、先頭で ↑ を押すと末尾へ戻る（ink 版と同じ挙動）。
  it('wraps around at both ends — parity with useSelectionList', () => {
    const items = rows('aaa');
    expect(findNextEnabledIndex(items, 2, 'down')).toBe(0);
    expect(findNextEnabledIndex(items, 0, 'up')).toBe(2);
  });

  // 【補足】無効行はカーソルが止まらず飛ばされることを確認する。
  it('skips disabled rows while wrapping', () => {
    const items = rows('axa');
    expect(findNextEnabledIndex(items, 0, 'down')).toBe(2);
    expect(findNextEnabledIndex(items, 2, 'up')).toBe(0);
  });

  // 【補足】全行が無効なら移動先がないので、無限ループせず現在位置のままになることを確認する。
  it('keeps the current index when every row is disabled', () => {
    const items = rows('xx');
    expect(findNextEnabledIndex(items, 1, 'down')).toBe(1);
    expect(findNextEnabledIndex(items, 1, 'up')).toBe(1);
  });

  it('keeps the index for an empty list', () => {
    expect(findNextEnabledIndex([], 3, 'down')).toBe(3);
  });
});

// 【補足】スクロール窓（リストのうち画面に見えている範囲）の計算ルール。
// 引数は概ね (選択中/先頭のインデックス, 全件数, 表示できる行数) の順。
describe('scroll window rules (BaseSelectionList parity)', () => {
  // 【補足】選択行が窓の中央付近に来るようにオフセットを計算しつつ、0 未満や
  // 「全件数 − 表示行数」超えにはならないよう両端で切り詰める（clamp）ことを確認する。
  it('getSelectionScrollOffset clamps to both ends', () => {
    expect(getSelectionScrollOffset(0, 20, 10)).toBe(0);
    expect(getSelectionScrollOffset(12, 20, 10)).toBe(3);
    expect(getSelectionScrollOffset(19, 20, 10)).toBe(10);
  });

  it('followScrollOffset only moves the window when the row leaves it', () => {
    // Inside the window: unchanged.
    // 窓の内側にあるとき: オフセットは変わらない。
    expect(followScrollOffset(3, 2, 20, 5)).toBe(2);
    // Above the window: snap the window top to the row.
    // 窓より上にあるとき: 窓の先頭を選択行に合わせる。
    expect(followScrollOffset(1, 4, 20, 5)).toBe(1);
    // Below the window: recompute via getSelectionScrollOffset.
    // 窓より下にあるとき: getSelectionScrollOffset で計算し直す。
    expect(followScrollOffset(9, 2, 20, 5)).toBe(5);
  });

  // 【補足】selectionWindow は描画すべき範囲 [start, end) と、▲（上にまだある）/▼（下にまだある）
  // 矢印を出すかどうかを返す。先頭・中間・末尾の 3 パターンで確認する。
  it('selectionWindow reports slice bounds and arrow reachability', () => {
    const top = selectionWindow(0, 20, 5);
    expect(top).toEqual({ start: 0, end: 5, showUp: false, showDown: true });
    const middle = selectionWindow(5, 20, 5);
    expect(middle).toEqual({
      start: 5,
      end: 10,
      showUp: true,
      showDown: true,
    });
    const bottom = selectionWindow(15, 20, 5);
    expect(bottom).toEqual({
      start: 15,
      end: 20,
      showUp: true,
      showDown: false,
    });
  });

  it('selectionWindow never slices past the item count', () => {
    expect(selectionWindow(0, 3, 10).end).toBe(3);
  });

  it('selectionWindow clamps an offset the window outgrew', () => {
    // The follow rule leaves the offset alone while the highlight stays
    // inside, so a region grow can hand in an offset past the last full
    // window. Painting from it would show fewer rows than the budget allows
    // — and no arrows, since the budget just decided the whole list fits.
    // 日本語
    // 追従ルールはハイライトが窓の内側にある限りオフセットを動かさないため、
    // 領域（region）が広がった直後には「最後の満杯の窓」より先のオフセットが渡されうる。
    // そこから描画すると、予算上は全件表示できるのに行数が足りない表示になり、
    // しかもリスト全体が収まると判断済みなので ▲/▼ も出ない。そうならないよう切り詰めることを確認する。
    expect(selectionWindow(3, 5, 5)).toEqual({
      start: 0,
      end: 5,
      showUp: false,
      showDown: false,
    });
    expect(selectionWindow(18, 20, 5)).toEqual({
      start: 15,
      end: 20,
      showUp: true,
      showDown: false,
    });
    // A mid-list offset inside the bound passes through unchanged.
    // 範囲内の途中のオフセットはそのまま使われる。
    expect(selectionWindow(12, 20, 3).start).toBe(12);
  });
});

// 【補足】regionListWindow: 高さが制限された領域（region）にマウントされたダイアログで、
// 見出しや説明文などの「枠（chrome）」の行数を差し引いた残りに何件のリスト項目を出せるかと、
// スクロール矢印を出すかを計算する。引数は (領域の高さ, chrome の行数情報, 全件数, ink 版の上限件数)。
describe('regionListWindow (the rows a region-mounted list pays for itself)', () => {
  // 【補足】領域の高さが undefined（制限なし）のときは ink 版の定数（ここでは 10）を上限にし、
  // 全件が収まらない場合だけ矢印を出す。
  it('caps at the ink constant and flags the arrows when truncated without a region', () => {
    expect(regionListWindow(undefined, { fixed: 8 }, 20, 10)).toEqual({
      maxItemsToShow: 10,
      showScrollArrows: true,
    });
    expect(regionListWindow(undefined, { fixed: 8 }, 4, 10)).toEqual({
      maxItemsToShow: 4,
      showScrollArrows: false,
    });
  });

  it('subtracts the chrome and pays the scroll arrows out of the window', () => {
    // 15 - 8 = 7 rows left; the window is a strict subset with more than two
    // rows to spare, so two of them buy the ▲/▼ affordance.
    // 日本語
    // 15 − 8 = 7 行が残る。窓は全件の一部（strict subset）で、2 行より多く余裕があるので、
    // そのうち 2 行を ▲/▼ 表示に使う（結果としてリスト項目は 5 件）。
    expect(regionListWindow(15, { fixed: 8 }, 20, 10)).toEqual({
      maxItemsToShow: 5,
      showScrollArrows: true,
    });
  });

  it('spends a tight window on items instead of arrows', () => {
    // 10 - 8 = 2 rows: too tight to spend two of them on the affordance.
    // 10 − 8 = 2 行しかなく、そのうち 2 行を矢印に使うのは窮屈すぎるので全部を項目に使う。
    expect(regionListWindow(10, { fixed: 8 }, 20, 10)).toEqual({
      maxItemsToShow: 2,
      showScrollArrows: false,
    });
  });

  // 【補足】領域が chrome 分すら賄えないとき、表示件数は 1 ではなく 0 になる
  // （無理に 1 件出すと枠が領域からはみ出すため）。
  it('floors at zero, not one, when the region cannot pay the chrome', () => {
    expect(regionListWindow(8, { fixed: 8 }, 20, 10)).toEqual({
      maxItemsToShow: 0,
      showScrollArrows: false,
    });
    expect(regionListWindow(3, { fixed: 8 }, 20, 10)).toEqual({
      maxItemsToShow: 0,
      showScrollArrows: false,
    });
  });

  it('never windows past the item count', () => {
    expect(regionListWindow(40, { fixed: 8 }, 6, 10)).toEqual({
      maxItemsToShow: 6,
      showScrollArrows: false,
    });
  });

  // 【補足】chrome のテキストが描画幅で折り返す場合、その折り返し後の行数で数えることを確認する。
  it('charges each chrome text run the rows it wraps into at its painted width', () => {
    // The 30-column run wraps to three rows at ten columns: the charge is 9,
    // not the 7 a flat one-row count gives, and the window pays the
    // difference so the frame cannot grow past the region.
    // 日本語
    // 30 桁のテキストは幅 10 桁で 3 行に折り返す。そのため chrome の合計は 1 行と数えた場合の 7 ではなく 9 になり、
    // その差分は窓（表示件数）側が負担するので、ダイアログ全体が領域より大きくならない。
    const chrome = {
      fixed: 6,
      runs: [{ text: 'x'.repeat(30), width: 10 }],
    };
    expect(regionListWindow(15, chrome, 20, 10)).toEqual({
      maxItemsToShow: 4,
      showScrollArrows: true,
    });
  });

  it('keeps the zero floor when the measured chrome eats the region', () => {
    expect(
      regionListWindow(
        9,
        { fixed: 6, runs: [{ text: 'x'.repeat(30), width: 10 }] },
        20,
        10,
      ),
    ).toEqual({ maxItemsToShow: 0, showScrollArrows: false });
  });

  // 【補足】chromeRows は fixed（固定行数）+ measuredRows（ダイアログ側で測定済みの行数）
  // + runs（折り返しを考慮したテキスト行数）の合計を返す。4 + 3 + 3（25 桁 ÷ 10 桁 → 3 行）= 10。
  it('adds rows a dialog-level measurement already derived', () => {
    expect(
      chromeRows({
        fixed: 4,
        measuredRows: 3,
        runs: [{ text: 'x'.repeat(25), width: 10 }],
      }),
    ).toBe(10);
  });
});

// 【補足】computeInitialActiveIndex: ダイアログを開いた直後にどの行をハイライトするかを決める関数。
describe('computeInitialActiveIndex', () => {
  it('clamps out-of-range initial indices to the first row', () => {
    expect(computeInitialActiveIndex(99, rows('aaa'))).toBe(0);
    expect(computeInitialActiveIndex(-1, rows('aaa'))).toBe(0);
  });

  it('skips a disabled initial row downwards', () => {
    expect(computeInitialActiveIndex(0, rows('xaa'))).toBe(1);
  });

  it('returns 0 for an empty list', () => {
    expect(computeInitialActiveIndex(5, [])).toBe(0);
  });
});

// 【補足】applyNumberSelectKey: 数字キーで「n 番目の行」を直接選ぶ機能。2 桁以上の番号に対応するため、
// 押された数字をバッファに溜め、さらに続く数字がありうるなら確定（selectNow）を保留する。
// 戻り値の pendingSelect は「少し待って（元実装では 1 秒）次の数字が来なければ確定する」ことを表す。
describe('applyNumberSelectKey (numeric quick-select parity)', () => {
  it('activates the 1-indexed row and waits when another digit could follow', () => {
    // In a 12-row list '1' might extend to 10-12.
    // 12 行のリストでは '1' の後に数字が続いて 10〜12 になる可能性がある。
    const result = applyNumberSelectKey({ buffer: '' }, '1', 12);
    expect(result.activeIndex).toBe(0);
    expect(result.selectNow).toBe(false);
    expect(result.pendingSelect).toBe(true);
    expect(result.buffer).toBe('1');
  });

  it('selects immediately when no digit can extend the number', () => {
    // '3' cannot extend in a 12-row list ('30' > 12), so it selects at once.
    // 12 行のリストでは '3' に数字が続くことはない（'30' > 12）ので即座に選択する。
    const single = applyNumberSelectKey({ buffer: '' }, '3', 12);
    expect(single.activeIndex).toBe(2);
    expect(single.selectNow).toBe(true);
    // In a 12-row list, '12' cannot extend ('120' > 12).
    // 12 行のリストでは '12' にも続きはない（'120' > 12）。
    const result = applyNumberSelectKey({ buffer: '1' }, '2', 12);
    expect(result.activeIndex).toBe(11);
    expect(result.selectNow).toBe(true);
  });

  // 【補足】行番号は 1 始まりなので、単独の '0' は無効入力として何もしない。
  it('treats a lone 0 as invalid (rows are 1-indexed)', () => {
    const result = applyNumberSelectKey({ buffer: '' }, '0', 12);
    expect(result.buffer).toBe('');
    expect(result.activeIndex).toBeUndefined();
    expect(result.selectNow).toBe(false);
  });

  // 【補足】範囲外の番号（99 > 12）は破棄し、バッファもクリアする。
  it('drops out-of-range numbers and clears the buffer', () => {
    const result = applyNumberSelectKey({ buffer: '9' }, '9', 12);
    expect(result.buffer).toBe('');
    expect(result.activeIndex).toBeUndefined();
  });
});

// 【補足】cycleTab: Tab / Shift+Tab でタブを前後に切り替え、端で折り返すことを確認する。
// `as const` はタプルを読み取り専用のリテラル型として固定する TypeScript の記法。
describe('cycleTab', () => {
  const order = ['a', 'b', 'c'] as const;
  it('cycles forwards and backwards with wrap', () => {
    expect(cycleTab(order, 'a', 1)).toBe('b');
    expect(cycleTab(order, 'c', 1)).toBe('a');
    expect(cycleTab(order, 'a', -1)).toBe('c');
  });
});

// 【補足】matchesSearchQuery: 設定ダイアログ等の検索欄で、クエリがいずれかのフィールドに
// 大文字小文字を区別せず部分一致するか判定する。前後の空白は無視し、空クエリは全件一致になる。
describe('matchesSearchQuery', () => {
  it('matches any field case-insensitively and trims the query', () => {
    expect(matchesSearchQuery('  VIM ', ['general.vimMode'])).toBe(true);
    expect(matchesSearchQuery('vim', ['General.VimMode'])).toBe(true);
    expect(matchesSearchQuery('nope', ['general.vimMode'])).toBe(false);
  });

  it('empty query matches everything', () => {
    expect(matchesSearchQuery('', [])).toBe(true);
    expect(matchesSearchQuery('   ', ['x'])).toBe(true);
  });
});
