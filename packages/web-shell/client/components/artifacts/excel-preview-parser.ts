// 【補足】このファイルの役割: .xlsx ファイルを ExcelJS で読み込み、プレビュー表示用の軽量なデータ
// （excel-preview-types.ts の ExcelPreviewSheet 等）に変換する。excel-preview.worker.ts（Web Worker）
// から呼ばれ、メインスレッド外で実行される。数値・日付の表示書式の適用には ssf（SheetJS の書式ライブラリ）
// の format() を使う。悪意ある/巨大なブックでメモリを使い果たさないよう、読み込み中に列定義と
// 結合セルを検査する「ロードガード」を ExcelJS の内部 setter に差し込んでいる（installLoadGuard）。
import ExcelJS from 'exceljs';
import { format } from 'ssf';
import type { Cell, CellValue, Row, Worksheet } from 'exceljs';
import {
  MAX_EXCEL_PREVIEW_CELLS,
  MAX_EXCEL_PREVIEW_MERGED_CELLS,
  MAX_EXCEL_PREVIEW_MERGES,
} from './excel-preview-types';
import type {
  ExcelPreviewCell,
  ExcelPreviewSheet,
  ExcelPreviewWorkbookInfo,
} from './excel-preview-types';

// 【補足】ExcelJS の色表現（ARGB 8 桁 or RGB 6 桁の 16 進文字列）を CSS の `#rrggbb` に変換する。
// 末尾 6 桁だけ使うのでアルファ値は無視される。形式が不正なら undefined（色指定なし）。
// テーマ色・インデックス色は argb を持たないため、ここでは扱えない（undefined になる）。
function rgb(argb: string | undefined): string | undefined {
  return argb && /^(?:[\da-f]{2})?[\da-f]{6}$/i.test(argb)
    ? `#${argb.slice(-6)}`
    : undefined;
}

// 【補足】セル値を「Excel で見えるとおりの文字列」に変換する。値の種類ごとの分岐:
// - null/undefined → 空文字、エラー値（#DIV/0! 等）→ そのエラー文字列
// - リッチテキスト → 各部分のテキストを連結、ハイパーリンク → 表示テキストを再帰的に変換
// - 真偽値 → 'TRUE' / 'FALSE'（Excel の表示に合わせる）
// - 数値・日付 → numFmt（セルの表示形式）で整形。Date は Excel のシリアル値（1900 年基準の日数）に戻す:
//   25569 は 1970-01-01 のシリアル値、86400000 は 1 日のミリ秒、1904 年基準のブックなら 1462 日ずらす。
//   書式の適用に失敗したら ISO 文字列/素の数値文字列にフォールバックする。
// - それ以外（文字列）→ そのまま
// `'error' in value` のような in 演算子はプロパティ存在チェックで、TypeScript ではユニオン型の絞り込みにも使われる。
function displayValue(
  value: CellValue,
  numberFormat: string,
  date1904: boolean,
): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object' && 'error' in value) return value.error;
  if (typeof value === 'object' && 'richText' in value)
    return value.richText.map((part) => part.text).join('');
  if (typeof value === 'object' && 'hyperlink' in value)
    return displayValue(value.text, numberFormat, date1904);
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (typeof value === 'number' || value instanceof Date) {
    const numeric =
      value instanceof Date
        ? 25569 + value.getTime() / 86400000 - (date1904 ? 1462 : 0)
        : value;
    try {
      return format(
        numberFormat || (value instanceof Date ? 'yyyy-mm-dd' : 'General'),
        numeric,
        { date1904 },
      );
    } catch {
      return value instanceof Date ? value.toISOString() : String(value);
    }
  }
  return typeof value === 'string' ? value : '';
}

// 【補足】ExcelJS の Cell を ExcelPreviewCell（表示文字列 + 数式 + 簡易スタイル）に変換する。
// スタイルは太字・斜体・文字色・単色塗りつぶしの背景色・水平揃えだけを再現する。
function previewCell(cell: Cell, date1904: boolean): ExcelPreviewCell {
  const formula = cell.formula;
  // ExcelJS's value getter drops falsy formula results, including 0 and false.
  // ExcelJS の value ゲッターは数式の結果が falsy（0 や false を含む）だと捨ててしまう。
  // 【補足】そのため数式セルは cell.result（キャッシュ済みの計算結果）を直接読む。
  const value =
    cell.type === ExcelJS.ValueType.Formula ? cell.result : cell.value;
  const alignment = cell.alignment?.horizontal;
  const fill = cell.fill;
  const color = rgb(cell.font?.color?.argb);
  const backgroundColor =
    fill?.type === 'pattern' && fill.pattern === 'solid'
      ? rgb(fill.fgColor?.argb)
      : undefined;
  // A retained fill needs an explicit foreground; fall back together otherwise.
  // 背景色を残すなら文字色も明示的に必要。そうでなければ両方まとめて既定色に戻す。
  // 【補足】背景だけ指定して文字色が既定のままだと、ダークテーマ等で読めない組み合わせになり得るため。
  // パターン塗り（網掛け等）やテーマ色など再現できない塗りの場合も、両方とも既定色にする。
  const unsupportedColors =
    (!color && !!backgroundColor) ||
    (fill &&
      !(fill.type === 'pattern' && fill.pattern === 'none') &&
      !backgroundColor);
  return {
    text: displayValue(value, cell.numFmt, date1904),
    ...(formula
      ? { formula, uncalculated: value === undefined || value === null }
      : {}),
    style: {
      fontWeight: cell.font?.bold ? 'bold' : undefined,
      fontStyle: cell.font?.italic ? 'italic' : undefined,
      color: unsupportedColors ? undefined : color,
      backgroundColor: unsupportedColors ? undefined : backgroundColor,
      textAlign:
        alignment === 'left' ||
        alignment === 'center' ||
        alignment === 'right' ||
        alignment === 'justify'
          ? alignment
          : undefined,
    },
  };
}

