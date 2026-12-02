// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { followRangeFromRows } from './TranscriptViewport';

// 【補足】このファイルの役割: TranscriptViewport.tsx の純粋関数 followRangeFromRows() の単体テスト。
// この関数は、トランスクリプトの各行の座標（top/bottom）とターン番号（ordinal）から、
// 画面に見えているターンの範囲（start〜end）と「今読んでいるターン」（current）を求める。
// 結果は client/components/DaemonTranscriptViewport.tsx のターンナビゲーションのハイライトに使われる。
// 読書位置ラインは「ビューポート上端から高さの 1/3」の位置。
describe('followRangeFromRows', () => {
  // 【補足】ターン番号を持つ行が 1 つも無ければ判断できないので undefined。
  it('returns undefined when no row maps to a turn', () => {
    expect(
      followRangeFromRows([{ top: 0, bottom: 10 }], 0, 100),
    ).toBeUndefined();
  });

  // 【補足】表示範囲 0〜300 なら読書位置ラインは 100。top <= 100 の最後の行（ordinal 4）が current、
  // 見えている全行の最小・最大が start=3 / end=5 になる。
  it('highlights the turn owning the row above the reading line', () => {
    const rows = [
      { top: 0, bottom: 100, ordinal: 3 },
      { top: 100, bottom: 200, ordinal: 4 },
      { top: 200, bottom: 300, ordinal: 5 },
    ];
    expect(followRangeFromRows(rows, 0, 300)).toEqual({
      start: 3,
      end: 5,
      current: 4,
    });
  });

  // 【補足】スクロールの両端で最初・最後のターンが current になれること（ラインを中央でなく
  // 1/3 の位置に置く設計の効果）。先頭側はライン 100 で ordinal 0、末尾側（200〜400）は
  // ライン 266 で top=200 の ordinal 9 が選ばれる。
  it('reaches the first and last turns at the scroll extremes', () => {
    expect(
      followRangeFromRows(
        [
          { top: 0, bottom: 120, ordinal: 0 },
          { top: 120, bottom: 240, ordinal: 1 },
        ],
        0,
        300,
      )?.current,
    ).toBe(0);
    expect(
      followRangeFromRows(
        [
          { top: 0, bottom: 200, ordinal: 8 },
          { top: 200, bottom: 400, ordinal: 9 },
        ],
        200,
        400,
      )?.current,
    ).toBe(9);
  });

  // 【補足】ターン番号を持たない行（アシスタント出力やツールカード）は直前の対応付き行のターンを
  // 引き継ぐ。ライン 100 にかかる 2 行目は ordinal 7 扱いとなり、current=7。
  it('propagates a turn across its unmapped rows', () => {
    const rows = [
      { top: 0, bottom: 50, ordinal: 7 },
      { top: 50, bottom: 250 },
      { top: 250, bottom: 300, ordinal: 8 },
    ];
    expect(followRangeFromRows(rows, 0, 300)).toEqual({
      start: 7,
      end: 8,
      current: 7,
    });
  });

  // 【補足】最初の対応付き行より上の行は「その 1 つ前のターン」（12 → 11）に属する。
  // 最初が 0 の場合は -1 にならず 0 に丸められる（Math.max(0, ...)）。
  it('assigns rows above the first mapped row to the previous turn, clamped at zero', () => {
    const rows = [
      { top: 0, bottom: 50 },
      { top: 50, bottom: 100, ordinal: 12 },
    ];
    expect(followRangeFromRows(rows, 0, 100)).toEqual({
      start: 11,
      end: 12,
      current: 11,
    });
    const clamped = followRangeFromRows(
      [
        { top: 0, bottom: 50 },
        { top: 50, bottom: 100, ordinal: 0 },
      ],
      0,
      100,
    );
    expect(clamped?.start).toBe(0);
  });

  // 【補足】画面外（上方）の行は範囲計算には含めないが、ターン番号の引き継ぎ元としては使う。
  // 2 行目は画面外の ordinal 30 を引き継ぐので、start=30・current=30 になる。
  it('uses off-viewport rows for inheritance but not for the range', () => {
    const rows = [
      { top: -200, bottom: -100, ordinal: 30 },
      { top: 0, bottom: 100 },
      { top: 100, bottom: 200, ordinal: 31 },
    ];
    expect(followRangeFromRows(rows, 0, 200)).toEqual({
      start: 30,
      end: 31,
      current: 30,
    });
  });
});
