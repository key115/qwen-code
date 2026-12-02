/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  clipToWidth,
  getCachedStringWidth,
  toCodePoints,
} from '../utils/textUtils.js';

/**
 * Pure dialog machinery for the OpenTUI dialog family (PR1 slice 3).
 *
 * Renderer-neutral parity layer for the original ink selection list:
 *  - ui/components/shared/BaseSelectionList.tsx — `getScrollOffsetForIndex`,
 *    the scroll-follow effect, and the ▲/▼ visibility rules
 *  - ui/hooks/useSelectionList.ts — wrap-around navigation that skips
 *    disabled rows, plus the 1-second numeric quick-select buffer
 *
 * Components in dialogs-core.tsx drive keyboard input through the original
 * keybinding table (key-map.ts), so these helpers only model the resulting
 * state transitions.
 *
 * 日本語
 * OpenTUI ダイアログ群のための純粋な（副作用のない）ダイアログ処理ロジック（PR1 スライス 3）。
 *
 * 元の ink 版選択リストと同じ挙動を、レンダラー非依存で再現する互換（parity）レイヤー:
 *  - ui/components/shared/BaseSelectionList.tsx — `getScrollOffsetForIndex`、
 *    スクロール追従エフェクト、▲/▼ の表示ルール
 *  - ui/hooks/useSelectionList.ts — 無効行を飛ばしながら端で折り返すナビゲーションと、
 *    1 秒間の数字クイック選択バッファ
 *
 * dialogs-core.tsx のコンポーネントは元のキーバインド表（key-map.ts）を通して
 * キーボード入力を処理するので、ここのヘルパーは結果として生じる状態遷移だけをモデル化する。
 * 【注意: 実装との差異】dialogs-core.tsx というファイルは存在しない。実際にこれらの
 * ヘルパーを使っているのは dialogs-shared.tsx / dialogs-hooks.tsx / dialogs-settings.tsx 等。
 */

// 【補足】このファイルの役割: OpenTUI 版ダイアログ（packages/cli/src/ui/opentui/dialogs-*.tsx）が
// 共通で使う「選択リストのカーソル移動・スクロール窓・行数計算・数字キー選択」の純粋関数集。
// React やレンダラーに依存しないため単体テスト（dialogs-core.test.ts）で挙動を固定できる。
// 主な利用元:
//  - dialogs-shared.tsx: computeInitialActiveIndex / applyNumberSelectKey / selectionWindow 等で
//    汎用選択リストを実装
//  - dialogs-theme.tsx / dialogs-extensions.tsx 等: regionListWindow で表示可能行数を算出
//  - dialogs-settings.tsx / dialogs-permissions.tsx: cycleTab でタブ切り替え
// 「region（領域）」とは、ダイアログがマウントされる画面上の高さ制限付き領域のこと。

// 【補足】リスト 1 行分のデータ。ジェネリクス `T = string` は Java の型パラメータに
// デフォルト型を付けたもの。`disabled?:` は省略可能プロパティ（Java の null 許容フィールドに近い）。
export interface DialogListItem<T = string> {
  key: string;
  value: T;
  disabled?: boolean;
}

/**
 * Parity of `findNextValidIndex` in ui/hooks/useSelectionList.ts: move one
 * step at a time, wrapping around, until a non-disabled row is found. When
 * every row is disabled (or the list is empty) the current index is kept.
 *
 * 日本語
 * ui/hooks/useSelectionList.ts の `findNextValidIndex` と同等の処理: 1 ステップずつ
 * 移動し、端では反対側へ折り返しながら、無効化されていない行が見つかるまで進む。
 * すべての行が無効（またはリストが空）なら現在のインデックスを維持する。
 * 【補足】例: 4 行でインデックス 2 が disabled、from=1・down → 2 を飛ばして 3 を返す。
 */
