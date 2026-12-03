// @vitest-environment jsdom

// 【補足】このファイルの役割: managed-host.tsx の renderManagedAgentWebShell() のテスト。
// この関数は、Web Shell を別アプリ（ホスト）の任意の DOM 要素に埋め込むための公開 API で、
// React のルートを作って ManagedAgentWebShell を描画し、update()（props 差し替え）と unmount()（破棄）を返す。
// 埋め込み先が Shadow DOM（スタイルを外部から隔離する仕組み）の中なら、Web Shell の CSS を
// installWebShellShadowStyles()（shadowDom.ts）で ShadowRoot にも注入する。
// ここでは本物の ManagedAgentWebShell はモックに置き換え、ルートの生成・更新・破棄とスタイルの参照カウントだけを検証する。
// （1 行目の @vitest-environment jsdom は、このファイルをブラウザ DOM を模した jsdom 環境で実行する指定）
import { act } from 'react';
import { expect, it, vi } from 'vitest';
import { renderManagedAgentWebShell } from './managed-host';

// ManagedAgentWebShell を sessionId を表示するだけの軽量コンポーネントに差し替える。
// 本物は daemon 接続など重い初期化を行うため、ここではホスト側のライフサイクルだけに集中する。
vi.mock('./ManagedAgentWebShell', () => ({
  ManagedAgentWebShell: ({ sessionId }: { sessionId?: string }) => (
    <div data-web-shell-root>{sessionId}</div>
  ),
}));

// 描画 → update() で props 差し替え → unmount() でコンテナが空になる、という基本ライフサイクルを検証する。
// 【補足】act() は React の更新（描画・副作用）をすべて反映し終えてから次へ進ませるテスト用ヘルパー。
// `let shell!:` の `!` は「後で必ず代入される」と型チェッカーに伝える明確な代入アサーション。
it('mounts, replaces props and disposes a host root', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const container = document.createElement('div');
  host.appendChild(container);
  let shell!: ReturnType<typeof renderManagedAgentWebShell>;
  try {
    await act(async () => {
      shell = renderManagedAgentWebShell(container, { sessionId: 'first' });
    });
    expect(container.textContent).toBe('first');
    await act(async () => shell.update({ sessionId: 'second' }));
    expect(container.textContent).toBe('second');
    await act(async () => shell.unmount());
    expect(container.childElementCount).toBe(0);
  } finally {
    host.remove();
  }
});

// 同じ ShadowRoot 内に 2 つのホストルートを作った場合、1 つ目を unmount してもスタイルは残り、
// 最後のルートが unmount されたときにだけスタイルが取り除かれること（参照カウント方式）を検証する。
// document.head の <style data-qwen-web-shell="component"> が Web Shell パッケージの CSS を表す。
it('keeps shadow-root styles until the last host root unmounts', async () => {
  const packageStyle = document.createElement('style');
  packageStyle.dataset.qwenWebShell = 'component';
  packageStyle.textContent = '[data-web-shell-root] { color: red; }';
  document.head.appendChild(packageStyle);
  const host = document.createElement('div');
  document.body.appendChild(host);
  const shadow = host.attachShadow({ mode: 'open' });
  const first = document.createElement('div');
  const second = document.createElement('div');
  shadow.append(first, second);
  let left!: ReturnType<typeof renderManagedAgentWebShell>;
  let right!: ReturnType<typeof renderManagedAgentWebShell>;
  try {
    await act(async () => {
      left = renderManagedAgentWebShell(first, { sessionId: 'first' });
      right = renderManagedAgentWebShell(second, { sessionId: 'second' });
    });
    // ShadowRoot にスタイルがあるか: <style> 要素の複製か、adoptedStyleSheets（構築済みスタイルシート）のどちらかで判定する。
    const hasStyles = () =>
      shadow.querySelectorAll('style').length > 0 ||
      (shadow.adoptedStyleSheets?.length ?? 0) > 0;
    expect(hasStyles()).toBe(true);
    await act(async () => left.unmount());
    expect(second.textContent).toBe('second');
    expect(hasStyles()).toBe(true);
    await act(async () => right.unmount());
    expect(hasStyles()).toBe(false);
  } finally {
    packageStyle.remove();
    host.remove();
  }
});

// CSSStyleSheet（構築可能スタイルシート）が使える環境では、複数ルートで 1 枚のシートを共有すること、
// そして同じルートを 2 回 unmount しても参照カウントが二重に減らないことを検証する。
it('shares one adopted sheet across host roots and survives a repeated disposal', async () => {
  // jsdom には構築可能な CSSStyleSheet が無いので、replaceSync だけを持つ最小のクラスで代用する。
  vi.stubGlobal(
    'CSSStyleSheet',
    class {
      replaceSync(_css: string) {}
    },
  );
  const packageStyle = document.createElement('style');
  packageStyle.dataset.qwenWebShell = 'component';
  packageStyle.textContent = '[data-web-shell-root] { color: red; }';
  document.head.appendChild(packageStyle);
  const host = document.createElement('div');
  document.body.appendChild(host);
  const shadow = host.attachShadow({ mode: 'open' });
  // ShadowRoot の adoptedStyleSheets をローカル変数 sheets に読み書きするよう差し替え、付け外しを観察できるようにする。
  let sheets: CSSStyleSheet[] = [];
  Object.defineProperty(shadow, 'adoptedStyleSheets', {
    get: () => sheets,
    set: (next: CSSStyleSheet[]) => {
      sheets = next;
    },
  });
  const first = document.createElement('div');
  const second = document.createElement('div');
  shadow.append(first, second);
  let left!: ReturnType<typeof renderManagedAgentWebShell>;
  let right!: ReturnType<typeof renderManagedAgentWebShell>;
  try {
    await act(async () => {
      left = renderManagedAgentWebShell(first, { sessionId: 'first' });
      right = renderManagedAgentWebShell(second, { sessionId: 'second' });
    });
    expect(sheets).toHaveLength(1);
    await act(async () => left.unmount());
    expect(sheets).toHaveLength(1);
    // React treats a second root.unmount() as a no-op, so a host that disposes
    // twice must not spend the sibling's reference.
    // React は 2 回目の root.unmount() を何もしない操作として扱う。そのため 2 回破棄するホストがあっても、
    // 兄弟ルートが持つ参照分を消費してはならない（1 回目以降は参照カウントを減らさない）。
    await act(async () => left.unmount());
    expect(sheets).toHaveLength(1);
    expect(second.textContent).toBe('second');
    await act(async () => right.unmount());
    expect(sheets).toHaveLength(0);
  } finally {
    packageStyle.remove();
    host.remove();
    // 【補足】vi.stubGlobal で差し替えたグローバル（CSSStyleSheet）を元に戻し、他のテストへの影響を防ぐ。
    vi.unstubAllGlobals();
  }
});
