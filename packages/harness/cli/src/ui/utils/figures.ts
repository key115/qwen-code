/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Cross-platform terminal figures / symbols.
 *
 * Inspired by the `figures` npm package, this module provides Unicode
 * symbols with ASCII fallbacks for terminals that lack Unicode support
 * (e.g. legacy Windows CMD / conhost with CP437 codepage).
 *
 * Usage:
 *   import { figures } from '../../utils/figures.js';
 *   <Text>{figures.pointer} Select an option</Text>
 */
// 各 OS の端末で使える記号。
// npm の figures に着想を得て、Unicode 対応環境にはその記号を、CP437 の従来の Windows CMD や conhost などには代わりの ASCII 表記を提供する。
// 上記は記号を選択肢の先頭に表示する例。

import { isUnicodeSupported } from './terminalUtils.js';

interface Figures {
  /** ❯  — prompt pointer / chevron right */
  // プロンプトの位置を示す右向きの山形。
  readonly pointer: string;
  /** ▶  — play / expand right */
  // 再生や右への展開を表す三角。
  readonly play: string;
  /** ⏸  — pause (not the emoji variant) */
  // 一時停止記号。
  // 絵文字版は使わない。
  readonly pause: string;
  /** ●  — filled circle / bullet */
  // 塗りつぶした丸。
  // 箇条書きの印にも使う。
  readonly bullet: string;
  /** ○  — empty circle */
  // 中が空いた丸。
  readonly circle: string;
  /** ◆  — filled diamond */
  // 塗りつぶしたひし形。
  readonly diamond: string;
  /** ✔  — check mark */
  // チェックマーク。
  readonly tick: string;
  /** ✖  — cross / x mark */
  // ばつ印。
  readonly cross: string;
  /** …  — ellipsis */
  // 省略記号。
  readonly ellipsis: string;
  /** ★  — star */
  // 星印。
  readonly star: string;
  /** ⚠  — warning */
  // 警告。
  readonly warning: string;
  /** ℹ  — info */
  // 情報。
  readonly info: string;
  /** ↑  — arrow up */
  // 上向き矢印。
  readonly arrowUp: string;
  /** ↓  — arrow down */
  // 下向き矢印。
  readonly arrowDown: string;
  /** ←  — arrow left */
  // 左向き矢印。
  readonly arrowLeft: string;
  /** →  — arrow right */
  // 右向き矢印。
  readonly arrowRight: string;
  /** ◀  — left-pointing triangle (option switch control) */
  // 選択肢の切り替えに使う左向きの三角。
  readonly triangleLeft: string;
  /** ▶  — right-pointing triangle (option switch control) */
  // 選択肢の切り替えに使う右向きの三角。
  readonly triangleRight: string;
  /** 🔒  — lock (read-only indicator) */
  // 読み取り専用を表す鍵。
  readonly lock: string;
  /** ▦  — context window / token budget */
  // コンテキストウィンドウとトークンの上限。
  readonly contextWindow: string;
  /** ✦  — thinking effort / reasoning depth */
  // 思考量と推論の深さ。
  readonly thinkingEffort: string;
  /** ◉  — vision / multimodal capability */
  // 画像認識とマルチモーダル機能。
  readonly vision: string;
  /** ■  — filled cell of the reasoning-effort gauge */
  // 推論の強度を示す目盛りの塗りつぶしたセル。
  readonly meterFilled: string;
  /** □  — empty cell of the reasoning-effort gauge */
  // 推論の強度を示す目盛りの空のセル。
  readonly meterEmpty: string;
  /** ✎  — a value changed in a dialog but not applied yet */
  // ダイアログで変更した値がまだ適用されていないことを示す。
  readonly modified: string;
}

const UNICODE_FIGURES: Figures = {
  pointer: '❯',
  play: '▶',
  pause: '⏸',
  bullet: '●',
  circle: '○',
  diamond: '◆',
  tick: '✔',
  cross: '✖',
  ellipsis: '…',
  star: '★',
  warning: '⚠',
  info: 'ℹ',
  arrowUp: '↑',
  arrowDown: '↓',
  arrowLeft: '←',
  arrowRight: '→',
  triangleLeft: '◀',
  triangleRight: '▶',
  lock: '🔒',
  contextWindow: '▦',
  thinkingEffort: '✦',
  vision: '◉',
  meterFilled: '■',
  meterEmpty: '□',
  modified: '✎',
};

const ASCII_FIGURES: Figures = {
  pointer: '>',
  play: '>',
  pause: '||',
  bullet: '*',
  circle: 'o',
  diamond: '+',
  tick: 'v',
  cross: 'x',
  ellipsis: '...',
  star: '*',
  warning: '!',
  info: 'i',
  arrowUp: '^',
  arrowDown: 'v',
  arrowLeft: '<',
  arrowRight: '>',
  triangleLeft: '<',
  triangleRight: '>',
  lock: '[x]',
  contextWindow: '#',
  thinkingEffort: '*',
  vision: '(o)',
  meterFilled: '#',
  meterEmpty: '-',
  modified: '~',
} as const;

/**
 * Terminal-safe figures object. Returns Unicode glyphs when supported,
 * ASCII fallbacks otherwise. The value is determined once at import time.
 */
// 端末で表示できる記号を提供する。
// 対応環境では Unicode、それ以外では ASCII を使う。
// 値はインポート時に一度だけ決める。
export const figures: Figures = isUnicodeSupported()
  ? UNICODE_FIGURES
  : ASCII_FIGURES;
