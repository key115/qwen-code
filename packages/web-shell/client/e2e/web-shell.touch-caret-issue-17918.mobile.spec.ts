/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test, type Page } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: Issue #17918 の回帰テスト。スマホなどタッチ端末にはカーソルキーが
// 無いため、Web Shell の入力欄（コンポーザー）の上に「↑ / ↓ / →」のカーソル移動ボタン
// （mobile caret keys）を表示している。このボタンでキャレット（文字入力位置）を動かしたとき、
// 物理キーボードの矢印キーと同じ位置に移動すること（キャレット契約）を検証する。
// 実装は client/utils/touchCaret.ts。テキストエリアと同じスタイルを複製した非表示の
// 「ミラー要素」（`data-web-shell-caret-mirror`）に文字列を流し込み、ソフトラップ（自動折り返し）
// 後の「見た目上の行」の開始位置を計測して上下移動先を計算する。
// 多くのテストは「矢印キーを押した結果（native）」と「タッチボタンを押した結果（touch）」を比べる。
// 注意: 物理キーとタッチでは列の扱いが異なる。ネイティブはピクセル x 座標を保とうとし、
// タッチ実装は書記素（grapheme、見た目上の 1 文字）単位の列番号を保つ。

// 【補足】テスト対象の入力欄。CodeMirror ではなく素の <textarea> 版のコンポーザーを使う。
const TEXTAREA = 'textarea[data-web-shell-composer-editor]';
// 【補足】矢印キー名 → 対応するタッチ用カーソルボタンのセレクター。
// `Record<string, string>` は Java の Map<String, String> に相当するオブジェクト型。
const keySelectors: Record<string, string> = {
  ArrowDown: '[data-web-shell-mobile-caret-down]',
  ArrowRight: '[data-web-shell-mobile-caret-right]',
  ArrowUp: '[data-web-shell-mobile-caret-up]',
};

// 【補足】パラメータ化テストの 1 ケース。
// - text: 入力欄に入れる文字列、caret: 開始キャレット位置（文字オフセット）
// - keys: 順に押すキー、width: ビューポート幅（折り返し位置を変えたいとき）
// - expected: タッチ操作後の各キャレット位置。省略時は「ネイティブの矢印キーと同じ」を期待する。
interface CaretCase {
  name: string;
  text: string;
  caret: number;
  keys: Array<'ArrowDown' | 'ArrowRight' | 'ArrowUp'>;
  width?: number;
  expected?: number[];
}

// 【補足】各ケースの意図:
// 1. 短い行で列が詰められた（clamp された）後に → を押すと、上下移動の目標列（vertical anchor）がリセットされる。
// 2. → で進めた後の上下移動は、→ 後の列を基準にする。
// 3. 次の論理行（改行で区切られた行）が折り返している場合、その最初の折り返し境界が移動先候補になる。
// 4. 折り返された短い行を経由して ↓↓ と移動しても、元の列を覚えている。
// 5. 折り返された短い行へ ↓ した後、↑ で元の位置に戻れる。
const cases: CaretCase[] = [
  {
    name: 'right clears the vertical anchor after a short-line clamp',
    text: 'abc\ndef\nghi\njkl',
    caret: 3,
    keys: ['ArrowDown', 'ArrowRight', 'ArrowDown'],
  },
  {
    name: 'right keeps the horizontal offset on the next vertical move',
    text: 'abcdef\nghijkl\nmnopqr',
    caret: 1,
    keys: ['ArrowDown', 'ArrowRight', 'ArrowDown'],
    // Touch restarts from the post-Right caret; native Chromium may retain
    // its earlier vertical goal. Before the fix touch regressed to offset 14.
    // タッチは → 後のキャレット位置から計算し直す。ネイティブの Chromium は以前の上下移動の
    // 目標位置を保持することがある（そのため期待値を明示している）。修正前のタッチは 14 に戻ってしまっていた。
    expected: [8, 9, 16],
  },
  {
    name: 'the next logical line contributes its first soft-wrap boundary',
    text: `0123456789\ngo ${'a'.repeat(60)}`,
    caret: 9,
    keys: ['ArrowDown', 'ArrowDown', 'ArrowUp'],
  },
  {
    name: 'down remembers a short wrapped destination line',
    text: `${'a'.repeat(39)} go ${'b'.repeat(50)}`,
    caret: 25,
    keys: ['ArrowDown', 'ArrowDown'],
    width: 346,
    // Preserve the grapheme column from the short wrapped line (43+25).
    // Native pixel-x positioning may select 67; neither choice lands at 93.
    // 折り返された短い行から、書記素単位の列（43+25）を保持する。
    // ネイティブのピクセル x 座標による位置決めでは 67 になることもあるが、どちらも 93 にはならない。
    expected: [43, 68],
  },
  {
    name: 'up returns from a short wrapped destination line',
    text: `${'a'.repeat(39)} go ${'b'.repeat(50)}`,
    caret: 25,
    keys: ['ArrowDown', 'ArrowUp'],
    width: 346,
  },
];

