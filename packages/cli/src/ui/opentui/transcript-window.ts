/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Row-budgeted windowing for the OpenTUI transcript.
 *
 * @opentui allocates one native TextBuffer per mounted text element, and
 * allocation fails once the process runs out: an isolated probe with one-word
 * buffers returned a null pointer at 65534 live buffers, while a real
 * 2498-record resume failed at 16430 allocations with 870 MB resident. A
 * transcript that mounts every item at once gets there on a session of a few
 * thousand records: the throw lands inside a React host-instance creation,
 * @opentui/react's own error boundary catches it and tries to render a red
 * `text` fallback, which calls a `jsxDEV` the bundle does not provide and so
 * throws too, and React unmounts the whole root, leaving the terminal blank
 * with no message. Mounting only what the viewport can show keeps the count in
 * the hundreds regardless of session length (the same resume stayed under 500
 * allocations in total).
 *
 * 日本語
 * OpenTUI のトランスクリプト（会話履歴表示）用の、行数予算に基づくウィンドウ化（windowing）。
 *
 * @opentui はマウントされたテキスト要素ごとにネイティブの TextBuffer を 1 つ確保し、
 * プロセスの資源が尽きると確保に失敗する: 1 単語のバッファで試した単独の検証では
 * 生存バッファ 65534 個で null ポインタが返り、実際に 2498 レコードのセッションを再開した例では
 * 常駐メモリ 870 MB・確保 16430 回で失敗した。全項目を一度にマウントするトランスクリプトは、
 * 数千レコード程度のセッションでこの限界に達する: 例外は React のホストインスタンス生成中に発生し、
 * @opentui/react 自身のエラーバウンダリがそれを捕捉して赤い `text` のフォールバックを描こうとするが、
 * その際にバンドルに含まれない `jsxDEV` を呼ぶため再び例外になり、React がルート全体をアンマウントして
 * ターミナルが何のメッセージもなく真っ白になる。ビューポートに表示できる分だけをマウントすれば、
 * セッションの長さに関係なく数は数百個に収まる（同じ再開でも確保は合計 500 未満に留まった）。
 */

// 【補足】このファイルの役割: 仮想スクロール（virtual scrolling / windowing）の計算部分だけを
// 純粋関数として切り出したもの。各項目の高さ（行数）からスクロール位置に応じて
// 「どの範囲の項目を実際にマウントするか」と「上下の空白（スペーサー）の行数」を求める。
// 呼び出し元: ./transcript-view.tsx（itemOffsets / computeTranscriptWindow を使用）。
// React やレンダラーに依存しないので単体テスト（transcript-window.test.ts）しやすい。

/** ink's `virtualEstimatedItemHeight`: 10 rows for the first item, 3 after. （Ink の `virtualEstimatedItemHeight` と同じ: 最初の項目は 10 行、以降は 3 行と見積もる） */
// 【補足】まだ高さを計測していない（マウントしていない）項目の仮の高さとして使う見積もり値。
export const ESTIMATED_ITEM_ROWS = 3;
export const ESTIMATED_FIRST_ITEM_ROWS = 10;

/** One screen of slack on each side so a wheel tick never shows a gap. （上下それぞれに 1 画面分の余裕を持たせ、ホイール 1 回分のスクロールで隙間が見えないようにする） */
export const OVERSCAN_ROWS = 24;

/**
 * Backstop for a window made of many one-row items, and the only bound this
 * module puts on the live native buffer count: 400 items still leaves an order
 * of magnitude of headroom under that cap.
 *
 * It binds once `viewportRows + 2 * OVERSCAN_ROWS` exceeds
 * `MAX_MOUNTED_ITEMS * rowHeight` — a 353-row viewport for one-row items, 753
 * for two-row items. From there up to a `MAX_MOUNTED_ITEMS`-row viewport the
 * mounted items still cover the viewport and only the bottom overscan is
 * trimmed; above that no window can cover it.
 *
 * 日本語
 * 1 行ずつの項目が大量に並ぶウィンドウに対する安全装置で、このモジュールがネイティブバッファの
 * 生存数に課す唯一の上限。400 項目でも上記の限界（数万）より 1 桁以上の余裕がある。
 *
 * この上限が効くのは `viewportRows + 2 * OVERSCAN_ROWS` が `MAX_MOUNTED_ITEMS * rowHeight` を
 * 超えたとき — 1 行の項目なら 353 行、2 行の項目なら 753 行のビューポート。そこから
 * `MAX_MOUNTED_ITEMS` 行のビューポートまでは、マウントされた項目がまだビューポートを覆い、
 * 下側のオーバースキャン（overscan: 画面外に余分に描く領域）が削られるだけ。それを超えると
 * どんなウィンドウでもビューポートを覆いきれない。
 */
export const MAX_MOUNTED_ITEMS = 400;

// 【補足】computeTranscriptWindow() の結果。範囲はすべて半開区間 [start, end)（end は含まない）。
export interface TranscriptWindow {
  /** First mounted item index. （マウントする最初の項目のインデックス） */
  start: number;
  /** One past the last mounted item index. （マウントする最後の項目のインデックス + 1） */
  end: number;
  /** Rows of spacer standing in for items before `start`. （`start` より前の項目の代わりに置くスペーサーの行数） */
  topPad: number;
  /** Rows of spacer standing in for items from `end` on. （`end` 以降の項目の代わりに置くスペーサーの行数） */
  bottomPad: number;
  /** First item whose rows intersect the viewport, without the overscan. （オーバースキャンを除き、行がビューポートと重なる最初の項目） */
  visibleStart: number;
  /** One past the last item whose rows intersect the viewport. （行がビューポートと重なる最後の項目 + 1） */
  visibleEnd: number;
}

