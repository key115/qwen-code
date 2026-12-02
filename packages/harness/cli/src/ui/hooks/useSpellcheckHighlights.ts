/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Spell check spans for the prompt input.
 *
 * Owns the checker process for the session, decides which words are worth
 * asking about, and turns the verdicts that come back into column ranges the
 * input renderer can underline.
 */
// プロンプト入力のスペルチェック範囲を扱う。
// セッションの検査プロセスを管理し、問い合わせる単語を選んで、返ってきた判定を入力の描画時に下線を引ける列範囲に変換する。

import { useEffect, useMemo, useSyncExternalStore } from 'react';
import tinycolor from 'tinycolor2';
import { runLogger } from '@qwen-code/core';
import type { TextBuffer } from '../components/shared/text-buffer.js';
import { cpLen, cpSlice, toCodePoints } from '../utils/textUtils.js';
import { theme } from '../semantic-colors.js';
import { extractWords, type ExtractedWord } from '../utils/spellcheckWords.js';
import {
  SpellCheckerProcess,
  type VerdictLookup,
} from '../../spellcheck/spellCheckerProcess.js';
import type { SpellcheckCheckerSetting } from '../../config/settingsSchema.js';
import {
  resolveSpellcheckSettings,
  type SpellcheckSettingsSource,
} from '../../config/spellcheckSettings.js';
import { registerCleanup } from '../../utils/cleanup.js';

/** How long typing settles before a batch goes out. */
// 入力が止まってからまとめて検査を依頼するまでの時間。
const REQUEST_DEBOUNCE_MS = 250;

/** A code-point column range within one logical line, end exclusive. */
// 論理行内のコードポイント単位の列範囲。
// 終端は含まない。
export type SpellcheckSpan = readonly [start: number, end: number];

export interface SpellcheckHighlights {
  /** Logical line index to the misspelled ranges on it. */
  // 各論理行のインデックスと、その行で綴りに誤りがある範囲の対応。
  spansByLine: ReadonlyMap<number, readonly SpellcheckSpan[]>;
  /** A color the renderer can hand to `<Text>`, or undefined for no color. */
  // 描画側が Text に渡せる色。
  // 色を付けないときは undefined。
  color: string | undefined;
}

const EMPTY_SPANS: ReadonlyMap<number, readonly SpellcheckSpan[]> = new Map();
const EMPTY_WORDS: readonly ExtractedWord[] = [];

const NO_HIGHLIGHTS: SpellcheckHighlights = {
  spansByLine: EMPTY_SPANS,
  color: undefined,
};

// --- color ----------------------------------------------------------------
// 色の処理。

/** The names `colorize()` renders, which are the only ones worth emitting. */
// colorize() が描画できる色名。
// 出力する名前はこの範囲に限る。
const ANSI_COLOR_NAMES = new Set([
  'black',
  'red',
  'green',
  'yellow',
  'blue',
  'magenta',
  'cyan',
  'white',
  'blackBright',
  'redBright',
  'greenBright',
  'yellowBright',
  'blueBright',
  'magentaBright',
  'cyanBright',
  'whiteBright',
]);

const HEX_REGEX = /^#[0-9A-Fa-f]{3}(?:[0-9A-Fa-f]{3})?$/;
const RGB_REGEX = /^rgb\((\d{1,3}),(\d{1,3}),(\d{1,3})\)$/;
const ANSI256_REGEX = /^ansi256\((\d{1,3})\)$/;

function inByte(value: string): boolean {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 255;
}

/**
 * Put a color into a form the renderer actually paints.
 *
 * `<Text color>` reaches `colorize()`, which recognizes `#hex`, `rgb(r,g,b)`,
 * `ansi256(n)` and `ansi:<name>` — and silently returns the text unstyled for
 * anything else, a bare `"red"` included. Bare names are the natural thing to
 * write, and themes hand out both bare names and hex, so both are converted
 * here rather than being allowed through to render as nothing.
 *
 * @returns A renderable color, or undefined when the value is not a color.
 */
