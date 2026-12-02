// 【補足】このファイルの役割: Excel プレビュー用の Web Worker のエントリポイント。
// SpreadsheetPreview.tsx が `import ExcelWorker from './excel-preview.worker?worker&inline'`
// （Vite の機能で、Worker をバンドルにインライン化して new できるクラスとして取り込む）で起動する。
// 重い .xlsx の解析（ExcelJS）をメインスレッドから切り離し、UI が固まらないようにするのが目的。
// 型は excel-preview-types.ts、実際の解析は excel-preview-parser.ts に委譲する。
import {
  getExcelWorkbookInfo,
  loadExcelWorkbook,
  projectExcelSheet,
} from './excel-preview-parser';
import type {
  ExcelPreviewRequest,
  ExcelPreviewResult,
} from './excel-preview-types';

// 【補足】最後に読み込んだブックを Worker 内に保持する（'sheet' 要求で再利用するため）。
// `Awaited<ReturnType<typeof loadExcelWorkbook>>` は「loadExcelWorkbook が返す Promise の中身の型」
// を関数シグネチャから導出する型演算（ここでは ExcelJS.Workbook）。
let workbook: Awaited<ReturnType<typeof loadExcelWorkbook>> | undefined;

// 【補足】メインスレッドからの postMessage を受け取るハンドラー。処理手順:
// 1. 'load' なら、まず workbook を undefined に戻してから読み込む（読み込み失敗時に古いブックが
//    残って別ファイルのシートを返してしまうのを防ぐ）。成功したらシート名一覧を返す。
// 2. 'sheet' なら、読み込み済みブックから該当シートを表示用データに変換して返す。
// 3. どんな例外も { type: 'error' } に丸めて返す（詳細は UI に渡さない）。
// 応答は必ず 1 回 postMessage される。
self.onmessage = async (event: MessageEvent<ExcelPreviewRequest>) => {
  let result: ExcelPreviewResult;
  try {
    if (event.data.type === 'load') {
      workbook = undefined;
      workbook = await loadExcelWorkbook(event.data.data);
      result = { type: 'loaded', workbook: getExcelWorkbookInfo(workbook) };
    } else {
      if (!workbook) throw new Error('Workbook is not loaded.');
      result = {
        type: 'sheet',
        index: event.data.index,
        sheet: projectExcelSheet(workbook, event.data.index),
      };
    }
  } catch {
    result = { type: 'error' };
  }
  self.postMessage(result);
};