export function findNextEnabledIndex(
  // Row shapes differ per caller and most never declare the flag; a
  // `disabled?: boolean` constraint would trip weak-type detection on all of
  // them, so the flag is read through a cast instead.
  //
  // 日本語
  // 行の形は呼び出し元ごとに異なり、ほとんどはこのフラグを宣言していない。
  // `disabled?: boolean` という型制約を付けると、そのすべてで TypeScript の
  // weak type 検出（全プロパティが省略可能な型との共通プロパティがないとエラー）に
  // 引っかかるため、代わりにキャストでフラグを読む。
  items: readonly unknown[],
  from: number,
  direction: 'up' | 'down',
): number {
  const len = items.length;
  if (len === 0) return from;

  const step = direction === 'down' ? 1 : -1;
  let nextIndex = from;
  // 【補足】最大 len 回だけ試すことで全行 disabled でも無限ループしない。
  // `+ len` は負数の剰余（JS の % は符号を保つ）を避けて折り返すため。
  for (let i = 0; i < len; i++) {
    nextIndex = (nextIndex + step + len) % len;
    const row = items[nextIndex] as { disabled?: boolean } | undefined;
    if (!row?.disabled) {
      return nextIndex;
    }
  }
  return from;
}

/** Parity of `getScrollOffsetForIndex` in shared/BaseSelectionList.tsx. （shared/BaseSelectionList.tsx の `getScrollOffsetForIndex` と同等の処理） */
// 【補足】アクティブ行が表示窓の最下行に来るようなスクロール位置を返す。
// 0 未満にも「末尾まで見せた位置」より大きくもならないよう両側でクランプする。
export function getSelectionScrollOffset(
  activeIndex: number,
  itemCount: number,
  maxItemsToShow: number,
): number {
  return Math.max(
    0,
    Math.min(activeIndex - maxItemsToShow + 1, itemCount - maxItemsToShow),
  );
}

/**
 * Parity of the scroll-follow effect in shared/BaseSelectionList.tsx: the
 * window only moves when the active row would leave it.
 *
 * 日本語
 * shared/BaseSelectionList.tsx のスクロール追従エフェクトと同等の処理: 表示窓は
 * アクティブ行が窓の外に出ようとしたときだけ動く。
 * 【補足】上にはみ出したらアクティブ行を先頭に、下にはみ出したら最下行に合わせる。
 * 窓内にあるときは現在のオフセットを返し、不要なスクロールのちらつきを防ぐ。
 */
export function followScrollOffset(
  activeIndex: number,
  scrollOffset: number,
  itemCount: number,
  maxItemsToShow: number,
): number {
  if (activeIndex < scrollOffset) {
    return activeIndex;
  }
  if (activeIndex >= scrollOffset + maxItemsToShow) {
    return getSelectionScrollOffset(activeIndex, itemCount, maxItemsToShow);
  }
  return scrollOffset;
}

/**
 * Rows a run paints once the terminal word-wraps it at `width` columns. A
 * budget that charges a wrapped run a flat row under-pays, so every chrome
 * text run is measured here instead of hand-counted: the budget pays for the
 * rows the run actually occupies.
 *
 * Two renderer rules the count has to share: a newline always starts a new
 * row, and a word wider than the row is broken by cell width without splitting
 * a double-width glyph — so a spaceless CJK run packs nine characters into a
 * nineteen-column row, not the ten a whole-width division predicts.
 *
 * 日本語
 * テキスト（run）を端末が `width` 列で折り返したときに実際に描画される行数。
 * 折り返す run を一律 1 行として見積もる予算計算では行数が足りなくなるため、
 * ダイアログ枠（chrome）のテキストはすべて手で数えずにここで計測する。そうすれば
 * 予算は run が実際に占める行数分を支払うことになる。
 *
 * 行数計算がレンダラーと共有すべきルールは 2 つ: 改行は常に新しい行を始める。
 * 行幅より長い単語はセル幅で分割されるが、全角（2 セル幅）文字は途中で分割しない。
 * そのため空白のない CJK 文字列は 19 列の行に 9 文字しか入らず、単純な幅の割り算が
 * 予測する 10 文字にはならない。
 * 【補足】ここで計算がずれると、ダイアログ枠が領域（region）からはみ出して
 * 画面が崩れる。dialogs-settings.tsx や session-rewind.tsx などから呼ばれる。
 */
