/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import ReactDOM from 'react-dom/client';
import { EmbeddedApp } from './EmbeddedApp.js';
import { initializeWebviewLogger } from './hooks/useVSCode.js';

// 【補足】このファイルの役割:
// - Webview（VS Code 内に表示されるチャット画面）のエントリーポイント。ビルドで dist/webview.js になり、
//   providers/WebViewContent.ts が生成する HTML の <script> から読み込まれる。
// - 起動時に console 出力の転送を設定し、HTML 内の <div id="root"> に React アプリ（EmbeddedApp）を描画する。
// - Java でいえば main() に相当する。import 時に上から順に実行される（ESM のトップレベルコード）。

initializeWebviewLogger();

const container = document.getElementById('root');
if (container) {
  const root = ReactDOM.createRoot(container);
  root.render(<EmbeddedApp />);
}
