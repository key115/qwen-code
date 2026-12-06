/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./pending-rendered-height.ts の単体テスト。
// ストリーミング中（まだ確定していない）の Markdown を端末に表示するとき、描画高さが端末の行数を超えると
// Ink が画面全体を先頭から再描画してしまい表示が跳ねる。そこで fitPendingSlice() が「何行までなら
// 予算（budget）の行数に収まるか」を見積もる。見積もりが実際より小さいと溢れて表示が乱れるため、
// ここでは主に「過小見積もりしないこと」を、表（横型／縦型レイアウト）・CJK 全角文字・コードフェンス・
// 折り返しなどの具体的な数値例で検証している。
// 本体の利用元: ui/hooks/use-llm-stream.ts、ui/utils/MarkdownDisplay.tsx。表の高さ計算は
// ui/utils/TableRenderer.tsx の実際の描画と一致させる必要がある。
import { describe, it, expect } from 'vitest';
import {
  TABLE_CHROME_ROWS,
  estimateWrappedRows,
  isTableStart,
  fitPendingSlice,
  splitMarkdownTableRow,
  CODE_FENCE_RE,
  isClosingCodeFence,
} from './pending-rendered-height.js';

// 【補足】isClosingCodeFence: 「```」の後ろに空白以外（言語名や NBSP（ ）、余分な \r）がある行は
// コードブロックを閉じるフェンスとはみなさないことを確認する。誤って閉じると、コード中の `|` 行が表扱いになる。
// %j は値を JSON 形式でテスト名に埋め込む vitest の書式。
describe('isClosingCodeFence', () => {
  it.each(['not-a-close', ' still-code', '\u00a0', '\r\r', '\r text'])(
    'rejects non-closing trailing content %j',
    (trailing) => {
      expect(
        isClosingCodeFence(CODE_FENCE_RE.exec(`\`\`\`${trailing}`), '```'),
      ).toBe(false);
    },
  );
});

// 【補足】splitMarkdownTableRow: 表の 1 行をセルに分割する。エスケープされた `\|`、
// インラインコード（`...`）内、数式（$...$）内の `|` では分割しないことを検証する。
describe('splitMarkdownTableRow', () => {
  it('splits a simple row into trimmed cells', () => {
    expect(splitMarkdownTableRow('a | b | c')).toEqual(['a', 'b', 'c']);
  });

  it('keeps escaped pipes inside a cell', () => {
    expect(splitMarkdownTableRow('a \\| b | c')).toEqual(['a | b', 'c']);
  });

  it('does not split on a pipe inside an inline code span', () => {
    expect(splitMarkdownTableRow('`a | b` | c')).toEqual(['`a | b`', 'c']);
  });

  it('does not split on a pipe inside a multi-backtick code span', () => {
    expect(splitMarkdownTableRow('``a | b`` | c')).toEqual(['``a | b``', 'c']);
  });

  it('does not split on a pipe inside an inline math span', () => {
    expect(splitMarkdownTableRow('$a|b$ | c')).toEqual(['$a|b$', 'c']);
  });

  // 【補足】`\$` はエスケープされたドルなので数式の開始にならず、その後の `|` で分割される。
  it('does not let escaped math consume table separators', () => {
    expect(splitMarkdownTableRow('$x$ | \\$a|b$ | c')).toEqual([
      '$x$',
      '\\$a',
      'b$',
      'c',
    ]);
  });

  it('keeps pipes inside math that contains an escaped dollar', () => {
    expect(splitMarkdownTableRow(String.raw`$x + \$5|y$ | c`)).toEqual([
      String.raw`$x + \$5|y$`,
      'c',
    ]);
  });
});