export function wrappedRows(text: string, width: number): number {
  if (width <= 0) {
    return 1;
  }
  let rows = 0;
  for (const line of text.split('\n')) {
    let lineRows = 1;
    let used = 0;
    const words = line.split(' ');
    // The separator is charged by position, not by whether the row already
    // holds something: a run of leading spaces occupies columns the renderer
    // paints, and a `used > 0` test charges none of them.
    //
    // 日本語
    // 区切り（空白）の幅は「行にすでに何か載っているか」ではなく位置で課金する。
    // 先頭に連続する空白もレンダラーが描画する列を占めるが、`used > 0` で判定すると
    // それらが 1 つも課金されなくなるため。
    // 【補足】split(' ') により連続空白は空文字列の「単語」になり、i > 0 の区切りとして 1 列ずつ数えられる。
    for (let i = 0; i < words.length; i += 1) {
      const wordWidth = renderWidth(words[i]);
      if (i > 0) {
        if (used + 1 + wordWidth > width) {
          lineRows += 1;
          used = 0;
        } else {
          used += 1;
        }
      }
      if (wordWidth <= width - used) {
        used += wordWidth;
        continue;
      }
      // A word wider than the space left to it is broken across rows, cell by
      // cell; a two-cell glyph that would straddle the boundary moves whole.
      // 残り幅より長い単語はセル単位で複数行に分割する。境界をまたぐ 2 セル幅の文字は丸ごと次の行へ移る。
      // 【補足】toCodePoints はサロゲートペア（絵文字など）を 1 文字として扱うための分割。
      for (const char of toCodePoints(words[i])) {
        const charWidth = renderWidth(char);
        if (used > 0 && used + charWidth > width) {
          lineRows += 1;
          used = 0;
        }
        used += charWidth;
      }
    }
    rows += lineRows;
  }
  return rows;
}

/**
 * The longest prefix of `text` whose word wrap at `width` columns pays at
 * most `rows` rows. A column clip alone under-pays: greedy word wrap leaves
 * the row a long token starts on partly empty, so `width * rows` columns can
 * wrap into `rows + 1` rows. The column budget walks down until the measured
 * rows fit; at zero the empty string still costs the one row an emptied
 * value pays, so callers must not ask for zero rows.
 *
 * 日本語
 * `width` 列で単語折り返ししたときに `rows` 行以内に収まる、`text` の最長の先頭部分。
 * 列数だけで切り詰めると足りない: 貪欲な単語折り返しでは長いトークンが始まる手前の行が
 * 一部空いたまま残るので、`width * rows` 列分の文字列でも `rows + 1` 行に折り返し得る。
 * そこで列予算を 1 ずつ減らしながら、計測した行数が収まるまで繰り返す。予算 0 でも
 * 空文字列は（空の値が支払う）1 行を消費するため、呼び出し側は 0 行を要求してはならない。
 * 【補足】dialogs-mcp.tsx / dialogs-arena.tsx から、長い説明文を指定行数に収める用途で呼ばれる。
 */
export function clipToRows(text: string, width: number, rows: number): string {
  let budget = width * rows;
  let clipped = clipToWidth(text, budget);
  while (budget > 0 && wrappedRows(clipped, width) > rows) {
    budget -= 1;
    clipped = clipToWidth(text, budget);
  }
  return clipped;
}

// The renderer's own width table paints the warning sign in one column where
// string-width counts two, so the row charge is measured with it painted as
// one — otherwise the shipped warning is overcharged a row at narrow widths.
// レンダラー自身の文字幅表は警告記号（⚠, U+26A0）を 1 列で描画するが、string-width は
// 2 列と数える。そのため行数の課金は 1 列として描画される前提で計測する。そうしないと、
// 実際に表示される警告文が狭い幅で 1 行多く見積もられてしまう。
// 【補足】`⚠` を半角空白 1 つに置き換えてから幅を測ることで 1 列扱いにしている。
const renderWidth = (text: string): number =>
  getCachedStringWidth(text.replaceAll('\u26A0', ' '));

// 【補足】selectionWindow() の戻り値。start〜end（end は含まない）が描画する行範囲、
// showUp/showDown は上下にまだ隠れた行があるか（▲/▼ を出すべきか）を表す。
export interface SelectionWindow {
  start: number;
  end: number;
  showUp: boolean;
  showDown: boolean;
}

