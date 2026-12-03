// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  discardMirror,
  touchLayoutFingerprint,
  visualLineStartsAround,
} from './touchCaret';

// 【補足】このファイルの役割: utils/touchCaret.ts の単体テスト。
// スマホ等のタッチ端末では Web Shell の入力欄（textarea）の上に「カーソル移動キー」の行が表示され、
// hooks/useComposerCore.ts がそのキーでキャレット（カーソル）を動かす。上下移動では「改行文字」単位ではなく、
// 画面上で折り返されて見えている行（visual line）単位で動かす必要があるため、textarea と同じスタイルを
// コピーした非表示の div（ミラー要素、data-web-shell-caret-mirror 属性付き）を作って行の位置を測る。
// このテストは主に次を検証する:
// 1. Intl.Segmenter が使えない環境での文字境界（grapheme）計算のフォールバック。
// 2. ミラー要素のライフサイクル（textarea 1 つにつき 1 個、レイアウト変化で作り直し、discardMirror で削除）と、
//    幅の測り方（小数幅、transform の影響除外、スクロールバーの二重減算防止）。
// 先頭の `@vitest-environment jsdom` により DOM を模倣した環境で動く。jsdom は実際のレイアウト計算をしないため、
// clientWidth などは Object.defineProperty で値を差し替えている。

// 【補足】テスト用の textarea を作って document に追加するヘルパー。jsdom では clientWidth が常に 0 で
// ミラーが作られない（幅 0 なら getMirror が null を返す）ため、指定幅を返すよう上書きしている。
function host(width = 300): HTMLTextAreaElement {
  const el = document.createElement('textarea');
  Object.defineProperty(el, 'clientWidth', {
    value: width,
    configurable: true,
  });
  document.body.appendChild(el);
  return el;
}

