// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TOUCH_SIDEBAR_MEDIA_QUERY,
  useTouchSidebarActions,
} from './use-touch-sidebar-actions';

// 【補足】このファイルの役割: use-touch-sidebar-actions.ts の useTouchSidebarActions フックのテスト。
// タッチ端末（`(pointer: coarse)` に一致）やモバイルのドロワー表示時に、サイドバーの行アクションを
// ホバーメニューではなくアクションシートで出す判定が正しいかを確認する。呼び出し元は WebShellSidebar.tsx。
// jsdom には本物の window.matchMedia が無いため、各テストで Object.defineProperty を使って
// vi.fn() のモックに差し替え、メディアクエリの一致状態を自由に操作している。
//
// 【補足】React を実 DOM に描画するための入れ物（container）と React のルート、元の matchMedia の退避先。
let container: HTMLDivElement;
let root: Root;
let originalMatchMedia: typeof window.matchMedia;

// 【補足】フックの戻り値を data-* 属性に書き出すだけの検査用コンポーネント（Probe=探針）。
// フックはコンポーネント内でしか呼べないため、こうした小さなラッパー越しに結果を観測する。
function Probe({ mobileOpen = false }: { mobileOpen?: boolean }) {
  const { isTouchActions, useActionSheet } = useTouchSidebarActions(mobileOpen);
  return (
    <div
      data-touch={String(isTouchActions)}
      data-sheet={String(useActionSheet)}
    />
  );
}

// 【補足】テストごとに新しい container と React ルート（createRoot）を用意し、元の matchMedia を退避する。
beforeEach(() => {
  originalMatchMedia = window.matchMedia;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

// 【補足】アンマウントと DOM 片付けを行い、差し替えた matchMedia を元に戻す（他テストへの影響を防ぐ）。
// act() は React の状態更新・エフェクトを確定させてから次へ進むためのテスト用ラッパー。
afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: originalMatchMedia,
  });
});

describe('useTouchSidebarActions', () => {
  // 【補足】デスクトップ相当（matchMedia が常に不一致）で mobileOpen も false なら、タッチ扱いにならない。
  // また正しいメディアクエリ文字列で matchMedia を呼んでいることも確認する。
  it('defaults to false on desktop when mobileOpen is false', () => {
    const matchMedia = vi.fn().mockReturnValue({
      matches: false,
      media: TOUCH_SIDEBAR_MEDIA_QUERY,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: matchMedia,
    });

    act(() => {
      root.render(<Probe />);
    });

    const el = container.firstElementChild as HTMLElement;
    expect(matchMedia).toHaveBeenCalledWith(TOUCH_SIDEBAR_MEDIA_QUERY);
    expect(el.dataset.touch).toBe('false');
    expect(el.dataset.sheet).toBe('false');
  });

  // 【補足】モバイルのドロワー表示中（mobileOpen=true）なら、メディアクエリが不一致でもタッチ扱いにする。
  it('enables touch actions when mobileOpen is true even if matchMedia is false', () => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn().mockReturnValue({
        matches: false,
        media: TOUCH_SIDEBAR_MEDIA_QUERY,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }),
    });

    act(() => {
      root.render(<Probe mobileOpen />);
    });

    const el = container.firstElementChild as HTMLElement;
    expect(el.dataset.touch).toBe('true');
    expect(el.dataset.sheet).toBe('true');
  });

  // 【補足】iPad へのキーボード着脱などでポインター種別が変わったとき、MediaQueryList の change イベントに
  // 追従して表示が切り替わることを確認する。モックの addEventListener で登録されたコールバックを
  // listener に捕まえておき、テストから直接呼び出して change イベントを擬似的に発火させている。
  it('reacts to MediaQueryList change events (e.g. iPad keyboard attach/detach)', () => {
    let listener: ((event: MediaQueryListEvent) => void) | undefined;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn((query: string) => ({
        matches: query === TOUCH_SIDEBAR_MEDIA_QUERY,
        media: query,
        addEventListener: (
          _type: string,
          cb: (event: MediaQueryListEvent) => void,
        ) => {
          if (query === TOUCH_SIDEBAR_MEDIA_QUERY) listener = cb;
        },
        removeEventListener: vi.fn(),
      })),
    });

    act(() => {
      root.render(<Probe />);
    });
    const el = container.firstElementChild as HTMLElement;
    expect(el.dataset.touch).toBe('true');

    act(() => {
      listener?.({ matches: false } as MediaQueryListEvent);
    });
    expect(el.dataset.touch).toBe('false');
    expect(el.dataset.sheet).toBe('false');

    act(() => {
      listener?.({ matches: true } as MediaQueryListEvent);
    });
    expect(el.dataset.touch).toBe('true');
    expect(el.dataset.sheet).toBe('true');
  });
});
