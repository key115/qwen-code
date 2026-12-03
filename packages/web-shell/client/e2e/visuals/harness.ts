/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: web-shell のビジュアルキャプチャ（PR の before/after プレビュー用
// スクリーンショット・動画）を撮る Playwright spec 群（e2e/visuals/*.spec.ts）が共有するヘルパー集。
// 1. テーマの強制（localStorage + `?theme=`）と壁時計の固定（freezeWallClock）
// 2. モックデーモン（../utils/mockDaemon の installMockDaemon）の導入とリプレイ完了の通知
// 3. セッション画面／新規セッション画面／設定ハーネスへの遷移と描画安定待ち
// 4. ループアニメーションの停止・フォーカス解除・スクリーンショット保存・動画録画
// 目的は「base と head の 2 回のキャプチャが、コードの差分以外では 1 ピクセルも変わらない」こと。
// 契約の一部は harness.spec.ts と client/visual-capture-contracts.test.ts が検証している。

import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  expect,
  type Browser,
  type BrowserContext,
  type Page,
  type TestInfo,
} from '@playwright/test';
import {
  installMockDaemon,
  replayCompleteEvent,
  type MockDaemonController,
  type WebShellDaemonScenario,
} from '../utils/mockDaemon';
import { FIXED_CAPTURE_TIME, VISUAL_VIEWPORT } from './constants';
import type { WebShellModelManagementOptions } from '../../modelManagement';

// 【補足】文字列リテラルのユニオン型。Java の enum に近いが、実行時は単なる文字列として扱われる。
export type VisualTheme = 'dark' | 'light';

// 【補足】constants.ts の定数を再エクスポート（re-export）し、spec が harness からまとめて import できるようにする。
export { FIXED_CAPTURE_TIME, VISUAL_VIEWPORT };

/** localStorage key the web-shell reads for its persisted theme (see index.html). （web-shell が永続化したテーマを読み出す localStorage のキー。index.html 参照） */
const THEME_STORAGE_KEY = 'qwen-code-web-shell-theme';

// 【補足】ESM には CommonJS の `__dirname` が無いため、`import.meta.url`（このモジュールの file:// URL）から
// ディレクトリパスを求めている。
const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * Root the capture pipeline collects. The CI job points
 * WEB_SHELL_VISUALS_OUTPUT_DIR at a temp dir; locally it defaults next to the
 * spec so `npm run test:e2e:visuals` drops artifacts under the package.
 *
 * 日本語
 * キャプチャパイプラインが成果物を集めるルートディレクトリ。CI ジョブは
 * WEB_SHELL_VISUALS_OUTPUT_DIR を一時ディレクトリに向ける。ローカルでは spec の隣がデフォルトで、
 * `npm run test:e2e:visuals` の成果物はパッケージ配下に出力される。
 */
export const VISUALS_OUTPUT_DIR = process.env['WEB_SHELL_VISUALS_OUTPUT_DIR']
  ? resolve(process.env['WEB_SHELL_VISUALS_OUTPUT_DIR'])
  : join(HERE, 'output');

export const SCREENSHOTS_DIR = join(VISUALS_OUTPUT_DIR, 'screenshots');
export const VIDEO_DIR = join(VISUALS_OUTPUT_DIR, 'video');
/** Playwright writes raw per-context videos here before we save them by name. （名前を付けて保存する前に、Playwright がコンテキストごとの生動画を書き出す場所） */
const VIDEO_RAW_DIR = join(VISUALS_OUTPUT_DIR, 'video-raw');

/**
 * Force a theme deterministically: seed localStorage before any app code runs,
 * then navigate with `?theme=`. `getInitialTheme()` consumes the query param on
 * load (main.tsx strips it afterwards), and the localStorage seed is the
 * belt-and-suspenders fallback if the app ever re-reads.
 *
 * 日本語
 * テーマを決定的に強制する。アプリのコードが動く前に localStorage へ値を仕込み、その後
 * `?theme=` 付きで遷移する。`getInitialTheme()` が読み込み時にクエリパラメータを消費し
 * （main.tsx がその後で除去する）、localStorage の仕込みはアプリが再読込した場合の念のための保険。
 * 【補足】`page.addInitScript` に渡した関数はブラウザ側で、ページのどのスクリプトよりも先に実行される。
 * 第 2 引数のタプルがシリアライズされて関数の引数になる（クロージャ変数はブラウザへ持ち込めないため）。
 */