// 色を実際に描画できる形式に変換する。
// Text の color が最終的に渡る colorize() が認識するのは #hex、rgb(r,g,b)、ansi256(n)、ansi:<name>。
// red などの裸の色名や他の形式は警告なく無装飾になる。
// 裸の名前は設定に書きやすく、テーマも色名と 16 進値の両方を返すため、ここで変換する。
// 描画できる色を返し、色でなければ undefined を返す。
export function normalizeSpellcheckColor(value: string): string | undefined {
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  // `rgb( 1, 2, 3 )` is a reasonable thing to write; colorize's own patterns
  // allow at most one space, so squeeze them out before matching.
  // rgb( 1, 2, 3 ) のように空白を入れた書き方も自然なので、照合前に空白を除く。
  // colorize のパターンが許容する空白は最大一つ。
  const compact = trimmed.replace(/\s+/g, '');

  if (compact.startsWith('rgb')) {
    const match = RGB_REGEX.exec(compact);
    if (!match) return undefined;
    const [, r, g, b] = match;
    return inByte(r!) && inByte(g!) && inByte(b!) ? `rgb(${r},${g},${b})` : undefined;
  }

  if (compact.startsWith('ansi256')) {
    const match = ANSI256_REGEX.exec(compact);
    return match && inByte(match[1]!) ? `ansi256(${Number(match[1])})` : undefined;
  }

  if (compact.startsWith('ansi:')) {
    const name = compact.slice('ansi:'.length);
    return ANSI_COLOR_NAMES.has(name) ? compact : undefined;
  }

  if (compact.startsWith('#')) {
    return HEX_REGEX.test(compact) ? compact.toLowerCase() : undefined;
  }

  if (ANSI_COLOR_NAMES.has(compact)) return `ansi:${compact}`;

  // Names outside the ANSI set — a theme's "gray", a user's "darkkhaki" —
  // still render once they are hex.
  // テーマが返す gray やユーザー指定の darkkhaki のように ANSI の色名にない色も、16 進表記にすれば描画できる。
  const parsed = tinycolor(compact);
  return parsed.isValid() ? parsed.toHexString() : undefined;
}

let warnedInvalidColor = false;

/** Test seam: the invalid-color warning is one-shot. */
// 無効な色の警告が一度だけ出ることをテストするための接点。
export function resetSpellcheckColorWarningForTesting(): void {
  warnedInvalidColor = false;
}

/**
 * The color misspelled words are drawn in.
 *
 * @param configured The `spellcheck.color` setting, if any.
 * @param fallback The theme color to use when nothing valid is configured.
 */
// 綴りに誤りのある単語を描く色。
// configured は任意の spellcheck.color 設定で、有効な指定がなければテーマの fallback 色を使う。
export function resolveSpellcheckColor(
  configured: string | undefined,
  fallback: string,
): string | undefined {
  if (configured !== undefined) {
    const normalized = normalizeSpellcheckColor(configured);
    if (normalized) return normalized;
    if (!warnedInvalidColor) {
      warnedInvalidColor = true;
      runLogger.debug(
        `[spellcheck] ignoring color "${configured}" (not a recognized color); ` +
          "using the theme's error color",
      );
    }
  }
  return normalizeSpellcheckColor(fallback);
}

// --- rendering ------------------------------------------------------------
// 描画処理。

export interface SpellcheckTextRun {
  text: string;
  misspelled: boolean;
}

/**
 * Split a run of rendered text where misspellings start and stop.
 *
 * The text is addressed in *transformed* columns — what the input actually
 * shows, with `@some/image.png` already collapsed to `[Image image.png]` —
 * while spans are logical columns of the underlying buffer. The buffer's own
 * `transformedToLogicalMaps` translates between them, and is the identity for
 * a line with nothing collapsed on it.
 *
 * @param transformedStart The text's first column in the transformed line.
 * @param transformedToLogical The line's map, or undefined for identity.
 */
// 描画するテキストを綴りの誤りの開始列と終了列で分ける。
// 画面側は画像参照をラベルに縮めた後の列を使い、誤りの範囲は元のバッファー内の論理列で表す。
// 変換にはバッファーの transformedToLogicalMaps を使う。
// 省略表示がない行では列は同じ。
// transformedStart は表示テキストの変換後の先頭列、transformedToLogical は対応表で、undefined なら列をそのまま使う。
export function splitTextBySpellcheckSpans(
  text: string,
  transformedStart: number,
  transformedToLogical: readonly number[] | undefined,
  spans: readonly SpellcheckSpan[],
): SpellcheckTextRun[] {
  if (text === '' || spans.length === 0) {
    return [{ text, misspelled: false }];
  }

  const chars = toCodePoints(text);
  const runs: SpellcheckTextRun[] = [];
  let runStart = 0;
  let runMisspelled = false;

  for (let i = 0; i < chars.length; i++) {
    const transformedCol = transformedStart + i;
    const logicalCol = transformedToLogical?.[transformedCol] ?? transformedCol;
    const misspelled = spans.some(
      ([start, end]) => logicalCol >= start && logicalCol < end,
    );

    if (i === 0) {
      runMisspelled = misspelled;
      continue;
    }
    if (misspelled !== runMisspelled) {
      runs.push({
        text: chars.slice(runStart, i).join(''),
        misspelled: runMisspelled,
      });
      runStart = i;
      runMisspelled = misspelled;
    }
  }
  runs.push({
    text: chars.slice(runStart).join(''),
    misspelled: runMisspelled,
  });
  return runs;
}

