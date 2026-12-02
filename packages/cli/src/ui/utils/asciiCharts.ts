/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 統計ダイアログ（/stats）で使う端末向けの文字グラフのデータを作る純粋関数群。
// - buildHeatmapData(): 日別の使用量から GitHub の草（contribution graph）風の 7 行 × 週数列のヒートマップ
//   （呼び出し元: packages/cli/src/ui/components/StatsHeatmapView.tsx）
// - buildBrailleLineChart(): 点字（Braille）文字を使った折れ線グラフ
//   （呼び出し元: packages/cli/src/ui/components/StatsActivityTab.tsx）
// どちらも色や Ink の要素は作らず、セルの文字と濃さ・ラベルなどのデータだけを返す（描画は呼び出し側）。
// 日付キーは 'YYYY-MM-DD' 形式（../../services/insight/dates.js の dayKey/parseDayKey、ローカル時刻基準）。
import { dayKey, parseDayKey } from '../../services/insight/dates.js';

// 【補足】ヒートマップのセルの文字（各 2 桁幅）。濃さ 0（使用なし）は '··'、1〜4 は空白で、
// 呼び出し側（StatsHeatmapView.tsx）が背景色で濃さを表す。`as const` は読み取り専用のタプル型にする指定。
const HEATMAP_CHARS = ['··', '  ', '  ', '  ', '  '] as const;
export const MONTH_LABELS = [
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
// 【補足】行（曜日、月曜始まり）の見出し。読みやすさのため 1 行おきにだけ表示する。
const DAY_LABELS = ['Mon', '', 'Wed', '', 'Fri', '', 'Sun'] as const;

// 【補足】月番号（0〜11、JS の Date.getMonth() と同じ 0 始まり）から月名を得る。
function getMonthLabel(month: number): string {
  return MONTH_LABELS[month]!;
}

// 【補足】濃さの段階。数値リテラルのユニオン型で、0〜4 以外の値を型レベルで禁止する
// （Java の enum に近いが、実体はただの number）。
export type HeatmapIntensity = 0 | 1 | 2 | 3 | 4;

// 【補足】ヒートマップの 1 マス（1 日）。isToday は今日のセル（呼び出し側で下線を付ける）。
export interface HeatmapCell {
  char: string;
  intensity: HeatmapIntensity;
  isToday?: boolean;
}

// 【補足】1 行（1 曜日分）。label は曜日の見出し（4 桁に右側を空白で埋めたもの）。
export interface HeatmapRow {
  label: string;
  cells: HeatmapCell[];
}

// 【補足】列（週）の上に置くラベル。col は列番号、text は月名か日付の数字。
export interface HeatmapColLabel {
  col: number;
  text: string;
}

// 【補足】buildHeatmapData() の戻り値。startDate/endDate は表示範囲（'YYYY-MM-DD'）、totalCols は列数。
export interface HeatmapData {
  colLabels: HeatmapColLabel[];
  totalCols: number;
  startDate: string;
  endDate: string;
  rows: HeatmapRow[];
}

// 【補足】件数をしきい値（4 つ）で 0〜4 の濃さに変換する。0 件は必ず 0。
function intensityLevel(
  count: number,
  thresholds: [number, number, number, number],
): HeatmapIntensity {
  if (count === 0) return 0;
  if (count <= thresholds[0]) return 1;
  if (count <= thresholds[1]) return 2;
  if (count <= thresholds[2]) return 3;
  return 4;
}

// 【補足】0 より大きい値を昇順に並べ、25/50/75/90 パーセンタイルをしきい値にする。
// 利用量の絶対値ではなく分布で段階を決めるので、利用量の多い人も少ない人も濃淡が均等に出る。
// データが無ければ固定値 [1, 2, 4, 8] を使う。
function computeThresholds(
  data: Record<string, number>,
): [number, number, number, number] {
  const values = Object.values(data)
    .filter((v) => v > 0)
    .sort((a, b) => a - b);
  if (values.length === 0) return [1, 2, 4, 8];
  const p = (pct: number) =>
    values[Math.floor(values.length * pct)] || values[values.length - 1]!;
  return [p(0.25), p(0.5), p(0.75), p(0.9)];
}

// 【補足】ヒートマップのデータを作る。
// - data: 'YYYY-MM-DD' → 件数（トークン数など）のマップ
// - weeks: 表示する週数（列数の目安）
// - monthOffset: 何か月さかのぼって表示するか（0 = 最新）
// 手順:
//   1. 終了日を決める（今日と最新データ日の遅いほう。monthOffset があればその月の末日）。
//   2. 終了日から weeks 週ぶん戻った日を、次の月曜日にそろえて開始日とする。
//   3. 開始日から終了日まで 1 日ずつ進め、曜日の行（月曜=0 … 日曜=6）にセルを追加する。
//      月曜日ごとに列番号を進め、その列の月曜日の日付を colMondays に記録する。
//   4. colMondays から列ラベル（月名と日付）を重ならないよう配置する。
//   5. 行ごとのセル数をそろえて返す。
export function buildHeatmapData(
  data: Record<string, number>,
  weeks: number = 52,
  monthOffset: number = 0,
): HeatmapData {
  const now = new Date();
  now.setHours(0, 0, 0, 0);

  // Use the later of today or latest data date as the end reference
  // 今日と、データ上の最新の日付のうち遅いほうを終了日の基準にする
  const dataKeys = Object.keys(data)
    .filter((k) => data[k]! > 0)
    .sort();
  let endDate = new Date(now);
  if (dataKeys.length > 0) {
    // parseDayKey yields local midnight directly — `new Date(key)` parsed
    // as UTC midnight, which shifted to the previous local day for
    // negative-offset viewers (#6835).
    //
    // 日本語
    // parseDayKey は直接ローカル時刻の午前 0 時を返す。`new Date(key)` は UTC の午前 0 時として解釈され、
    // UTC より遅れたタイムゾーン（負のオフセット）の利用者ではローカルの前日にずれていた（#6835）。
    const latest = parseDayKey(dataKeys[dataKeys.length - 1]!);
    if (latest.getTime() > endDate.getTime()) endDate = latest;
  }

  // Shift endDate back by monthOffset months
  // 終了日を monthOffset か月前に移す
  // 【補足】先に 1 日にしてから月を引く（31 日などで月があふれるのを防ぐ）。最後の
  // setMonth(翌月, 0) は「翌月の 0 日 = その月の末日」を意味する JS の Date の慣用句。
  if (monthOffset > 0) {
    endDate.setDate(1);
    endDate.setMonth(endDate.getMonth() - monthOffset);
    endDate.setMonth(endDate.getMonth() + 1, 0);
  }

  // 【補足】getDay() は日曜=0〜土曜=6。月曜始まりに換算したオフセット（月=0 … 日=6）を求め、
  // 最後の週の端数も含めて表示日数を計算する。開始日はその後、次の月曜日（当日が月曜ならそのまま）へ進める。
  const endDay = endDate.getDay();
  const endOffset = endDay === 0 ? 6 : endDay - 1;
  const totalDays = weeks * 7 + endOffset + 1;

  const startDate = new Date(endDate);
  startDate.setDate(startDate.getDate() - totalDays + 1);
  const startDay = startDate.getDay();
  const mondayOffset = startDay === 0 ? 1 : startDay === 1 ? 0 : 8 - startDay;
  startDate.setDate(startDate.getDate() + mondayOffset);

  const thresholds = computeThresholds(data);

  const grid: HeatmapCell[][] = [];
  for (let row = 0; row < 7; row++) {
    grid.push([]);
  }

  let col = 0;
  const colMondays: Array<{ col: number; date: Date }> = [];

  const todayKey = dayKey(new Date());
  const cursor = new Date(startDate);
  while (cursor <= endDate) {
    const dayOfWeek = cursor.getDay();
    const row = dayOfWeek === 0 ? 6 : dayOfWeek - 1;
    const key = dayKey(cursor);
    const count = data[key] || 0;
    const level = intensityLevel(count, thresholds);
    const isToday = key === todayKey;
    grid[row]!.push({ char: HEATMAP_CHARS[level]!, intensity: level, isToday });

    if (dayOfWeek === 1) {
      colMondays.push({ col, date: new Date(cursor) });
      col++;
    }

    cursor.setDate(cursor.getDate() + 1);
  }

  // Build colLabels: month names at month boundaries, day numbers in between
  // Rules:
  //   - Month label (e.g. "Sep") occupies 2 cols (4 chars), left-aligned
  //   - Day number (e.g. "15") occupies 1 col (2 chars), left-aligned
  //   - At least 1 empty col gap between any labels
  //   - At least 1 empty col gap after month label before first day
  //   - At least 1 empty col gap before next month label
  //
  // 日本語
  // colLabels を組み立てる: 月の境目に月名、その間に日付の数字を置く
  // 規則:
  //   - 月名（例: "Sep"）は 2 列（4 文字）を占め、左寄せ
  //   - 日付の数字（例: "15"）は 1 列（2 文字）を占め、左寄せ
  //   - どのラベルの間にも最低 1 列の空きを入れる
  //   - 月名の後、最初の日付までに最低 1 列の空きを入れる
  //   - 次の月名の前に最低 1 列の空きを入れる
  // 【補足】occupied はラベルが使用済みの列番号の集合（Set。Java の HashSet に相当）。
  const colLabels: HeatmapColLabel[] = [];
  const occupied = new Set<number>();
  let prevMonth = -1;

  // Pass 1: place month labels
  // 第 1 段階: 月名を配置する（月が変わった最初の月曜日の列）
  for (const cm of colMondays) {
    const month = cm.date.getMonth();
    if (month !== prevMonth) {
      colLabels.push({ col: cm.col, text: getMonthLabel(month) });
      occupied.add(cm.col);
      occupied.add(cm.col + 1);
      prevMonth = month;
    }
  }

  // Handle first month if started mid-week
  // 週の途中から始まった場合の最初の月を扱う
  // 【補足】列 0 にまだ月名が無く、かつ開始日の月名が最初のラベルと異なるなら、列 0 に開始日の月名を追加する。
  if (colLabels.length === 0 || colLabels[0]!.col > 0) {
    const firstMonth = startDate.getMonth();
    const label = getMonthLabel(firstMonth);
    if (colLabels.length === 0 || colLabels[0]!.text !== label) {
      colLabels.unshift({ col: 0, text: label });
      occupied.add(0);
      occupied.add(1);
    }
  }

  // Build set of month-label columns for gap checks
  // 空き列の確認用に、月名のある列の集合を作る
  const monthCols = new Set(colLabels.map((cl) => cl.col));

  // Pass 2: fill day numbers in gaps
  // Month label at col C occupies C and C+1. First day can go at C+3 (2 col gap).
  // Between days, leave at least 1 empty col gap.
  //
  // 日本語
  // 第 2 段階: 空いている所に日付の数字を埋める
  // 列 C の月名は C と C+1 を占める。最初の日付は C+3 に置ける（2 列の間隔）。
  // 日付どうしの間には最低 1 列の空きを残す。
  // 【注意: 実装との差異】C と C+1 が月名なので C+3 に置くと空き列は C+2 の 1 列だけであり、
  // 「2 列の間隔（2 col gap）」という表現は空き列数としては合わない（上の規則「最低 1 列の空き」とは一致する）。
  // 【補足】nextAvail は次に日付を置ける最小の列番号。
  let nextAvail = 0;
  for (const cm of colMondays) {
    if (occupied.has(cm.col)) {
      if (monthCols.has(cm.col)) nextAvail = cm.col + 3;
      continue;
    }
    if (cm.col < nextAvail) continue;
    // Don't place right before or 1 col before a month label
    // 月名の直前（1 列手前）には置かない
    const nextMonth = [...monthCols].find((mc) => mc > cm.col);
    if (nextMonth !== undefined && nextMonth - cm.col <= 1) continue;
    colLabels.push({ col: cm.col, text: String(cm.date.getDate()) });
    occupied.add(cm.col);
    nextAvail = cm.col + 2;
  }

  colLabels.sort((a, b) => a.col - b.col);

  // 【補足】曜日によってセル数が 1 つ少ない行がある（最終週が途中で終わる、開始週が月曜から始まる等）ので、
  // 足りない行の末尾を空白セルで埋めて全行の長さをそろえる。
  const labelWidth = 4;
  const maxCells = Math.max(...grid.map((r) => r.length));
  for (const row of grid) {
    while (row.length < maxCells) {
      row.push({ char: '  ', intensity: 0 });
    }
  }

  const rows: HeatmapRow[] = [];
  for (let row = 0; row < 7; row++) {
    rows.push({
      label: (DAY_LABELS[row] || '').padEnd(labelWidth),
      cells: grid[row]!,
    });
  }

  return {
    colLabels,
    totalCols: maxCells,
    startDate: dayKey(startDate),
    endDate: dayKey(endDate),
    rows,
  };
}

// 【補足】折れ線グラフの 1 データ点。date は 'YYYY-MM-DD'、value は値。
export interface LineChartPoint {
  date: string;
  value: number;
}

// 【補足】折れ線グラフの 1 文字分。filled は何か描かれているか、isDataPoint はデータ点そのものを含むか
// （データ点のセルは点字ではなく '*' で表示する）。
export interface BrailleLineCell {
  char: string;
  filled: boolean;
  isDataPoint?: boolean;
}

export interface BrailleLineResult {
  rows: BrailleLineCell[][]; // rows[0] = top row （rows[0] が最上段）
  yLabels: string[]; // one label per row, right-aligned （行ごとに 1 つのラベル。右寄せ）
  xLabels: string; // date axis string （日付軸の文字列）
  // 【補足】データの最大値（y 軸の上端）。
  peak: number;
}

// 【補足】軸の数値を短く表示する（1,500,000 → "1.5m"、12,345 → "12k"）。
function fmtAxisValue(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}m`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(0)}k`;
  return `${n}`;
}