async function primeTheme(page: Page, theme: VisualTheme): Promise<void> {
  await page.addInitScript(
    ([key, value]) => {
      try {
        window.localStorage.setItem(key, value);
      } catch {
        // Private-mode / storage-disabled: the ?theme= param still applies.
        // プライベートモードやストレージ無効の場合でも、?theme= パラメータは引き続き効く。
      }
    },
    [THEME_STORAGE_KEY, theme] as const,
  );
}

/**
 * Pin the page clock so anything rendering a wall-clock time is byte-identical
 * across the base and head capture passes.
 *
 * Those two passes run minutes apart inside the SAME job -- the base render
 * waits on its own `npm install` first -- so every timestamped view differed on
 * every run purely because of when it was photographed. On PR #11267 that was
 * the entire preview: the one view the compose step flagged as CHANGED,
 * `terminal-turn-error-copy-narrow-dark`, scored exactly 0.02% (the threshold)
 * and the whole diff was a `09:09:28` tip against a `09:18:16` one.
 *
 * What `setFixedTime` actually installs is Playwright's FULL fake clock, not a
 * `Date`-only shim: `setTimeout`, `setInterval`, `requestAnimationFrame`,
 * `requestIdleCallback`, `performance` and `Intl` are all replaced. Timers and
 * rAF keep firing, so replay, streaming and `freezeLoopingAnimations` behave
 * normally in outcome -- but two things do change and will cost a debugging
 * session if they are not written down:
 *
 * - `performance.mark`/`measure` return throwaway entries and `getEntries()`
 *   comes back empty, so a capture can never observe a measure-storm.
 * - Every `Date.now()`-delta window in the app is pinned permanently shut:
 *   background-agent grace misses, catalog staleness, retry backoff, live-state
 *   reconcile throttling. Nothing seeds those states today, so nothing fails --
 *   but a scenario that needs one to elapse will hang inside `gotoSession` and
 *   surface as a bare expect timeout. Such a scenario must seed already-expired
 *   timestamps or drive `page.clock.fastForward` / `runFor` itself.
 *
 * `visual-capture-contracts.test.ts` pins that every navigation helper still
 * calls this before `page.goto`; nothing in the visuals suite reads the clock,
 * so a dropped call would otherwise stay green.
 *
 * 日本語
 * ページの時計を固定し、壁時計の時刻を描画するものが base と head の 2 回のキャプチャで
 * バイト単位で一致するようにする。
 *
 * この 2 回のキャプチャは「同じジョブ内」で数分ずれて実行される（base の描画は先に自前の
 * `npm install` を待つ）。そのため、タイムスタンプを含む画面は撮影時刻の違いだけで毎回差分が出ていた。
 * PR #11267 ではそれがプレビューのすべてで、compose ステップが CHANGED と判定した唯一の画面
 * `terminal-turn-error-copy-narrow-dark` は差分率がちょうど閾値の 0.02% で、差分は
 * `09:09:28` と `09:18:16` のツールチップだけだった。
 *
 * `setFixedTime` が実際に入れるのは `Date` だけの差し替えではなく、Playwright の「完全な」
 * 偽の時計（fake clock）である。`setTimeout`、`setInterval`、`requestAnimationFrame`、
 * `requestIdleCallback`、`performance`、`Intl` がすべて置き換わる。タイマーと rAF は発火し続けるので、
 * リプレイ・ストリーミング・`freezeLoopingAnimations` の結果は通常どおり。ただし次の 2 点は変わるので、
 * 書き残しておかないとデバッグに時間を取られる:
 *
 * - `performance.mark`/`measure` は使い捨てのエントリを返し、`getEntries()` は空になる。
 *   よってキャプチャ中に計測の嵐（measure-storm）を観測することはできない。
 * - アプリ内の `Date.now()` 差分に基づく時間窓はすべて永久に「閉じた」ままになる:
 *   バックグラウンドエージェントの猶予切れ、カタログの陳腐化判定、リトライのバックオフ、
 *   ライブ状態の再同期スロットリング。現状これらの状態を仕込むシナリオは無いので失敗はしないが、
 *   時間経過を必要とするシナリオは `gotoSession` 内で止まり、ただの expect タイムアウトとして現れる。
 *   そうしたシナリオは期限切れのタイムスタンプを仕込むか、`page.clock.fastForward` / `runFor` を自分で呼ぶこと。
 *
 * `visual-capture-contracts.test.ts` は、すべての遷移ヘルパーが `page.goto` の前にこれを呼ぶことを
 * 固定（pin）している。ビジュアルスイートでは誰も時計を読まないので、呼び出しが消えても
 * そのテストが無ければ緑のままになってしまうからである。
 */
