// 【補足】このファイルの役割: PDF プレビュー用 Web Worker のエントリポイント。
// pdf.js（pdfjs-dist）の Worker 実装を副作用 import するだけのファイル。
// WorkspacePdfRangePreview.tsx が `import PdfWorker from './pdf-preview.worker?worker&inline'` で
// 取り込み、PDF の解析・描画準備をメインスレッド外で行わせる。legacy ビルドを使うのは
// 【推測】古いブラウザー/実行環境との互換性を優先するため。
// package.json の files 設定で、このファイルの型定義（.d.ts）は配布物から除外されている。
import 'pdfjs-dist/legacy/build/pdf.worker.mjs';