// 【補足】estimateWrappedRows(line, width): 1 行のテキストが幅 width で何行に折り返されるかを見積もる。
describe('estimateWrappedRows', () => {
  it('returns 1 for a line that fits within the width', () => {
    expect(estimateWrappedRows('hello', 80)).toBe(1);
  });

  it('returns 1 for an empty line', () => {
    expect(estimateWrappedRows('', 80)).toBe(1);
  });

  it('wraps a line wider than the content width', () => {
    // 30 ASCII cols at width 10 → ceil(30/10) = 3 rows.
    // 幅 10 で ASCII 30 桁 → ceil(30/10) = 3 行。
    expect(estimateWrappedRows('a'.repeat(30), 10)).toBe(3);
  });

  it('counts CJK double-width characters when wrapping', () => {
    // 10 CJK chars = 20 display cols; at width 10 → 2 rows.
    // CJK 文字 10 個 = 表示幅 20 桁。幅 10 なら 2 行。
    // 【補足】日本語・中国語などの全角文字は 1 文字で 2 桁を占めるため、文字数ではなく表示幅で数える必要がある。
    expect(estimateWrappedRows('一二三四五六七八九十', 10)).toBe(2);
  });

  it('falls back to 1 row when width is zero or negative', () => {
    expect(estimateWrappedRows('a'.repeat(50), 0)).toBe(1);
    expect(estimateWrappedRows('a'.repeat(50), -5)).toBe(1);
  });
});

// 【補足】isTableStart(lines, i): i 行目が表の見出し行（次の行が区切り行 `| --- |`）かを判定する。
describe('isTableStart', () => {
  const lines = ['| A | B |', '| --- | --- |', '| 1 | 2 |', 'text'];

  it('detects a header row followed by a separator', () => {
    expect(isTableStart(lines, 0)).toBe(true);
  });

  it('is false for a data row (no separator after)', () => {
    expect(isTableStart(lines, 2)).toBe(false);
  });

  it('is false for a non-table line', () => {
    expect(isTableStart(lines, 3)).toBe(false);
  });

  it('is false when the header is the last line (no next line)', () => {
    expect(isTableStart(['| A | B |'], 0)).toBe(false);
  });

  it('is false when the separator column count differs from the header', () => {
    // 2-column header but a 3-column separator → not a table (matches the
    // renderer, which rejects the mismatch and treats it as plain text).
    // 日本語
    // 見出しは 2 列なのに区切り行は 3 列 → 表ではない（レンダラー側もこの不一致を拒否し、
    // 普通のテキストとして扱うので、それに合わせている）。
    expect(isTableStart(['| A | B |', '| --- | --- | --- |'], 0)).toBe(false);
  });

  it('is true when header and separator column counts match', () => {
    expect(isTableStart(['| A | B |', '| --- | --- |'], 0)).toBe(true);
  });
});

