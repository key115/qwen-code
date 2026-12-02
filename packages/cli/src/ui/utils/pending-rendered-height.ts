/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { getCachedStringWidth } from './textUtils.js';
import { readInlineMathSpanAt } from './inline-math.js';

/**
 * Shared rendered-height accounting for bounding the live (pending) markdown
 * frame during streaming. A single source line does NOT map to a single
 * terminal row: a wide/CJK line wraps, and a markdown table renders ~2 rows per
 * data row (TableRenderer draws a separator between every data row) plus
 * borders and vertical margin. Both the incremental scrollback commit
 * (useLlmStream) and the render-side safety-net slice (MarkdownDisplay) use
 * this module so they agree on how tall the pending content will render — a
 * divergent estimate would let the safety net engage out of step with the
 * commit and flicker.
 *
 * 日本語
 * ストリーミング中に、表示中（未確定 = pending）の Markdown フレームの高さを制限するための、
 * 描画後の高さの共通計算。ソースの 1 行は端末の 1 行に対応しない: 幅の広い行や CJK の行は折り返され、
 * Markdown の表はデータ行 1 つにつき約 2 行（TableRenderer はデータ行の間ごとに区切り線を引く）に加えて
 * 枠線と上下の余白を描く。スクロールバックへの段階的な確定（useLlmStream）と、描画側の安全策としての
 * 切り出し（MarkdownDisplay）の両方がこのモジュールを使うことで、未確定の内容がどれだけの高さで描かれるかの
 * 見積もりを一致させる — 見積もりが食い違うと、安全策が確定処理とずれたタイミングで働いてちらつく。
 * 【補足】このファイルの役割: 上記の高さ見積もり（fitPendingSlice）と、それに必要な Markdown の
 * 表・コードフェンスの検出部品を提供する。表示が端末の高さを超えると Ink は画面全体を先頭から
 * 再描画してしまうため、ストリーミング中は「収まる分だけ」を表示し、残りは確定させてスクロールバックに流す。
 * 主な利用箇所: ui/hooks/use-llm-stream.ts（確定位置の計算）、./MarkdownDisplay.tsx（表示の切り出し）、
 * ./TableRenderer.tsx（TABLE_MAX_ROW_LINES の共有）、./ink-markdown-blocks.ts・./markdown-utilities.ts
 * （正規表現・表検出の共有）、ui/commands/copyCommand.ts。
 */

/** The fixed chrome a horizontal table adds around its rows: the top,
 *  header-separator and bottom borders (3) plus a `marginY` of 1 (2 rows) = 5.
 *  fitPendingSlice adds this to the summed wrapped row heights (`contentRows`)
 *  and the N-1 inter-row separators — it is no longer a flat `2 * dataRows + 5`.
 *  （横型の表が行の周りに付け足す固定の装飾部分の行数: 上端・見出し区切り・下端の枠線（3 行）と
 *  `marginY` 1 による上下の余白（2 行）で合計 5。fitPendingSlice は、折り返し後の行の高さの合計
 *  （`contentRows`）と N-1 本の行間区切り線にこれを足す。以前のような一律の `2 * dataRows + 5` ではない） */
export const TABLE_CHROME_ROWS = 5;

/** The wrap-height threshold: when any cell wraps past this many lines,
 *  TableRenderer falls back to the (much taller) vertical layout. This is the
 *  single source of truth — TableRenderer imports it as MAX_ROW_LINES — so the
 *  renderer and this estimator can never disagree on the format decision.
 *  （折り返し行数のしきい値: いずれかのセルがこの行数を超えて折り返すと、TableRenderer は（ずっと縦に長い）
 *  縦型レイアウトに切り替える。これが唯一の定義元で、TableRenderer は MAX_ROW_LINES として import する。
 *  そのため、レンダラーとこの見積もりが形式の判断で食い違うことはない） */
export const TABLE_MAX_ROW_LINES = 4;

/** A markdown table row: `| ... |`. Group 1 captures the inner cells. （Markdown の表の行 `| ... |`。グループ 1 が内側のセル部分を取得する） */
export const TABLE_ROW_RE = /^\s*\|(.+)\|\s*$/;
/** A markdown table separator: `| --- | :--: |` etc. （Markdown の表の区切り行 `| --- | :--: |` など） */
// 【補足】先頭の先読み `(?=.*\|)` で「| を少なくとも 1 つ含む」ことを要求し、`---`（水平線）単独の行を
// 表の区切りと誤認しないようにしている。`:` は列の寄せ（左・中央・右）の指定。
export const TABLE_SEPARATOR_RE =
  /^(?=.*\|)\s*\|?\s*(:?-+:?)\s*(\|\s*(:?-+:?)\s*)*\|?\s*$/;
