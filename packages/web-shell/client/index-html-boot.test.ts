/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: client/index.html に埋め込まれたインラインスクリプトの
// 「起動ウォッチドッグ（boot watchdog）」を、本物の HTML を jsdom で実際にパースして検証する。
// ウォッチドッグは React アプリ（/main.tsx）がマウントされる前に動き、
// (a) 古いブラウザ（Chrome 111 未満等）や必要な CSS 機能が無いブラウザなら「ブラウザ更新が必要」画面、
// (b) JS モジュールの読み込み失敗（開発サーバー再起動後の 504 等）なら原因付きのフォールバック画面
// を #root 内に表示する。アプリが正常にマウントされたら自身を解除（uninstall）する。
// 関連: client/index-html.test.ts（同じスクリプトを抜き出して単体で検証）、client/boot-watchdog.test.ts。
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { readIndexHtml } from './test/indexHtmlTestUtils';

/**
 * Parse the real index.html the way a browser does — inline scripts execute
 * during parsing, in document order — instead of hand-placing #root around a
 * hand-installed watchdog. The bug this file guards against was invisible to
 * a simulated order: a MutationObserver built at install time is constructed
 * against a #root that has not been parsed yet.
 *
 * 日本語
 * 手作業で #root を置いてからウォッチドッグを組み込むのではなく、本物の index.html を
 * ブラウザと同じようにパースする（インラインスクリプトはパース中に文書の順番どおり実行される）。
 * このファイルが防ぐバグは、模擬的な実行順では見えなかった。インストール時に作る
 * MutationObserver（DOM の変化を監視する API）が、まだパースされていない #root に対して
 * 作られてしまう、という問題である。
 * 【補足】引数 userAgent で偽のブラウザを装い、unsupportedFeature で CSS.supports() が
 * false を返す機能（[プロパティ, 値]）を 1 つ指定できる。runScripts: 'dangerously' は
 * jsdom にインラインスクリプトを実行させる設定（テスト用で、信頼できる HTML なので問題ない）。
 */
function bootDocument(
  userAgent?: string,
  unsupportedFeature?: [string, string?],
): JSDOM {
  // Drop only the module script's src: jsdom would try to fetch /main.tsx,
  // and the app never mounting is precisely the state under test.
  // （訳）モジュールスクリプトの src だけを取り除く。残すと jsdom が /main.tsx を取得しようとするし、
  // 「アプリが一度もマウントされない」状態こそがここで試したい状態だから。
  const html = readIndexHtml().replace(' src="/main.tsx"', '');

  return new JSDOM(html, {
    runScripts: 'dangerously',
    url: 'http://localhost:5173/',
    beforeParse(window) {
      Object.defineProperty(window, 'CSS', {
        value: {
          supports: (property: string, value?: string) =>
            !unsupportedFeature ||
            property !== unsupportedFeature[0] ||
            value !== unsupportedFeature[1],
        },
      });
      if (userAgent)
        Object.defineProperty(window.navigator, 'userAgent', {
          value: userAgent,
        });
    },
  });
}

// 【補足】指定 URL の <script> を追加して error イベントを発火させ、
// 「リソースの読み込みに失敗した」状況を再現するヘルパー。message 付きなら ErrorEvent を使う。
function failResource(dom: JSDOM, url: string, message?: string): void {
  const { document, ErrorEvent, Event } = dom.window;
  const script = document.createElement('script');
  script.src = url;
  document.body.appendChild(script);
  script.dispatchEvent(
    message ? new ErrorEvent('error', { message }) : new Event('error'),
  );
}

function root(dom: JSDOM): HTMLElement {
  return dom.window.document.getElementById('root') as HTMLElement;
}

function fallback(dom: JSDOM): Element | null {
  return dom.window.document.querySelector('[data-boot-fallback]');
}

