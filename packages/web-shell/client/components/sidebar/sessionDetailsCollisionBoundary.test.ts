// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { resolveSessionDetailsCollisionBoundary } from './sessionDetailsCollisionBoundary';

// 【補足】このファイルの役割: sessionDetailsCollisionBoundary.ts の resolveSessionDetailsCollisionBoundary() の単体テスト。
// この関数は SessionDetailsTooltip.tsx / WorkspaceDetailsTooltip.tsx が「ツールチップをどの要素の内側に収めるか」
// （Radix の collisionBoundary）を決めるのに使う。優先順位 [data-web-shell-root] > <aside> > null を検証する。
// 先頭の `@vitest-environment jsdom` 指定により、Node 上でもブラウザ相当の DOM（document 等）が使える。
describe('resolveSessionDetailsCollisionBoundary', () => {
  // 【補足】アンカーが深くネストしていても、最も近い Web Shell ルート要素（data-web-shell-root 属性付き）が
  // 境界になることを確認する。`dataset.webShellRoot = ''` は HTML 属性 data-web-shell-root="" を付けるのと同じ。
  it('resolves the closest WebShell root', () => {
    const webShellRoot = document.createElement('div');
    webShellRoot.dataset.webShellRoot = '';
    const nestedContainer = document.createElement('div');
    const sidebar = document.createElement('aside');
    webShellRoot.append(nestedContainer);
    nestedContainer.append(sidebar);

    expect(resolveSessionDetailsCollisionBoundary(sidebar)).toBe(webShellRoot);
  });

  // 【補足】サイドバー（aside）の外、たとえば概要（overview）画面のボタンから開いた場合でも、
  // Web Shell ルートがあればそれが境界になることを確認する。
  it('resolves an overview anchor inside a shell without an aside', () => {
    const shell = document.createElement('div');
    shell.dataset.webShellRoot = '';
    const anchor = document.createElement('button');
    shell.append(anchor);
    expect(resolveSessionDetailsCollisionBoundary(anchor)).toBe(shell);
  });

  // 【補足】どの祖先にも該当要素が無い単独のボタンでは null を返す。null ならツールチップは
  // ビューポート全体を基準に配置される（トリガー要素の矩形内に押し込められて表示が崩れるのを防ぐ）。
  it('does not constrain standalone details to the trigger rectangle', () => {
    expect(
      resolveSessionDetailsCollisionBoundary(document.createElement('button')),
    ).toBeNull();
  });

  // 【補足】Web Shell ルートが無い環境（埋め込み等）では <aside> 自身にフォールバックし、
  // アンカーが null の場合は（オプショナルチェーンで例外にならず）null を返すことを確認する。
  it('falls back to the sidebar when no WebShell root is present', () => {
    const sidebar = document.createElement('aside');

    expect(resolveSessionDetailsCollisionBoundary(sidebar)).toBe(sidebar);
    expect(resolveSessionDetailsCollisionBoundary(null)).toBeNull();
  });
});
