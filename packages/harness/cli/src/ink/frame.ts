/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

import type { Cursor } from './cursor.js';
import type { Size } from './layout/geometry.js';
import type { ScrollHint } from './render-node-to-output.js';
import {
  type CharPool,
  createScreen,
  type HyperlinkPool,
  type Screen,
  type StylePool,
} from './screen.js';

export type Frame = {
  readonly screen: Screen;
  readonly viewport: Size;
  readonly cursor: Cursor;
  /** DECSTBM scroll optimization hint (alt-screen only, null otherwise). */
  // 代替画面での DECSTBM によるスクロール最適化のための情報。
  // それ以外では null。
  readonly scrollHint?: ScrollHint | null;
  /** A ScrollBox has remaining pendingScrollDelta — schedule another frame. */
  // ScrollBox に未反映の pendingScrollDelta が残っているので、次のフレームを予約する。
  readonly scrollDrainPending?: boolean;
};

export function emptyFrame(
  rows: number,
  columns: number,
  stylePool: StylePool,
  charPool: CharPool,
  hyperlinkPool: HyperlinkPool,
): Frame {
  return {
    screen: createScreen(0, 0, stylePool, charPool, hyperlinkPool),
    viewport: { width: columns, height: rows },
    cursor: { x: 0, y: 0, visible: true },
  };
}

export type ViewportResetReason = 'resize' | 'offscreen' | 'recovery';
export type RendererResetReason =
  | ViewportResetReason
  | 'transcript-switch';
export type DestructiveClearReason = 'clear';
export type FlickerReason = RendererResetReason | DestructiveClearReason;

export type FrameEvent = {
  durationMs: number;
  /** Phase breakdown in ms + patch count. Populated when the ink instance
   *  has frame-timing instrumentation enabled (via onFrame wiring). */
  // 各段階の所要時間（ミリ秒）とパッチ数。
  // onFrame 経由で Ink インスタンスのフレーム計測が有効な場合に記録する。
  phases?: {
    /** createRenderer output: DOM → yoga layout → screen buffer */
    // createRenderer の出力は DOM → Yoga レイアウト → 画面バッファの順に生成する。
    renderer: number;
    /** LogUpdate.render(): screen diff → Patch[] (the hot path this PR optimizes) */
    // LogUpdate.render() で画面差分をパッチの配列にする。
    // この変更で最適化する、頻繁に実行される処理。
    diff: number;
    /** optimize(): patch merge/dedupe */
    // optimize() でパッチを結合し、重複を除く。
    optimize: number;
    /** writeDiffToTerminal(): serialize patches → ANSI → stdout */
    // writeDiffToTerminal() でパッチを ANSI に直列化し、標準出力に書く。
    write: number;
    /** Pre-optimize patch count (proxy for how much changed this frame) */
    // 最適化前のパッチ数。
    // このフレームで変わった量の目安になる。
    patches: number;
    /** yoga calculateLayout() time (runs in resetAfterCommit, before onRender) */
    // Yoga の calculateLayout() の時間。
    // onRender の前、resetAfterCommit の中で実行する。
    yoga: number;
    /** React reconcile time: scrollMutated → resetAfterCommit. 0 if no commit. */
    // React の差分調整の時間。
    // scrollMutated から resetAfterCommit までを測る。
    // コミットがなければ 0。
    commit: number;
    /** layoutNode() calls this frame (recursive, includes cache-hit returns) */
    // フレーム中の layoutNode() の呼び出し回数。
    // 再帰呼び出しとキャッシュから即座に戻る場合も含む。
    yogaVisited: number;
    /** measureFunc (text wrap/width) calls — the expensive part */
    // テキストの折り返しや幅を計算する measureFunc の呼び出し回数。
    // 負荷が高い処理。
    yogaMeasured: number;
    /** early returns via _hasL single-slot cache */
    // 一つの結果を保持する _hasL キャッシュからの早期リターン。
    yogaCacheHits: number;
    /** total yoga Node instances alive (create - free). Growth = leak. */
    // 現在生存する Yoga Node インスタンスの総数（作成数から解放数を引いたもの）。
    // 増え続けるならリークを示す。
    yogaLive: number;
  };
  flickers: Array<{
    desiredHeight: number;
    availableHeight: number;
    reason: FlickerReason;
  }>;
};

export type Patch =
  | { type: 'stdout'; content: string }
  | { type: 'clear'; count: number }
  | {
      /** Erase only the active viewport while preserving native scrollback. */
      // 端末自身のスクロール履歴を残し、現在見えている範囲だけを消す。
      type: 'eraseViewport';
      rows: number;
      reason: ViewportResetReason;
    }
  | {
      /** Clear both the active screen and native scrollback. */
      // 現在の画面と端末自身のスクロール履歴の両方を消す。
      type: 'clearTerminal';
      reason: FlickerReason;
    }
  | { type: 'cursorHide' }
  | { type: 'cursorShow' }
  | { type: 'cursorMove'; x: number; y: number }
  | { type: 'cursorTo'; col: number }
  | { type: 'carriageReturn' }
  | { type: 'hyperlink'; uri: string }
  // Pre-serialized style transition string from StylePool.transition() —
  // cached by (fromId, toId), zero allocations after warmup.
  // StylePool.transition() が直列化済みのスタイル切り替え文字列。
  // fromId と toId の組でキャッシュするため、キャッシュが温まれば追加のメモリ確保はない。
  | { type: 'styleStr'; str: string };

export type Diff = Patch[];

/**
 * Determines whether the screen should be cleared based on the current and previous frame.
 * Returns the reason for clearing, or undefined if no clear is needed.
 *
 * Screen clearing is triggered when:
 * 1. Terminal has been resized (viewport dimensions changed) → 'resize'
 * 2. Current frame screen height exceeds available terminal rows → 'offscreen'
 * 3. Previous frame screen height exceeded available terminal rows → 'offscreen'
 */
// 現在と直前のフレームを基に、画面を消去する理由を返す。
// 端末の表示領域の寸法が変われば resize、現在または直前の画面の高さが端末の行数を超えれば offscreen。
// 消去が不要なら undefined を返す。
export function shouldClearScreen(
  prevFrame: Frame,
  frame: Frame,
): FlickerReason | undefined {
  const didResize =
    frame.viewport.height !== prevFrame.viewport.height ||
    frame.viewport.width !== prevFrame.viewport.width;
  if (didResize) {
    return 'resize';
  }

  const currentFrameOverflows = frame.screen.height >= frame.viewport.height;
  const previousFrameOverflowed =
    prevFrame.screen.height >= prevFrame.viewport.height;
  if (currentFrameOverflows || previousFrameOverflowed) {
    return 'offscreen';
  }

  return undefined;
}
