/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  formatLogArgs,
  LOG_LEVELS,
  type LogLevel,
} from '../../utils/logger.js';

// 【補足】このファイルの役割:
// - Webview（チャット画面の React アプリ。ブラウザ相当の環境で動く）から、VS Code 拡張ホスト
//   （Node.js 側）と通信するための API オブジェクトを取得・共有する。
// - useVSCode() は packages/vscode-ide-companion/src/webview/EmbeddedApp.tsx などから呼ばれ、
//   postMessage() で拡張ホストへメッセージを送る（受信側は providers/WebViewProvider.ts）。
// - initializeWebviewLogger() は webview/index.tsx の起動時に呼ばれ、Webview 内の console 出力を
//   拡張ホストへ転送して「出力」パネルのログに残せるようにする。

// 【補足】VS Code が Webview に提供する API の型。postMessage は拡張ホストへの送信、
// getState/setState は Webview を閉じても（再表示時に）復元できる小さな状態の保存に使う。

export interface VSCodeAPI {
  postMessage: (message: unknown) => void;
  getState: () => unknown;
  setState: (state: unknown) => void;
}

// 【補足】`declare const` は「この名前のグローバル関数が実行時に存在する」とコンパイラに伝えるだけの宣言
// （実装は生成されない）。acquireVsCodeApi は VS Code が Webview の中に注入するグローバル関数。
declare const acquireVsCodeApi: () => VSCodeAPI;

/**
 * Module-level VS Code API instance cache
 * acquireVsCodeApi() can only be called once, must be cached at module level
 *
 * 日本語
 * VS Code API インスタンスをモジュールレベルでキャッシュする変数。
 * acquireVsCodeApi() は 1 回しか呼べない（2 回目は例外になる）ため、モジュールレベルで保持する必要がある。
 * 【補足】ESM モジュールは 1 回だけ評価されるので、この変数は実質的にアプリ全体で 1 つのシングルトンになる。
 */
let vscodeApiInstance: VSCodeAPI | null = null;

/**
 * Get VS Code API instance
 * Uses module-level cache to ensure acquireVsCodeApi() is only called once
 *
 * 日本語
 * VS Code API インスタンスを取得する。
 * モジュールレベルのキャッシュを使い、acquireVsCodeApi() が 1 回しか呼ばれないことを保証する。
 */
function getVSCodeAPI(): VSCodeAPI {
  if (vscodeApiInstance) {
    return vscodeApiInstance;
  }

  if (typeof acquireVsCodeApi !== 'undefined') {
    vscodeApiInstance = acquireVsCodeApi();
    return vscodeApiInstance;
  }

  // Fallback for development/testing
  // 開発・テスト用のフォールバック
  // 【補足】VS Code の外（ブラウザ単体で開発する場合や単体テスト）では acquireVsCodeApi が存在しないため、
  // console に出すだけのダミー実装を返して画面が落ちないようにする。
  vscodeApiInstance = {
    postMessage: (message: unknown) => {
      console.log('Mock postMessage:', message);
    },
    getState: () => ({}),
    setState: (state: unknown) => {
      console.log('Mock setState:', state);
    },
  };
  return vscodeApiInstance;
}

// 【補足】Webview 内の console.debug/error/info/log/warn を横取り（モンキーパッチ）し、
// 元の出力に加えて { type: 'log', data: { level, message } } を拡張ホストへ送る。
// 受信側は providers/WebViewProvider.ts の `message.type === 'log'` の分岐で、拡張のロガーに書き込む。
// これがないと、Webview 内のログは開発者ツールを開かない限り見られない。
// 処理の流れ:
//   1. VS Code の外（acquireVsCodeApi 未定義）なら何もしない。
//   2. globalThis のフラグで二重初期化を防ぐ（二重にパッチすると 1 件のログが複数回送られる）。
//   3. 各ログレベルの元関数を保存し、「元関数を呼ぶ → 拡張ホストへ送る」関数で置き換える。
export function initializeWebviewLogger(): void {
  if (typeof acquireVsCodeApi === 'undefined') {
    return;
  }
  // 【補足】`typeof globalThis & {...}` は交差型（intersection type）。globalThis に独自プロパティを
  // 足した型として扱うための型アサーションで、実行時の変換は何もしない。
  const state = globalThis as typeof globalThis & {
    __qwenWebviewLoggerInitialized?: boolean;
  };
  if (state.__qwenWebviewLoggerInitialized) {
    return;
  }
  state.__qwenWebviewLoggerInitialized = true;

  const vscode = getVSCodeAPI();
  const postLog = (level: LogLevel, args: unknown[]) => {
    vscode.postMessage({
      type: 'log',
      data: { level, message: formatLogArgs(args) },
    });
  };
  for (const level of LOG_LEVELS) {
    const original = globalThis.console[level].bind(globalThis.console);
    globalThis.console[level] = (...args: unknown[]) => {
      original(...args);
      try {
        postLog(level, args);
      } catch {
        // Logging must not crash the webview caller.
        // ログ送信の失敗で、console を呼んだ Webview 側の処理を落としてはならない。
      }
    };
  }
}

/**
 * Hook to get VS Code API
 * Multiple components can safely call this hook, API instance will be reused
 *
 * 日本語
 * VS Code API を取得するフック（React Hook）。
 * 複数のコンポーネントから安全に呼べ、API インスタンスは使い回される。
 * 【補足】中身は getVSCodeAPI() を呼ぶだけで React の state は使っていないが、
 * コンポーネントから使いやすいよう `use` で始まるフック名にしている。
 */
export function useVSCode(): VSCodeAPI {
  return getVSCodeAPI();
}
