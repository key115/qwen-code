/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: 1 回分の描画結果「フレーム（Frame）」と、端末へ送る差分命令「パッチ（Patch）」の型を定義する。
// 描画パイプラインの流れ（ink.tsx の onRender()）:
//   1. renderer.ts の createRenderer() が DOM → Yoga レイアウト → 画面バッファー（Screen）を作り Frame を返す。
//   2. log-update.ts の LogUpdate.render() が前フレームと今フレームを比べ、Patch の配列（Diff）を作る。
//   3. optimizer.ts の optimize() がパッチを結合・重複除去する。
//   4. terminal.ts の writeDiffToTerminal() がパッチを ANSI エスケープ列に直列化して stdout に書く。
// ink.tsx は frontFrame（表示中）と backFrame（次に描く）の 2 枚を持つダブルバッファー方式で、初期値に emptyFrame() を使う。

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

// 【補足】`readonly` は Java の final フィールドに近く、作成後の再代入をコンパイル時に禁止する。
// screen = セル単位の画面バッファー、viewport = 端末の表示領域サイズ、cursor = 描画後に置くカーソル位置。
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

// 【補足】高さ 0・幅 0 の空画面を持つ初期フレームを作る。ink.tsx のコンストラクターや
// 画面リセット時に frontFrame / backFrame の初期化で使われる。プール（StylePool など）は
// スタイル・文字・リンクを ID に変換して共有するためのもので、フレーム間で同じものを使い回す。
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

// 【補足】画面を消去・再描画する理由を表す文字列リテラルのユニオン型群（Java の enum の代わり）。
// FlickerReason は画面のちらつき（flicker）を引き起こす全理由で、FrameEvent.flickers に記録される。
export type ViewportResetReason = 'resize' | 'offscreen' | 'recovery';
export type RendererResetReason =
  | ViewportResetReason
  | 'transcript-switch';
export type DestructiveClearReason = 'clear';
export type FlickerReason = RendererResetReason | DestructiveClearReason;

// 【補足】1 フレーム描画するごとに root.ts / ink.tsx のオプション onFrame コールバックへ渡される計測情報。
// 性能調査（どの段階が遅いか、ちらつきが起きたか）用。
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

// 【補足】端末に対する 1 つの操作を表す判別共用体（discriminated union）。
// `type` プロパティの値で種類を判別し、switch (patch.type) と書くと TypeScript が各分岐で型を絞り込む
// （Java の sealed interface + パターンマッチに近い）。terminal.ts の writeDiffToTerminal() が ANSI に変換する。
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

// 【補足】1 フレーム分の差分＝パッチの配列。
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
// 【注意: 実装との差異】英語コメントは「行数を超えたとき（exceeds）」とあるが、実装は `>=` で、
// 端末の行数とちょうど同じ高さでも 'offscreen' を返す（renderer.ts の補足コメント参照）。
// 【補足】現時点のソースでは本関数を直接呼ぶ箇所は見当たらず、renderer.ts のコメントで参照されるのみ。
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
