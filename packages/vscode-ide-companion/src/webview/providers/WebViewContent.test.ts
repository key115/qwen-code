/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: WebViewContent.generate()（providers/WebViewContent.ts）の単体テスト。
// generate() はチャット UI を表示する Webview の HTML 文字列を組み立てる関数で、
// providers/WebViewProvider.ts から `webview.html = WebViewContent.generate(...)` として呼ばれる。
// 生成 HTML に含まれる主な要素と、ここでの検証観点:
//   - Content-Security-Policy（CSP: 読み込みや通信を許す範囲を宣言するセキュリティ設定）の各ディレクティブ
//   - バンドル済み webview.js を読み込む <script> タグ、body の data-extension-uri 属性
//   - <html lang>（VS Code の表示言語）とその HTML エスケープ（インジェクション対策）
// 'vscode' モジュールは VS Code 実行時にしか無いため、env と Uri.joinPath を最小限にモックしている。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WebViewContent } from './WebViewContent.js';

// `vscode.env.language` is `readonly` in @types/vscode, so the tests mutate this
// holder instead of the namespace member. It has to be hoisted because the
// vi.mock factory runs at module load, before anything in this file.
//
// 日本語
// @types/vscode では `vscode.env.language` が `readonly` なので、テストは名前空間のメンバーではなく
// この入れ物（holder）オブジェクトを書き換える。vi.mock のファクトリーはモジュール読み込み時、
// つまりこのファイルの他の処理より先に実行されるため、vi.hoisted() で巻き上げておく必要がある。
// 【補足】remoteName は VS Code がリモート接続（SSH / WSL / コンテナ等）中のときだけ値が入る。
const envMock = vi.hoisted(() => ({
  language: 'en',
  remoteName: undefined as string | undefined,
}));

// 【補足】Uri.joinPath は「/ext/<結合したパス>」を fsPath に持つオブジェクトを返す簡易版。
// 生成 HTML 内のスクリプト URI に 'webview.js' が含まれるかを確かめられるようにするため。
vi.mock('vscode', () => ({
  env: envMock,
  Uri: {
    joinPath: vi.fn((_base: unknown, ...parts: string[]) => ({
      fsPath: `/ext/${parts.join('/')}`,
    })),
  },
}));

/**
 * Helper: create a minimal mock vscode.Webview
 * ヘルパー: 最小限の vscode.Webview モックを作る。
 *
 * 【補足】asWebviewUri() は拡張内のファイルパスを Webview から読める URI に変換する API。
 * ここでは `https://webview/<パス>` という文字列になる偽の URI を返す（with({ query }) で
 * クエリ付きにする呼び出しにも対応）。cspSource は CSP に埋め込まれる「Webview 自身のリソースの出所」。
 */
function createMockWebview() {
  return {
    asWebviewUri: vi.fn((uri: { fsPath: string }) => {
      const toString = () => `https://webview/${uri.fsPath}`;
      return {
        toString,
        with: ({ query }: { query?: string } = {}) => ({
          toString: () => (query ? `${toString()}?${query}` : toString()),
        }),
      };
    }),
    cspSource: 'https://csp.source',
  };
}

