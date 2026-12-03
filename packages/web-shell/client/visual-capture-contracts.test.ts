/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { FIXED_CAPTURE_TIME } from './e2e/visuals/constants';
import smokeConfig from '../playwright.config';

// 【補足】このファイルの役割: Web Shell のビジュアル回帰テスト（e2e/visuals/ 配下の Playwright スクリーンショット比較）と
// E2E スモークテストが前提としている「約束事（contract）」を、ソースや CSS・設定ファイルを文字列として読んで検証する
// 静的テスト。実際にブラウザは起動しない。
// ビジュアルテスト自体は失敗しても CI を赤くしない設定のため、そこが壊れても誰も気付かない。
// そこで、必ず CI を止める通常の vitest（npm run test:ci:workspaces）側にこの検査を置いている。

/*
 * Contracts the visuals pipeline depends on and that no runtime assertion
 * can reach.
 *
 * They live in a vitest file OUTSIDE `e2e/` on purpose. `vitest.config.ts`
 * excludes `e2e/**`, `playwright.config.ts` ignores `**\/visuals/**`, and the
 * one workflow step that does collect the visuals suite is
 * `continue-on-error: true` by design, so the job stays green and publishes a
 * preview even when a scenario fails. An invariant asserted in there can be
 * violated without any red build. This file is collected by
 * `npm run test:ci:workspaces`, which gates.
 *
 * 日本語
 * ビジュアル（スクリーンショット）パイプラインが依存しているが、実行時のどのアサーションからも
 * 検証できない約束事（contract）。
 *
 * これらはわざと `e2e/` の「外」の vitest ファイルに置いている。`vitest.config.ts` は `e2e/**` を除外し、
 * `playwright.config.ts` は visuals ディレクトリ配下を無視する。さらにビジュアルスイートを実行する唯一の
 * ワークフローステップは設計上 `continue-on-error: true` なので、シナリオが失敗してもジョブは緑のまま
 * プレビューを公開する。つまり、あちら側でアサートした不変条件は、ビルドを赤くすることなく破られ得る。
 * このファイルは CI を止める（gate する）`npm run test:ci:workspaces` で収集される。
 */

// 【補足】ESM では CommonJS の __dirname が使えないため、import.meta.url（このファイルの file:// URL）から
// ディレクトリパスを求めている。HERE は packages/web-shell/client を指す。
const HERE = dirname(fileURLToPath(import.meta.url));
const VISUALS_DIR = join(HERE, 'e2e/visuals');
const E2E_UTILS_DIR = join(HERE, 'e2e/utils');

// 【補足】指定ディレクトリ直下の .ts ファイル（skip に含むものを除く）を読み、
// [client/ からの相対パス, ファイル内容] の組の配列で返すヘルパー。
function readSources(
  dir: string,
  skip: readonly string[] = [],
): Array<[string, string]> {
  return readdirSync(dir)
    .filter((file) => file.endsWith('.ts') && !skip.includes(file))
    .map((file) => [
      `${dir.split('/client/')[1]}/${file}`,
      readFileSync(join(dir, file), 'utf8'),
    ]);
}

