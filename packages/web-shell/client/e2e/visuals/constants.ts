/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: web-shell のビジュアル回帰（スクリーンショット／動画キャプチャ）で
// 共有する定数を定義する。ビューポートサイズと固定時刻を、Playwright 設定
// （packages/web-shell/playwright.visuals.config.ts）、ハーネス（e2e/visuals/harness.ts）、
// 各 spec（e2e/visuals/*.spec.ts）、および vitest ガード（client/visual-capture-contracts.test.ts）
// から同じ値で参照させ、PR の base/head 間でキャプチャが決定的（deterministic）になるようにする。
// Playwright に依存しない純粋な定数ファイルなので、vitest 側からも安全に import できる。

/**
 * Fixed capture viewport — the single source of truth shared by
 * playwright.visuals.config.ts and the visuals harness/specs, so the value
 * cannot drift between the config and what actually renders.
 *
 * 日本語
 * キャプチャ時に固定するビューポート（表示領域）サイズ。playwright.visuals.config.ts と
 * ビジュアル用ハーネス／spec の双方が参照する唯一の定義元（single source of truth）であり、
 * 設定値と実際の描画サイズがずれないようにする。
 * 【補足】`as const` は TypeScript でオブジェクトを読み取り専用リテラル型にする指定
 * （Java の `static final` 定数に近いが、型レベルでも値 1280/800 が固定される）。
 */
export const VISUAL_VIEWPORT = { width: 1280, height: 800 } as const;

/**
 * Wall-clock instant every capture renders at.
 *
 * It is deliberately in the FUTURE relative to every date a fixture hardcodes.
 * Relative formatters measure `Date.now() - value` (`formatRelativeTime`), so a
 * fixture date on the far side of this instant yields a negative age and
 * collapses to "just now": with an earlier constant the channel editor's
 * pairing requests, dated 2026-07-28, rendered as "just now" instead of the
 * "7/28/2026" the real clock produced. Future-dating is the safe direction --
 * a fixture then reads as older than now, which is what every one of them
 * means.
 *
 * Two rules follow for anyone adding a fixture. An absolute date must be
 * earlier than this instant. A value meant to be "now" must be derived from
 * this constant rather than from `Date.now()`, which in a spec runs on Node's
 * real clock and lands months away from the page's frozen one.
 *
 * It lives here rather than in harness.ts so `visual-capture-contracts.test.ts`
 * -- the gating vitest guard for both rules -- can import it without pulling in
 * `@playwright/test`.
 *
 * 日本語
 * すべてのキャプチャが描画される壁時計（wall-clock）上の時刻。
 *
 * これは意図的に、フィクスチャ（fixture）が直書きしているどの日付よりも「未来」に置いている。
 * 相対時刻フォーマッタ（`formatRelativeTime`）は `Date.now() - value` を計算するため、
 * フィクスチャの日付がこの時刻より後ろにあると経過時間が負になり「just now」に潰れてしまう。
 * 以前のより早い定数では、チャンネルエディタのペアリング要求（日付 2026-07-28）が、
 * 実時計なら「7/28/2026」と出るところを「just now」と描画されていた。未来側に置くのが安全な方向で、
 * フィクスチャは「現在より古い」と読まれ、それはどのフィクスチャにとっても意図どおりである。
 *
 * フィクスチャを追加する人が守るべきルールは 2 つ。絶対日付はこの時刻より前であること。
 * 「現在」を意味する値は `Date.now()` ではなくこの定数から導出すること
 * （spec 内の `Date.now()` は Node の実時計で動き、ページ側の固定時計から数か月ずれる）。
 *
 * harness.ts ではなくここに置いているのは、両ルールを守らせる vitest のガード
 * `visual-capture-contracts.test.ts` が `@playwright/test` を読み込まずに import できるようにするため。
 */
export const FIXED_CAPTURE_TIME = new Date('2027-01-01T09:00:00.000Z');
