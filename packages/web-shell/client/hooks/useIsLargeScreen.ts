/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 画面幅が「大画面」（既定 1024px 以上）かどうかを
// matchMedia で判定し、React の状態として返すフック。分割表示（split view）など
// 大画面専用の UI の表示可否に使う。
// 主な利用側: client/App.tsx、client/components/ChatEditor.tsx。
import { useEffect, useState } from 'react';

/**
 * The width at or above which the app is considered a "large screen" for
 * layouts such as split view.
 *
 * 日本語
 * この幅以上で、分割表示などのレイアウト向けに「大画面」とみなす。
 */
export const LARGE_SCREEN_QUERY = '(min-width: 1024px)';

/**
 * Tracks whether the viewport currently matches a large-screen media query.
 *
 * Mirrors the inline `matchMedia` pattern already used for the mobile drawer:
 * seed synchronously from `matchMedia().matches` so the first render is correct
 * (no flash), then subscribe to `change`. Degrades to `false` when `matchMedia`
 * is unavailable (SSR / the jsdom test default), which keeps large-screen-only
 * entry points hidden unless a test explicitly opts in.
 *
 * 日本語
 * ビューポートが大画面のメディアクエリに現在一致しているかを追跡する。
 *
 * モバイル用ドロワーで既に使っているインラインの `matchMedia` パターンを踏襲する:
 * 初期値を `matchMedia().matches` から同期的に決めて初回描画を正しくし（ちらつき無し）、
 * その後 `change` を購読する。`matchMedia` が使えない環境（SSR や jsdom テストの既定）では
 * `false` にフォールバックし、テストが明示的に有効化しない限り大画面専用の入口を隠す。
 * 【補足】useState に関数を渡すと初回描画時だけ評価される（遅延初期化）。
 */
export function useIsLargeScreen(query: string = LARGE_SCREEN_QUERY): boolean {
  const [isLarge, setIsLarge] = useState<boolean>(() => matchesQuery(query));

  useEffect(() => {
    if (
      typeof window === 'undefined' ||
      typeof window.matchMedia !== 'function'
    ) {
      return;
    }
    const mql = window.matchMedia(query);
    // Re-sync in case the viewport changed between the initial render and this
    // effect running (e.g. a resize during hydration).
    // 初回描画からこの effect 実行までにビューポートが変わった場合に備えて
    // 再同期する（例: ハイドレーション中のリサイズ）。
    setIsLarge(mql.matches);
    const handler = (event: MediaQueryListEvent) => setIsLarge(event.matches);
    mql.addEventListener('change', handler);
    return () => mql.removeEventListener('change', handler);
  }, [query]);

  return isLarge;
}

function matchesQuery(query: string): boolean {
  if (
    typeof window === 'undefined' ||
    typeof window.matchMedia !== 'function'
  ) {
    return false;
  }
  return window.matchMedia(query).matches;
}
