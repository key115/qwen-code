/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { buildHeatmapData, buildBrailleLineChart } from './asciiCharts.js';

// 【補足】このファイルの役割: ./asciiCharts.ts の単体テスト。
// asciiCharts.ts は /stats 画面（../components/StatsHeatmapView.tsx、StatsActivityTab.tsx など）で
// 使う、ターミナル文字だけで描くグラフのデータを組み立てる。
// - buildHeatmapData(): 日付→値の Map から GitHub の草（コントリビューショングラフ）風の
//   「曜日 7 行 × 週の列」ヒートマップを作る。
// - buildBrailleLineChart(): 日付ごとの値から文字セルの折れ線グラフ（行×列の 2 次元配列）を作る。
// 描画そのもの（Ink コンポーネント）ではなく、描画前のデータ構造を検証している。

describe('buildHeatmapData', () => {
  // 【補足】ヒートマップは「今日」を基準に範囲を決めるため、偽のタイマー（fake timers）で
  // 現在時刻を 2025-06-04 に固定し、実行日によって結果が変わらないようにする。
  // afterEach で実タイマーに戻し、他のテストへ影響させない。
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2025-06-04T12:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】データが空でも曜日分の 7 行（Mon〜Sun、月曜始まり）が必ず生成されることを確認。
  // ラベルは表示幅を揃えるため空白で詰められているので trim() してから比較している。
  // `result.rows[0]!` の `!` は非 null アサーション（「undefined ではない」とコンパイラに伝える TS 構文）。
  it('returns 7 rows for empty data', () => {
    const result = buildHeatmapData({}, 8);
    expect(result.rows).toHaveLength(7);
    expect(result.rows[0]!.label.trim()).toBe('Mon');
    expect(result.rows[6]!.label.trim()).toBe('Sun');
  });

  it('all cells have intensity 0 for empty data', () => {
    const result = buildHeatmapData({}, 8);
    for (const row of result.rows) {
      for (const cell of row.cells) {
        expect(cell.intensity).toBe(0);
      }
    }
  });

  // 【補足】intensity はセルの濃さ（0=データなし、値が大きいほど濃い）。値のある日のセルが
  // 0 より大きい濃さになること＝日付キー（'YYYY-MM-DD'）とセルの対応付けが正しいことを確認する。
  it('assigns non-zero intensity for days with data', () => {
    const data: Record<string, number> = {
      '2025-06-02': 100,
      '2025-06-03': 500,
      '2025-06-04': 1000,
    };
    const result = buildHeatmapData(data, 8);

    const allCells = result.rows.flatMap((r) => r.cells);
    const filled = allCells.filter((c) => c.intensity > 0);
    expect(filled.length).toBeGreaterThanOrEqual(3);
  });

  // 【補足】UI で今日のセルを強調表示するための isToday フラグが、ちょうど 1 セルだけに立つことを確認。
  it('marks today cell with isToday flag', () => {
    const data: Record<string, number> = { '2025-06-04': 100 };
    const result = buildHeatmapData(data, 8);

    const allCells = result.rows.flatMap((r) => r.cells);
    const todayCells = allCells.filter((c) => c.isToday);
    expect(todayCells).toHaveLength(1);
    expect(todayCells[0]!.intensity).toBeGreaterThan(0);
  });

  // 【補足】表示範囲（startDate〜endDate）が 'YYYY-MM-DD' 形式で、開始が終了より前であることを確認。
  it('startDate and endDate are valid date strings', () => {
    const result = buildHeatmapData({}, 8);
    expect(result.startDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(result.endDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(new Date(result.startDate).getTime()).toBeLessThan(
      new Date(result.endDate).getTime(),
    );
  });

  // 【補足】列ラベル（ヒートマップ上部の月名）のうち 3 文字のものが英語の月略称であることを確認。
  it('generates column labels with month names', () => {
    const result = buildHeatmapData({}, 12);
    const monthLabels = result.colLabels.filter((cl) => cl.text.length === 3);
    expect(monthLabels.length).toBeGreaterThan(0);
    const validMonths = [
      'Jan',
      'Feb',
      'Mar',
      'Apr',
      'May',
      'Jun',
      'Jul',
      'Aug',
      'Sep',
      'Oct',
      'Nov',
      'Dec',
    ];
    for (const label of monthLabels) {
      expect(validMonths).toContain(label.text);
    }
  });

  // 【補足】濃さの段階の閾値は固定値ではなくデータの分布から動的に決まる。値がばらついていれば
  // 複数段階の濃さ（intensity の種類が 2 以上）に振り分けられることを確認する。
  it('computes dynamic thresholds from data distribution', () => {
    const data: Record<string, number> = {
      '2025-05-01': 10,
      '2025-05-02': 50,
      '2025-05-03': 100,
      '2025-05-04': 500,
      '2025-05-05': 1000,
    };
    const result = buildHeatmapData(data, 8);

    const allCells = result.rows.flatMap((r) => r.cells);
    const intensities = new Set(allCells.map((c) => c.intensity));
    expect(intensities.size).toBeGreaterThan(1);
  });

  // 【補足】週の途中で範囲が終わっても全行が同じ列数に揃えられる（描画がずれない）ことを確認。
  it('pads all rows to same length', () => {
    const result = buildHeatmapData({}, 8);
    const lengths = result.rows.map((r) => r.cells.length);
    expect(new Set(lengths).size).toBe(1);
  });

  it('totalCols matches cell count per row', () => {
    const result = buildHeatmapData({}, 10);
    expect(result.totalCols).toBe(result.rows[0]!.cells.length);
  });

  // 【補足】第 3 引数 monthOffset は表示期間を何か月過去へずらすか（UI でのページ送り用）。
  // offset=1 のとき終了日が offset=0 より前になることを確認する。
  it('supports monthOffset to shift view backward', () => {
    const data: Record<string, number> = { '2025-04-15': 100 };
    const noOffset = buildHeatmapData(data, 8, 0);
    const withOffset = buildHeatmapData(data, 8, 1);
    expect(new Date(withOffset.endDate).getTime()).toBeLessThan(
      new Date(noOffset.endDate).getTime(),
    );
  });
});

// 【補足】buildBrailleLineChart(data, 幅, 高さ) は折れ線グラフのセル配列を返す。描画できるデータが
// ない場合は null を返し、呼び出し側（UI）はグラフ欄自体を出さない設計。
describe('buildBrailleLineChart', () => {
  it('returns null for empty data', () => {
    const result = buildBrailleLineChart([], 40, 8);
    expect(result).toBeNull();
  });

  // 【補足】全値 0 だと最大値 0 で縦軸スケールが決められない（0 除算になる）ため null になる。
  it('returns null when all values are zero', () => {
    const data = [
      { date: '2025-06-01', value: 0 },
      { date: '2025-06-02', value: 0 },
    ];
    const result = buildBrailleLineChart(data, 40, 8);
    expect(result).toBeNull();
  });

  // 【補足】行数＝指定した高さ、各行の長さ＝指定した幅になること（ターミナル上のレイアウトが崩れない）を確認。
  it('returns correct number of rows', () => {
    const data = [
      { date: '2025-06-01', value: 100 },
      { date: '2025-06-02', value: 200 },
      { date: '2025-06-03', value: 150 },
    ];
    const result = buildBrailleLineChart(data, 40, 8);
    expect(result).not.toBeNull();
    expect(result!.rows).toHaveLength(8);
  });

  it('rows have correct width', () => {
    const data = [
      { date: '2025-06-01', value: 100 },
      { date: '2025-06-02', value: 200 },
    ];
    const chartWidth = 30;
    const result = buildBrailleLineChart(data, chartWidth, 6);
    expect(result).not.toBeNull();
    for (const row of result!.rows) {
      expect(row).toHaveLength(chartWidth);
    }
  });

  // 【補足】peak（縦軸の上限として表示する最大値）がデータの最大値と一致することを確認。
  it('peak equals the maximum value in data', () => {
    const data = [
      { date: '2025-06-01', value: 100 },
      { date: '2025-06-02', value: 500 },
      { date: '2025-06-03', value: 300 },
    ];
    const result = buildBrailleLineChart(data, 40, 8);
    expect(result!.peak).toBe(500);
  });

  // 【補足】実データ点のセルは isDataPoint=true・文字 '*'・filled=true で描かれ、補間線と区別できることを確認。
  it('marks data point cells with isDataPoint', () => {
    const data = [
      { date: '2025-06-01', value: 100 },
      { date: '2025-06-02', value: 200 },
    ];
    const result = buildBrailleLineChart(data, 40, 8);
    const dpCells = result!.rows.flatMap((r) => r.filter((c) => c.isDataPoint));
    expect(dpCells.length).toBeGreaterThan(0);
    for (const cell of dpCells) {
      expect(cell.char).toBe('*');
      expect(cell.filled).toBe(true);
    }
  });

  // 【補足】ブレゼンハムのアルゴリズム（Bresenham line: 格子上に直線を引く古典的手法）で
  // 2 点間が線で埋められ、塗りセルがデータ点の 2 個より多くなることを確認する。
  it('has filled cells between data points (Bresenham line)', () => {
    const data = [
      { date: '2025-06-01', value: 100 },
      { date: '2025-06-02', value: 500 },
    ];
    const result = buildBrailleLineChart(data, 40, 8);
    const filledCells = result!.rows.flatMap((r) => r.filter((c) => c.filled));
    expect(filledCells.length).toBeGreaterThan(2);
  });

  // 【補足】縦軸ラベル（yLabels）は行ごとに 1 つ、横軸ラベル（xLabels）はグラフ幅と同じ長さの
  // 1 本の文字列として生成されることを確認する。
  it('generates yLabels matching row count', () => {
    const data = [
      { date: '2025-06-01', value: 1000 },
      { date: '2025-06-02', value: 2000 },
    ];
    const chartHeight = 6;
    const result = buildBrailleLineChart(data, 40, chartHeight);
    expect(result!.yLabels).toHaveLength(chartHeight);
  });

  it('generates xLabels string', () => {
    const data = [
      { date: '2025-06-01', value: 100 },
      { date: '2025-06-02', value: 200 },
      { date: '2025-06-03', value: 300 },
    ];
    const result = buildBrailleLineChart(data, 40, 8);
    expect(typeof result!.xLabels).toBe('string');
    expect(result!.xLabels.length).toBe(40);
  });

  // 【補足】点が 1 つだけでも（線を引く相手がなくても）例外にならずグラフが返ることを確認。
  it('handles single data point', () => {
    const data = [{ date: '2025-06-01', value: 100 }];
    const result = buildBrailleLineChart(data, 40, 8);
    expect(result).not.toBeNull();
    expect(result!.peak).toBe(100);
  });

  // 【補足】入力が日付順でなくても内部で日付ソートされ、正常にグラフ化されることを確認。
  it('sorts data by date regardless of input order', () => {
    const data = [
      { date: '2025-06-03', value: 300 },
      { date: '2025-06-01', value: 100 },
      { date: '2025-06-02', value: 200 },
    ];
    const result = buildBrailleLineChart(data, 40, 8);
    expect(result).not.toBeNull();
    expect(result!.peak).toBe(300);
  });
});
