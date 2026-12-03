// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { usePrefersReducedMotion } from './usePrefersReducedMotion';

// 【補足】このファイルの役割: usePrefersReducedMotion フック（OS の「動きを減らす」設定
// = CSS メディアクエリ prefers-reduced-motion を React の状態として返す）の単体テスト。
// jsdom には本物の matchMedia の変更通知が無いため、window.matchMedia をスパイで差し替え、
// 「設定値の読み取り」「change イベントでの追従」「アンマウント時のリスナー解除」を検証する。
// 被テスト側: client/hooks/usePrefersReducedMotion.ts（利用側は client/App.tsx）。

// 【補足】各テスト後に vi.spyOn で差し替えた window.matchMedia を元に戻す。
// 戻さないと後続テストにモックが残り、結果が汚染される。
afterEach(() => {
  vi.restoreAllMocks();
});

describe('usePrefersReducedMotion', () => {
  // 【補足】システム設定が変わったときに表示が更新されることを検証する。
  // 手順: 1) 初期値 false で描画 → 'false' を確認
  // 2) matches を true にして登録済みリスナーを手動で呼ぶ（OS 設定変更の疑似再現）→ 'true' を確認
  // 3) アンマウント後にリスナーが全て解除されている（メモリリークが無い）ことを確認。
  it('updates when the system preference changes', () => {
    // 【補足】matches は getter 経由で読むので、後から書き換えるとモックの返す値も変わる。
    // listeners はフックが addEventListener で登録したコールバックを保持する集合。
    let matches = false;
    const listeners = new Set<() => void>();
    vi.spyOn(window, 'matchMedia').mockImplementation(
      () =>
        ({
          get matches() {
            return matches;
          },
          addEventListener: (_type, listener) => {
            listeners.add(listener as () => void);
          },
          removeEventListener: (_type, listener) => {
            listeners.delete(listener as () => void);
          },
        }) as MediaQueryList,
    );

    // 【補足】フックはコンポーネント内でしか呼べないため、結果を data 属性に書き出す
    // 最小限のテスト用コンポーネント（Harness）を用意して DOM 経由で値を確認する。

    function Harness() {
      const reducedMotion = usePrefersReducedMotion();
      return <div data-reduced-motion={reducedMotion} />;
    }

    const container = document.createElement('div');
    const root = createRoot(container);
    // 【補足】act() は React の状態更新・effect を同期的に反映させてから次へ進むためのラッパー。
    act(() => root.render(<Harness />));
    expect(
      container
        .querySelector('[data-reduced-motion]')
        ?.getAttribute('data-reduced-motion'),
    ).toBe('false');

    act(() => {
      matches = true;
      for (const listener of listeners) listener();
    });
    expect(
      container
        .querySelector('[data-reduced-motion]')
        ?.getAttribute('data-reduced-motion'),
    ).toBe('true');

    act(() => root.unmount());
    expect(listeners).toHaveLength(0);
  });
});
