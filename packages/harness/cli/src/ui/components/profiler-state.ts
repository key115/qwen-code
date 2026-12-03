/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Profiler state extracted from DebugProfiler.tsx to break a circular dependency:
 *
 *   ink/components/App.tsx → DebugProfiler.tsx → ink (Text)
 *
 * By placing the `profiler` object (which App.tsx needs) in this standalone
 * module that does NOT import from 'ink', the cycle is broken. esbuild no
 * longer needs to emit `await` in the module initializer for DebugProfiler,
 * eliminating a known esbuild TLA codegen bug (non-async arrow with await).
 */
// Ink の App.tsx から DebugProfiler.tsx を経由して Ink の Text に戻る循環依存を解消するため、プロファイラーの状態を独立させた。
// App.tsx が使う profiler を Ink に依存しないこのモジュールに置くことで循環がなくなる。
// esbuild が DebugProfiler の初期化時に await を生成する必要もなくなり、非同期でないアロー関数に await が入る既知のトップレベル await のコード生成不具合を避けられる。
//
// 【補足】このファイルの役割: UI 描画の健全性を計測するプロファイラーの「状態とロジック」だけを持つ。
// - 「アイドルフレーム」= ユーザー操作もスピナーも無いのに再描画されたフレーム。1 秒に 5 回以上あれば
//   React の state 更新が無限ループしている疑いとしてデバッグコンソールを開きエラーログを出す。
// - 「フリッカー（flicker）フレーム」= 高さ制限中に内容が画面からはみ出した描画（AppEvent.Flicker）。
// 主な呼び出し元:
// - packages/harness/cli/src/interactiveCli.tsx: 描画のたびに reportFrameRendered()
// - packages/harness/cli/src/ink/components/App.tsx: キー入力などで reportAction()
// - ./DebugProfiler.tsx: profilersActive の増減、定期的な checkForIdleFrames()、registerFlickerHandler()
// Java でいえば static なシングルトンオブジェクトに相当する（オブジェクトリテラルをそのまま export している）。

import { FixedDeque } from 'mnemonist';
import { debugState } from '../debug.js';
import { appEvents, AppEvent } from '../../utils/events.js';
import { runLogger } from '@qwen-code/core';

// Frames that render at least this far before or after an action are considered
// idle frames.
// 操作の前後に指定した時間以上離れて描画されたフレームを、待機中のフレームとみなす。
const MIN_TIME_FROM_ACTION_TO_BE_IDLE = 500;

// 【補足】タイムスタンプを溜めるリングバッファ（FixedDeque、固定長の両端キュー）の上限。
// 満杯なら古いものを shift() で捨ててから push するので、メモリ使用量が増え続けない。
export const ACTION_TIMESTAMP_CAPACITY = 2048;
export const FRAME_TIMESTAMP_CAPACITY = 2048;