/** A code fence: group 1 is the marker run, group 2 is info/trailing text. （コードフェンス。グループ 1 は ``` や ~~~ の記号の並び、グループ 2 は言語名などの情報・後続テキスト） */
export const CODE_FENCE_RE = /^ *(`{3,}|~{3,}) *([^`]*)$/;

// 【補足】CODE_FENCE_RE のマッチ結果が、開始フェンス openingFence を閉じるフェンスかを判定する。
// 条件: 同じ記号（` か ~）で、長さが開始フェンス以上、かつ後ろに空白以外（言語名など）が無いこと。
export function isClosingCodeFence(
  match: RegExpMatchArray | null,
  openingFence: string,
): boolean {
  return (
    match !== null &&
    match[1]!.startsWith(openingFence[0]!) &&
    match[1]!.length >= openingFence.length &&
    // Raw CRLF lines and a stream paused before LF can retain the final CR.
    // 生の CRLF の行や、LF の手前で一時停止したストリームでは、末尾に CR が残ることがある。
    /^[ \t]*\r?$/.test(match[2] ?? '')
  );
}

function readTableInlineMathSpan(row: string, index: number): string | null {
  return readInlineMathSpanAt(row, index);
}

/**
 * Splits one markdown table row into its cells, honouring escaped pipes
 * (`\|`), inline code spans and inline math spans. Shared so table detection
 * and the renderer agree on column counts.
 *
 * 日本語
 * Markdown の表の 1 行をセルに分割する。エスケープされたパイプ（`\|`）、インラインコード、
 * インライン数式の中の `|` は区切りとして扱わない。表の検出とレンダラーで列数を一致させるために共有している。
 * 【補足】処理は 1 文字ずつの走査（状態機械）:
 *   - `\|` は区切りではなく文字 `|` として追加
 *   - バッククォートの連続を数え、同じ長さの連続が来るまでをコードスパンとみなす（その間の | は無視）
 *   - コードスパン外の `$` は ./inline-math.ts の readInlineMathSpanAt で数式範囲を判定し、
 *     その範囲を（中の | も含めて）まとめてセルに取り込む
 *   - それ以外の `|` でセルを確定（前後の空白は trim）
 * 例: 入力 a | `x|y` | b → ['a', '`x|y`', 'b']
 */
export function splitMarkdownTableRow(row: string): string[] {
  const cells: string[] = [];
  let current = '';
  let activeCodeFenceLength = 0;

  for (let index = 0; index < row.length; index++) {
    const char = row[index]!;
    if (char === '\\') {
      const next = row[index + 1];
      if (next === '|') {
        current += '|';
        index += 1;
        continue;
      }
      current += char;
      continue;
    }

    if (char === '`') {
      let runLength = 1;
      while (row[index + runLength] === '`') {
        runLength += 1;
      }
      if (activeCodeFenceLength === 0) {
        activeCodeFenceLength = runLength;
      } else if (runLength === activeCodeFenceLength) {
        activeCodeFenceLength = 0;
      }
      current += '`'.repeat(runLength);
      index += runLength - 1;
      continue;
    }

    if (char === '$' && activeCodeFenceLength === 0) {
      const mathSpan = readTableInlineMathSpan(row, index);
      if (mathSpan) {
        current += mathSpan;
        index += mathSpan.length - 1;
        continue;
      }
    }

    if (char === '|' && activeCodeFenceLength === 0) {
      cells.push(current.trim());
      current = '';
      continue;
    }

    current += char;
  }

  cells.push(current.trim());
  return cells;
}

/** Estimated terminal rows a non-table line occupies once wrapped to `width`. （表以外の 1 行を幅 `width` で折り返したときに占める端末の推定行数） */
// 【補足】表示幅（全角は 2 列）÷ 幅 の切り上げで、最低 1 行。単語単位の折り返しは考慮しない近似。
export function estimateWrappedRows(line: string, width: number): number {
  if (width <= 0) return 1;
  return Math.max(1, Math.ceil(getCachedStringWidth(line) / width));
}

