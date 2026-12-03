// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: useIsLargeScreen.ts（画面幅が 1024px 以上の「大画面」かを返すフック）の単体テスト。
// jsdom には本物の matchMedia が無いため、テストごとに偽の matchMedia を差し込み、
// 初期値・ブレークポイントをまたぐ変化・matchMedia 非対応環境での挙動を検証する。
// このフックの結果は client/App.tsx 等で分割表示（split view）など大画面専用 UI の表示可否に使われる。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { useIsLargeScreen } from './useIsLargeScreen';

// 【補足】React に「テスト環境なので更新は act() で包まれる」と知らせるフラグ（無いと警告が出る）。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】テストで window.matchMedia を差し替えるため、元の値を保存して afterEach で戻す。
const originalMatchMedia = window.matchMedia;
let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  window.matchMedia = originalMatchMedia;
});

// 【補足】偽の matchMedia をインストールするヘルパー。
// 返す MediaQueryList 風オブジェクトは matches を getter で返し、addEventListener で登録された
// change リスナーを保持する。戻り値の set(next) を呼ぶと matches を書き換えてリスナーへ通知し、
// 「ウィンドウ幅がブレークポイントをまたいだ」状況を再現できる。
function installMatchMedia(initial: boolean) {
  let matches = initial;
  let listeners: Array<(event: MediaQueryListEvent) => void> = [];
  const mql = {
    get matches() {
      return matches;
    },
    media: '',
    onchange: null,
    addEventListener: (
      _type: string,
      cb: (event: MediaQueryListEvent) => void,
    ) => listeners.push(cb),
    removeEventListener: (
      _type: string,
      cb: (event: MediaQueryListEvent) => void,
    ) => {
      listeners = listeners.filter((l) => l !== cb);
    },
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => true,
  };
  window.matchMedia = vi
    .fn()
    .mockReturnValue(mql) as unknown as typeof window.matchMedia;
  return {
    set(next: boolean) {
      matches = next;
      act(() => {
        listeners.forEach((l) => l({ matches } as MediaQueryListEvent));
      });
    },
  };
}

// 【補足】フックの値を <span> に文字列で描画するだけのテスト用コンポーネント。value() で読み取る。
function Probe() {
  const isLarge = useIsLargeScreen();
  return <span data-testid="value">{String(isLarge)}</span>;
}

function render(): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root!.render(<Probe />));
}

function value(): string | undefined {
  return (
    container?.querySelector('[data-testid="value"]')?.textContent ?? undefined
  );
}

describe('useIsLargeScreen', () => {
  // 【補足】初回レンダー時点で matchMedia().matches の値がそのまま使われることを確認
  // （useEffect 後に値が変わると大画面 UI が一瞬ちらつくため、同期的な初期化が必要）。
  it('seeds synchronously from the initial media match', () => {
    installMatchMedia(true);
    render();
    expect(value()).toBe('true');
  });

  // 【補足】小さい画面では初期値が false であることを確認。
  it('starts false on small screens', () => {
    installMatchMedia(false);
    render();
    expect(value()).toBe('false');
  });

  // 【補足】change イベントを購読しており、幅がブレークポイントをまたぐたびに値が追従することを確認。
  it('reacts to viewport crossing the breakpoint', () => {
    const media = installMatchMedia(true);
    render();
    expect(value()).toBe('true');
    media.set(false);
    expect(value()).toBe('false');
    media.set(true);
    expect(value()).toBe('true');
  });

  // 【補足】matchMedia が存在しない環境でも例外を出さず false にフォールバックすることを確認。
  it('degrades to false when matchMedia is unavailable', () => {
    // Some locked-down/embedded browsers omit matchMedia entirely.
    // 制限の厳しいブラウザや組み込みブラウザの中には、matchMedia 自体を持たないものがある。
    (window as unknown as { matchMedia?: unknown }).matchMedia =
      undefined as unknown as typeof window.matchMedia;
    render();
    expect(value()).toBe('false');
  });
});
