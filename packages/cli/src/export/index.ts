/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI パッケージの公開サブパス `@qwen-code/qwen-code/export`
// （packages/cli/package.json の exports "./export"）の入口。
// 実装本体は packages/cli/src/ui/utils/export/index.ts にあり、ここではセッションのエクスポート
// （HTML / JSON / JSONL / Markdown 形式への変換、メタデータ収集、ファイル名生成）に必要な関数と型だけを
// 選んで再エクスポートする。
// 主な利用者: packages/vscode-ide-companion/src/services/sessionExportService.ts
// （VS Code 拡張から CLI と同じ形式でセッションを書き出すため）。
// `type ExportMessage` のように type 修飾子付きの指定は型だけのエクスポートで、実行時の JS には残らない。
export {
  collectSessionData,
  collectSessionMetadata,
  generateExportFilename,
  normalizeSessionData,
  toHtml,
  toJson,
  toJsonl,
  toMarkdown,
  type ExportMessage,
  type ExportSessionData,
} from '../ui/utils/export/index.js';