/**
 * Visible row window plus the ▲/▼ affordance rules. BaseSelectionList always
 * renders both arrows when enabled and colors them by reachability; dialogs
 * that render the arrows conditionally (SettingsDialog) use `showUp/showDown`.
 *
 * 日本語
 * 表示する行の窓と、▲/▼ の表示ルール。BaseSelectionList は（有効時は）矢印を常に
 * 両方描画し、到達可能かどうかで色を変える。矢印を条件付きで描画するダイアログ
 * （SettingsDialog）は `showUp/showDown` を使う。
 */
export function selectionWindow(
  scrollOffset: number,
  itemCount: number,
  maxItemsToShow: number,
): SelectionWindow {
  // The offset can outlive the window it was derived for: the follow rule
  // leaves it alone while the highlight stays inside, so a region grow (a
  // larger maxItemsToShow) would otherwise paint fewer rows than the budget
  // allows. Clamp to the same bound getSelectionScrollOffset derives.
  //
  // 日本語
  // オフセットは、それを算出したときの窓より長生きすることがある: 追従ルールは
  // ハイライトが窓内にある間はオフセットを動かさないので、領域が広がる（maxItemsToShow が
  // 大きくなる）と、予算が許すより少ない行しか描画されなくなる。そこで
  // getSelectionScrollOffset が導くのと同じ上限でクランプする。
  // 【補足】例: 10 行中 offset=7・窓 3 行 → 窓が 5 行に広がると start は 5 に戻され、5 行すべて描画される。
  const start = Math.max(
    0,
    Math.min(scrollOffset, Math.max(0, itemCount - maxItemsToShow)),
  );
  return {
    start,
    end: Math.min(itemCount, start + maxItemsToShow),
    showUp: start > 0,
    showDown: start + maxItemsToShow < itemCount,
  };
}

/**
 * The chrome a region-mounted dialog pays out of the region before its list
 * windows from what is left. `fixed` counts only rows no text run can wrap
 * into — the frame's border and padding, margins and spacers. Every chrome
 * text run goes in `runs` and is charged the rows the renderer's own word
 * wrap gives it at the width it paints at: a run charged a flat row that
 * wraps under-pays the frame, and the unshrinkable frame grows past the
 * region by the difference. `measuredRows` carries what a dialog-level
 * measurement already derived from `wrappedRows` (e.g. a two-run title
 * row's), so no part of the charge is a hand count of what a run paints.
 *
 * 日本語
 * 領域（region）にマウントされたダイアログが、リストを残りの行で表示する前に
 * 領域から支払う枠（chrome）の行数。`fixed` には、どのテキストも折り返して入り込めない
 * 行だけを数える — 枠の罫線とパディング、マージン、スペーサーなど。枠内のテキスト run は
 * すべて `runs` に入れ、描画される幅でのレンダラー自身の単語折り返しが与える行数を課金する。
 * 一律 1 行として課金した run が折り返すと枠の支払いが不足し、縮められない枠がその差分だけ
 * 領域からはみ出す。`measuredRows` は、ダイアログ側の計測ですでに `wrappedRows` から
 * 導いた行数（例: 2 つの run からなるタイトル行）を運ぶ。こうして課金のどの部分も、
 * run の描画内容を手で数えたものにはならない。
 * 【補足】`readonly` は Java の final フィールドに相当（再代入不可）。ReadonlyArray は変更メソッドのない配列型。
 */
export interface DialogChrome {
  readonly fixed: number;
  readonly runs?: ReadonlyArray<{
    readonly text: string;
    readonly width: number;
  }>;
  readonly measuredRows?: number;
}

/** The rows a dialog's chrome pays out of its region budget. （ダイアログの枠が領域の行予算から支払う行数） */
// 【補足】fixed + measuredRows + 各 run の折り返し行数の合計。`??` は null/undefined のときだけ右辺を使う演算子。
export function chromeRows(chrome: DialogChrome): number {
  let rows = chrome.fixed + (chrome.measuredRows ?? 0);
  for (const run of chrome.runs ?? []) {
    rows += wrappedRows(run.text, run.width);
  }
  return rows;
}