describe('visual capture contracts', () => {
  it('keeps every hardcoded fixture date before the frozen capture clock', () => {
    // A fixture dated AFTER the frozen instant silently reads as "just now":
    // `formatRelativeTime` measures `Date.now() - value`, a future value yields
    // a negative age, and that lands in the `mins < 1` branch. It already
    // happened -- an earlier constant turned the channel editor's 2026-07-28
    // pairing requests into "just now" and nothing failed; it surfaced only by
    // reading a preview diff by eye.
    //
    // `constants.ts` is skipped because it is where the boundary itself is
    // written. `e2e/utils` is scanned because `mockDaemon.ts` holds the date
    // the default scenario's session rows actually render through
    // `formatRelativeTime` -- scanning only `visuals/` missed it.
    //
    // 日本語
    // 固定されたキャプチャ時刻「より後」の日付を持つフィクスチャ（テストデータ）は、黙って「たった今」と表示される。
    // `formatRelativeTime` は `Date.now() - value` を計算するので、未来の値だと経過時間が負になり、
    // `mins < 1` の分岐に入るためだ。実際に起きたことがある — 以前の定数ではチャンネル編集画面の
    // 2026-07-28 付けペアリング要求が「たった今」になったが何も失敗せず、プレビューの差分を目視して初めて発覚した。
    //
    // `constants.ts` は境界（固定時刻）そのものを書いている場所なのでスキャン対象から外す。
    // `e2e/utils` をスキャンするのは、既定シナリオのセッション行が `formatRelativeTime` で実際に描画する日付を
    // `mockDaemon.ts` が持っているから — `visuals/` だけをスキャンしていたときはそれを見逃していた。
    // 【補足】手順: 対象ファイル中の ISO 8601 形式の文字列リテラル（'2026-01-02T03:04:05Z' など）を正規表現で抜き出し、
    // FIXED_CAPTURE_TIME 以降の日時を違反（offenders）として集める。
    const sources = [
      ...readSources(VISUALS_DIR, ['constants.ts']),
      ...readSources(E2E_UTILS_DIR),
    ];
    const isoLiteral =
      /['"](\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)['"]/g;

    const offenders: string[] = [];
    for (const [name, source] of sources) {
      for (const [, literal] of source.matchAll(isoLiteral)) {
        const at = Date.parse(literal);
        if (Number.isNaN(at)) continue;
        if (at >= FIXED_CAPTURE_TIME.getTime())
          offenders.push(`${name}: ${literal}`);
      }
    }

    // Fix by dating the fixture earlier, not by moving the clock forward: the
    // clock is what every capture renders at, and pushing it out re-dates every
    // other relative label in the suite.
    // 直すときはフィクスチャの日付を前にずらすこと。時計を先に進めてはいけない:
    // 時計はすべてのキャプチャが描画される時刻であり、それを動かすとスイート内の他の相対時刻ラベルが全部変わってしまう。
    expect(offenders).toEqual([]);

    // The scan reaches ISO string literals only. Epoch-millis fixtures and
    // date-only strings stay invisible to it, so this is a floor rather than a
    // proof; it fails loudly on the shape that actually regressed.
    // このスキャンが拾えるのは ISO 形式の文字列リテラルだけ。エポックミリ秒のフィクスチャや日付のみの文字列は
    // 見えないので、これは証明ではなく最低限の歯止め（floor）である。実際に回帰した形に対しては確実に失敗する。
    // 【補足】ファイル数が 5 より多いことの確認は、パス変更などでスキャン対象が空になり「違反 0 件」で
    // 素通りするのを防ぐため。
    expect(sources.length).toBeGreaterThan(5);
  });

  it('keeps every navigation helper freezing the clock before it navigates', () => {
    // `freezeWallClock` runs only implicitly, and nothing in the visuals suite
    // reads the page clock -- so dropping the call, or moving it after
    // `page.goto`, leaves every test green while timestamped captures silently
    // resume drifting between the base and head passes.
    // `freezeWallClock`（ページ内の時計を固定する処理）は暗黙的にしか実行されず、ビジュアルスイートの中で
    // ページの時計を読むものもない。そのため、呼び出しを消したり `page.goto` の後ろへ移したりしても
    // テストは全部緑のまま、タイムスタンプを含むキャプチャが base（変更前）と head（変更後）の比較で
    // 再びずれ始めてしまう。
    // 【補足】harness.ts のソースを文字列として読み、各ナビゲーション用ヘルパー関数の本体内で
    // freezeWallClock の呼び出し位置が page.goto より前にあることを indexOf の大小で検証する。
    const harness = readFileSync(join(VISUALS_DIR, 'harness.ts'), 'utf8');

    for (const helper of [
      'gotoSession',
      'gotoNewSession',
      'gotoSettingsHarness',
    ]) {
      const body = harness.slice(
        harness.indexOf(`export async function ${helper}(`),
      );
      const freezeAt = body.indexOf('await freezeWallClock(page);');
      const gotoAt = body.indexOf('await page.goto(');
      expect(freezeAt, `${helper} must call freezeWallClock`).toBeGreaterThan(
        -1,
      );
      expect(gotoAt, `${helper} must navigate`).toBeGreaterThan(-1);
      expect(freezeAt, `${helper} must freeze before navigating`).toBeLessThan(
        gotoAt,
      );
    }
  });

  it('keeps every hover timestamp chip opaque, and `.tip` off the first line', () => {
    // The chips are `opacity: 0` until hover, and after the turn-error captures
    // were dropped no capture paints one -- so reverting an anchor to `top` or
    // restoring a translucent background keeps every suite green while
    // reintroducing the clipped-ascender bug this pins ("finished." rendering
    // as "finisheu.", the shape originally reported through a preview).
    //
    // Opacity is required of every chip: a glyph beneath a translucent overlay
    // composites into it and reads as broken text. The bottom anchor is
    // required only of `.tip`, whose row wraps and therefore has a ragged last
    // line to move into. `.toolTimeTip`'s row cannot wrap and is about as tall
    // as the chip, so it has no slack and stays where it is.
    //
    // 日本語
    // ホバー時に出るタイムスタンプの小さなラベル（chip）はホバーするまで `opacity: 0` で、ターン失敗時の
    // キャプチャが削除されて以降、それを描画するキャプチャは 1 つもない。そのため、配置の基準を `top` に戻したり
    // 半透明の背景を復活させたりしてもスイートは全部緑のまま、このテストが固定しているバグ —
    // 文字の上端（ascender）が切れる問題（"finished." が "finisheu." に見える。元はプレビューで報告された形）—
    // が再発してしまう。
    //
    // 不透明であることはすべての chip に必須: 半透明の重ね表示の下にある文字は合成されて崩れた文字に見える。
    // 下端基準（bottom anchor）の配置は `.tip` にだけ必須で、その行は折り返すので、最終行の右側に余白があり
    // そこへ移せる。`.toolTimeTip` の行は折り返さず chip とほぼ同じ高さなので、余裕がなくそのままの位置にする。
    // 【補足】chips の各要素は [CSS ファイル, セレクタ, 下端基準が必須か]。`as const` で読み取り専用のタプルとして型付けしている。
    const chips = [
      ['components/MessageTimestamp.module.css', '.tip', true],
      [
        'components/messages/tools/SubAgentPanel.module.css',
        '.toolTimeRow > .toolTimeTip',
        false,
      ],
    ] as const;

    for (const [file, selector, mustBeBottomAnchored] of chips) {
      const css = readFileSync(join(HERE, file), 'utf8');
      const start = css.indexOf(`${selector} {`);
      expect(start, `${file} must declare ${selector}`).toBeGreaterThan(-1);
      const block = css.slice(start, css.indexOf('}', start));

      expect(block, `${selector} needs an opaque background`).toMatch(
        /^\s*background:\s*var\(--background\);/m,
      );
      expect(block, `${selector} must not be translucent`).not.toMatch(
        /color-mix/,
      );

      if (mustBeBottomAnchored) {
        expect(
          block,
          `${selector} must not sit on the first line of the row`,
        ).not.toMatch(/^\s*top:/m);
        expect(block, `${selector} must be bottom-anchored`).toMatch(
          /^\s*bottom:/m,
        );
      }
    }
  });

  it('keeps the visuals suite rendering with prefers-reduced-motion: reduce', () => {
    // `captureScreenshot` passes `animations: 'disabled'`, which only settles
    // animations that are ALREADY running when the screenshot starts. The
    // artifact dock's open animation is not one it can be relied on for:
    // `artifactPanelDockOpen` drives `flex-basis`/`width` from 0 to
    // `--artifact-panel-dock-width` over 200ms, so the docked panel's divider
    // sweeps the full panel width, and no assertion in any screenshot spec
    // gates on the dock. Measured on the cockpit scenario (#11465): at the
    // mutation that inserts `.artifactPanelDock`, `dock.getAnimations()`
    // reports `artifactPanelDockOpen` as `running` at `currentTime: 0` with the
    // dock's rect at `width: 0` and the divider at `x: 1276`; once settled it
    // is `width: 504` at `x: 772`. Whether a capture lands inside that window
    // is then a timing race between the dock mounting and the spec's
    // pre-capture waits -- the shape #11465 reports for this view: a
    // full-height divider a few px off, 1.31% on one render of a tree and 0%
    // on a re-run of the same commit.
    //
    // The CSS already ships an opt-out for exactly this, but Playwright's
    // default is `no-preference` (measured in the same runs:
    // `matchMedia('(prefers-reduced-motion: reduce)').matches === false`), so
    // it never applied. Both halves are asserted because either one alone is
    // inert: dropping the config setting re-arms the race, and dropping the CSS
    // block makes the config setting a no-op while every test stays green.
    //
    // The config half has to be asserted in its `contextOptions` form, not just
    // as a bare `reducedMotion: 'reduce'`. The runner only forwards the options
    // it declares itself (`viewport`, `userAgent`, `colorScheme`, ...);
    // `reducedMotion` is not one of them, so hoisting it out of
    // `contextOptions` reads back correctly from `project.use` and still leaves
    // the page on `no-preference`. That refactor looks like a cleanup, keeps
    // this suite green on the string alone, and silently re-arms the race.
    //
    // 日本語
    // `captureScreenshot` は `animations: 'disabled'` を渡すが、これはスクリーンショット開始時点で「既に実行中の」
    // アニメーションを終了状態にするだけである。アーティファクトドックの開くアニメーションはこれに頼れない:
    // `artifactPanelDockOpen` は `flex-basis`/`width` を 0 から `--artifact-panel-dock-width` まで 200ms かけて
    // 変化させるので、ドックされたパネルの区切り線がパネル幅いっぱいを横切り、しかもどのスクリーンショット
    // テストのアサーションもドックを待っていない。cockpit シナリオでの計測（#11465）: `.artifactPanelDock` が
    // 挿入された時点で `dock.getAnimations()` は `artifactPanelDockOpen` を `currentTime: 0` の `running` と報告し、
    // ドックの矩形は `width: 0`、区切り線は `x: 1276`。落ち着いた後は `width: 504`、`x: 772`。
    // キャプチャがその期間に入るかどうかは、ドックのマウントとテストのキャプチャ前待機の間のタイミング競合になる —
    // #11465 がこの画面で報告した症状そのもの: 全高の区切り線が数 px ずれ、同じコミットでもある描画では 1.31%、
    // 再実行では 0% の差分になる。
    //
    // CSS にはまさにこのための除外指定（prefers-reduced-motion）が既にあるが、Playwright の既定値は
    // `no-preference`（同じ実行で計測: `matchMedia('(prefers-reduced-motion: reduce)').matches === false`）なので、
    // 一度も適用されていなかった。両方をアサートするのは、片方だけでは効果がないから:
    // 設定を消すと競合が再発し、CSS ブロックを消すと設定が無意味になるのに、テストはすべて緑のままになる。
    //
    // 設定側は、単なる `reducedMotion: 'reduce'` ではなく `contextOptions` 内にある形でアサートする必要がある。
    // テストランナーは自分で宣言しているオプション（`viewport`, `userAgent`, `colorScheme`, ...）しか転送せず、
    // `reducedMotion` はその中にない。そのため `contextOptions` の外へ出すと、`project.use` からは正しく読めるのに
    // ページは `no-preference` のままになる。その変更は一見ただの整理に見え、文字列だけならこのスイートも緑のまま、
    // 黙って競合を再発させてしまう。
    const config = readFileSync(
      join(HERE, '..', 'playwright.visuals.config.ts'),
      'utf8',
    );
    expect(
      config,
      'visuals config must force reduced motion through contextOptions',
    ).toMatch(/contextOptions:\s*\{[^}]*reducedMotion:\s*'reduce'/);

    const appCss = readFileSync(join(HERE, 'App.module.css'), 'utf8');
    expect(
      appCss,
      'the reduced-motion media block must still opt the dock out of its open animation',
    ).toMatch(
      /@media \(prefers-reduced-motion: reduce\)\s*\{[^@]*?\.artifactPanelDock\s*\{[^}]*animation:\s*none/,
    );
  });

  it('keeps the cockpit capture dropping the autofocus ring before the shutter', () => {
    // Which element holds focus is capture-relevant state, and nothing else in
    // the pipeline pins it. The cockpit autofocuses its back button on mount
    // (`SessionWorkflowCockpit.tsx`: `backButtonRef.current?.focus()`), and
    // whether Chrome paints the `:focus-visible` ring for a *programmatic*
    // focus is a heuristic — so the same tree rendered both ways. Measured over
    // five consecutive captures of one unchanged tree (#11465): the ring was
    // present in 3/5 light renders and 3/5 dark ones, and each presence flipped
    // that view to CHANGED at 0.05%, 2.5x the threshold. All 499 differing
    // pixels were inside the ring's box (x 280-360, y 69-112); the button's own
    // border and label were byte-identical.
    //
    // Asserted as an ordering, like the `freezeWallClock` guard above: moving
    // the call after `captureScreenshot` — or dropping it, since no scenario
    // fails without it — leaves the coin flip in place and every test green.
    // Scoped to the cockpit spec rather than to `captureScreenshot` because a
    // blanket blur moved 11 of 68 views, `slash-menu-dark` by 30.1%.
    //
    // 日本語
    // どの要素がフォーカスを持っているかはキャプチャに影響する状態なのに、パイプラインの他のどこもそれを固定していない。
    // cockpit 画面はマウント時に戻るボタンへ自動フォーカスする（`SessionWorkflowCockpit.tsx`:
    // `backButtonRef.current?.focus()`）。Chrome がプログラムによるフォーカスで `:focus-visible` のリングを描くかは
    // ヒューリスティックで決まるので、同じツリーが両方の見た目で描画されていた。変更のない同一ツリーを
    // 5 回連続キャプチャした計測（#11465）では、ライト・ダークともに 5 回中 3 回リングがあり、そのたびに
    // 閾値の 2.5 倍となる 0.05% の差分でその画面が CHANGED 判定になった。差分のある 499 ピクセルはすべて
    // リングの範囲内（x 280-360, y 69-112）で、ボタン自体の枠線とラベルはバイト単位で同一だった。
    //
    // 上の `freezeWallClock` のガードと同様に「順序」としてアサートする: 呼び出しを `captureScreenshot` の後ろへ
    // 移しても — あるいは、それがなくても失敗するシナリオがないので消してしまっても — 運任せの状態が残るのに
    // テストは全部緑になるからだ。`captureScreenshot` 全体ではなく cockpit のテストに範囲を限定しているのは、
    // 一律に blur（フォーカス解除）すると 68 画面中 11 画面が変化し、`slash-menu-dark` は 30.1% も変わったから。
    // 【補足】ここでは (1) harness.ts に clearFocus が定義されていること、(2) captureScreenshot の本体内では
    // clearFocus を呼んでいない（シナリオごとのオプトインのまま）こと、(3) session-workflow.spec.ts で
    // clearFocus がキャプチャより前に呼ばれていること、の 3 点を確認している。
    const harness = readFileSync(join(VISUALS_DIR, 'harness.ts'), 'utf8');
    expect(harness, 'harness must define clearFocus').toMatch(
      /export async function clearFocus\(/,
    );
    expect(
      harness.slice(
        harness.indexOf('export async function captureScreenshot('),
        harness.indexOf('export async function clearFocus('),
      ),
      'clearFocus must stay opt-in per scenario, not blanket-applied',
    ).not.toMatch(/clearFocus\(page\)/);

    const spec = readFileSync(
      join(VISUALS_DIR, 'session-workflow.spec.ts'),
      'utf8',
    );
    const clearAt = spec.indexOf('await clearFocus(page);');
    const shotAt = spec.indexOf('await captureScreenshot(');
    expect(clearAt, 'the cockpit spec must clear focus').toBeGreaterThan(-1);
    expect(shotAt, 'the cockpit spec must capture').toBeGreaterThan(-1);
    expect(clearAt, 'focus must be cleared before the capture').toBeLessThan(
      shotAt,
    );
  });
  it('keeps the background-dot action hide inside the hover media query', () => {
    // Touch devices get no hover reveal: the (hover: none) block keeps row
    // actions always visible, and this (0,4,0) rule would out-specify it on a
    // sticky tap-hover, hiding (but not disarming) the buttons.
    // タッチ端末ではホバーで表示する仕組みが使えない: (hover: none) のブロックが行の操作ボタンを常に表示させているが、
    // この詳細度 (0,4,0) のルールがあると、タップ後にホバー状態が残る（sticky tap-hover）とそれに勝ってしまい、
    // ボタンを（押せるのに）見えなくしてしまう。
    // 【補足】そこで、このルールがファイル中に 1 回だけ現れ（indexOf と lastIndexOf が一致）、それが
    // `@media (hover: hover)` ブロックの中にあることを検証する。
    const css = readFileSync(
      join(HERE, 'components/sidebar/WebShellSidebar.module.css'),
      'utf8',
    );
    const hideRule =
      '.sessionRow:has(.sessionBackgroundRunning:hover) .sessionActions';
    expect(css.indexOf(hideRule)).toBe(css.lastIndexOf(hideRule));
    expect(css, 'the hide rule must live inside @media (hover: hover)').toMatch(
      /@media \(hover: hover\)(?:\s+and\s+\(pointer: fine\))?\s*\{\s*\.sessionRow:has\(\.sessionBackgroundRunning:hover\) \.sessionActions \{/,
    );
  });

  it('keeps the AskUser action row wrapping so the details button stays reachable', () => {
    // The fifth action button ("Ask for details") can push the row past a
    // 320px panel, and a flex-end row overflows to the LEFT, which scrollWidth
    // does not report. `flex-wrap: wrap` is what keeps every button inside the
    // panel and clickable. The only test that measures this is the visuals
    // Playwright case, which no gating lane collects (vitest excludes e2e/**,
    // playwright ignores **/visuals/**, and the visuals step is
    // continue-on-error). Pin the rule here so a later refactor of `.actions`
    // cannot drop it with every gate green.
    // 5 つ目の操作ボタン（"Ask for details"）があると、行が 320px のパネル幅を超えることがある。flex-end の行は
    // 「左」にはみ出し、それは scrollWidth に現れない。`flex-wrap: wrap` があるからこそ、すべてのボタンが
    // パネル内に収まりクリックできる。これを測るテストはビジュアル用の Playwright ケースだけで、
    // それを収集する CI ゲートはない（vitest は e2e/** を除外、playwright は **/visuals/** を無視、
    // ビジュアルのステップは continue-on-error）。後で `.actions` をリファクタリングしたときに、
    // ゲートが全部緑のままこのルールが消えないよう、ここで固定する。
    // 【補足】AskUserQuestion はエージェントがユーザーに質問するときの選択肢 UI。CSS コメントを先に除去してから検査している。
    const css = readFileSync(
      join(HERE, 'components/messages/AskUserQuestion.module.css'),
      'utf8',
    ).replace(/\/\*[\s\S]*?\*\//g, '');
    // The base rule must wrap, and no later override (e.g. a narrow-width
    // @container form) may turn wrapping off for the same selector. Matching
    // each `.actions { … }` block rather than only the first one keeps a later
    // override from slipping through green.
    // 基本ルールは折り返し指定を持たねばならず、その後の上書き（例: 幅が狭いときの @container 形式）が
    // 同じセレクタで折り返しを無効にしてもいけない。最初のブロックだけでなく、すべての `.actions { … }` ブロックを
    // 照合することで、後から追加された上書きが緑のまま素通りするのを防ぐ。
    const actionBlocks = [...css.matchAll(/\.actions\s*\{([^}]*)\}/g)].map(
      (m) => m[1],
    );
    expect(
      actionBlocks.length,
      'AskUserQuestion.module.css must declare .actions',
    ).toBeGreaterThan(0);
    expect(actionBlocks[0], '.actions must wrap its buttons').toMatch(
      /flex-wrap:\s*wrap;/,
    );
    for (const block of actionBlocks) {
      expect(block, 'no .actions override may disable wrapping').not.toMatch(
        /flex-wrap:\s*nowrap;/,
      );
    }
    // Markup half: the wrap rule only protects the details button if that
    // button is rendered inside the .actions row. Pin that it appears in the
    // row region of the component, not orphaned by a markup-only refactor.
    // マークアップ側: 折り返しルールが詳細ボタンを守れるのは、そのボタンが .actions 行の中に描画されている場合だけ。
    // マークアップだけのリファクタリングで行から外されていないこと（行より後ろに出現すること）を固定する。
    const tsx = readFileSync(
      join(HERE, 'components/messages/AskUserQuestion.tsx'),
      'utf8',
    );
    const rowAt = tsx.indexOf('className={styles.actions}');
    expect(rowAt, 'the actions row must be rendered').toBeGreaterThan(-1);
    const buttonAt = tsx.indexOf('className={styles.detailsButton}');
    expect(
      buttonAt,
      'the details button must be rendered in the actions row',
    ).toBeGreaterThan(rowAt);
  });
});

describe('smoke lane browser projects', () => {
  // `npm run test:e2e:smoke` selects `--grep @smoke` across every project in
  // playwright.config.ts. Nothing reads that project list at test time, and
  // Playwright does not fail when a project definition disappears — it just
  // collects fewer tests — so deleting or re-scoping the WebKit project would
  // silently drop the repo's only WebKit execution while the separately
  // pinned WebKit install steps (scripts/tests/no-ak-integration-ci.test.js)
  // keep every gate green.
  //
  // 日本語
  // `npm run test:e2e:smoke` は playwright.config.ts のすべてのプロジェクトに対して `--grep @smoke` で絞り込む。
  // テスト時にそのプロジェクト一覧を読むものはなく、Playwright はプロジェクト定義が消えても失敗せず、
  // 単に収集するテストが減るだけである。そのため WebKit プロジェクトを削除したり対象範囲を変えたりすると、
  // このリポジトリで唯一の WebKit 実行が黙って消えるのに、別途固定されている WebKit インストール手順
  // （scripts/tests/no-ak-integration-ci.test.js）のおかげで全ゲートが緑のままになってしまう。
  // 【補足】そこで、chromium と webkit のそれぞれについて「*.mobile.spec.ts を対象にし、かつ grep 条件が
  // @smoke にマッチする（または grep 指定なし）」プロジェクトが 1 つ以上あることを検証する。
  // testMatch / grep は文字列・正規表現・配列のいずれもあり得るので、[x].flat() で配列にそろえてから調べている。
  it('keeps a WebKit and a Chromium mobile project intersecting --grep @smoke', () => {
    const projects = smokeConfig.projects ?? [];
    const coversMobileSpecs = (project: (typeof projects)[number]) =>
      [project.testMatch ?? []]
        .flat()
        .some((pattern) =>
          typeof pattern === 'string'
            ? pattern.includes('*.mobile.spec.ts')
            : pattern.test('fake.mobile.spec.ts'),
        );
    const intersectsSmokeGrep = (project: (typeof projects)[number]) => {
      const greps = [project.grep ?? []].flat();
      return (
        greps.length === 0 ||
        greps.some((grep) => new RegExp(grep).test('@smoke'))
      );
    };
    for (const browserType of ['chromium', 'webkit'] as const) {
      const matching = projects.filter(
        (project) =>
          project.use?.defaultBrowserType === browserType &&
          coversMobileSpecs(project) &&
          intersectsSmokeGrep(project),
      );
      expect(
        matching.length,
        `playwright.config.ts must keep a ${browserType} mobile project reachable from --grep @smoke`,
      ).toBeGreaterThan(0);
    }
  });
});