// 【補足】各ケースについて、同じ操作を物理キー（native）とタッチボタン（touch）で行い、
// タッチの結果が expected（無ければネイティブの結果）と一致することを検証する。
for (const caretCase of cases) {
  test(`@smoke touch caret: ${caretCase.name}`, async ({ page }, testInfo) => {
    if (caretCase.width) {
      await page.setViewportSize({ width: caretCase.width, height: 839 });
    }
    await openLayoutComposer(page, testInfo.project.use.baseURL);
    // Isolate navigation state from native pixel-x versus grapheme columns.
    // ネイティブのピクセル x 座標と書記素の列番号の違いの影響を排除し、ナビゲーション状態だけを比較する。
    // 【補足】等幅フォントにすれば「x 座標が同じ」＝「列番号が同じ」になるため、比較が公平になる。
    await page.addStyleTag({
      content: `${TEXTAREA} { font-family: monospace !important; }`,
    });

    const nativePositions = await exercise(page, caretCase, false);
    const touchPositions = await exercise(page, caretCase, true);
    expect(
      touchPositions,
      'touch positions must follow the caret contract',
    ).toEqual(caretCase.expected ?? nativePositions);
  });
}

// 【補足】1 ケース分の操作を実行し、各キー操作後のキャレット位置の配列を返す。
// 1. 入力欄に text を入れ、setSelectionRange で開始位置にキャレットを置く。
//    'select' イベントを発火するのは、アプリ側がキャレット移動を検知して内部状態
//    （上下移動の目標列など）を更新するため【推測】。
// 2. touch=true ならタッチボタンを tap()、false なら press() で物理キーを送る。
// 3. 最後に文字列自体が変わっていないこと（カーソル移動ボタンが文字を挿入していない）を確認する。
async function exercise(
  page: Page,
  caretCase: CaretCase,
  touch: boolean,
): Promise<number[]> {
  const textarea = page.locator(TEXTAREA);
  await textarea.fill(caretCase.text);
  await textarea.evaluate((element: HTMLTextAreaElement, caret: number) => {
    element.focus();
    element.setSelectionRange(caret, caret);
    element.dispatchEvent(new Event('select', { bubbles: true }));
  }, caretCase.caret);
  expect(await caretAtStart(textarea)).toBe(caretCase.caret);
  const positions: number[] = [];
  for (const key of caretCase.keys) {
    if (touch) {
      await page.locator(keySelectors[key]).tap();
    } else {
      await textarea.press(key);
    }
    positions.push(await caretAtStart(textarea));
  }
  await expect(textarea).toHaveValue(caretCase.text);
  return positions;
}

// 【補足】現在のキャレット位置（選択範囲の開始オフセット selectionStart）を返す。
// `ReturnType<Page['locator']>` は「page.locator() の戻り値の型」＝ Locator 型を型演算で取り出したもの。
async function caretAtStart(
  textarea: ReturnType<Page['locator']>,
): Promise<number> {
  return textarea.evaluate(
    (element: HTMLTextAreaElement) => element.selectionStart,
  );
}

// 【補足】入力欄を画面左上に固定し、余白・枠線なし、フォント・行の高さ・幅を固定値にする。
// 折り返し位置を決定的にして、期待値（オフセット）を数値で書けるようにするための準備。
async function setTouchLayoutStyle(
  textarea: ReturnType<Page['locator']>,
  overrides: { width?: string; textIndent?: string } = {},
) {
  await textarea.evaluate((el, styles) => {
    el.style.position = 'fixed';
    el.style.left = '0';
    el.style.top = '0';
    el.style.boxSizing = 'border-box';
    el.style.padding = '0';
    el.style.border = '0';
    el.style.fontFamily = 'DejaVu Sans';
    el.style.fontSize = '16px';
    el.style.lineHeight = '20px';
    el.style.setProperty('width', styles.width ?? '100px', 'important');
    el.style.textIndent = styles.textIndent ?? '0px';
  }, overrides);
}

// 【補足】選択範囲（start〜end）と選択方向を設定する。direction が 'backward' の場合、
// 「動く側の端（active end）」は start 側になる。
async function setTouchSelection(
  textarea: ReturnType<Page['locator']>,
  start: number,
  end: number,
  direction: 'forward' | 'backward' | 'none' = 'forward',
) {
  await textarea.evaluate(
    (el, selection) => {
      el.focus();
      el.setSelectionRange(selection.start, selection.end, selection.direction);
      el.dispatchEvent(new Event('select', { bubbles: true }));
    },
    { start, end, direction },
  );
}

