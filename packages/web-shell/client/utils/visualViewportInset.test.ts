/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { visualViewportBottomInset } from './visualViewportInset';

// 【補足】このファイルの役割: visualViewportBottomInset()（utils/visualViewportInset.ts）の単体テスト。
// この関数はモバイルでソフトウェアキーボードが表示されたとき、Web Shell の下端が
// 何ピクセル隠れているかを計算する。App.tsx がその値を使って入力欄（composer）を持ち上げる。
// 引数 1 つ目は Web Shell ルート要素の矩形（bottom/height）、2 つ目はブラウザの
// visualViewport（実際に見えている領域。height/offsetTop/scale）。
// 計算式: min(root.height, max(0, root.bottom - offsetTop - viewport.height))、ただし scale≠1 なら 0。

describe('visualViewportBottomInset', () => {
  // 【補足】キーボードで隠れた量を測れること。1 つ目: 664-0-419=245px 隠れている。
  // 2 つ目: 表示領域が 100px スクロール済み（offsetTop=100）なら 664-100-500=64px だけ持ち上げる。
  it('measures keyboard occlusion and honors a scrolled visual viewport', () => {
    expect(
      visualViewportBottomInset(
        { bottom: 664, height: 664 },
        { height: 419, offsetTop: 0, scale: 1 },
      ),
    ).toBe(245);
    expect(
      visualViewportBottomInset(
        { bottom: 664, height: 664 },
        { height: 500, offsetTop: 100, scale: 1 },
      ),
    ).toBe(64);
  });

  // 【補足】ページに埋め込まれた Web Shell の下端（400）が見えている領域の下端（437）より上にあるなら、
  // キーボードに隠れていないので持ち上げない（負の値は 0 に丸める）。
  it('does not inset an embedded shell that ends above the visible viewport', () => {
    expect(
      visualViewportBottomInset(
        { bottom: 400, height: 400 },
        { height: 437, offsetTop: 0, scale: 1 },
      ),
    ).toBe(0);
  });

  it('never insets more than the shell is tall', () => {
    // A shell shorter than the occluded band (embedded pane, split view) must
    // not lift its composer above its own top edge, so the clamp is part of
    // the contract and not just arithmetic happenstance.
    // （訳）隠れた帯より背の低い Web Shell（埋め込みペインや分割表示）は、入力欄を自分の上端より上に
    // 持ち上げてはならない。よって高さでの上限クランプは仕様の一部であり、たまたまの計算結果ではない。
    // ここでは 400-0-100=300 だが、高さ 200 でクランプされる。
    expect(
      visualViewportBottomInset(
        { bottom: 400, height: 200 },
        { height: 100, offsetTop: 0, scale: 1 },
      ),
    ).toBe(200);
  });

  // 【補足】ピンチズームでも visualViewport は縮むが、それをキーボードと誤認すると
  // ズーム中に入力欄が跳ねてしまう。scale が 1 でなければ 0 を返すことを確認する。
  it('ignores pinch zoom instead of moving the composer', () => {
    expect(
      visualViewportBottomInset(
        { bottom: 664, height: 664 },
        { height: 419, offsetTop: 0, scale: 1.5 },
      ),
    ).toBe(0);
  });
});