describe('boot watchdog in a really parsed document', () => {
  // 【補足】サポート下限（Chrome 111 / Firefox 128 / Safari 16.4）未満のブラウザでは、
  // 実際の #root の中に更新案内画面が 1 つだけ表示されることを検証（二重表示しない）。
  // queueMicrotask を 1 回待つのは、ウォッチドッグの処理がマイクロタスクで遅延実行されるため。
  it.each([
    'Mozilla/5.0 Chrome/110.0.0.0 Safari/537.36',
    'Mozilla/5.0 Firefox/127.0',
    'Mozilla/5.0 Version/16.3 Mobile/15E148 Safari/604.1',
  ])(
    'shows one update screen inside the real root for %s',
    async (userAgent) => {
      const dom = bootDocument(userAgent);
      await new Promise((resolve) => dom.window.queueMicrotask(resolve));
      expect(
        root(dom).querySelector('[data-boot-fallback]')?.textContent,
      ).toContain('Browser update required');
      expect(
        root(dom).querySelector('[data-boot-fallback]')?.textContent,
      ).toContain('111+');
      expect(
        dom.window.document.querySelectorAll('[data-boot-fallback]'),
      ).toHaveLength(1);
      dom.window.close();
    },
  );

  it.each([
    'Mozilla/5.0 Chrome/111.0.0.0 Safari/537.36',
    'Mozilla/5.0 Firefox/128.0',
    'Mozilla/5.0 Version/16.4 Mobile/15E148 Safari/604.1',
    'Mozilla/5.0 (Linux; Android 14; Pixel 7 Build/UP1A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/113.0.0.0 Mobile Safari/537.36',
    // 【補足】下限ちょうどのブラウザ（Android の WebView を含む）は拒否されないことを検証。
  ])('permits the declared browser floor for %s', async (userAgent) => {
    const dom = bootDocument(userAgent);
    await new Promise((resolve) => dom.window.queueMicrotask(resolve));
    expect(
      dom.window.document.documentElement.hasAttribute(
        'data-web-shell-unsupported-browser',
      ),
    ).toBe(false);
    expect(fallback(dom)).toBeNull();
    dom.window.close();
  });

  it.each([
    ['color', 'oklch(0.5 0.1 90)'],
    ['color', 'color-mix(in srgb, red, blue)'],
    ['height', '100dvh'],
    ['container-type', 'inline-size'],
    ['selector(:has(*))', undefined],
    // 【補足】バージョンが新しくても、Web Shell の CSS が依存する機能（oklch 色、color-mix、
    // dvh 単位、コンテナクエリ、:has セレクタ）が 1 つでも無ければ更新案内を出すことを検証。
  ] as const)(
    'rejects a browser missing CSS.supports(%s, %s)',
    async (property, value) => {
      const feature: [string, string?] = [property, value];
      const dom = bootDocument(
        'Mozilla/5.0 Chrome/111.0.0.0 Safari/537.36',
        feature,
      );
      await new Promise((resolve) => dom.window.queueMicrotask(resolve));
      expect(fallback(dom)?.textContent).toContain('Browser update required');
      dom.window.close();
    },
  );

  // 【補足】非対応ブラウザでさらにリソース読み込みが失敗しても、本当の原因である
  // 「ブラウザ更新が必要」の表示が「読み込み失敗」表示で上書きされないことを検証。
  it('keeps the update reason when a resource fails on an unsupported browser', () => {
    const dom = bootDocument('Mozilla/5.0 Chrome/110.0.0.0 Safari/537.36');
    failResource(dom, 'http://localhost:5173/main.tsx', 'network failed');
    expect(fallback(dom)?.textContent).toContain('Please update your browser');
    expect(fallback(dom)?.textContent).not.toContain(
      'A required resource failed to load',
    );
    dom.window.close();
  });

  // 【補足】対応ブラウザでモジュール読み込みが失敗した場合、エラーメッセージ（Vite の
  // 「Outdated Optimize Dep」による 504 など）をフォールバック画面に表示することを検証。
  it('renders the fallback when a module fails to load', () => {
    const dom = bootDocument();

    failResource(
      dom,
      'http://localhost:5173/main.tsx',
      'Failed to load resource: 504 (Outdated Optimize Dep)',
    );

    expect(fallback(dom)?.textContent).toContain('504 (Outdated Optimize Dep)');
    dom.window.close();
  });

  // 【補足】ファイル冒頭のバグの回帰テスト。スクリプトは #root より前にパースされるが、
  // アプリが #root にマウントされたことを検知してウォッチドッグが解除され、
  // その後の遅延チャンクの読み込み失敗ではフォールバックが出ない（正常動作中のアプリを壊さない）ことを確認。
  it('uninstalls on mount even though #root is parsed after the script', async () => {
    const dom = bootDocument();

    const app = dom.window.document.createElement('div');
    app.setAttribute('data-app', '');
    root(dom).appendChild(app);
    // The mount observer only exists if installation was deferred past
    // parsing; without it nothing ever releases the capture-phase listeners.
    // （訳）マウント監視（observer）は、インストールをパース完了後まで遅らせた場合にしか存在しない。
    // それが無いと、キャプチャフェーズのイベントリスナーを解除する仕組みが何も働かない。
    await new Promise((resolve) => dom.window.queueMicrotask(resolve));

    root(dom).textContent = '';
    failResource(dom, 'http://localhost:5173/late-chunk.js');

    expect(fallback(dom)).toBeNull();
    dom.window.close();
  });
});