// 【補足】後ろ向き選択（右から左へドラッグした選択）中に ↓ を押すと、選択の動く端
// （ここでは 8）を基準に移動すること。ネイティブとタッチのどちらも 15 になることを確認する。
test('@smoke touch caret uses the active end of a backward selection', async ({
  page,
}, testInfo) => {
  const textarea = await openLayoutComposer(page, testInfo.project.use.baseURL);
  await textarea.fill('abcdef\nghijkl\nmnopqr');
  await setTouchSelection(textarea, 8, 12, 'backward');
  await page.locator('[data-web-shell-mobile-caret-down]').tap();
  const touch = await caretAtStart(textarea);
  await setTouchSelection(textarea, 8, 12, 'backward');
  await textarea.press('ArrowDown');
  expect({ touch, native: await caretAtStart(textarea) }).toEqual({
    touch: 15,
    native: 15,
  });
});

// 【補足】入力欄の幅が小数（99.6px / 99.8px）でも、ミラー要素の幅が入力欄の幅と 1/16px 未満の差で
// 一致し、ミラーが 1 個だけ（幅が変わったら古いミラーを捨てて作り直す）であることを検証する。
// 幅を整数に丸めると折り返し位置がずれ、移動先が狂うため。
test('@smoke touch caret accounts for fractional layout widths', async ({
  page,
}, testInfo) => {
  const textarea = await openLayoutComposer(page, testInfo.project.use.baseURL);
  const readWidths = () =>
    textarea.evaluate((el) => {
      const mirror = document.querySelector<HTMLElement>(
        '[data-web-shell-caret-mirror]',
      );
      return {
        source: el.getBoundingClientRect().width,
        mirror: mirror?.getBoundingClientRect().width,
        count: document.querySelectorAll('[data-web-shell-caret-mirror]')
          .length,
      };
    });
  await setTouchLayoutStyle(textarea, { width: '99.6px' });
  await textarea.fill('a'.repeat(150));
  await setTouchSelection(textarea, 0, 0);
  await page.locator('[data-web-shell-mobile-caret-down]').tap();
  const first = await readWidths();
  expect(first.count).toBe(1);
  expect(Math.abs(first.mirror! - first.source)).toBeLessThan(1 / 16);

  await textarea.evaluate((el) => {
    el.style.setProperty('width', '99.8px', 'important');
  });
  await setTouchSelection(textarea, 0, 0);
  await page.locator('[data-web-shell-mobile-caret-down]').tap();
  const second = await readWidths();
  expect(second.count).toBe(1);
  expect(Math.abs(second.mirror! - second.source)).toBeLessThan(1 / 16);
});

// 【補足】CSS transform: scale(0.95) で見た目だけ縮小されていても、折り返し計算には
// レイアウト上の幅（transform 前）を使うこと。getBoundingClientRect() は transform 後の
// 大きさを返すので、それを使うと誤る。見た目上の行の開始位置が [0, 10, 20] で、↓ で 10 に移動する。
test('@smoke touch caret separates layout width from painted transforms', async ({
  page,
}, testInfo) => {
  const textarea = await openLayoutComposer(page, testInfo.project.use.baseURL);
  await setTouchLayoutStyle(textarea);
  await textarea.evaluate((el) => {
    el.style.transform = 'scale(0.95)';
  });
  await textarea.fill('a'.repeat(80));
  await setTouchSelection(textarea, 0, 0);
  await page.locator('[data-web-shell-mobile-caret-down]').tap();
  expect(await visualStarts(textarea)).toEqual([0, 10, 20]);
  expect(await caretAtStart(textarea)).toBe(10);
  await setTouchSelection(textarea, 0, 0);
  await textarea.press('ArrowDown');
  expect(await caretAtStart(textarea)).toBe(10);
});

// 【補足】text-indent（1 行目の字下げ）をミラーにも複製すること。字下げ 30px があると
// 見た目上の行の開始位置が [0, 7, 17] になる。ネイティブは字下げ分ずれたピクセル x を保つため
// タッチ（列 3 を保ち 10 へ移動）より先へ進む。字下げを 0 に戻すとネイティブも 13 になる。
test('@smoke touch caret copies inherited text indentation', async ({
  page,
}, testInfo) => {
  const textarea = await openLayoutComposer(page, testInfo.project.use.baseURL);
  await setTouchLayoutStyle(textarea, { textIndent: '30px' });
  await textarea.fill('a'.repeat(150));
  await setTouchSelection(textarea, 3, 3);
  await page.locator('[data-web-shell-mobile-caret-down]').tap();
  const touch = await caretAtStart(textarea);
  await textarea.fill('a'.repeat(150));
  await setTouchSelection(textarea, 3, 3);
  await textarea.press('ArrowDown');
  await expect(page.locator('[data-web-shell-caret-mirror]')).toHaveCount(1);
  expect(await visualStarts(textarea)).toEqual([0, 7, 17]);
  // Native keeps the indented pixel-x goal; touch keeps grapheme column 3.
  // ネイティブは字下げを含むピクセル x の目標を保ち、タッチは書記素の列 3 を保つ。
  const native = await caretAtStart(textarea);
  expect(touch).toBe(10);
  expect(native).toBeGreaterThan(touch);
  expect(native).toBeLessThan(17);

  await textarea.evaluate((el) => {
    el.style.textIndent = '0px';
  });
  await textarea.fill('a'.repeat(150));
  await setTouchSelection(textarea, 3, 3);
  await textarea.press('ArrowDown');
  expect(await caretAtStart(textarea)).toBe(13);
});

