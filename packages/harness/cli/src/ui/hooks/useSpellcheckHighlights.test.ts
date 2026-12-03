/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 入力欄のスペルチェック（useSpellcheckHighlights.ts）のテスト。
// 入力中のテキストを外部のスペルチェッカー（aspell などの別プロセス）に問い合わせ、綴り誤りの単語に下線（色付き）を付ける。
// 呼び出し元は components/InputPrompt.tsx。テストは 4 つのまとまりに分かれる:
//   1. normalizeSpellcheckColor: 設定に書かれた色を Ink の描画が理解できる形式に正規化する（不正値は undefined）。
//   2. resolveSpellcheckColor: 設定の色が不正ならテーマの色にフォールバックする。
//   3. splitTextBySpellcheckSpans: 1 行の文字列を「誤り部分」と「それ以外」に切り分ける（折り返し・画像プレースホルダー・絵文字に対応）。
//   4. useSpellcheckHighlights フック本体: チェッカープロセスの起動タイミング・保持・破棄。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '../../test-utils/render.js';
import type { TextBuffer } from '../components/shared/text-buffer.js';
import type { Settings, SettingsFile } from '../../config/settings.js';
import type { SpellcheckSettingsSource } from '../../config/spellcheckSettings.js';
import { resetSpellcheckSettingsWarningsForTesting } from '../../config/spellcheckSettings.js';
import {
  getSpellcheckCheckerForTesting,
  normalizeSpellcheckColor,
  resetSpellcheckCheckerForTesting,
  resetSpellcheckColorWarningForTesting,
  resolveSpellcheckColor,
  splitTextBySpellcheckSpans,
  useSpellcheckHighlights,
} from './useSpellcheckHighlights.js';

// 【補足】色指定の正規化。色名は 'ansi:red' 形式に、16 進は小文字に、rgb()/ansi256() は空白を詰める。
// ANSI 16 色に無い色名（gray）は 16 進に変換し、範囲外や意味不明な値は undefined（＝使えない）にする。
describe('normalizeSpellcheckColor', () => {
  it('turns a bare name into the form the renderer paints', () => {
    // `<Text color="red">` renders unstyled; `ansi:red` is the real form.
    // <Text color="red"> では装飾が適用されません。
    // 実際に使う形式は ansi:red です。
    expect(normalizeSpellcheckColor('red')).toBe('ansi:red');
    expect(normalizeSpellcheckColor('  redBright ')).toBe('ansi:redBright');
  });

  it('passes through the forms the renderer already understands', () => {
    expect(normalizeSpellcheckColor('#ff0000')).toBe('#ff0000');
    expect(normalizeSpellcheckColor('#F00')).toBe('#f00');
    expect(normalizeSpellcheckColor('rgb(255,0,0)')).toBe('rgb(255,0,0)');
    expect(normalizeSpellcheckColor('ansi256(93)')).toBe('ansi256(93)');
    expect(normalizeSpellcheckColor('ansi:cyan')).toBe('ansi:cyan');
  });

  it('tolerates spacing inside the functional forms', () => {
    expect(normalizeSpellcheckColor('rgb( 255, 0, 0 )')).toBe('rgb(255,0,0)');
    expect(normalizeSpellcheckColor('ansi256( 93 )')).toBe('ansi256(93)');
  });

  it('converts a color name outside the ANSI set to hex', () => {
    expect(normalizeSpellcheckColor('gray')).toBe('#808080');
  });

  it('rejects out-of-range and nonsense values', () => {
    expect(normalizeSpellcheckColor('rgb(300,0,0)')).toBeUndefined();
    expect(normalizeSpellcheckColor('ansi256(999)')).toBeUndefined();
    expect(normalizeSpellcheckColor('ansi:chartreuse')).toBeUndefined();
    expect(normalizeSpellcheckColor('#gg0000')).toBeUndefined();
    expect(normalizeSpellcheckColor('notacolor')).toBeUndefined();
    expect(normalizeSpellcheckColor('')).toBeUndefined();
  });
});