export async function freezeWallClock(page: Page): Promise<void> {
  await page.clock.setFixedTime(FIXED_CAPTURE_TIME);
}

// 【補足】Playwright のプロジェクト設定（playwright.visuals.config.ts の use.baseURL）から
// ベース URL を取り出す。未設定なら即座に例外にして、相対 URL の遷移が黙って失敗するのを防ぐ。
export function resolveBaseURL(testInfo: TestInfo): string {
  const value = testInfo.project.use.baseURL;
  if (!value)
    throw new Error('Expected a Playwright baseURL to be configured.');
  return value;
}

// 【補足】シナリオ（セッション ID と再生するイベント列）をモックデーモンとしてページに組み込む薄いラッパー。
// 戻り値の MockDaemonController で SSE 接続待ちやイベント送信を行う。
export async function installScenario(
  page: Page,
  scenario: WebShellDaemonScenario,
  baseURL: string,
): Promise<MockDaemonController> {
  return installMockDaemon(page, scenario, { baseURL });
}

/**
 * Navigate to a session in the requested theme and wait for the replayed
 * transcript to settle. Asserts the theme actually took effect so a
 * mislabelled light/dark capture fails loudly instead of shipping silently.
 *
 * 日本語
 * 指定テーマでセッション画面へ遷移し、リプレイされたトランスクリプトが落ち着くまで待つ。
 * テーマが実際に適用されたことを assert するので、light/dark を取り違えたキャプチャは
 * 黙って出荷されずに大きな音を立てて失敗する。
 * 【補足】手順: (1) テーマ仕込み → (2) 時計固定 → (3) `/session/:id?theme=...` へ遷移 →
 * (4) ゲート以外のルート要素が表示されるまで待つ → (5) `<html>` に theme-xxx クラスがあるか確認 →
 * (6) completeReplay でリプレイ完了イベントを送り「Loading...」が消えるのを待つ。
 */
export async function gotoSession(
  page: Page,
  scenario: WebShellDaemonScenario,
  daemon: MockDaemonController,
  theme: VisualTheme,
  /**
   * Extra query parameters for views the app addresses by URL rather than by
   * click — `{ view: 'cockpit' }` opens the Session Workflow dependency
   * canvas. Kept here so the URL shape, the theme priming and the theme
   * assertion stay in one place instead of being re-implemented per spec.
   *
   * 日本語
   * クリックではなく URL で開く画面のための追加クエリパラメータ。`{ view: 'cockpit' }` は
   * Session Workflow の依存関係キャンバスを開く。URL の形・テーマ仕込み・テーマ確認を一か所に保ち、
   * spec ごとに再実装させないためにここで受け取る。
   */
  search: Readonly<Record<string, string>> = {},
): Promise<void> {
  await primeTheme(page, theme);
  await freezeWallClock(page);
  const query = new URLSearchParams({ theme, ...search });
  await page.goto(
    `/session/${encodeURIComponent(scenario.sessionId)}?${query.toString()}`,
  );
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  await expect(page.locator('html')).toHaveClass(new RegExp(`theme-${theme}`));
  await completeReplay(
    page,
    daemon,
    scenario.sessionId,
    scenario.events.length,
  );
}