// 【補足】空行が連続するテキストで、キャレットを表示範囲内にスクロールさせる処理
// （touchCaret.ts の revealCaret()）が、ネイティブのスクロール量と 1px 以内で一致することを検証する。
// 比較用に、アプリとは無関係な素の <textarea> をページに追加してネイティブ挙動の基準にする。
test('@smoke touch caret reveal uses the target among consecutive empty lines', async ({
  page,
}, testInfo) => {
  await openLayoutComposer(page, testInfo.project.use.baseURL);
  await page.evaluate(() => {
    const control = document.createElement('textarea');
    control.dataset.emptyLineCaretControl = 'true';
    control.value = 'aa\n\nbb\n\n\ncc\n';
    // Preserve native textarea padding and border geometry.
    // ネイティブの textarea の padding と border の形状をそのまま残す（上書きしない）。
    control.style.cssText =
      'position:fixed;left:220px;top:0;width:100px;height:60px;font:16px/20px monospace;';
    document.body.appendChild(control);
  });
  const control = page.locator('[data-empty-line-caret-control]');
  await control.evaluate((el) => {
    el.focus();
    el.setSelectionRange(9, 9);
    el.scrollTop = 0;
  });
  await control.press('ArrowUp');
  const native = await control.evaluate((el) => ({
    caret: el.selectionStart,
    scroll: el.scrollTop,
    clientHeight: el.clientHeight,
    scrollHeight: el.scrollHeight,
  }));
  // 【補足】ページ内でアプリのモジュール touchCaret.ts を動的 import して関数を直接呼ぶ。
  // Vite 開発サーバーが配信したモジュールの URL を、Resource Timing API（読み込み済みリソース一覧）から
  // hooks/useComposerCore.ts の URL として探し、そこからの相対パス '../utils/touchCaret.ts' で解決する。
  // こうするとアプリが使っているのと同じモジュールを呼べる。
  const direct = await control.evaluate(async (el) => {
    const entry = performance
      .getEntriesByType('resource')
      .map((item) => item.name)
      .find((name) => name.includes('/useComposerCore.ts'));
    if (!entry) throw new Error('useComposerCore module URL not found');
    const url = new URL('../utils/touchCaret.ts', entry).href;
    const { revealCaret, discardMirror } = await import(url);
    el.scrollTop = 0;
    const caret = el.selectionStart;
    revealCaret(el, el.value, caret);
    const scroll = el.scrollTop;
    discardMirror(el);
    return { caret, scroll };
  });
  expect(native.caret).toBe(8);
  expect(native.scrollHeight).toBeGreaterThan(native.clientHeight);
  // Native character rects can report a fractional line position.
  // ネイティブの文字矩形は行の位置を小数で返すことがある（そのため 1px の誤差を許容する）。
  // 【補足】後半は、すでに表示範囲内にあるキャレットを ↑ で動かしたとき、スクロール量が
  // 負の値にならず 0 のままであることを確認している。
  expect(Math.abs(direct.scroll - native.scroll)).toBeLessThanOrEqual(1);

  const negative = await control.evaluate((el) => {
    el.focus();
    el.setSelectionRange(4, 4);
    el.scrollTop = 0;
    return el.selectionStart;
  });
  expect(negative).toBe(4);
  await control.press('ArrowUp');
  expect(
    await control.evaluate((el) => [el.selectionStart, el.scrollTop]),
  ).toEqual([3, 0]);
  await control.evaluate((el) => el.remove());
});