// 【補足】'A1' や '$B$3' 形式のセル番地を 0 始まりの { row, column } に変換する。
// 列名は 26 進（A=1 ... Z=26, AA=27）として数値化する。Excel の上限（1,048,576 行 × 16,384 列 = XFD）を
// 超える番地は不正としてエラーにする（巨大な結合範囲による過大なメモリ確保を防ぐ）。
// `match[1]!` の `!` は非 null アサーション（「ここは必ず値がある」とコンパイラーに伝える）。
function address(value: string): { row: number; column: number } {
  const match = /^\$?([A-Z]+)\$?([1-9]\d*)$/i.exec(value);
  if (!match) throw new Error('Invalid merged cell address.');
  let column = 0;
  for (const character of match[1]!.toUpperCase())
    column = column * 26 + character.charCodeAt(0) - 64;
  const row = Number(match[2]);
  if (row > 1_048_576 || column > 16_384)
    throw new Error('Merged cell address is outside the worksheet.');
  return { row: row - 1, column: column - 1 };
}

// 【補足】読み込み中のブックごとの「結合セル予算」（累計結合セル数と結合範囲数）。
// WeakMap はキー（Workbook）がガベージコレクションされるとエントリも自動で消える Map
// （Java の WeakHashMap に相当）。loadExcelWorkbook() の間だけ登録され、プレビュー用ブックにだけ
// ガードを効かせる目印にもなる。
const mergeBudgets = new WeakMap<
  ExcelJS.Workbook,
  { cells: number; count: number }
>();
let loadGuardInstalled = false;

function installLoadGuard() {
  if (loadGuardInstalled) return;
  // ExcelJS 4.4.0 expands columns before merges in this setter. Validate both
  // before allocation, only for preview workbooks; recheck the hook on upgrades.
  // ExcelJS 4.4.0 はこの setter 内で、結合セルより先に列定義を展開する。メモリ確保の前に両方を検証する。
  // 対象はプレビュー用のブックのみ。ExcelJS をアップグレードしたらこのフックが有効か再確認すること。
  // 【補足】手順: (1) ダミーのワークシートを作ってそのプロトタイプを取得、(2) 'model' プロパティの
  // 元の setter を退避、(3) 検査を挟んだ setter で置き換える（モンキーパッチ）。読み込み時に
  // ExcelJS が worksheet.model = ... を代入する瞬間に、列範囲・結合範囲数・結合セル総数を検査し、
  // 上限を超えたら RangeError を投げて読み込みを中断させる。一度だけ実行（loadGuardInstalled）。
  const prototype = Object.getPrototypeOf(
    new ExcelJS.Workbook().addWorksheet('guard'),
  );
  const descriptor = Object.getOwnPropertyDescriptor(prototype, 'model')!;
  const setModel = descriptor.set!;
  Object.defineProperty(prototype, 'model', {
    ...descriptor,
    set(
      this: Worksheet,
      model: { cols?: { min: number; max: number }[]; mergeCells?: string[] },
    ) {
      const budget = mergeBudgets.get(this.workbook);
      if (budget) {
        for (const column of model.cols ?? []) {
          if (
            !Number.isInteger(column.min) ||
            !Number.isInteger(column.max) ||
            column.min < 1 ||
            column.max < column.min ||
            column.max > 16_384
          )
            throw new RangeError(
              'Column definitions are outside the worksheet.',
            );
        }
        const ranges = model.mergeCells ?? [];
        budget.count += ranges.length;
        if (budget.count > MAX_EXCEL_PREVIEW_MERGES)
          throw new RangeError('Too many merged ranges to preview.');
        for (const range of ranges) {
          const parts = range.split(':');
          if (parts.length > 2) throw new Error('Invalid merged range.');
          const a = address(parts[0]!);
          const b = address(parts[1] ?? parts[0]!);
          budget.cells +=
            (Math.abs(b.row - a.row) + 1) * (Math.abs(b.column - a.column) + 1);
          if (budget.cells > MAX_EXCEL_PREVIEW_MERGED_CELLS)
            throw new RangeError('Merged ranges are too large to preview.');
        }
      }
      setModel.call(this, model);
    },
  });
  loadGuardInstalled = true;
}

