/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

import chalk from 'chalk';
import { BRAND_FIXED_ENV_PREFIX } from '@qwen-code/core';
import type { Color, TextStyles } from './styles.js';

// 【補足】このファイルの役割: 端末出力に色・装飾を付けるユーティリティ（ライブラリ chalk のラッパー）。
//   1. モジュール読み込み時に、端末環境（VS Code 系 xterm.js / tmux / GNU screen）に応じて chalk の色レベル
//      （0=色なし、1=16 色、2=256 色、3=True Color 24 ビット）を補正する。
//   2. colorize(): 色指定文字列（'red'・'ansi:red'・'#ff8800'・'ansi256(174)'・'rgb(1,2,3)'）を ANSI 付き文字列にする。
//   3. applyTextStyles() / applyColor(): 構造化されたスタイルから ANSI コードを組み立てる。
// 主な呼び出し元は同じ ink ディレクトリの render-node-to-output.ts（テキスト描画）と render-border.ts（枠線描画）。
// chalk はプロセス全体で 1 つの共有インスタンスなので、ここでのレベル変更はアプリ全体の色出力に効く。

/**
 * xterm.js (VS Code, Cursor, code-server, Coder) has supported truecolor
 * since 2017, but code-server/Coder containers often don't set
 * COLORTERM=truecolor. chalk's supports-color doesn't recognize
 * TERM_PROGRAM=vscode (it only knows iTerm.app/Apple_Terminal), so it falls
 * through to the -256color regex → level 2. At level 2, chalk.rgb()
 * downgrades to the nearest 6×6×6 cube color: rgb(215,119,87) (orange)
 * → idx 174 rgb(215,135,135) — washed-out salmon.
 *
 * Gated on level === 2 (not < 3) to respect NO_COLOR / FORCE_COLOR=0 —
 * those yield level 0 and are an explicit "no colors" request. Desktop VS
 * Code sets COLORTERM=truecolor itself, so this is a no-op there (already 3).
 *
 * Must run BEFORE the tmux clamp — if tmux is running inside a VS Code
 * terminal, tmux's passthrough limitation wins and we want level 2.
 */
// VS Code、Cursor、code-server、Coder が使う xterm.js は 2017 年から True Color に対応しているが、コンテナでは COLORTERM=truecolor が未設定の場合がある。
// chalk の supports-color は TERM_PROGRAM=vscode を認識せず、256 色の判定でレベル 2 になる。
// このとき RGB 色は 6×6×6 色に近似され、例のオレンジが淡いサーモン色になる。
// NO_COLOR や FORCE_COLOR=0 による明示的な無色指定を尊重し、引き上げはレベル 2 の場合だけ行う。
// デスクトップ版 VS Code は自ら変数を設定してレベル 3 なので影響しない。
// tmux 内ではその中継制約を優先してレベル 2 に戻すため、ここは tmux の制限より先に実行する。
function boostChalkLevelForXtermJs(): boolean {
  if (process.env['TERM_PROGRAM'] === 'vscode' && chalk.level === 2) {
    chalk.level = 3;
    return true;
  }
  return false;
}

/**
 * tmux parses truecolor SGR (\e[48;2;r;g;bm) into its cell buffer correctly,
 * but its client-side emitter only re-emits truecolor to the outer terminal if
 * the outer terminal advertises Tc/RGB capability (via terminal-overrides).
 * Default tmux config doesn't set this, so tmux emits the cell to iTerm2/etc
 * WITHOUT the bg sequence — outer terminal's buffer has bg=default → black on
 * dark profiles. Clamping to level 2 makes chalk emit 256-color (\e[48;5;Nm),
 * which tmux passes through cleanly. grey93 (255) is visually identical to
 * rgb(240,240,240).
 *
 * Users who HAVE set `terminal-overrides ,*:Tc` get a technically-unnecessary
 * downgrade, but the visual difference is imperceptible. Querying
 * `tmux show -gv terminal-overrides` to detect this would add a subprocess on
 * startup — not worth it.
 *
 * $TMUX is a pty-lifecycle env var set by tmux itself; it never comes from
 * globalSettings.env, so reading it here is correct. chalk is a singleton, so
 * this clamps ALL truecolor output (fg+bg+hex) across the entire app.
 */