// 【補足】高さの上限（max-height 60px）があるスクロール領域内で、空行にあるキャレットへ
// ↓ ボタンで移動したとき、その行が見える位置までスクロールされることを検証する。
// ミラー要素上で Range を使ってキャレット位置の文字矩形を測り、行の上端〜下端が
// scrollTop〜scrollTop+clientHeight の範囲に収まっていることを確認する。
test('@smoke touch caret reveals a blank-line caret inside a capped scrollport', async ({
  page,
}, testInfo) => {
  const textarea = await openLayoutComposer(page, testInfo.project.use.baseURL);
  await textarea.evaluate((el) => {
    el.style.position = 'fixed';
    el.style.left = '0';
    el.style.top = '0';
    el.style.boxSizing = 'border-box';
    el.style.setProperty('width', '140px', 'important');
    el.style.setProperty('height', '60px', 'important');
    el.style.setProperty('max-height', '60px', 'important');
    el.style.padding = '4px';
    el.style.border = '1px solid transparent';
    el.style.fontFamily = 'DejaVu Sans';
    el.style.fontSize = '16px';
    el.style.lineHeight = '20px';
  });
  await textarea.fill('l0\nl1\nl2\nl3\nl4\n\nzzz');
  await setTouchSelection(textarea, 0, 0);
  await expect.poll(() => textarea.evaluate((el) => el.clientHeight)).toBe(58);
  for (const caret of [3, 6, 9, 12, 15]) {
    await page.locator('[data-web-shell-mobile-caret-down]').tap();
    expect(await caretAtStart(textarea)).toBe(caret);
  }

  const row = await textarea.evaluate(() => {
    const el = document.querySelector<HTMLTextAreaElement>(
      'textarea[data-web-shell-composer-editor]',
    )!;
    const mirror = document.querySelector<HTMLElement>(
      '[data-web-shell-caret-mirror]',
    )!;
    const rect = (offset: number) => {
      const range = document.createRange();
      range.setStart(mirror.firstChild!, offset);
      range.setEnd(mirror.firstChild!, offset + 1);
      return range.getBoundingClientRect();
    };
    return {
      lineTop:
        (parseFloat(getComputedStyle(el).paddingTop) || 0) +
        rect(el.selectionStart).top -
        rect(0).top,
      lineHeight: parseFloat(getComputedStyle(el).lineHeight),
      scrollTop: el.scrollTop,
      clientHeight: el.clientHeight,
      mirrorCount: document.querySelectorAll('[data-web-shell-caret-mirror]')
        .length,
    };
  });
  expect(row.mirrorCount).toBe(1);
  expect(Math.abs(row.scrollTop - 66)).toBeLessThanOrEqual(1);
  expect(row.lineTop).toBeGreaterThanOrEqual(row.scrollTop);
  expect(row.lineTop).toBeLessThan(row.scrollTop + row.clientHeight);
  expect(row.lineTop + row.lineHeight).toBeLessThanOrEqual(
    row.scrollTop + row.clientHeight,
  );

  // A logical-line end must keep the previous-line affinity instead.
  // 論理行の末尾にあるキャレットは、代わりに前の行に属するもの（previous-line affinity）として扱う必要がある。
  // 【補足】オフセット 14 は「l4」の直後（改行の直前）。次の行の先頭とみなすと余分にスクロールしてしまう。
  const affinityScroll = await textarea.evaluate(async (el) => {
    const entry = performance
      .getEntriesByType('resource')
      .map((item) => item.name)
      .find((name) => name.includes('/useComposerCore.ts'));
    if (!entry) throw new Error('useComposerCore module URL not found');
    const { revealCaret, discardMirror } = await import(
      new URL('../utils/touchCaret.ts', entry).href
    );
    el.scrollTop = 0;
    revealCaret(el, el.value, 14);
    const scroll = el.scrollTop;
    discardMirror(el);
    return scroll;
  });
  expect(Math.abs(affinityScroll - 46)).toBeLessThanOrEqual(1);
});

// 【補足】幅は同じでもフォントサイズが変わったら、ミラーのキャッシュを捨てて折り返しを計算し直すこと。
// touchCaret.ts はレイアウトの指紋（touchLayoutFingerprint: 幅・スタイル・フォント読み込み状態）で
// キャッシュを判定する。変更後の結果（cached）が、新しい textarea で一から計算した結果（fresh）と一致し、
// 変更前（before）とは異なることを確認する。
test('@smoke touch caret recalculates after font size changes at fixed width', async ({
  page,
}, testInfo) => {
  const textarea = await openLayoutComposer(page, testInfo.project.use.baseURL);
  await textarea.fill('a'.repeat(25));
  await textarea.evaluate((el) => {
    el.style.setProperty('width', '100px', 'important');
    el.style.position = 'fixed';
    el.style.left = '0';
    el.style.top = '0';
    el.style.fontFamily = 'monospace';
    el.style.fontSize = '16px';
    el.style.lineHeight = '20px';
  });
  await expect(textarea).toHaveCSS('font-size', '16px');
  await textarea.evaluate(() => document.fonts.ready);
  const before = await visualStarts(textarea);
  await textarea.evaluate((el) => {
    el.style.fontSize = '20px';
    el.style.lineHeight = '24px';
  });
  await expect(textarea).toHaveCSS('font-size', '20px');
  const cached = await visualStarts(textarea);
  const fresh = await textarea.evaluate(async (el) => {
    const sibling = document.createElement('textarea');
    sibling.style.cssText = el.style.cssText;
    sibling.value = el.value;
    document.body.appendChild(sibling);
    const entry = performance
      .getEntriesByType('resource')
      .map((item) => item.name)
      .find((name) => name.includes('/useComposerCore.ts'));
    if (!entry) throw new Error('useComposerCore module URL not found');
    const url = new URL('../utils/touchCaret.ts', entry).href;
    const { discardMirror, visualLineStartsAround } = await import(url);
    const starts = visualLineStartsAround(sibling, sibling.value, 5);
    discardMirror(sibling);
    sibling.remove();
    return starts;
  });
  expect(fresh).not.toEqual(before);
  expect(cached).toEqual(fresh);
});

