/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as vscode from 'vscode';
import { escapeHtml } from '../utils/webviewUtils.js';

// 【補足】このファイルの役割:
// - チャット画面を表示する Webview に設定する HTML 文字列を生成する。
// - providers/WebViewProvider.ts で `webview.html = WebViewContent.generate(...)` として使われる
//   （サイドバー接続時、エディタータブ作成時、パネル復元時など）。
// - HTML は空の <div id="root"> と、React アプリ本体 dist/webview.js（webview/index.tsx のビルド結果）を
//   読み込む <script> だけで構成され、画面の中身は React が描画する。
// - Content Security Policy（CSP: ブラウザに許可する通信先・読み込み元を宣言するセキュリティ機構）で、
//   スクリプトの読み込み元や通信先（ローカルのデーモン）を絞り込む。

/** Anything that exposes a `.webview` property (WebviewPanel, WebviewView, etc.) （`.webview` プロパティを持つもの全般。WebviewPanel、WebviewView など） */
type WebviewHost = vscode.Webview | { webview: vscode.Webview };

/**
 * WebView HTML Content Generator
 * Responsible for generating the HTML content of the WebView
 *
 * 日本語
 * WebView の HTML コンテンツ生成器。
 * WebView に表示する HTML を生成する役割を持つ。
 * 【補足】static メソッドだけのユーティリティクラス（Java の static ユーティリティクラスと同じ使い方）。
 */
export class WebViewContent {
  /**
   * Extract the underlying Webview from various host types.
   * Accepts a raw Webview, a WebviewPanel, or WebviewView — so callers
   * never have to worry about passing the wrong wrapper.
   *
   * 日本語
   * さまざまなホストの型から、中身の Webview を取り出す。
   * 生の Webview、WebviewPanel、WebviewView のどれでも受け付けるので、呼び出し側は
   * 渡すラッパーの種類を気にしなくてよい。
   * 【補足】`'webview' in host` は in 演算子による型の絞り込み（narrowing）。`webview` プロパティを
   * 持っていればラッパー、持っていなければ Webview そのものと判断する。
   */
  private static getWebview(host: WebviewHost): vscode.Webview {
    return 'webview' in host && host.webview instanceof Object
      ? (host as { webview: vscode.Webview }).webview
      : (host as vscode.Webview);
  }

  /**
   * Generate HTML content for the WebView
   * @param host - A Webview, WebviewPanel, or WebviewView
   * @param extensionUri Extension URI
   * @returns HTML string
   *
   * 日本語
   * WebView 用の HTML を生成する。
   * host は Webview / WebviewPanel / WebviewView のいずれか、extensionUri は拡張機能のインストール先 URI。
   * 戻り値は HTML 文字列。
   * 【補足】スクリプト URL に `?v=<現在時刻>` を付けるのはキャッシュ対策（cache busting）。
   * 拡張を更新した後に、古い webview.js がキャッシュから読まれるのを防ぐ。
   */
  static generate(host: WebviewHost, extensionUri: vscode.Uri): string {
    const webview = this.getWebview(host);
    const scriptUri = webview
      .asWebviewUri(vscode.Uri.joinPath(extensionUri, 'dist', 'webview.js'))
      .with({ query: `v=${Date.now()}` });

    // Convert extension URI for webview access - this allows frontend to construct resource paths
    // 拡張の URI を Webview からアクセスできる形式に変換する。これによりフロントエンド側で
    // リソース（画像など）のパスを組み立てられる。
    // 【補足】Webview はローカルファイルを file:// で直接読めないため、asWebviewUri() で専用スキームの URI に変換する。
    const extensionUriForWebview = webview.asWebviewUri(extensionUri);

    // Escape URI for HTML to prevent potential injection attacks
    // インジェクション攻撃を防ぐため、URI を HTML 用にエスケープする
    const safeExtensionUri = escapeHtml(extensionUriForWebview.toString());
    const safeScriptUri = escapeHtml(scriptUri.toString());

    // Web Shell and the chrome strings read the locale from
    // `document.documentElement.lang`; VS Code's own locale never reaches
    // the webview unless it is injected here.
    // Web Shell（チャット UI 本体）や画面上の文字列は、ロケールを `document.documentElement.lang` から読む。
    // VS Code 自身の言語設定は、ここで HTML に埋め込まない限り Webview には伝わらない。
    const language = escapeHtml(vscode.env.language || 'en');

    // In a remote window the daemon URL handed to the shell has been resolved
    // through VS Code's tunnel, which lands on the client's own `localhost`
    // rather than on `127.0.0.1`. The shell upgrades that URL to the matching
    // `ws:` origin for its WebSocket transports, so both are granted. A local
    // window keeps the narrower loopback-only policy.
    // リモートウィンドウ（SSH / WSL / コンテナ接続など）では、Shell に渡すデーモンの URL が VS Code の
    // トンネル（ポート転送）経由で解決されており、`127.0.0.1` ではなくクライアント側の `localhost` に着地する。
    // Shell はその URL を WebSocket 通信用に対応する `ws:` オリジンへ変換するため、http と ws の両方を許可する。
    // ローカルウィンドウでは、より狭いループバック（127.0.0.1）のみのポリシーを維持する。
    const connectSrc = vscode.env.remoteName
      ? 'http://127.0.0.1:* ws://127.0.0.1:* http://localhost:* ws://localhost:*'
      : 'http://127.0.0.1:* ws://127.0.0.1:*';

    // The WebShell transcript bundles Shiki, whose Oniguruma engine compiles
    // WASM at runtime, and self-contained KaTeX fonts as data URLs, so the CSP
    // grants both wasm-unsafe-eval and data: fonts.
    // Excel previews run the bundled parser in a blob worker.
    // WebShell の会話表示には Shiki（シンタックスハイライト）が同梱されており、その Oniguruma エンジンは
    // 実行時に WASM をコンパイルする。また KaTeX（数式表示）のフォントは data URL として埋め込まれている。
    // そのため CSP で wasm-unsafe-eval と data: フォントを許可する。
    // Excel のプレビューは、同梱のパーサーを blob URL の Worker で動かす（そのため worker-src blob:）。
    // 【補足】default-src 'none' で全てを禁止した上で、必要なものだけを個別に許可するホワイトリスト方式。
    const csp = `default-src 'none'; worker-src blob:; connect-src ${connectSrc}; img-src ${webview.cspSource} data:; font-src data:; script-src ${webview.cspSource} 'wasm-unsafe-eval'; style-src ${webview.cspSource} 'unsafe-inline';`;

    return `<!DOCTYPE html>
<html lang="${language}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  <title>Qwen Code</title>
  <style>
    html, body, #root {
      width: 100%;
      height: 100%;
      min-width: 0;
      min-height: 0;
    }
    html, body {
      margin: 0;
      padding: 0;
      overflow: hidden;
    }
    *, *::before, *::after {
      box-sizing: border-box;
    }
    body {
      background: var(--vscode-sideBar-background);
      color: var(--vscode-foreground);
      font-family: var(--vscode-chat-font-family, var(--vscode-font-family, system-ui, sans-serif));
      font-size: var(--vscode-chat-font-size, 13px);
    }
    #root {
      display: flex;
      flex-direction: column;
    }
  </style>
</head>
<body data-extension-uri="${safeExtensionUri}">
  <div id="root"></div>
  <script type="module" src="${safeScriptUri}"></script>
</body>
</html>`;
  }
}
