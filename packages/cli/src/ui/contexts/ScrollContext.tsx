/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 会話履歴（トランスクリプト）領域をスクロールさせる操作を、
// 入力欄など別コンポーネントから呼べるように共有する Context。
// - 提供側: layouts/DefaultAppLayout.tsx が <ScrollContext.Provider> で配る。値は ref 経由で
//   components/MainContent.tsx（実際のスクロール領域を持つ）の実装へ委譲するだけのオブジェクト。
// - 利用側: components/InputPrompt.tsx が ↑/↓ キーを履歴スクロールに回すか、
//   入力履歴（過去に入力したプロンプト）の移動に使うかを判断する。
// Provider が無い場合は null（スクロール不可として扱う）。

import { createContext, useContext } from 'react';

export interface ScrollActions {
  // 【補足】delta 行だけスクロールする（負なら上、正なら下）。
  scrollBy: (delta: number) => void;
  /**
   * Whether the transcript has any scrollable overflow at all. Callers routing
   * keys to the transcript use this to leave short conversations alone: with
   * nothing to scroll, ↑/↓ must keep doing input-history navigation instead of
   * becoming dead keys. Deliberately not delta-aware — at an edge of a
   * scrollable transcript the key is still consumed, so a wheel that runs past
   * the top cannot start replaying input history.
   *
   * 日本語
   * トランスクリプトにスクロール可能なはみ出しが少しでもあるかどうか。キーをトランスクリプトへ
   * 振り向ける呼び出し側は、これを使って短い会話には手を出さないようにする。スクロールする
   * 対象が無いときは、↑/↓ は無反応なキーになるのではなく、入力履歴の移動を続けなければならない。
   * 意図的にスクロール方向（delta）を考慮しない。スクロール可能なトランスクリプトの端にいても
   * キーは消費されるので、マウスホイールで先頭を越えて回し続けても入力履歴の再生が始まらない。
   */
  hasScrollableTranscript: () => boolean;
}

export const ScrollContext = createContext<ScrollActions | null>(null);

export function useScrollActions(): ScrollActions | null {
  return useContext(ScrollContext);
}