// --- checker ownership ----------------------------------------------------
// 検査プロセスの管理。

// One checker per session, keyed by the settings that decide what it runs.
// Changing either has to mean a new process and a cold verdict cache, because
// a different engine or dictionary can disagree about the same word.
// 検査器はセッションに一つとし、実行する検査器と辞書の設定で識別する。
// どちらかが変わればプロセスを作り直して判定のキャッシュを空にする。
// エンジンや辞書が違うと同じ単語の判定も異なり得るため。
let currentKey: string | null = null;
let currentChecker: SpellCheckerProcess | null = null;
let cleanupRegistered = false;
const checkerListeners = new Set<() => void>();

/**
 * Subscribe to which checker is current.
 *
 * Consumers read the instance through this rather than holding one, so a
 * rebuild reaches all of them and none is left addressing a disposed process.
 */
// 現在の検査器の変更を購読する。
// 利用側が個別に保持せず、ここを通じてインスタンスを参照すれば、再作成が全体に反映され、破棄済みのプロセスに問い合わせずに済む。
function subscribeChecker(listener: () => void): () => void {
  checkerListeners.add(listener);
  return () => {
    checkerListeners.delete(listener);
  };
}

function getChecker(): SpellCheckerProcess | null {
  return currentChecker;
}

function notifyCheckerChanged(): void {
  for (const listener of [...checkerListeners]) listener();
}

/**
 * Bring the session's checker in line with the settings.
 *
 * Called from an effect, never from a render.
 */
// セッションの検査器を設定と同期する。
// 描画中には呼ばず、エフェクトから呼ぶ。
function configureChecker(
  enabled: boolean,
  checker: SpellcheckCheckerSetting,
  language: string | undefined,
): void {
  if (!enabled) {
    releaseChecker();
    return;
  }

  const key = `${checker}:${language ?? ''}`;
  if (currentKey === key && currentChecker) return;

  currentChecker?.dispose();
  currentChecker = new SpellCheckerProcess({ checker, language });
  currentKey = key;

  if (!cleanupRegistered) {
    cleanupRegistered = true;
    registerCleanup(() => releaseChecker());
  }
  notifyCheckerChanged();
}

function releaseChecker(): void {
  if (!currentChecker) return;
  currentChecker.dispose();
  currentChecker = null;
  currentKey = null;
  notifyCheckerChanged();
}

/** Test seam. */
// テストで差し替える箇所。
export function resetSpellcheckCheckerForTesting(): void {
  releaseChecker();
}

/** Test seam: lets a test tell "same checker" from "rebuilt checker". */
// 同じ検査器を使い続けたか、作り直したかをテストから判別するための接点。
export function getSpellcheckCheckerForTesting(): SpellCheckerProcess | null {
  return currentChecker;
}

// --- hook -----------------------------------------------------------------
// スペルチェック用フック。

const NO_SUBSCRIBE = () => () => {};
const NO_VERDICTS: VerdictLookup = () => undefined;
const GET_NO_VERDICTS = () => NO_VERDICTS;

export interface UseSpellcheckHighlightsParams {
  buffer: TextBuffer;
  /**
   * Whether the prompt is in a state worth checking. The caller owns this:
   * shell mode, history search, an external editor, live dictation and screen
   * reader mode all have better things for the input to be doing.
   */
  // 現在のプロンプトを検査するかは呼び出し側で決める。
  // シェルモード、履歴検索、外部エディター、音声入力中、スクリーンリーダーモードでは、それぞれの入力処理を優先する。
  active: boolean;
  settings: SpellcheckSettingsSource;
}