/**
 * Navigate to the new-session empty state (`/`) in the requested theme. Every
 * other scenario lands on `/session/:id` via `gotoSession`, so without this the
 * suite never renders the empty state at all — anything that lives only there
 * (the onboarding copy, the worktree-isolation toggle) is invisible to the
 * before/after preview. Asserts the theme took effect, same as `gotoSession`;
 * there is no replay to settle because no session is loaded.
 *
 * 日本語
 * 指定テーマで新規セッションの空状態（`/`）へ遷移する。他のシナリオはすべて `gotoSession` で
 * `/session/:id` に着地するため、これが無いとスイートは空状態を一度も描画しない。そこにしか無いもの
 * （オンボーディング文言、worktree 分離トグル）が before/after プレビューから見えなくなる。
 * `gotoSession` と同様にテーマ適用を assert する。セッションを読み込まないので、待つべきリプレイは無い。
 */
export async function gotoNewSession(
  page: Page,
  theme: VisualTheme,
): Promise<void> {
  await primeTheme(page, theme);
  await freezeWallClock(page);
  await page.goto(`/?theme=${theme}`);
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  await expect(page.locator('html')).toHaveClass(new RegExp(`theme-${theme}`));
}

/**
 * Navigate to the settings harness page, which maps query parameters onto
 * the shell's settings exclusions and model management host props. These
 * options are not exposed by the standalone entry. Freezes the
 * clock before navigating like every other helper; the theme assertion keys
 * on the shell's own surface because the harness paints the `<html>` theme
 * class from the same `?theme=` param, where it cannot mislabel.
 *
 * 日本語
 * 設定ハーネスページ（e2e/settings-harness.html）へ遷移する。このページはクエリパラメータを
 * シェルの設定除外（exclusions）とモデル管理のホスト props に対応付ける。これらのオプションは
 * スタンドアロンのエントリでは公開されていない。他のヘルパーと同じく遷移前に時計を固定する。
 * ハーネスは `<html>` のテーマクラスを同じ `?theme=` から塗るので取り違えようがなく、
 * テーマ確認はシェル自身の表面（ルート要素のクラス）を見て行う。
 */
export async function gotoSettingsHarness(
  page: Page,
  scenario: WebShellDaemonScenario,
  daemon: MockDaemonController,
  theme: VisualTheme,
  exclude: readonly string[] = [],
  modelManagement: WebShellModelManagementOptions = {},
): Promise<void> {
  await freezeWallClock(page);
  const params = new URLSearchParams({ theme, sessionId: scenario.sessionId });
  if (exclude.length > 0) params.set('exclude', exclude.join(','));
  for (const [key, value] of Object.entries(modelManagement)) {
    if (value !== undefined) params.set(key, String(value));
  }
  await page.goto(`/e2e/settings-harness.html?${params.toString()}`);
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  // The shell's own theme must agree with the filename: the app root carries
  // a plain `dark` literal only in the dark theme. The last bare root is the
  // app; the session provider's loading placeholder is also a bare
  // [data-web-shell-root].
  //
  // 日本語
  // シェル自身のテーマはファイル名と一致していなければならない。アプリのルート要素は dark テーマの
  // ときだけ素の `dark` クラスを持つ。最後の素のルート要素がアプリ本体で、セッションプロバイダの
  // ローディング用プレースホルダーも素の [data-web-shell-root] を持つため `.last()` で区別している。
  const rootClass = await page
    .locator('[data-web-shell-root]:not([data-web-shell-gate])')
    .last()
    .getAttribute('class');
  expect(rootClass?.split(/\s+/).includes('dark')).toBe(theme === 'dark');
  await completeReplay(
    page,
    daemon,
    scenario.sessionId,
    scenario.events.length,
  );
}