// 【補足】最終的な下線色の決定: 第 1 引数＝設定の色、第 2 引数＝テーマの色。設定が有効ならそれを、無効ならテーマ色を使う。
// resetSpellcheckColorWarningForTesting は「不正な色の警告は 1 回だけ出す」ためのフラグをテストごとに戻す関数。
describe('resolveSpellcheckColor', () => {
  beforeEach(() => {
    resetSpellcheckColorWarningForTesting();
  });

  it('uses the configured color when it is one', () => {
    expect(resolveSpellcheckColor('ansi256(93)', 'red')).toBe('ansi256(93)');
  });

  it('falls back to the theme when the configured color is not', () => {
    expect(resolveSpellcheckColor('notacolor', '#e06c75')).toBe('#e06c75');
  });

  it('normalizes the theme fallback too', () => {
    // The ANSI themes hand out bare Ink names, which would render unstyled.
    // ANSI テーマが返すのは Ink の色名だけなので、そのまま描画すると色が付きません。
    expect(resolveSpellcheckColor(undefined, 'red')).toBe('ansi:red');
  });

  it('has no color to offer when the theme has none', () => {
    expect(resolveSpellcheckColor(undefined, '')).toBeUndefined();
  });
});

// 【補足】引数は (表示する文字列, その文字列が行内で始まる列, 変換後→論理列の対応表, 誤り範囲[開始,終了) の配列)。
// 入力欄では、長い貼り付けや画像が '[Img]' のような短いプレースホルダーに置き換えて表示されるため、
// 「画面上の列（変換後）」と「元テキストの列（論理）」がずれる。対応表を使ってそのずれを吸収できるかを検証する。
describe('splitTextBySpellcheckSpans', () => {
  it('leaves text alone when nothing on the line is misspelled', () => {
    expect(splitTextBySpellcheckSpans('hello there', 0, undefined, [])).toEqual(
      [{ text: 'hello there', misspelled: false }],
    );
  });

  it('cuts the misspelled range out of the run', () => {
    expect(
      splitTextBySpellcheckSpans('say helo now', 0, undefined, [[4, 8]]),
    ).toEqual([
      { text: 'say ', misspelled: false },
      { text: 'helo', misspelled: true },
      { text: ' now', misspelled: false },
    ]);
  });

  it('handles a misspelling at the very start and end', () => {
    expect(splitTextBySpellcheckSpans('helo', 0, undefined, [[0, 4]])).toEqual([
      { text: 'helo', misspelled: true },
    ]);
  });

  it('offsets by where the run starts in the line', () => {
    // The second visual row of a wrapped line starts at transformed column 6.
    // 折り返された行の表示上の2行目は、変換後の列6から始まります。
    expect(splitTextBySpellcheckSpans('wrold', 6, undefined, [[6, 11]])).toEqual(
      [{ text: 'wrold', misspelled: true }],
    );
  });

  it('follows the map when text is collapsed on the line', () => {
    // "[Img] helo": the placeholder occupies 5 transformed columns that stand
    // for 20 logical ones, so the word's logical span is far to the right.
    // "[Img] helo" では、プレースホルダーの変換後5列が論理上の20列に相当するため、単語の論理範囲が大きく右にずれます。
    const transformedToLogical = [
      0, 0, 0, 0, 0, 20, 21, 22, 23, 24,
    ];
    expect(
      splitTextBySpellcheckSpans(
        '[Img] helo',
        0,
        transformedToLogical,
        [[21, 25]],
      ),
    ).toEqual([
      { text: '[Img] ', misspelled: false },
      { text: 'helo', misspelled: true },
    ]);
  });

  // 【補足】JavaScript の文字列長は UTF-16 単位なので、絵文字 '🙂' は length 2 になる。
  // ここでは列をコードポイント単位（絵文字も 1 文字）で数えることを確認する。ずれると下線位置が 1 文字ずれる。
  it('measures in code points, not UTF-16 units', () => {
    expect(
      splitTextBySpellcheckSpans('🙂 helo', 0, undefined, [[2, 6]]),
    ).toEqual([
      { text: '🙂 ', misspelled: false },
      { text: 'helo', misspelled: true },
    ]);
  });
});