// tmux は True Color の SGR をセルに保持するが、外側の端末が terminal-overrides で Tc/RGB を宣言する場合だけその色を再出力する。
// 既定設定では背景のシーケンスが渡らず、iTerm2 などの暗いプロファイルでは既定背景の黒になる。
// レベル 2 に制限すると chalk が 256 色を出力し、tmux はそのまま中継できる。
// grey93（255）は rgb(240,240,240) と見た目が同じ。
// Tc を設定した環境でも制限は不要ながら差はほぼ見えず、検出のため起動時に tmux の子プロセスを増やす利点は乏しい。
// TMUX は tmux 自身が疑似端末に設定し globalSettings.env からは来ないためここで読める。
// chalk は単一の共有インスタンスなので、制限はアプリ全体の前景色・背景色・16 進色に及ぶ。
function clampChalkLevelForTmux(): boolean {
  // bg.ts sets terminal-overrides :Tc before attach, so truecolor passes
  // through — skip the clamp. General escape hatch for anyone who's
  // configured their tmux correctly.
  // bg.ts は接続前に terminal-overrides の :Tc を設定して True Color を中継できるため制限を省く。
  // 適切に tmux を設定している場合にも、この方法で制限を外せる。
  // 【注意: 実装との差異】上の英語コメントが言う bg.ts はこのリポジトリに存在せず、環境変数
  // QODEER_TMUX_TRUECOLOR を設定する箇所も見当たらない（下の GNU screen 用と違いブランド接頭辞も付いていない）。
  // 利用者が手動で設定した場合のみ有効な「抜け道」として機能する。
  if (process.env['QODEER_TMUX_TRUECOLOR']) return false;
  if (process.env['TMUX'] && chalk.level > 2) {
    chalk.level = 2;
    return true;
  }
  return false;
}

// 【補足】GNU screen 上で動いているかの判定。STY は screen が設定する環境変数。
// tmux も TERM=screen-* を使うことがあるため、TMUX があれば screen ではないとみなす。
// それ以外は TERM / TERMCAP の値で判定する。
function isGnuScreenCompatibilityLayer(): boolean {
  if (process.env['STY']) {
    return true;
  }
  if (process.env['TMUX']) {
    return false;
  }
  const term = process.env['TERM'] ?? '';
  const termcap = process.env['TERMCAP'] ?? '';
  return (
    term === 'screen' ||
    term.startsWith('screen-') ||
    termcap.startsWith('SC|screen|')
  );
}

/**
 * GNU screen's pty can advertise screen-256color while still mangling 24-bit
 * SGR, especially when users force COLORTERM=truecolor. Keep screen at 256
 * colors unless a power user explicitly opts into truecolor.
 */
// GNU screen の疑似端末は screen-256color を宣言しても、特に COLORTERM=truecolor を強制した場合、24 ビットの SGR が壊れることがある。
// 明示的に True Color を選んだ場合を除き、screen は 256 色に保つ。
function clampChalkLevelForGnuScreen(): boolean {
  if (process.env[`${BRAND_FIXED_ENV_PREFIX}SCREEN_TRUECOLOR`] === '1') return false;
  if (isGnuScreenCompatibilityLayer() && chalk.level > 2) {
    chalk.level = 2;
    return true;
  }
  return false;
}

// Computed once at module load — terminal/tmux environment doesn't change mid-session.
// Order matters: boost first so terminal multiplexers can re-clamp afterwards.
// Exported for debugging — tree-shaken if unused.
// 端末と tmux の環境はセッションの途中で変わらないので、モジュール読み込み時に一度だけ計算する。
// 先に色数を上げ、後から多重化端末が制限を掛け直せる順序にする。
// デバッグ用にエクスポートするが、未使用ならビルド時に除かれる。
export const CHALK_BOOSTED_FOR_XTERMJS = boostChalkLevelForXtermJs();
export const CHALK_CLAMPED_FOR_TMUX = clampChalkLevelForTmux();
export const CHALK_CLAMPED_FOR_GNU_SCREEN = clampChalkLevelForGnuScreen();

// 【補足】前景色（文字色）か背景色かを表す文字列リテラルのユニオン型（Java の enum 相当として使う）。
export type ColorType = 'foreground' | 'background';

const RGB_REGEX = /^rgb\(\s?(\d+),\s?(\d+),\s?(\d+)\s?\)$/;
const ANSI_REGEX = /^ansi256\(\s?(\d+)\s?\)$/;