// 【補足】fitPendingSlice(lines, contentWidth, budget, tableClampRows) → { keptLines, clipped }。
// keptLines=先頭から何行を表示に残すか、clipped=収まり切らず切り詰めたか。
// 下の数値例で出てくる表の高さの基本式（横型）: 2 × データ行数 + 装飾行 TABLE_CHROME_ROWS(5)。
describe('fitPendingSlice', () => {
  const CLAMP = 1000; // effectively unclamped unless a test sets it small （テストで小さく指定しない限り実質的に上限なし）

  it('keeps everything when the content fits the budget', () => {
    const lines = ['a', 'b', 'c'];
    expect(fitPendingSlice(lines, 80, 10, CLAMP)).toEqual({
      keptLines: 3,
      clipped: false,
    });
  });

  it('clips plain text at the budget', () => {
    const lines = Array.from({ length: 20 }, (_, i) => `line ${i}`);
    const { keptLines, clipped } = fitPendingSlice(lines, 80, 5, CLAMP);
    expect(clipped).toBe(true);
    expect(keptLines).toBe(5);
  });

  it('charges a table its block height (2*dataRows + chrome), not its line count', () => {
    // 4 data rows → 2*4 + 5 = 13 rendered rows. Budget 10 → does not fit,
    // and since the table is the first block it is kept (clamp bounds it).
    // 日本語
    // データ 4 行 → 2*4 + 5 = 13 行の描画。予算 10 には収まらないが、表が最初のブロックなので
    // 残される（高さの上限 clamp で抑えられる）。
    // 【補足】最初のブロックまで切ってしまうと何も表示できず進まなくなるため、最初のブロックは必ず残す。
    const lines = [
      '| A | B |',
      '| - | - |',
      '|1|2|',
      '|3|4|',
      '|5|6|',
      '|7|8|',
    ];
    const { keptLines } = fitPendingSlice(lines, 80, 10, CLAMP);
    // First-block table is kept whole (walk stops after it).
    // 最初のブロックの表は丸ごと残す（走査はその後で止まる）。
    expect(keptLines).toBe(lines.length);
    expect(TABLE_CHROME_ROWS).toBe(5);
  });

  it('cuts BEFORE a non-first table that would overflow the remaining budget', () => {
    // 3 text lines (3 rows) then a 4-row table (13 rows). Budget 8: text fits,
    // table would overflow → cut before the table.
    // 日本語
    // テキスト 3 行（3 行分）の後にデータ 4 行の表（13 行分）。予算 8: テキストは収まるが、
    // 表は溢れる → 表の手前で切る。
    const lines = [
      't1',
      't2',
      't3',
      '| A | B |',
      '| - | - |',
      '|1|2|',
      '|3|4|',
      '|5|6|',
      '|7|8|',
    ];
    const { keptLines, clipped } = fitPendingSlice(lines, 80, 8, CLAMP);
    expect(clipped).toBe(true);
    expect(keptLines).toBe(3); // stops before the table row (index 3) （表の行（インデックス 3）の手前で止まる）
  });

  it('charges a wide table by its wrapped row height, not a flat 2 rows/row', () => {
    // Cells long enough to wrap make the table taller than `2*dataRows + 5`.
    // Under-counting that lets the live frame overflow and jump to the top.
    // 日本語
    // 折り返すほど長いセルがあると、表は `2*dataRows + 5` より高くなる。
    // これを少なく数えると、ライブ表示の枠が溢れて先頭へ跳んでしまう。
    const longCell = 'x'.repeat(30);
    const lines = [
      'intro',
      '| A | B |',
      '| - | - |',
      `| ${longCell} | ${longCell} |`,
    ];
    // Wide terminal: cells fit on one line → table is 2*1 + 5 = 7, so
    // intro (1) + table (7) = 8 fits the budget and the table is kept whole.
    // 日本語
    // 幅の広い端末: セルが 1 行に収まる → 表は 2*1 + 5 = 7 なので、
    // intro (1) + 表 (7) = 8 で予算に収まり、表は丸ごと残る。
    expect(fitPendingSlice(lines, 200, 8, CLAMP).keptLines).toBe(lines.length);
    // Narrow terminal: each cell wraps to several lines → the table is taller
    // than 7, so it no longer fits after intro and is cut before it.
    // 日本語
    // 幅の狭い端末: 各セルが複数行に折り返す → 表は 7 より高くなり、intro の後に収まらず、表の手前で切られる。
    const narrow = fitPendingSlice(lines, 30, 8, CLAMP);
    expect(narrow.clipped).toBe(true);
    expect(narrow.keptLines).toBe(1); // only 'intro' survives （'intro' だけが残る）
  });

  it('caps a table cost at tableClampRows', () => {
    // A huge first-block table with a small clamp: cost = clamp, so the walk
    // keeps it and stops (kept = all lines), never exceeding the clamp.
    // 日本語
    // 上限（clamp）の小さい巨大な最初のブロックの表: コスト = clamp なので、走査はそれを残して止まる
    // （kept = 全行）。clamp を超えることはない。
    const rows = Array.from({ length: 40 }, () => '|1|2|');
    const lines = ['| A | B |', '| - | - |', ...rows];
    const { keptLines } = fitPendingSlice(lines, 80, 100, /* clamp */ 8);
    expect(keptLines).toBe(lines.length);
  });

  it('adds the marginY (2 rows) to a clamped table cost', () => {
    // TableRenderer clamps the inner <Text> to `tableClampRows` but wraps it in
    // <Box marginY={1}>, so a clamped table renders clampRows + 2. A non-first
    // huge table with clamp 5 costs min(rows, 5+2)=7. intro(1)+7 = 8 > budget 7
    // → cut before it. With the old `min(rows, clampRows)`=5 charge, 1+5 = 6 ≤ 7
    // would keep it, dropping the two margin lines.
    // 日本語
    // TableRenderer は内側の <Text> を `tableClampRows` に制限するが、それを <Box marginY={1}> で囲むので、
    // 制限された表は clampRows + 2 行で描画される。2 番目以降の巨大な表で clamp 5 なら、コストは
    // min(行数, 5+2)=7。intro(1)+7 = 8 > 予算 7 → 表の手前で切る。旧来の `min(rows, clampRows)`=5 の
    // 計算だと 1+5 = 6 ≤ 7 で残してしまい、上下マージンの 2 行分を取りこぼしていた。
    const rows = Array.from({ length: 40 }, () => '|1|2|');
    const lines = ['intro', '| A | B |', '| - | - |', ...rows];
    const { keptLines, clipped } = fitPendingSlice(lines, 80, 7, /* clamp */ 5);
    expect(clipped).toBe(true);
    expect(keptLines).toBe(1);
  });

  it('returns keptLines=0 when the first line alone overflows (wide/CJK line)', () => {
    // One line of 200 CJK cols at width 10 → 20 rows > budget 5.
    // 幅 10 で CJK 200 桁の 1 行 → 20 行 > 予算 5。
    // 【補足】1 行目だけで溢れる場合は 0 行を返す（表以外の行は「最初のブロックだから残す」扱いにならない）。
    const lines = ['一'.repeat(100)];
    const { keptLines, clipped } = fitPendingSlice(lines, 10, 5, CLAMP);
    expect(clipped).toBe(true);
    expect(keptLines).toBe(0);
  });

  it('does not treat table-like lines inside a fenced code block as a table', () => {
    // 6 lines that render as code (1 row each) → fit budget 6. If the inner
    // pipe rows were mis-charged as a table (2*1 + 5 = 7 rows), the budget
    // would be exceeded and the slice would clip.
    // 日本語
    // コードとして描画される 6 行（各 1 行分）→ 予算 6 に収まる。もし内側の `|` 行を誤って表として
    // 計算すると（2*1 + 5 = 7 行）、予算を超えて切り詰めてしまう。
    const lines = [
      '```',
      '| A | B |',
      '| - | - |',
      '| 1 | 2 |',
      '```',
      'after',
    ];
    const { keptLines, clipped } = fitPendingSlice(lines, 80, 6, CLAMP);
    expect(clipped).toBe(false);
    expect(keptLines).toBe(6);
  });

  // 【補足】閉じフェンスに見えて実は閉じていない行（後ろに文字がある、記号の数が違う、NBSP 付き）の後も
  // コードブロックが続いているものとして扱い、中の表らしき行を表として計算しないことを確認する。
  it.each([
    ['```', '```not-a-close'],
    ['~~~', '~~~~ still-code'],
    ['```', '```\u00a0'],
  ])('keeps table-like content as code after %s / %s', (fence, falseClose) => {
    const lines = [
      `${fence}md`,
      falseClose,
      '| A | B |',
      '| - | - |',
      '| 1 | 2 |',
      fence,
      'after',
    ];
    expect(fitPendingSlice(lines, 80, 7, CLAMP)).toEqual({
      keptLines: 7,
      clipped: false,
    });
  });

  // 【補足】``` だけでなく ~~~ によるコードフェンスも追跡することを確認する。
  it('tracks tilde (~~~) fences too', () => {
    const lines = [
      '~~~',
      '| A | B |',
      '| - | - |',
      '| 1 | 2 |',
      '~~~',
      'after',
    ];
    const { keptLines, clipped } = fitPendingSlice(lines, 80, 6, CLAMP);
    expect(clipped).toBe(false);
    expect(keptLines).toBe(6);
  });

  // 【補足】改行コードが LF / CRLF / CR CR LF のどれでも、閉じたコードブロックの後の表の見積もりが
  // 同じ結果になることを確認する（Windows 由来の \r が残っていても閉じフェンスを正しく認識すること）。
  it.each(['```', '~~~'])(
    'charges a table after a closed %s block equally across CRLF normalization',
    (fence) => {
      const lines = [
        `${fence}ts`,
        'code',
        `${fence} \t`,
        '',
        '| A | B |',
        '| - | - |',
        '| 1 | 2 |',
        '| 3 | 4 |',
      ];
      const lf = fitPendingSlice(lines.join('\n').split('\n'), 80, 8, 10);
      const crlf = fitPendingSlice(lines.join('\r\n').split('\n'), 80, 8, 10);
      const crcrlf = fitPendingSlice(
        lines.join('\r\r\n').split(/\r?\n/),
        80,
        8,
        10,
      );
      expect(lf).toEqual({ keptLines: 4, clipped: true });
      expect(crlf).toEqual(lf);
      expect(crcrlf).toEqual(lf);
    },
  );

  // 【補足】ここからは TableRenderer のレイアウト選択（横型 / 縦型）を見積もりが正しく真似ているかの検証。
  // 端末が狭い、またはセルが TABLE_MAX_ROW_LINES(4) 行を超えて折り返すと、TableRenderer は
  // 各セルを `label: value` の形で縦に並べる「縦型」に切り替わり、ずっと高くなる。
  it('charges the taller vertical-format height on a NARROW terminal', () => {
    // 4 cols → minHorizontalWidth = max(24, 6*4+5) = 29. contentWidth 20 < 29 →
    // vertical: 6*4 + 5 + 2 = 31 rows. intro(1)+31 > budget 20 → cut before it.
    // 日本語
    // 4 列 → minHorizontalWidth = max(24, 6*4+5) = 29。contentWidth 20 < 29 なので縦型:
    // 6*4 + 5 + 2 = 31 行。intro(1)+31 > 予算 20 → 表の手前で切る。
    const lines = [
      'intro',
      '| A | B | C | D |',
      '| - | - | - | - |',
      ...Array.from({ length: 6 }, (_, i) => `| ${i} | ${i} | ${i} | ${i} |`),
    ];
    const { keptLines, clipped } = fitPendingSlice(lines, 20, 20, CLAMP);
    expect(clipped).toBe(true);
    expect(keptLines).toBe(1); // cut before the table （表の手前で切られる）
  });

  it('uses the shorter horizontal height on a WIDE terminal (no early clip)', () => {
    // Same table on a wide terminal (80 ≥ 29) → horizontal: 2*6+5 = 17 rows.
    // intro(1)+17 = 18 ≤ budget 20 → the small table is NOT clipped early.
    // 日本語
    // 同じ表を広い端末で（80 ≥ 29）→ 横型: 2*6+5 = 17 行。
    // intro(1)+17 = 18 ≤ 予算 20 → この小さな表は早めに切られることはない。
    const lines = [
      'intro',
      '| A | B | C | D |',
      '| - | - | - | - |',
      ...Array.from({ length: 6 }, (_, i) => `| ${i} | ${i} | ${i} | ${i} |`),
    ];
    const { clipped } = fitPendingSlice(lines, 80, 20, CLAMP);
    expect(clipped).toBe(false);
  });

  it('charges the vertical height on a WIDE terminal when cells wrap past MAX_ROW_LINES', () => {
    // Regression: a wide terminal (80 ≥ minHorizontalWidth 47 for 7 cols) so the
    // WIDTH trigger is off, but each data cell is 30 chars → at perColWidth
    // floor((80-22-4)/7)=7 it wraps to ceil(30/7)=5 > MAX_ROW_LINES(4), so
    // TableRenderer falls back to the taller vertical layout. The estimator must
    // mirror that: vertical = 4 rows * 7 cells (each 30 chars → 1 line at width
    // 80) + 3 separators + 2 margin = 33, not the horizontal 4*5+header+chrome.
    // With intro(1) + 33 = 34 > budget 30, the table is cut before it. Modelling
    // only the width trigger would charge the horizontal height and wrongly keep
    // it, overflowing the live frame and locking the viewport to the top.
    // 日本語
    // 回帰テスト: 広い端末（7 列なら minHorizontalWidth 47 で 80 ≥ 47）なので幅による切り替えは起きないが、
    // 各データセルが 30 文字 → 列幅 perColWidth = floor((80-22-4)/7) = 7 では ceil(30/7) = 5 行に折り返し、
    // MAX_ROW_LINES(4) を超えるため、TableRenderer はより高い縦型レイアウトに切り替わる。見積もりもそれに
    // 合わせる必要がある: 縦型 = 4 行 × 7 セル（各 30 文字は幅 80 で 1 行）+ 区切り 3 + マージン 2 = 33。
    // 横型の 4*5+見出し+装飾 ではない。intro(1) + 33 = 34 > 予算 30 なので、表の手前で切る。
    // 幅による切り替えだけをモデル化すると横型の高さで計算して誤って残してしまい、ライブ表示の枠が溢れて
    // ビューポートが先頭に固定されてしまう。
    const wide = 'w'.repeat(30);
    const lines = [
      'intro',
      '| A | B | C | D | E | F | G |',
      '| - | - | - | - | - | - | - |',
      ...Array.from(
        { length: 4 },
        () =>
          `| ${wide} | ${wide} | ${wide} | ${wide} | ${wide} | ${wide} | ${wide} |`,
      ),
    ];
    const { keptLines, clipped } = fitPendingSlice(lines, 80, 30, CLAMP);
    expect(clipped).toBe(true);
    expect(keptLines).toBe(1); // cut before the vertical-bound table （縦型になる表の手前で切られる）
  });

  it('charges wrapped vertical rows when the `label: value` line itself wraps', () => {
    // Narrow terminal (20 < minHorizontalWidth 24 for 2 cols) → vertical. Each
    // data cell renders as `label: value`; here that is `Key: vvv…` = 45 chars,
    // wrapping to ceil(45/20)=3 lines PER cell — not 1. So vertical = 3+3 data
    // lines + 2 margin = 8. intro(1)+8 = 9 > budget 7 → cut before the table.
    // The old value-only (or flat one-line-per-cell) charge would be 2+2+2 = 6,
    // giving 1+6 = 7 ≤ 7 and wrongly keeping the table — under-charging a table
    // whose vertical lines wrap, the exact miss that overflows the live frame.
    // 日本語
    // 狭い端末（2 列なら minHorizontalWidth 24 で 20 < 24）→ 縦型。各データセルは `label: value` として
    // 描画され、ここでは `Key: vvv…` = 45 文字なので、セルごとに ceil(45/20) = 3 行に折り返す（1 行ではない）。
    // よって縦型 = 3+3 のデータ行 + マージン 2 = 8。intro(1)+8 = 9 > 予算 7 → 表の手前で切る。
    // 旧来の値だけ（またはセルごとに一律 1 行）の計算だと 2+2+2 = 6 で、1+6 = 7 ≤ 7 となり誤って表を残す —
    // 縦型の行が折り返す表を少なく見積もるという、まさにライブ表示を溢れさせる見落とし。
    const val = 'v'.repeat(40);
    const lines = [
      'intro',
      '| Key | Val |',
      '| --- | --- |',
      `| ${val} | ${val} |`,
    ];
    const { keptLines, clipped } = fitPendingSlice(lines, 20, 7, CLAMP);
    expect(clipped).toBe(true);
    expect(keptLines).toBe(1);
  });

  it('keeps a zero-data-row table horizontal on a narrow terminal (no vertical stub)', () => {
    // Header + separator only (first data row still streaming). TableRenderer
    // keeps the horizontal header box; renderVerticalFormat iterates data rows
    // and would draw nothing. Even though the terminal is narrow (20 < 29), the
    // estimator must charge horizontal chrome (5), not the 2-row vertical stub.
    // intro(1)+5 = 6 > budget 4 → cut before it. Without the dataRows>0 guard it
    // would charge 2, keep the table, and under-count the transient header box.
    // 日本語
    // 見出し + 区切り行だけ（最初のデータ行はまだストリーミング中）。TableRenderer は横型の見出しの枠を
    // 表示したままにする。renderVerticalFormat はデータ行を順に描くので何も描かない。端末が狭くても
    // （20 < 29）、見積もりは 2 行の縦型の切れ端ではなく、横型の装飾分（5）を計上しなければならない。
    // intro(1)+5 = 6 > 予算 4 → 表の手前で切る。dataRows>0 のガードが無いと 2 と計算して表を残し、
    // 一時的に表示される見出しの枠を少なく数えてしまう。
    const lines = ['intro', '| A | B | C | D |', '| - | - | - | - |'];
    const { keptLines, clipped } = fitPendingSlice(lines, 20, 4, CLAMP);
    expect(clipped).toBe(true);
    expect(keptLines).toBe(1);
  });

  it('charges wrapped HORIZONTAL rows when cells wrap within MAX_ROW_LINES', () => {
    // 2 cols at width 40 → minHorizontalWidth 24, so horizontal. perColWidth =
    // floor((40-7-4)/2)=14; a 15-char cell wraps to ceil(15/14)=2 lines, so the
    // data row is 2 rows tall (not 1). horizontal = header(1)+row(2) + chrome(5)
    // = 8. intro(1)+8 = 9 > budget 8 → cut before it. The old flat 2*dataRows+5
    // = 7 charge would give 1+7 = 8 ≤ 8 and wrongly keep it — this guards the
    // per-row wrapped `contentRows` sum against a regression to the flat count.
    // 日本語
    // 幅 40 で 2 列 → minHorizontalWidth 24 なので横型。perColWidth = floor((40-7-4)/2) = 14。
    // 15 文字のセルは ceil(15/14) = 2 行に折り返すので、データ行の高さは 2 行（1 行ではない）。
    // 横型 = 見出し(1) + 行(2) + 装飾(5) = 8。intro(1)+8 = 9 > 予算 8 → 表の手前で切る。
    // 旧来の一律 2*dataRows+5 = 7 の計算だと 1+7 = 8 ≤ 8 で誤って残してしまう — このテストは
    // 行ごとの折り返しを考慮した `contentRows` の合計が一律計算に退行するのを防ぐ。
    const cell = 'c'.repeat(15);
    const lines = [
      'intro',
      '| A | B |',
      '| --- | --- |',
      `| ${cell} | ${cell} |`,
    ];
    const { keptLines, clipped } = fitPendingSlice(lines, 40, 8, CLAMP);
    expect(clipped).toBe(true);
    expect(keptLines).toBe(1);
  });

  it('still uses the shorter horizontal height when wide cells stay within MAX_ROW_LINES', () => {
    // Same wide terminal and shape, but short cells (1 line each) → maxRowLines 1,
    // no vertical fallback → horizontal 4*1 + header + chrome = 13. intro(1)+13 =
    // 14 ≤ budget 30, so the small table is NOT clipped early (guards against
    // over-charging every multi-column table as vertical).
    // 日本語
    // 同じ広い端末・同じ形だが、セルが短い（各 1 行）→ maxRowLines 1 で縦型への切り替えなし →
    // 横型 4*1 + 見出し + 装飾 = 13。intro(1)+13 = 14 ≤ 予算 30 なので、この小さな表は早めに切られない
    // （複数列の表をすべて縦型として過大に見積もってしまうのを防ぐ）。
    const lines = [
      'intro',
      '| A | B | C | D | E | F | G |',
      '| - | - | - | - | - | - | - |',
      ...Array.from({ length: 4 }, () => '| 1 | 2 | 3 | 4 | 5 | 6 | 7 |'),
    ];
    const { clipped } = fitPendingSlice(lines, 80, 30, CLAMP);
    expect(clipped).toBe(false);
  });

  it('anchors the vertical trigger to the first row (a tall LATER row stays horizontal)', () => {
    // Mirrors TableRenderer: the format is decided from the header + FIRST data
    // row only, so a short first row keeps the table horizontal even when a
    // later row wraps past MAX_ROW_LINES. Horizontal height sums every row:
    // header(1)+row1(1)+row2(ceil(180/34)=6) + 1 sep + chrome 5 = 14. intro(1)+14
    // = 15 > budget 12 → clipped. If the trigger looked at all rows it would
    // charge the shorter vertical height (~9) and wrongly keep it.
    // 日本語
    // TableRenderer と同じく、レイアウトは見出し + *最初の*データ行だけで決まる。そのため最初の行が短ければ、
    // 後の行が MAX_ROW_LINES を超えて折り返しても表は横型のまま。横型の高さは全行の合計:
    // 見出し(1)+行1(1)+行2(ceil(180/34)=6) + 区切り 1 + 装飾 5 = 14。intro(1)+14 = 15 > 予算 12 → 切り詰め。
    // もし切り替え判定が全行を見ていたら、より低い縦型の高さ（約 9）で計算して誤って残してしまう。
    // 【補足】ストリーミング中に後から長い行が届いてもレイアウトが途中で切り替わらないようにする設計と思われる【推測】。
    const tall = 'z'.repeat(180);
    const lines = [
      'intro',
      '| A | B |',
      '| - | - |',
      '| x | y |',
      `| ${tall} | y |`,
    ];
    const { keptLines, clipped } = fitPendingSlice(lines, 80, 12, CLAMP);
    expect(clipped).toBe(true);
    expect(keptLines).toBe(1);
  });

  it('accounts for wrapping of non-table lines', () => {
    // Each line is 30 cols at width 10 → 3 rows. Budget 6 → 2 lines fit.
    // 各行は幅 10 で 30 桁 → 3 行分。予算 6 → 2 行まで収まる。
    const lines = Array.from({ length: 5 }, () => 'a'.repeat(30));
    const { keptLines, clipped } = fitPendingSlice(lines, 10, 6, CLAMP);
    expect(clipped).toBe(true);
    expect(keptLines).toBe(2);
  });
});