// 【補足】モックデーモンに対してアプリの SSE（Server-Sent Events）接続が張られるのを待ち、
// 「リプレイ完了」イベントを送る。これでアプリはローディング表示を解除するので、
// 「Loading...」が 0 件になるまで待って描画の安定とみなす。
export async function completeReplay(
  page: Page,
  daemon: MockDaemonController,
  sessionId?: string,
  replayedCount = 0,
): Promise<void> {
  const connection = await daemon.sse.waitForConnection(sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: connection.sessionId, replayedCount }),
  );
  await expect(page.getByText('Loading...')).toHaveCount(0);
}

// 【補足】入力欄（CodeMirror の .cm-content）をクリックし、全選択してから文字列を打ち込む。
// 全選択キーは OS により Meta+A（macOS）/ Control+A を使い分ける。
export async function fillComposer(page: Page, text: string): Promise<void> {
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  await editor.click();
  await page.keyboard.press(
    process.platform === 'darwin' ? 'Meta+A' : 'Control+A',
  );
  await page.keyboard.type(text);
}

export async function submitLocalCommand(
  page: Page,
  text: string,
): Promise<void> {
  await fillComposer(page, text);
  await page.locator('[data-web-shell-composer-submit]').click();
}

/** Capture the current viewport to `<output>/screenshots/<name>.png`. （現在のビューポートを `<output>/screenshots/<name>.png` に保存する） */
export async function captureScreenshot(
  page: Page,
  name: string,
): Promise<void> {
  mkdirSync(SCREENSHOTS_DIR, { recursive: true });
  await freezeLoopingAnimations(page);
  await page.screenshot({
    path: join(SCREENSHOTS_DIR, `${name}.png`),
    animations: 'disabled',
  });
}

/**
 * Pin looping animations to their first frame before a capture. Playwright's
 * `animations: 'disabled'` settles finite animations and is meant to reset
 * infinite ones, but a GPU-composited transform loop — e.g. the sidebar's
 * rotating activity spinner — is still captured mid-rotation at a random angle.
 * That angle differs between the base and head render passes, so the view reads
 * as "changed" against the 0.02% before/after threshold even when nothing did.
 * Pausing the infinite Web Animations and rewinding them to time 0 pins them to
 * a deterministic frame (verified: sidebar-attention drops from ~0.12% of pixels
 * differing between identical renders to 0); a two-frame wait lets the compositor
 * commit that frame before the capture reads it.
 *
 * Scope: this covers WAAPI and CSS `@keyframes` animations — everything
 * `document.getAnimations()` reports. A spinner hand-rolled on a
 * `requestAnimationFrame` loop instead would NOT be caught, and the flake would
 * silently return; if a spinner reimplementation ever reintroduces it, this is
 * the function to extend. `harness.spec.ts` pins the pause/rewind contract.
 *
 * 日本語
 * キャプチャ前に、ループするアニメーションを先頭フレームに固定する。Playwright の
 * `animations: 'disabled'` は有限アニメーションを完了状態にし、無限アニメーションもリセットする建前だが、
 * GPU 合成される transform のループ（例: サイドバーの回転するアクティビティスピナー）は
 * ランダムな角度で回転途中のまま撮影されてしまう。その角度は base と head で異なるため、
 * 何も変わっていなくても 0.02% の before/after 閾値で「変更あり」と判定される。
 * 無限の Web Animations を一時停止して時刻 0 に巻き戻すと決定的なフレームに固定される
 * （検証済み: sidebar-attention は同一描画間の差分ピクセルが約 0.12% から 0 になった）。
 * 2 フレーム待つのは、撮影前にコンポジタがそのフレームを確定させるため。
 *
 * 範囲: WAAPI（Web Animations API）と CSS `@keyframes` のアニメーション、つまり
 * `document.getAnimations()` が返すものすべて。`requestAnimationFrame` ループで自作したスピナーは
 * 捕捉できず、フレーク（不安定な差分）が黙って戻ってくる。スピナーの再実装でそれが再発したら、
 * 拡張すべきはこの関数である。一時停止／巻き戻しの契約は `harness.spec.ts` が固定している。
 * 【補足】`page.evaluate` に渡した関数はブラウザ内で実行される。`/* global ... *\/` は ESLint に
 * ブラウザのグローバル変数であることを伝える指示コメント。
 */
