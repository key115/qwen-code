/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: webview（ブラウザ側）から拡張機能に同梱されたファイル（アイコン画像など）を
// 参照するための URL を作る。webview は通常のファイルパスでは拡張のファイルにアクセスできず、
// VS Code が発行する専用スキームの URI（vscode-webview-resource: など）を使う必要がある。
// ベースとなる拡張 URI は webview/providers/WebViewContent.ts が HTML の <body data-extension-uri> に埋め込む。
// 【推測】現時点で generateResourceUrl / generateIconUrl を import している箇所はリポジトリ内に見当たらない。

// Extend Window interface to include __EXTENSION_URI__
// Window インターフェースを拡張して __EXTENSION_URI__ を含める
// 【補足】`declare global` はグローバルな型定義に後からプロパティを追加する TypeScript の宣言マージ（declaration merging）。
// 実行時のコードは生成されず、型チェック用の宣言だけ。
declare global {
  interface Window {
    __EXTENSION_URI__?: string;
  }
}

/**
 * Get the extension URI from the body data attribute or window global
 * @returns Extension URI or undefined if not found（拡張 URI。見つからなければ undefined）
 *
 * 日本語
 * body の data 属性またはグローバルな window から拡張機能の URI を取得する。
 */
function getExtensionUri(): string | undefined {
  // First try to get from window (for backwards compatibility)
  // まず window から取得を試みる（後方互換のため）
  if (window.__EXTENSION_URI__) {
    return window.__EXTENSION_URI__;
  }

  // Then try to get from body data attribute (CSP-compliant method)
  // 次に body の data 属性から取得を試みる（CSP 準拠の方法。インラインスクリプトで window に代入せずに済む）
  const bodyUri = document.body?.getAttribute('data-extension-uri');
  if (bodyUri) {
    // Cache it in window for future use
    // 次回以降のために window にキャッシュする
    window.__EXTENSION_URI__ = bodyUri;
    return bodyUri;
  }

  return undefined;
}

/**
 * Validate if URL is a secure VS Code webview resource URL
 * Prevent XSS attacks
 *
 * @param url - URL to validate（検証する URL）
 * @returns Whether it is a secure URL（安全な URL かどうか）
 *
 * 日本語
 * URL が安全な VS Code webview リソース URL かどうかを検証する。XSS 攻撃を防ぐ。
 * 【補足】`javascript:` など危険なスキームの URL が <img src> などに入るのを防ぐため、許可リスト方式で接頭辞を確認する。
 */
function isValidWebviewUrl(url: string): boolean {
  try {
    // Valid protocols for VS Code webview resource URLs
    // VS Code の webview リソース URL として有効なプロトコル
    const allowedProtocols = [
      'vscode-webview-resource:',
      'https-vscode-webview-resource:',
      'vscode-file:',
      'https:',
    ];

    // Check if it starts with a valid protocol
    // 有効なプロトコルで始まるかを確認する
    return allowedProtocols.some((protocol) => url.startsWith(protocol));
  } catch {
    return false;
  }
}

/**
 * Generate a resource URL for webview access
 * Similar to the pattern used in other VSCode extensions
 *
 * 日本語
 * webview からアクセスするためのリソース URL を生成する。他の VS Code 拡張でもよく使われるパターン。
 *
 * @param relativePath - Relative path from extension root (e.g., 'assets/icon.png')（拡張ルートからの相対パス）
 * @returns Full webview-accessible URL (empty string if validation fails)（webview からアクセスできる完全な URL。検証失敗時は空文字）
 *
 * @example
 * ```tsx
 * <img src={generateResourceUrl('assets/icon.png')} />
 * ```
 */
export function generateResourceUrl(relativePath: string): string {
  const extensionUri = getExtensionUri();

  if (!extensionUri) {
    console.warn('[resourceUrl] Extension URI not found in window or body');
    return '';
  }

  // Validate if extensionUri is a secure URL
  // extensionUri が安全な URL か検証する
  if (!isValidWebviewUrl(extensionUri)) {
    console.error(
      '[resourceUrl] Invalid extension URI - possible security risk:',
      extensionUri,
    );
    return '';
  }

  // Remove leading slash if present
  // 先頭のスラッシュがあれば取り除く
  const cleanPath = relativePath.startsWith('/')
    ? relativePath.slice(1)
    : relativePath;

  // Ensure extension URI has trailing slash
  // 拡張 URI の末尾が必ずスラッシュになるようにする
  const baseUri = extensionUri.endsWith('/')
    ? extensionUri
    : `${extensionUri}/`;

  const fullUrl = `${baseUri}${cleanPath}`;

  // Validate if the final generated URL is secure
  // 最終的に生成した URL も安全か検証する
  if (!isValidWebviewUrl(fullUrl)) {
    console.error('[resourceUrl] Generated URL failed validation:', fullUrl);
    return '';
  }

  return fullUrl;
}

/**
 * Shorthand for generating icon URLs
 * @param iconPath - Path relative to assets directory（assets ディレクトリからの相対パス）
 *
 * 日本語
 * アイコン URL を生成するための短縮関数（'assets/' を前置して generateResourceUrl を呼ぶ）。
 */
export function generateIconUrl(iconPath: string): string {
  return generateResourceUrl(`assets/${iconPath}`);
}