// --- the hook itself ------------------------------------------------------
// フック本体のテストです。

// 【補足】以下 3 つはテスト用データのヘルパー。settingsFile / settingsSource は user・project・local・flag の
// 各スコープの設定ファイルを模したもので、spellcheck 設定は user スコープにだけ入れる。fakeBuffer は入力欄のバッファの最小限の偽物。
function settingsFile(spellcheck?: Settings['spellcheck']): SettingsFile {
  return {
    path: '/settings.json',
    settings: (spellcheck === undefined ? {} : { spellcheck }) as Settings,
    originalSettings: {} as Settings,
  };
}

function settingsSource(
  spellcheck?: Settings['spellcheck'],
): SpellcheckSettingsSource {
  return {
    user: settingsFile(spellcheck),
    project: settingsFile(),
    local: settingsFile(),
    flag: settingsFile(),
  };
}

function fakeBuffer(text: string, cursor: [number, number]): TextBuffer {
  return {
    text,
    lines: text.split('\n'),
    cursor,
  } as unknown as TextBuffer;
}

// 【補足】子プロセス起動（child_process.spawn）をモックにし、実際に aspell を起動せずに「起動されたか」だけを観測する。
const spawnFn = vi.hoisted(() => vi.fn());

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: spawnFn };
});

describe('useSpellcheckHighlights', () => {
  // 【補足】チェッカーはモジュール単位で保持される（セッション全体で 1 プロセス）ため、テストごとにリセットして独立させる。
  beforeEach(() => {
    vi.useFakeTimers();
    spawnFn.mockClear();
    resetSpellcheckCheckerForTesting();
    resetSpellcheckSettingsWarningsForTesting();
    resetSpellcheckColorWarningForTesting();
  });

  afterEach(() => {
    resetSpellcheckCheckerForTesting();
    vi.useRealTimers();
  });

  // 【補足】設定が無効（既定）なら、下線も出さずプロセスも起動しないことを確認する。
  it('does nothing at all while the setting is off', async () => {
    const { result } = await renderHook(() =>
      useSpellcheckHighlights({
        buffer: fakeBuffer('helo wrold', [0, 0]),
        active: true,
        settings: settingsSource(),
      }),
    );

    expect(result.current.spansByLine.size).toBe(0);
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it('does not start a checker while rendering', async () => {
    // Enabling it is not by itself permission to spawn during a render; the
    // process is started from an effect, after the tree is committed.
    // 有効にしただけで描画中にプロセスを起動できるわけではありません。
    // ツリーのコミット後に副作用の処理から起動します。
    await renderHook(() =>
      useSpellcheckHighlights({
        buffer: fakeBuffer('helo wrold', [0, 0]),
        active: true,
        settings: settingsSource({
          enabled: true,
          checker: 'aspell',
        }),
      }),
    );

    // The PATH lookup is async, so nothing can have spawned synchronously.
    // PATH の検索は非同期なので、同期的に起動されたプロセスはないはずです。
    expect(spawnFn).not.toHaveBeenCalled();
  });

  // 【補足】チェッカーからの判定（verdict）が返るまでは下線を出さない。推測で下線を引くとちらつくため。
  it('produces no spans until verdicts come back', async () => {
    const { result } = await renderHook(() =>
      useSpellcheckHighlights({
        buffer: fakeBuffer('helo wrold', [0, 0]),
        active: true,
        settings: settingsSource({ enabled: true }),
      }),
    );

    expect(result.current.spansByLine.size).toBe(0);
  });

  // 【補足】設定した色がそのまま返り値の color に反映されることを確認する。
  it('uses the configured color', async () => {
    const { result } = await renderHook(() =>
      useSpellcheckHighlights({
        buffer: fakeBuffer('helo', [0, 0]),
        active: true,
        settings: settingsSource({ enabled: true, color: 'ansi256(93)' }),
      }),
    );

    expect(result.current.color).toBe('ansi256(93)');
  });

  // 【補足】active=false（例: シェルモードなど、文章を書く場所でなくなった）になると、下線も色も消えることを確認する。
  it('goes quiet when the prompt stops being a place for prose', async () => {
    const { result, rerender } = await renderHook(
      ({ active }: { active: boolean }) =>
        useSpellcheckHighlights({
          buffer: fakeBuffer('helo wrold', [0, 10]),
          active,
          settings: settingsSource({ enabled: true }),
        }),
      { initialProps: { active: true } },
    );

    rerender({ active: false });
    expect(result.current.spansByLine.size).toBe(0);
    expect(result.current.color).toBeUndefined();
  });

  // 【補足】入力のたびに即問い合わせず、少し待ってから（デバウンス: debounce）まとめて問い合わせる。
  // アンマウント時にその待機中の問い合わせを取り消さないと、消えた入力欄のためにチェッカーが動いてしまう。
  it('cancels its pending request on unmount', async () => {
    const { unmount } = await renderHook(() =>
      useSpellcheckHighlights({
        buffer: fakeBuffer('helo wrold', [0, 0]),
        active: true,
        settings: settingsSource({ enabled: true }),
      }),
    );

    unmount();

    // Nothing left to fire: a pending debounce would reach the checker here.
    // ここでは発火する処理が残っていません。
    // デバウンス処理が残っていれば、この時点でチェッカーへの呼び出しが発生します。
    vi.advanceTimersByTime(10_000);
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it('keeps the checker across an unmount', async () => {
    // The prompt is unmounted and remounted as a matter of course — `Composer`
    // only renders it while the input is active, so every slash command takes
    // it away. Tearing the process down with it would kill aspell and throw
    // away every verdict several times a session.
    // 入力欄は通常の動作でもアンマウントと再マウントを繰り返します。
    // Composer が入力中にだけ描画するので、スラッシュコマンドのたびに消えます。
    // 一緒にプロセスを終了させると aspell が停止し、セッション中に何度も判定結果が失われます。
    const view = await renderHook(() =>
      useSpellcheckHighlights({
        buffer: fakeBuffer('helo wrold', [0, 0]),
        active: true,
        settings: settingsSource({ enabled: true }),
      }),
    );
    const before = getSpellcheckCheckerForTesting();
    expect(before).not.toBeNull();

    view.unmount();
    expect(getSpellcheckCheckerForTesting()).toBe(before);

    const remounted = await renderHook(() =>
      useSpellcheckHighlights({
        buffer: fakeBuffer('helo wrold', [0, 0]),
        active: true,
        settings: settingsSource({ enabled: true }),
      }),
    );
    expect(getSpellcheckCheckerForTesting()).toBe(before);
    remounted.unmount();
  });

  // 【補足】言語（辞書）設定が en_US → en_GB に変わると、チェッカーを新しいものに作り直すことを確認する。
  it('replaces the checker when the dictionary changes', async () => {
    const { rerender } = await renderHook(
      ({ language }: { language: string }) =>
        useSpellcheckHighlights({
          buffer: fakeBuffer('helo', [0, 0]),
          active: true,
          settings: settingsSource({ enabled: true, language }),
        }),
      { initialProps: { language: 'en_US' } },
    );
    const first = getSpellcheckCheckerForTesting();

    rerender({ language: 'en_GB' });

    // A different dictionary can disagree about the same word, so the verdicts
    // cannot carry over.
    // 辞書が変わると同じ単語でも判定が変わる可能性があるため、以前の判定結果は引き継げません。
    const second = getSpellcheckCheckerForTesting();
    expect(second).not.toBe(first);
    expect(second).not.toBeNull();
  });

  // 【補足】設定を無効にしたらチェッカーを破棄（null）することを確認する。無効化後もプロセスが残り続けるのを防ぐ。
  it('drops the checker when the setting is turned off', async () => {
    const { rerender } = await renderHook(
      ({ enabled }: { enabled: boolean }) =>
        useSpellcheckHighlights({
          buffer: fakeBuffer('helo', [0, 0]),
          active: true,
          settings: settingsSource({ enabled }),
        }),
      { initialProps: { enabled: true } },
    );
    expect(getSpellcheckCheckerForTesting()).not.toBeNull();

    rerender({ enabled: false });
    expect(getSpellcheckCheckerForTesting()).toBeNull();
  });
});