describe('grapheme fallback', () => {
  // 【補足】JavaScript の文字列は UTF-16 なので、絵文字などは 2 つのコード単位（サロゲートペア）で表される。
  // Intl.Segmenter を undefined にスタブしてフォールバック経路を強制し、上位サロゲート（\uD800）の直後が
  // 普通の文字（A）のときは 2 つを組にせず別々の境界とし、正しいペア（\uD800\uDC00）は 1 文字として扱うことを確認する。
  // 【推測】vi.resetModules() + 動的 import は、スタブした Intl の下で新しいモジュールインスタンスを使い、
  // 他テストへ状態を持ち越さないための念押し（現在の実装は呼び出しごとに Segmenter の有無を判定している）。
  // finally でスタブとモジュールキャッシュを元に戻す。
  it('does not pair a high surrogate with an ordinary code unit', async () => {
    vi.stubGlobal('Intl', { ...Intl, Segmenter: undefined });
    vi.resetModules();
    try {
      const { graphemeBoundaries, nextGraphemeBoundary } = await import(
        './touchCaret'
      );
      expect(graphemeBoundaries('\uD800A')).toEqual([0, 1, 2]);
      expect(nextGraphemeBoundary('\uD800A', 0)).toBe(1);
      expect(graphemeBoundaries('\uD800\uDC00A')).toEqual([0, 2, 3]);
      expect(nextGraphemeBoundary('\uD800\uDC00A', 0)).toBe(2);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});

describe('touch caret mirror lifecycle', () => {
  // 【補足】Web フォントの読み込み状態（document.fonts.status）が loading → loaded に変わると文字幅が変わり得るので、
  // レイアウトの指紋（fingerprint）が変わってミラーが作り直されること、かつ古いミラーは残らず常に 1 個であることを確認する。
  // document.fonts は jsdom にないため getter を差し替え、finally で元のプロパティ定義に戻している。
  it('replaces the mirror when font readiness changes', () => {
    const el = host();
    const oldDescriptor = Object.getOwnPropertyDescriptor(document, 'fonts');
    const state = { status: 'loading' };
    Object.defineProperty(document, 'fonts', {
      configurable: true,
      get: () => state,
    });
    const mirror = () =>
      document.querySelector('[data-web-shell-caret-mirror]');
    try {
      visualLineStartsAround(el, 'abc', 3);
      const first = mirror();
      state.status = 'loaded';
      visualLineStartsAround(el, 'abc', 3);
      expect(first).not.toBeNull();
      expect(mirror()).not.toBe(first);
      expect(
        document.querySelectorAll('[data-web-shell-caret-mirror]'),
      ).toHaveLength(1);
    } finally {
      discardMirror(el);
      el.remove();
      if (oldDescriptor) {
        Object.defineProperty(document, 'fonts', oldDescriptor);
      } else {
        Reflect.deleteProperty(document, 'fonts');
      }
    }
  });

  // 【補足】幅を整数に丸めず小数（99.6px → 99.2px）のまま扱うこと。丸めると 0.4px の変化が検出されず、
  // 古いミラー（キャッシュ）が使われて折り返し位置がずれる。指紋の変化とミラー幅の両方を確認する。
  it('uses fractional widths for measurement and cache invalidation', () => {
    const el = host(100);
    el.style.border = '0';
    el.style.width = '99.6px';
    let width = 99.6;
    Object.defineProperty(el, 'offsetWidth', {
      value: 100,
      configurable: true,
    });
    Object.defineProperty(el, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ width }),
    });
    try {
      expect(getComputedStyle(el).width).toBe('99.6px');
      const initialFingerprint = touchLayoutFingerprint(el);
      visualLineStartsAround(el, 'a'.repeat(150), 5);
      width = 99.2;
      el.style.width = '99.2px';
      expect(touchLayoutFingerprint(el)).not.toBe(initialFingerprint);
      visualLineStartsAround(el, 'a'.repeat(150), 5);
      const mirror = document.querySelector<HTMLElement>(
        '[data-web-shell-caret-mirror]',
      );
      expect(mirror).not.toBeNull();
      expect(parseFloat(mirror!.style.width)).toBeCloseTo(99.2, 8);
    } finally {
      discardMirror(el);
      el.remove();
    }
  });

  // 【補足】getBoundingClientRect() は CSS transform（拡大縮小など）適用後の描画上の幅（95）を返すが、
  // 折り返しはレイアウト上の幅（100px）で決まるので、computed style の width を使うことを確認する。
  it('uses layout width instead of the transformed painted rect', () => {
    const el = host(100);
    el.style.width = '100px';
    el.style.border = '0';
    Object.defineProperty(el, 'offsetWidth', {
      value: 100,
      configurable: true,
    });
    Object.defineProperty(el, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ width: 95 }),
    });
    try {
      visualLineStartsAround(el, 'a'.repeat(80), 5);
      const mirror = document.querySelector<HTMLElement>(
        '[data-web-shell-caret-mirror]',
      );
      expect(mirror?.style.width).toBe('100px');
    } finally {
      discardMirror(el);
      el.remove();
    }
  });

  // 【補足】box-sizing: content-box の width はもともとスクロールバー分を含まない。
  // offsetWidth(100) - clientWidth(85) = 15px をスクロールバーとしてさらに引くと二重に減算してしまうため、
  // ミラー幅が 85px のままであることを確認する（2 回呼んでキャッシュ経路も通す）。
  it('does not subtract a native scrollbar twice from content-box widths', () => {
    const el = host(85);
    el.style.width = '85px';
    el.style.boxSizing = 'content-box';
    el.style.padding = '0';
    el.style.border = '0';
    Object.defineProperty(el, 'offsetWidth', {
      value: 100,
      configurable: true,
    });
    try {
      expect(getComputedStyle(el).width).toBe('85px');
      visualLineStartsAround(el, 'a'.repeat(80), 5);
      visualLineStartsAround(el, 'a'.repeat(80), 5);
      const mirror = document.querySelector<HTMLElement>(
        '[data-web-shell-caret-mirror]',
      );
      expect(mirror?.style.width).toBe('85px');
    } finally {
      discardMirror(el);
      el.remove();
    }
  });

  // 【補足】text-indent（先頭行の字下げ）は折り返し位置に影響するので、指紋に含まれ、ミラーにもコピーされること。
  it('copies text indentation and includes it in the layout fingerprint', () => {
    const el = host();
    el.style.textIndent = '30px';
    const initialFingerprint = touchLayoutFingerprint(el);
    el.style.textIndent = '48px';
    try {
      expect(touchLayoutFingerprint(el)).not.toBe(initialFingerprint);
      visualLineStartsAround(el, 'word '.repeat(30), 5);
      const mirror = document.querySelector<HTMLElement>(
        '[data-web-shell-caret-mirror]',
      );
      expect(mirror?.style.textIndent).toBe('48px');
    } finally {
      discardMirror(el);
      el.remove();
    }
  });

  // 【補足】入力内容が変わってもミラーは textarea ごとに 1 個だけ（古いものを document に残すと
  // 下書き全文のコピーがページの寿命まで残りメモリリークになる）。textarea が 2 つなら 2 個、
  // discardMirror() で両方消えることを確認する。
  it('keeps one mirror per textarea across drafts and discards it on demand', () => {
    const el = host();
    const count = () =>
      document.querySelectorAll('[data-web-shell-caret-mirror]').length;
    expect(count()).toBe(0);
    visualLineStartsAround(el, 'abc', 3);
    expect(count()).toBe(1);
    visualLineStartsAround(el, 'abcd', 4);
    expect(count()).toBe(1);
    visualLineStartsAround(el, 'a'.repeat(500), 50);
    expect(count()).toBe(1);
    const second = host();
    visualLineStartsAround(second, 'other', 2);
    expect(count()).toBe(2);
    discardMirror(el);
    discardMirror(second);
    expect(count()).toBe(0);
    el.remove();
    second.remove();
  });

  // 【補足】空の入力でもエラーにならずミラーが作られ、discardMirror() で削除できること。
  it('tolerates an empty draft and discards it too', () => {
    const el = host();
    visualLineStartsAround(el, '', 0);
    expect(
      document.querySelectorAll('[data-web-shell-caret-mirror]').length,
    ).toBe(1);
    discardMirror(el);
    expect(
      document.querySelectorAll('[data-web-shell-caret-mirror]').length,
    ).toBe(0);
    el.remove();
  });
});
