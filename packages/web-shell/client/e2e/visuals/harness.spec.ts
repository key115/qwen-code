/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: visuals スイートの共通ヘルパー ./harness.ts のうち、
// freezeLoopingAnimations()（撮影前に無限ループのアニメーションを先頭フレームで止める関数）の契約を固定するテスト。
// この関数が壊れると、スピナー等の回転角が毎回変わり、見た目の before/after 比較で偽の差分が出る。
import { expect, test } from '@playwright/test';
import { freezeLoopingAnimations } from './harness';

// `freezeLoopingAnimations` is the load-bearing step that keeps spinner-bearing
// captures deterministic (see its docstring). It runs only implicitly via
// `captureScreenshot`, so pin its contract explicitly here: an infinite
// animation must be paused and rewound to time 0, while a finite one must be
// left alone for Playwright's own `animations: 'disabled'` to settle.
//
// 日本語
// `freezeLoopingAnimations` は、スピナーを含むキャプチャを決定的（毎回同じ結果）に保つための要となる処理
// （詳しくはその docstring を参照）。これは `captureScreenshot` 経由で暗黙的にしか実行されないため、
// ここで契約を明示的に固定する: 無限アニメーションは一時停止して時刻 0 に巻き戻し、
// 有限アニメーションは Playwright 自身の `animations: 'disabled'` に完了させるため手を付けない。
test('freezeLoopingAnimations pins infinite animations to frame 0 and leaves finite ones', async ({
  page,
}) => {
  // 【補足】無限に回る #loop と、10 秒で 1 回だけ回る #once の 2 つのアニメーションを用意する。
  await page.setContent(`
    <style>
      @keyframes spin { to { transform: rotate(360deg); } }
      #loop { width: 10px; height: 10px; animation: spin 800ms linear infinite; }
      #once { width: 10px; height: 10px; animation: spin 10s linear 1; }
    </style>
    <div id="loop"></div>
    <div id="once"></div>
  `);
  // Advance both animations past frame 0 first, so a freeze that did nothing
  // would leave a non-zero currentTime and fail the assertion below.
  // まず両方のアニメーションを先頭フレームより先に進めておく。こうすれば、固定処理が何もしなかった場合は
  // currentTime が 0 でなくなり、下の assert が失敗する。
  await page.waitForTimeout(100);

  await freezeLoopingAnimations(page);

  // 【補足】ブラウザ内で Web Animations API の getAnimations() を使い、各アニメーションの状態を取り出す。
  const state = await page.evaluate(
    // 次行は ESLint への指示: document をブラウザのグローバル変数として扱わせる。
    /* global document */
    () => {
      const animOf = (id: string) => {
        const el = document.getElementById(id);
        if (!el) throw new Error(`element #${id} not found`);
        return el.getAnimations()[0];
      };
      const loop = animOf('loop');
      return {
        loopPlayState: loop.playState,
        loopCurrentTime: Number(loop.currentTime),
        oncePlayState: animOf('once').playState,
      };
    },
  );

  // The infinite loop is paused at its first frame…
  // 無限ループは先頭フレームで一時停止している…
  expect(state.loopPlayState).toBe('paused');
  expect(state.loopCurrentTime).toBe(0);
  // …while the finite animation is untouched, still running toward completion.
  // …一方、有限アニメーションは手付かずで、完了に向けてまだ動いている。
  expect(state.oncePlayState).toBe('running');
});
