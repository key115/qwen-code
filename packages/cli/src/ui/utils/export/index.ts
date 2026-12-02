/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッションエクスポート機能（/export コマンド等）の公開窓口
// （バレルファイル: 複数モジュールの export をまとめて再エクスポートする index）。
// 収集（collect）→ 正規化（normalize）→ 各形式（Markdown / HTML / JSON / JSONL）への変換、
// という流れの各関数をここから import できる。
// 主な利用元: packages/cli/src/ui/commands/exportCommand.ts（動的 import）、
// packages/cli/src/export/index.ts、packages/cli/src/serve/server/session-export.ts など。
// 【補足】`export type { ... }` は型のみの再エクスポートで、コンパイル後の JS には残らない
// （verbatimModuleSyntax 有効時は型を値として再エクスポートできないため必須）。
export type {
  ExportConfig,
  ExportMessage,
  ExportMessageAuthor,
  ExportSessionData,
} from './types.js';
export { collectSessionData, collectSessionMetadata } from './collect.js';
export { normalizeSessionData } from './normalize.js';
export { toMarkdown } from './formatters/markdown.js';
export {
  toHtml,
  injectDocumentIntoHtmlTemplate,
  renderExportTranscriptDocumentToHtml,
} from './formatters/html.js';
export { toJson } from './formatters/json.js';
export { toJsonl } from './formatters/jsonl.js';
export { generateExportFilename } from './utils.js';
export {
  EXPORT_TRANSCRIPT_LIMITS_V1,
  ExportTranscriptDocumentError,
  assertExportTranscriptDocumentV1,
  assertExportTranscriptDocumentV2,
  createExportTranscriptDocumentV1,
  createExportTranscriptDocumentV2,
  type CreateExportTranscriptDocumentOptions,
  type ExportMetadataPresentationV1,
  type ExportTranscriptAuthorV1,
  type ExportTranscriptBlockV1,
  type ExportTranscriptBlockV2,
  type ExportTranscriptDiagnosticV1,
  type ExportTranscriptDocumentV1,
  type ExportTranscriptDocumentV2,
} from './export-transcript-document.js';
