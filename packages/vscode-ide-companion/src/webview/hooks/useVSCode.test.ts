/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: hooks/useVSCode.ts の initializeWebviewLogger() の単体テスト。
// この関数は webview/index.tsx の起動時に呼ばれ、Webview 内の console.log/warn/error 等を
// 「元の出力 + 拡張ホストへ { type: 'log' } メッセージ送信」に差し替える（受信側は
// providers/WebViewProvider.ts が拡張のロガーへ書き込む）。
// テストでは次の 2 つをグローバルにスタブ（vi.stubGlobal）して VS Code 外でも動かす:
//   - console: 各メソッドを vi.fn() にし、元の出力関数が呼ばれたかを確認できるようにする
//   - acquireVsCodeApi: VS Code が Webview に注入する関数。postMessage を spy にして送信内容を検査する
// 【補足】モジュールは await import() で各テストの中で読み込む。スタブを済ませてから読み込むためと、
// afterEach の vi.resetModules() でモジュールのキャッシュを捨て、テストごとに新しい状態で読み込むため。
describe('initializeWebviewLogger', () => {
  // 【補足】各テスト後の後片付け:
  //   1. 二重初期化防止フラグ（globalThis.__qwenWebviewLoggerInitialized）を削除する
  //      （残すと次のテストで initializeWebviewLogger() が何もせず return してしまう）
  //   2. vi.unstubAllGlobals() で console / acquireVsCodeApi のスタブを元に戻す
  //   3. vi.resetModules() で useVSCode.js のモジュールキャッシュを破棄する
  afterEach(() => {
    delete (
      globalThis as typeof globalThis & {
        __qwenWebviewLoggerInitialized?: boolean;
      }
    ).__qwenWebviewLoggerInitialized;
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  // 【補足】console.error を呼ぶと、元の console.error が同じ引数で呼ばれ（開発者ツールにも出る）、
  // さらに postMessage で { type: 'log', data: { level: 'error', message } } が拡張ホストへ送られることを検証する。
  // 【補足】`error` は差し替え前の console.error（vi.fn()）を控えておいたもの。差し替え後の
  // console.error を呼んで、内部から元の関数が呼ばれたかをこの変数で確認する。
  it('forwards webview logs to the extension host', async () => {
    const postMessage = vi.fn();
    vi.stubGlobal('console', {
      debug: vi.fn(),
      error: vi.fn(),
      info: vi.fn(),
      log: vi.fn(),
      warn: vi.fn(),
    });
    const error = vi.mocked(console.error);
    vi.stubGlobal('acquireVsCodeApi', () => ({
      postMessage,
      getState: vi.fn(),
      setState: vi.fn(),
    }));
    const { initializeWebviewLogger } = await import('./useVSCode.js');

    initializeWebviewLogger();
    console.error('Bundled WebUI failure');

    expect(error).toHaveBeenCalledWith('Bundled WebUI failure');
    expect(postMessage).toHaveBeenCalledWith({
      type: 'log',
      data: {
        level: 'error',
        message: 'Bundled WebUI failure',
      },
    });
  });

  // 【補足】postMessage が例外を投げる状況（Webview が破棄された後など。ここでは 'disposed' を投げる）でも、
  // console.warn の呼び出し自体は例外にならず、元の console.warn も呼ばれることを検証する。
  // ログ転送の失敗でアプリ側の処理が落ちるのを防ぐための保証（実装側は try/catch で握りつぶす）。
  it('keeps console calls alive when log forwarding fails', async () => {
    const postMessage = vi.fn(() => {
      throw new Error('disposed');
    });
    vi.stubGlobal('console', {
      debug: vi.fn(),
      error: vi.fn(),
      info: vi.fn(),
      log: vi.fn(),
      warn: vi.fn(),
    });
    const warn = vi.mocked(console.warn);
    vi.stubGlobal('acquireVsCodeApi', () => ({
      postMessage,
      getState: vi.fn(),
      setState: vi.fn(),
    }));
    const { initializeWebviewLogger } = await import('./useVSCode.js');

    initializeWebviewLogger();

    expect(() => console.warn('late warning')).not.toThrow();
    expect(warn).toHaveBeenCalledWith('late warning');
  });

  // 【補足】initializeWebviewLogger() を 2 回呼んでも console のラッパーが二重に重ならないことを検証する。
  // 重なると console.log 1 回につき postMessage が 2 回送られ、拡張側のログが重複する。
  // そのため postMessage の呼び出し回数がちょうど 1 回であることを確認している。
  it('does not stack console wrappers when initialized twice', async () => {
    const postMessage = vi.fn();
    vi.stubGlobal('console', {
      debug: vi.fn(),
      error: vi.fn(),
      info: vi.fn(),
      log: vi.fn(),
      warn: vi.fn(),
    });
    vi.stubGlobal('acquireVsCodeApi', () => ({
      postMessage,
      getState: vi.fn(),
      setState: vi.fn(),
    }));
    const { initializeWebviewLogger } = await import('./useVSCode.js');

    initializeWebviewLogger();
    initializeWebviewLogger();
    console.log('only once');

    expect(postMessage).toHaveBeenCalledTimes(1);
  });
});