// Exported for testing purposes.
// テストで使うためにエクスポートする。
export const profiler = {
  profilersActive: 0,
  numFrames: 0,
  totalIdleFrames: 0,
  totalFlickerFrames: 0,
  hasLoggedFirstFlicker: false,
  lastFrameStartTime: 0,
  openedDebugConsole: false,
  lastActionTimestamp: 0,

  possiblyIdleFrameTimestamps: new FixedDeque<number>(
    Array,
    FRAME_TIMESTAMP_CAPACITY,
  ),
  actionTimestamps: new FixedDeque<number>(Array, ACTION_TIMESTAMP_CAPACITY),

  // 【補足】ユーザー操作（キー入力など）があったことを記録する。
  // 16ms（約 1 フレーム）以内の連続報告はまとめて 1 件にし、バッファを無駄に埋めないようにしている。
  reportAction() {
    const now = Date.now();
    if (now - this.lastActionTimestamp > 16) {
      if (this.actionTimestamps.size >= ACTION_TIMESTAMP_CAPACITY) {
        this.actionTimestamps.shift();
      }
      this.actionTimestamps.push(now);
      this.lastActionTimestamp = now;
    }
  },

  // 【補足】1 フレーム描画されるたびに呼ばれる。DebugProfiler が 1 つもマウントされていなければ
  // （profilersActive === 0）何もしないので、通常利用時の負荷はほぼゼロ。
  // アニメーション中のコンポーネント（スピナー等）が無ければ「アイドルかもしれない」フレームとして記録し、
  // 実際にアイドルだったかは後で checkForIdleFrames() が前後の操作と突き合わせて判定する。
  reportFrameRendered() {
    if (this.profilersActive === 0) {
      return;
    }
    const now = Date.now();
    this.lastFrameStartTime = now;
    this.numFrames++;
    if (debugState.debugNumAnimatedComponents === 0) {
      if (this.possiblyIdleFrameTimestamps.size >= FRAME_TIMESTAMP_CAPACITY) {
        this.possiblyIdleFrameTimestamps.shift();
      }
      this.possiblyIdleFrameTimestamps.push(now);
    } else {
      // If a spinner is present, consider this an action that both prevents
      // this frame from being idle and also should prevent a follow on frame
      // from being considered idle.
      // スピナーが表示されているときは操作中とみなし、このフレームとそれに続くフレームが待機中と数えられないようにする。
      if (this.actionTimestamps.size >= ACTION_TIMESTAMP_CAPACITY) {
        this.actionTimestamps.shift();
      }
      this.actionTimestamps.push(now);
    }
  },

  // 【補足】DebugProfiler.tsx から定期的に呼ばれ、「アイドルかもしれない」フレームを確定判定する。
  // 手順:
  // 1. 現在から 500ms 以上前のフレームだけを対象にする（その後 500ms 以内の操作もまだ届き得るため）。
  // 2. 各フレーム時刻 t について、[t-500ms, t+500ms] に操作があるかを調べる。
  //    両キューとも時刻順なので、t-500ms より古い操作は今後も不要として捨てる（スライディングウィンドウ）。
  // 3. 操作が無ければアイドルフレームとして数え、直近 1 秒分なら idleInPastSecond にも加算。
  // 4. 直近 1 秒で 5 回以上なら、初回のみデバッグコンソールを開き、毎回エラーログを出す。
  // `!`（非 null アサーション）は Java には無い構文で、「ここでは undefined にならない」とコンパイラに伝えるもの。
  checkForIdleFrames() {
    const now = Date.now();
    const judgementCutoff = now - MIN_TIME_FROM_ACTION_TO_BE_IDLE;
    const oneSecondIntervalFromJudgementCutoff = judgementCutoff - 1000;

    let idleInPastSecond = 0;

    while (
      this.possiblyIdleFrameTimestamps.size > 0 &&
      this.possiblyIdleFrameTimestamps.peekFirst()! <= judgementCutoff
    ) {
      const frameTime = this.possiblyIdleFrameTimestamps.shift()!;
      const start = frameTime - MIN_TIME_FROM_ACTION_TO_BE_IDLE;
      const end = frameTime + MIN_TIME_FROM_ACTION_TO_BE_IDLE;

      while (
        this.actionTimestamps.size > 0 &&
        this.actionTimestamps.peekFirst()! < start
      ) {
        this.actionTimestamps.shift();
      }

      const hasAction =
        this.actionTimestamps.size > 0 &&
        this.actionTimestamps.peekFirst()! <= end;

      if (!hasAction) {
        if (frameTime >= oneSecondIntervalFromJudgementCutoff) {
          idleInPastSecond++;
        }
        this.totalIdleFrames++;
      }
    }

    if (idleInPastSecond >= 5) {
      if (this.openedDebugConsole === false) {
        this.openedDebugConsole = true;
        appEvents.emit(AppEvent.OpenDebugConsole);
      }
      runLogger.error(
        `${idleInPastSecond} frames rendered while the app was ` +
          `idle in the past second. This likely indicates severe infinite loop ` +
          `React state management bugs.`,
      );
    }
  },

  // 【補足】AppEvent.Flicker の購読を登録し、解除関数を返す。
  // DebugProfiler.tsx の useEffect から呼ばれ、戻り値はそのままクリーンアップ関数として使われる。
  // 最初のフリッカー検出時だけ「/profile で詳細を見て」というエラーログを出す。
  registerFlickerHandler(constrainHeight: boolean) {
    const flickerHandler = () => {
      // If we are not constraining the height, we are intentionally
      // overflowing the screen.
      // 高さを制限していない場合、内容が画面の高さを超えるのは意図した動作。
      if (!constrainHeight) {
        return;
      }

      this.totalFlickerFrames++;
      this.reportAction();

      if (!this.hasLoggedFirstFlicker) {
        this.hasLoggedFirstFlicker = true;
        runLogger.error(
          'A flicker frame was detected. This will cause UI instability. Type `/profile` for more info.',
        );
      }
    };
    appEvents.on(AppEvent.Flicker, flickerHandler);
    return () => {
      appEvents.off(AppEvent.Flicker, flickerHandler);
    };
  },
};