/**
 * True when `lines[i]` starts a markdown table: a `| ... |` row immediately
 * followed by a separator row whose column count matches the header's. The
 * column-count check mirrors the renderer's own table detection so this and
 * MarkdownDisplay agree on what counts as a table.
 *
 * 日本語
 * `lines[i]` が Markdown の表の開始なら true: `| ... |` の行の直後に、見出しと列数が一致する区切り行が
 * 続いていること。列数のチェックはレンダラー自身の表検出と同じにしてあるので、ここと MarkdownDisplay とで
 * 何を表とみなすかが一致する。
 */
export function isTableStart(lines: string[], i: number): boolean {
  const header = lines[i];
  if (header === undefined || i + 1 >= lines.length) return false;
  const headerMatch = TABLE_ROW_RE.exec(header);
  if (!headerMatch) return false;
  const separator = lines[i + 1]!;
  if (!TABLE_SEPARATOR_RE.test(separator)) return false;
  const headerCols = splitMarkdownTableRow(headerMatch[1]!).length;
  const sepCols = splitMarkdownTableRow(separator).filter(
    (cell) => cell.length > 0,
  ).length;
  return headerCols === sepCols;
}

// 【補足】fitPendingSlice の戻り値。
export interface PendingSliceResult {
  /**
   * Number of leading source lines whose combined RENDERED height fits within
   * `budget`. May be 0 when even the first line/table alone overflows (the
   * caller then renders nothing rather than an oversized row).
   *
   * 日本語
   * 描画後の高さの合計が `budget` に収まる、先頭からのソース行数。最初の 1 行（または表）だけで
   * 溢れる場合は 0 になり得る（その場合、呼び出し側は大きすぎる行を描くのではなく何も描かない）。
   */
  keptLines: number;
  /** True when some trailing source lines were dropped to fit the budget. （予算に収めるため末尾のソース行を一部切り捨てたら true） */
  clipped: boolean;
}

/**
 * How many leading source lines of `allLines` fit within `budget` RENDERED
 * terminal rows. Block-aware:
 *  - a non-table line costs {@link estimateWrappedRows};
 *  - a *completed* table costs the height of whichever layout TableRenderer will
 *    pick — horizontal (wrapped rows + chrome) or, when the terminal is too
 *    narrow OR a cell wraps past {@link TABLE_MAX_ROW_LINES}, the taller vertical
 *    `label: value` layout — capped at `tableClampRows` (TableRenderer clamps a
 *    streaming table's height to that);
 *  - a table that would overflow the remaining budget is cut *before* (kept for
 *    a later chunk / commit) unless it is the first block, in which case it is
 *    kept and the clamp bounds it, then the walk stops;
 *  - lines inside a fenced code block are charged individually (never treated as
 *    a table) so the estimate matches the renderer, which renders them as code.
 *
 * The result is an upper bound on the true rendered height of the kept prefix,
 * so callers that slice to `keptLines` can never overflow the viewport.
 *
 * 日本語
 * `allLines` の先頭から何行が、描画後の端末行数 `budget` に収まるか。ブロック単位で判断する:
 *  - 表以外の行のコストは {@link estimateWrappedRows}。
 *  - *完成した*表のコストは、TableRenderer が選ぶレイアウトの高さ — 横型（折り返し後の行 + 装飾部分）か、
 *    端末が狭すぎる、またはセルが {@link TABLE_MAX_ROW_LINES} を超えて折り返す場合はより縦に長い
 *    `label: value` の縦型レイアウト — で、`tableClampRows` を上限とする（TableRenderer はストリーミング中の
 *    表の高さをその値に制限する）。
 *  - 残りの予算を超える表は、その*手前*で切る（後のチャンク／確定に回す）。ただし最初のブロックの場合は
 *    残し、高さの上限で抑えた上で走査を止める。
 *  - フェンス付きコードブロック内の行は 1 行ずつ課金する（表としては扱わない）。レンダラーがそれらを
 *    コードとして描くので、見積もりを一致させるため。
 *
 * 結果は、残した先頭部分の実際の描画高さの上限値になるので、`keptLines` で切り出す呼び出し側が
 * ビューポートを溢れさせることはない。
 *
 * @param allLines 未確定の Markdown を行に分割したもの
 * @param contentWidth 表示に使える列数
 * @param budget 使ってよい端末の行数
 * @param tableClampRows 表 1 つの高さの上限（TableRenderer 側の制限と同じ値）
 * 【補足】ループは「表のときは i を表の末尾 j まで一気に進める」ため、for の更新式を空にして各分岐で i を進めている。
 */
