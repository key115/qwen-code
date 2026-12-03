/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: タッチ主体の端末（スマホ/タブレット）かを判定し、
// 入力欄（composer）の実装を CodeMirror（デスクトップ用）と素の <textarea>（モバイル用）
// のどちらにするか決める。
// 主な利用側: client/components/ChatEditor.tsx、client/hooks/useComposerCore.ts、
// client/components/WaitingMinigame.tsx、client/App.tsx（isCoarsePointerDevice）。
import { useState } from 'react';

/**
 * Matches devices whose primary interaction is a touchscreen with no hover —
 * phones and tablets. The AND of both features deliberately excludes touch
 * laptops (hover-capable trackpad + touchscreen), which keep the desktop
 * CodeMirror editor.
 *
 * 日本語
 * 主な操作がホバー不可のタッチスクリーンである端末（スマホやタブレット）に一致する。
 * 2 つの条件を AND にしているのは意図的で、タッチ対応ノート PC
 * （ホバー可能なトラックパッド + タッチスクリーン）を除外し、
 * それらではデスクトップ用の CodeMirror エディターを使い続ける。
 */
export const TOUCH_COMPOSER_QUERY = '(hover: none) and (pointer: coarse)';

// The model list also needs the sheet in narrow desktop windows, where its
// nested desktop popover cannot fit beside the composer.
// モデル一覧は、幅の狭いデスクトップウィンドウでもシート表示が必要になる。
// そこではネストしたデスクトップ用ポップオーバーが入力欄の横に収まらないため。
// 【補足】メディアクエリのカンマは OR を意味する（タッチ端末 または 幅 639px 以下）。
export const MODEL_SHEET_QUERY = `${TOUCH_COMPOSER_QUERY}, (max-width: 639px)`;

/**
 * Raw device detection, ignoring the URL override. Used to gate programmatic
 * (non-gesture) `view.focus()` calls: on iOS, focusing an editable element
 * outside a user gesture does not open the keyboard but does claim
 * `document.activeElement`, after which user taps may no longer fire a fresh
 * focus event — the keyboard never appears. That must stay suppressed even
 * when the user forces the CodeMirror path via `?composer=codemirror`.
 *
 * The media query alone decides — deliberately no `navigator.maxTouchPoints`
 * requirement: Playwright's stock WebKit iPhone profiles (and some TV
 * browsers) match the query while reporting zero touch points, and the
 * textarea is a safe fallback wherever the primary pointer is coarse and
 * cannot hover.
 *
 * 日本語
 * URL による上書きを無視した、生の端末判定。プログラムからの（ユーザー操作に
 * よらない）`view.focus()` 呼び出しを抑止する判定に使う。iOS では、ユーザー操作外で
 * 編集可能要素にフォーカスするとキーボードは開かないのに `document.activeElement`
 * だけは奪ってしまい、その後のタップで新たな focus イベントが発火しなくなる
 * ＝キーボードが二度と出ない。そのため、ユーザーが `?composer=codemirror` で
 * CodeMirror 経路を強制した場合でも、この抑止は維持しなければならない。
 *
 * 判定はメディアクエリのみで行う。意図的に `navigator.maxTouchPoints` を条件にしない:
 * Playwright 標準の WebKit iPhone プロファイル（や一部の TV ブラウザ）は、
 * クエリには一致するのにタッチポイント数 0 を報告するためである。主ポインタが
 * 粗く（coarse）ホバーできない環境なら、どこでも textarea が安全な代替になる。
 */
export function isCoarsePointerDevice(): boolean {
  if (
    typeof window === 'undefined' ||
    typeof window.matchMedia !== 'function'
  ) {
    return false;
  }
  return window.matchMedia(TOUCH_COMPOSER_QUERY).matches;
}

function resolveTouchComposer(): boolean {
  if (typeof window !== 'undefined') {
    // Escape hatch for debugging and rollback: ?composer=textarea forces the
    // mobile backend, ?composer=codemirror forces the desktop editor.
    // デバッグや切り戻し用の抜け道: ?composer=textarea でモバイル用実装を、
    // ?composer=codemirror でデスクトップ用エディターを強制する。
    const override = new URLSearchParams(window.location.search).get(
      'composer',
    );
    if (override === 'textarea') return true;
    if (override === 'codemirror') return false;
  }
  return isCoarsePointerDevice();
}

/**
 * Decides once, at mount, whether the composer should use the plain
 * `<textarea>` backend instead of CodeMirror. Intentionally NOT reactive:
 * swapping editor backends mid-session would drop the draft, tags, and
 * pasted images, so the choice is frozen for the lifetime of the component.
 * Degrades to `false` (CodeMirror) when `matchMedia` is unavailable
 * (SSR / the jsdom test default).
 *
 * 日本語
 * 入力欄が CodeMirror の代わりに素の `<textarea>` 実装を使うべきかを、マウント時に
 * 一度だけ決める。意図的にリアクティブ（変化に追従）にしていない: セッション途中で
 * エディター実装を差し替えると、下書き・タグ・貼り付けた画像が失われるため、
 * コンポーネントの生存期間中は選択を固定する。`matchMedia` が使えない環境
 * （SSR や jsdom テストの既定）では `false`（CodeMirror）にフォールバックする。
 * 【補足】useState の setter を受け取らないことで「初回に決めた値を固定」している。
 */
export function useIsTouchComposer(): boolean {
  const [isTouch] = useState<boolean>(resolveTouchComposer);
  return isTouch;
}
