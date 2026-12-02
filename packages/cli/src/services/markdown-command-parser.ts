/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Markdown 形式のカスタムスラッシュコマンド定義（フロントマター付き .md）
// を解析する機能を、core（packages/core/src/utils/markdown-command.ts）から再エクスポートするだけの薄い窓口。
// CLI 内のコードは従来どおりこのパスから import できる（FileCommandLoader.ts など）。
// `type MarkdownCommandDef` は型のみの再エクスポート（実行時には消える）。
export {
  MarkdownCommandDefSchema,
  parseMarkdownCommand,
  type MarkdownCommandDef,
} from '@qwen-code/qwen-code-core/utils/markdown-command.js';