describe('WebViewContent', () => {
  const fakeExtensionUri = { fsPath: '/ext' } as never;

  // envMock is shared across the whole file, so reset it or a test that sets a
  // language leaks into whatever runs next.
  // envMock はファイル全体で共有されるので毎回リセットする。さもないと、言語を設定したテストの影響が
  // 次に実行されるテストへ漏れてしまう。
  beforeEach(() => {
    envMock.language = 'en';
    envMock.remoteName = undefined;
  });

  // 【補足】generate() の第 1 引数は Webview そのもの / WebviewPanel（エディタータブ）/ WebviewView（サイドバー）
  // のどれでも受け付ける（.webview プロパティがあればそれを使う）。以下 3 つのテストでその 3 パターンを確認する。
  // ここでは素の Webview を渡し、HTML の骨格・タイトル・CSP の出所が含まれ、asWebviewUri が使われたことを検証する。
  it('generates HTML when given a raw Webview', () => {
    const webview = createMockWebview();
    const html = WebViewContent.generate(webview as never, fakeExtensionUri);

    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('Qwen Code');
    expect(html).toContain(webview.cspSource);
    expect(webview.asWebviewUri).toHaveBeenCalled();
  });

  // 【補足】WebviewPanel（.webview を持つ）を渡しても、内側の webview を使って HTML を生成できること。
  it('generates HTML when given a WebviewPanel (has .webview property)', () => {
    const webview = createMockWebview();
    const panel = { webview };

    const html = WebViewContent.generate(panel as never, fakeExtensionUri);

    expect(html).toContain('<!DOCTYPE html>');
    expect(webview.asWebviewUri).toHaveBeenCalled();
  });

  // 【補足】WebviewView（サイドバー用。.webview と viewType を持つ）を渡した場合も同様に生成できること。
  it('generates HTML when given a WebviewView (has .webview property)', () => {
    const webview = createMockWebview();
    const view = { webview, viewType: 'sidebar' };

    const html = WebViewContent.generate(view as never, fakeExtensionUri);

    expect(html).toContain('<!DOCTYPE html>');
    expect(webview.asWebviewUri).toHaveBeenCalled();
  });

  // 【補足】React で作られたチャット UI 本体（dist/webview.js）を ES モジュールとして読み込む <script> があること。
  it('includes the script tag with the correct URI', () => {
    const webview = createMockWebview();
    const html = WebViewContent.generate(webview as never, fakeExtensionUri);

    expect(html).toContain('<script type="module" src=');
    expect(html).toContain('webview.js');
  });

  // 【補足】body に data-extension-uri 属性があること。Webview 側のコードはこれを読んで、
  // 拡張に同梱された画像などのリソースの URI を組み立てる。
  it('sets extension-uri data attribute on the body', () => {
    const webview = createMockWebview();
    const html = WebViewContent.generate(webview as never, fakeExtensionUri);

    expect(html).toContain('data-extension-uri=');
  });

  // 【補足】CSP の script-src に 'wasm-unsafe-eval' が常に含まれること。
  // 会話表示で使うシンタックスハイライター Shiki が実行時に WASM をコンパイルするため、無いとハイライトが動かない。
  it('grants wasm-unsafe-eval to script-src unconditionally', () => {
    const webview = createMockWebview();
    const html = WebViewContent.generate(webview as never, fakeExtensionUri);

    expect(html).toContain("script-src https://csp.source 'wasm-unsafe-eval';");
  });

  // 【補足】Excel プレビュー用に worker-src blob:（blob URL の Web Worker）だけを許可し、
  // script-src は広げず、default-src 'none'（明示的に許可したもの以外は全部禁止）も維持されていること。
  // Worker を許すためにスクリプト実行の許可範囲まで広げてしまう退行を防ぐ。
  it('allows only blob workers without broadening script execution', () => {
    const html = WebViewContent.generate(
      createMockWebview() as never,
      fakeExtensionUri,
    );
    expect(html).toContain('worker-src blob:;');
    expect(html).toContain("script-src https://csp.source 'wasm-unsafe-eval';");
    expect(html).toContain("default-src 'none';");
  });

  // 【補足】KaTeX（数式表示）のフォントは data URL で埋め込まれているため、font-src data: が許可されていること。
  it('allows the WebShell transcript to use its inlined fonts', () => {
    const webview = createMockWebview();
    const html = WebViewContent.generate(webview as never, fakeExtensionUri);

    expect(html).toContain('font-src data:;');
  });

  // 【補足】ローカルウィンドウ（remoteName 未設定）では、通信先（connect-src）が 127.0.0.1 の
  // http / ws に限定されること。Webview はローカルで動くデーモン（エージェント本体のプロセス）とだけ通信する。
  it('limits connect-src to the loopback in a local window', () => {
    const webview = createMockWebview();
    const html = WebViewContent.generate(webview as never, fakeExtensionUri);

    expect(html).toContain('connect-src http://127.0.0.1:* ws://127.0.0.1:*;');
  });

  // 【補足】リモートウィンドウ（SSH 接続など。remoteName が入る）では、VS Code のポート転送（トンネル）経由の
  // URL がクライアント側の localhost になるため、localhost の http / ws も追加で許可されること。
  it('grants the tunnelled localhost origins in a remote window', () => {
    envMock.remoteName = 'ssh-remote';
    const webview = createMockWebview();
    const html = WebViewContent.generate(webview as never, fakeExtensionUri);

    // The loopback pair stays alongside the tunnelled one: the extension host
    // is still co-located with the daemon.
    // トンネル経由のものに加えてループバック（127.0.0.1）の組も残す。拡張ホストは引き続きデーモンと同じマシンにいるため。
    expect(html).toContain(
      'connect-src http://127.0.0.1:* ws://127.0.0.1:* http://localhost:* ws://localhost:*;',
    );
  });

  // 【補足】VS Code が Webview の body に付ける既定の余白（padding）を打ち消し、
  // html / body / #root が高さ 100%・余白 0 で全面を使うスタイルが入っていることを検証する。
  // 無いとチャット画面の周囲に余計な隙間ができたり、高さが足りずスクロールが崩れたりする。
  it('fills the VS Code webview without inherited body padding', () => {
    const webview = createMockWebview();
    const html = WebViewContent.generate(webview as never, fakeExtensionUri);

    expect(html).toContain('html, body, #root {');
    expect(html).toContain('height: 100%;');
    expect(html).toContain('margin: 0;');
    expect(html).toContain('padding: 0;');
    expect(html).toContain('box-sizing: border-box;');
    expect(html).toContain('#root {\n      display: flex;');
  });

  // 【補足】body に data-web-shell-transcript 属性を付けないこと。
  // 【推測】この属性は Web Shell を会話表示専用モードにする目印で、VS Code ではフル UI を使うため付けない。
  it('does not set data-web-shell-transcript on the body', () => {
    const webview = createMockWebview();
    const html = WebViewContent.generate(webview as never, fakeExtensionUri);

    expect(html).not.toContain('data-web-shell-transcript');
  });

  // 【補足】VS Code の表示言語（env.language）が <html lang> に入ること。
  // Web Shell の UI 文字列は document.documentElement.lang からロケールを決めるので、ここで渡さないと翻訳が効かない。
  it('injects the VS Code locale into the html lang attribute', () => {
    envMock.language = 'zh-cn';
    const webview = createMockWebview();
    const html = WebViewContent.generate(webview as never, fakeExtensionUri);

    expect(html).toContain('<html lang="zh-cn">');
  });

  // 【補足】env.language が空文字なら 'en' にフォールバックすること。
  it('falls back to en when the VS Code locale is empty', () => {
    envMock.language = '';
    const webview = createMockWebview();
    const html = WebViewContent.generate(webview as never, fakeExtensionUri);

    expect(html).toContain('<html lang="en">');
  });

  // 【補足】言語の値に HTML として危険な文字（" > < など）が含まれていても、エスケープされて
  // 属性値の外に抜け出せない（<script> を注入できない）ことを検証する。HTML インジェクション対策の確認。
  it('escapes the language value in the html lang attribute', () => {
    envMock.language = '"><script>alert(1)</script>';
    const webview = createMockWebview();
    const html = WebViewContent.generate(webview as never, fakeExtensionUri);

    expect(html).toContain(
      '<html lang="&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;">',
    );
    expect(html).not.toContain('<html lang=""><script>');
  });
});
