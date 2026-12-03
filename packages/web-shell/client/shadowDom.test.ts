// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import {
  isPluginShadowPanel,
  installWebShellShadowStyles,
  resolveWebShellShadowDom,
} from './shadowDom';

// 【補足】このファイルの役割: client/shadowDom.ts の Shadow DOM 隔離機能を検証する。
// Web Shell をホストページに埋め込むと、ホスト側の CSS が Web Shell の見た目を壊すことがある。
// Shadow DOM（要素内に独立した DOM/CSS スコープを作るブラウザ機能）の中に描画すれば、ホストの CSS から隔離できる。
// - isPluginShadowPanel: どのパネル（プラグイン管理系の画面）を Shadow DOM 化の対象にするか
// - resolveWebShellShadowDom: ホストから渡された `shadowDom` オプション（boolean かオブジェクト）を正規化する
// - installWebShellShadowStyles: パッケージの CSS とホスト指定の追加 CSS を ShadowRoot 内に複製し、解除関数を返す

// 【補足】プラグイン・拡張・MCP・スキル・エージェント・チャンネルの管理画面だけが対象で、
// 設定やステータス等の画面、パネル未選択（null）は対象外であることを確認する。
// it.each は配列の各値で同じテストを実行し、テスト名の %s に値が埋め込まれる。
describe('isPluginShadowPanel', () => {
  it.each(['plugins', 'extensions', 'mcp', 'skills', 'agents', 'channels'])(
    'includes the %s management surface',
    (panel) => {
      expect(isPluginShadowPanel(panel)).toBe(true);
    },
  );

  it.each([null, 'settings', 'status', 'sessions'])(
    'excludes the %s non-plugin surface',
    (panel) => {
      expect(isPluginShadowPanel(panel)).toBe(false);
    },
  );
});

// 【補足】未指定なら無効、`true` の省略記法ならプラグイン画面とポータル（ダイアログ等）の両方を有効、
// オブジェクトなら各項目を個別に解決することを確認する。
describe('resolveWebShellShadowDom', () => {
  it('keeps Shadow DOM disabled by default', () => {
    expect(resolveWebShellShadowDom(undefined)).toEqual({
      plugins: false,
      portals: false,
      styles: undefined,
    });
  });

  it('enables both scenes for the boolean shorthand', () => {
    expect(resolveWebShellShadowDom(true)).toEqual({
      plugins: true,
      portals: true,
    });
  });

  it('resolves plugin and portal scenes independently', () => {
    expect(
      resolveWebShellShadowDom({
        plugins: true,
        portals: false,
        styles: '.custom {}',
      }),
    ).toEqual({
      plugins: true,
      portals: false,
      styles: '.custom {}',
    });
  });
});

describe('installWebShellShadowStyles', () => {
  // 【補足】document.head にある Web Shell パッケージの <style data-qwen-web-shell> を ShadowRoot 内へ複製し、
  // その後ろにホスト指定の CSS を置く（後勝ちでホストが上書きできる順序）。解除関数で両方消えることも確認する。
  // jsdom には constructable stylesheet（new CSSStyleSheet）が無いので、<style> 要素を複製する経路を通る。
  it('copies package CSS before consumer CSS and cleans up both', () => {
    const packageStyle = document.createElement('style');
    packageStyle.dataset.qwenWebShell = 'component';
    packageStyle.textContent = '[data-web-shell-root] { color: black; }';
    document.head.appendChild(packageStyle);
    const host = document.createElement('div');
    const shadowRoot = host.attachShadow({ mode: 'open' });

    const cleanup = installWebShellShadowStyles(
      shadowRoot,
      '.consumer-content { color: rebeccapurple; }',
    );

    expect(
      Array.from(shadowRoot.querySelectorAll('style')).map(
        (style) => style.textContent,
      ),
    ).toEqual([
      '[data-web-shell-root] { color: black; }',
      '.consumer-content { color: rebeccapurple; }',
    ]);
    cleanup();
    packageStyle.remove();
    expect(shadowRoot.querySelector('style')).toBeNull();
  });

  // 【補足】CSSStyleSheet をスタブして constructable stylesheet の経路（adoptedStyleSheets）を通す。
  // 同じ ShadowRoot に 2 つの Web Shell がシートを共有する場合、参照カウントで管理され、
  // 片方を解除しても（しかも同じ解除関数を 2 回呼んでも）もう片方が使っている間はシートが外れないことを確認する。
  // adoptedStyleSheets は jsdom に無いので Object.defineProperty で getter/setter を生やしている。
  it('does not release a shared constructable sheet while another shell uses it', () => {
    const replaceSync = vi.fn();
    vi.stubGlobal(
      'CSSStyleSheet',
      class {
        replaceSync(css: string) {
          replaceSync(css);
        }
      },
    );
    const packageStyle = document.createElement('style');
    packageStyle.dataset.qwenWebShell = 'component';
    packageStyle.textContent = '[data-web-shell-root] { color: green; }';
    document.head.appendChild(packageStyle);
    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    let sheets: CSSStyleSheet[] = [];
    Object.defineProperty(shadow, 'adoptedStyleSheets', {
      get: () => sheets,
      set: (next: CSSStyleSheet[]) => {
        sheets = next;
      },
    });
    try {
      const releaseFirst = installWebShellShadowStyles(shadow);
      const releaseSecond = installWebShellShadowStyles(shadow);
      expect(replaceSync).toHaveBeenCalledWith(packageStyle.textContent);
      expect(sheets).toHaveLength(1);
      releaseFirst();
      releaseFirst();
      expect(sheets).toHaveLength(1);
      releaseSecond();
      expect(sheets).toHaveLength(0);
    } finally {
      packageStyle.remove();
      vi.unstubAllGlobals();
    }
  });

  // 【補足】解除関数は冪等（2 回呼んでも 1 回分しか参照カウントを減らさない）であるべき。
  // そうでないと、隣の Web Shell のスタイルまで外れて見た目が崩れる。
  it('keeps a sibling shell styled when one release is called twice', () => {
    vi.stubGlobal(
      'CSSStyleSheet',
      class {
        replaceSync() {}
      },
    );
    const packageStyle = document.createElement('style');
    packageStyle.dataset.qwenWebShell = 'component';
    packageStyle.textContent = '[data-web-shell-root] { color: teal; }';
    document.head.appendChild(packageStyle);
    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    let sheets: CSSStyleSheet[] = [];
    Object.defineProperty(shadow, 'adoptedStyleSheets', {
      get: () => sheets,
      set: (next: CSSStyleSheet[]) => {
        sheets = next;
      },
    });
    try {
      const releaseFirst = installWebShellShadowStyles(shadow);
      const releaseSecond = installWebShellShadowStyles(shadow);
      releaseFirst();
      releaseFirst();
      expect(sheets).toHaveLength(1);
      releaseSecond();
      expect(sheets).toHaveLength(0);
    } finally {
      packageStyle.remove();
      vi.unstubAllGlobals();
    }
  });
});