/** Item row offsets: `offsets[i]` is the first row of item `i`. （各項目の行オフセット: `offsets[i]` は項目 `i` の先頭行） */
// 【補足】累積和（prefix sum）の配列。長さは heights.length + 1 で、末尾 offsets[n] が全体の行数になる。
// 例: heights=[2,3,1] → offsets=[0,2,5,6]。負の高さは 0 として扱う。
export function itemOffsets(heights: readonly number[]): number[] {
  const offsets = new Array<number>(heights.length + 1);
  offsets[0] = 0;
  for (let i = 0; i < heights.length; i++) {
    offsets[i + 1] = offsets[i] + Math.max(0, heights[i]);
  }
  return offsets;
}

/** Last index whose offset is <= target, or 0. （オフセットが target 以下となる最後のインデックス。なければ 0） */
// 【補足】offsets は単調非減少なので二分探索（binary search）で O(log n)。
// `(lo + hi + 1) >>> 1` は符号なし右シフトによる切り上げ平均（無限ループを避けるため +1 している）。
function lastOffsetAtMost(offsets: readonly number[], target: number): number {
  let lo = 0;
  let hi = offsets.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (offsets[mid] <= target) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

// 【補足】スクロール位置とビューポートの高さから、マウントする項目範囲とスペーサー行数を計算する。
// 処理の流れ:
//   1. scrollTop を [0, 全体行数 + trailingRows - viewportRows] に収める（クランプ）。
//   2. 上下に OVERSCAN_ROWS 行の余裕を足した範囲に重なる項目を二分探索で求め [start, end) とする。
//   3. 項目数が MAX_MOUNTED_ITEMS を超えたら下側を切り詰める。
//   4. オーバースキャンを除いた実際の可視範囲 [visibleStart, visibleEnd) も求める。
//   5. マウントしない上下の項目の合計行数を topPad / bottomPad として返す
//      （スクロールバーと全体の高さを正しく保つための空白）。
// 呼び出し元: ./transcript-view.tsx（描画時とスクロール時）。
export function computeTranscriptWindow(opts: {
  itemCount: number;
  offsets: readonly number[];
  /** Scroll position in transcript rows, 0 at the first item. （トランスクリプト内の行単位のスクロール位置。最初の項目が 0） */
  scrollTop: number;
  viewportRows: number;
  /** Rows painted below the last item inside the same scroll content. The
   *  sticky pin rests below them, so a bottom clamp that ignores them starts
   *  the visible span that many rows too early.
   *
   *  日本語
   *  同じスクロール内容の中で、最後の項目より下に描かれる行数。末尾固定（sticky pin）は
   *  それらの下に位置するので、これを無視して下端をクランプすると、可視範囲の開始が
   *  その行数ぶん早すぎてしまう。 */
  trailingRows?: number;
}): TranscriptWindow {
  const { itemCount, offsets } = opts;
  if (itemCount <= 0)
    return {
      start: 0,
      end: 0,
      topPad: 0,
      bottomPad: 0,
      visibleStart: 0,
      visibleEnd: 0,
    };
  const viewportRows = Math.max(1, opts.viewportRows);
  const total = offsets[itemCount] ?? 0;

  const scrollTop = Math.min(
    Math.max(0, opts.scrollTop),
    Math.max(0, total + (opts.trailingRows ?? 0) - viewportRows),
  );
  const start = lastOffsetAtMost(
    offsets,
    Math.max(0, scrollTop - OVERSCAN_ROWS),
  );
  const reach = scrollTop + viewportRows + OVERSCAN_ROWS;
  let end = lastOffsetAtMost(offsets, reach);
  // An item straddling the bottom edge is not included by the search above.
  // 下端をまたぐ項目は上の探索では含まれないので、ここで追加する。
  if (end < itemCount && offsets[end] < reach) end += 1;
  end = Math.min(end, itemCount);

  if (end - start > MAX_MOUNTED_ITEMS) {
    // Keep the top rows, which is where reading starts. Up to a
    // `MAX_MOUNTED_ITEMS`-row viewport this trims only the bottom overscan;
    // past that no window can cover the viewport at all.
    // 読み始める位置である上側の行を残す。`MAX_MOUNTED_ITEMS` 行のビューポートまでは
    // これで削られるのは下側のオーバースキャンだけ。それを超えるとどのウィンドウでも
    // ビューポートを覆いきれない。
    end = start + MAX_MOUNTED_ITEMS;
  }

  // The mount cap can leave the viewport past the mounted slice; the span then
  // names the last mounted item rather than inverting.
  // マウント上限のせいで、ビューポートがマウント済み範囲の外に出ることがある。その場合、
  // 可視範囲は逆転（start > end）させず、最後にマウントされた項目を指すようにする。
  const visibleStart = Math.min(lastOffsetAtMost(offsets, scrollTop), end - 1);
  const visibleReach = scrollTop + viewportRows;
  let visibleEnd = lastOffsetAtMost(offsets, visibleReach);
  if (visibleEnd < itemCount && offsets[visibleEnd] < visibleReach)
    visibleEnd += 1;
  visibleEnd = Math.max(visibleStart + 1, Math.min(visibleEnd, end));

  return {
    start,
    end,
    topPad: offsets[start] ?? 0,
    bottomPad: Math.max(0, total - (offsets[end] ?? 0)),
    visibleStart,
    visibleEnd,
  };
}