export function fitPendingSlice(
  allLines: string[],
  contentWidth: number,
  budget: number,
  tableClampRows: number,
): PendingSliceResult {
  let rendered = 0;
  let kept = allLines.length;
  let codeFence = ''; // non-empty while inside a fenced code block （フェンス付きコードブロック内にいる間は空でない）
  for (let i = 0; i < allLines.length; ) {
    const line = allLines[i]!;
    const fenceMatch = CODE_FENCE_RE.exec(line);
    if (codeFence) {
      // Inside a code block: charge the line as code (one row, wrapped), and
      // close on a matching fence. Never treat contents as a table.
      // コードブロック内: 行をコードとして課金し（1 行。折り返しあり）、対応するフェンスで閉じる。
      // 中身を表として扱うことは決してない。
      if (isClosingCodeFence(fenceMatch, codeFence)) {
        codeFence = '';
      }
      rendered += estimateWrappedRows(line, contentWidth);
      if (rendered > budget) {
        kept = i;
        break;
      }
      i++;
      continue;
    }
    // 【補足】コードブロックの開始フェンス。以降、閉じフェンスまでは上の分岐で処理される。
    if (fenceMatch) {
      codeFence = fenceMatch[1]!;
      rendered += estimateWrappedRows(line, contentWidth);
      if (rendered > budget) {
        kept = i;
        break;
      }
      i++;
      continue;
    }
    // 【補足】表の開始: 見出し行（i）と区切り行（i+1）の後に続くデータ行を j まで数える。
    if (isTableStart(allLines, i)) {
      let j = i + 2;
      while (j < allLines.length && TABLE_ROW_RE.test(allLines[j]!)) j++;
      const dataRows = j - (i + 2);
      // TableRenderer renders EITHER the horizontal format (each row as tall as
      // its tallest wrapped cell, + chrome) OR the vertical key-value format
      // (colCount label:value lines per row + a separator between rows +
      // marginY), which is much taller for multi-column tables. It picks vertical
      // when the terminal is too narrow OR any cell wraps past MAX_ROW_LINES.
      // Charge the height it will ACTUALLY render by mirroring BOTH triggers —
      // charging vertical unconditionally over-estimates and clips a small table
      // early on a wide terminal, while modelling only the width trigger
      // under-charges a wide terminal whose long-text cells wrap tall (the
      // renderer goes vertical, the live frame overflows and locks to the top).
      // splitMarkdownTableRow already trims each cell, so headerCells and the
      // per-row cells below need no further trimming.
      //
      // 日本語
      // TableRenderer は、横型の形式（各行の高さは最も高く折り返したセルに合わせる + 装飾部分）か、
      // 縦型のキー・値形式（1 行につき列数ぶんの label:value 行 + 行間の区切り + marginY）の*どちらか*で描く。
      // 縦型は列の多い表ではずっと高くなる。端末が狭すぎるか、いずれかのセルが MAX_ROW_LINES を超えて
      // 折り返すと縦型を選ぶ。両方の条件を再現して、*実際に*描かれる高さを課金する — 常に縦型で課金すると
      // 広い端末で小さな表を過大に見積もって早めに切ってしまい、幅の条件だけを再現すると、長文のセルが
      // 高く折り返す広い端末で過小に課金してしまう（レンダラーは縦型になり、表示中のフレームが溢れて
      // 先頭に固定される）。
      // splitMarkdownTableRow は各セルを trim 済みなので、headerCells と下の各行のセルはこれ以上 trim 不要。
      const headerCells = splitMarkdownTableRow(
        TABLE_ROW_RE.exec(allLines[i]!)![1]!,
      );
      const colCount = headerCells.length;
      // TableRenderer: borderOverhead = 1 + 3*colCount;
      // minHorizontalTableWidth = max(24, colCount*3 + borderOverhead + 4).
      // （TableRenderer の計算式の再現。代入すると max(24, 6*colCount + 5) になる）
      const minHorizontalWidth = Math.max(24, 6 * colCount + 5);
      // Per-row WRAPPED line counts, mirroring TableRenderer's per-cell wrap.
      // TableRenderer shrinks columns PROPORTIONALLY to their content; we
      // approximate that with an equal share of the content area. That is exact
      // for uniform columns but can under-count a heterogeneous table — a narrow
      // column the renderer shrinks below the equal share wraps taller than
      // estimated here — in which case the MainContent maxHeight backstop is the
      // hard cap that still prevents the overflow/lock. MIN_COLUMN_WIDTH mirrors
      // its floor of 3.
      //
      // 日本語
      // 行ごとの*折り返し後の*行数。TableRenderer のセル単位の折り返しを再現する。TableRenderer は列幅を
      // 内容に*比例して*縮めるが、ここでは表示領域を均等に分けた幅で近似する。列の内容がそろっていれば
      // 正確だが、ばらつきのある表では過小に数えることがある — レンダラーが均等割りより狭く縮めた列は
      // ここでの見積もりより高く折り返す — その場合は MainContent の maxHeight による歯止めが、溢れや
      // 先頭固定をなお防ぐ最終的な上限になる。最小値 3 は TableRenderer の MIN_COLUMN_WIDTH に合わせたもの。
      const perColWidth = Math.max(
        3,
        Math.floor((contentWidth - (1 + 3 * colCount) - 4) / colCount),
      );
      // One pass over the header + data rows collects both layouts' heights:
      //  - horizontal `contentRows`: each row is as tall as its tallest wrapped
      //    cell (columns share `perColWidth`);
      //  - the tallest single cell `maxRowLines` (the vertical trigger);
      //  - vertical `verticalRows`: each DATA cell becomes its own `label: value`
      //    line (TableRenderer's renderVerticalFormat prefixes the header label)
      //    that wraps at ~`contentWidth`. Charging just the value, or one flat
      //    line per cell, would under-count a long `label: value` that wraps.
      //
      // 日本語
      // 見出し行とデータ行を 1 回走査して、両方のレイアウトの高さを集める:
      //  - 横型の `contentRows`: 各行の高さは、最も高く折り返したセルの行数（各列の幅は `perColWidth`）。
      //  - 単一セルの最大の高さ `maxRowLines`（縦型に切り替える条件）。
      //  - 縦型の `verticalRows`: 各*データ*セルがそれぞれ `label: value` の 1 行になり（TableRenderer の
      //    renderVerticalFormat は見出しのラベルを前置する）、約 `contentWidth` で折り返す。値だけで課金したり、
      //    セルごとに一律 1 行で課金したりすると、折り返す長い `label: value` を過小に数えてしまう。
      let contentRows = 0;
      let verticalRows = 0;
      // The header row's own wrapped height (reusing headerCells, not re-parsed).
      // 見出し行自身の折り返し後の高さ（headerCells を再利用し、再解析はしない）。
      let maxRowLines = 1;
      for (const label of headerCells) {
        maxRowLines = Math.max(
          maxRowLines,
          estimateWrappedRows(label, perColWidth),
        );
      }
      contentRows += maxRowLines;
      // Data rows: sum every row's wrapped height, but anchor the vertical
      // trigger to the header + FIRST data row only (r === i + 2) so appending
      // rows never flips the format mid-stream.
      // データ行: すべての行の折り返し後の高さを合計するが、縦型に切り替える条件は見出し + *最初の*データ行
      // （r === i + 2）だけで判定する。こうすれば、行が追加されてもストリーミングの途中で形式が切り替わらない。
      for (let r = i + 2; r < j; r++) {
        const cells = splitMarkdownTableRow(
          TABLE_ROW_RE.exec(allLines[r]!)![1]!,
        );
        let rowMax = 1;
        for (let colIdx = 0; colIdx < cells.length; colIdx++) {
          const value = cells[colIdx]!;
          rowMax = Math.max(rowMax, estimateWrappedRows(value, perColWidth));
          const label = headerCells[colIdx] ?? '';
          verticalRows += estimateWrappedRows(
            label ? `${label}: ${value}` : value,
            contentWidth,
          );
        }
        contentRows += rowMax;
        if (r === i + 2) {
          maxRowLines = Math.max(maxRowLines, rowMax);
        }
      }
      // `maxRowLines` (header + first row) drives the format choice, mirroring
      // TableRenderer. It is close to but NOT a guaranteed upper bound on the
      // renderer's real first-row wrap count — three renderer behaviours can make
      // a cell wrap taller than modelled here: (a) proportional (not equal-share)
      // column widths shrink a narrow column below `perColWidth`; (b) word-aware
      // wrapping (wrapAnsi) can break a line one row earlier than character-level
      // `estimateWrappedRows`; (c) a post-layout width-safety check can force
      // vertical. Each can only make the renderer go vertical/taller while the
      // estimate stays horizontal/shorter — an under-charge — for which the
      // `MainContent` maxHeight backstop is the hard cap that still prevents the
      // overflow/lock. Deliberately NOT over-correcting here (e.g. shrinking every
      // width or bumping the trigger), which would over-charge and clip common
      // uniform tables early.
      // With no data rows yet (a header+separator still streaming), TableRenderer
      // keeps the horizontal header box — renderVerticalFormat iterates the data
      // rows and would draw nothing — so only model vertical once a row exists.
      // Otherwise a narrow terminal would charge the 2-row vertical stub instead
      // of the taller horizontal header, under-charging the transient state.
      //
      // 日本語
      // `maxRowLines`（見出し + 最初の行）が、TableRenderer と同様に形式の選択を決める。これはレンダラーの
      // 実際の最初の行の折り返し数に近いが、上限であることは*保証されない* — レンダラーの次の 3 つの挙動で、
      // ここでのモデルより高く折り返すことがある: (a) 比例配分の（均等割りでない）列幅で、狭い列が `perColWidth`
      // より縮む、(b) 単語単位の折り返し（wrapAnsi）は、文字単位の `estimateWrappedRows` より 1 行早く改行する
      // ことがある、(c) レイアウト後の幅の安全チェックが縦型を強制することがある。どれもレンダラーが縦型・より高く
      // なる一方で見積もりは横型・より低いまま — つまり過小課金 — になるだけで、その場合は `MainContent` の
      // maxHeight による歯止めが、溢れや先頭固定をなお防ぐ最終的な上限になる。ここで過剰に補正する（例: すべての
      // 幅を縮める、しきい値を動かす）ことは意図的にしない。それをすると過大に課金し、よくある均一な表を早めに切ってしまう。
      // データ行がまだ無い（見出し + 区切り行がストリーミング中の）場合、TableRenderer は横型の見出しの枠を
      // 描き続ける — renderVerticalFormat はデータ行を走査するので何も描かない — ため、縦型として扱うのは
      // 行が 1 つ以上できてからにする。そうしないと狭い端末では、より高い横型の見出しの代わりに 2 行の縦型の
      // 断片で課金してしまい、この一時的な状態を過小に見積もってしまう。
      const usesVertical =
        dataRows > 0 &&
        (contentWidth < minHorizontalWidth ||
          maxRowLines > TABLE_MAX_ROW_LINES);
      const rows = usesVertical
        ? verticalRows + Math.max(0, dataRows - 1) + 2
        : contentRows + Math.max(0, dataRows - 1) + TABLE_CHROME_ROWS;
      // TableRenderer clamps only the inner <Text> to `tableClampRows`, but
      // wraps it in <Box marginY={1}>, so a clamped table actually renders
      // tableClampRows + 2 rows. Charge that so the two margin lines are never
      // dropped when the clamp engages.
      // TableRenderer は内側の <Text> だけを `tableClampRows` に制限するが、それを <Box marginY={1}> で包むので、
      // 制限がかかった表は実際には tableClampRows + 2 行で描かれる。制限が働いたときに上下の余白 2 行が
      // 切り捨てられないよう、その分を課金する。
      // 【補足】行数の内訳: 縦型 = verticalRows + 行間区切り (dataRows-1) + 余白 2、
      // 横型 = contentRows + 行間区切り (dataRows-1) + TABLE_CHROME_ROWS。
      const cost = Math.min(rows, tableClampRows + 2);
      // 【補足】予算を超える表は手前で切る（i > 0 の場合）。先頭ブロックなら残して高さ上限で抑える。
      if (rendered + cost > budget && i > 0) {
        kept = i;
        break;
      }
      rendered += cost;
      i = j;
      if (rendered >= budget) {
        kept = j;
        break;
      }
    } else {
      // 【補足】通常の行: 折り返し後の行数を加算し、予算を超えたらこの行の手前で止める。
      rendered += estimateWrappedRows(line, contentWidth);
      if (rendered > budget) {
        kept = i;
        break;
      }
      i++;
    }
  }
  return { keptLines: kept, clipped: kept < allLines.length };
}