export async function freezeLoopingAnimations(page: Page): Promise<void> {
  await page.evaluate(
    // 次行は ESLint への指示: document / requestAnimationFrame をブラウザのグローバル変数として扱わせる。
    /* global document, requestAnimationFrame */
    async () => {
      for (const animation of document.getAnimations()) {
        if (animation.effect?.getTiming().iterations === Infinity) {
          animation.pause();
          animation.currentTime = 0;
        }
      }
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
    },
  );
}

/**
 * Drop focus from whatever holds it. Which element is focused is part of what a
 * capture shows — Chrome paints a `:focus-visible` ring around it — and a
 * scenario that does not drive focus itself inherits whatever the app happened
 * to autofocus. The cockpit focuses its back button on mount
 * (`SessionWorkflowCockpit.tsx`), and whether the UA draws a ring for a
 * *programmatic* `.focus()` is a heuristic, so one unchanged tree rendered both
 * ways: across five captures the ring appeared in three of the five light
 * renders and three of the five dark ones, and every appearance flipped
 * `session-workflow-cockpit-*` to CHANGED at 0.05% — 2.5× the threshold, with
 * all 499 differing pixels inside the ring's own box and the button's border
 * and label byte-identical (#11465). `blur()` moves focus to `<body>`, which
 * matches no focus selector, so no ring can be painted.
 *
 * Deliberately NOT called from `captureScreenshot`: several captures are of a
 * focused state on purpose, and blurring all of them moved 11 of 68 views —
 * `slash-menu-dark` by 30.1%, since its menu is open *because* the composer has
 * focus. Scenarios whose focus is ambient rather than the subject call this
 * themselves, before `captureScreenshot`.
 *
 * 日本語
 * 現在フォーカスを持っている要素からフォーカスを外す。どの要素にフォーカスがあるかはキャプチャに
 * 写る情報の一部で（Chrome はその周りに `:focus-visible` のリングを描く）、自分でフォーカスを操作しない
 * シナリオは、アプリがたまたま自動フォーカスした状態を引き継ぐ。コックピットはマウント時に戻るボタンへ
 * フォーカスし（`SessionWorkflowCockpit.tsx`）、プログラムからの `.focus()` にリングを描くかどうかは
 * ブラウザ（UA）のヒューリスティックなので、同じツリーが両方の描画結果になった。5 回のキャプチャで
 * light・dark それぞれ 5 回中 3 回リングが現れ、そのたびに `session-workflow-cockpit-*` が 0.05%
 * （閾値の 2.5 倍）で CHANGED になった。差分 499 ピクセルはすべてリングの範囲内で、ボタンの枠線と
 * ラベルはバイト単位で同一だった（#11465）。`blur()` はフォーカスを `<body>` に移し、`<body>` は
 * どのフォーカスセレクタにも一致しないので、リングは描かれない。
 *
 * 意図的に `captureScreenshot` からは呼ばない。いくつかのキャプチャはフォーカス状態そのものを
 * 撮影対象にしており、全キャプチャで blur したところ 68 画面中 11 画面が変化した。
 * 例えば `slash-menu-dark` は 30.1% 変化した（入力欄にフォーカスがある「からこそ」メニューが開いている）。
 * フォーカスが撮影対象ではなく偶然の状態にすぎないシナリオは、`captureScreenshot` の前に自分でこれを呼ぶ。
 */
export async function clearFocus(page: Page): Promise<void> {
  await page.evaluate(
    // 次行は ESLint への指示: document をブラウザのグローバル変数として扱わせる（関数はブラウザ内で実行される）。
    /* global document */
    () => {
      const active = document.activeElement;
      if (active instanceof HTMLElement) active.blur();
    },
  );
}

