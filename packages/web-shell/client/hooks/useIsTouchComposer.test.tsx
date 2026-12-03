// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: useIsTouchComposer.ts の単体テスト。
// useIsTouchComposer は「入力欄（composer）を CodeMirror にするか、モバイル向けの素の <textarea> にするか」を
// マウント時に一度だけ決めるフック。isCoarsePointerDevice は URL 指定に関係なく「物理的にタッチ主体の端末か」を返す関数。
// 偽の matchMedia と navigator.maxTouchPoints、URL クエリ（?composer=...）を組み合わせて判定ロジックを検証する。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  TOUCH_COMPOSER_QUERY,
  isCoarsePointerDevice,
  useIsTouchComposer,
} from './useIsTouchComposer';

// 【補足】React に「テスト環境なので更新は act() で包まれる」と知らせるフラグ（無いと警告が出る）。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】テストで差し替える matchMedia と maxTouchPoints の元の定義を保存し、afterEach で復元する。
// maxTouchPoints は Navigator.prototype 上の getter なので、プロパティ記述子（descriptor）ごと保存している。
const originalMatchMedia = window.matchMedia;
const originalMaxTouchPoints = Object.getOwnPropertyDescriptor(
  Navigator.prototype,
  'maxTouchPoints',
);
let root: Root | null = null;
let container: HTMLDivElement | null = null;

// 【補足】各テスト後の後始末: React ツリーのアンマウント、matchMedia/maxTouchPoints の復元、
// URL を '/' に戻す（?composer=... の上書き指定が次のテストに残らないようにするため）。
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  window.matchMedia = originalMatchMedia;
  if (originalMaxTouchPoints) {
    Object.defineProperty(
      Navigator.prototype,
      'maxTouchPoints',
      originalMaxTouchPoints,
    );
  } else {
    delete (navigator as unknown as Record<string, unknown>)['maxTouchPoints'];
  }
  window.history.replaceState({}, '', '/');
});

// 【補足】クエリ文字列ごとに matches を指定できる偽の matchMedia をインストールする。
// fire(query, matches) で特定クエリの change リスナーに通知でき、listenerCount() で
// フックが change を購読したか（＝リスナー登録数）を確認できる。
function installMatchMedia(matchesByQuery: Record<string, boolean>) {
  const listeners: Array<{
    query: string;
    cb: (event: MediaQueryListEvent) => void;
  }> = [];
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: matchesByQuery[query] ?? false,
    media: query,
    onchange: null,
    addEventListener: (
      _type: string,
      cb: (event: MediaQueryListEvent) => void,
    ) => listeners.push({ query, cb }),
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => true,
  })) as unknown as typeof window.matchMedia;
  return {
    fire(query: string, matches: boolean) {
      matchesByQuery[query] = matches;
      act(() => {
        listeners
          .filter((l) => l.query === query)
          .forEach((l) => l.cb({ matches } as MediaQueryListEvent));
      });
    },
    listenerCount: () => listeners.length,
  };
}

// 【補足】navigator.maxTouchPoints（端末が報告する同時タッチ点数）を上書きする。
// configurable: true にしておかないと afterEach で再定義できない。
function setMaxTouchPoints(value: number) {
  Object.defineProperty(navigator, 'maxTouchPoints', {
    value,
    configurable: true,
  });
}

// 【補足】フックを呼ぶ Probe コンポーネントを描画し、最新の戻り値を読む関数を返す簡易版 renderHook。
function renderHook(): { value: () => boolean } {
  let latest = false;
  function Probe() {
    latest = useIsTouchComposer();
    return null;
  }
  container = document.createElement('div');
  document.body.appendChild(container);
  act(() => {
    root = createRoot(container!);
    root.render(<Probe />);
  });
  return { value: () => latest };
}

