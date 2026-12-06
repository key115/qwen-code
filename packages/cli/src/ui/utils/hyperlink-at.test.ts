/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./hyperlink-at.ts のテスト。端末上のクリック可能なリンクは
// OSC 8 エスケープシーケンス（`ESC ] 8 ; パラメータ ; URL 終端子`）で表現される。
// extractUrlFromOsc8Code() はそのシーケンスから URL を取り出し、hyperlinkAtCell() は Ink の描画フレームの
// 指定セル（x, y）にリンクが付いていればその URL を返す。マウスクリック/右クリックメニュー
// （HistoryItemDisplay.tsx・context-menu/ContentMouseController.tsx）でリンクを開くために使われる。
import { describe, it, expect } from 'vitest';
import type { ReadonlyFrame } from 'ink';
import { extractUrlFromOsc8Code, hyperlinkAtCell } from './hyperlink-at.js';

// 【補足】テスト用に Ink の ReadonlyFrame（画面の各セルの文字とスタイルを持つ 2 次元配列）を組み立てる。
// 本物のフレームには他にも多くの情報があるが、hyperlinkAtCell が参照する項目だけを用意し
// `as unknown as ReadonlyFrame` で型を合わせている。
function makeFrame(rows: Array<Array<Partial<FrameCellType>>>): ReadonlyFrame {
  const cells = rows.map((row) =>
    row.map((cell) => ({
      type: 'char' as const,
      value: cell.value ?? 'x',
      fullWidth: cell.fullWidth ?? false,
      styles: cell.styles ?? [],
      selectable: true,
      flowId: null,
    })),
  );
  const width = Math.max(...cells.map((r) => r.length));
  return {
    width,
    height: cells.length,
    cells,
    boundaries: cells.map(() => []),
  } as unknown as ReadonlyFrame;
}

type FrameCellType = ReadonlyFrame['cells'][number][number];

// 【補足】OSC 8 リンク付きのセル。styles の code が開始シーケンス、endCode が終了（URL 空）シーケンス。
function linkCell(url: string): Partial<FrameCellType> {
  return {
    value: 'L',
    styles: [
      { type: 'ansi', code: `\x1b]8;;${url}\x07`, endCode: '\x1b]8;;\x07' },
    ],
  };
}

describe('extractUrlFromOsc8Code', () => {
  it('extracts a BEL-terminated URL', () => {
    expect(extractUrlFromOsc8Code('\x1b]8;;https://example.com/\x07')).toBe(
      'https://example.com/',
    );
  });

  // 【補足】終端子は BEL（\x07）のほか、ST（ESC \）や C1 の ST（\x9c）も使われるので全部受け付ける。
  it('extracts an ST-terminated URL', () => {
    expect(extractUrlFromOsc8Code('\x1b]8;;https://example.com/\x1b\\')).toBe(
      'https://example.com/',
    );
  });

  it('extracts a C1-ST-terminated URL', () => {
    expect(extractUrlFromOsc8Code('\x1b]8;;https://example.com/\x9c')).toBe(
      'https://example.com/',
    );
  });

  // 【補足】`8;` と `;` の間は id=... などのパラメータ欄。URL ではないので読み飛ばす。
  it('skips the OSC 8 parameter section', () => {
    expect(
      extractUrlFromOsc8Code('\x1b]8;id=abc123;https://example.com/\x07'),
    ).toBe('https://example.com/');
  });

  // 【補足】パラメータ欄の後の `;` は URL の一部（クエリ区切りなど）なので切らない。
  it('keeps semicolons inside the URL', () => {
    expect(
      extractUrlFromOsc8Code('\x1b]8;;https://example.com/?a=1;b=2\x07'),
    ).toBe('https://example.com/?a=1;b=2');
  });

  // 【補足】tmux 内では、エスケープシーケンスが DCS パススルー（`ESC P tmux; ... ESC \`）で包まれ、
  // 中の ESC が二重になる。先頭位置に依存せず `]8;` を探すことで、この形式にも対応する。
  it('handles tmux DCS passthrough with doubled ESC', () => {
    expect(
      extractUrlFromOsc8Code(
        '\x1bPtmux;\x1b\x1b]8;;https://example.com/\x07\x1b\\',
      ),
    ).toBe('https://example.com/');
  });

  // 【補足】改行などの制御文字が混入した壊れたシーケンスでも、制御文字の手前で URL を打ち切る。
  // 制御文字を含んだまま URL として扱うと、開く URL が偽装される危険があるため。
  it('terminates the URL at any C0 control, not just the legal terminators', () => {
    expect(
      extractUrlFromOsc8Code('\x1b]8;;https://example.com/\nrest\x07'),
    ).toBe('https://example.com/');
    expect(extractUrlFromOsc8Code('\x1b]8;;https://example.com/\rx\x07')).toBe(
      'https://example.com/',
    );
  });

  // 【補足】URL が空の OSC 8 はリンクの「終了」を意味するので URL なし。
  it('returns undefined for the empty link-close code', () => {
    expect(extractUrlFromOsc8Code('\x1b]8;;\x07')).toBeUndefined();
  });

  it('returns undefined for non-OSC8 codes', () => {
    expect(extractUrlFromOsc8Code('\x1b[31m')).toBeUndefined();
  });
});

describe('hyperlinkAtCell', () => {
  it('returns the URL of a linked cell', () => {
    const frame = makeFrame([[linkCell('https://example.com/')]]);
    expect(hyperlinkAtCell(frame, 0, 0)).toBe('https://example.com/');
  });

  it('returns undefined for an unlinked cell', () => {
    const frame = makeFrame([[{ value: 'a' }]]);
    expect(hyperlinkAtCell(frame, 0, 0)).toBeUndefined();
  });

  // 【補足】フレーム外の座標（マウスが描画領域外など）でも例外を投げず undefined。
  it('returns undefined out of bounds', () => {
    const frame = makeFrame([[linkCell('https://example.com/')]]);
    expect(hyperlinkAtCell(frame, 5, 5)).toBeUndefined();
    expect(hyperlinkAtCell(frame, -1, 0)).toBeUndefined();
  });

  it('handles null/undefined frames', () => {
    expect(hyperlinkAtCell(null, 0, 0)).toBeUndefined();
    expect(hyperlinkAtCell(undefined, 0, 0)).toBeUndefined();
  });

  // 【補足】全角文字（中など）は 2 セル幅で、2 セル目は中身の無い spacer セルになる。
  // 2 セル目をクリックしても、先頭セルのリンクを返すこと。
  it('snaps from a wide-character spacer to the leading cell', () => {
    const frame = makeFrame([
      [
        {
          value: '中',
          fullWidth: true,
          styles: [
            {
              type: 'ansi',
              code: '\x1b]8;;https://example.com/\x07',
              endCode: '\x1b]8;;\x07',
            },
          ],
        },
        { value: '', styles: [] },
      ],
    ]);
    expect(hyperlinkAtCell(frame, 1, 0)).toBe('https://example.com/');
  });
});
