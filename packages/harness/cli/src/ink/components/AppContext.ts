/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: Ink アプリ全体の操作（終了・再描画・画面リセットなど）を
// 子コンポーネントへ渡すための React コンテキスト（Context）を定義する。
// コンテキストは「Provider で上位から値を流し、useContext で下位が受け取る」仕組みで、
// props のバケツリレーを避ける依存性注入（DI）のような役割を持つ。
// 値を供給するのは ink/components/App.tsx、読むのは ink/hooks/use-app.ts の useApp() と、
// 'ink' の AppContext として再エクスポートされたものを使う src/ui/AppContainer.tsx
// （setOptions / dumpCurrentFrame を取り出す）。
// 注意: src/ui/contexts/AppContext.ts は名前が同じだが別物（アプリ状態用のコンテキスト）。

import { createContext } from 'react';

export type Props = {
  /**
   * Exit (unmount) the whole Ink app.
   */
  // Ink アプリ全体を終了し、アンマウントする。
  readonly exit: (error?: Error) => void;

  /**
   * Schedule a normal render. The renderer decides which terminal cells need
   * to be updated.
   */
  // 通常の描画を予約する。
  // 更新が必要な端末セルは描画側が決める。
  readonly rerender: () => void;

  /** Rebuild the main-screen viewport without clearing native scrollback. */
  // 端末のスクロール履歴を保ったまま、メイン画面の表示範囲を構築し直す。
  readonly requestViewportReset?: () => void;

  /** Replace the active transcript and rebuild its complete native history. */
  // 表示中の会話記録を置き換え、端末の履歴全体を再構築する。
  readonly requestTranscriptReplacement?: () => void;

  // --- GMN extensions (from npm ink, not part of the core engine) ---
  // These are optional methods that GMN's AppContainer.tsx destructures
  // from InkAppContext.
  // npm の Ink に由来する GMN 固有の任意メソッド。
  // コアエンジンの外にあり、GMN の AppContainer.tsx が InkAppContext から取り出して使う。

  /**
   * Update runtime rendering options (e.g. stickyHeadersInBackbuffer).
   */
  // stickyHeadersInBackbuffer など、実行時の描画オプションを更新する。
  readonly setOptions?: (opts: Record<string, unknown>) => void;

  /**
   * Mark the previous frame as untrustworthy so the next render does a
   * full-damage diff instead of the per-node fast path. Lighter than
   * requestViewportReset() — no immediate screen clear or stdout write.
   */
  // 前フレームを信頼できない状態として記し、次回はノードごとの高速経路を使わず画面全体の差分を取る。
  // 即座に画面を消したり標準出力に書いたりしないため、requestViewportReset() より軽い。
  readonly invalidatePrevFrame?: () => void;

  /** Explicitly destroy the active screen and native scrollback. */
  // 現在の画面と端末のスクロール履歴を明示的に消去する。
  readonly clearConversation?: () => void;

  /**
   * Dump the current rendered frame to a file for debugging.
   */
  // デバッグ用に現在描画済みのフレームをファイルに書き出す。
  readonly dumpCurrentFrame?: (filename: string) => void;

  /**
   * Start recording rendered frames to a file.
   */
  // 描画したフレームのファイルへの記録を開始する。
  readonly startRecording?: (filename: string) => void;

  /**
   * Stop recording rendered frames.
   */
  // 描画したフレームの記録を停止する。
  readonly stopRecording?: () => void;
};

/**
 * `AppContext` is a React context, which exposes a method to manually exit the app (unmount).
 */
// AppContext は React コンテキストで、アプリを明示的に終了してアンマウントするメソッドを提供する。
// 【補足】createContext の引数は Provider が無い場合の既定値。何もしない関数を入れておくことで、
// テストなど Provider 外で描画しても exit() 等の呼び出しで例外にならない。
// `?` 付きの任意メソッドは既定値に含まれないため、呼び出し側は `?.()` などで存在を確認する。
// eslint-disable-next-line @typescript-eslint/naming-convention
const AppContext = createContext<Props>({
  exit() {},
  rerender() {},
  setOptions() {},
});

// eslint-disable-next-line custom-rules/no-top-level-side-effects
AppContext.displayName = 'InternalAppContext';

export default AppContext;