// 【補足】ArrayBuffer（ファイルのバイト列）から ExcelJS のブックを読み込む。excel-preview.worker.ts の
// 'load' 要求から呼ばれる。予算を登録してから読み込み、成功・失敗に関わらず finally で予算を外す。
// 上限超過時はロードガードの例外がそのまま呼び出し元へ伝わる（Worker 側で { type: 'error' } になる）。
export async function loadExcelWorkbook(
  data: ArrayBuffer,
): Promise<ExcelJS.Workbook> {
  installLoadGuard();
  const workbook = new ExcelJS.Workbook();
  mergeBudgets.set(workbook, { cells: 0, count: 0 });
  try {
    return await workbook.xlsx.load(data);
  } finally {
    mergeBudgets.delete(workbook);
  }
}

// 【補足】読み込み済みブックの概要（シート名一覧）を返す。Worker の 'loaded' 応答に使われる。
export function getExcelWorkbookInfo(
  workbook: ExcelJS.Workbook,
): ExcelPreviewWorkbookInfo {
  return {
    sheetNames: workbook.worksheets.map((sheet) => sheet.name),
  };
}

// ExcelJS 4.4.0 stores sparse arrays: its public iterators and model getter
// scan every hole up to XFD. Enumerate present entries for preview work instead.
// ExcelJS 4.4.0 は疎な配列（sparse array）で行・セルを保持しており、公開イテレーターや model ゲッターは
// XFD 列までの全ての穴を走査してしまう。プレビュー処理では代わりに実在するエントリだけを列挙する。
// 【補足】_rows / _cells / _merges は ExcelJS の非公開フィールド。型交差（`Worksheet & {...}`）で
// 型に追記して読めるようにしている（ライブラリ更新で壊れ得る点に注意）。
type SparseWorksheet = Worksheet & {
  _rows: (Row & { _cells: (Cell | undefined)[] })[];
  _merges: Record<
    string,
    { top: number; left: number; bottom: number; right: number }
  >;
};

// 【補足】index 番目のシートを ExcelPreviewSheet に変換する（Worker の 'sheet' 要求から呼ばれる）。手順:
// 1. index の範囲を検証する（Worker メッセージ由来の値なので不正値を想定）。
// 2. 実在するセルだけを走査して、値のある最終行と最大列を求める。
// 3. 行数を MAX_EXCEL_PREVIEW_CELLS / 列数 で切り詰め、切り詰めたら truncated=true。
// 4. 各セルを previewCell() で変換。結合範囲内の非先頭セルは null（表示は先頭セルが範囲を占める）。
// 5. 結合範囲を 0 始まりに直し、表示範囲内に始点があるものだけを返す。
export function projectExcelSheet(
  workbook: ExcelJS.Workbook,
  index: number,
): ExcelPreviewSheet {
  if (
    !Number.isInteger(index) ||
    index < 0 ||
    index >= workbook.worksheets.length
  ) {
    throw new RangeError('Worksheet index is outside the preview range.');
  }
  const sheet = workbook.worksheets[index]! as SparseWorksheet;
  // Ignore peripheral formatting-only cells, preserving merged placeholders.
  // 書式だけが設定された周辺のセルは無視するが、結合セルのプレースホルダーは残す。
  // 【補足】値の無い（Null 型の）セルは範囲の計算に含めない。結合で隠れたセルは Merge 型なので数えられる。
  let columns = 0;
  let lastRow = 0;
  for (const row of Object.values(sheet._rows)) {
    if (!row) continue;
    for (const cell of Object.values(row._cells)) {
      if (!cell || cell.type === ExcelJS.ValueType.Null) continue;
      lastRow = Math.max(lastRow, row.number);
      columns = Math.max(columns, Number(cell.col));
    }
  }
  const rowCount =
    columns === 0
      ? 0
      : Math.min(lastRow, Math.floor(MAX_EXCEL_PREVIEW_CELLS / columns));
  return {
    name: sheet.name,
    columns,
    truncated: columns > 0 && lastRow > rowCount,
    rows: Array.from({ length: rowCount }, (_, r) =>
      Array.from({ length: columns }, (_, c) => {
        const cell = sheet.findRow(r + 1)?.findCell(c + 1);
        return cell && cell.type !== ExcelJS.ValueType.Null && !cell.isMerged
          ? previewCell(cell, workbook.properties.date1904)
          : cell?.isMerged && cell.master.address === cell.address
            ? previewCell(cell, workbook.properties.date1904)
            : null;
      }),
    ),
    merges: Object.values(sheet._merges)
      .map((merge) => ({
        top: merge.top - 1,
        left: merge.left - 1,
        bottom: merge.bottom - 1,
        right: merge.right - 1,
      }))
      .filter((merge) => merge.top < rowCount && merge.left < columns),
  };
}