/**
 * The window a region-mounted dialog's list pays for itself: the region rows
 * left after the dialog's own chrome, capped the way ink's selection lists
 * cap, with the scroll arrows paid out of the window itself — ink's rule,
 * which the mode-list budget also ports: arrows exist only when the window
 * is a strict subset with more than two rows to spare, so a tighter window
 * spends its rows on items. The floor is zero, not one: a region that cannot
 * pay the chrome shows no row at all, and the list hook's zero-row refusals
 * keep Enter, the digits and the arrows off a row nothing painted.
 *
 * 日本語
 * 領域にマウントされたダイアログのリストが自ら支払う表示窓: ダイアログ自身の枠を
 * 引いた残りの領域行数を、ink の選択リストと同じ上限（cap）で抑え、スクロール矢印の行は
 * 窓自体から支払う — これは ink のルールで、モード一覧の予算計算も移植している:
 * 矢印は窓が全体の真部分集合で、かつ 2 行を超える余裕がある場合にだけ存在するので、
 * より狭い窓では行をすべて項目に使う。下限は 1 ではなく 0: 枠を支払えない領域では
 * 1 行も表示せず、リスト側フックの「0 行なら拒否」の処理により、何も描画されていない
 * 行に対して Enter・数字キー・矢印キーが作用しないようにする。
 * 【補足】regionHeight が undefined（高さ制限なし）なら単純に cap と項目数の小さい方を使う。
 * 戻り値は { 表示行数, 矢印を出すか }。dialogs-theme.tsx / dialogs-extensions.tsx などから呼ばれる。
 */
export function regionListWindow(
  regionHeight: number | undefined,
  chrome: DialogChrome,
  itemCount: number,
  cap: number,
): { maxItemsToShow: number; showScrollArrows: boolean } {
  if (regionHeight === undefined) {
    const maxItemsToShow = Math.min(cap, itemCount);
    return { maxItemsToShow, showScrollArrows: maxItemsToShow < itemCount };
  }
  const rows = regionHeight - chromeRows(chrome);
  if (rows <= 0) {
    return { maxItemsToShow: 0, showScrollArrows: false };
  }
  const showScrollArrows = rows > 2 && Math.min(cap, rows) < itemCount;
  return {
    maxItemsToShow: Math.min(cap, itemCount, rows - (showScrollArrows ? 2 : 0)),
    showScrollArrows,
  };
}

/** Parity of `computeInitialIndex` in ui/hooks/useSelectionList.ts. （ui/hooks/useSelectionList.ts の `computeInitialIndex` と同等の処理） */
// 【補足】初期選択位置を決める: 範囲外なら 0 に、その行が disabled なら次の有効行へ進める。
export function computeInitialActiveIndex<T>(
  initialIndex: number,
  items: ReadonlyArray<DialogListItem<T>>,
): number {
  if (items.length === 0) return 0;
  let target = initialIndex;
  if (target < 0 || target >= items.length) target = 0;
  if (items[target]?.disabled) {
    target = findNextEnabledIndex(items, target, 'down');
  }
  return target;
}

// 【補足】数字キーによるクイック選択で、次の桁入力を待つ時間（ミリ秒）。
export const NUMBER_SELECT_TIMEOUT_MS = 1000;

/**
 * One step of the numeric quick-select state machine
 * (ui/hooks/useSelectionList.ts). Pure: the caller owns the timeout
 * (NUMBER_SELECT_TIMEOUT_MS) that flushes `pendingSelect`.
 *
 * 日本語
 * 数字クイック選択ステートマシン（ui/hooks/useSelectionList.ts）の 1 ステップ。
 * 純粋関数: `pendingSelect` を確定させるタイムアウト（NUMBER_SELECT_TIMEOUT_MS）は
 * 呼び出し側が管理する。
 * 【補足】この JSDoc は直後の NumberSelectState ではなく applyNumberSelectKey の説明に近い。
 * 状態として持つのは入力済みの数字列 buffer だけ。
 */
