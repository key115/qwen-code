/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Preview hosts can share transcript highlighting without loading the chat UI.
// 日本語: プレビュー用のホストが、チャット UI 全体を読み込まずにトランスクリプトと同じコードハイライトを使えるようにする。
// 【補足】このファイルの役割: パッケージの公開エントリ `@qwen-code/web-shell/code-highlighter`
// （package.json の exports と vite.lib.config.ts のエントリで定義）。実体は
// components/messages/codeHighlighter.ts で、ここはそれを再エクスポートするだけの薄い入口。
export {
  highlightCode,
  type CodeHighlightRequest,
} from './components/messages/codeHighlighter.js';