// 【補足】色指定の形式ごとに chalk の対応 API を呼び分ける。どの形式にも当てはまらない、または形式が
// 壊れている場合は色を付けずに元の文字列を返す（描画を止めない方針）。
export const colorize = (
  str: string,
  color: string | undefined,
  type: ColorType,
): string => {
  if (!color) {
    return str;
  }

  // Theme tokens may use bare ANSI names, while raw Ink styles use ansi:name.
  // テーマのトークンには ANSI の色名だけを指定する場合があり、Ink の生のスタイルでは ansi:name の形式を使う。
  if (/^(?:ansi:)?[a-z]+$/i.test(color)) {
    const value = color.toLowerCase().replace(/^ansi:/, '');
    switch (value) {
      case 'black':
        return type === 'foreground' ? chalk.black(str) : chalk.bgBlack(str);
      case 'red':
        return type === 'foreground' ? chalk.red(str) : chalk.bgRed(str);
      case 'green':
        return type === 'foreground' ? chalk.green(str) : chalk.bgGreen(str);
      case 'yellow':
        return type === 'foreground' ? chalk.yellow(str) : chalk.bgYellow(str);
      case 'blue':
        return type === 'foreground' ? chalk.blue(str) : chalk.bgBlue(str);
      case 'magenta':
        return type === 'foreground'
          ? chalk.magenta(str)
          : chalk.bgMagenta(str);
      case 'cyan':
        return type === 'foreground' ? chalk.cyan(str) : chalk.bgCyan(str);
      case 'white':
        return type === 'foreground' ? chalk.white(str) : chalk.bgWhite(str);
      case 'gray':
      case 'grey':
      case 'blackbright':
        return type === 'foreground'
          ? chalk.blackBright(str)
          : chalk.bgBlackBright(str);
      case 'redbright':
        return type === 'foreground'
          ? chalk.redBright(str)
          : chalk.bgRedBright(str);
      case 'greenbright':
        return type === 'foreground'
          ? chalk.greenBright(str)
          : chalk.bgGreenBright(str);
      case 'yellowbright':
        return type === 'foreground'
          ? chalk.yellowBright(str)
          : chalk.bgYellowBright(str);
      case 'bluebright':
        return type === 'foreground'
          ? chalk.blueBright(str)
          : chalk.bgBlueBright(str);
      case 'magentabright':
        return type === 'foreground'
          ? chalk.magentaBright(str)
          : chalk.bgMagentaBright(str);
      case 'cyanbright':
        return type === 'foreground'
          ? chalk.cyanBright(str)
          : chalk.bgCyanBright(str);
      case 'whitebright':
        return type === 'foreground'
          ? chalk.whiteBright(str)
          : chalk.bgWhiteBright(str);
    }
  }

  if (color.startsWith('#')) {
    return type === 'foreground'
      ? chalk.hex(color)(str)
      : chalk.bgHex(color)(str);
  }

  if (color.startsWith('ansi256')) {
    const matches = ANSI_REGEX.exec(color);

    if (!matches) {
      return str;
    }

    const value = Number(matches[1]);

    return type === 'foreground'
      ? chalk.ansi256(value)(str)
      : chalk.bgAnsi256(value)(str);
  }

  if (color.startsWith('rgb')) {
    const matches = RGB_REGEX.exec(color);

    if (!matches) {
      return str;
    }

    const firstValue = Number(matches[1]);
    const secondValue = Number(matches[2]);
    const thirdValue = Number(matches[3]);

    return type === 'foreground'
      ? chalk.rgb(firstValue, secondValue, thirdValue)(str)
      : chalk.bgRgb(firstValue, secondValue, thirdValue)(str);
  }

  return str;
};

/**
 * Apply TextStyles to a string using chalk.
 * This is the inverse of parsing ANSI codes - we generate them from structured styles.
 * Theme resolution happens at component layer, not here.
 */
// chalk で文字列に TextStyles を適用する。
// ANSI を解析する処理の逆で、構造化されたスタイルからコードを生成する。
// テーマの解決はコンポーネント側で行う。
export function applyTextStyles(text: string, styles: TextStyles): string {
  let result = text;

  // Apply styles in reverse order of desired nesting.
  // chalk wraps text so later calls become outer wrappers.
  // Desired order (outermost to innermost):
  //   background > foreground > text modifiers
  // So we apply: text modifiers first, then foreground, then background last.
  // chalk は後の呼び出しほど外側を囲むため、入れ子にしたい順序の逆で適用する。
  // 外側から背景、前景、文字装飾の順になるよう、まず文字装飾、次に前景、最後に背景を付ける。

  if (styles.inverse) {
    result = chalk.inverse(result);
  }

  if (styles.strikethrough) {
    result = chalk.strikethrough(result);
  }

  if (styles.underline) {
    result = chalk.underline(result);
  }

  if (styles.italic) {
    result = chalk.italic(result);
  }

  if (styles.bold) {
    result = chalk.bold(result);
  }

  if (styles.dim) {
    result = chalk.dim(result);
  }

  if (styles.color) {
    // Color is now always a raw color value (theme resolution happens at component layer)
    // 色は常に実際の色の値を受け取る。
    // テーマはコンポーネント層で解決する。
    result = colorize(result, styles.color, 'foreground');
  }

  if (styles.backgroundColor) {
    // backgroundColor is now always a raw color value
    // backgroundColor は常に色の値そのものを持つ。
    result = colorize(result, styles.backgroundColor, 'background');
  }

  return result;
}

/**
 * Apply a raw color value to text.
 * Theme resolution should happen at component layer, not here.
 */
// 生の色の値をテキストに適用する。
// テーマの解決はこの処理に入る前にコンポーネント層で行う。
export function applyColor(text: string, color: Color | undefined): string {
  if (!color) {
    return text;
  }
  return colorize(text, color, 'foreground');
}