export function buildBrailleLineChart(
  data: LineChartPoint[],
  chartWidth: number,
  chartHeight: number = 8,
): BrailleLineResult | null {
  if (data.length === 0) return null;

  // 【補足】点字文字（U+2800〜U+28FF）は 1 文字が 横 2 × 縦 4 の 8 ドットを持つ。これを 1 ドット = 1 ピクセル
  // とみなすと、文字単位の 2 倍 × 4 倍の解像度で線を描ける。
  // 手順:
  //   1. ピクセル格子（pixelH × pixelW の真偽値）を用意する。
  //   2. 各データ点を x は等間隔、y は peak を基準に正規化してピクセル座標へ写す（値 0 は最下段）。
  //   3. 隣り合う点をブレゼンハムのアルゴリズム（Bresenham's line algorithm）で直線で結ぶ。
  //   4. 2×4 ピクセルごとにビットを立てて点字文字に変換する。
  //   5. y 軸ラベルと、重ならないよう間引いた x 軸（日付）ラベルを作る。
  // 戻り値 null はデータが無いか、すべて 0 の場合（グラフにしない）。
  const pixelW = chartWidth * 2;
  const pixelH = chartHeight * 4;

  const sorted = [...data].sort((a, b) => a.date.localeCompare(b.date));

  const peak = Math.max(...sorted.map((p) => p.value));
  if (peak === 0) return null;

  const pixels: boolean[][] = [];
  for (let y = 0; y < pixelH; y++) {
    pixels.push(new Array(pixelW).fill(false) as boolean[]);
  }

  const mappedPoints: Array<{ px: number; py: number }> = sorted.map((p, i) => {
    const px =
      sorted.length === 1
        ? Math.floor(pixelW / 2)
        : Math.round((i / (sorted.length - 1)) * (pixelW - 1));
    // 【補足】値 0 は最下段（pixelH - 1）、0 より大きい値は最下段を避けて pixelH - 2 以上に置く。
    // こうすると、小さな値でも 0 と見分けられる【推測】。
    let py: number;
    if (p.value === 0) {
      py = pixelH - 1;
    } else {
      const normalized = p.value / peak;
      py = Math.min(pixelH - 2, Math.floor((1 - normalized) * (pixelH - 1)));
    }
    return { px, py };
  });

  // Bresenham's line between consecutive mapped points
  // 連続する点の間をブレゼンハムのアルゴリズムで直線として結ぶ
  // 【補足】整数演算だけで直線上のピクセルを順にたどる古典的なアルゴリズム。err は理想の直線からの誤差を
  // 表し、その符号で x と y のどちらを（または両方を）1 ずつ進めるか決める。
  for (let i = 0; i < mappedPoints.length; i++) {
    const { px, py } = mappedPoints[i]!;
    if (py >= 0 && py < pixelH && px >= 0 && px < pixelW) {
      pixels[py]![px] = true;
    }

    if (i > 0) {
      const { px: x0, py: y0 } = mappedPoints[i - 1]!;
      const x1 = px;
      const y1 = py;
      const dx = Math.abs(x1 - x0);
      const dy = -Math.abs(y1 - y0);
      const sx = x0 < x1 ? 1 : -1;
      const sy = y0 < y1 ? 1 : -1;
      let err = dx + dy;
      let cx = x0;
      let cy = y0;
      while (true) {
        if (cx >= 0 && cx < pixelW && cy >= 0 && cy < pixelH) {
          pixels[cy]![cx] = true;
        }
        if (cx === x1 && cy === y1) break;
        const e2 = 2 * err;
        if (e2 >= dy) {
          err += dy;
          cx += sx;
        }
        if (e2 <= dx) {
          err += dx;
          cy += sy;
        }
      }
    }
  }

  // 【補足】データ点を含む文字セルの位置を "列,行" 形式の文字列で記録する（Set のキーにするため）。
  const dataPointCells = new Set<string>();
  for (const mp of mappedPoints) {
    const cc = Math.floor(mp.px / 2);
    const cr = Math.floor(mp.py / 4);
    dataPointCells.add(`${cc},${cr}`);
  }

  // 【補足】DOT_BITS[行][列] は点字セル内の各ドットに対応するビット（Unicode の点字のドット番号に準拠）。
  // 左列は上から 1,2,3,7 番（0x01,0x02,0x04,0x40）、右列は 4,5,6,8 番（0x08,0x10,0x20,0x80）。
  // 立てたビットの合計を 0x2800 に足すと、その形の点字文字になる。
  const rows: BrailleLineCell[][] = [];
  const DOT_BITS = [
    [0x01, 0x08],
    [0x02, 0x10],
    [0x04, 0x20],
    [0x40, 0x80],
  ];

  for (let charRow = 0; charRow < chartHeight; charRow++) {
    const row: BrailleLineCell[] = [];
    for (let charCol = 0; charCol < chartWidth; charCol++) {
      let bits = 0;
      for (let dr = 0; dr < 4; dr++) {
        const py = charRow * 4 + dr;
        if (py >= pixelH) continue;
        for (let dc = 0; dc < 2; dc++) {
          const px = charCol * 2 + dc;
          if (px < pixelW && pixels[py]![px]) {
            bits |= DOT_BITS[dr]![dc]!;
          }
        }
      }
      const isDP = dataPointCells.has(`${charCol},${charRow}`);
      row.push({
        char: isDP ? '*' : String.fromCharCode(0x2800 + bits),
        filled: bits !== 0 || isDP,
        isDataPoint: isDP,
      });
    }
    rows.push(row);
  }

  // 【補足】y 軸ラベルは上段が peak、最下段が 0 になるよう線形に割り振る。
  // 【推測】chartHeight が 1 だと (chartHeight - 1) が 0 となり割り算の結果が NaN になる
  // （呼び出し元 StatsActivityTab.tsx は 8 を渡しているので実際には起きない）。
  const yLabels: string[] = [];
  for (let r = 0; r < chartHeight; r++) {
    const fraction = 1 - r / (chartHeight - 1);
    const value = Math.round(peak * fraction);
    yLabels.push(fmtAxisValue(value));
  }

  // X-axis: place a label at each data point's character column,
  // skipping when labels would be closer than 3 characters apart.
  //
  // 日本語
  // x 軸: 各データ点の文字列（列）の位置に日付の数字を置く。
  // ラベル同士が近すぎる（3 文字未満の間隔になる）場合は省略する。
  // 【補足】実際の判定は「前のラベルの後に最低 1 文字の空白を空ける」こと（nextAllowed = 開始位置 + 文字数 + 1）。
  // 2 桁の日付なら開始位置どうしが 3 文字以上離れることになる。
  // 日付文字列に 'T00:00:00' を付けるとローカル時刻として解釈されるので、日付がずれない。
  const xChars: string[] = new Array(chartWidth).fill(' ');
  let nextAllowed = 0;
  for (let di = 0; di < mappedPoints.length; di++) {
    const cc = Math.floor(mappedPoints[di]!.px / 2);
    if (cc < nextAllowed || cc >= chartWidth) continue;
    const day = String(new Date(sorted[di]!.date + 'T00:00:00').getDate());
    if (cc + day.length > chartWidth) continue;
    for (let k = 0; k < day.length; k++) xChars[cc + k] = day[k]!;
    nextAllowed = cc + day.length + 1;
  }
  const xLabels = xChars.join('');

  return { rows, yLabels, xLabels, peak };
}
