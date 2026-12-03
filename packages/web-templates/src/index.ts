/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: @qwen-code/web-templates パッケージの公開エントリ。
// ビルド時（packages/web-templates/build.mjs）に生成される generated/ 配下の
// 「文字列化された HTML/JS/CSS テンプレート」を再エクスポートする。
// - INSIGHT_JS / INSIGHT_CSS: packages/cli/src/services/insight/generators/TemplateRenderer.ts が
//   インサイト（利用状況レポート）HTML を組み立てるのに使う。
// - EXPORT_TRANSCRIPT_*: packages/cli/src/ui/utils/export/formatters/html.ts が
//   会話ログ（トランスクリプト）を単一 HTML ファイルとしてエクスポートするのに使う。
// `as` による別名エクスポートは、生成側の名前 DOCUMENT_HTML_TEMPLATE を外部向けの名前に変えている。
export { INSIGHT_JS, INSIGHT_CSS } from './generated/insightTemplate.js';

export {
  DOCUMENT_HTML_TEMPLATE as EXPORT_TRANSCRIPT_HTML_TEMPLATE,
  EXPORT_TRANSCRIPT_DOCUMENT_MAX_SCHEMA_VERSION,
  EXPORT_TRANSCRIPT_RENDERER_LIMITS,
  EXPORT_TRANSCRIPT_RENDERER_VERSION,
} from './generated/exportTranscriptDocumentTemplate.js';
