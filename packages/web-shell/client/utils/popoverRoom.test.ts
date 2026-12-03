// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import { popoverTopEdge, readPopoverSafeTop } from './popoverRoom';

// 【補足】このファイルの役割: utils/popoverRoom.ts のテスト（jsdom 環境で DOM を疑似的に動かす）。
// 入力欄（components/ChatEditor.tsx）の上に出すポップオーバー（補完候補リストなど）が、
// スクロール領域や固定ヘッダーで切れないよう「上端をどこまで使えるか」を計算する。
// - readPopoverSafeTop: CSS 変数 --web-shell-popover-safe-top を読む（未宣言なら undefined）。
// - popoverTopEdge: 祖先のうち overflow で切り取る（clipping）要素の上端と safe top の最大値を返す。
// jsdom はレイアウト計算をしないため、getBoundingClientRect をモックして各要素の top を与えている。

// 【補足】各テスト後にモックを戻し、追加した DOM 要素を消してテスト間の干渉を防ぐ。
afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

// 【補足】要素ごとの top 値を Map で指定する。Map にない要素は -1000（画面よりはるか上）を返すので、
// 計算結果に影響しない。`function (this: HTMLElement)` はアロー関数ではなく通常関数にすることで、
// 呼び出し対象の要素を this として受け取るための書き方。
function mockTops(tops: Map<Element, number>) {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
    function (this: HTMLElement) {
      return { top: tops.get(this) ?? -1000 } as DOMRect;
    },
  );
}

describe('readPopoverSafeTop', () => {
  // 【補足】「未宣言（undefined）」と「明示的に 0px」を区別できること。0 を falsy として扱うと区別が消えるため。
  it('tells an undeclared safe top from a declared zero', () => {
    const element = document.createElement('div');
    document.body.append(element);
    expect(readPopoverSafeTop(element)).toBeUndefined();
    element.style.setProperty('--web-shell-popover-safe-top', '0px');
    expect(readPopoverSafeTop(element)).toBe(0);
    element.style.setProperty('--web-shell-popover-safe-top', '64px');
    expect(readPopoverSafeTop(element)).toBe(64);
  });
});

describe('popoverTopEdge', () => {
  it('stays below the lowest clipping edge and the declared safe top', () => {
    const shell = document.createElement('div');
    const body = document.createElement('div');
    const pane = document.createElement('div');
    const wrapper = document.createElement('div');
    const anchor = document.createElement('div');
    shell.style.overflowY = 'hidden';
    body.style.overflowY = 'hidden';
    pane.style.overflowY = 'auto';
    shell.append(body);
    body.append(pane);
    pane.append(wrapper);
    wrapper.append(anchor);
    document.body.append(shell);
    // The scrolled pane's box starts above the body that clips it, so the
    // edge is the lowest clipping top, not the nearest or the outermost one.
    // スクロールしている pane の箱は、それを切り取る body より上から始まっている。
    // そのため上端は「最も近い」でも「最も外側」でもなく、切り取り要素の top のうち最も下（最大）のものになる。
    // 【補足】例: shell=0, body=53, pane=30 → 最大値 53 が答え。
    mockTops(
      new Map<Element, number>([
        [shell, 0],
        [body, 53],
        [pane, 30],
        [wrapper, 90],
        [anchor, 200],
      ]),
    );

    // The unclipped wrapper and the anchor itself do not bound the popover.
    // 切り取りを行わない wrapper や anchor 自身はポップオーバーの境界にならない。
    // 【補足】safe top（64px）を宣言すると、切り取り上端（53）より大きいので 64 が採用される。
    expect(popoverTopEdge(anchor)).toBe(53);
    anchor.style.setProperty('--web-shell-popover-safe-top', '64px');
    expect(popoverTopEdge(anchor)).toBe(64);
  });

  // 【補足】切り取る祖先がなければビューポート上端（0）を返す。
  it('falls back to the viewport top without clipping ancestors', () => {
    const anchor = document.createElement('div');
    document.body.append(anchor);
    mockTops(new Map<Element, number>([[anchor, 200]]));

    expect(popoverTopEdge(anchor)).toBe(0);
  });

  // The desktop empty-chat pane clips with overflow-y: auto, so `auto` alone
  // must bound the popover even with no other clipping ancestor.
  // デスクトップ版の空チャット画面の pane は overflow-y: auto で切り取るため、
  // 他に切り取る祖先がなくても `auto` 単独でポップオーバーの境界にならなければならない。
  it('treats an auto-scrolling pane as a clipping edge', () => {
    const pane = document.createElement('div');
    const anchor = document.createElement('div');
    pane.style.overflowY = 'auto';
    pane.append(anchor);
    document.body.append(pane);
    mockTops(
      new Map<Element, number>([
        [pane, 70],
        [anchor, 200],
      ]),
    );

    expect(popoverTopEdge(anchor)).toBe(70);
  });
});