export function useSpellcheckHighlights({
  buffer,
  active,
  settings,
}: UseSpellcheckHighlightsParams): SpellcheckHighlights {
  const resolved = useMemo(
    () => resolveSpellcheckSettings(settings),
    [settings],
  );
  const { enabled, checker: checkerName, language } = resolved;

  const checker = useSyncExternalStore(subscribeChecker, getChecker);

  // Starting a process is an effect's job, never a render's.
  //
  // There is deliberately no teardown here. The prompt is mounted and unmounted
  // as a matter of course — `Composer` only renders it while the input is
  // active, so every slash command takes it away and puts it back — and tying
  // the checker's life to that would kill the process and throw away every
  // verdict several times a session. The checker belongs to the session:
  // `registerCleanup` ends it at exit, and turning the setting off or changing
  // which checker to run replaces it.
  // プロセスは描画中に起動せず、エフェクトで起動する。
  // ここでは意図的に後片付けしない。
  // Composer は入力が有効な間だけプロンプトを表示し、各スラッシュコマンドでマウントし直す。
  // 検査器を毎回終了すると、セッション中に何度もプロセスと判定結果を捨ててしまう。
  // 検査器の寿命はセッションに合わせ、終了時は registerCleanup で停止し、設定の無効化や検査器の変更に応じて入れ替える。
  useEffect(() => {
    configureChecker(enabled, checkerName, language);
  }, [enabled, checkerName, language]);

  const verdicts = useSyncExternalStore(
    checker ? checker.subscribe : NO_SUBSCRIBE,
    checker ? checker.getVerdicts : GET_NO_VERDICTS,
  );

  const text = buffer.text;
  const words = useMemo(
    () => (enabled && active ? extractWords(text) : EMPTY_WORDS),
    [enabled, active, text],
  );

  const [cursorRow, cursorCol] = buffer.cursor;
  const lines = buffer.lines;
  /** Line starts and the cursor, in the same flat code-point space as the words. */
  // 各行の開始位置とカーソルを、単語と同じ通しのコードポイント位置で表す。
  const { lineStarts, cursorOffset } = useMemo(() => {
    const starts: number[] = [];
    let offset = 0;
    for (const line of lines) {
      starts.push(offset);
      offset += cpLen(line) + 1; // the newline the lines were joined by（行を連結するときに挟んだ改行。）
    }
    const base = starts[cursorRow] ?? 0;
    return { lineStarts: starts, cursorOffset: base + cursorCol };
  }, [lines, cursorRow, cursorCol]);

  /**
   * The word being typed is left alone — no request, no underline.
   *
   * Marking a word wrong while it is still half-written is noise, and it also
   * keeps the underline clear of the cursor cell, which the renderer draws with
   * its own escape sequences.
   */
  // 入力途中の単語は検査を依頼せず、下線も引かない。
  // 書きかけの単語を誤りとして示すのは煩わしく、カーソルのセルは描画側が専用のエスケープシーケンスで表示するので、そこに下線を重ねるのも避けられる。
  const isBeingTyped = useMemo(
    () =>
      (word: ExtractedWord): boolean => {
        if (cursorOffset < word.start) return false;
        if (cursorOffset <= word.end) return true;
        // Just past the end is still "inside" while the tail is an apostrophe
        // the user is about to continue: "don" + "'" on the way to "don't".
        // don't を入力する途中で don の後にアポストロフィを加えたときなど、続きがあるアポストロフィの直後はまだ単語の中として扱う。
        return /^['’]*$/.test(cpSlice(text, word.end, cursorOffset));
      },
    [cursorOffset, text],
  );

  // Only words with no verdict yet, so a growing prompt costs only what is new.
  // 判定済みの単語は除き、プロンプトが伸びても新しい部分だけを検査する。
  const pendingKey = useMemo(
    () =>
      words
        .filter(
          (word) =>
            !isBeingTyped(word) && verdicts(word.word) === undefined,
        )
        .map((word) => word.word)
        .join('\n'),
    [words, isBeingTyped, verdicts],
  );

  useEffect(() => {
    if (!checker || pendingKey === '') return;
    const timer = setTimeout(() => {
      checker.request(pendingKey.split('\n'));
    }, REQUEST_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [checker, pendingKey]);

  const spansByLine = useMemo(() => {
    if (words.length === 0) return EMPTY_SPANS;

    const map = new Map<number, SpellcheckSpan[]>();
    // Words arrive in document order, so one walking pointer finds their lines.
    // 単語は文書内の順番で届くので、一つのポインターを進めながら該当する行を探せる。
    let row = 0;
    for (const word of words) {
      while (row + 1 < lineStarts.length && lineStarts[row + 1]! <= word.start) {
        row += 1;
      }
      if (isBeingTyped(word)) continue;
      if (verdicts(word.word) !== true) continue;

      const lineStart = lineStarts[row] ?? 0;
      const span: SpellcheckSpan = [word.start - lineStart, word.end - lineStart];
      const existing = map.get(row);
      if (existing) existing.push(span);
      else map.set(row, [span]);
    }
    return map.size === 0 ? EMPTY_SPANS : map;
  }, [words, lineStarts, isBeingTyped, verdicts]);

  const color = resolveSpellcheckColor(resolved.color, theme.status.error);

  if (!enabled || !active) return NO_HIGHLIGHTS;
  return { spansByLine, color };
}
