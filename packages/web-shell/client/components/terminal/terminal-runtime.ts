/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 端末エミュレーター xterm.js 本体・サイズ自動調整アドオン（FitAddon）・
// CSS 文字列をまとめて再エクスポートする「遅延ロード用の入口」。./use-terminal-runtime.ts が
// 動的 import（`import('./terminal-runtime')`）で読み込むことで、端末を開くまで xterm.js を
// 初期バンドルに含めない（コード分割、code splitting）。
// `?inline` は Vite の機能で、CSS ファイルを <link> ではなく文字列としてインポートする
// （Shadow DOM 内などに自前で style 要素として挿入するため）。
export { Terminal } from '@xterm/xterm';
export { FitAddon } from '@xterm/addon-fit';
export { default as styles } from '@xterm/xterm/css/xterm.css?inline';
