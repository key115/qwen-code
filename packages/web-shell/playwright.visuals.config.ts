/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { defineConfig, devices } from '@playwright/test';
import { VISUAL_VIEWPORT } from './client/e2e/visuals/constants';

// 【補足】このファイルの役割: Web Shell の「ビジュアル（見た目）キャプチャ」用 Playwright 設定。
// client/e2e/visuals/ 配下のテストを Chromium で実行し、スクリーンショットや動画を撮って
// PR のプレビュー等に使う。通常の E2E 用 playwright.config.ts とは別ファイルで、
// ポートやモーション設定などを撮影向けに調整している。
// 設定内容は client/e2e/visuals 側の visual-capture-contracts.test.ts でも固定（検証）されている。

// Separate port default from playwright.config.ts (5174) so a stray base-config
// dev server does not collide when both are run locally back to back.
//
// 日本語
// playwright.config.ts（5174）とは既定ポートを分けておく。両方をローカルで続けて実行したとき、
// 基本設定側で残った dev サーバーと衝突しないようにするため。
const port = Number(process.env['PLAYWRIGHT_PORT'] ?? 5175);
const baseURL =
  process.env['PLAYWRIGHT_BASE_URL'] ?? `http://127.0.0.1:${port}`;

// Single source of truth for the capture viewport (shared with the harness).
// 撮影時のビューポート（画面サイズ）の唯一の定義元（ハーネスと共有）。
const viewport = { ...VISUAL_VIEWPORT };

export default defineConfig({
  testDir: './client/e2e/visuals',
  outputDir: './client/e2e/visuals/.playwright',
  // Retry in CI so one transient flake doesn't sink the whole preview (the job
  // is all-or-nothing). Output filenames are deterministic, so a retry just
  // overwrites the same PNG/webm. No auto-screenshots/traces we don't collect.
  //
  // 日本語
  // CI では再試行する。一度の一時的な不安定（flake）でプレビュー全体が失敗しないようにするため
  // （このジョブは全部成功か全部失敗かのどちらか）。出力ファイル名は決定的なので、再試行しても同じ
  // PNG/webm を上書きするだけ。収集しない自動スクリーンショットやトレースは取らない。
  retries: process.env['CI'] ? 2 : 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  forbidOnly: !!process.env['CI'],
  reporter: [['line']],
  webServer: {
    command: `npm run dev -- --host 127.0.0.1 --port ${port}`,
    url: baseURL,
    reuseExistingServer: !process.env['CI'],
    timeout: 120_000,
  },
  use: {
    baseURL,
    viewport,
    trace: 'off',
    // Screenshots are captured explicitly; flows record video via their own
    // browser context (client/e2e/visuals/harness.ts) for stable filenames.
    // スクリーンショットはテスト側で明示的に撮る。動画は各フローが独自のブラウザコンテキスト
    // （client/e2e/visuals/harness.ts）で録画し、ファイル名を安定させている。
    screenshot: 'off',
    video: 'off',
    // Render every capture under `prefers-reduced-motion: reduce` so the
    // opt-out blocks the CSS already ships actually apply. Playwright's default
    // is `no-preference`, which leaves time-driven animations live during
    // captures: `captureScreenshot`'s `animations: 'disabled'` only settles
    // what is already running when the screenshot starts, so an animation whose
    // window straddles the shutter is a coin flip. The artifact dock's open
    // slide is one — it sweeps the cockpit's divider the full panel width
    // (measured at the mutation that mounts it: `width: 0` at `x: 1276`,
    // settling 200ms later at `width: 504px` / `x: 772`) and no assertion in
    // any screenshot spec gates on the dock, so whether a capture lands inside
    // those 200ms depends only on how long the pre-capture waits happened to
    // take. That is the shape #11465 reports: a full-height divider a few px
    // off, 1.31% on one render of a tree and 0% on a re-run of the same commit.
    //
    // It has to go through `contextOptions`. `reducedMotion` is a
    // `browser.newContext()` option, not one of the runner's own `use` options,
    // so writing it as a sibling of `viewport` above is silently dropped:
    // measured on @playwright/test 1.61.1, `project.use.reducedMotion` reads
    // back as `'reduce'` while the page still reports
    // `matchMedia('(prefers-reduced-motion: reduce)').matches === false`.
    // `visual-capture-contracts.test.ts` pins this setting, in this form,
    // together with the dock's CSS opt-out block.
    //
    // 日本語
    // すべての撮影を `prefers-reduced-motion: reduce`（動きを減らす設定）で描画し、CSS に
    // 既に用意されているアニメーション無効化ブロックが実際に効くようにする。Playwright の既定は
    // `no-preference` で、撮影中も時間駆動のアニメーションが動いたままになる。
    // `captureScreenshot` の `animations: 'disabled'` は撮影開始時点で動いているものを止めるだけなので、
    // シャッターの瞬間をまたぐアニメーションは写り方が運次第になる。
    // アーティファクトドックが開くスライドがその一例で、コックピットの仕切り線をパネル幅いっぱい
    // 動かす（マウント時の測定で `width: 0` / `x: 1276` から 200ms 後に `width: 504px` / `x: 772` へ）。
    // どのスクリーンショットテストもドックの完了を待つアサーションを持たないため、
    // 撮影がその 200ms に入るかどうかは事前の待ち時間の偶然だけで決まる。
    // これが #11465 で報告された症状（全高の仕切り線が数 px ずれ、あるツリーでは 1.31% 差分、
    // 同じコミットの再実行では 0%）の形である。
    //
    // この設定は `contextOptions` 経由で渡す必要がある。`reducedMotion` は
    // `browser.newContext()` のオプションであり、テストランナー自身の `use` オプションではないので、
    // 上の `viewport` と同じ階層に書くと黙って無視される。
    // @playwright/test 1.61.1 で測定したところ、`project.use.reducedMotion` は `'reduce'` と読めるのに、
    // ページ側では `matchMedia('(prefers-reduced-motion: reduce)').matches === false` だった。
    // `visual-capture-contracts.test.ts` が、この設定をこの形のまま、ドックの CSS 無効化ブロックと
    // あわせて固定（検証）している。
    contextOptions: {
      reducedMotion: 'reduce',
    },
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'], viewport },
    },
  ],
});
