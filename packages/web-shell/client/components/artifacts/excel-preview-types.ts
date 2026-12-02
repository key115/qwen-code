// 【補足】このファイルの役割: Excel（.xlsx）プレビュー機能の共有型と上限値の定義。
// メインスレッド側の SpreadsheetPreview.tsx と、Web Worker 側の excel-preview.worker.ts /
// excel-preview-parser.ts の両方から import される。Worker との postMessage でやり取りする
// メッセージ形（ExcelPreviewRequest / ExcelPreviewResult）もここで定義し、両者の契約を一致させる。
// `import type` は型情報だけを取り込む構文で、コンパイル後の JS には残らない（Java の import と違い実行時に消える）。
import type { CSSProperties } from 'react';

// 【補足】プレビューの安全上限。巨大なファイルや悪意あるファイルでブラウザーが固まる・メモリを
// 使い果たすのを防ぐ。BYTES はファイルサイズ（10 MiB、SpreadsheetPreview.tsx で読み込み前に判定）、
// CELLS は表示セル数（excel-preview-parser.ts の projectExcelSheet で行数を切り詰める）、
// MERGED_CELLS / MERGES は結合セルの総セル数・結合範囲数（parser の installLoadGuard で読み込み中に判定）。
// `100_000` の `_` は数値リテラルの桁区切り（Java の 100_000 と同じ）。
export const MAX_EXCEL_PREVIEW_BYTES = 10 * 1024 * 1024;
export const MAX_EXCEL_PREVIEW_CELLS = 100_000;
export const MAX_EXCEL_PREVIEW_MERGED_CELLS = 100_000;
export const MAX_EXCEL_PREVIEW_MERGES = 10_000;

// 【補足】1 セル分の表示データ。text は書式適用済みの表示文字列、formula は数式（あれば）、
// uncalculated は「数式はあるが計算結果がファイルに保存されていない」ことを示す。
// style は React の CSSProperties（インラインスタイル用オブジェクト）で、太字・色・揃えなどを保持する。
// `formula?: string` の `?` は省略可能プロパティ（値が undefined でもよい）。
export interface ExcelPreviewCell {
  text: string;
  formula?: string;
  uncalculated?: boolean;
  style: CSSProperties;
}

// 【補足】1 シート分のプレビュー。rows は 2 次元配列で、空セル・結合で隠れるセルは null。
// truncated は MAX_EXCEL_PREVIEW_CELLS により行が切り詰められたかどうか。
// merges は結合範囲（0 始まりの行・列インデックス、bottom/right を含む）。
export interface ExcelPreviewSheet {
  name: string;
  rows: (ExcelPreviewCell | null)[][];
  columns: number;
  truncated: boolean;
  merges: { top: number; left: number; bottom: number; right: number }[];
}

// 【補足】ブック読み込み直後に返す概要情報（シート名一覧）。シート本体は必要になった時に個別に要求する。
export interface ExcelPreviewWorkbookInfo {
  sheetNames: string[];
}

// 【補足】メインスレッド → Worker へのメッセージ。判別可能なユニオン型（discriminated union）で、
// `type` の値によって残りのプロパティが決まる（Java の sealed interface + record に近い）。
// - 'load': ファイルの中身（ArrayBuffer）を渡してブックを読み込ませる
// - 'sheet': 読み込み済みブックから index 番目のシートの表示データを要求する
export type ExcelPreviewRequest =
  | { type: 'load'; data: ArrayBuffer }
  | { type: 'sheet'; index: number };

// 【補足】Worker → メインスレッドへの応答。'error' は詳細を持たない（例外内容は UI に出さず、
// 「プレビューできない」表示に落とすため）。
export type ExcelPreviewResult =
  | { type: 'loaded'; workbook: ExcelPreviewWorkbookInfo }
  | { type: 'sheet'; index: number; sheet: ExcelPreviewSheet }
  | { type: 'error' };

// 【補足】0 始まりの列インデックスを Excel の列名（A, B, ..., Z, AA, AB, ...）に変換する。
// 26 進数に似ているが「0 の桁が無い」(bijective base-26) ので、毎回 value - 1 してから 26 で割る。
// 例: index=0 → "A"、index=25 → "Z"、index=26 → "AA"。SpreadsheetPreview.tsx の列見出しで使われる。
export function excelColumnLabel(index: number): string {
  let label = '';
  for (let value = index + 1; value > 0; value = Math.floor((value - 1) / 26)) {
    label = String.fromCharCode(65 + ((value - 1) % 26)) + label;
  }
  return label;
}