/**
 * Record a continuous flow to `<output>/video/<name>.webm`. A dedicated
 * browser context owns the video lifecycle so the file can be saved under a
 * stable name (the CI job converts it to an inline GIF).
 *
 * 日本語
 * 一連の操作を `<output>/video/<name>.webm` に録画する。専用のブラウザコンテキストに動画の
 * ライフサイクルを持たせることで、ファイルを安定した名前で保存できる（CI ジョブはこれをインライン GIF に変換する）。
 * 【補足】処理の流れ: (1) 録画付きコンテキストを作成 → (2) `drive` コールバックでページを操作 →
 * (3) finally でコンテキストを閉じる（動画ファイルはクローズ時に確定する）→
 * (4) 失敗時は録画を破棄して元のエラーを再スロー、成功時は名前付きで保存して生ファイルを削除。
 */
export async function recordFlow(
  browser: Browser,
  baseURL: string,
  name: string,
  drive: (page: Page) => Promise<void>,
): Promise<void> {
  mkdirSync(VIDEO_DIR, { recursive: true });
  mkdirSync(VIDEO_RAW_DIR, { recursive: true });
  const context: BrowserContext = await browser.newContext({
    baseURL,
    viewport: { ...VISUAL_VIEWPORT },
    recordVideo: { dir: VIDEO_RAW_DIR, size: { ...VISUAL_VIEWPORT } },
  });
  let page: Page | undefined;
  // Track failure with an explicit boolean, not the truthiness of the caught
  // value: `throw undefined` / `throw null` / `Promise.reject()` must still mark
  // the flow failed (otherwise an aborted flow would look passed).
  // 失敗の判定は、捕捉した値の真偽ではなく明示的な boolean で追跡する。
  // `throw undefined` / `throw null` / `Promise.reject()` でもフローを失敗扱いにする必要がある
  // （そうしないと中断したフローが成功に見えてしまう）。
  let driveFailed = false;
  let driveError: unknown;
  try {
    page = await context.newPage();
    await drive(page);
  } catch (error) {
    driveFailed = true;
    driveError = error;
  } finally {
    try {
      await context.close();
    } catch (closeError) {
      // If the drive already failed, keep that original error (the close error
      // is secondary). But if the drive SUCCEEDED, a close failure is a real
      // problem (it can also leave the video unfinalized) — promote it so the
      // flow fails instead of masking it.
      // drive が既に失敗しているなら、元のエラーを保持する（クローズのエラーは二次的なもの）。
      // しかし drive が成功していた場合、クローズの失敗は本物の問題（動画が確定されないこともある）
      // なので、それを昇格させて握りつぶさずにフローを失敗させる。
      if (!driveFailed) {
        driveFailed = true;
        driveError = closeError;
      }
    }
  }

  const video = page?.video();
  if (driveFailed) {
    // The flow errored — discard the partial recording rather than publishing a
    // meaningless "failed flow" video into the artifact.
    // フローがエラーになった。意味の無い「失敗したフロー」の動画を成果物に公開せず、途中までの録画を破棄する。
    await video?.delete().catch(() => {});
    throw driveError;
  }

  // Drive succeeded, so the recording IS the deliverable: let a save failure or
  // a missing recording FAIL the flow (a silent pass with no .webm makes the
  // downstream GIF-conversion step fail confusingly). Deleting the raw copy is
  // best-effort.
  // drive は成功したので、録画そのものが成果物である。保存の失敗や録画の欠落はフローを「失敗」させる
  // （.webm が無いまま黙って成功すると、後段の GIF 変換ステップが分かりにくい形で失敗する）。
  // 生のコピーの削除はベストエフォート。
  if (!video) {
    throw new Error(
      `No video recorded for flow "${name}" — recording did not start.`,
    );
  }
  await video.saveAs(join(VIDEO_DIR, `${name}.webm`));
  await video.delete().catch(() => {});
}

/** A short, human-readable pause so a recorded flow is legible as a GIF. （録画したフローを GIF で見て追えるよう、人が読める程度に短く間を置く） */
export async function beat(page: Page, ms = 650): Promise<void> {
  await page.waitForTimeout(ms);
}