// 【補足】word-spacing（単語間隔）の変更もキャッシュ無効化の対象になること。
// 一度計測してキャッシュを作った後に単語間隔を広げ、タッチの ↓ の結果がネイティブと一致するか確認する。
test('@smoke touch caret recalculates word spacing under cached layout', async ({
  page,
}, testInfo) => {
  const textarea = await openLayoutComposer(page, testInfo.project.use.baseURL);
  await textarea.fill('a '.repeat(25));
  await textarea.evaluate((el) => {
    el.style.setProperty('width', '100px', 'important');
    el.style.position = 'fixed';
    el.style.left = '0';
    el.style.top = '0';
    el.style.fontFamily = 'monospace';
    el.style.fontSize = '16px';
    el.style.lineHeight = '20px';
    el.style.wordSpacing = '0px';
    el.setSelectionRange(5, 5);
  });
  await visualStarts(textarea);
  await textarea.evaluate((el) => {
    el.style.wordSpacing = '24px';
  });
  await expect(textarea).toHaveCSS('word-spacing', '24px');
  await page.locator('[data-web-shell-mobile-caret-down]').tap();
  const touch = await caretAtStart(textarea);
  await textarea.evaluate((el) => {
    el.setSelectionRange(5, 5);
    el.focus();
    el.dispatchEvent(new Event('select', { bubbles: true }));
  });
  await textarea.press('ArrowDown');
  expect(touch).toBe(await caretAtStart(textarea));
});

// 【補足】box-sizing: content-box で左右に枠線がある場合でも、ミラーの幅計算が正しく
// （枠線を二重に引いたり漏らしたりせず）、タッチの ↓ がネイティブと一致することを検証する。
test('@smoke touch caret accounts for horizontal textarea borders', async ({
  page,
}, testInfo) => {
  const textarea = await openLayoutComposer(page, testInfo.project.use.baseURL);
  await textarea.fill('a'.repeat(25));
  await textarea.evaluate((el) => {
    el.style.setProperty('width', '100px', 'important');
    el.style.position = 'fixed';
    el.style.left = '0';
    el.style.top = '0';
    el.style.fontFamily = 'monospace';
    el.style.fontSize = '16px';
    el.style.lineHeight = '20px';
    el.style.boxSizing = 'content-box';
    el.style.borderLeft = '2px solid transparent';
    el.style.borderRight = '2px solid transparent';
    el.setSelectionRange(5, 5);
  });
  await page.locator('[data-web-shell-mobile-caret-down]').tap();
  const touch = await caretAtStart(textarea);
  await textarea.evaluate((el) => el.setSelectionRange(5, 5));
  await textarea.press('ArrowDown');
  expect(touch).toBe(await caretAtStart(textarea));
});

// 【補足】test.extend() で page フィクスチャ（テストに渡される page）を差し替えた専用の test 関数。
// 通常の設定はスクロールバーを隠す（--hide-scrollbars）ため、それを外した Chromium を自前で起動し、
// 実際にスクロールバー領域（track）が幅を占有する環境を作る。providePage() でテストに page を渡し、
// テスト終了後（finally）にブラウザを閉じる。
const nativeTrackTest = test.extend({
  page: async ({ playwright }, providePage) => {
    const browser = await playwright.chromium.launch({
      args: ['--no-sandbox'],
      ignoreDefaultArgs: ['--hide-scrollbars'],
    });
    const context = await browser.newContext();
    try {
      await providePage(await context.newPage());
    } finally {
      await browser.close();
    }
  },
});