describe('useIsTouchComposer', () => {
  // 【補足】典型的なスマホ/タブレット（メディアクエリ一致 + タッチ点あり）では textarea 版になることを確認。
  it('returns true when the coarse-pointer query matches and touch points exist', () => {
    installMatchMedia({ [TOUCH_COMPOSER_QUERY]: true });
    setMaxTouchPoints(5);
    expect(renderHook().value()).toBe(true);
  });

  it('activates on coarse-pointer devices even without reported touch points', () => {
    // Playwright's stock WebKit iPhone profiles match the media query but
    // report maxTouchPoints === 0, and some TV browsers do the same. The
    // media query alone decides: the textarea is a safe fallback wherever
    // the primary pointer is coarse and cannot hover.
    // Playwright 標準の WebKit iPhone プロファイルはメディアクエリには一致するが
    // maxTouchPoints === 0 を報告し、一部の TV 向けブラウザも同様。判定はメディアクエリだけで行う:
    // 主ポインターが粗く（coarse）ホバーできない端末であれば、textarea は安全なフォールバックだからである。
    installMatchMedia({ [TOUCH_COMPOSER_QUERY]: true });
    setMaxTouchPoints(0);
    expect(renderHook().value()).toBe(true);
  });

  it('returns false on hover-capable touch devices (touch laptops)', () => {
    // (hover: none) and (pointer: coarse) does not match a laptop with a
    // touchscreen plus trackpad, even though maxTouchPoints > 0.
    // (hover: none) and (pointer: coarse) は、タッチスクリーンとトラックパッドを両方持つノート PC には
    // 一致しない（maxTouchPoints > 0 であっても）。そのためデスクトップ用 CodeMirror のままになる。
    installMatchMedia({ [TOUCH_COMPOSER_QUERY]: false });
    setMaxTouchPoints(10);
    expect(renderHook().value()).toBe(false);
  });

  // 【補足】matchMedia が無い環境（サーバー側描画や jsdom 既定）では安全側の false（CodeMirror）になることを確認。
  it('returns false when matchMedia is unavailable (SSR / jsdom default)', () => {
    (window as unknown as Record<string, unknown>)['matchMedia'] = undefined;
    setMaxTouchPoints(5);
    expect(renderHook().value()).toBe(false);
  });

  // 【補足】URL クエリ ?composer=textarea で、デスクトップでも textarea 版を強制できることを確認（デバッグ・検証用）。
  it('honors ?composer=textarea as a force-on override', () => {
    installMatchMedia({ [TOUCH_COMPOSER_QUERY]: false });
    setMaxTouchPoints(0);
    window.history.replaceState({}, '', '/?composer=textarea');
    expect(renderHook().value()).toBe(true);
  });

  // 【補足】逆に ?composer=codemirror でタッチ端末でも CodeMirror 版を強制できること（逃げ道）を確認。
  it('honors ?composer=codemirror as a force-off escape hatch on touch devices', () => {
    installMatchMedia({ [TOUCH_COMPOSER_QUERY]: true });
    setMaxTouchPoints(5);
    window.history.replaceState({}, '', '/?composer=codemirror');
    expect(renderHook().value()).toBe(false);
  });

  it('freezes the choice at mount and ignores later media changes', () => {
    // Swapping editor backends mid-session would drop composer state, so the
    // hook intentionally does not subscribe to media query changes.
    // セッション途中でエディター実装を差し替えると入力欄の状態（下書き等）が失われるため、
    // このフックは意図的にメディアクエリの変化を購読しない。
    // 【補足】そのため fire() 後も値は false のままで、リスナー登録数も 0 であることを確認している。
    const media = installMatchMedia({ [TOUCH_COMPOSER_QUERY]: false });
    setMaxTouchPoints(0);
    const probe = renderHook();
    expect(probe.value()).toBe(false);
    media.fire(TOUCH_COMPOSER_QUERY, true);
    expect(probe.value()).toBe(false);
    expect(media.listenerCount()).toBe(0);
  });
});

describe('isCoarsePointerDevice', () => {
  it('detects the device truth regardless of the URL override', () => {
    // Focus gating keys off the physical device: even when the user forces
    // the CodeMirror path via ?composer=codemirror, programmatic focus must
    // stay suppressed on touch devices.
    // フォーカス制御は物理的な端末の性質で決める: ユーザーが ?composer=codemirror で CodeMirror を
    // 強制した場合でも、タッチ端末ではプログラムからのフォーカス（＝ソフトウェアキーボードの勝手な表示）を
    // 抑止し続けなければならない。
    installMatchMedia({ [TOUCH_COMPOSER_QUERY]: true });
    setMaxTouchPoints(5);
    window.history.replaceState({}, '', '/?composer=codemirror');
    expect(isCoarsePointerDevice()).toBe(true);
  });

  // 【補足】マウス等の精細なポインターの端末では false を返すことを確認。
  it('returns false on fine-pointer devices', () => {
    installMatchMedia({ [TOUCH_COMPOSER_QUERY]: false });
    setMaxTouchPoints(0);
    expect(isCoarsePointerDevice()).toBe(false);
  });
});