export interface NumberSelectState {
  buffer: string;
}

export interface NumberSelectResult {
  buffer: string;
  /** Row to highlight, when the digit moved the selection. （数字入力で選択が動いた場合にハイライトする行） */
  activeIndex?: number;
  /** Select immediately (no further digit could extend the number). （即座に選択する — これ以上桁を足せる余地がない） */
  selectNow: boolean;
  /** Wait for another digit or the timeout, then select. （次の桁かタイムアウトを待ってから選択する） */
  pendingSelect: boolean;
}

// 【補足】数字キー 1 回分を処理する。行番号は 1 始まり。例: 項目 15 個で "1" を押すと
// 10〜15 番の可能性があるので pendingSelect、続けて "2" で 12 番、"120" > 15 なので selectNow。
// 項目 9 個なら "1" の時点で "10" > 9 となり即選択。呼び出し元は dialogs-shared.tsx。
export function applyNumberSelectKey(
  state: NumberSelectState,
  digit: string,
  itemCount: number,
): NumberSelectResult {
  const buffer = state.buffer + digit;

  // Single '0' is invalid (rows are 1-indexed).
  // 単独の '0' は無効（行番号は 1 始まり）。
  if (buffer === '0') {
    return { buffer: '', selectNow: false, pendingSelect: false };
  }

  const targetIndex = Number.parseInt(buffer, 10) - 1;
  if (targetIndex < 0 || targetIndex >= itemCount) {
    return { buffer: '', selectNow: false, pendingSelect: false };
  }

  // If appending any digit would overshoot the list, the number is complete
  // and selects immediately; otherwise buffer it and wait for more input.
  // どの桁を追加してもリストの範囲を超えるなら数字は完成しており即座に選択する。
  // そうでなければバッファに保持して次の入力を待つ。
  const potentialNextNumber = Number.parseInt(`${buffer}0`, 10);
  return {
    buffer,
    activeIndex: targetIndex,
    selectNow: potentialNextNumber > itemCount,
    pendingSelect: potentialNextNumber <= itemCount,
  };
}

/** Parity of the tab-cycling helper used by the config/permissions dialogs. （設定/権限ダイアログで使うタブ巡回ヘルパーと同等の処理） */
// 【補足】order の中で current から direction（+1/-1）方向に 1 つ進んだタブを返す（端で折り返す）。
// Math.max(1, …) は空配列での 0 除算（NaN）を避けるため。
export function cycleTab<T>(
  order: readonly T[],
  current: T,
  direction: 1 | -1,
): T {
  const index = order.indexOf(current);
  const next = (index + direction + order.length) % Math.max(1, order.length);
  return order[next] ?? current;
}

/** Case-insensitive search match against any of the given fields. （与えられたいずれかのフィールドに大文字小文字を区別せず部分一致するか） */
// 【補足】空クエリはすべてに一致する。dialogs-permissions.tsx の検索フィルタで使われる。
export function matchesSearchQuery(
  query: string,
  fields: ReadonlyArray<string | undefined>,
): boolean {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return true;
  return fields.some((field) =>
    field ? field.toLowerCase().includes(normalized) : false,
  );
}

/** Read-only scroll bodies keep a content row even when their chrome cannot fit. （読み取り専用のスクロール本文は、枠が収まらない場合でも内容行を確保する） */
// 【補足】領域の高さが通常の枠行数以下なら compact モード（タイトル等を省略）に切り替え、
// さらに高さ 3 未満なら罫線も省いて本文行を残す。戻り値の bodyRows が本文に使える行数。
export function scrollDialogLayout(
  regionHeight: number | undefined,
  normalChromeRows: number,
  bodyCap: number,
): { compact: boolean; border: boolean; bodyRows: number } {
  const compact =
    regionHeight !== undefined && regionHeight <= normalChromeRows;
  const border = regionHeight === undefined || regionHeight >= 3;
  const chrome = compact ? (border ? 2 : 0) : normalChromeRows;
  return {
    compact,
    border,
    bodyRows:
      regionHeight === undefined
        ? bodyCap
        : Math.min(bodyCap, regionHeight - chrome),
  };
}