test.describe('native scrollbar geometry', () => {
  nativeTrackTest(
    'content-box does not subtract the native track twice',
    async ({ page }, testInfo) => {
      // A desktop-only scrollbar control, not a mobile overlay-scrollbar claim.
      // デスクトップ専用のスクロールバーの対照実験であり、モバイルのオーバーレイスクロールバーについての主張ではない。
      // 【補足】幅 100px・スクロールバー 15px の textarea で、border-box / content-box のどちらでも
      // ミラー幅が 85px（スクロールバー分を一度だけ引いた値）になり、行の開始位置が [0, 8, 16] で
      // ネイティブの ↓ と同じく 8 に移動することを確認する（スクロールバー幅を二重に引かない）。
      const scenario = createWebShellDaemonScenario();
      const daemon = await installMockDaemon(page, scenario, {
        baseURL: String(testInfo.project.use.baseURL),
      });
      await page.goto(
        `/e2e/composer-layout-harness.html?tags=false&sessionId=${scenario.sessionId}`,
      );
      await expect(
        page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
      ).toBeVisible();
      const connection = await daemon.sse.waitForConnection(scenario.sessionId);
      await daemon.sendEvent(
        replayCompleteEvent({
          sessionId: connection.sessionId,
          replayedCount: 0,
        }),
      );
      await page.evaluate(() => {
        const control = document.createElement('textarea');
        control.dataset.nativeTrackCase = 'true';
        control.value = 'a'.repeat(150);
        control.style.cssText =
          'position:fixed;left:0;top:0;width:100px;height:100px;padding:0;border:0;box-sizing:border-box;overflow-y:scroll;font-family:"DejaVu Sans";font-size:16px;line-height:20px;';
        document.body.appendChild(control);
      });
      const control = page.locator('[data-native-track-case]');
      await page.addStyleTag({
        content: '[data-native-track-case]::-webkit-scrollbar { width: 15px; }',
      });

      for (const boxSizing of ['border-box', 'content-box']) {
        await control.evaluate((el, nextBoxSizing) => {
          el.style.boxSizing = nextBoxSizing;
          el.focus();
          el.setSelectionRange(0, 0);
        }, boxSizing);
        await control.press('ArrowDown');
        await expect
          .poll(() => control.evaluate((el) => el.offsetWidth - el.clientWidth))
          .toBeGreaterThan(0);
        expect(await control.evaluate((el) => el.clientWidth)).toBe(85);
        expect(await control.evaluate((el) => el.scrollHeight)).toBeGreaterThan(
          await control.evaluate((el) => el.clientHeight),
        );
        const result = await control.evaluate(async (el) => {
          const entry = performance
            .getEntriesByType('resource')
            .map((item) => item.name)
            .find((name) => name.includes('/useComposerCore.ts'));
          if (!entry) throw new Error('useComposerCore module URL not found');
          const { visualLineStartsAround, discardMirror } = await import(
            new URL('../utils/touchCaret.ts', entry).href
          );
          const result = {
            computedWidth: getComputedStyle(el).width,
            caret: el.selectionStart,
            starts: visualLineStartsAround(el, el.value, 0),
            mirrorWidth: document.querySelector<HTMLElement>(
              '[data-web-shell-caret-mirror]',
            )?.style.width,
          };
          discardMirror(el);
          return result;
        });
        expect(result.computedWidth).toBe(
          boxSizing === 'content-box' ? '85px' : '100px',
        );
        expect(result.caret).toBe(8);
        expect(result.starts).toEqual([0, 8, 16]);
        expect(result.mirrorWidth).toBe('85px');
      }
      await control.evaluate((el) => el.remove());
    },
  );
});

// 【補足】上の padding があるとき、キャレット位置へのスクロール量に padding を含めて計算すること。
test('@smoke touch caret reveal includes the top padding', async ({
  page,
}, testInfo) => {
  const textarea = await openLayoutComposer(page, testInfo.project.use.baseURL);
  await textarea.fill('a\nb\nc\nd\ne');
  await textarea.evaluate((el) => {
    el.style.height = '100px';
    el.style.fontSize = '16px';
    el.style.lineHeight = '20px';
    el.style.paddingTop = '20px';
    el.style.paddingBottom = '20px';
    el.setSelectionRange(8, 8);
    el.scrollTop = 0;
  });
  await page.locator('[data-web-shell-mobile-caret-down]').tap();
  // Reveal the 100px of text after the 20px top padding. The bottom
  // padding need not scroll into view too, so the intended target is 20.
  // 上 padding 20px の後ろにある 100px 分のテキストを表示させる。下 padding までスクロールで
  // 見せる必要はないので、目標のスクロール量は 20。
  expect(await textarea.evaluate((el) => el.clientHeight)).toBe(100);
  expect(await textarea.evaluate((el) => el.scrollTop)).toBe(20);
});

// 【補足】全画面の拡大エディタ（Expand editor）でタッチカーソルを使うとミラーが作られ、
// 拡大エディタを閉じる（Done）とそのミラーが破棄されること（メモリリーク防止）を検証する。
// ミラーは下書き全文のコピーを持つため、残り続けるとページの寿命の間メモリを占有してしまう。
test('@smoke touch caret drops expanded textarea mirrors on close', async ({
  page,
}, testInfo) => {
  await openLayoutComposer(page, testInfo.project.use.baseURL);
  const mirrorCount = () =>
    page.locator('[data-web-shell-caret-mirror]').count();
  await page.getByRole('button', { name: 'Expand editor', exact: true }).tap();
  const expanded = page.locator('[data-web-shell-expanded-editor] textarea');
  await expanded.fill('abc\ndef');
  await expanded.evaluate((el) => el.setSelectionRange(3, 3));
  // Expanded textarea takes precedence even while this inline control is
  // covered. Invoke its handler without faking a pointer gesture at the overlay.
  // このインラインのボタンが（拡大エディタに）覆われている間も、拡大エディタの textarea が優先される。
  // オーバーレイ上のポインター操作を偽装せず、ボタンのハンドラーを直接呼び出す。
  await page
    .locator('[data-web-shell-mobile-caret-down]')
    .evaluate((el: HTMLButtonElement) => el.click());
  expect(await mirrorCount()).toBe(1);
  await page.getByRole('button', { name: 'Done', exact: true }).tap();
  await expect(page.locator('[data-web-shell-expanded-editor]')).toHaveCount(0);
  expect(await mirrorCount()).toBe(0);
  await page.getByRole('button', { name: 'Expand editor', exact: true }).tap();
  await expanded.evaluate((el) => el.setSelectionRange(3, 3));
  await page
    .locator('[data-web-shell-mobile-caret-down]')
    .evaluate((el: HTMLButtonElement) => el.click());
  expect(await mirrorCount()).toBe(1);
});

// 【補足】プログラムから setSelectionRange() でキャレットを末尾に動かしただけではスクロールしない
// （画面外に残る）ケースでも、タッチの → ボタンはキャレットが見える位置（最下部）までスクロールすること。
// 前半では比較として、物理キーの → ならブラウザが自動でスクロールすることを確認している。
test('touch caret right reveals a caret that programmatic selection alone leaves offscreen', async ({
  page,
}, testInfo) => {
  const textarea = await openLayoutComposer(page, testInfo.project.use.baseURL);
  await textarea.fill(
    Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n'),
  );
  await textarea.evaluate((el) => {
    el.style.height = '100px';
    el.style.fontSize = '16px';
    el.style.lineHeight = '20px';
    el.setSelectionRange(el.value.length - 1, el.value.length - 1);
    el.scrollTop = 0;
  });
  const read = () =>
    textarea.evaluate((el) => ({
      scrollTop: el.scrollTop,
      caret: el.selectionStart,
      clientHeight: el.clientHeight,
      scrollHeight: el.scrollHeight,
    }));
  expect((await read()).scrollTop).toBe(0);
  await textarea.press('ArrowRight');
  expect((await read()).scrollTop).toBeGreaterThan(0);
  await textarea.evaluate((el) => {
    el.scrollTop = 0;
    el.setSelectionRange(el.value.length - 1, el.value.length - 1);
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  });
  expect((await read()).scrollTop).toBe(0);
  // The native setter is insufficient here: retain the bounded reveal.
  // ここではネイティブの setter（setSelectionRange）だけでは不十分なので、範囲を限定した reveal 処理を残す。
  await page.locator('[data-web-shell-mobile-caret-right]').tap();
  const revealed = await read();
  expect(revealed.scrollTop).toBe(
    revealed.scrollHeight - revealed.clientHeight,
  );
});

// 【補足】共通準備: モックデーモンを取り付け、コンポーザー単体のハーネス
// （e2e/composer-layout-harness.html、tags=false で素の textarea 版）を開く。
// SSE 接続後に replayComplete を送って初期化を終わらせ、CodeMirror（.cm-editor）ではなく
// textarea が使われていることを確認してから、その Locator を返す。
async function openLayoutComposer(page: Page, baseURL: unknown) {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(baseURL),
  });
  await page.goto(
    `/e2e/composer-layout-harness.html?tags=false&sessionId=${scenario.sessionId}`,
  );
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  const connection = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: connection.sessionId,
      replayedCount: 0,
    }),
  );
  const textarea = page.locator(TEXTAREA);
  await expect(textarea).toBeVisible();
  await expect(page.locator('.cm-editor')).toHaveCount(0);
  return textarea;
}

// 【補足】touchCaret.ts の visualLineStartsAround() をページ内で直接呼び、キャレット位置 5 の
// 周辺にある「見た目上の行」の開始オフセットの配列（例: [0, 10, 20]）を返す。
async function visualStarts(
  textarea: ReturnType<Page['locator']>,
): Promise<number[]> {
  return textarea.evaluate(async (el) => {
    const entry = performance
      .getEntriesByType('resource')
      .map((item) => item.name)
      .find((name) => name.includes('/useComposerCore.ts'));
    if (!entry) throw new Error('useComposerCore module URL not found');
    const url = new URL('../utils/touchCaret.ts', entry).href;
    const { visualLineStartsAround } = await import(url);
    return visualLineStartsAround(el, el.value, 5);
  });
}
